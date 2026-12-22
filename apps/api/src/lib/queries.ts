import type { Unit, UnitWordMastery, Word } from '@english-study/shared'
import type { Env, MasteryRow, WordRow } from '../types'
import { availableCoreTypes, getCore3MasteredWordIds } from './coreMastery'
import { mapWord, mapMastery } from './mappers'
import { bool, cnDayUtcRange, safeJson } from './utils'

export interface JoinedWordRow extends WordRow {
  unit_id: string | null
  wm_id: string | null
  wm_strength: number | null
  wm_next_review_time: string | null
  wm_last_review_time: string | null
  wm_consecutive_correct: number | null
  wm_consecutive_wrong: number | null
  wm_accuracy: number | null
  wm_is_weak: number | null
  wm_recent_results: string | null
  wm_total_attempts: number | null
  wm_correct_attempts: number | null
  wm_updated_at: string | null
}

export const WORD_COLUMNS = `
  w.*,
  (SELECT uw2.unit_id FROM unit_word uw2
    WHERE uw2.word_id = w.id AND uw2.enabled = 1
    ORDER BY uw2.sort_order LIMIT 1) AS unit_id,
  (SELECT wi.image_url FROM word_image wi
    WHERE wi.word_id = w.id AND wi.status = 'approved'
    ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
  (SELECT wi.attribution FROM word_image wi
    WHERE wi.word_id = w.id AND wi.status = 'approved'
    ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution,
  (SELECT wa.audio_url FROM word_audio wa
    WHERE wa.word_id = w.id AND wa.status = 'approved' ORDER BY wa.created_at DESC LIMIT 1) AS audio_url
`

export const MASTERY_COLUMNS = `
  wm.id AS wm_id,
  wm.strength AS wm_strength,
  wm.next_review_time AS wm_next_review_time,
  wm.last_review_time AS wm_last_review_time,
  wm.consecutive_correct AS wm_consecutive_correct,
  wm.consecutive_wrong AS wm_consecutive_wrong,
  wm.accuracy AS wm_accuracy,
  wm.is_weak AS wm_is_weak,
  wm.recent_results AS wm_recent_results,
  wm.total_attempts AS wm_total_attempts,
  wm.correct_attempts AS wm_correct_attempts,
  wm.updated_at AS wm_updated_at
`

export function masteryFromJoined(row: JoinedWordRow): MasteryRow | null {
  if (!row.wm_id) return null
  return {
    id: row.wm_id,
    user_id: '',
    word_id: row.id,
    strength: row.wm_strength ?? 0,
    next_review_time: row.wm_next_review_time,
    last_review_time: row.wm_last_review_time,
    consecutive_correct: row.wm_consecutive_correct ?? 0,
    consecutive_wrong: row.wm_consecutive_wrong ?? 0,
    accuracy: row.wm_accuracy ?? 0,
    is_weak: row.wm_is_weak ?? 0,
    recent_results: row.wm_recent_results || '[]',
    total_attempts: row.wm_total_attempts ?? 0,
    correct_attempts: row.wm_correct_attempts ?? 0,
    updated_at: row.wm_updated_at || '',
  }
}

export function mapJoinedWord(row: JoinedWordRow) {
  return {
    ...mapWord(row),
    mastery: mapMastery(masteryFromJoined(row)),
  }
}

export async function getWordsForUnit(
  env: Env,
  userId: string,
  unitId: string,
): Promise<JoinedWordRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
     FROM unit_word uw
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE uw.unit_id = ? AND uw.enabled = 1
     ORDER BY uw.sort_order, w.spelling`,
  ).bind(userId, unitId).all<JoinedWordRow>()
  return results || []
}

/** 单元单词（静态内容，不含掌握度）：只在版本号变化时才下发。 */
export async function getUnitWords(
  env: Env,
  unitId: string,
): Promise<Word[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${WORD_COLUMNS}
     FROM unit_word uw
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     WHERE uw.unit_id = ? AND uw.enabled = 1
     ORDER BY uw.sort_order, w.spelling`,
  ).bind(unitId).all<JoinedWordRow>()
  return (results || []).map((row) => mapWord(row))
}

/** 单元内各词最新掌握度（轻量，每次打开都重新算，不进缓存）。
 * 强度按核心三项版算：显示值 = min(词强度, 能出的核心题型各自的强度)，
 * 取最弱的那一环——某个核心题型没过关，条就上不去，和页顶“已掌握”口径一致。
 * accuracy / isWeak 仍是词维度的原值。 */
export async function getUnitMastery(
  env: Env,
  userId: string,
  unitId: string,
): Promise<UnitWordMastery[]> {
  const { results } = await env.DB.prepare(
    `SELECT wm.word_id, wm.strength, wm.accuracy, wm.is_weak,
       w.spelling, w.chinese_def, w.examples
     FROM word_mastery wm
     JOIN unit_word uw ON uw.word_id = wm.word_id
     JOIN word w ON w.id = wm.word_id AND w.enabled = 1
     WHERE uw.unit_id = ? AND uw.enabled = 1 AND wm.user_id = ?`,
  ).bind(unitId, userId).all<{
    word_id: string
    strength: number
    accuracy: number
    is_weak: number
    spelling: string
    chinese_def: string | null
    examples: string | null
  }>()
  const rows = results || []
  if (!rows.length) return []
  // 分题型强度：只取本单元这些词的，避免多读。
  const placeholders = rows.map(() => '?').join(', ')
  const { results: typeRows } = await env.DB.prepare(
    `SELECT word_id, question_type, strength FROM word_type_mastery
     WHERE user_id = ? AND word_id IN (${placeholders})`,
  ).bind(userId, ...rows.map((r) => r.word_id)).all<{
    word_id: string
    question_type: string
    strength: number
  }>()
  const strengths = new Map<string, Map<string, number>>()
  for (const row of typeRows || []) {
    let perWord = strengths.get(row.word_id)
    if (!perWord) {
      perWord = new Map()
      strengths.set(row.word_id, perWord)
    }
    perWord.set(row.question_type, row.strength ?? 0)
  }
  return rows.map((row) => {
    const coreWord = {
      spelling: row.spelling || '',
      chineseDef: row.chinese_def || '',
      examples: safeJson<unknown[]>(row.examples, []),
    }
    const typeStrengths = strengths.get(row.word_id) ?? new Map()
    // 核心三项里能出的题型各自的强度；没练过的题型按 0 算。
    const coreStrengths = availableCoreTypes(coreWord).map((t) => typeStrengths.get(t) ?? 0)
    const displayStrength = Math.min(row.strength ?? 0, ...coreStrengths)
    return {
      wordId: row.word_id,
      strength: displayStrength,
      accuracy: row.accuracy ?? 0,
      isWeak: Boolean(row.is_weak),
    }
  })
}

/** FNV-1a 32 位哈希：给指纹串算一个短版本号。 */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * 单元单词内容版本号：单词内容、成员、排序、录音、图片任一变化即变。
 * 只查轻量列（id、updated_at、各最新录音/图片时间），不拉单词全量，
 * 所以版本校验本身很便宜；掌握度不参与版本（每次都重新算）。
 * 注意：单词内容改动须更新 word.updated_at（管理端 PATCH 已做），
 * 否则版本号不会变。
 */
export async function getUnitWordsVersion(
  env: Env,
  unitId: string,
): Promise<{ version: string; wordCount: number }> {
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.updated_at,
       (SELECT MAX(wa.created_at) FROM word_audio wa WHERE wa.word_id = w.id AND wa.status = 'approved') AS audio_at,
       (SELECT MAX(wi.created_at) FROM word_image wi WHERE wi.word_id = w.id AND wi.status = 'approved') AS image_at,
       (SELECT MAX(wi.reviewed_at) FROM word_image wi WHERE wi.word_id = w.id AND wi.status = 'approved') AS image_reviewed_at
     FROM unit_word uw JOIN word w ON w.id = uw.word_id
     WHERE uw.unit_id = ? AND uw.enabled = 1 AND w.enabled = 1
     ORDER BY uw.sort_order, w.spelling`,
  ).bind(unitId).all<{
    id: string
    updated_at: string
    audio_at: string | null
    image_at: string | null
    image_reviewed_at: string | null
  }>()
  const rows = results || []
  return { version: fnv1a(JSON.stringify(rows)), wordCount: rows.length }
}

export async function getWordsForUnits(
  env: Env,
  userId: string,
  unitIds: string[],
): Promise<Map<string, JoinedWordRow[]>> {
  const map = new Map<string, JoinedWordRow[]>()
  if (!unitIds.length) return map
  const placeholders = unitIds.map(() => '?').join(',')
  const { results } = await env.DB.prepare(
    `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
     FROM unit_word uw
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE uw.unit_id IN (${placeholders}) AND uw.enabled = 1
     ORDER BY uw.unit_id, uw.sort_order, w.spelling`,
  ).bind(userId, ...unitIds).all<JoinedWordRow & { unit_id: string }>()
  for (const row of results || []) {
    const list = map.get(row.unit_id) || []
    list.push(row)
    map.set(row.unit_id, list)
  }
  return map
}

export async function getWordById(
  env: Env,
  userId: string,
  wordId: string,
): Promise<JoinedWordRow | null> {
  return env.DB.prepare(
    `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
     FROM word w
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE w.id = ?`,
  ).bind(userId, wordId).first<JoinedWordRow>()
}

export interface TextbookRow {
  id: string
  name: string
  version: string
  grade: string
  semester: string
  status: 'draft' | 'published' | 'archived'
  cover_color: string
  created_at: string
  updated_at: string
}

export interface UnitProgressRow {
  id: string
  textbook_id: string
  unit_no: number
  unit_name: string
  sort_order: number
  word_count: number
  learned_words: number
  mastered_words: number
  due_count: number
  weak_words: number
  last_studied_at: string | null
}

/** 孩子是否被家长指定了这本课本。 */
export async function isTextbookAssigned(env: Env, studentId: string, textbookId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    'SELECT id FROM child_textbook WHERE student_user_id = ? AND textbook_id = ?',
  ).bind(studentId, textbookId).first<{ id: string }>()
  return Boolean(row)
}

export async function getTextbookProgress(
  env: Env,
  userId: string,
  masteredIds?: Set<string>,
) {
  const now = new Date().toISOString()
  // 学生端课本列表只返回家长指定的课本：未指定的一本都不出。
  const { results: textbooks } = await env.DB.prepare(
    `SELECT t.*,
       (SELECT COUNT(*) FROM unit u WHERE u.textbook_id = t.id) AS unit_count
     FROM textbook t
     JOIN child_textbook ct ON ct.textbook_id = t.id AND ct.student_user_id = ?
     WHERE t.status = 'published'
     ORDER BY
       CASE t.grade
         WHEN '一年级' THEN 1 WHEN '二年级' THEN 2 WHEN '三年级' THEN 3
         WHEN '四年级' THEN 4 WHEN '五年级' THEN 5 WHEN '六年级' THEN 6
         WHEN '七年级' THEN 7 WHEN '八年级' THEN 8 WHEN '九年级' THEN 9
         ELSE 10 END,
       CASE t.semester WHEN '上册' THEN 1 ELSE 2 END,
       t.name`,
  ).bind(userId).all<TextbookRow & { unit_count: number }>()

  // 只统计家长指定的课本：不加 child_textbook 过滤会全表扫 unit_word
  // （全部 22 本课本的词），仪表盘每次打开都付这个钱。
  const { results: progress } = await env.DB.prepare(
    `SELECT u.textbook_id,
       COUNT(DISTINCT uw.word_id) AS word_count,
       COUNT(DISTINCT CASE WHEN wm.id IS NOT NULL THEN uw.word_id END) AS learned_words,
       COUNT(DISTINCT CASE WHEN wm.is_weak = 1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time <= ?)
         THEN uw.word_id END) AS due_count
     FROM child_textbook ct
     JOIN unit u ON u.textbook_id = ct.textbook_id
     JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE ct.student_user_id = ?
     GROUP BY u.textbook_id`,
  ).bind(now, userId, userId).all<{
    textbook_id: string
    word_count: number
    learned_words: number
    due_count: number
  }>()

  // 已掌握数按核心三项版算（见 coreMastery.ts）：SQL 聚合算不准，
  // 先取每本课本已学词的 id，再与已掌握集合求交集。
  const mastered = masteredIds ?? (await getCore3MasteredWordIds(env, userId))
  const { results: learnedByTextbook } = await env.DB.prepare(
    `SELECT u.textbook_id, uw.word_id
     FROM child_textbook ct
     JOIN unit u ON u.textbook_id = ct.textbook_id
     JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE ct.student_user_id = ?
     GROUP BY u.textbook_id, uw.word_id`,
  ).bind(userId, userId).all<{ textbook_id: string; word_id: string }>()
  const masteredByTextbook = new Map<string, number>()
  for (const row of learnedByTextbook || []) {
    if (!mastered.has(row.word_id)) continue
    masteredByTextbook.set(row.textbook_id, (masteredByTextbook.get(row.textbook_id) || 0) + 1)
  }

  const byId = new Map((progress || []).map((row) => [row.textbook_id, row]))
  return (textbooks || []).map((row) => {
    const stats = byId.get(row.id)
    const wordCount = stats?.word_count || 0
    const learned = stats?.learned_words || 0
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      grade: row.grade,
      semester: row.semester,
      status: row.status,
      coverColor: row.cover_color,
      unitCount: row.unit_count,
      wordCount,
      learnedWords: learned,
      masteredWords: masteredByTextbook.get(row.id) || 0,
      dueCount: stats?.due_count || 0,
      progress: wordCount ? Math.round((learned / wordCount) * 100) : 0,
    }
  })
}

export async function getUnitProgress(
  env: Env,
  userId: string,
  textbookId: string,
  masteredIds?: Set<string>,
): Promise<UnitProgressRow[]> {
  const now = new Date().toISOString()
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.textbook_id, u.unit_no, u.unit_name, u.sort_order,
       COUNT(DISTINCT CASE WHEN w.id IS NOT NULL THEN uw.word_id END) AS word_count,
       COUNT(DISTINCT CASE WHEN wm.id IS NOT NULL THEN uw.word_id END) AS learned_words,
       COUNT(DISTINCT CASE WHEN wm.is_weak = 1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time <= ?)
         THEN uw.word_id END) AS due_count,
       COUNT(DISTINCT CASE WHEN wm.is_weak = 1 THEN uw.word_id END) AS weak_words,
       MAX(wm.updated_at) AS last_studied_at
     FROM unit u
     LEFT JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     LEFT JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE u.textbook_id = ?
     GROUP BY u.id
     ORDER BY u.sort_order, u.unit_no`,
  ).bind(now, userId, textbookId).all<UnitProgressRow>()
  // 已掌握数按核心三项版算：先取每单元已学词的 id，再与已掌握集合求交集。
  const mastered = masteredIds ?? (await getCore3MasteredWordIds(env, userId))
  const { results: learnedByUnit } = await env.DB.prepare(
    `SELECT uw.unit_id, uw.word_id
     FROM unit u
     JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE u.textbook_id = ?
     GROUP BY uw.unit_id, uw.word_id`,
  ).bind(userId, textbookId).all<{ unit_id: string; word_id: string }>()
  const masteredByUnit = new Map<string, number>()
  for (const row of learnedByUnit || []) {
    if (!mastered.has(row.word_id)) continue
    masteredByUnit.set(row.unit_id, (masteredByUnit.get(row.unit_id) || 0) + 1)
  }
  return (results || []).map((row) => ({
    ...row,
    mastered_words: masteredByUnit.get(row.id) || 0,
  }))
}

export function toUnit(row: UnitProgressRow): Unit {
  return {
    id: row.id,
    textbookId: row.textbook_id,
    unitNo: row.unit_no,
    unitName: row.unit_name,
    sortOrder: row.sort_order,
    wordCount: row.word_count,
    learnedWords: row.learned_words,
    masteredWords: row.mastered_words,
    dueCount: row.due_count,
    progress: row.word_count ? Math.round((row.learned_words / row.word_count) * 100) : 0,
  }
}

export async function getCalendar(env: Env, userId: string, days = 30) {
  const start = new Date()
  start.setUTCDate(start.getUTCDate() - (days - 1))
  const startKey = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(start)
  // 起始中国日 00:00 对应的 UTC 时刻：用范围比较替代 date() >= ?，
  // 并用 CROSS JOIN 固定连接顺序，先按 answered_at 范围扫 practice_record
  // （实测普通 JOIN 会让优化器改从 practice_session 驱动，读该用户全部历史记录）。
  // SELECT/GROUP BY 里的 date() 只对范围内行计算，分组语义不变。
  const [startUtc] = cnDayUtcRange(startKey)
  const { results } = await env.DB.prepare(
    `SELECT date(pr.answered_at, '+8 hours') AS day,
       COUNT(*) AS answered,
       COALESCE(SUM(pr.is_correct), 0) AS correct,
       COALESCE(SUM(pr.duration), 0) AS duration_ms
     FROM practice_record pr
     CROSS JOIN practice_session ps ON ps.id = pr.session_id
     WHERE ps.user_id = ? AND pr.answered_at >= ?
     GROUP BY day
     ORDER BY day`,
  ).bind(userId, startUtc).all<{
    day: string
    answered: number
    correct: number
    duration_ms: number
  }>()
  const byDay = new Map((results || []).map((row) => [row.day, row]))
  const calendar = []
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date()
    date.setUTCDate(date.getUTCDate() - i)
    const key = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
    const row = byDay.get(key)
    calendar.push({
      date: key,
      answered: row?.answered || 0,
      correct: row?.correct || 0,
      minutes: row ? Math.round((row.duration_ms / 60000) * 10) / 10 : 0,
    })
  }
  return calendar
}

export function currentStreak(calendar: Array<{ date: string; answered: number }>): number {
  let streak = 0
  for (let i = calendar.length - 1; i >= 0; i--) {
    if ((calendar[i]?.answered || 0) > 0) streak += 1
    else break
  }
  return streak
}

export function joinedRecentResults(row: JoinedWordRow): boolean[] {
  return safeJson<boolean[]>(row.wm_recent_results, []).map(Boolean)
}

export function joinedHasImage(row: JoinedWordRow): boolean {
  return bool(row.has_image) && Boolean(row.image_url)
}
