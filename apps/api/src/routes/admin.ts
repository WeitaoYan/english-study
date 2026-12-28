import { Hono } from 'hono'
import { z } from 'zod'
import { QUESTION_TYPE_LABELS, type QuestionType } from '@english-study/shared'
import type { AppEnv } from '../types'
import { hashPassword, requireAuth, requireRole } from '../lib/auth'
import { parseBody, queryInt } from '../lib/http'
import { mapWord } from '../lib/mappers'
import { parseCsv, parseListCell } from '../lib/csv'
import { generateInviteCode, generateRedemptionCode } from '../lib/invite'
import { extendExpiry, membershipInfo } from '../lib/membership'
import { safeJson, uuid, nowIso } from '../lib/utils'
import { enrichWordWithAI } from '../lib/ai'
import { downloadVerifiedMp3, listAudioCandidates } from '../lib/audio-sources'
import { downloadVerifiedImage, listImageCandidates } from '../lib/image-sources'
import type { WordRow } from '../types'

const admin = new Hono<AppEnv>()
admin.use('*', requireAuth, requireRole('admin'))

// 单词列表总数缓存（见 GET /words）：筛选条件 -> 总数，5 分钟 TTL。
const WORD_COUNT_CACHE_TTL_MS = 5 * 60 * 1000
const wordCountCache = new Map<string, { at: number; total: number }>()

const ADMIN_WORD_COLUMNS = `
  w.*,
  (SELECT uw2.unit_id FROM unit_word uw2
    WHERE uw2.word_id = w.id AND uw2.enabled = 1
    ORDER BY uw2.sort_order LIMIT 1) AS unit_id,
  (SELECT wi.image_url FROM word_image wi
    WHERE wi.word_id = w.id ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
  (SELECT wi.status FROM word_image wi
    WHERE wi.word_id = w.id ORDER BY wi.created_at DESC LIMIT 1) AS image_status,
  (SELECT wa.audio_url FROM word_audio wa
    WHERE wa.word_id = w.id AND wa.status = 'approved' ORDER BY wa.created_at DESC LIMIT 1) AS audio_url,
  (SELECT GROUP_CONCAT(t.version || ' · ' || t.grade || t.semester || ' · ' || u.unit_name, '｜') FROM unit_word uw
    JOIN unit u ON u.id = uw.unit_id
    JOIN textbook t ON t.id = u.textbook_id WHERE uw.word_id = w.id) AS unit_names
`

interface AdminWordRow extends WordRow {
  unit_names: string | null
}

function mapAdminWord(row: AdminWordRow) {
  return {
    ...mapWord(row),
    units: row.unit_names ? row.unit_names.split('｜') : [],
  }
}

// 管理员概览计数缓存：全表 COUNT（词库/图片/家庭）+ 近 30 天活跃统计
// 单次约 3700 行读，是晚间采样最大头。概览数字允许短暂不实时，
// Worker 内存缓存 10 分钟；最近激励事件仍每次实时查（只读 6 行）。
// 注意缓存按 isolate 计，多个 isolate 各自一份，最坏情况仍是每
// isolate 每 10 分钟算一次，远低于每次打开概览都全算。
const STATS_CACHE_TTL_MS = 10 * 60 * 1000
let statsCache: { at: number; counts: Awaited<ReturnType<typeof computeAdminCounts>> } | null = null

async function computeAdminCounts(env: AppEnv['Bindings']) {
  const users = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN role = 'student' THEN 1 ELSE 0 END) AS students,
       SUM(CASE WHEN role = 'parent' THEN 1 ELSE 0 END) AS parents,
       SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins
     FROM user`,
  ).first<{ students: number; parents: number; admins: number }>()

  const now = new Date()
  const dayAgo = new Date(now.getTime() - 86400000).toISOString()
  const weekAgo = new Date(now.getTime() - 7 * 86400000).toISOString()
  const monthAgo = new Date(now.getTime() - 30 * 86400000).toISOString()
  // WHERE 下限与 CASE 条件等价：30 天前的会话对 dau/wau/mau 贡献都是 0，
  // 加下限后走 idx_session_start_user 只读近 30 天，不再扫全部会话。
  const active = await env.DB.prepare(
    `SELECT
       COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END) AS dau,
       COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END) AS wau,
       COUNT(DISTINCT CASE WHEN ps.start_time >= ? THEN ps.user_id END) AS mau
     FROM practice_session ps
     WHERE ps.start_time >= ?`,
  ).bind(dayAgo, weekAgo, monthAgo, monthAgo).first<{ dau: number; wau: number; mau: number }>()

  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  // 当日统计不用 date(列, '+8 hours')：函数包住列会让索引失效、每次全表扫；
  // 改成 UTC 区间比较后 idx_record_time / idx_session_user 能直接走范围查找。
  // 中国日 00:00 = UTC 前一日 16:00，区间左闭右开，与 date() 语义等价。
  const dayStartUtc = new Date(`${today}T00:00:00+08:00`).toISOString()
  const dayEndUtc = new Date(new Date(`${today}T00:00:00+08:00`).getTime() + 86400000).toISOString()
  const practice = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM practice_session ps WHERE ps.start_time >= ? AND ps.start_time < ?) AS today_sessions,
       (SELECT COUNT(*) FROM practice_record pr WHERE pr.answered_at >= ? AND pr.answered_at < ?) AS today_answers,
       (SELECT COUNT(*) FROM practice_record pr WHERE pr.answered_at >= ?) AS week_answers,
       (SELECT COUNT(*) FROM practice_record pr JOIN practice_session ps ON ps.id = pr.session_id
         WHERE ps.mode = 'review' AND pr.answered_at >= ? AND pr.answered_at < ?) AS review_answers`,
  ).bind(dayStartUtc, dayEndUtc, dayStartUtc, dayEndUtc, weekAgo, dayStartUtc, dayEndUtc).first<{
    today_sessions: number
    today_answers: number
    week_answers: number
    review_answers: number
  }>()

  const coverage = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM word) AS total_words,
       (SELECT COUNT(*) FROM word WHERE has_image = 1) AS with_image,
       (SELECT COUNT(*) FROM word_image WHERE status = 'approved') AS approved_images,
       (SELECT COUNT(*) FROM word_image WHERE status = 'pending') AS pending_images,
       (SELECT COUNT(*) FROM family) AS families,
       (SELECT COUNT(*) FROM family WHERE id IN (SELECT DISTINCT family_id FROM incentive_rule)) AS families_with_rules,
       (SELECT COUNT(*) FROM incentive_rule) AS rules,
       (SELECT COUNT(*) FROM incentive_event WHERE status = 'pending_confirm') AS pending_events`,
  ).first<{
    total_words: number
    with_image: number
    approved_images: number
    pending_images: number
    families: number
    families_with_rules: number
    rules: number
    pending_events: number
  }>()

  return { users, active, practice, coverage }
}

admin.get('/stats', async (c) => {
  if (!statsCache || Date.now() - statsCache.at >= STATS_CACHE_TTL_MS) {
    statsCache = { at: Date.now(), counts: await computeAdminCounts(c.env) }
  }
  const { users, active, practice, coverage } = statsCache.counts

  const { results: recent } = await c.env.DB.prepare(
    `SELECT e.*, u.nickname AS student_name
     FROM incentive_event e JOIN user u ON u.id = e.student_user_id
     ORDER BY e.triggered_at DESC LIMIT 6`,
  ).all<Record<string, unknown>>()

  return c.json({
    users: {
      students: users?.students || 0,
      parents: users?.parents || 0,
      admins: users?.admins || 0,
    },
    active: {
      dau: active?.dau || 0,
      wau: active?.wau || 0,
      mau: active?.mau || 0,
    },
    practice: {
      todaySessions: practice?.today_sessions || 0,
      todayAnswers: practice?.today_answers || 0,
      weekAnswers: practice?.week_answers || 0,
      reviewAnswers: practice?.review_answers || 0,
    },
    coverage: {
      totalWords: coverage?.total_words || 0,
      withImage: coverage?.with_image || 0,
      approvedImages: coverage?.approved_images || 0,
      pendingImages: coverage?.pending_images || 0,
      imageRate: coverage?.total_words
        ? Math.round(((coverage.with_image || 0) / coverage.total_words) * 100)
        : 0,
    },
    incentives: {
      rules: coverage?.rules || 0,
      familiesWithRules: coverage?.families_with_rules || 0,
      usageRate: coverage?.families
        ? Math.round(((coverage.families_with_rules || 0) / coverage.families) * 100)
        : 0,
      pendingEvents: coverage?.pending_events || 0,
    },
    recentEvents: (recent || []).map((row) => ({
      id: row.id,
      studentName: row.student_name,
      triggerType: row.trigger_type,
      rewardDescription: row.reward_description,
      triggeredAt: row.triggered_at,
      status: row.status,
    })),
  })
})

const textbookSchema = z.object({
  name: z.string().trim().min(1, '请填写课本名称').max(100),
  version: z.string().trim().min(1, '请填写教材版本').max(50),
  grade: z.string().trim().min(1, '请选择年级').max(20),
  semester: z.string().trim().min(1, '请选择学期').max(20),
  status: z.enum(['draft', 'published', 'archived']).default('draft'),
  coverColor: z.enum(['forest', 'ocean', 'clay', 'plum', 'sand']).default('forest'),
})

admin.get('/textbooks', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT t.*,
       (SELECT COUNT(*) FROM unit u WHERE u.textbook_id = t.id) AS unit_count,
       (SELECT COUNT(DISTINCT uw.word_id) FROM unit u
         JOIN unit_word uw ON uw.unit_id = u.id WHERE u.textbook_id = t.id) AS word_count
     FROM textbook t ORDER BY t.grade, t.semester, t.name`,
  ).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      name: row.name,
      version: row.version,
      grade: row.grade,
      semester: row.semester,
      status: row.status,
      coverColor: row.cover_color,
      unitCount: row.unit_count,
      wordCount: row.word_count,
      createdAt: row.created_at,
    })),
  })
})

admin.post('/textbooks', async (c) => {
  const body = await parseBody(c, textbookSchema)
  const id = uuid('tb')
  await c.env.DB.prepare(
    `INSERT INTO textbook (id, name, version, grade, semester, status, cover_color)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, body.name, body.version, body.grade, body.semester, body.status, body.coverColor).run()
  return c.json({ id }, 201)
})

admin.patch('/textbooks/:id', async (c) => {
  const body = await parseBody(c, textbookSchema.partial())
  const updates: string[] = []
  const values: unknown[] = []
  const map: Record<string, string> = {
    name: 'name', version: 'version', grade: 'grade', semester: 'semester',
    status: 'status', coverColor: 'cover_color',
  }
  for (const [key, column] of Object.entries(map)) {
    const value = (body as Record<string, unknown>)[key]
    if (value !== undefined) {
      updates.push(`${column} = ?`)
      values.push(value)
    }
  }
  if (!updates.length) return c.json({ ok: true })
  updates.push('updated_at = ?')
  values.push(nowIso(), c.req.param('id'))
  await c.env.DB.prepare(`UPDATE textbook SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  return c.json({ ok: true })
})

admin.delete('/textbooks/:id', async (c) => {
  const usage = await c.env.DB.prepare(
    'SELECT COUNT(*) AS total FROM practice_session WHERE textbook_id = ?',
  ).bind(c.req.param('id')).first<{ total: number }>()
  if (usage?.total) {
    await c.env.DB.prepare(
      `UPDATE textbook SET status = 'archived', updated_at = ? WHERE id = ?`,
    ).bind(nowIso(), c.req.param('id')).run()
    return c.json({ ok: true, archived: true })
  }
  await c.env.DB.prepare('DELETE FROM textbook WHERE id = ?').bind(c.req.param('id')).run()
  return c.json({ ok: true })
})

admin.get('/textbooks/:id/units', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.*,
       (SELECT COUNT(*) FROM unit_word uw WHERE uw.unit_id = u.id AND uw.enabled = 1) AS word_count
     FROM unit u WHERE u.textbook_id = ?
     ORDER BY u.sort_order, u.unit_no`,
  ).bind(c.req.param('id')).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      textbookId: row.textbook_id,
      unitNo: row.unit_no,
      unitName: row.unit_name,
      sortOrder: row.sort_order,
      wordCount: row.word_count,
    })),
  })
})

const unitSchema = z.object({
  textbookId: z.string().min(1),
  unitNo: z.number().int().min(1).max(999),
  unitName: z.string().trim().min(1, '请填写单元名称').max(100),
  sortOrder: z.number().int().min(0).default(0),
})

admin.post('/units', async (c) => {
  const body = await parseBody(c, unitSchema)
  const id = uuid('un')
  await c.env.DB.prepare(
    `INSERT INTO unit (id, textbook_id, unit_no, unit_name, sort_order)
     VALUES (?, ?, ?, ?, ?)`,
  ).bind(id, body.textbookId, body.unitNo, body.unitName, body.sortOrder).run()
  return c.json({ id }, 201)
})

admin.patch('/units/:id', async (c) => {
  const body = await parseBody(c, unitSchema.partial())
  const updates: string[] = []
  const values: unknown[] = []
  for (const [key, column] of Object.entries({
    textbookId: 'textbook_id', unitNo: 'unit_no', unitName: 'unit_name', sortOrder: 'sort_order',
  })) {
    const value = (body as Record<string, unknown>)[key]
    if (value !== undefined) {
      updates.push(`${column} = ?`)
      values.push(value)
    }
  }
  if (!updates.length) return c.json({ ok: true })
  values.push(c.req.param('id'))
  await c.env.DB.prepare(`UPDATE unit SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  return c.json({ ok: true })
})

admin.delete('/units/:id', async (c) => {
  await c.env.DB.prepare('DELETE FROM unit WHERE id = ?').bind(c.req.param('id')).run()
  return c.json({ ok: true })
})

admin.get('/units', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.textbook_id, u.unit_no, u.unit_name, u.sort_order,
       t.name AS textbook_name, t.grade, t.semester
     FROM unit u JOIN textbook t ON t.id = u.textbook_id
     ORDER BY t.grade, t.semester, u.sort_order, u.unit_no`,
  ).all<{
    id: string
    textbook_id: string
    unit_no: number
    unit_name: string
    sort_order: number
    textbook_name: string
    grade: string
    semester: string
  }>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      textbookId: row.textbook_id,
      unitNo: row.unit_no,
      unitName: row.unit_name,
      sortOrder: row.sort_order,
      textbookName: row.textbook_name,
      grade: row.grade,
      semester: row.semester,
    })),
  })
})

admin.get('/units/:id/words', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ${ADMIN_WORD_COLUMNS}, uw.sort_order AS unit_sort
     FROM unit_word uw JOIN word w ON w.id = uw.word_id
     WHERE uw.unit_id = ? ORDER BY uw.sort_order, w.spelling`,
  ).bind(c.req.param('id')).all<AdminWordRow & { unit_sort: number }>()
  return c.json({
    data: (results || []).map((row) => ({ ...mapAdminWord(row), sortOrder: row.unit_sort })),
  })
})

// 单词拼写只支持英文字母、空格、连字符、撇号与句末标点；匹配时不区分大小写，
// 但新词按用户输入的大小写原样入库（I、Ms、April 这类词首字母大写是有意义的，
// 库里本来就是这么存的；全小写会把 Christmas 这类专有名词写错）。
// 句点只允许两种形态：缩写里的单点（a.m.、U.S.A.，末尾可带一点），
// 以及课本句型里的占位符“...”（have ... class，两边须有空格与字母），
// 单独的“...”、连续多点、首尾多余符号仍拦住。
// 句末标点（. ! ?）只允许一个、放在末尾，如 What a nice day!、How are you?。
// 句末省略号“...”也允许，须有空格隔开，如 it's time to ...（未完成句型）；
// 不带空格的“...”（如 have...）仍拦住。
const SPELLING_PATTERN = /^[A-Za-z]+(?:[ '-][A-Za-z]+|\.[A-Za-z]+| \.\.\. [A-Za-z]+)*(?: \.\.\.|[.!?])?$/

type ResolveWordResult =
  | { ok: true; wordId: string; created: boolean; spelling: string }
  | { ok: false; status: 400 | 502 | 503; message: string }

// 按拼写找词：库中有则直接用（大小写不敏感匹配，保留库里原有拼写）；
// 库中没有则调 AI 建词（按输入大小写原样入库）后再用。
async function resolveWordForUnit(
  env: AppEnv['Bindings'],
  input: string,
): Promise<ResolveWordResult> {
  const spelling = input.trim()
  if (!spelling || !SPELLING_PATTERN.test(spelling)) {
    return { ok: false, status: 400, message: '拼写只支持英文字母、空格、连字符、撇号与句末标点（. ! ? 或 ...）' }
  }
  // 先精确匹配（走 idx_word_spelling 索引，1 行）；大小写不一致时再回落到
  // LOWER() 全表扫——直接 LOWER() 查每次都要扫整个单词表（1667 行）。
  let found = await env.DB.prepare(
    'SELECT id, spelling, enabled FROM word WHERE spelling = ?',
  ).bind(spelling).first<{ id: string; spelling: string; enabled: number }>()
  if (!found) {
    found = await env.DB.prepare(
      'SELECT id, spelling, enabled FROM word WHERE LOWER(spelling) = LOWER(?)',
    ).bind(spelling).first<{ id: string; spelling: string; enabled: number }>()
  }
  if (found) {
    if (!found.enabled) return { ok: false, status: 400, message: '该单词已在库中但已停用，请先在单词库启用' }
    return { ok: true, wordId: found.id, created: false, spelling: found.spelling }
  }
  if (!env.AI) return { ok: false, status: 503, message: 'AI 自动补充未启用，请先在 wrangler.jsonc 配置 AI 绑定' }
  try {
    const enrichment = await enrichWordWithAI(env, spelling)
    const wordId = uuid('w')
    // 与 POST /admin/words 的建词字段一致。
    await env.DB.prepare(
      `INSERT INTO word (id, spelling, phonetic, pos, chinese_def, english_def, difficulty,
        has_image, enabled, examples, collocations)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
    ).bind(
      wordId,
      spelling,
      enrichment.phonetic,
      enrichment.pos,
      enrichment.chineseDef,
      enrichment.englishDef,
      enrichment.difficulty,
      JSON.stringify(enrichment.examples),
      JSON.stringify(enrichment.collocations),
    ).run()
    return { ok: true, wordId, created: true, spelling }
  } catch (error) {
    return { ok: false, status: 502, message: error instanceof Error ? error.message : 'AI 补充失败，请稍后重试' }
  }
}

admin.post('/units/:id/words', async (c) => {
  const body = await parseBody(c, z.object({
    wordId: z.string().min(1).optional(),
    // 传 spelling 时：先按拼写（不区分大小写）查库，有则直接挂入；
    // 库中没有则调用 AI 加词（与 POST /admin/words 的 autoFill 同款补充）建词后再挂入。
    spelling: z.string().trim().min(1).max(80).optional(),
    sortOrder: z.number().int().min(0).optional(),
  }))
  let wordId = body.wordId
  let created = false
  if (!wordId) {
    if (!body.spelling?.trim()) return c.json({ error: '请指定单词' }, 400)
    const resolved = await resolveWordForUnit(c.env, body.spelling)
    if (!resolved.ok) return c.json({ error: resolved.message }, resolved.status)
    wordId = resolved.wordId
    created = resolved.created
  }
  const max = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max FROM unit_word WHERE unit_id = ?',
  ).bind(c.req.param('id')).first<{ max: number }>()
  const result = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO unit_word (id, unit_id, word_id, sort_order, enabled)
     VALUES (?, ?, ?, ?, 1)`,
  ).bind(uuid('uw'), c.req.param('id'), wordId, body.sortOrder ?? (max?.max || 0) + 1).run()
  if (!result.meta.changes) return c.json({ error: '该单词已在单元中' }, 409)
  return c.json({ ok: true, wordId, created, aiFilled: created }, 201)
})

// 批量加词：每行一个单词。逐行处理、逐词返回结果，失败的行不影响其他行；
// 已在单元的词、批次内重复的词都只报告不报错，重新粘贴剩余部分可断点续加。
admin.post('/units/:id/words/batch', async (c) => {
  const body = await parseBody(c, z.object({
    spellings: z.array(z.string()).min(1).max(100),
  }))
  const max = await c.env.DB.prepare(
    'SELECT COALESCE(MAX(sort_order), 0) AS max FROM unit_word WHERE unit_id = ?',
  ).bind(c.req.param('id')).first<{ max: number }>()
  let nextOrder = (max?.max || 0) + 1
  const seen = new Set<string>()
  type BatchWordResult = {
    spelling: string
    status: 'added' | 'ai_created' | 'exists' | 'duplicate' | 'skipped' | 'failed'
    message?: string
  }
  const results: BatchWordResult[] = []
  for (const raw of body.spellings) {
    const spelling = raw.trim()
    if (!spelling) {
      results.push({ spelling: raw, status: 'skipped', message: '空行' })
      continue
    }
    const key = spelling.toLowerCase()
    if (seen.has(key)) {
      results.push({ spelling, status: 'duplicate', message: '本批次重复' })
      continue
    }
    seen.add(key)
    const resolved = await resolveWordForUnit(c.env, spelling)
    if (!resolved.ok) {
      results.push({ spelling, status: 'failed', message: resolved.message })
      continue
    }
    const result = await c.env.DB.prepare(
      `INSERT OR IGNORE INTO unit_word (id, unit_id, word_id, sort_order, enabled)
       VALUES (?, ?, ?, ?, 1)`,
    ).bind(uuid('uw'), c.req.param('id'), resolved.wordId, nextOrder).run()
    if (!result.meta.changes) {
      results.push({ spelling: resolved.spelling, status: 'exists', message: '已在单元中' })
    } else {
      nextOrder += 1
      results.push({ spelling: resolved.spelling, status: resolved.created ? 'ai_created' : 'added' })
    }
  }
  const count = (status: BatchWordResult['status']) => results.filter((r) => r.status === status).length
  return c.json({
    ok: true,
    results,
    summary: {
      added: count('added'),
      aiCreated: count('ai_created'),
      exists: count('exists'),
      duplicate: count('duplicate'),
      skipped: count('skipped'),
      failed: count('failed'),
    },
  }, 201)
})

admin.delete('/units/:id/words/:wordId', async (c) => {
  await c.env.DB.prepare(
    'DELETE FROM unit_word WHERE unit_id = ? AND word_id = ?',
  ).bind(c.req.param('id'), c.req.param('wordId')).run()
  return c.json({ ok: true })
})

admin.get('/words', async (c) => {
  const search = c.req.query('search')?.trim()
  const hasImage = c.req.query('hasImage')
  const enabled = c.req.query('enabled')
  const page = queryInt(c.req.query('page'), 1, 1, 10000)
  const limit = queryInt(c.req.query('limit'), 20, 1, 100)
  const conditions: string[] = ['1 = 1']
  const values: unknown[] = []
  if (search) {
    // 完全匹配：拼写不区分大小写、中文释义精确匹配；两个分支都走索引
    // （spelling_lower 生成列索引、chinese_def 索引，迁移 0010），
    // 不再用 LIKE '%...%' 全表扫。
    conditions.push('(w.spelling_lower = ? OR w.chinese_def = ?)')
    values.push(search.toLowerCase(), search)
  }
  if (hasImage === 'true' || hasImage === 'false') {
    conditions.push('w.has_image = ?')
    values.push(hasImage === 'true' ? 1 : 0)
  }
  if (enabled === 'true' || enabled === 'false') {
    conditions.push('w.enabled = ?')
    values.push(enabled === 'true' ? 1 : 0)
  }
  const where = conditions.join(' AND ')
  // 总数 COUNT 无筛选时要扫全部词库（2251 行），翻页每页都付一遍。
  // 按筛选条件内存缓存 5 分钟；单词增删改时主动失效本 isolate 的缓存，
  // 其他 isolate 最多旧 5 分钟（只影响分页总数显示，不影响列表内容）。
  const countKey = `${where}|${values.join('|')}`
  const cachedCount = wordCountCache.get(countKey)
  let totalValue: number
  if (cachedCount && Date.now() - cachedCount.at < WORD_COUNT_CACHE_TTL_MS) {
    totalValue = cachedCount.total
  } else {
    const total = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total FROM word w WHERE ${where}`,
    ).bind(...values).first<{ total: number }>()
    totalValue = total?.total || 0
    wordCountCache.set(countKey, { at: Date.now(), total: totalValue })
  }
  // 搜索已是完全匹配，无需再把精确拼写顶到前面。
  // ORDER BY 走 idx_word_updated_spelling（迁移 0024），只读当页行，
  // 不再全表扫 + 排序。
  const orderBy = 'w.updated_at DESC, w.spelling'
  const { results } = await c.env.DB.prepare(
    `SELECT ${ADMIN_WORD_COLUMNS} FROM word w WHERE ${where}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
  ).bind(...values, limit, (page - 1) * limit).all<AdminWordRow>()
  return c.json({
    data: (results || []).map(mapAdminWord),
    total: totalValue,
    page,
    limit,
  })
})

const exampleSchema = z.object({
  en: z.string().trim().min(1).max(300),
  zh: z.string().trim().max(300).optional(),
})
const collocationSchema = z.object({
  phrase: z.string().trim().min(1).max(100),
  zh: z.string().trim().max(100).optional(),
})

const wordSchema = z.object({
  spelling: z.string().trim().min(1, '请填写单词拼写').max(80),
  phonetic: z.string().trim().max(80).nullable().optional(),
  pos: z.string().trim().max(30).nullable().optional(),
  chineseDef: z.string().trim().min(1, '请填写中文释义').max(300),
  englishDef: z.string().trim().max(500).nullable().optional(),
  difficulty: z.number().int().min(1).max(5).default(1),
  enabled: z.boolean().default(true),
  examples: z.array(exampleSchema).max(10).default([]),
  collocations: z.array(collocationSchema).max(10).default([]),
})

/** 新增单词：允许只填拼写，其余留空字段由 Workers AI 补充。 */
const wordCreateSchema = wordSchema.extend({
  chineseDef: z.string().trim().max(300).optional(),
  difficulty: z.number().int().min(1).max(5).optional(),
  autoFill: z.boolean().default(false),
})

admin.get('/words/:id', async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT ${ADMIN_WORD_COLUMNS} FROM word w WHERE w.id = ?`,
  ).bind(c.req.param('id')).first<AdminWordRow>()
  if (!row) return c.json({ error: '单词不存在' }, 404)
  return c.json({ data: mapAdminWord(row) })
})

admin.post('/words', async (c) => {
  const body = await parseBody(c, wordCreateSchema)
  let { phonetic, pos, chineseDef, englishDef, difficulty, examples, collocations } = body

  if (body.autoFill) {
    if (!c.env.AI) return c.json({ error: 'AI 自动补充未启用，请先在 wrangler.jsonc 配置 AI 绑定' }, 503)
    try {
      const enrichment = await enrichWordWithAI(c.env, body.spelling)
      phonetic = phonetic || enrichment.phonetic
      pos = pos || enrichment.pos
      chineseDef = chineseDef || enrichment.chineseDef
      englishDef = englishDef || enrichment.englishDef
      difficulty = difficulty ?? enrichment.difficulty
      if (!examples.length) examples = enrichment.examples
      if (!collocations.length) collocations = enrichment.collocations
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'AI 补充失败，请稍后重试' }, 502)
    }
  }
  if (!chineseDef) return c.json({ error: '请填写中文释义，或开启 AI 自动补充' }, 400)

  const id = uuid('w')
  await c.env.DB.prepare(
    `INSERT INTO word (id, spelling, phonetic, pos, chinese_def, english_def, difficulty,
      has_image, enabled, examples, collocations)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).bind(
    id,
    body.spelling,
    phonetic || null,
    pos || null,
    chineseDef,
    englishDef || null,
    difficulty ?? 1,
    body.enabled ? 1 : 0,
    JSON.stringify(examples),
    JSON.stringify(collocations),
  ).run()
  wordCountCache.clear()
  return c.json({ id, aiFilled: body.autoFill }, 201)
})

admin.patch('/words/:id', async (c) => {
  const body = await parseBody(c, wordSchema.partial())
  const map: Record<string, string> = {
    spelling: 'spelling', phonetic: 'phonetic', pos: 'pos', chineseDef: 'chinese_def',
    englishDef: 'english_def', difficulty: 'difficulty',
    enabled: 'enabled',
  }
  const updates: string[] = []
  const values: unknown[] = []
  for (const [key, column] of Object.entries(map)) {
    const value = (body as Record<string, unknown>)[key]
    if (value !== undefined) {
      updates.push(`${column} = ?`)
      values.push(key === 'enabled' ? (value ? 1 : 0) : value)
    }
  }
  if (body.examples !== undefined) {
    updates.push('examples = ?')
    values.push(JSON.stringify(body.examples))
  }
  if (body.collocations !== undefined) {
    updates.push('collocations = ?')
    values.push(JSON.stringify(body.collocations))
  }
  if (!updates.length) return c.json({ ok: true })
  updates.push('updated_at = ?')
  values.push(nowIso(), c.req.param('id'))
  await c.env.DB.prepare(`UPDATE word SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  wordCountCache.clear()
  return c.json({ ok: true })
})

admin.delete('/words/:id', async (c) => {
  const usage = await c.env.DB.prepare(
    'SELECT COUNT(*) AS total FROM practice_record WHERE word_id = ?',
  ).bind(c.req.param('id')).first<{ total: number }>()
  if (usage?.total) {
    await c.env.DB.prepare(
      'UPDATE word SET enabled = 0, updated_at = ? WHERE id = ?',
    ).bind(nowIso(), c.req.param('id')).run()
    wordCountCache.clear()
    return c.json({ ok: true, disabled: true })
  }
  await c.env.DB.prepare('DELETE FROM word WHERE id = ?').bind(c.req.param('id')).run()
  wordCountCache.clear()
  return c.json({ ok: true })
})

admin.post('/words/import', async (c) => {
  const body = await parseBody(c, z.object({
    csv: z.string().optional(),
    rows: z.array(z.record(z.string(), z.string())).optional(),
    unitId: z.string().optional(),
  }))
  let rows = body.rows || []
  if (body.csv) rows = parseCsv(body.csv)
  if (!rows.length) return c.json({ error: '没有可导入的数据' }, 400)
  if (rows.length > 500) return c.json({ error: '单次最多导入 500 条' }, 400)

  let imported = 0
  let linked = 0
  const errors: Array<{ row: number; message: string }> = []

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    const spelling = row.spelling || row['单词'] || row['拼写'] || ''
    const chineseDef = row.chinese_def || row['中文释义'] || row['释义'] || ''
    if (!spelling || !chineseDef) {
      errors.push({ row: index + 2, message: '缺少 spelling 或 chinese_def' })
      continue
    }
    const examplesCell = row.examples || row['例句'] || ''
    const collocationsCell = row.collocations || row['搭配'] || ''
    const examples = examplesCell.trim().startsWith('[')
      ? safeJson<Array<{ en: string; zh?: string }>>(examplesCell, [])
      : parseListCell(examplesCell).map((en) => ({ en }))
    const collocations = collocationsCell.trim().startsWith('[')
      ? safeJson<Array<{ phrase: string; zh?: string }>>(collocationsCell, [])
      : parseListCell(collocationsCell).map((phrase) => ({ phrase }))
    const difficulty = Math.min(5, Math.max(1, Number(row.difficulty || row['难度'] || 1) || 1))

    try {
      const id = uuid('w')
      await c.env.DB.prepare(
        `INSERT INTO word (id, spelling, phonetic, pos, chinese_def, english_def,
          difficulty, has_image, enabled, examples, collocations)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
      ).bind(
        id,
        spelling,
        row.phonetic || row['音标'] || null,
        row.pos || row['词性'] || null,
        chineseDef,
        row.english_def || row['英文释义'] || null,
        difficulty,
        JSON.stringify(examples),
        JSON.stringify(collocations),
      ).run()
      imported += 1
      const unitId = row.unit_id || row.unitId || body.unitId
      if (unitId) {
        const max = await c.env.DB.prepare(
          'SELECT COALESCE(MAX(sort_order), 0) AS max FROM unit_word WHERE unit_id = ?',
        ).bind(unitId).first<{ max: number }>()
        await c.env.DB.prepare(
          `INSERT OR IGNORE INTO unit_word (id, unit_id, word_id, sort_order, enabled)
           VALUES (?, ?, ?, ?, 1)`,
        ).bind(uuid('uw'), unitId, id, (max?.max || 0) + 1).run()
        linked += 1
      }
    } catch (error) {
      errors.push({ row: index + 2, message: error instanceof Error ? error.message : '导入失败' })
    }
  }

  wordCountCache.clear()
  return c.json({ imported, linked, errors })
})

// 图片审核按课本过滤：出版社（textbook.version）+ 年级（grade）+ 上下册（semester），
// 三个维度可任意组合，空表示不限。词挂多本课本时命中任一即出现，EXISTS 保证一图一行不重复。
function textbookFilter(c: { req: { query: (key: string) => string | undefined } }, wordIdExpr: string) {
  const conditions: string[] = []
  const binds: unknown[] = []
  for (const [param, column] of [['version', 't.version'], ['grade', 't.grade'], ['semester', 't.semester']] as const) {
    const value = c.req.query(param) || ''
    if (value) {
      conditions.push(`${column} = ?`)
      binds.push(value)
    }
  }
  if (!conditions.length) return { clause: '', binds }
  return {
    clause: `AND EXISTS (
       SELECT 1 FROM unit_word uw
       JOIN unit u ON u.id = uw.unit_id
       JOIN textbook t ON t.id = u.textbook_id
       WHERE uw.word_id = ${wordIdExpr} AND uw.enabled = 1 AND ${conditions.join(' AND ')}
     )`,
    binds,
  }
}

admin.get('/images', async (c) => {
  const status = c.req.query('status') || 'pending'
  const unitId = c.req.query('unitId') || ''
  const joinUnit = unitId
    ? 'JOIN unit_word uw ON uw.word_id = wi.word_id AND uw.unit_id = ? AND uw.enabled = 1'
    : ''
  const filter = textbookFilter(c, 'wi.word_id')
  const binds: unknown[] = [...(unitId ? [unitId] : []), status, ...filter.binds]
  const { results } = await c.env.DB.prepare(
    `SELECT wi.*, w.spelling, w.chinese_def
     FROM word_image wi JOIN word w ON w.id = wi.word_id ${joinUnit}
     WHERE wi.status = ? ${filter.clause} ORDER BY wi.created_at DESC LIMIT 200`,
  ).bind(...binds).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      wordId: row.word_id,
      spelling: row.spelling,
      chineseDef: row.chinese_def,
      imageUrl: row.image_url,
      r2Key: row.r2_key,
      uploadMethod: row.upload_method,
      status: row.status,
      source: row.source,
      license: row.license,
      creator: row.creator,
      attribution: row.attribution,
      reviewNote: row.review_note,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
    })),
  })
})

admin.get('/images/missing', async (c) => {
  const filter = textbookFilter(c, 'w.id')
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.spelling, w.chinese_def, w.phonetic,
       (SELECT wi.status FROM word_image wi WHERE wi.word_id = w.id
         ORDER BY wi.created_at DESC LIMIT 1) AS latest_status,
       (SELECT COUNT(*) FROM word_image wi WHERE wi.word_id = w.id) AS image_count
     FROM word w
     WHERE w.enabled = 1 AND NOT EXISTS (
       SELECT 1 FROM word_image wi WHERE wi.word_id = w.id AND wi.status = 'approved'
     ) ${filter.clause}
     ORDER BY w.has_image ASC, w.spelling LIMIT 200`,
  ).bind(...filter.binds).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      spelling: row.spelling,
      chineseDef: row.chinese_def,
      phonetic: row.phonetic,
      latestStatus: row.latest_status,
      imageCount: row.image_count,
    })),
  })
})

admin.get('/words/:id/images', async (c) => {
  const { results } = await c.env.DB.prepare(
    'SELECT * FROM word_image WHERE word_id = ? ORDER BY created_at DESC',
  ).bind(c.req.param('id')).all<Record<string, unknown>>()
  return c.json({ data: results || [] })
})

// ---- 单词音频：当前音频 / 备选录音 / 更换 / 标记无效 ----

// 单词当前音频（最新一条已通过的 word_audio 记录，没有则为 null；待审的不算）。
admin.get('/words/:id/audio', async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT audio_url, pronunciation_type, source, created_at FROM word_audio
     WHERE word_id = ? AND status = 'approved' ORDER BY created_at DESC LIMIT 1`,
  ).bind(c.req.param('id')).first<{
    audio_url: string
    pronunciation_type: string
    source: string
    created_at: string
  }>()
  if (!row) return c.json({ data: null })
  return c.json({
    data: {
      audioUrl: row.audio_url,
      pronunciationType: row.pronunciation_type,
      source: row.source,
      createdAt: row.created_at,
    },
  })
})

// 备选录音：三路（词典 / Wiktionary / Lingua Libre）并行找 MP3 候选，供管理端试听后换源。
admin.get('/words/:id/audio/candidates', async (c) => {
  const word = await c.env.DB.prepare(
    'SELECT id, spelling FROM word WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; spelling: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  const candidates = await listAudioCandidates(word.spelling)
  return c.json({ data: candidates })
})

// 更换音频：下载候选 MP3 并校验，覆盖 R2 文件，更新 word_audio 记录。
// 音频地址带版本号（?v=N）：音频响应是一年 immutable 缓存，不换地址的话
// 之前听过的设备还会放旧录音；版本号 +1 同时让单元单词内容指纹变化，
// 客户端缓存的单词列表也会自动刷新。
admin.post('/words/:id/audio/switch', async (c) => {
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare(
    'SELECT id, spelling FROM word WHERE id = ?',
  ).bind(wordId).first<{ id: string; spelling: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  const body = await parseBody(c, z.object({
    url: z.string().url().max(500),
    pronunciationType: z.string().max(10),
    source: z.string().max(40),
  }))
  // 只接受可信的音频来源域名，避免被人利用本接口当任意文件下载跳板。
  let host = ''
  try {
    host = new URL(body.url).hostname
  } catch {
    return c.json({ error: '音频地址无效' }, 400)
  }
  if (!['upload.wikimedia.org', 'api.dictionaryapi.dev'].includes(host)) {
    return c.json({ error: '不支持的音频来源' }, 400)
  }
  if (!c.env.IMAGES) return c.json({ error: '音频存储未配置' }, 503)
  let buf: ArrayBuffer
  try {
    buf = await downloadVerifiedMp3(body.url)
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '音频下载失败' }, 502)
  }
  await c.env.IMAGES.put(`audio/${wordId}.mp3`, buf, { httpMetadata: { contentType: 'audio/mpeg' } })
  const current = await c.env.DB.prepare(
    'SELECT id, audio_url FROM word_audio WHERE word_id = ? AND status = \'approved\' ORDER BY created_at DESC LIMIT 1',
  ).bind(wordId).first<{ id: string; audio_url: string }>()
  const versionMatch = current?.audio_url?.match(/[?&]v=(\d+)/)
  const version = (versionMatch ? parseInt(versionMatch[1], 10) : 1) + 1
  const origin = new URL(c.req.url).origin
  const audioUrl = `${origin}/api/audio/${wordId}?v=${version}`
  const now = nowIso()
  let rowId: string
  if (current) {
    await c.env.DB.prepare(
      'UPDATE word_audio SET audio_url = ?, pronunciation_type = ?, source = ?, status = \'approved\', created_at = ? WHERE id = ?',
    ).bind(audioUrl, body.pronunciationType, body.source, now, current.id).run()
    rowId = current.id
  } else {
    rowId = uuid('wa')
    await c.env.DB.prepare(
      'INSERT INTO word_audio (id, word_id, audio_url, pronunciation_type, source, status, created_at) VALUES (?, ?, ?, ?, ?, \'approved\', ?)',
    ).bind(rowId, wordId, audioUrl, body.pronunciationType, body.source, now).run()
  }
  // 管理员手动换了源，同词的其他待审 AI 音频作废（不再出现在审批列表里）。
  await c.env.DB.prepare(
    'UPDATE word_audio SET status = \'rejected\', reviewed_at = ? WHERE word_id = ? AND status = \'pending\' AND id <> ?',
  ).bind(now, wordId, rowId).run()
  return c.json({ data: { audioUrl, pronunciationType: body.pronunciationType, source: body.source, createdAt: now } })
})

// 标记音频无效：删掉该词的全部录音记录，听音题不再出它、播放按钮消失。
// R2 里的文件保留，需要时重新换源即可恢复，不用重新上传。
admin.delete('/words/:id/audio', async (c) => {
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare('SELECT id FROM word WHERE id = ?').bind(wordId).first<{ id: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  await c.env.DB.prepare('DELETE FROM word_audio WHERE word_id = ?').bind(wordId).run()
  return c.json({ ok: true })
})

// ---- AI 音频审批：待审列表 / 单张审核 / 批量审核 ----
// 与图片审核同款语义：status 待审 pending，通过 approved，驳回 rejected。
// 只有 approved 的行才会用于出题与播放（audioUrl 子查询与 /api/audio 路由都只认 approved）。

// 待审/已通过/已驳回音频列表（默认待审），可按单元筛选。
admin.get('/audio/pending', async (c) => {
  const status = c.req.query('status') || 'pending'
  if (!['pending', 'approved', 'rejected'].includes(status)) {
    return c.json({ error: '状态无效' }, 400)
  }
  const unitId = c.req.query('unitId') || ''
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '200', 10) || 200, 1), 500)
  const origin = new URL(c.req.url).origin
  const { results } = await c.env.DB.prepare(
    `SELECT wa.id, wa.word_id, wa.audio_url, wa.pronunciation_type, wa.source, wa.status,
       wa.review_note, wa.created_at, wa.reviewed_at,
       w.spelling, w.chinese_def, w.phonetic
     FROM word_audio wa JOIN word w ON w.id = wa.word_id
     WHERE wa.status = ?${unitId ? ' AND EXISTS (SELECT 1 FROM unit_word uw WHERE uw.word_id = wa.word_id AND uw.unit_id = ? AND uw.enabled = 1)' : ''}
     ORDER BY wa.created_at DESC LIMIT ?`,
  ).bind(...(unitId ? [status, unitId, limit] : [status, limit])).all<{
    id: string
    word_id: string
    audio_url: string
    pronunciation_type: string
    source: string | null
    status: string
    review_note: string | null
    created_at: string
    reviewed_at: string | null
    spelling: string
    chinese_def: string
    phonetic: string | null
  }>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      wordId: row.word_id,
      spelling: row.spelling,
      chineseDef: row.chinese_def,
      phonetic: row.phonetic,
      audioUrl: row.audio_url,
      reviewUrl: `${origin}/api/audio/review/${row.word_id}`,
      pronunciationType: row.pronunciation_type,
      source: row.source,
      status: row.status,
      reviewNote: row.review_note,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
    })),
  })
})

// 单张审核：通过或驳回一条待审音频。
admin.patch('/audio/:id', async (c) => {
  const body = await parseBody(c, z.object({
    status: z.enum(['approved', 'rejected']),
    note: z.string().max(300).optional(),
  }))
  const row = await c.env.DB.prepare(
    'SELECT id, word_id, status FROM word_audio WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; word_id: string; status: string }>()
  if (!row) return c.json({ error: '音频不存在' }, 404)
  if (row.status !== 'pending') return c.json({ error: '该音频已审核过' }, 400)
  const now = nowIso()
  if (body.status === 'approved') {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE word_audio SET status = 'replaced'
         WHERE word_id = ? AND id <> ? AND status = 'approved'`,
      ).bind(row.word_id, row.id),
      c.env.DB.prepare(
        `UPDATE word_audio SET status = 'approved', review_note = ?, reviewed_at = ?
         WHERE id = ?`,
      ).bind(body.note || null, now, row.id),
    ])
  } else {
    await c.env.DB.prepare(
      `UPDATE word_audio SET status = 'rejected', review_note = ?, reviewed_at = ?
       WHERE id = ?`,
    ).bind(body.note || null, now, row.id).run()
  }
  return c.json({ ok: true })
})

// 批量审核：一次通过/驳回一批待审音频，语义与单张 PATCH /audio/:id 完全一致。
// 只处理当前仍为 pending 的行，重复提交不会重复生效；ids 最多 200 个。
admin.post('/audio/batch-review', async (c) => {
  const body = await parseBody(c, z.object({
    ids: z.array(z.string().min(1)).min(1).max(200),
    status: z.enum(['approved', 'rejected']),
    note: z.string().max(300).optional(),
  }))
  const rows: { id: string; word_id: string }[] = []
  const ID_CHUNK = 100
  for (let i = 0; i < body.ids.length; i += ID_CHUNK) {
    const chunk = body.ids.slice(i, i + ID_CHUNK)
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await c.env.DB.prepare(
      `SELECT id, word_id FROM word_audio
       WHERE id IN (${placeholders}) AND status = 'pending'`,
    ).bind(...chunk).all<{ id: string; word_id: string }>()
    rows.push(...(results || []))
  }
  if (!rows.length) return c.json({ ok: true, updated: 0, words: 0 })
  const now = nowIso()
  const CHUNK = 25
  if (body.status === 'approved') {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      const statements = []
      for (const row of chunk) {
        statements.push(
          c.env.DB.prepare(
            `UPDATE word_audio SET status = 'replaced'
             WHERE word_id = ? AND id <> ? AND status = 'approved'`,
          ).bind(row.word_id, row.id),
          c.env.DB.prepare(
            `UPDATE word_audio SET status = 'approved', review_note = ?, reviewed_at = ?
             WHERE id = ?`,
          ).bind(body.note || null, now, row.id),
        )
      }
      await c.env.DB.batch(statements)
    }
  } else {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      const statements = chunk.map((row) => c.env.DB.prepare(
        `UPDATE word_audio SET status = 'rejected', review_note = ?, reviewed_at = ?
         WHERE id = ?`,
      ).bind(body.note || null, now, row.id))
      await c.env.DB.batch(statements)
    }
  }
  return c.json({ ok: true, updated: rows.length, words: new Set(rows.map((row) => row.word_id)).size })
})

// AI 生成音频：给指定单词用 Oracle 自建 MeloTTS 生成一段英文发音，
// 覆盖 R2 文件并直接设为已通过（管理员在换源弹窗里主动点的，等同于当场拍板）。
// 引擎是 melotts.ikber.cc（Cloudflare Tunnel 后的 Oracle 服务），说话人/语速由
// 管理员在弹窗里选，默认 EN-US / 0.8。MeloTTS 调不通直接报 502，不做任何兜底。
// 拼写里的 "..." 占位符读不出来，先替换为空格再生成。
const MELO_TTS_SPEAKERS = ['EN-US', 'EN-BR', 'EN_INDIA', 'EN-AU', 'EN-Default'] as const

admin.post('/words/:id/audio/generate-ai', async (c) => {
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare(
    'SELECT id, spelling FROM word WHERE id = ?',
  ).bind(wordId).first<{ id: string; spelling: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  if (!c.env.MELO_TTS_TOKEN) return c.json({ error: 'MeloTTS 未配置（缺少 MELO_TTS_TOKEN）' }, 503)
  if (!c.env.IMAGES) return c.json({ error: '音频存储未配置' }, 503)
  const body = await c.req.json().catch(() => ({})) as { speaker?: unknown; speed?: unknown }
  const speaker = typeof body.speaker === 'string' && (MELO_TTS_SPEAKERS as readonly string[]).includes(body.speaker)
    ? body.speaker : 'EN-US'
  const speedNum = typeof body.speed === 'number' ? body.speed : Number(body.speed)
  const speed = Number.isFinite(speedNum) && speedNum >= 0.5 && speedNum <= 1.5 ? speedNum : 0.8
  const text = word.spelling.replace(/\s*\.\.\.\s*/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return c.json({ error: '拼写为空，无法生成' }, 400)
  let audioBuf: ArrayBuffer
  try {
    const res = await fetch('https://melotts.ikber.cc/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${c.env.MELO_TTS_TOKEN}`,
      },
      body: JSON.stringify({ text, speaker, speed }),
    })
    if (!res.ok) {
      return c.json({ error: `MeloTTS 服务返回 ${res.status}，请稍后重试` }, 502)
    }
    audioBuf = await res.arrayBuffer()
  } catch (error) {
    return c.json({ error: error instanceof Error ? `MeloTTS 服务不可用：${error.message}` : 'MeloTTS 服务不可用' }, 502)
  }
  if (!audioBuf || audioBuf.byteLength < 1000) {
    return c.json({ error: 'AI 生成的音频为空或过短' }, 502)
  }
  // MeloTTS 出的是 WAV：仍存到该词唯一的 audio/<wordId>.mp3 键下（播放路由只按
  // wordId 取文件），Content-Type 按实际格式写，播放时按存的类型回。
  await c.env.IMAGES.put(`audio/${wordId}.mp3`, audioBuf, { httpMetadata: { contentType: 'audio/wav' } })
  const current = await c.env.DB.prepare(
    'SELECT id, audio_url FROM word_audio WHERE word_id = ? AND status = \'approved\' ORDER BY created_at DESC LIMIT 1',
  ).bind(wordId).first<{ id: string; audio_url: string }>()
  const versionMatch = current?.audio_url?.match(/[?&]v=(\d+)/)
  const version = (versionMatch ? parseInt(versionMatch[1], 10) : 1) + 1
  const origin = new URL(c.req.url).origin
  const audioUrl = `${origin}/api/audio/${wordId}?v=${version}`
  const now = nowIso()
  let rowId: string
  if (current) {
    await c.env.DB.prepare(
      'UPDATE word_audio SET audio_url = ?, pronunciation_type = ?, source = ?, status = \'approved\', created_at = ? WHERE id = ?',
    ).bind(audioUrl, 'us', 'ai-tts', now, current.id).run()
    rowId = current.id
  } else {
    rowId = uuid('wa')
    await c.env.DB.prepare(
      'INSERT INTO word_audio (id, word_id, audio_url, pronunciation_type, source, status, created_at) VALUES (?, ?, ?, ?, \'us\', \'ai-tts\', \'approved\', ?)',
    ).bind(rowId, wordId, audioUrl, now).run()
  }
  await c.env.DB.prepare(
    'UPDATE word_audio SET status = \'rejected\', reviewed_at = ? WHERE word_id = ? AND status = \'pending\' AND id <> ?',
  ).bind(now, wordId, rowId).run()
  return c.json({ data: { audioUrl, pronunciationType: 'us', source: 'ai-tts', createdAt: now } })
})

// ---- 单词配图：当前配图 / 备选图片 / 更换 / 标记无效 ----
// 与音频换源同款交互：管理端先看当前图，再从四路备选（Twemoji 卡通 /
// Openverse 插画 / 维基百科首图 / Openverse 照片）里挑一张换上去。

// 单词当前配图（最新一条已通过的 word_image 记录，没有则为 null）。
admin.get('/words/:id/image', async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT image_url, source, license, creator, attribution, status, created_at FROM word_image
     WHERE word_id = ? AND status = 'approved' ORDER BY created_at DESC LIMIT 1`,
  ).bind(c.req.param('id')).first<{
    image_url: string
    source: string
    license: string
    creator: string
    attribution: string
    status: 'pending' | 'approved' | 'rejected'
    created_at: string
  }>()
  if (!row) return c.json({ data: null })
  return c.json({
    data: {
      imageUrl: row.image_url,
      source: row.source,
      license: row.license,
      creator: row.creator,
      attribution: row.attribution,
      status: row.status,
      createdAt: row.created_at,
    },
  })
})

// 备选图片：四路并行找候选，供管理端预览后换源（只返回地址与授权信息，不下载）。
admin.get('/words/:id/image/candidates', async (c) => {
  const word = await c.env.DB.prepare(
    'SELECT id, spelling FROM word WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; spelling: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  const candidates = await listImageCandidates(word.spelling)
  return c.json({ data: candidates })
})

// 更换配图：下载候选图并校验，存 R2、新增一条 approved 记录，旧的已通过图置 replaced，
// 同步 word.has_image / image_id 与 updated_at（单元单词内容指纹随之变化，客户端缓存自动刷新）。
admin.post('/words/:id/image/switch', async (c) => {
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare(
    'SELECT id, spelling FROM word WHERE id = ?',
  ).bind(wordId).first<{ id: string; spelling: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  const body = await parseBody(c, z.object({
    url: z.string().url().max(1000),
    source: z.string().max(40),
    license: z.string().max(100),
    creator: z.string().max(100),
    attribution: z.string().max(300),
    kind: z.enum(['svg', 'photo']),
  }))
  // 只接受备选源会出的域名，避免被人利用本接口当任意文件下载跳板。
  // Openverse 的图多在 Flickr / Pexels / Unsplash / Pixabay，另加 Wikimedia 与 Twemoji。
  let host = ''
  try {
    host = new URL(body.url).hostname
  } catch {
    return c.json({ error: '图片地址无效' }, 400)
  }
  const allowedHosts = new Set([
    'twemoji.maxcdn.com',
    'cdn.jsdelivr.net',
    'upload.wikimedia.org',
    'live.staticflickr.com',
    'images.pexels.com',
    'images.unsplash.com',
    'cdn.pixabay.com',
  ])
  if (!allowedHosts.has(host) && !/\.staticflickr\.com$/.test(host)) {
    return c.json({ error: '不支持的图片来源' }, 400)
  }
  if (!c.env.IMAGES) return c.json({ error: '图片存储未配置' }, 503)
  let verified: { buf: ArrayBuffer; ext: 'jpg' | 'png' | 'svg'; contentType: string }
  try {
    verified = await downloadVerifiedImage(body.url, body.kind)
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : '图片下载失败' }, 502)
  }
  const imageId = uuid('img')
  const key = `word-images/${wordId}/${imageId}.${verified.ext}`
  await c.env.IMAGES.put(key, verified.buf, {
    httpMetadata: {
      contentType: verified.contentType,
      cacheControl: 'public, max-age=31536000, immutable',
    },
  })
  const origin = new URL(c.req.url).origin
  const imageUrl = `${origin}/api/images/${imageId}`
  const now = nowIso()
  const statements = [
    c.env.DB.prepare(
      `UPDATE word_image SET status = 'replaced' WHERE word_id = ? AND status = 'approved'`,
    ).bind(wordId),
    c.env.DB.prepare(
      `INSERT INTO word_image (id, word_id, image_url, r2_key, upload_method, status, source, license, creator, attribution, created_at)
       VALUES (?, ?, ?, ?, 'admin-switch', 'approved', ?, ?, ?, ?, ?)`,
    ).bind(imageId, wordId, imageUrl, key, body.source, body.license, body.creator, body.attribution, now),
    c.env.DB.prepare(
      'UPDATE word SET has_image = 1, image_id = ?, updated_at = ? WHERE id = ?',
    ).bind(imageId, now, wordId),
  ]
  await c.env.DB.batch(statements)
  return c.json({
    data: {
      imageUrl,
      source: body.source,
      license: body.license,
      creator: body.creator,
      attribution: body.attribution,
      status: 'approved',
      createdAt: now,
    },
  })
})

// 标记配图无效：把已通过的图置 rejected，清空 word 的 image_id / has_image，
// 学生端看图选词不再出它；R2 文件保留，需要时重新换源即可恢复。
admin.delete('/words/:id/image', async (c) => {
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare('SELECT id FROM word WHERE id = ?').bind(wordId).first<{ id: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)
  const now = nowIso()
  const pending = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM word_image WHERE word_id = ? AND status = 'pending'`,
  ).bind(wordId).first<{ n: number }>()
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE word_image SET status = 'rejected' WHERE word_id = ? AND status = 'approved'`,
    ).bind(wordId),
    c.env.DB.prepare(
      'UPDATE word SET has_image = ?, image_id = NULL, updated_at = ? WHERE id = ?',
    ).bind((pending?.n || 0) > 0 ? 1 : 0, now, wordId),
  ])
  return c.json({ ok: true })
})

admin.post('/words/:id/images', async (c) => {
  const bucket = c.env.IMAGES
  if (!bucket) return c.json({ error: '图片存储未配置' }, 503)
  const wordId = c.req.param('id')
  const word = await c.env.DB.prepare('SELECT id FROM word WHERE id = ?').bind(wordId).first<{ id: string }>()
  if (!word) return c.json({ error: '单词不存在' }, 404)

  let form: FormData
  try {
    form = await c.req.formData()
  } catch {
    return c.json({ error: '请使用 multipart/form-data 上传' }, 400)
  }
  const files = [...form.getAll('files'), ...form.getAll('file')]
    .filter((item): item is File => item instanceof File)
  if (!files.length) return c.json({ error: '请选择图片文件' }, 400)
  if (files.length > 20) return c.json({ error: '单次最多上传 20 张图片' }, 400)

  const allowed: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  }
  const prepared: Array<{ imageId: string; key: string; file: File }> = []
  for (const file of files) {
    const ext = allowed[file.type]
    if (!ext) return c.json({ error: `仅支持 JPG、PNG、WebP、GIF、SVG 图片：${file.name}` }, 400)
    if (file.size > 5 * 1024 * 1024) return c.json({ error: `图片 ${file.name} 超过 5MB` }, 400)
    const imageId = uuid('img')
    prepared.push({ imageId, key: `word-images/${wordId}/${imageId}.${ext}`, file })
  }

  await Promise.all(prepared.map(async (item) => {
    await bucket.put(item.key, await item.file.arrayBuffer(), {
      httpMetadata: {
        contentType: item.file.type,
        cacheControl: 'public, max-age=31536000, immutable',
      },
    })
  }))

  // 图片地址存绝对地址：前端 Worker 不代理 /api，相对路径会在前端域名下
  // 返回 SPA 外壳导致图片加载失败（音频地址一直是绝对地址，做法与之统一）。
  const origin = new URL(c.req.url).origin
  const statements = prepared.map((item) => c.env.DB.prepare(
    `INSERT INTO word_image (id, word_id, image_url, r2_key, upload_method, status)
     VALUES (?, ?, ?, ?, 'upload', 'pending')`,
  ).bind(item.imageId, wordId, `${origin}/api/images/${item.imageId}`, item.key))
  statements.push(
    c.env.DB.prepare('UPDATE word SET has_image = 1, updated_at = ? WHERE id = ?')
      .bind(nowIso(), wordId),
  )
  await c.env.DB.batch(statements)

  const items = prepared.map((item) => ({
    id: item.imageId,
    imageUrl: `${origin}/api/images/${item.imageId}`,
    status: 'pending',
  }))
  return c.json({
    items,
    count: items.length,
    id: items[0]!.id,
    imageUrl: items[0]!.imageUrl,
    status: 'pending',
  }, 201)
})

admin.patch('/images/:id', async (c) => {
  const body = await parseBody(c, z.object({
    status: z.enum(['approved', 'rejected']),
    note: z.string().max(300).optional(),
  }))
  const image = await c.env.DB.prepare(
    'SELECT id, word_id FROM word_image WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; word_id: string }>()
  if (!image) return c.json({ error: '图片不存在' }, 404)

  if (body.status === 'approved') {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE word_image SET status = 'replaced'
         WHERE word_id = ? AND id <> ? AND status = 'approved'`,
      ).bind(image.word_id, image.id),
      c.env.DB.prepare(
        `UPDATE word_image SET status = 'approved', review_note = ?, reviewed_at = ?
         WHERE id = ?`,
      ).bind(body.note || null, nowIso(), image.id),
      c.env.DB.prepare(
        'UPDATE word SET has_image = 1, image_id = ?, updated_at = ? WHERE id = ?',
      ).bind(image.id, nowIso(), image.word_id),
    ])
  } else {
    await c.env.DB.prepare(
      `UPDATE word_image SET status = 'rejected', review_note = ?, reviewed_at = ?
       WHERE id = ?`,
    ).bind(body.note || null, nowIso(), image.id).run()
    const approved = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total FROM word_image WHERE word_id = ? AND status = 'approved'`,
    ).bind(image.word_id).first<{ total: number }>()
    const pending = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total FROM word_image WHERE word_id = ? AND status = 'pending'`,
    ).bind(image.word_id).first<{ total: number }>()
    if (!approved?.total) {
      await c.env.DB.prepare(
        'UPDATE word SET has_image = ?, image_id = NULL, updated_at = ? WHERE id = ?',
      ).bind(pending?.total ? 1 : 0, nowIso(), image.word_id).run()
    }
  }
  return c.json({ ok: true })
})

// 单元级批量审核：一次通过/驳回一批待审核图片，语义与单张 PATCH /images/:id 完全一致。
// - 通过：按 word_id、created_at 顺序逐张处理，每张先把同词其他已通过图置为 replaced，
//   再把本张置为 approved，并把 word.image_id 指向本张（同一词多张时最新的一张获胜）；
// - 驳回：把本批置为 rejected 后，按词修正 word.has_image / image_id（与单张驳回一致）。
// 只处理当前仍为 pending 的行，重复提交不会重复生效；分批执行（每批最多 25 张）。
admin.post('/images/batch-review', async (c) => {
  const body = await parseBody(c, z.object({
    ids: z.array(z.string().min(1)).min(1).max(200),
    status: z.enum(['approved', 'rejected']),
    note: z.string().max(300).optional(),
  }))
  // D1 单条查询最多绑定 100 个参数：ids 最多 200 个，分批查再按词/时间排好序
  // （同词多张时按 created_at 先旧后新处理，最新一张获胜；超 100 个 id 不分批会报
  // D1_ERROR: too many SQL variables，接口直接 500）。
  const rows: { id: string; word_id: string; created_at: string }[] = []
  const ID_CHUNK = 100
  for (let i = 0; i < body.ids.length; i += ID_CHUNK) {
    const chunk = body.ids.slice(i, i + ID_CHUNK)
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await c.env.DB.prepare(
      `SELECT id, word_id, created_at FROM word_image
       WHERE id IN (${placeholders}) AND status = 'pending'
       ORDER BY word_id, created_at`,
    ).bind(...chunk).all<{ id: string; word_id: string; created_at: string }>()
    rows.push(...(results || []))
  }
  rows.sort((a, b) => (a.word_id < b.word_id ? -1 : a.word_id > b.word_id ? 1 : a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
  if (!rows.length) return c.json({ ok: true, updated: 0, words: 0 })

  const now = nowIso()
  const CHUNK = 25
  if (body.status === 'approved') {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      const statements = []
      for (const row of chunk) {
        statements.push(
          c.env.DB.prepare(
            `UPDATE word_image SET status = 'replaced'
             WHERE word_id = ? AND id <> ? AND status = 'approved'`,
          ).bind(row.word_id, row.id),
          c.env.DB.prepare(
            `UPDATE word_image SET status = 'approved', review_note = ?, reviewed_at = ?
             WHERE id = ?`,
          ).bind(body.note || null, now, row.id),
          c.env.DB.prepare(
            'UPDATE word SET has_image = 1, image_id = ?, updated_at = ? WHERE id = ?',
          ).bind(row.id, now, row.word_id),
        )
      }
      await c.env.DB.batch(statements)
    }
  } else {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      const statements = chunk.map((row) => c.env.DB.prepare(
        `UPDATE word_image SET status = 'rejected', review_note = ?, reviewed_at = ?
         WHERE id = ?`,
      ).bind(body.note || null, now, row.id))
      await c.env.DB.batch(statements)
    }
    // 按词修正 word.has_image / image_id（与单张驳回一致：无已通过图时清 image_id，
    // has_image 按是否还有待审核图取 1/0；有已通过图时不动）。
    const wordIds = [...new Set(rows.map((row) => row.word_id))]
    for (let i = 0; i < wordIds.length; i += CHUNK) {
      const chunk = wordIds.slice(i, i + CHUNK)
      const statements = chunk.map((wordId) => c.env.DB.prepare(
        `UPDATE word SET
           has_image = CASE
             WHEN EXISTS (SELECT 1 FROM word_image WHERE word_id = word.id AND status = 'approved') THEN 1
             WHEN EXISTS (SELECT 1 FROM word_image WHERE word_id = word.id AND status = 'pending') THEN 1
             ELSE 0 END,
           image_id = CASE
             WHEN EXISTS (SELECT 1 FROM word_image WHERE word_id = word.id AND status = 'approved') THEN image_id
             ELSE NULL END,
           updated_at = ?
         WHERE id = ?`,
      ).bind(now, wordId))
      await c.env.DB.batch(statements)
    }
  }
  return c.json({ ok: true, updated: rows.length, words: new Set(rows.map((row) => row.word_id)).size })
})

const questionSchema = z.object({
  wordId: z.string().min(1),
  unitId: z.string().nullable().optional(),
  // 搭配题已暂停：人工题也不再接受该题型。
  type: z.enum(['definition_choice', 'letter_fill', 'sentence_fill', 'image_choice', 'audio_choice']),
  stem: z.string().trim().min(1, '请填写题干').max(1000),
  options: z.array(z.string().max(200)).max(10).default([]),
  correctAnswer: z.string().trim().min(1, '请填写正确答案').max(200),
  explanation: z.string().max(1000).optional(),
  difficulty: z.number().int().min(1).max(5).default(1),
  status: z.enum(['draft', 'published', 'archived']).default('draft'),
})

admin.get('/questions', async (c) => {
  const type = c.req.query('type')
  const status = c.req.query('status')
  const wordId = c.req.query('wordId')
  const page = queryInt(c.req.query('page'), 1, 1, 10000)
  const limit = queryInt(c.req.query('limit'), 20, 1, 100)
  const conditions: string[] = ['1 = 1']
  const values: unknown[] = []
  if (type) { conditions.push('q.type = ?'); values.push(type) }
  if (status) { conditions.push('q.status = ?'); values.push(status) }
  if (wordId) { conditions.push('q.word_id = ?'); values.push(wordId) }
  const where = conditions.join(' AND ')
  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM question q WHERE ${where}`,
  ).bind(...values).first<{ total: number }>()
  const { results } = await c.env.DB.prepare(
    `SELECT q.*, w.spelling, w.chinese_def
     FROM question q JOIN word w ON w.id = q.word_id
     WHERE ${where} ORDER BY q.created_at DESC LIMIT ? OFFSET ?`,
  ).bind(...values, limit, (page - 1) * limit).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      wordId: row.word_id,
      spelling: row.spelling,
      chineseDef: row.chinese_def,
      type: row.type,
      stem: row.stem,
      options: safeJson(row.options as string, []),
      correctAnswer: row.correct_answer,
      explanation: row.explanation,
      difficulty: row.difficulty,
      status: row.status,
      createdAt: row.created_at,
    })),
    total: total?.total || 0,
    page,
    limit,
  })
})

admin.post('/questions', async (c) => {
  const body = await parseBody(c, questionSchema)
  const id = uuid('q')
  await c.env.DB.prepare(
    `INSERT INTO question (id, word_id, unit_id, type, stem, options, correct_answer,
      explanation, difficulty, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id,
    body.wordId,
    body.unitId || null,
    body.type,
    body.stem,
    JSON.stringify(body.options),
    body.correctAnswer,
    body.explanation || null,
    body.difficulty,
    body.status,
  ).run()
  return c.json({ id }, 201)
})

admin.patch('/questions/:id', async (c) => {
  const body = await parseBody(c, questionSchema.partial())
  const map: Record<string, string> = {
    wordId: 'word_id', unitId: 'unit_id', type: 'type', stem: 'stem',
    correctAnswer: 'correct_answer', explanation: 'explanation',
    difficulty: 'difficulty', status: 'status',
  }
  const updates: string[] = []
  const values: unknown[] = []
  for (const [key, column] of Object.entries(map)) {
    const value = (body as Record<string, unknown>)[key]
    if (value !== undefined) {
      updates.push(`${column} = ?`)
      values.push(value)
    }
  }
  if (body.options !== undefined) {
    updates.push('options = ?')
    values.push(JSON.stringify(body.options))
  }
  if (!updates.length) return c.json({ ok: true })
  values.push(c.req.param('id'))
  await c.env.DB.prepare(`UPDATE question SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  return c.json({ ok: true })
})

admin.delete('/questions/:id', async (c) => {
  await c.env.DB.prepare('DELETE FROM question WHERE id = ?').bind(c.req.param('id')).run()
  return c.json({ ok: true })
})

admin.get('/users', async (c) => {
  const role = c.req.query('role')
  const search = c.req.query('search')?.trim()
  const conditions: string[] = ['1 = 1']
  const values: unknown[] = []
  if (role) { conditions.push('u.role = ?'); values.push(role) }
  if (search) {
    conditions.push('(u.nickname LIKE ? OR u.email LIKE ?)')
    values.push(`%${search}%`, `%${search}%`)
  }
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.role, u.nickname, u.email, u.enabled, u.created_at,
       p.nickname AS parent_name, p.email AS parent_email
     FROM user u
     LEFT JOIN user p ON p.id = u.parent_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY u.role, u.created_at DESC LIMIT 500`,
  ).bind(...values).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      role: row.role,
      nickname: row.nickname,
      email: row.email,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
      parentName: row.parent_name,
      parentEmail: row.parent_email,
    })),
  })
})

// 管理员创建账号只走邮箱且只建家长/管理员（手机号逻辑已删除）。
// 学生账号不走这条：学生是家长账号内的虚拟子账号，只能由家长在自己账号内创建。
const userSchema = z.object({
  role: z.enum(['parent', 'admin']),
  nickname: z.string().trim().min(1, '请填写昵称').max(50),
  email: z.string().trim().toLowerCase().email('请输入正确的邮箱'),
  password: z.string().min(6, '密码至少 6 位').max(100),
})

admin.post('/users', async (c) => {
  const body = await parseBody(c, userSchema)
  const existing = await c.env.DB.prepare('SELECT id FROM user WHERE lower(email) = lower(?)').bind(body.email).first()
  if (existing) return c.json({ error: '该邮箱已存在' }, 409)
  const id = uuid('u')
  await c.env.DB.prepare(
    'INSERT INTO user (id, role, nickname, email, password_hash, enabled) VALUES (?, ?, ?, ?, ?, 1)',
  ).bind(id, body.role, body.nickname, body.email, await hashPassword(body.password)).run()
  return c.json({ id }, 201)
})

admin.patch('/users/:id', async (c) => {
  const body = await parseBody(c, z.object({
    nickname: z.string().trim().min(1).max(50).optional(),
    email: z.string().trim().toLowerCase().email('请输入正确的邮箱').optional(),
    password: z.string().min(6).max(100).optional(),
    enabled: z.boolean().optional(),
  }))
  // 学生是虚拟子账号，不能通过改邮箱获得独立登录入口。
  if (body.email !== undefined) {
    const target = await c.env.DB.prepare('SELECT role FROM user WHERE id = ?').bind(c.req.param('id')).first<{ role: string }>()
    if (target?.role === 'student') {
      return c.json({ error: '学生是虚拟子账号，不能设置邮箱登录' }, 400)
    }
  }
  const updates: string[] = []
  const values: unknown[] = []
  if (body.nickname !== undefined) { updates.push('nickname = ?'); values.push(body.nickname) }
  if (body.email !== undefined) {
    const existing = await c.env.DB.prepare('SELECT id FROM user WHERE lower(email) = lower(?) AND id <> ?').bind(body.email, c.req.param('id')).first()
    if (existing) return c.json({ error: '该邮箱已存在' }, 409)
    updates.push('email = ?'); values.push(body.email)
  }
  if (body.enabled !== undefined) { updates.push('enabled = ?'); values.push(body.enabled ? 1 : 0) }
  if (body.password !== undefined) {
    updates.push('password_hash = ?')
    values.push(await hashPassword(body.password))
  }
  if (!updates.length) return c.json({ ok: true })
  updates.push('updated_at = ?')
  values.push(nowIso(), c.req.param('id'))
  await c.env.DB.prepare(`UPDATE user SET ${updates.join(', ')} WHERE id = ?`).bind(...values).run()
  return c.json({ ok: true })
})

admin.get('/families', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT f.id AS family_id, f.parent_user_id,
       p.nickname AS parent_name, p.email AS parent_email,
       fm.id AS member_id, fm.student_user_id, fm.relation, fm.status,
       s.nickname AS student_name, s.email AS student_email
     FROM family f
     JOIN user p ON p.id = f.parent_user_id
     LEFT JOIN family_member fm ON fm.family_id = f.id
     LEFT JOIN user s ON s.id = fm.student_user_id
     ORDER BY p.nickname, s.nickname`,
  ).all<Record<string, unknown>>()

  const map = new Map<string, {
    id: string
    parentUserId: string
    parentName: string
    parentEmail: string | null
    members: Array<Record<string, unknown>>
  }>()
  for (const row of results || []) {
    let family = map.get(row.family_id as string)
    if (!family) {
      family = {
        id: row.family_id as string,
        parentUserId: row.parent_user_id as string,
        parentName: row.parent_name as string,
        parentEmail: row.parent_email as string | null,
        members: [],
      }
      map.set(row.family_id as string, family)
    }
    if (row.member_id) {
      family.members.push({
        id: row.member_id,
        studentUserId: row.student_user_id,
        studentName: row.student_name,
        studentEmail: row.student_email,
        relation: row.relation,
        status: row.status,
      })
    }
  }
  return c.json({ data: [...map.values()] })
})

admin.post('/families/bind', async (c) => {
  const body = await parseBody(c, z.object({
    parentId: z.string().min(1),
    studentId: z.string().min(1),
    relation: z.string().trim().max(20).default('孩子'),
  }))
  const parentUser = await c.env.DB.prepare(
    `SELECT id FROM user WHERE id = ? AND role = 'parent'`,
  ).bind(body.parentId).first<{ id: string }>()
  const studentUser = await c.env.DB.prepare(
    `SELECT id FROM user WHERE id = ? AND role = 'student'`,
  ).bind(body.studentId).first<{ id: string }>()
  if (!parentUser || !studentUser) return c.json({ error: '家长或学生账号不存在' }, 404)

  let family = await c.env.DB.prepare(
    'SELECT id FROM family WHERE parent_user_id = ?',
  ).bind(body.parentId).first<{ id: string }>()
  if (!family) {
    const familyId = uuid('f')
    await c.env.DB.prepare('INSERT INTO family (id, parent_user_id) VALUES (?, ?)')
      .bind(familyId, body.parentId).run()
    family = { id: familyId }
  }
  await c.env.DB.prepare(
    `INSERT INTO family_member (id, family_id, student_user_id, relation, status, enabled)
     VALUES (?, ?, ?, ?, 'active', 1)
     ON CONFLICT(family_id, student_user_id)
     DO UPDATE SET status = 'active', enabled = 1, relation = excluded.relation`,
  ).bind(uuid('fm'), family.id, body.studentId, body.relation).run()
  await c.env.DB.prepare(
    'UPDATE user SET parent_id = ?, updated_at = ? WHERE id = ?',
  ).bind(body.parentId, nowIso(), body.studentId).run()
  return c.json({ ok: true, familyId: family.id })
})

admin.patch('/families/:familyId/members/:memberId', async (c) => {
  const body = await parseBody(c, z.object({
    status: z.enum(['active', 'pending', 'rejected']),
  }))
  await c.env.DB.prepare(
    'UPDATE family_member SET status = ?, enabled = ? WHERE id = ? AND family_id = ?',
  ).bind(body.status, body.status === 'active' ? 1 : 0, c.req.param('memberId'), c.req.param('familyId')).run()
  return c.json({ ok: true })
})

admin.delete('/families/:familyId/members/:memberId', async (c) => {
  await c.env.DB.prepare(
    'DELETE FROM family_member WHERE id = ? AND family_id = ?',
  ).bind(c.req.param('memberId'), c.req.param('familyId')).run()
  return c.json({ ok: true })
})

// 注册邀请码：家长注册必须持有，一个码只能用一次。管理员在这里生成、
// 查看使用情况，未使用的可作废（作废后不能再注册，已使用的不能作废）。
interface InviteCodeRow {
  id: string
  code: string
  note: string | null
  created_at: string
  used_by: string | null
  used_at: string | null
  revoked_at: string | null
  reward_granted_at: string | null
  used_by_nickname: string | null
  used_by_email: string | null
  created_by_nickname: string | null
  created_by_email: string | null
  created_by_role: string | null
}

function mapInviteCode(row: InviteCodeRow) {
  return {
    id: row.id,
    code: row.code,
    note: row.note,
    createdAt: row.created_at,
    status: row.used_by ? 'used' : row.revoked_at ? 'revoked' : 'unused',
    usedByNickname: row.used_by_nickname,
    usedByEmail: row.used_by_email,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    rewardGranted: Boolean(row.reward_granted_at),
    createdByNickname: row.created_by_nickname,
    createdByEmail: row.created_by_email,
    createdByRole: row.created_by_role,
  }
}

admin.get('/invite-codes', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ic.id, ic.code, ic.note, ic.created_at, ic.used_by, ic.used_at, ic.revoked_at,
       ic.reward_granted_at,
       u.nickname AS used_by_nickname, u.email AS used_by_email,
       cu.nickname AS created_by_nickname, cu.email AS created_by_email, cu.role AS created_by_role
     FROM invite_code ic
     LEFT JOIN user u ON u.id = ic.used_by
     LEFT JOIN user cu ON cu.id = ic.created_by
     ORDER BY ic.created_at DESC
     LIMIT 200`,
  ).all<InviteCodeRow>()
  return c.json({ data: (results || []).map(mapInviteCode) })
})

admin.post('/invite-codes', async (c) => {
  const adminUser = c.get('user')
  const body = await parseBody(c, z.object({
    count: z.number().int().min(1).max(50).default(1),
    note: z.string().trim().max(100).optional(),
  }))
  const now = nowIso()
  const created: Array<{ id: string; code: string }> = []
  // 逐个插入，撞上已有码（概率极低）就换一个重试，不整批失败。
  for (let i = 0; i < body.count; i++) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = uuid('ic')
      const code = generateInviteCode()
      try {
        await c.env.DB.prepare(
          'INSERT INTO invite_code (id, code, note, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
        ).bind(id, code, body.note || null, adminUser.id, now).run()
        created.push({ id, code })
        break
      } catch (error) {
        if (attempt === 4) throw error
      }
    }
  }
  return c.json({ data: created }, 201)
})

admin.post('/invite-codes/:id/revoke', async (c) => {
  const row = await c.env.DB.prepare(
    'SELECT id, used_by, revoked_at FROM invite_code WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; used_by: string | null; revoked_at: string | null }>()
  if (!row) return c.json({ error: '邀请码不存在' }, 404)
  if (row.used_by) return c.json({ error: '该邀请码已被使用，不能作废' }, 409)
  if (row.revoked_at) return c.json({ error: '该邀请码已作废' }, 409)
  await c.env.DB.prepare(
    'UPDATE invite_code SET revoked_at = ? WHERE id = ? AND used_by IS NULL AND revoked_at IS NULL',
  ).bind(nowIso(), row.id).run()
  return c.json({ ok: true })
})

// 会员管理：会员挂在家庭上。收款先走手动转账，管理员在这里给家庭开通/延长，
// 每次操作记流水（天数、备注、操作人），对账和纠错都靠流水。
admin.get('/memberships', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT f.id AS family_id, f.membership_expires_at AS expires_at, f.created_at AS family_created_at,
       u.nickname AS parent_nickname, u.email AS parent_email,
       (SELECT GROUP_CONCAT(cu.nickname, '、') FROM family_member fm
          JOIN user cu ON cu.id = fm.student_user_id
          WHERE fm.family_id = f.id AND fm.status = 'active') AS children_names
     FROM family f
     JOIN user u ON u.id = f.parent_user_id
     ORDER BY f.membership_expires_at IS NULL DESC, f.membership_expires_at ASC`,
  ).all<{
    family_id: string
    expires_at: string | null
    family_created_at: string
    parent_nickname: string
    parent_email: string | null
    children_names: string | null
  }>()
  return c.json({
    data: (results || []).map((row) => ({
      familyId: row.family_id,
      parentNickname: row.parent_nickname,
      parentEmail: row.parent_email,
      childrenNames: row.children_names,
      familyCreatedAt: row.family_created_at,
      ...membershipInfo(row.expires_at),
    })),
  })
})

admin.post('/memberships/:familyId/extend', async (c) => {
  const adminUser = c.get('user')
  const body = await parseBody(c, z.object({
    days: z.number().int().min(-3650).max(3650).refine((value) => value !== 0, '天数不能为 0'),
    note: z.string().trim().max(200).optional(),
  }))
  const family = await c.env.DB.prepare(
    'SELECT id, membership_expires_at FROM family WHERE id = ?',
  ).bind(c.req.param('familyId')).first<{ id: string; membership_expires_at: string | null }>()
  if (!family) return c.json({ error: '家庭不存在' }, 404)
  const expiresAt = extendExpiry(family.membership_expires_at, body.days)
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE family SET membership_expires_at = ? WHERE id = ?')
      .bind(expiresAt, family.id),
    c.env.DB.prepare(
      `INSERT INTO membership_grant (id, family_id, days, note, granted_by, created_at, expires_at_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(uuid('mg'), family.id, body.days, body.note || null, adminUser.id, nowIso(), expiresAt),
  ])
  return c.json({ familyId: family.id, ...membershipInfo(expiresAt) })
})

admin.get('/memberships/:familyId/grants', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT mg.id, mg.days, mg.note, mg.created_at, mg.expires_at_after,
       u.nickname AS granted_by_nickname
     FROM membership_grant mg
     LEFT JOIN user u ON u.id = mg.granted_by
     WHERE mg.family_id = ?
     ORDER BY mg.created_at DESC
     LIMIT 100`,
  ).bind(c.req.param('familyId')).all<{
    id: string
    days: number
    note: string | null
    created_at: string
    expires_at_after: string
    granted_by_nickname: string | null
  }>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      days: row.days,
      note: row.note,
      createdAt: row.created_at,
      expiresAtAfter: row.expires_at_after,
      grantedBy: row.granted_by_nickname || '系统',
    })),
  })
})

// 会员兑换码：管理员生成后发给家长，家长在家长端自助兑换续会员，一个码只能用一次。
// 面额天数对应定价档位（月付 30 / 年付 365）或自定义；未使用的可作废。
interface RedemptionCodeRow {
  id: string
  code: string
  days: number
  note: string | null
  created_at: string
  used_by_family_id: string | null
  used_at: string | null
  revoked_at: string | null
  used_by_nickname: string | null
  used_by_email: string | null
}

function mapRedemptionCode(row: RedemptionCodeRow) {
  return {
    id: row.id,
    code: row.code,
    days: row.days,
    note: row.note,
    createdAt: row.created_at,
    status: row.used_by_family_id ? 'used' : row.revoked_at ? 'revoked' : 'unused',
    usedByNickname: row.used_by_nickname,
    usedByEmail: row.used_by_email,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
  }
}

admin.get('/redemption-codes', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT rc.id, rc.code, rc.days, rc.note, rc.created_at, rc.used_by_family_id,
       rc.used_at, rc.revoked_at,
       u.nickname AS used_by_nickname, u.email AS used_by_email
     FROM redemption_code rc
     LEFT JOIN user u ON u.id = rc.used_by_user_id
     ORDER BY rc.created_at DESC
     LIMIT 200`,
  ).all<RedemptionCodeRow>()
  return c.json({ data: (results || []).map(mapRedemptionCode) })
})

admin.post('/redemption-codes', async (c) => {
  const adminUser = c.get('user')
  const body = await parseBody(c, z.object({
    days: z.number().int().min(1).max(3650),
    count: z.number().int().min(1).max(20).default(1),
    note: z.string().trim().max(100).optional(),
  }))
  const now = nowIso()
  const created: Array<{ id: string; code: string; days: number }> = []
  // 逐个插入，撞上已有码（概率极低）就换一个重试，不整批失败。
  for (let i = 0; i < body.count; i++) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = uuid('rc')
      const code = generateRedemptionCode()
      try {
        await c.env.DB.prepare(
          'INSERT INTO redemption_code (id, code, days, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).bind(id, code, body.days, body.note || null, adminUser.id, now).run()
        created.push({ id, code, days: body.days })
        break
      } catch (error) {
        if (attempt === 4) throw error
      }
    }
  }
  return c.json({ data: created }, 201)
})

admin.post('/redemption-codes/:id/revoke', async (c) => {
  const row = await c.env.DB.prepare(
    'SELECT id, used_by_family_id, revoked_at FROM redemption_code WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; used_by_family_id: string | null; revoked_at: string | null }>()
  if (!row) return c.json({ error: '兑换码不存在' }, 404)
  if (row.used_by_family_id) return c.json({ error: '该兑换码已被使用，不能作废' }, 409)
  if (row.revoked_at) return c.json({ error: '该兑换码已作废' }, 409)
  await c.env.DB.prepare(
    'UPDATE redemption_code SET revoked_at = ? WHERE id = ? AND used_by_family_id IS NULL AND revoked_at IS NULL',
  ).bind(nowIso(), row.id).run()
  return c.json({ ok: true })
})

// 题目纠错审核（2026-12-26 定）：家长在近期答题里提交题目错误，
// 管理员确认后给报告人家庭自动发放一个月会员（+30 天，流水记
// 「题目纠错奖励」）；驳回只改状态不发奖。confirm/reject 都用
// 条件 UPDATE status='pending' 原子占用，重复审核不得重复发奖。
const QUESTION_ERROR_REWARD_DAYS = 30

admin.get('/question-error-reports', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT qer.id, qer.record_id, qer.student_user_id, qer.word_id, qer.question_type,
       qer.prompt, qer.correct_answer, qer.user_answer, qer.note, qer.status,
       qer.reviewed_at, qer.created_at, w.spelling,
       su.nickname AS student_nickname,
       ru.nickname AS reporter_nickname, ru.email AS reporter_email
     FROM question_error_report qer
     LEFT JOIN word w ON w.id = qer.word_id
     LEFT JOIN user su ON su.id = qer.student_user_id
     LEFT JOIN user ru ON ru.id = qer.reporter_user_id
     ORDER BY qer.status = 'pending' DESC, qer.created_at DESC
     LIMIT 200`,
  ).all<Record<string, unknown>>()
  return c.json({
    data: (results || []).map((row) => ({
      id: row.id,
      recordId: row.record_id,
      studentUserId: row.student_user_id,
      studentNickname: row.student_nickname,
      reporterNickname: row.reporter_nickname,
      reporterEmail: row.reporter_email,
      wordId: row.word_id,
      spelling: row.spelling,
      questionType: row.question_type,
      typeLabel: QUESTION_TYPE_LABELS[row.question_type as QuestionType] || row.question_type,
      prompt: row.prompt,
      correctAnswer: row.correct_answer,
      userAnswer: row.user_answer,
      note: row.note,
      status: row.status,
      reviewedAt: row.reviewed_at,
      createdAt: row.created_at,
    })),
  })
})

admin.post('/question-error-reports/:id/confirm', async (c) => {
  const adminUser = c.get('user')
  const report = await c.env.DB.prepare(
    'SELECT id, reporter_user_id, status FROM question_error_report WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; reporter_user_id: string; status: string }>()
  if (!report) return c.json({ error: '纠错报告不存在' }, 404)
  if (report.status !== 'pending') return c.json({ error: '这条纠错已经审核过了', status: report.status }, 409)

  // 先确保报告人家庭存在（注册时已建，兜底补建），奖励才有地方发。
  let family = await c.env.DB.prepare(
    'SELECT id, membership_expires_at FROM family WHERE parent_user_id = ? ORDER BY created_at LIMIT 1',
  ).bind(report.reporter_user_id).first<{ id: string; membership_expires_at: string | null }>()
  if (!family) {
    const familyId = uuid('f')
    await c.env.DB.prepare('INSERT INTO family (id, parent_user_id) VALUES (?, ?)')
      .bind(familyId, report.reporter_user_id).run()
    family = { id: familyId, membership_expires_at: null }
  }

  // 原子占用：只有把 pending 改成 confirmed 的那次请求才发奖。
  const claimed = await c.env.DB.prepare(
    `UPDATE question_error_report SET status = 'confirmed', reviewed_by = ?, reviewed_at = ?
     WHERE id = ? AND status = 'pending'`,
  ).bind(adminUser.id, nowIso(), report.id).run()
  if (!claimed.meta.changes) {
    return c.json({ error: '这条纠错已经审核过了' }, 409)
  }

  const expiresAt = extendExpiry(family.membership_expires_at, QUESTION_ERROR_REWARD_DAYS)
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE family SET membership_expires_at = ? WHERE id = ?')
      .bind(expiresAt, family.id),
    c.env.DB.prepare(
      `INSERT INTO membership_grant (id, family_id, days, note, granted_by, created_at, expires_at_after)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(uuid('mg'), family.id, QUESTION_ERROR_REWARD_DAYS, '题目纠错奖励', adminUser.id, nowIso(), expiresAt),
  ])
  return c.json({ ok: true, status: 'confirmed', rewardDays: QUESTION_ERROR_REWARD_DAYS, ...membershipInfo(expiresAt) })
})

admin.post('/question-error-reports/:id/reject', async (c) => {
  const adminUser = c.get('user')
  const report = await c.env.DB.prepare(
    'SELECT id, status FROM question_error_report WHERE id = ?',
  ).bind(c.req.param('id')).first<{ id: string; status: string }>()
  if (!report) return c.json({ error: '纠错报告不存在' }, 404)
  if (report.status !== 'pending') return c.json({ error: '这条纠错已经审核过了', status: report.status }, 409)
  const claimed = await c.env.DB.prepare(
    `UPDATE question_error_report SET status = 'rejected', reviewed_by = ?, reviewed_at = ?
     WHERE id = ? AND status = 'pending'`,
  ).bind(adminUser.id, nowIso(), report.id).run()
  if (!claimed.meta.changes) {
    return c.json({ error: '这条纠错已经审核过了' }, 409)
  }
  return c.json({ ok: true, status: 'rejected' })
})

export default admin
