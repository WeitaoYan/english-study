import { Hono } from 'hono'
import { z } from 'zod'
import { QUESTION_TYPE_LABELS, sentenceFillAcceptedAnswers, type QuestionPayload, type QuestionType, type ReviewWord } from '@english-study/shared'
import type { AppEnv, MasteryRow, WordRow } from '../types'
import { requireAuth, requireRole } from '../lib/auth'
import { parseBody } from '../lib/http'
import { computeMastery, masteryToApi } from '../lib/srs'
import { getCore3MasteredWordIds, getUnpassedCoreTypeMap, type CoreType } from '../lib/coreMastery'
import { applyManualQuestion, availableTypes, blankAtSentenceStart, buildQuestions, capitalizeFirst, chooseType, expectedAnswer, explanationForRow, maskWordInPhrase, type ManualQuestion } from '../lib/questions'
import { enrichSpecialPractices, getSpecialPracticeForStudent } from '../lib/special'
import { getTopErrorWords } from '../lib/mistakes'
import { getStudentMembership } from '../lib/membership'
import { isQuestionType, mapWord } from '../lib/mappers'
import {
  currentStreak,
  getCalendar,
  getTextbookProgress,
  getUnitProgress,
  isTextbookAssigned,
  dedupeWordRows,
  getWordById,
  getWordForAnswer,
  getWordsForUnit,
  getWordsForUnits,
  getUnitWords,
  getUnitMastery,
  getUnitWordsVersion,
  mapJoinedWord,
  toUnit,
  WORD_COLUMNS,
  UNIT_WORD_COLUMNS,
  MASTERY_COLUMNS,
  type JoinedWordRow,
} from '../lib/queries'
import { checkIncentives } from '../lib/incentives'
import { cnDayUtcRange, dateKeyInCN, nowIso, safeJson, uuid } from '../lib/utils'

const student = new Hono<AppEnv>()
student.use('*', requireAuth, requireRole('student'))

// 严格大小写判题（2026-12-26 用户定）：只归一空白，大小写完全按
// 词条/正确答案。chinese、monday、i、Apple（普通词）都算错；
// 选择题选项本就是原样，同样大小写敏感比。
function normalizeAnswer(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

const sessionSchema = z.object({
  mode: z.enum(['unit', 'review', 'special', 'mistake']).default('unit'),
  unitId: z.string().optional(),
  // 专项练习：套题 id（mode=special 时必填）。
  specialPracticeId: z.string().optional(),
  // 复习模式的题数不由这里定：后端按家长设的每日限额与当日已答题数算；
  // 单元模式同样由家长设的每局题数定。limit 只作专项练习的上限参考。
  limit: z.number().int().min(1).max(50).optional(),
})

// 家长给孩子设的每日复习题数（默认 10），存在 family_member 上。
async function getReviewDailyLimit(env: AppEnv['Bindings'], studentId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT fm.review_daily_limit AS review_daily_limit
     FROM family_member fm JOIN family f ON f.id = fm.family_id
     WHERE fm.student_user_id = ? AND fm.status = 'active' AND fm.enabled = 1
     ORDER BY fm.created_at LIMIT 1`,
  ).bind(studentId).first<{ review_daily_limit: number }>()
  const value = row?.review_daily_limit
  return typeof value === 'number' && value >= 1 && value <= 50 ? value : 10
}

// 家长给孩子设的单元练习每局题数（默认 10），存在 family_member 上。
async function getPracticeLimit(env: AppEnv['Bindings'], studentId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT fm.practice_limit AS practice_limit
     FROM family_member fm JOIN family f ON f.id = fm.family_id
     WHERE fm.student_user_id = ? AND fm.status = 'active' AND fm.enabled = 1
     ORDER BY fm.created_at LIMIT 1`,
  ).bind(studentId).first<{ practice_limit: number }>()
  const value = row?.practice_limit
  return typeof value === 'number' && value >= 1 && value <= 50 ? value : 10
}

// 孩子今天已答的复习题数（每道题一条 practice_record，按中国日期算）。
// practice_record 已冗余 user_id（迁移 0023），按 (user_id, answered_at)
// 覆盖索引只扫自己的今日记录；mode 在 session 上，只对自己今日记录回查。
async function countReviewedToday(env: AppEnv['Bindings'], studentId: string, today: string): Promise<number> {
  const [dayStartUtc, dayEndUtc] = cnDayUtcRange(today)
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM practice_record pr
     JOIN practice_session ps ON ps.id = pr.session_id
     WHERE pr.user_id = ? AND ps.mode = 'review'
       AND pr.answered_at >= ? AND pr.answered_at < ?`,
  ).bind(studentId, dayStartUtc, dayEndUtc).first<{ total: number }>()
  return row?.total || 0
}

interface ManualQuestionRow {
  id: string
  word_id: string
  type: string
  stem: string
  options: string
  correct_answer: string
  explanation: string | null
  created_at: string
}

/**
 * 一次查齐本局所有词的已发布人工题，按 (word_id, type) 留最新一道。
 * 原来每道题单独查一次（一局 30 次往返），语义不变：同词同题型取最新。
 */
async function loadManualQuestions(
  env: AppEnv['Bindings'],
  wordIds: string[],
): Promise<Map<string, ManualQuestion>> {
  const map = new Map<string, ManualQuestion>()
  const uniqueIds = [...new Set(wordIds)]
  if (!uniqueIds.length) return map
  const placeholders = uniqueIds.map(() => '?').join(',')
  const { results } = await env.DB.prepare(
    `SELECT id, word_id, type, stem, options, correct_answer, explanation, created_at
     FROM question
     WHERE word_id IN (${placeholders}) AND status = 'published'
     ORDER BY created_at DESC`,
  ).bind(...uniqueIds).all<ManualQuestionRow>()
  for (const row of results || []) {
    if (!isQuestionType(row.type)) continue
    const key = `${row.word_id}:${row.type}`
    if (map.has(key)) continue
    map.set(key, {
      id: row.id,
      type: row.type,
      stem: row.stem,
      options: safeJson<string[]>(row.options, []).map(String),
      correctAnswer: row.correct_answer,
      explanation: row.explanation,
    })
  }
  return map
}

student.get('/dashboard', async (c) => {
  const user = c.get('user')
  const today = dateKeyInCN()
  const [dayStartUtc, dayEndUtc] = cnDayUtcRange(today)

  // 今日统计按 (user_id, answered_at) 覆盖索引只读自己的今日记录
  // （同 countReviewedToday 的理由）。
  const todayStats = await c.env.DB.prepare(
    `SELECT COUNT(*) AS answered,
       COALESCE(SUM(pr.is_correct), 0) AS correct,
       COUNT(DISTINCT pr.word_id) AS words,
       COALESCE(SUM(pr.duration), 0) AS duration_ms
     FROM practice_record pr
     WHERE pr.user_id = ? AND pr.answered_at >= ? AND pr.answered_at < ?`,
  ).bind(user.id, dayStartUtc, dayEndUtc).first<{ answered: number; correct: number; words: number; duration_ms: number }>()

  // 今日新词 = 今天答过的词里、今天之前从没答过的。不再全历史 GROUP BY：
  // 先取今天的词（几十个），再逐个用 (user_id, word_id, answered_at)
  // 索引查有没有更早记录。
  const newWords = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM (
       SELECT DISTINCT pr.word_id
       FROM practice_record pr
       WHERE pr.user_id = ? AND pr.answered_at >= ? AND pr.answered_at < ?
     ) recent
     WHERE NOT EXISTS (
       SELECT 1 FROM practice_record pr2
       WHERE pr2.user_id = ? AND pr2.word_id = recent.word_id AND pr2.answered_at < ?
     )`,
  ).bind(user.id, dayStartUtc, dayEndUtc, user.id, dayStartUtc).first<{ total: number }>()

  const reviewedWords = await c.env.DB.prepare(
    `SELECT COUNT(DISTINCT pr.word_id) AS total
     FROM practice_record pr
     JOIN practice_session ps ON ps.id = pr.session_id
     WHERE pr.user_id = ? AND ps.mode = 'review'
       AND pr.answered_at >= ? AND pr.answered_at < ?`,
  ).bind(user.id, dayStartUtc, dayEndUtc).first<{ total: number }>()

  // 已掌握数按核心三项版算（词强度 >= 3 且能出的释义/补全/句填都 >= 2）：
  // “能出”依赖词字段，SQL 里算不准，在 JS 里算。
  // totals 与已学词列表一条查询拿齐，JS 里算 learned/weak/due 与已掌握交集。
  // 指定课本词单用 IN 子查询一次物化（child_textbook -> unit -> unit_word
  // 全程覆盖索引，迁移 0024），不再对每条 word_mastery 行做三表 EXISTS
  // 探查；word_mastery 侧走 idx_wm_user_cover 只读索引。停用词不计入：
  // 复习页本来就不出停用词，仪表盘多算它会造成 8 比 7 这类差 1 的现象。
  const { results: assignedRows } = await c.env.DB.prepare(
    `SELECT wm.word_id, wm.is_weak, wm.next_review_time
     FROM word_mastery wm
     WHERE wm.user_id = ?
       AND wm.word_id IN (
         SELECT uw.word_id
         FROM child_textbook ct
         JOIN unit u ON u.textbook_id = ct.textbook_id
         JOIN unit_word uw ON uw.unit_id = u.id AND uw.enabled = 1
         WHERE ct.student_user_id = ?
       )
       AND EXISTS (SELECT 1 FROM word w WHERE w.id = wm.word_id AND w.enabled = 1)`,
  ).bind(user.id, user.id).all<{
    word_id: string
    is_weak: number
    next_review_time: string | null
  }>()
  const totalsNow = nowIso()
  const totals = {
    learned_words: (assignedRows || []).length,
    weak_words: (assignedRows || []).filter((row) => row.is_weak === 1).length,
    due_today: (assignedRows || []).filter(
      (row) => row.is_weak === 1
        || (row.next_review_time !== null && row.next_review_time <= totalsNow),
    ).length,
  }
  // core3 只判指定课本已学词（与全量算完求交集一致），不读全部掌握度行。
  const masteredIds = await getCore3MasteredWordIds(
    c.env,
    user.id,
    (assignedRows || []).map((row) => row.word_id),
  )
  const masteredWords = (assignedRows || []).filter((row) => masteredIds.has(row.word_id)).length

  const textbooks = await getTextbookProgress(c.env, user.id, masteredIds)
  const calendar = await getCalendar(c.env, user.id, 30)
  const { results: recent } = await c.env.DB.prepare(
    `SELECT ps.id, ps.mode, ps.end_time, ps.total_count, ps.correct_count,
       u.unit_name, t.name AS textbook_name
     FROM practice_session ps
     LEFT JOIN unit u ON u.id = ps.unit_id
     LEFT JOIN textbook t ON t.id = ps.textbook_id
     WHERE ps.user_id = ? AND ps.end_time IS NOT NULL
     ORDER BY ps.end_time DESC LIMIT 5`,
  ).bind(user.id).all<{
    id: string
    mode: string
    end_time: string | null
    total_count: number
    correct_count: number
    unit_name: string | null
    textbook_name: string | null
  }>()

  const answered = todayStats?.answered || 0
  const correct = todayStats?.correct || 0
  return c.json({
    today: {
      answered,
      correct,
      accuracy: answered ? Math.round((correct / answered) * 100) : 0,
      minutes: Math.round(((todayStats?.duration_ms || 0) / 60000) * 10) / 10,
      newWords: newWords?.total || 0,
      reviewedWords: reviewedWords?.total || 0,
    },
    totals: {
      learnedWords: totals?.learned_words || 0,
      masteredWords,
      weakWords: totals?.weak_words || 0,
      dueToday: totals?.due_today || 0,
      streakDays: currentStreak(calendar),
    },
    textbooks,
    recentSessions: (recent || []).map((row) => ({
      id: row.id,
      mode: row.mode,
      unitName: row.unit_name,
      textbookName: row.textbook_name,
      finishedAt: row.end_time,
      totalCount: row.total_count,
      correctCount: row.correct_count,
    })),
    calendar,
    membership: await getStudentMembership(c.env, user.id),
  })
})

// 查单词（D1 节约口径）：不做服务端逐字搜索。首次进入拉一次轻量词索引
// （id+拼写+中文释义，启用词约 2265 条），前端本地缓存 7 天、搜索过滤
// 全在本地零 D1；点开详情才按 id 查一条。索引全表扫约 2265 rows_read，
// Worker 内存缓存 1 小时多用户共享摊薄（每 isolate 每小时至多扫一次）。
let wordIndexCache: { at: number; words: { id: string; spelling: string; chineseDef: string }[] } | null = null
student.get('/words/index', async (c) => {
  const now = Date.now()
  if (!wordIndexCache || now - wordIndexCache.at > 3600_000) {
    const { results } = await c.env.DB.prepare(
      `SELECT id, spelling, chinese_def FROM word WHERE enabled = 1 ORDER BY spelling_lower`,
    ).all<{ id: string; spelling: string; chinese_def: string }>()
    wordIndexCache = {
      at: now,
      words: (results || []).map((row) => ({ id: row.id, spelling: row.spelling, chineseDef: row.chinese_def })),
    }
  }
  return c.json({ data: wordIndexCache.words })
})

// 单词详情：主键查一条 + 已批准图/音频子查询，个位数 rows_read。
// audio_url 是 /api/audio/:wordId 直链，播放时该接口查 1 行 word_audio 后读 R2。
student.get('/words/:id', async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT w.id, w.spelling, w.phonetic, w.pos, w.chinese_def, w.english_def,
            w.difficulty, w.has_image, w.image_id, w.enabled, w.examples, w.collocations,
            (SELECT wi.image_url FROM word_image wi
              WHERE wi.word_id = w.id AND wi.status = 'approved'
              ORDER BY wi.created_at DESC LIMIT 1) AS image_url,
            (SELECT wi.attribution FROM word_image wi
              WHERE wi.word_id = w.id AND wi.status = 'approved'
              ORDER BY wi.created_at DESC LIMIT 1) AS image_attribution,
            (SELECT wa.audio_url FROM word_audio wa
              WHERE wa.word_id = w.id AND wa.status = 'approved'
              ORDER BY wa.created_at DESC LIMIT 1) AS audio_url
     FROM word w WHERE w.id = ? AND w.enabled = 1`,
  ).bind(c.req.param('id')).first<WordRow>()
  if (!row) return c.json({ error: '单词不存在' }, 404)
  return c.json({ data: mapWord(row) })
})

student.get('/textbooks', async (c) => {
  return c.json({ data: await getTextbookProgress(c.env, c.get('user').id) })
})

// 孩子看自己的错词重练词单：只取家长报告里每种题型错得最多的 3 个词
// （近 7 天，与报告默认窗口一致）。词单为空时前端显示“无词可练”，
// 不编造词单；开局仍以后端现算的词单为准。
student.get('/mistake-review', async (c) => {
  const words = await getTopErrorWords(c.env, c.get('user').id, 7)
  return c.json({ days: 7, words, totalWords: words.length })
})

// 孩子看家长给自己建的专项练习套题。
student.get('/special-practices', async (c) => {
  const user = c.get('user')
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, question_type, unit_ids, question_count, created_at
     FROM special_practice WHERE student_user_id = ? ORDER BY created_at DESC`,
  ).bind(user.id).all<{
    id: string
    title: string
    question_type: string
    unit_ids: string
    question_count: number
    created_at: string
  }>()
  return c.json({ data: await enrichSpecialPractices(c.env, results || []) })
})

student.get('/textbooks/:id', async (c) => {
  const user = c.get('user')
  const textbook = await c.env.DB.prepare(
    `SELECT * FROM textbook WHERE id = ? AND status = 'published'`,
  ).bind(c.req.param('id')).first<{
    id: string
    name: string
    version: string
    grade: string
    semester: string
    status: 'published'
    cover_color: string
  }>()
  if (!textbook) return c.json({ error: '课本不存在' }, 404)
  // 未被家长指定的课本直接 404，孩子按 id 猜也打不开。
  if (!(await isTextbookAssigned(c.env, user.id, textbook.id))) return c.json({ error: '课本不存在' }, 404)
  // core3 在两个进度函数内部按各自已学词范围算，不预先全量算一遍。
  const units = await getUnitProgress(c.env, user.id, textbook.id)
  const all = await getTextbookProgress(c.env, user.id)
  const summary = all.find((item) => item.id === textbook.id)
  return c.json({
    textbook: summary || {
      id: textbook.id,
      name: textbook.name,
      version: textbook.version,
      grade: textbook.grade,
      semester: textbook.semester,
      status: textbook.status,
      coverColor: textbook.cover_color,
      unitCount: units.length,
      wordCount: 0,
      learnedWords: 0,
      masteredWords: 0,
      dueCount: 0,
      progress: 0,
    },
    units: units.map(toUnit),
  })
})

student.get('/units/:id', async (c) => {
  const user = c.get('user')
  const unitId = c.req.param('id')
  const unit = await c.env.DB.prepare(
    `SELECT u.id, u.textbook_id, u.unit_no, u.unit_name, u.sort_order,
       t.name, t.version, t.grade, t.semester
     FROM unit u JOIN textbook t ON t.id = u.textbook_id
     WHERE u.id = ? AND t.status = 'published'`,
  ).bind(unitId).first<{
    id: string
    textbook_id: string
    unit_no: number
    unit_name: string
    sort_order: number
    name: string
    version: string
    grade: string
    semester: string
  }>()
  if (!unit) return c.json({ error: '单元不存在' }, 404)
  // 单元所属课本未被指定时，单元详情也打不开。
  if (!(await isTextbookAssigned(c.env, user.id, unit.textbook_id))) return c.json({ error: '单元不存在' }, 404)
  const progressRows = await getUnitProgress(c.env, user.id, unit.textbook_id)
  const progress = progressRows.find((row) => row.id === unitId)
  // 单词分两部分：静态内容按版本号缓存（没变就不下发），掌握度每次都重新算。
  const { version: wordsVersion, wordCount } = await getUnitWordsVersion(c.env, unitId)
  const clientVersion = c.req.query('wordsVersion') || ''
  const wordsChanged = clientVersion !== wordsVersion
  const words = wordsChanged ? await getUnitWords(c.env, unitId) : null
  const mastery = await getUnitMastery(c.env, user.id, unitId)
  return c.json({
    unit: progress ? toUnit(progress) : {
      id: unit.id,
      textbookId: unit.textbook_id,
      unitNo: unit.unit_no,
      unitName: unit.unit_name,
      sortOrder: unit.sort_order,
      wordCount,
      learnedWords: 0,
      masteredWords: 0,
      dueCount: 0,
      progress: 0,
    },
    textbook: {
      id: unit.textbook_id,
      name: unit.name,
      version: unit.version,
      grade: unit.grade,
      semester: unit.semester,
    },
    words,
    wordsVersion,
    wordsChanged,
    mastery,
  })
})

student.get('/review', async (c) => {
  const user = c.get('user')
  const now = nowIso()
  const { results } = await c.env.DB.prepare(
    `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
     FROM word_mastery wm
     JOIN word w ON w.id = wm.word_id AND w.enabled = 1
     WHERE wm.user_id = ?
       AND (wm.is_weak = 1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time <= ?))
       -- 今日复习只出指定课本里的词。
       AND EXISTS (
         SELECT 1 FROM unit_word uw
         JOIN unit u ON u.id = uw.unit_id AND uw.enabled = 1
         JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
         WHERE uw.word_id = wm.word_id
       )
     ORDER BY wm.is_weak DESC, wm.next_review_time ASC
     LIMIT 100`,
  ).bind(user.id, now, user.id).all<JoinedWordRow>()

  const words: ReviewWord[] = (results || []).map((row) => {
    const word = mapJoinedWord(row)
    const isWeak = Boolean(row.wm_is_weak)
    const isDue = Boolean(row.wm_next_review_time && row.wm_next_review_time <= now)
    return {
      ...word,
      reason: isWeak && isDue ? 'both' : isWeak ? 'weak' : 'due',
    }
  })
  const dailyLimit = await getReviewDailyLimit(c.env, user.id)
  const reviewedToday = await countReviewedToday(c.env, user.id, dateKeyInCN())
  return c.json({
    date: dateKeyInCN(),
    words,
    weakCount: words.filter((word) => word.mastery?.isWeak).length,
    dueCount: words.length,
    dailyLimit,
    reviewedToday,
    remainingToday: Math.max(0, dailyLimit - reviewedToday),
  })
})

student.post('/practice/sessions', async (c) => {
  const user = c.get('user')
  const body = await parseBody(c, sessionSchema)
  // 会员门槛：家庭会员到期后不能开新局（四种模式都卡）；已开的局答题不受影响，
  // 能答完结算。家长端查看报告、设置等不受限。
  const membership = await getStudentMembership(c.env, user.id)
  if (!membership.active) {
    return c.json({ error: '会员已到期，暂时不能练习，请让家长在家长端续费' }, 403)
  }
  const now = nowIso()
  let selected: JoinedWordRow[] = []
  let unitId: string | null = body.unitId || null
  let mode: 'unit' | 'review' | 'special' | 'mistake' = body.mode
  let textbookId: string | null = null
  // 专项练习：套题 id 与固定题型；specialPoolRows 是全部指定单元的词（干扰项池）。
  let specialPracticeId: string | null = null
  let specialFixedType: QuestionType | null = null
  // 错词重练：每道题有自己的固定题型（取自报告里它原来错过的题型），
  // 与 selected 一一对应。同一个词可能在两种题型下都进每题型前 3，
  // 那就出两道不同题型的题；不能按词 id 存 Map，后写的题型会覆盖先写的，
  // 两道题就变成一模一样（2026-12-22 当当 clothes 句子填空连出两次）。
  let mistakeFixedTypeList: Array<QuestionType | undefined> | null = null
  let specialPoolRows: JoinedWordRow[] | null = null
  // 单元练习：当前练的单元的全部词。干扰项池必须用这个单元的词，不能按
  // 词的“首属单元”（WORD_COLUMNS 里 sort_order 最小的那个单元）取——
  // 一个词多单元出现时，首属单元可能不是当前练的单元（如 two 在 Numbers
  // 里 sort_order 3、四单元里 6，池子会错取成 Numbers 的词）。
  let unitPracticeRows: JoinedWordRow[] | null = null
  // 优先补没过关的核心题型：词 id -> 该词未过关的核心题型（分题型记掌握用），
  // 复习与单元练习出题时先出这些题型。
  let preferTypesByWord: Map<string, QuestionType[]> | null = null

  if (body.mode === 'review') {
    // 每日复习题数是家长设的：今天已答的先扣掉，剩多少取多少；到量了直接
    // 返回“今日复习已完成”，不再开局。前端不传 limit，后端说了算。
    const dailyLimit = await getReviewDailyLimit(c.env, user.id)
    const reviewedToday = await countReviewedToday(c.env, user.id, dateKeyInCN())
    const remaining = dailyLimit - reviewedToday
    if (remaining <= 0) {
      return c.json({
        sessionId: '',
        mode,
        unitId,
        totalCount: 0,
        questions: [],
        empty: true,
        message: '今日复习已完成，明天再来',
      })
    }
    const limit = Math.min(body.limit ?? remaining, remaining)
    const { results } = await c.env.DB.prepare(
      `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
       FROM word_mastery wm
       JOIN word w ON w.id = wm.word_id AND w.enabled = 1
       WHERE wm.user_id = ?
         AND (wm.is_weak = 1 OR (wm.next_review_time IS NOT NULL AND wm.next_review_time <= ?))
         AND EXISTS (
           SELECT 1 FROM unit_word uw
           JOIN unit u ON u.id = uw.unit_id AND uw.enabled = 1
           JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
           WHERE uw.word_id = wm.word_id
         )
       ORDER BY wm.is_weak DESC, wm.next_review_time ASC
       LIMIT ?`,
    ).bind(user.id, now, user.id, limit).all<JoinedWordRow>()
    selected = results || []
    // 复习队列优先补没过关的核心题型：弱/到期词不够数时，用有没过关核心题型
    // 的词补满（即使它还没到复习时间），这样核心三项的已掌握数才能涨回来。
    // 出题时也会先出这些没过关的题型（见 preferTypesByWord）。
    preferTypesByWord = await getUnpassedCoreTypeMap(c.env, user.id)
    if (selected.length < limit && preferTypesByWord.size > 0) {
      const picked = new Set(selected.map((row) => row.id))
      const extraIds = [...preferTypesByWord.keys()].filter((id) => !picked.has(id))
      if (extraIds.length > 0) {
        // 多取几个候选：有些词可能不在指定课本里，会被下面的 EXISTS 滤掉。
        const need = limit - selected.length
        const candidates = extraIds.slice(0, need + 10)
        const placeholders = candidates.map(() => '?').join(',')
        const { results: extra } = await c.env.DB.prepare(
          `SELECT ${WORD_COLUMNS}, ${MASTERY_COLUMNS}
           FROM word_mastery wm
           JOIN word w ON w.id = wm.word_id AND w.enabled = 1
           WHERE wm.user_id = ? AND wm.word_id IN (${placeholders})
             AND EXISTS (
               SELECT 1 FROM unit_word uw
               JOIN unit u ON u.id = uw.unit_id AND uw.enabled = 1
               JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
               WHERE uw.word_id = wm.word_id
             )
           ORDER BY wm.next_review_time ASC
           LIMIT ?`,
        ).bind(user.id, ...candidates, user.id, need).all<JoinedWordRow>()
        selected = [...selected, ...(extra || [])]
      }
    }
  } else if (body.mode === 'special') {
    if (!body.specialPracticeId) return c.json({ error: '缺少套题参数' }, 400)
    const practice = await getSpecialPracticeForStudent(c.env, user.id, body.specialPracticeId)
    if (!practice) return c.json({ error: '套题不存在' }, 404)
    const fixedType = practice.question_type as QuestionType
    const unitIds = safeJson<string[]>(practice.unit_ids, [])
    if (!unitIds.length) return c.json({ error: '套题没有指定单元' }, 400)
    // 套题的单元须仍属于被指定的课本（家长可能后来取消指定）。
    const placeholders = unitIds.map(() => '?').join(',')
    const { results: assignedUnits } = await c.env.DB.prepare(
      `SELECT u.id FROM unit u
       JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
       WHERE u.id IN (${placeholders})`,
    ).bind(user.id, ...unitIds).all<{ id: string }>()
    const assigned = new Set((assignedUnits || []).map((row) => row.id))
    const activeUnitIds = unitIds.filter((id) => assigned.has(id))
    if (!activeUnitIds.length) {
      return c.json({ error: '套题的单元已不在指定课本里' }, 403)
    }
    // 只留能出固定题型的词，再轮换抽取（见下方取词逻辑）；题数取套题设定（不超可出题的词数）。
    // 按固定题型按需取图/音频：释义/补全/句填两样都不用，看图只用图，
    // 听音/听词选音只用音频（eligibility 与干扰项依赖已逐题型核对）。
    const media = {
      image: fixedType === 'image_choice',
      audio: fixedType === 'audio_choice' || fixedType === 'pronunciation_choice',
    }
    const wordsByUnit = await getWordsForUnits(c.env, user.id, activeUnitIds, media)
    // 同词在多个所选单元里只留一份，避免抽题抽中两次。
    const allRows = dedupeWordRows([...wordsByUnit.values()].flat())
    const eligible = allRows.filter((row) => availableTypes(mapWord(row)).includes(fixedType))
    if (!eligible.length) {
      return c.json({
        sessionId: '',
        mode,
        unitId,
        totalCount: 0,
        questions: [],
        empty: true,
        message: `这些单元里没有能出「${QUESTION_TYPE_LABELS[fixedType]}」的单词`,
      })
    }
    // 轮换取词：按该题型上次答题时间排，最久没练（或没练过）的先出，
    // 池子没轮完之前连续几组不重复；同时间并列时随机。以前是每组独立
    // 随机抽，33 个词抽 10 个，第三组可能全是前两组见过的
    // （2026-12-23 当当四单元句子填空实测）。
    const { results: lastAnswered } = await c.env.DB.prepare(
      `SELECT word_id, last_answered_at FROM word_type_mastery
       WHERE user_id = ? AND question_type = ?`,
    ).bind(user.id, fixedType).all<{ word_id: string; last_answered_at: string | null }>()
    const lastByWord = new Map(
      (lastAnswered || []).map((row) => [row.word_id, row.last_answered_at || '']),
    )
    const shuffled = [...eligible]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]
    }
    shuffled.sort((a, b) =>
      (lastByWord.get(a.id) || '').localeCompare(lastByWord.get(b.id) || ''))
    const limit = Math.min(body.limit ?? practice.question_count, practice.question_count)
    selected = shuffled.slice(0, limit)
    // 组内顺序再打乱，避免按上次时间排的痕迹太明显。
    for (let i = selected.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[selected[i], selected[j]] = [selected[j]!, selected[i]!]
    }
    specialPracticeId = practice.id
    specialFixedType = fixedType
    specialPoolRows = allRows
  } else if (body.mode === 'mistake') {
    // 错词重练：词单只取家长报告里每种题型错得最多的 3 个词（近 7 天，
    // 与报告默认窗口一致），每个词按它原来错过的题型出题；不占每日复习限额。
    const mistakeWords = await getTopErrorWords(c.env, user.id, 7)
    if (!mistakeWords.length) {
      return c.json({
        sessionId: '',
        mode,
        unitId,
        totalCount: 0,
        questions: [],
        empty: true,
        message: '最近没有错词可以重练，练几局再来看看',
      })
    }
    const wordIds = mistakeWords.map((word) => word.wordId)
    const placeholders = wordIds.map(() => '?').join(',')
    // 只留仍在被指定课本里的词：家长可能后来取消了某本课本的指定。
    const { results: wordUnits } = await c.env.DB.prepare(
      `SELECT DISTINCT uw.word_id AS word_id, uw.unit_id AS unit_id
       FROM unit_word uw
       JOIN unit u ON u.id = uw.unit_id
       JOIN child_textbook ct ON ct.textbook_id = u.textbook_id AND ct.student_user_id = ?
       WHERE uw.word_id IN (${placeholders}) AND uw.enabled = 1`,
    ).bind(user.id, ...wordIds).all<{ word_id: string; unit_id: string }>()
    const unitsByWord = new Map<string, string[]>()
    for (const row of wordUnits || []) {
      const list = unitsByWord.get(row.word_id) || []
      list.push(row.unit_id)
      unitsByWord.set(row.word_id, list)
    }
    const unitIds = [...new Set((wordUnits || []).map((row) => row.unit_id))]
    const wordsByUnit = await getWordsForUnits(c.env, user.id, unitIds)
    const allRows = dedupeWordRows([...wordsByUnit.values()].flat())
    // 只留能出该词报告题型的词（没录音的词出不了听音题、没图的出不了看图题），
    // 出不了的直接跳过，不混进别的题型。
    const eligible: Array<{ row: JoinedWordRow; type: QuestionType }> = []
    for (const mistake of mistakeWords) {
      const row = await getWordById(c.env, user.id, mistake.wordId)
      if (!row || !unitsByWord.has(mistake.wordId)) continue
      if (!availableTypes(mapWord(row)).includes(mistake.type)) continue
      eligible.push({ row, type: mistake.type })
    }
    if (!eligible.length) {
      return c.json({
        sessionId: '',
        mode,
        unitId,
        totalCount: 0,
        questions: [],
        empty: true,
        message: '这些错词暂时出不了对应的题型，练几局再来看看',
      })
    }
    // 同一个词的两种题型错开排，不相邻出现。
    const ordered: typeof eligible = []
    const pending = [...eligible]
    while (pending.length) {
      const lastWordId = ordered[ordered.length - 1]?.row.id
      const index = pending.findIndex((item) => item.row.id !== lastWordId)
      ordered.push(pending.splice(index === -1 ? 0 : index, 1)[0]!)
    }
    selected = ordered.map((item) => item.row)
    mistakeFixedTypeList = ordered.map((item) => item.type)
    // 干扰项从错词所在单元的全部词里取（池子更大，看图/听音题才有足够选项）。
    specialPoolRows = allRows
  } else {
    if (!body.unitId) return c.json({ error: '请选择单元' }, 400)
    const unitRow = await c.env.DB.prepare(
      'SELECT textbook_id FROM unit WHERE id = ?',
    ).bind(body.unitId).first<{ textbook_id: string }>()
    if (!unitRow) return c.json({ error: '该单元不存在' }, 404)
    // 单元所属课本未被家长指定时，拒绝开局。
    if (!(await isTextbookAssigned(c.env, user.id, unitRow.textbook_id))) {
      return c.json({ error: '该单元的课本未指定给孩子' }, 403)
    }
    const all = await getWordsForUnit(c.env, user.id, body.unitId)
    unitPracticeRows = all
    // 轮换取词：同组内按“最久没练”排，熟练度都一样时每局取下一批，
    // 避免每次都取排在最前面的同一批词；并列时保持单元内原顺序。
    const orderIndex = new Map(all.map((row, index) => [row.id, index]))
    const byUnitOrder = (a: JoinedWordRow, b: JoinedWordRow) =>
      (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0)
    const due = all
      .filter((row) => row.wm_is_weak === 1 || (row.wm_next_review_time && row.wm_next_review_time <= now))
      .sort((a, b) => {
        const weak = (b.wm_is_weak === 1 ? 1 : 0) - (a.wm_is_weak === 1 ? 1 : 0)
        if (weak) return weak
        const next = (a.wm_next_review_time || '').localeCompare(b.wm_next_review_time || '')
        return next || byUnitOrder(a, b)
      })
    const fresh = all.filter((row) => !row.wm_id)
    const rest = all
      .filter((row) => !due.includes(row) && !fresh.includes(row))
      .sort((a, b) => {
        const last = (a.wm_last_review_time || '').localeCompare(b.wm_last_review_time || '')
        return last || byUnitOrder(a, b)
      })
    // 单元练习每局题数由家长设定（默认 10），后端说了算，前端不传 limit。
    const practiceLimit = await getPracticeLimit(c.env, user.id)
    selected = [...due, ...fresh, ...rest].slice(0, practiceLimit)
    // 单元练习出题时也优先补没过关的核心题型；只查本单元词的，
    // 不读孩子全部掌握度行（preferTypes 只用于给本局词挑题型）。
    preferTypesByWord = await getUnpassedCoreTypeMap(c.env, user.id, all.map((row) => row.id))
    if (!all.length) return c.json({ error: '该单元暂无启用单词' }, 404)
  }

  if (!selected.length) {
    return c.json({
      sessionId: '',
      mode,
      unitId,
      totalCount: 0,
      questions: [],
      empty: true,
      message: mode === 'review'
        ? '今天没有到期需要复习的单词'
        : mode === 'mistake'
          ? '最近没有错词可以重练，练几局再来看看'
          : '暂时没有可练习的单词',
    })
  }

  const unitIds = [...new Set(selected.map((row) => row.unit_id).filter(Boolean))] as string[]
  // 专项练习：干扰项从全部指定单元的词里取（池子更大，看图/听音题才有足够选项），
  // 不再按单单元取；单元练习：干扰项从当前练的单元取（unitPracticeRows），
  // 不能按词的首属单元取；其余模式仍按单单元取。
  // 单元练习不用 context（池子就是 unitPracticeRows），不查这一次。
  const context = specialPoolRows || mode === 'unit'
    ? new Map<string, JoinedWordRow[]>()
    : await getWordsForUnits(c.env, user.id, unitIds)
  // 人工题一次查齐本局所有词（按词+题型取最新），不再逐题查。
  const manualQuestions = await loadManualQuestions(c.env, selected.map((row) => row.id))
  const questions: QuestionPayload[] = []
  for (const [selectedIndex, row] of selected.entries()) {
    const pool = specialPoolRows
      || (mode === 'unit' && unitPracticeRows ? unitPracticeRows : (row.unit_id ? (context.get(row.unit_id) || [row]) : [row]))
    // 错词重练每道题有自己的固定题型；专项练习全队一种题型。
    const fixedType = mistakeFixedTypeList?.[selectedIndex] ?? specialFixedType ?? undefined
    const word = mapWord(row)
    // 目标题型：固定题型，或按轮换从该词能出的题型里挑；
    // 有没过关的核心题型时先出它（复习/单元练习优先补短板）。
    const intended = fixedType ?? chooseType(word, questions.length, preferTypesByWord?.get(row.id))
    const generated = buildQuestions([row], pool, questions.length, fixedType, preferTypesByWord ?? undefined)
    let question = generated[0]
    if (!question) continue
    // 人工题优先：按目标题型先找人工题，有就直接用——即使自动题已回落到别的题型，
    // 人工题也照样顶上去（管理员建这道题就是希望它出现）。判题仍以人工题自己的
    // correct_answer 为准（提交时按 questionId 取）。
    const manual = manualQuestions.get(`${row.id}:${intended}`)
    if (manual) {
      const merged = applyManualQuestion(question, word, manual)
      if (merged) {
        questions.push(merged)
        continue
      }
      // 人工题不满足题型依赖（如看图没图、听音没录音）时，继续走自动题。
    }
    // 没有（可用的）人工题，走原来的自动出题逻辑。
    // 题型固定：生成函数回落到别的题型时直接跳过该词，不混进别的题型。
    if (fixedType && question.type !== fixedType) continue
    // 自动题回落后类型可能与目标不同，再按最终类型补查一次人工题（兼容旧行为：
    // 比如目标是句子填空、回落成补全字母后，有人工补全字母题也可以用）。
    if (question.type !== intended) {
      const fallbackManual = manualQuestions.get(`${row.id}:${question.type}`)
      if (fallbackManual) {
        const merged = applyManualQuestion(question, word, fallbackManual)
        if (merged) question = merged
      }
    }
    questions.push(question)
  }

  // 专项练习与错词重练跨多个单元/课本，不记单本课本；其余模式按首个单元的课本记。
  if (mode !== 'special' && mode !== 'mistake') {
    const firstUnit = selected.find((row) => row.unit_id)?.unit_id
    if (firstUnit) {
      const unitRow = await c.env.DB.prepare(
        'SELECT textbook_id FROM unit WHERE id = ?',
      ).bind(firstUnit).first<{ textbook_id: string }>()
      textbookId = unitRow?.textbook_id || null
    }
  }

  const sessionId = uuid('s')
  await c.env.DB.prepare(
    `INSERT INTO practice_session
      (id, user_id, textbook_id, unit_id, special_practice_id, mode, questions_json, start_time, total_count, correct_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).bind(
    sessionId,
    user.id,
    textbookId,
    unitId,
    specialPracticeId,
    mode,
    JSON.stringify(questions),
    now,
    questions.length,
  ).run()

  return c.json({
    sessionId,
    mode,
    unitId,
    specialPracticeId,
    totalCount: questions.length,
    questions,
    empty: false,
  })
})

student.get('/practice/sessions/:id', async (c) => {
  const user = c.get('user')
  const session = await c.env.DB.prepare(
    `SELECT id, mode, unit_id, questions_json, start_time, end_time, total_count, correct_count
     FROM practice_session WHERE id = ? AND user_id = ?`,
  ).bind(c.req.param('id'), user.id).first<{
    id: string
    mode: string
    unit_id: string | null
    questions_json: string
    start_time: string
    end_time: string | null
    total_count: number
    correct_count: number
  }>()
  if (!session) return c.json({ error: '练习不存在' }, 404)
  const questions = safeJson<QuestionPayload[]>(session.questions_json, [])
  return c.json({
    sessionId: session.id,
    mode: session.mode,
    unitId: session.unit_id,
    totalCount: questions.length,
    questions,
    finished: Boolean(session.end_time),
  })
})

const answerSchema = z.object({
  sessionId: z.string().min(1),
  wordId: z.string().min(1),
  type: z.string().min(1),
  answer: z.string().max(300),
  prompt: z.string().max(500).optional(),
  durationMs: z.number().int().min(0).max(3600000).default(0),
})

student.post('/practice/answer', async (c) => {
  const user = c.get('user')
  const body = await parseBody(c, answerSchema)
  if (!isQuestionType(body.type)) return c.json({ error: '题型不正确' }, 400)
  const type = body.type as QuestionType

  const session = await c.env.DB.prepare(
    `SELECT id, end_time, questions_json, mode, unit_id
     FROM practice_session WHERE id = ? AND user_id = ?`,
  ).bind(body.sessionId, user.id).first<{
    id: string
    end_time: string | null
    questions_json: string
    mode: string
    unit_id: string | null
  }>()
  if (!session) return c.json({ error: '练习不存在' }, 404)
  if (session.end_time) return c.json({ error: '本次练习已结束' }, 409)

  const plan = safeJson<QuestionPayload[]>(session.questions_json, [])
  const planned = plan.find((item) => item.wordId === body.wordId && item.type === type)
  if (!planned) return c.json({ error: '题目不属于本次练习' }, 400)

  // 判题瘦查询：只有听词选音的答案需要录音地址，其余不用图/音频/掌握度。
  const word = await getWordForAnswer(c.env, body.wordId, type === 'pronunciation_choice')
  if (!word) return c.json({ error: '单词不存在' }, 404)

  let correctAnswer = expectedAnswer(word as WordRow, type)
  let explanation = explanationForRow(word)
  if (planned.questionId) {
    const manual = await c.env.DB.prepare(
      'SELECT correct_answer, explanation FROM question WHERE id = ?',
    ).bind(planned.questionId).first<{ correct_answer: string; explanation: string | null }>()
    if (manual) {
      correctAnswer = manual.correct_answer
      explanation = manual.explanation || explanation
    }
  }
  // 句子填空（手打）空在句首时，正确答案为首字母大写
  // 形式（与出题端同一推导）；空在句中保持词条原样。
  if (type === 'sentence_fill' && blankAtSentenceStart(planned.stem)) {
    correctAnswer = capitalizeFirst(correctAnswer.trim())
  }
  // 搭配题判分兼容两种提交：完整短语（现行模板置换后的选项就是完整短语），
  // 以及挖空形式（上一版挖空方案产生的会话仍在有效期内，照样判对）。
  // 两种都大小写敏感（短语里专有名词如 play Chinese chess 的 Chinese 必须大写）。
  // 返回给前端的 correctAnswer 仍是完整短语，便于答错时学习。
  const maskedCollocation = type === 'collocation_choice'
    ? maskWordInPhrase(correctAnswer, planned.wordSpelling)
    : null
  // 句子填空等价写法（every day/everyday、mum/mom、colour/color、favourite/favorite，见 shared）：
  // 人工题正确答案是这几词之一时同样适用（按 correctAnswer 形态匹配，
  // 与自动/人工无关）；返回给前端的 correctAnswer 仍是词条原样。
  const acceptedAnswers = type === 'sentence_fill'
    ? sentenceFillAcceptedAnswers(correctAnswer)
    : [correctAnswer]
  const isCorrect = acceptedAnswers.some(
    (accepted) => normalizeAnswer(body.answer) === normalizeAnswer(accepted),
  )
    || (maskedCollocation !== null
      && normalizeAnswer(body.answer) === normalizeAnswer(maskedCollocation))
  // 答错且只是大小写不同：前端点明大小写问题。等价写法同样比
  // （如句首填 every day、句中填 Every Day 都算只错大小写）。
  const caseOnlyWrong = !isCorrect && (
    acceptedAnswers.some(
      (accepted) => normalizeAnswer(body.answer).toLowerCase() === normalizeAnswer(accepted).toLowerCase(),
    )
    || (maskedCollocation !== null
      && normalizeAnswer(body.answer).toLowerCase() === normalizeAnswer(maskedCollocation).toLowerCase())
  )
  const now = new Date()
  const existing = await c.env.DB.prepare(
    'SELECT * FROM word_mastery WHERE user_id = ? AND word_id = ?',
  ).bind(user.id, word.id).first<MasteryRow>()
  const update = computeMastery(existing, isCorrect, now)

  if (existing) {
    await c.env.DB.prepare(
      `UPDATE word_mastery SET strength = ?, next_review_time = ?, last_review_time = ?,
        consecutive_correct = ?, consecutive_wrong = ?, accuracy = ?, is_weak = ?,
        recent_results = ?, total_attempts = ?, correct_attempts = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(
      update.strength,
      update.nextReviewTime,
      update.lastReviewTime,
      update.consecutiveCorrect,
      update.consecutiveWrong,
      update.accuracy,
      update.isWeak ? 1 : 0,
      JSON.stringify(update.recentResults),
      update.totalAttempts,
      update.correctAttempts,
      nowIso(),
      existing.id,
    ).run()
  } else {
    await c.env.DB.prepare(
      `INSERT INTO word_mastery
        (id, user_id, word_id, strength, next_review_time, last_review_time,
         consecutive_correct, consecutive_wrong, accuracy, is_weak, recent_results,
         total_attempts, correct_attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid('wm'),
      user.id,
      word.id,
      update.strength,
      update.nextReviewTime,
      update.lastReviewTime,
      update.consecutiveCorrect,
      update.consecutiveWrong,
      update.accuracy,
      update.isWeak ? 1 : 0,
      JSON.stringify(update.recentResults),
      update.totalAttempts,
      update.correctAttempts,
      nowIso(),
    ).run()
  }

  // 分题型强度：同一套 SRS，按实际出的题型记。recent_results 不存到这张表，
  // computeMastery 只用它算 accuracy/isWeak（这里不用），强度与连对次数的计算不受影响。
  const existingType = await c.env.DB.prepare(
    'SELECT * FROM word_type_mastery WHERE user_id = ? AND word_id = ? AND question_type = ?',
  ).bind(user.id, word.id, type).first<{
    id: string
    strength: number
    consecutive_correct: number
    consecutive_wrong: number
    total_attempts: number
    correct_attempts: number
  }>()
  const typeUpdate = computeMastery(
    existingType ? {
      id: existingType.id,
      user_id: user.id,
      word_id: word.id,
      strength: existingType.strength,
      next_review_time: null,
      last_review_time: null,
      consecutive_correct: existingType.consecutive_correct,
      consecutive_wrong: existingType.consecutive_wrong,
      accuracy: 0,
      is_weak: 0,
      recent_results: '[]',
      total_attempts: existingType.total_attempts,
      correct_attempts: existingType.correct_attempts,
      updated_at: '',
    } : null,
    isCorrect,
    now,
  )
  if (existingType) {
    await c.env.DB.prepare(
      `UPDATE word_type_mastery SET strength = ?, consecutive_correct = ?, consecutive_wrong = ?,
        total_attempts = ?, correct_attempts = ?, last_answered_at = ?, updated_at = ?
       WHERE id = ?`,
    ).bind(
      typeUpdate.strength,
      typeUpdate.consecutiveCorrect,
      typeUpdate.consecutiveWrong,
      typeUpdate.totalAttempts,
      typeUpdate.correctAttempts,
      nowIso(),
      nowIso(),
      existingType.id,
    ).run()
  } else {
    await c.env.DB.prepare(
      `INSERT INTO word_type_mastery
        (id, user_id, word_id, question_type, strength, consecutive_correct, consecutive_wrong,
         total_attempts, correct_attempts, last_answered_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid('wtm'),
      user.id,
      word.id,
      type,
      typeUpdate.strength,
      typeUpdate.consecutiveCorrect,
      typeUpdate.consecutiveWrong,
      typeUpdate.totalAttempts,
      typeUpdate.correctAttempts,
      nowIso(),
      nowIso(),
    ).run()
  }

  // 答题记录 + 按天汇总（practice_daily，迁移 0024）+ 会话计数同批写入：
  // D1 batch 是事务，三者要么全成要么全不成，汇总不会与记录漂移。
  // practice_record 必须带 user_id（窗口统计靠它走覆盖索引）。
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO practice_record
        (id, session_id, user_id, question_id, word_id, question_type, prompt, correct_answer,
         user_answer, is_correct, duration, answered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      uuid('r'),
      body.sessionId,
      user.id,
      planned.questionId || null,
      word.id,
      type,
      body.prompt || planned.stem || planned.prompt,
      correctAnswer,
      body.answer,
      isCorrect ? 1 : 0,
      body.durationMs,
      now.toISOString(),
    ),
    c.env.DB.prepare(
      `INSERT INTO practice_daily (user_id, day, answered, correct, duration_ms)
       VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (user_id, day) DO UPDATE SET
         answered = answered + 1,
         correct = correct + excluded.correct,
         duration_ms = duration_ms + excluded.duration_ms`,
    ).bind(user.id, dateKeyInCN(now), isCorrect ? 1 : 0, body.durationMs),
    c.env.DB.prepare(
      `UPDATE practice_session SET correct_count = correct_count + ?,
         duration_ms = duration_ms + ?
       WHERE id = ?`,
    ).bind(isCorrect ? 1 : 0, body.durationMs, body.sessionId),
  ])

  return c.json({
    isCorrect,
    correctAnswer,
    caseOnlyWrong,
    explanation,
    mastery: masteryToApi(update),
  })
})

student.post('/practice/sessions/:id/finish', async (c) => {
  const user = c.get('user')
  const session = await c.env.DB.prepare(
    `SELECT id, unit_id, mode, start_time, end_time, total_count, correct_count, duration_ms
     FROM practice_session WHERE id = ? AND user_id = ?`,
  ).bind(c.req.param('id'), user.id).first<{
    id: string
    unit_id: string | null
    mode: string
    start_time: string
    end_time: string | null
    total_count: number
    correct_count: number
    duration_ms: number
  }>()
  if (!session) return c.json({ error: '练习不存在' }, 404)

  let incentiveEvents = 0
  let totalCount = session.total_count
  let correctCount = session.correct_count
  let durationMs = session.duration_ms

  if (!session.end_time) {
    // 错词重练一词可答多次（答错重排队尾），结算按词去重算，与进度条和
    // correctWords/wrongWords 的按词口径一致；其他模式一题一词，按记录数算不变。
    const stats =
      session.mode === 'mistake'
        ? await c.env.DB.prepare(
            `SELECT COUNT(*) AS total, COALESCE(SUM(max_correct), 0) AS correct,
               COALESCE(SUM(word_duration), 0) AS duration
             FROM (SELECT word_id, MAX(is_correct) AS max_correct,
               SUM(duration) AS word_duration
               FROM practice_record WHERE session_id = ? GROUP BY word_id)`,
          ).bind(session.id).first<{ total: number; correct: number; duration: number }>()
        : await c.env.DB.prepare(
            `SELECT COUNT(*) AS total, COALESCE(SUM(is_correct), 0) AS correct,
               COALESCE(SUM(duration), 0) AS duration
             FROM practice_record WHERE session_id = ?`,
          ).bind(session.id).first<{ total: number; correct: number; duration: number }>()
    totalCount = stats?.total || session.total_count
    correctCount = stats?.correct || session.correct_count
    durationMs = Date.now() - new Date(session.start_time).getTime()
    await c.env.DB.prepare(
      `UPDATE practice_session SET end_time = ?, total_count = ?, correct_count = ?,
         duration_ms = ? WHERE id = ?`,
    ).bind(nowIso(), totalCount, correctCount, durationMs, session.id).run()
    incentiveEvents = await checkIncentives(c.env, user.id, session.id, session.unit_id)
  }

  const { results: words } = await c.env.DB.prepare(
    `SELECT w.spelling, MAX(pr.is_correct) AS is_correct
     FROM practice_record pr JOIN word w ON w.id = pr.word_id
     WHERE pr.session_id = ? GROUP BY w.id`,
  ).bind(session.id).all<{ spelling: string; is_correct: number }>()

  return c.json({
    sessionId: session.id,
    totalCount,
    correctCount,
    accuracy: totalCount ? Math.round((correctCount / totalCount) * 100) : 0,
    durationMs,
    correctWords: (words || []).filter((word) => word.is_correct === 1).map((word) => word.spelling),
    wrongWords: (words || []).filter((word) => word.is_correct !== 1).map((word) => word.spelling),
    incentiveEvents,
  })
})

student.get('/progress', async (c) => {
  const user = c.get('user')
  // 课本进度只算一次；core3 在进度函数内部按已学词范围算。
  const allTextbooks = await getTextbookProgress(c.env, user.id)
  const textbookId = c.req.query('textbookId') || allTextbooks[0]?.id
  if (!textbookId) return c.json({ error: '暂无可用课本' }, 404)
  const textbook = allTextbooks.find((row) => row.id === textbookId)
  if (!textbook) return c.json({ error: '课本不存在' }, 404)

  const units = (await getUnitProgress(c.env, user.id, textbookId)).map((row) => ({
    ...toUnit(row),
    weakWords: row.weak_words,
    lastStudiedAt: row.last_studied_at,
  }))

  const { results: weakRows } = await c.env.DB.prepare(
    `SELECT ${UNIT_WORD_COLUMNS}, ${MASTERY_COLUMNS}
     FROM word_mastery wm
     JOIN word w ON w.id = wm.word_id AND w.enabled = 1
     JOIN unit_word uw ON uw.word_id = w.id AND uw.enabled = 1
     JOIN unit u ON u.id = uw.unit_id
     WHERE wm.user_id = ? AND wm.is_weak = 1 AND u.textbook_id = ?
     GROUP BY w.id
     ORDER BY wm.accuracy ASC, wm.consecutive_wrong DESC
     LIMIT 50`,
  ).bind(user.id, textbookId).all<JoinedWordRow>()

  return c.json({
    textbook,
    units,
    weakWords: (weakRows || []).map(mapJoinedWord),
    calendar: await getCalendar(c.env, user.id, 30),
  })
})

student.get('/rewards', async (c) => {
  const user = c.get('user')
  const { results: families } = await c.env.DB.prepare(
    `SELECT fm.family_id, f.parent_user_id, u.nickname AS parent_name
     FROM family_member fm
     JOIN family f ON f.id = fm.family_id
     JOIN user u ON u.id = f.parent_user_id
     WHERE fm.student_user_id = ? AND fm.status = 'active' AND fm.enabled = 1`,
  ).bind(user.id).all<{ family_id: string; parent_user_id: string; parent_name: string }>()

  const familyIds = (families || []).map((row) => row.family_id)
  let rules: Array<Record<string, unknown>> = []
  let events: Array<Record<string, unknown>> = []
  if (familyIds.length) {
    const placeholders = familyIds.map(() => '?').join(',')
    const { results: ruleRows } = await c.env.DB.prepare(
      `SELECT * FROM incentive_rule WHERE family_id IN (${placeholders}) AND enabled = 1
       ORDER BY created_at DESC`,
    ).bind(...familyIds).all<Record<string, unknown>>()
    const { results: eventRows } = await c.env.DB.prepare(
      `SELECT * FROM incentive_event WHERE student_user_id = ?
       ORDER BY triggered_at DESC LIMIT 100`,
    ).bind(user.id).all<Record<string, unknown>>()
    rules = ruleRows || []
    events = eventRows || []
  }

  const { results: invites } = await c.env.DB.prepare(
    `SELECT fm.id, fm.family_id, u.nickname AS parent_name, fm.relation, fm.created_at
     FROM family_member fm
     JOIN family f ON f.id = fm.family_id
     JOIN user u ON u.id = f.parent_user_id
     WHERE fm.student_user_id = ? AND fm.status = 'pending'
     ORDER BY fm.created_at DESC`,
  ).bind(user.id).all<{
    id: string
    family_id: string
    parent_name: string
    relation: string
    created_at: string
  }>()

  const normalizedEvents = events.map((row) => ({
    id: row.id as string,
    familyId: row.family_id as string,
    studentUserId: row.student_user_id as string,
    ruleId: row.rule_id as string,
    triggerType: row.trigger_type as string,
    triggerParams: safeJson(row.trigger_params as string, {}),
    rewardDescription: row.reward_description as string,
    triggeredAt: row.triggered_at as string,
    status: row.status as string,
    confirmedAt: (row.confirmed_at as string) || null,
    redeemedAt: (row.redeemed_at as string) || null,
    note: (row.note as string) || null,
  }))

  const counts = {
    pending_confirm: normalizedEvents.filter((ev) => ev.status === 'pending_confirm').length,
    pending_redeem: normalizedEvents.filter((ev) => ev.status === 'pending_redeem').length,
    redeemed: normalizedEvents.filter((ev) => ev.status === 'redeemed').length,
    revoked: normalizedEvents.filter((ev) => ev.status === 'revoked').length,
  }

  return c.json({
    rules: rules.map((row) => ({
      id: row.id,
      familyId: row.family_id,
      triggerType: row.trigger_type,
      triggerParams: safeJson(row.trigger_params as string, {}),
      rewardDescription: row.reward_description,
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
    })),
    events: normalizedEvents,
    invites: (invites || []).map((row) => ({
      id: row.id,
      familyId: row.family_id,
      parentName: row.parent_name,
      relation: row.relation,
      createdAt: row.created_at,
    })),
    counts,
  })
})

export default student
