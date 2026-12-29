import type { Env } from '../types'
import { nowIso, uuid } from './utils'

// 邮箱认证与密码找回的发信与令牌。发信走自有 Worker ikber-mail
// （mail.ikber.cc，经 Resend），口令 MAIL_SEND_TOKEN 是本 Worker 的 secret，
// 不进代码仓库。发信失败只记日志并返回 false，不阻塞注册等主流程。

export type EmailTokenType = 'verify' | 'reset'

const TOKEN_TTL_MS: Record<EmailTokenType, number> = {
  verify: 24 * 60 * 60 * 1000,
  reset: 60 * 60 * 1000,
}

/** 同一用户同类邮件 1 小时最多 3 封，防刷邮箱。 */
export const EMAIL_RATE_LIMIT = 3

function webOrigin(env: Env): string {
  return (env.WEB_ORIGIN || 'https://english.ikber.cc').replace(/\/$/, '')
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hashEmailToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return toHex(digest)
}

async function sendMail(env: Env, to: string, subject: string, text: string): Promise<boolean> {
  if (!env.MAIL_SEND_TOKEN) {
    console.error('[email] MAIL_SEND_TOKEN secret 未配置，跳过发信')
    return false
  }
  try {
    // 同 zone fetch 不会触发 ikber-mail 的路由，必须走 service binding 直连。
    const doFetch = env.MAIL ? env.MAIL.fetch.bind(env.MAIL) : fetch
    const res = await doFetch('https://mail.ikber.cc/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.MAIL_SEND_TOKEN}`,
      },
      body: JSON.stringify({ from: 'english@ikber.cc', to, subject, text }),
    })
    if (!res.ok) {
      console.error('[email] 发信失败', res.status, await res.text().catch(() => ''))
      return false
    }
    return true
  } catch (error) {
    console.error('[email] 发信请求异常', error)
    return false
  }
}

export type IssueResult = 'sent' | 'rate_limited' | 'send_failed'

/**
 * 生成一次性令牌（只存哈希）并发邮件。限流按 email_token 最近 1 小时
 * 同用户同类型条数计；发信失败时令牌行保留（占限流额度，防失败重试刷量）。
 */
export async function issueEmailToken(
  env: Env,
  user: { id: string; email: string; nickname: string },
  type: EmailTokenType,
): Promise<IssueResult> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const count = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM email_token WHERE user_id = ? AND type = ? AND created_at >= ?',
  ).bind(user.id, type, since).first<{ n: number }>()
  if ((count?.n ?? 0) >= EMAIL_RATE_LIMIT) return 'rate_limited'

  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO email_token (id, user_id, type, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(
    uuid('et'),
    user.id,
    type,
    await hashEmailToken(token),
    new Date(now + TOKEN_TTL_MS[type]).toISOString(),
    nowIso(),
  ).run()

  const origin = webOrigin(env)
  const mail = type === 'verify'
    ? {
        subject: '【英语单词簿】邮箱认证',
        text: [
          `${user.nickname}，你好：`,
          '',
          '请点击下面的链接完成邮箱认证（24 小时内有效）：',
          `${origin}/verify-email?token=${token}`,
          '',
          '认证邮箱后，忘记密码时就可以通过邮箱自助找回；不认证也可以正常使用，只是无法自助找回密码。',
          '如果不是你本人操作，忽略这封邮件即可。',
          '',
          '英语单词簿',
        ].join('\n'),
      }
    : {
        subject: '【英语单词簿】找回密码',
        text: [
          `${user.nickname}，你好：`,
          '',
          '请点击下面的链接设置新密码（1 小时内有效，链接只能使用一次）：',
          `${origin}/reset-password?token=${token}`,
          '',
          '如果不是你本人操作，忽略这封邮件即可，你的密码不会被修改。',
          '',
          '英语单词簿',
        ].join('\n'),
      }
  const sent = await sendMail(env, user.email, mail.subject, mail.text)
  return sent ? 'sent' : 'send_failed'
}

/**
 * 校验并消费令牌：条件 UPDATE 原子占用，过期/已用/不存在统一返回 null，
 * 不向调用方泄露失败原因细节。成功返回 user_id。
 */
export async function consumeEmailToken(
  env: Env,
  type: EmailTokenType,
  token: string,
): Promise<string | null> {
  if (!token || token.length > 200) return null
  const hash = await hashEmailToken(token)
  const row = await env.DB.prepare(
    'SELECT id, user_id FROM email_token WHERE token_hash = ? AND type = ?',
  ).bind(hash, type).first<{ id: string; user_id: string }>()
  if (!row) return null
  const now = nowIso()
  const claimed = await env.DB.prepare(
    'UPDATE email_token SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?',
  ).bind(now, row.id, now).run()
  if (!claimed.meta.changes) return null
  return row.user_id
}
