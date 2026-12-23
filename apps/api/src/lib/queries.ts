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

/** 取词时要不要带图/音频子查询。专项固定题型用不到的那一半可以省掉：
 * 释义/补全/句填两样都不用，看图只用图，听音/听词选音只用音频
 * （eligibility 与干扰项池的依赖已逐题型核对，见 questions.ts）。 */
export interface WordMediaNeeds {
  image: boolean
  audio: boolean
}

const ALL_MEDIA: WordMediaNeeds = { image: true, audio: true }

/**
 * 单词行 + 首属单元/最新已批准图/最新已批准音频三组子查询。
 * unitIdExpr：调用方已经 JOIN 了 unit_word 时直接传 'uw.unit_id'，
 * 省掉首属单元子查询；没 JOIN 的传 null，走首属单元子查询。
 * media 不需要的部分用 NULL 占位，mapWord 读到的字段形状不变。
 */
function wordColumns(unitIdExpr: string | null, media: WordMediaNeeds = ALL_MEDIA): string {
  const unitId = unitIdExpr
    ? `${unitIdExpr} AS unit_id`
    : `(SELECT uw2.unit_id FROM unit_word uw2
        WHERE uw2.word_id = w.id AND uw2.enabled = 1
        ORDER BY uw2.sort_order LIMIT 1) AS unit_id`
  const image = media.image
    ? `(SELECT wi.image_url FROM word_image wi
        WHERE wi.word_id = w.id AND wi.status = 'approved'
        ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
       (SELECT wi.attribution FROM word_image wi
        WHERE wi.word_id = w.id AND wi.status = 'approved'
        ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution`
    : `NULL AS image_url, NULL AS image_attribution`
  const audio = media.audio
    ? `(SELECT wa.audio_url FROM word_audio wa
        WHERE wa.word_id = w.id AND wa.status = 'approved'
        ORDER BY wa.created_at DESC LIMIT 1) AS audio_url`
    : `NULL AS audio_url`
  return `w.*, ${unitId}, ${image}, ${audio}`
}

export const WORD_COLUMNS = wordColumns(null)
/** 已 JOIN unit_word uw 的查询用：unit_id 直接取当前单元，不查首属单元。 */
export const UNIT_WORD_COLUMNS = wordColumns('uw.unit_id')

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
    `SELECT ${UNIT_WORD_COLUMNS}, ${MASTERY_COLUMNS}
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
    `SELECT ${UNIT_WORD_COLUMNS}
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
  media: WordMediaNeeds = ALL_MEDIA,
): Promise<Map<string, JoinedWordRow[]>> {
  const map = new Map<string, JoinedWordRow[]>()
  if (!unitIds.length) return map
  const placeholders = unitIds.map(() => '?').join(',')
  // unit_id 直接取 uw.unit_id 按实际所属单元分组。原来用首属单元子查询
  // 分组：词在两个所选单元里时两行都归到首属单元，flat 成干扰项池后
  // 同词出现两次、专项抽题可能抽中两次。改后每单元各一份，池子在
  // 调用方按词 id 去重（dedupeWordRows）。
  const { results } = await env.DB.prepare(
    `SELECT ${wordColumns('uw.unit_id', media)}, ${MASTERY_COLUMNS}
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

/** 干扰项池按词去重：同词在多个所选单元里只留一份（先到先得）。 */
export function dedupeWordRows(rows: JoinedWordRow[]): JoinedWordRow[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()]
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

/**
 * 判题专用瘦查询：expectedAnswer / explanationForRow 只用拼写、释义、
 * 例句、搭配，听词选音的答案是录音地址才需要 audio_url；图、首属
 * 单元、掌握度都不用（掌握度判题时另查）。每题省约 8 行。
 */
export async function getWordForAnswer(
  env: Env,
  wordId: string,
  needAudio: boolean,
): Promise<JoinedWordRow | null> {
  const audio = needAudio
    ? `(SELECT wa.audio_url FROM word_audio wa
        WHERE wa.word_id = w.id AND wa.status = 'approved'
        ORDER BY wa.created_at DESC LIMIT 1) AS audio_url`
    : `NULL AS audio_url`
  return env.DB.prepare(
    `SELECT w.*, NULL AS unit_id, NULL AS image_url, NULL AS image_attribution, ${audio}
     FROM word w
     WHERE w.id = ?`,
  ).bind(wordId).first<JoinedWordRow>()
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
  // 一条逐词查询在 JS 里聚合：原来 progress 聚合与 learnedByTextbook
  // 两条整本 JOIN 各扫一遍指定课本的 unit_word，算的是同一批词。
  // 同词在同课本多个单元出现时按 (textbook_id, word_id) 去重，
  // 与原 COUNT(DISTINCT word_id) 口径一致；wm 每词一行，去重不影响判定。
  const { results: wordRows } = await env.DB.prepare(
    `SELECT u.textbook_id, uw.word_id,
       wm.id AS wm_id, wm.is_weak, wm.next_review_time
     FROM child_textbook ct
     JOIN unit u ON u.textbook_id = ct.textbook_id
     JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE ct.student_user_id = ?`,
  ).bind(userId, userId).all<{
    textbook_id: string
    word_id: string
    wm_id: string | null
    is_weak: number | null
    next_review_time: string | null
  }>()
  interface TextbookAgg {
    words: Map<string, { learned: boolean; due: boolean }>
  }
  const aggByTextbook = new Map<string, TextbookAgg>()
  const learnedIds: string[] = []
  for (const row of wordRows || []) {
    let agg = aggByTextbook.get(row.textbook_id)
    if (!agg) {
      agg = { words: new Map() }
      aggByTextbook.set(row.textbook_id, agg)
    }
    if (agg.words.has(row.word_id)) continue
    const learned = row.wm_id !== null
    agg.words.set(row.word_id, {
      learned,
      due: learned && (row.is_weak === 1
        || (row.next_review_time !== null && row.next_review_time <= now)),
    })
    if (learned) learnedIds.push(row.word_id)
  }

  // 已掌握数按核心三项版算（见 coreMastery.ts）：SQL 聚合算不准，
  // 与已掌握集合求交集。没传 masteredIds 时只查指定课本已学词的
  // core3，不读该孩子全部掌握度行。
  const mastered = masteredIds ?? (await getCore3MasteredWordIds(env, userId, learnedIds))
  return (textbooks || []).map((row) => {
    const agg = aggByTextbook.get(row.id)
    let learned = 0
    let dueCount = 0
    let masteredWords = 0
    if (agg) {
      for (const [wordId, stats] of agg.words) {
        if (stats.learned) learned += 1
        if (stats.due) dueCount += 1
        if (stats.learned && mastered.has(wordId)) masteredWords += 1
      }
    }
    const wordCount = agg ? agg.words.size : 0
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
      masteredWords,
      dueCount,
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
  // 一条逐词查询在 JS 里聚合（原来聚合 + learnedByUnit 两条整本 JOIN）。
  // LEFT JOIN 保留零词单元；同词同单元只一行（unit_word 唯一约束），
  // 仍按 word_id 去重与原 COUNT(DISTINCT) 口径对齐。停用词 w.id 为
  // NULL，不计入 word_count、也不算已学（与原聚合一致）。
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.textbook_id, u.unit_no, u.unit_name, u.sort_order,
       uw.word_id, w.id AS enabled_word_id,
       wm.id AS wm_id, wm.is_weak, wm.next_review_time, wm.updated_at AS wm_updated_at
     FROM unit u
     LEFT JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
     LEFT JOIN word w ON w.id = uw.word_id AND w.enabled = 1
     LEFT JOIN word_mastery wm ON wm.word_id = w.id AND wm.user_id = ?
     WHERE u.textbook_id = ?
     ORDER BY u.sort_order, u.unit_no`,
  ).bind(userId, textbookId).all<{
    id: string
    textbook_id: string
    unit_no: number
    unit_name: string
    sort_order: number
    word_id: string | null
    enabled_word_id: string | null
    wm_id: string | null
    is_weak: number | null
    next_review_time: string | null
    wm_updated_at: string | null
  }>()
  interface UnitAgg {
    row: UnitProgressRow
    seenWords: Set<string>
    learnedIds: string[]
  }
  const aggByUnit = new Map<string, UnitAgg>()
  const allLearnedIds: string[] = []
  for (const row of results || []) {
    let agg = aggByUnit.get(row.id)
    if (!agg) {
      agg = {
        row: {
          id: row.id,
          textbook_id: row.textbook_id,
          unit_no: row.unit_no,
          unit_name: row.unit_name,
          sort_order: row.sort_order,
          word_count: 0,
          learned_words: 0,
          mastered_words: 0,
          due_count: 0,
          weak_words: 0,
          last_studied_at: null,
        },
        seenWords: new Set(),
        learnedIds: [],
      }
      aggByUnit.set(row.id, agg)
    }
    // MAX(wm.updated_at)：原聚合对全部 JOIN 行取最大，含停用词行
    // （wm 经 w.id 关联，停用词 wm 为 NULL 不影响最大值）。
    if (row.wm_updated_at
      && (!agg.row.last_studied_at || row.wm_updated_at > agg.row.last_studied_at)) {
      agg.row.last_studied_at = row.wm_updated_at
    }
    if (!row.enabled_word_id || !row.word_id || agg.seenWords.has(row.word_id)) continue
    agg.seenWords.add(row.word_id)
    agg.row.word_count += 1
    if (row.wm_id !== null) {
      agg.row.learned_words += 1
      agg.learnedIds.push(row.word_id)
      allLearnedIds.push(row.word_id)
      if (row.is_weak === 1) agg.row.weak_words += 1
      if (row.is_weak === 1
        || (row.next_review_time !== null && row.next_review_time <= now)) {
        agg.row.due_count += 1
      }
    }
  }
  // 已掌握数按核心三项版算：与已掌握集合求交集。没传 masteredIds 时
  // 只查本课本已学词的 core3，不读该孩子全部掌握度行。
  const mastered = masteredIds ?? (await getCore3MasteredWordIds(env, userId, allLearnedIds))
  return [...aggByUnit.values()].map((agg) => ({
    ...agg.row,
    mastered_words: agg.learnedIds.filter((wordId) => mastered.has(wordId)).length,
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
  // 起始中国日 00:00 对应的 UTC 时刻：用范围比较替代 date() >= ?。
  // practice_record 已冗余 user_id（迁移 0023），按 (user_id, answered_at)
  // 覆盖索引只扫自己的记录，不再扫全站窗口记录回查 session 过滤。
  // SELECT/GROUP BY 里的 date() 只对范围内行计算，分组语义不变。
  const [startUtc] = cnDayUtcRange(startKey)
  const { results } = await env.DB.prepare(
    `SELECT date(pr.answered_at, '+8 hours') AS day,
       COUNT(*) AS answered,
       COALESCE(SUM(pr.is_correct), 0) AS correct,
       COALESCE(SUM(pr.duration), 0) AS duration_ms
     FROM practice_record pr
     WHERE pr.user_id = ? AND pr.answered_at >= ?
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
