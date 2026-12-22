import type { AppEnv } from '../types'

// 会员挂在家庭上：一个家长付费、全家孩子都能用。到期后学生不能开新练习局
// （已开的局可答完），家长端查看报告等不受限。收款先走手动转账 +
// 管理员后台开通，以后接支付通道也只是在这里多一个自动开通入口。

// 新注册家庭的试用天数。
export const TRIAL_DAYS = 14

const DAY_MS = 86400000

export interface MembershipInfo {
  expiresAt: string | null
  active: boolean
  // 剩余天数（向上取整）；已到期为 0，未开通为 0。
  daysLeft: number
  // 是否仍在注册试用期（只有试用流水、还没正式开通/续费过）。
  trial?: boolean
}

export function membershipInfo(expiresAt: string | null, now = new Date()): MembershipInfo {
  if (!expiresAt) return { expiresAt: null, active: false, daysLeft: 0 }
  const expiresMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
    return { expiresAt, active: false, daysLeft: 0 }
  }
  return {
    expiresAt,
    active: true,
    daysLeft: Math.ceil((expiresMs - now.getTime()) / DAY_MS),
  }
}

// 延长到期时间：未到期时从原到期时间往后叠加（续费不吃亏），
// 已到期或未开通时从现在起算。days 为负数时从原到期时间往回扣（纠错用）。
export function extendExpiry(current: string | null, days: number, now = new Date()): string {
  const currentMs = current ? Date.parse(current) : Number.NaN
  const baseMs = days >= 0
    ? Math.max(now.getTime(), Number.isFinite(currentMs) ? currentMs : 0)
    : (Number.isFinite(currentMs) ? currentMs : now.getTime())
  return new Date(baseMs + days * DAY_MS).toISOString()
}

export function trialExpiry(now = new Date()): string {
  return new Date(now.getTime() + TRIAL_DAYS * DAY_MS).toISOString()
}

// 学生所属家庭的会员状态。学生只在家庭内创建，查不到家庭按未开通处理（关门优先）。
export async function getStudentMembership(
  env: AppEnv['Bindings'],
  studentId: string,
): Promise<MembershipInfo> {
  const row = await env.DB.prepare(
    `SELECT f.membership_expires_at AS expires_at
     FROM family_member fm JOIN family f ON f.id = fm.family_id
     WHERE fm.student_user_id = ? AND fm.status = 'active' AND fm.enabled = 1
     ORDER BY fm.created_at LIMIT 1`,
  ).bind(studentId).first<{ expires_at: string | null }>()
  return membershipInfo(row?.expires_at ?? null)
}

// 家长自己家庭的会员状态。
export async function getParentMembership(
  env: AppEnv['Bindings'],
  parentId: string,
): Promise<MembershipInfo & { familyId: string | null }> {
  const row = await env.DB.prepare(
    'SELECT id, membership_expires_at AS expires_at FROM family WHERE parent_user_id = ? ORDER BY created_at LIMIT 1',
  ).bind(parentId).first<{ id: string; expires_at: string | null }>()
  if (!row) return { familyId: null, ...membershipInfo(null), trial: false }
  // 试用判定：流水里只有注册试用一条。一旦正式开通/兑换/得邀请奖励，就不再是试用。
  const grants = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN note = '注册试用' THEN 1 ELSE 0 END) AS trial_count
     FROM membership_grant WHERE family_id = ?`,
  ).bind(row.id).first<{ total: number; trial_count: number | null }>()
  const trial = grants?.total === 1 && grants?.trial_count === 1
  return { familyId: row.id, ...membershipInfo(row.expires_at), trial }
}
