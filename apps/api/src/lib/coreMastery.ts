// 分题型记掌握 —— 核心三项版（2026-12-05 用户拍板）。
//
// 口径：掌握 = 词强度 >= 3，且释义、补全字母、句子填空（能出的才算）
// 每项强度 >= 2。听力、看图、听词选音照样分题型记、复习时优先补，
// 但不卡住“掌握”。
//
// “能出的才算”与 questions.ts 的 availableTypes 同款规则：
// - 释义：有中文释义才算；
// - 补全字母：拼写字母 >= 3 且不是完整句子；
// - 句子填空：有例句且不是完整句子。
// 完整句子 = 带空格且以句末标点（.!?）结尾。
//
// 注意：word_type_mastery 只认现存 practice_record 回放的结果
// （2026-11-16 之前那批记录被迁移 0013 级联删过，词强度里还留着
// 旧值、分题型表里没有），所以覆盖偏薄、已掌握数会先低后涨，
// 复习队列优先补没过关的题型就是为了把它涨回来。

import type { Env } from '../types'
import { safeJson } from './utils'

/** 核心三项：释义、补全字母、句子填空。 */
export const CORE_TYPES = ['definition_choice', 'letter_fill', 'sentence_fill'] as const
export type CoreType = (typeof CORE_TYPES)[number]
/** 每项过关线：强度 >= 2（该题型至少净答对两次）。 */
export const CORE_PASS_STRENGTH = 2
/** 词强度门槛：与旧口径一致，>= 3。 */
export const WORD_MASTER_STRENGTH = 3

/** 词在核心三项判定里用到的最小字段（DB 行或 Word 都能喂）。 */
export interface CoreWord {
  spelling: string
  chineseDef: string
  examples: unknown[]
}

function isSentenceSpelling(spelling: string): boolean {
  return /[.!?]$/.test(spelling) && spelling.includes(' ')
}

function countLetters(spelling: string): number {
  return spelling.replace(/[^a-zA-Z]/g, '').length
}

/** 该词核心三项里能出的题型（与 availableTypes 的核心三项一致）。 */
export function availableCoreTypes(word: CoreWord): CoreType[] {
  const types: CoreType[] = []
  if (word.chineseDef.trim()) types.push('definition_choice')
  const isSentence = isSentenceSpelling(word.spelling)
  if (countLetters(word.spelling) >= 3 && !isSentence) types.push('letter_fill')
  if (word.examples.length > 0 && !isSentence) types.push('sentence_fill')
  return types
}

/** 该词还没过关的核心题型（能出、但分题型强度 < 2）。 */
export function unpassedCoreTypes(
  word: CoreWord,
  typeStrengths: Map<string, number>,
): CoreType[] {
  return availableCoreTypes(word).filter(
    (type) => (typeStrengths.get(type) ?? 0) < CORE_PASS_STRENGTH,
  )
}

/** 核心三项版“已掌握”：词强度 >= 3 且能出的核心三项全部过关。 */
export function isWordMasteredCore3(
  wordStrength: number,
  word: CoreWord,
  typeStrengths: Map<string, number>,
): boolean {
  if (wordStrength < WORD_MASTER_STRENGTH) return false
  return unpassedCoreTypes(word, typeStrengths).length === 0
}

interface WordMasteryCoreRow {
  word_id: string
  strength: number
  spelling: string
  chinese_def: string | null
  examples: string | null
}

interface TypeMasteryRow {
  word_id: string
  question_type: string
  strength: number
}

/** D1 单查询绑定参数上限 100：IN 列表按 90 分批（另留 user_id 等参数）。 */
const IN_CHUNK = 90

function chunkIds(ids: string[]): string[][] {
  const unique = [...new Set(ids)]
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    chunks.push(unique.slice(i, i + IN_CHUNK))
  }
  return chunks
}

/**
 * 读 word_mastery 行（JOIN word 取核心判定字段）。
 * wordIds 传了就只读这些词（仪表盘/进度/单元练习只关心本局或
 * 指定课本的词，不读孩子全部掌握度行）；不传读全部（旧行为）。
 */
async function loadMasteryRows(
  env: Env,
  userId: string,
  minStrength: number | null,
  wordIds?: string[],
): Promise<WordMasteryCoreRow[]> {
  const strengthFilter = minStrength === null ? '' : ' AND wm.strength >= ?'
  const strengthBind = minStrength === null ? [] : [minStrength]
  if (wordIds === undefined) {
    const { results } = await env.DB.prepare(
      `SELECT wm.word_id, wm.strength, w.spelling, w.chinese_def, w.examples
       FROM word_mastery wm
       JOIN word w ON w.id = wm.word_id AND w.enabled = 1
       WHERE wm.user_id = ?${strengthFilter}`,
    ).bind(userId, ...strengthBind).all<WordMasteryCoreRow>()
    return results || []
  }
  const rows: WordMasteryCoreRow[] = []
  for (const chunk of chunkIds(wordIds)) {
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await env.DB.prepare(
      `SELECT wm.word_id, wm.strength, w.spelling, w.chinese_def, w.examples
       FROM word_mastery wm
       JOIN word w ON w.id = wm.word_id AND w.enabled = 1
       WHERE wm.user_id = ?${strengthFilter} AND wm.word_id IN (${placeholders})`,
    ).bind(userId, ...strengthBind, ...chunk).all<WordMasteryCoreRow>()
    rows.push(...(results || []))
  }
  return rows
}

/** 读核心三项分题型行；wordIds 语义同 loadMasteryRows。 */
async function loadTypeRows(
  env: Env,
  userId: string,
  wordIds?: string[],
): Promise<Map<string, Map<string, number>>> {
  const strengths = new Map<string, Map<string, number>>()
  const collect = (rows: TypeMasteryRow[]) => {
    for (const row of rows) {
      let perWord = strengths.get(row.word_id)
      if (!perWord) {
        perWord = new Map()
        strengths.set(row.word_id, perWord)
      }
      perWord.set(row.question_type, row.strength)
    }
  }
  // 只取核心三项的分题型行：听力/看图/听词选音不参与掌握判定，不读。
  // 两条路径都走覆盖索引（迁移 0024）index-only：词表小时按词 IN 分批
  // 探查；词表大（>180 个词、要分 3 批以上）时改为按用户+核心题型
  // 一次取回再 JS 过滤，省掉逐词探查的索引行。结果集合一致。
  if (wordIds === undefined || new Set(wordIds).size > IN_CHUNK * 2) {
    const wanted = wordIds === undefined ? null : new Set(wordIds)
    const { results } = await env.DB.prepare(
      `SELECT word_id, question_type, strength FROM word_type_mastery
       WHERE user_id = ? AND question_type IN ('definition_choice', 'letter_fill', 'sentence_fill')`,
    ).bind(userId).all<TypeMasteryRow>()
    collect((results || []).filter((row) => !wanted || wanted.has(row.word_id)))
    return strengths
  }
  for (const chunk of chunkIds(wordIds)) {
    const placeholders = chunk.map(() => '?').join(',')
    const { results } = await env.DB.prepare(
      `SELECT word_id, question_type, strength FROM word_type_mastery
       WHERE user_id = ? AND word_id IN (${placeholders})
         AND question_type IN ('definition_choice', 'letter_fill', 'sentence_fill')`,
    ).bind(userId, ...chunk).all<TypeMasteryRow>()
    collect(results || [])
  }
  return strengths
}

function toCoreWord(row: WordMasteryCoreRow): CoreWord {
  return {
    spelling: row.spelling || '',
    chineseDef: row.chinese_def || '',
    examples: safeJson<unknown[]>(row.examples, []),
  }
}

/**
 * 取该用户核心三项版已掌握的词 id 集合。
 * wordIds 传了只判这些词（调用方只关心指定课本/本局的词时用，
 * 结果与全量算完再求交集一致）；不传判全部已学词。
 */
export async function getCore3MasteredWordIds(
  env: Env,
  userId: string,
  wordIds?: string[],
): Promise<Set<string>> {
  if (wordIds !== undefined && !wordIds.length) return new Set()
  const wmRows = await loadMasteryRows(env, userId, WORD_MASTER_STRENGTH, wordIds)
  const strengths = await loadTypeRows(env, userId, wordIds)
  const mastered = new Set<string>()
  for (const row of wmRows) {
    const word = toCoreWord(row)
    if (isWordMasteredCore3(row.strength, word, strengths.get(row.word_id) ?? new Map())) {
      mastered.add(row.word_id)
    }
  }
  return mastered
}

/**
 * 取该用户每个词还没过关的核心题型（词 id -> 未过关核心题型列表）。
 * 复习队列与出题轮换用：优先补这些题型。
 * 只含“词强度 >= 1 且答过至少一次”的词（没碰过的词不进复习，只进单元练习的新词组）。
 * wordIds 传了只算这些词（单元练习只给本单元词挑题型）；
 * 复习补满逻辑要看全部未过关词来选候选，那里不传。
 */
export async function getUnpassedCoreTypeMap(
  env: Env,
  userId: string,
  wordIds?: string[],
): Promise<Map<string, CoreType[]>> {
  const map = new Map<string, CoreType[]>()
  if (wordIds !== undefined && !wordIds.length) return map
  const wmRows = await loadMasteryRows(env, userId, null, wordIds)
  const strengths = await loadTypeRows(env, userId, wordIds)
  for (const row of wmRows) {
    const word = toCoreWord(row)
    const unpassed = unpassedCoreTypes(word, strengths.get(row.word_id) ?? new Map())
    if (unpassed.length > 0) map.set(row.word_id, unpassed)
  }
  return map
}
