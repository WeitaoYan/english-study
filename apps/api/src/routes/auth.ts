import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv, Env, UserRow } from '../types'
import { parseBody } from '../lib/http'
import {
  clearAuthCookie,
  createToken,
  hashPassword,
  requireAuth,
  requireRole,
  setAuthCookie,
  verifyPassword,
} from '../lib/auth'
import { consumeEmailToken, issueEmailToken } from '../lib/email'
import { INVITE_REWARD_DAYS, normalizeInviteCode } from '../lib/invite'
import { extendExpiry, TRIAL_DAYS, trialExpiry } from '../lib/membership'
import { uuid, nowIso } from '../lib/utils'

const auth = new Hono<AppEnv>()

function publicUser(user: UserRow, switchedFromParent: { id: string; nickname: string } | null = null) {
  return {
    id: user.id,
    role: user.role,
    nickname: user.nickname,
    email: user.email,
    emailVerified: Boolean(user.email_verified_at),
    enabled: Boolean(user.enabled),
    switchedFromParent,
  }
}

function issueToken(env: Env, user: UserRow, options: { parentId?: string; parentName?: string } = {}) {
  return createToken(env, user, options)
}

// 登录只走邮箱：手机号逻辑已整体删除。
const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('请输入正确的邮箱'),
  password: z.string().min(6, '密码至少 6 位'),
})

auth.post('/login', async (c) => {
  const body = await parseBody(c, loginSchema)
  const user = await c.env.DB.prepare(
    'SELECT * FROM user WHERE lower(email) = lower(?)',
  ).bind(body.email).first<UserRow>()
  if (!user) {
    return c.json({ error: '账号或密码不正确' }, 401)
  }
  if (!user.enabled) {
    return c.json({ error: '账号已被停用，请联系管理员' }, 403)
  }
  const valid = await verifyPassword(body.password, user.password_hash)
  if (!valid) {
    return c.json({ error: '账号或密码不正确' }, 401)
  }
  // 学生是家长账号内的虚拟子账号，没有独立登录入口，只能由家长切换进入。
  if (user.role === 'student') {
    return c.json({ error: '学生账号没有独立登录入口，请由家长账号切换进入' }, 403)
  }
  const token = await issueToken(c.env, user)
  setAuthCookie(c, c.env, token)
  return c.json({ user: publicUser(user), token })
})

// 家长用邮箱注册：只注册家长角色，且必须持有邀请码（一个码用一次）。
// 邀请码可来自管理员，也可来自已注册家长（家长端「邀请好友」自助创建）；
// 用家长的码注册成功后，创建人家庭自动 +30 天会员（邀请奖励）。
// 孩子账号不走注册，由家长在自己账号内创建，不需要邀请码。
const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email('请输入正确的邮箱'),
  nickname: z.string().trim().min(1, '请填写昵称').max(50),
  password: z.string().min(6, '密码至少 6 位').max(100),
  inviteCode: z.string({ error: '请填写邀请码' }).trim().min(1, '请填写邀请码').max(32),
})

auth.post('/register', async (c) => {
  const body = await parseBody(c, registerSchema)
  const code = normalizeInviteCode(body.inviteCode)
  const invite = await c.env.DB.prepare(
    'SELECT id, created_by, used_by, revoked_at FROM invite_code WHERE code = ?',
  ).bind(code).first<{ id: string; created_by: string; used_by: string | null; revoked_at: string | null }>()
  if (!invite) return c.json({ error: '邀请码不正确，请核对后重试' }, 403)
  if (invite.used_by) return c.json({ error: '该邀请码已被使用，请向邀请你的朋友或管理员索取新的邀请码' }, 403)
  if (invite.revoked_at) return c.json({ error: '该邀请码已作废，请向邀请你的朋友或管理员索取新的邀请码' }, 403)
  const existing = await c.env.DB.prepare(
    'SELECT id FROM user WHERE lower(email) = lower(?)',
  ).bind(body.email).first<{ id: string }>()
  if (existing) return c.json({ error: '该邮箱已注册，请直接登录' }, 409)
  const id = uuid('u')
  const familyId = uuid('f')
  // 原子占用邀请码：条件更新保证同一码并发注册时只有一个能成功，
  // 先占用再建账号，建账号失败时码已消耗，由管理员补发。
  const claimed = await c.env.DB.prepare(
    'UPDATE invite_code SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL AND revoked_at IS NULL',
  ).bind(id, nowIso(), invite.id).run()
  if (!claimed.meta.changes) {
    return c.json({ error: '该邀请码已被使用，请向邀请你的朋友或管理员索取新的邀请码' }, 403)
  }
  // 新家庭给试用期，试用流水一并记下，管理员后台能看到每个家庭的开通记录。
  const expiresAt = trialExpiry()
  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO user (id, role, nickname, email, password_hash, enabled) VALUES (?, ?, ?, ?, ?, 1)',
    ).bind(id, 'parent', body.nickname, body.email, await hashPassword(body.password)),
    c.env.DB.prepare(
      'INSERT INTO family (id, parent_user_id, membership_expires_at) VALUES (?, ?, ?)',
    ).bind(familyId, id, expiresAt),
    c.env.DB.prepare(
      `INSERT INTO membership_grant (id, family_id, days, note, granted_by, created_at, expires_at_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(uuid('mg'), familyId, TRIAL_DAYS, '注册试用', 'system', nowIso(), expiresAt),
  ])
  // 邀请奖励：码是已注册家长创建的，创建人家庭 +30 天会员并记流水。
  // 管理员的码（created_by 是管理员、无家庭）不发；奖励失败不影响注册本身。
  if (invite.created_by && invite.created_by !== id) {
    try {
      const creatorFamily = await c.env.DB.prepare(
        `SELECT f.id, f.membership_expires_at FROM family f
         JOIN user u ON u.id = f.parent_user_id
         WHERE f.parent_user_id = ? AND u.role = 'parent'
         ORDER BY f.created_at LIMIT 1`,
      ).bind(invite.created_by).first<{ id: string; membership_expires_at: string | null }>()
      if (creatorFamily) {
        const rewardExpiresAt = extendExpiry(creatorFamily.membership_expires_at, INVITE_REWARD_DAYS)
        const now = nowIso()
        await c.env.DB.batch([
          c.env.DB.prepare(
            'UPDATE family SET membership_expires_at = ? WHERE id = ?',
          ).bind(rewardExpiresAt, creatorFamily.id),
          c.env.DB.prepare(
            `INSERT INTO membership_grant (id, family_id, days, note, granted_by, created_at, expires_at_after)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).bind(uuid('mg'), creatorFamily.id, INVITE_REWARD_DAYS, '邀请好友奖励', 'system', now, rewardExpiresAt),
          c.env.DB.prepare(
            'UPDATE invite_code SET reward_granted_at = ? WHERE id = ? AND reward_granted_at IS NULL',
          ).bind(now, invite.id),
        ])
      }
    } catch {
      // 注册已成功，奖励没发上不回滚；管理员可在会员管理里手动补。
    }
  }
  const user = await c.env.DB.prepare('SELECT * FROM user WHERE id = ?').bind(id).first<UserRow>()
  if (!user) return c.json({ error: '注册失败，请稍后再试' }, 500)
  // 注册后自动发一封认证邮件：认证不强制，但只有认证过的邮箱才能自助找回密码。
  // 发信失败不阻塞注册，家长首页横幅会提醒，可手动重发。
  let verificationEmailSent = false
  try {
    verificationEmailSent = (await issueEmailToken(
      c.env,
      { id: user.id, email: body.email, nickname: body.nickname },
      'verify',
    )) === 'sent'
  } catch (error) {
    console.error('[auth] 注册认证邮件发送异常', error)
  }
  const token = await issueToken(c.env, user)
  setAuthCookie(c, c.env, token)
  return c.json({ user: publicUser(user), token, verificationEmailSent }, 201)
})

// 邮箱认证（不强制）：家长/管理员登录后可发认证邮件；孩子账号无邮箱不涉及。
// 只有认证过的邮箱才能走下面的自助找回密码。
auth.post('/send-verification', requireAuth, requireRole('parent', 'admin'), async (c) => {
  const current = c.get('user')
  if (current.switchedFromParent) return c.json({ error: '请先切回家长身份' }, 403)
  if (!current.email) return c.json({ error: '当前账号没有邮箱' }, 400)
  if (current.emailVerified) return c.json({ ok: true, alreadyVerified: true })
  const result = await issueEmailToken(
    c.env,
    { id: current.id, email: current.email, nickname: current.nickname },
    'verify',
  )
  if (result === 'rate_limited') {
    return c.json({ error: '认证邮件发送太频繁，请 1 小时后再试' }, 429)
  }
  if (result === 'send_failed') {
    return c.json({ error: '认证邮件发送失败，请稍后再试' }, 502)
  }
  return c.json({ ok: true })
})

auth.post('/verify-email', async (c) => {
  const body = await parseBody(c, z.object({ token: z.string().min(1).max(200) }))
  const userId = await consumeEmailToken(c.env, 'verify', body.token)
  if (!userId) {
    return c.json({ error: '认证链接无效或已过期，请登录后重新发送认证邮件' }, 400)
  }
  await c.env.DB.prepare(
    'UPDATE user SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?',
  ).bind(nowIso(), userId).run()
  return c.json({ ok: true })
})

// 密码找回：邮箱已认证才发重置链接。未认证明确提示先认证（用户口径）；
// 邮箱不存在时给同一提示，不泄露账号是否存在。
auth.post('/forgot-password', async (c) => {
  const body = await parseBody(c, z.object({
    email: z.string().trim().toLowerCase().email('请输入正确的邮箱'),
  }))
  const user = await c.env.DB.prepare(
    'SELECT id, nickname, email, email_verified_at, enabled, role FROM user WHERE lower(email) = lower(?)',
  ).bind(body.email).first<{
    id: string
    nickname: string
    email: string
    email_verified_at: string | null
    enabled: number
    role: string
  }>()
  if (!user || !user.enabled || user.role === 'student' || !user.email_verified_at) {
    return c.json({ error: '该邮箱尚未认证，无法自助找回密码，请联系管理员' }, 400)
  }
  const result = await issueEmailToken(
    c.env,
    { id: user.id, email: user.email, nickname: user.nickname },
    'reset',
  )
  if (result === 'rate_limited') {
    return c.json({ error: '找回请求太频繁，请 1 小时后再试' }, 429)
  }
  if (result === 'send_failed') {
    return c.json({ error: '找回邮件发送失败，请稍后再试' }, 502)
  }
  return c.json({ ok: true })
})

auth.post('/reset-password', async (c) => {
  const body = await parseBody(c, z.object({
    token: z.string().min(1).max(200),
    password: z.string().min(6, '密码至少 6 位').max(100),
  }))
  const userId = await consumeEmailToken(c.env, 'reset', body.token)
  if (!userId) {
    return c.json({ error: '找回链接无效或已过期，请重新申请找回密码' }, 400)
  }
  const now = nowIso()
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE user SET password_hash = ? WHERE id = ?')
      .bind(await hashPassword(body.password), userId),
    // 同一用户其他未用找回令牌一并失效，避免旧链接还能再改一次。
    c.env.DB.prepare(
      "UPDATE email_token SET used_at = ? WHERE user_id = ? AND type = 'reset' AND used_at IS NULL",
    ).bind(now, userId),
  ])
  return c.json({ ok: true })
})

// 登录用户修改密码：家长/管理员校验当前密码后改；孩子账号无独立密码不涉及。
auth.post('/change-password', requireAuth, requireRole('parent', 'admin'), async (c) => {
  const current = c.get('user')
  if (current.switchedFromParent) return c.json({ error: '请先切回家长身份' }, 403)
  const body = await parseBody(c, z.object({
    currentPassword: z.string().min(1, '请输入当前密码'),
    newPassword: z.string().min(6, '新密码至少 6 位').max(100),
  }))
  const user = await c.env.DB.prepare('SELECT password_hash FROM user WHERE id = ?')
    .bind(current.id).first<{ password_hash: string }>()
  if (!user) return c.json({ error: '账号不可用，请联系管理员' }, 403)
  const valid = await verifyPassword(body.currentPassword, user.password_hash)
  if (!valid) {
    // 简单限速：失败延迟返回，拖慢在线猜测；已登录态本身是主要防线，不做锁死。
    await new Promise((resolve) => setTimeout(resolve, 500))
    return c.json({ error: '当前密码不正确' }, 401)
  }
  await c.env.DB.prepare('UPDATE user SET password_hash = ? WHERE id = ?')
    .bind(await hashPassword(body.newPassword), current.id).run()
  return c.json({ ok: true })
})

// 家长切换到孩子视角：只能切自己家庭里当前启用的孩子。切过去后令牌角色就是学生，
// 家长端、管理端接口一律进不去；想切回家长必须走 /switch-back 并验证家长密码。
auth.post('/switch-to-child', requireAuth, requireRole('parent'), async (c) => {
  const parent = c.get('user')
  if (parent.switchedFromParent) return c.json({ error: '请先切回家长身份' }, 403)
  const body = await parseBody(c, z.object({ childId: z.string().min(1) }))
  const member = await c.env.DB.prepare(
    `SELECT fm.student_user_id AS student_id FROM family_member fm
     JOIN family f ON f.id = fm.family_id
     WHERE f.parent_user_id = ? AND fm.student_user_id = ? AND fm.status = 'active' AND fm.enabled = 1`,
  ).bind(parent.id, body.childId).first<{ student_id: string }>()
  if (!member) return c.json({ error: '未找到该孩子，或该孩子已不在你的家庭中' }, 404)
  const child = await c.env.DB.prepare('SELECT * FROM user WHERE id = ? AND role = ? AND enabled = 1')
    .bind(body.childId, 'student').first<UserRow>()
  if (!child) return c.json({ error: '孩子账号不可用' }, 403)
  const token = await issueToken(c.env, child, { parentId: parent.id, parentName: parent.nickname })
  setAuthCookie(c, c.env, token)
  return c.json({
    user: publicUser(child, { id: parent.id, nickname: parent.nickname }),
    token,
  })
})

// 从孩子视角切回家长：必须验证来源家长的密码。孩子拿着设备也切不回去，
// 因为切过去时家长令牌已被孩子视角令牌替换，家长密码是唯一能恢复家长身份的凭证。
auth.post('/switch-back', requireAuth, async (c) => {
  const current = c.get('user')
  const parentId = current.switchedFromParent?.id
  if (!parentId) return c.json({ error: '当前不是孩子视角，无需切回' }, 400)
  const body = await parseBody(c, z.object({ password: z.string().min(1, '请输入家长密码') }))
  const parent = await c.env.DB.prepare('SELECT * FROM user WHERE id = ? AND role = ? AND enabled = 1')
    .bind(parentId, 'parent').first<UserRow>()
  if (!parent) return c.json({ error: '家长账号不可用' }, 403)
  const valid = await verifyPassword(body.password, parent.password_hash)
  if (!valid) return c.json({ error: '家长密码不正确' }, 401)
  const token = await issueToken(c.env, parent)
  setAuthCookie(c, c.env, token)
  return c.json({ user: publicUser(parent), token })
})

// 刷新令牌：凭未过期的令牌换一张新的（有效期重新算 7 天）。
// 前端在令牌快到期时自动调用：7 天内只要打开过就一直续上，只有超过
// 7 天没打开、令牌彻底过期后才需要重新登录。requireAuth 已验证过令牌
// 且重新查了账号状态：账号被停用、孩子被解绑时刷不过，直接 401/403。
// 孩子视角令牌刷新后仍保留来源家长（switchedFromParent），切回仍需验密。
auth.post('/refresh', requireAuth, async (c) => {
  const current = c.get('user')
  const token = await createToken(
    c.env,
    { id: current.id, role: current.role, nickname: current.nickname },
    current.switchedFromParent
      ? { parentId: current.switchedFromParent.id, parentName: current.switchedFromParent.nickname }
      : {},
  )
  setAuthCookie(c, c.env, token)
  return c.json({ user: current, token })
})

auth.post('/logout', (c) => {
  clearAuthCookie(c, c.env)
  return c.json({ ok: true })
})

auth.get('/me', requireAuth, (c) => {
  return c.json({ user: c.get('user') })
})

export default auth
