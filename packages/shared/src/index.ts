export type Role = 'student' | 'parent' | 'admin'

export type QuestionType =
  | 'definition_choice'
  | 'letter_fill'
  | 'sentence_fill'
  | 'image_choice'
  | 'audio_choice'
  | 'pronunciation_choice'
  | 'collocation_choice'

export type IncentiveTrigger =
  | 'unit_complete'
  | 'streak_days'
  | 'daily_accuracy'
  | 'weekly_wrong_lt'
  | 'review_count'

export type IncentiveStatus =
  | 'pending_confirm'
  | 'pending_redeem'
  | 'redeemed'
  | 'revoked'

export interface UserSummary {
  id: string
  role: Role
  nickname: string
  /** 家长创建的孩子账号没有邮箱，email 为 null，且没有直接登录方式。 */
  email: string | null
  /** 邮箱是否已认证；未认证不影响使用，但不能自助找回密码。 */
  emailVerified?: boolean
  enabled: boolean
  /** 家长切换到孩子视角时才有值：切回家长身份必须验证该家长的密码。 */
  switchedFromParent?: { id: string; nickname: string } | null
}

export interface AuthResponse {
  user: UserSummary
}

export interface ExampleSentence {
  en: string
  zh?: string
}

export interface Collocation {
  phrase: string
  zh?: string
}

export interface Word {
  id: string
  spelling: string
  phonetic: string | null
  pos: string | null
  chineseDef: string
  englishDef: string | null
  difficulty: number
  hasImage: boolean
  imageId: string | null
  imageUrl: string | null
  imageStatus: 'pending' | 'approved' | 'rejected' | null
  /** 最新已通过图片的署名行（开源图片按 CC 协议须署名；人工上传的为 null）。 */
  imageAttribution: string | null
  enabled: boolean
  examples: ExampleSentence[]
  collocations: Collocation[]
  audioUrl: string | null
}

export interface Mastery {
  strength: number
  nextReviewTime: string | null
  lastReviewTime: string | null
  consecutiveCorrect: number
  consecutiveWrong: number
  accuracy: number
  isWeak: boolean
  recentResults: boolean[]
  totalAttempts: number
}

export interface WordWithMastery extends Word {
  mastery: Mastery | null
  unitId?: string
}

export interface Textbook {
  id: string
  name: string
  version: string
  grade: string
  semester: string
  status: 'draft' | 'published' | 'archived'
  coverColor: string
  unitCount: number
  wordCount: number
  learnedWords: number
  masteredWords: number
  dueCount: number
  progress: number
}

// 家长给孩子指定课本时用的选项：全部已发布课本 + 是否已指定给该孩子。
export interface ChildTextbookOption {
  id: string
  name: string
  version: string
  grade: string
  semester: string
  coverColor: string
  unitCount: number
  assigned: boolean
}

// 家长指定课本前预览单词表用的轻量结构：只要拼写/音标/词性/释义，
// 不下发图片、录音、例句，也不算掌握度。
export interface TextbookPreviewWord {
  id: string
  spelling: string
  phonetic: string | null
  pos: string | null
  chineseDef: string
}

export interface TextbookPreviewUnit {
  id: string
  unitNo: number
  unitName: string
  wordCount: number
  words: TextbookPreviewWord[]
}

export interface TextbookPreview {
  textbook: {
    id: string
    name: string
    version: string
    grade: string
    semester: string
    unitCount: number
    wordCount: number
  }
  units: TextbookPreviewUnit[]
}

// 专项练习套题：家长给孩子建的固定题型练习，指定单元范围，每套默认 10 题。
// 每次开局从这些单元里随机抽词，只出这一种题型。
export interface SpecialPracticeUnit {
  id: string
  unitNo: number
  unitName: string
  textbookName: string
}

export interface SpecialPractice {
  id: string
  title: string
  questionType: QuestionType
  questionCount: number
  createdAt: string
  units: SpecialPracticeUnit[]
  wordCount: number
  // 建套题时回显：所选单元里能出该题型的词数；列表不算它。
  eligibleWordCount?: number
}

export interface SpecialPracticeCreate {
  title?: string
  questionType: QuestionType
  unitIds: string[]
  questionCount?: number
}

/**
 * 错词重练的词单：只取家长报告“错在哪里”里每种题型错得最多的 3 个词，
 * 每个词配它原来错过的题型（重练就按这个题型出题）。
 */
export interface MistakeWord {
  wordId: string
  spelling: string
  chineseDef: string
  type: QuestionType
  ability: QuestionAbility
  /** 该题型下近 days 天答错的次数。 */
  wrong: number
}

export interface MistakeReviewResponse {
  /** 与家长报告默认窗口一致：近 7 天。 */
  days: number
  words: MistakeWord[]
  totalWords: number
}

export interface Unit {
  id: string
  textbookId: string
  unitNo: number
  unitName: string
  sortOrder: number
  wordCount: number
  learnedWords: number
  masteredWords: number
  dueCount: number
  progress: number
}

export interface TextbookDetail {
  textbook: Textbook
  units: Unit[]
}

/** 管理端更换单词音频时的备选录音（MP3 直链，可直接试听）。 */
export interface AudioCandidate {
  url: string
  /** 显示标签，如“美音”“英音”“Lingua Libre（说话人）”。 */
  label: string
  /** 口音：us | uk | au | ca | other。 */
  pronunciationType: string
  /** 来源：dictionaryapi | wiktionary | lingua-libre。 */
  source: string
}

/** 单词当前音频（管理端）。 */
export interface WordAudioInfo {
  audioUrl: string | null
  pronunciationType: string | null
  source: string | null
  createdAt: string | null
}

/** 管理端更换单词配图时的备选图片（可直接预览）。 */
export interface ImageCandidate {
  url: string
  /** 显示标签，如“Twemoji 卡通”“Openverse 插画”“维基百科首图”。 */
  label: string
  /** 来源：twemoji | openverse-illustration | wikipedia | openverse。 */
  source: string
  license: string
  creator: string
  attribution: string
  /** svg（Twemoji）或 photo（JPG/PNG）。 */
  kind: 'svg' | 'photo'
}

/** 单词当前配图（管理端）。 */
export interface WordImageInfo {
  imageUrl: string | null
  source: string | null
  license: string | null
  creator: string | null
  attribution: string | null
  status: 'pending' | 'approved' | 'rejected' | null
  createdAt: string | null
}

/** 单元内单个词的最新掌握度（每次打开单元都重新算，不进本地缓存）。 */
export interface UnitWordMastery {
  wordId: string
  strength: number
  accuracy: number
  isWeak: boolean
}

export interface UnitDetail {
  unit: Unit
  textbook: Pick<Textbook, 'id' | 'name' | 'version' | 'grade' | 'semester'>
  /** 单元单词（静态内容）：wordsVersion 没变时为 null，用本地缓存。 */
  words: Word[] | null
  /** 单元单词内容版本号：单词内容、成员、排序、录音、图片任一变化即变。 */
  wordsVersion: string
  /** 本次返回的 words 是否为最新全量（false 时 words 为 null）。 */
  wordsChanged: boolean
  /** 各词最新掌握度（每次都重新算，不进缓存）。 */
  mastery: UnitWordMastery[]
}

export interface QuestionPayload {
  key: string
  wordId: string
  type: QuestionType
  typeLabel: string
  prompt: string
  wordSpelling: string
  phonetic: string | null
  pos: string | null
  stem: string | null
  options: string[] | null
  imageUrl: string | null
  /** 配图署名行（仅看图选词且图片有署名时有值）。 */
  imageAttribution: string | null
  audioUrl: string | null
  hint: string | null
  /** 人工题库题目 ID；动态生成的题目为 null，用于答题记录追溯。 */
  questionId?: string | null
}

export interface PracticeSessionPayload {
  sessionId: string
  mode: 'unit' | 'review' | 'special' | 'mistake'
  unitId: string | null
  specialPracticeId?: string | null
  totalCount: number
  questions: QuestionPayload[]
  resumed?: boolean
}

export interface AnswerResult {
  isCorrect: boolean
  correctAnswer: string
  /** 答错且只是大小写不同（严格大小写判题，2026-12-26 定）。 */
  caseOnlyWrong?: boolean
  explanation: string
  // 本地先判时 mastery 为 null（解析与记忆强度等服务端后台确认后补齐）。
  mastery: Mastery | null
}

export interface PracticeSummary {
  sessionId: string
  totalCount: number
  correctCount: number
  accuracy: number
  durationMs: number
  correctWords: string[]
  wrongWords: string[]
  incentiveEvents: number
}

export interface ReviewWord extends WordWithMastery {
  reason: 'due' | 'weak' | 'both'
}

export interface ReviewQueue {
  date: string
  words: ReviewWord[]
  weakCount: number
  dueCount: number
  // 家长设的每日复习题数与今日进度：剩 0 时当天不再开复习局。
  dailyLimit: number
  reviewedToday: number
  remainingToday: number
}

export interface CalendarDay {
  date: string
  answered: number
  correct: number
  minutes: number
}

export interface StudentDashboard {
  today: {
    answered: number
    correct: number
    accuracy: number
    minutes: number
    newWords: number
    reviewedWords: number
  }
  totals: {
    learnedWords: number
    masteredWords: number
    weakWords: number
    dueToday: number
    streakDays: number
  }
  textbooks: Textbook[]
  recentSessions: Array<{
    id: string
    mode: string
    unitName: string | null
    textbookName: string | null
    finishedAt: string | null
    totalCount: number
    correctCount: number
  }>
  calendar: CalendarDay[]
  membership: MembershipInfo
}

// 家庭会员状态：到期后学生不能开新练习局，家长端查看不受限。
export interface MembershipInfo {
  expiresAt: string | null
  active: boolean
  daysLeft: number
  // 是否仍在注册试用期（只有试用流水、还没正式开通/续费过）；家长端接口返回。
  trial?: boolean
}

// 会员定价（2026-12-21 定）：手动转账 + 管理员后台开通或发放兑换码自助兑换，无自动续费。
// 价格只作展示与对账参考，改价改这里一处。
export const MEMBERSHIP_PLANS = [
  { key: 'monthly', label: '月付', days: 30, priceYuan: 9.9 },
  { key: 'yearly', label: '年付', days: 365, priceYuan: 69 },
] as const

export const MEMBERSHIP_PRICE_TEXT = MEMBERSHIP_PLANS
  .map((plan) => `${plan.label} ${plan.priceYuan} 元（${plan.days} 天）`)
  .join(' / ')

export interface ProgressUnit extends Unit {
  weakWords: number
  lastStudiedAt: string | null
}

export interface ProgressOverview {
  textbook: Textbook
  units: ProgressUnit[]
  weakWords: WordWithMastery[]
  calendar: CalendarDay[]
}

export interface ChildSummary {
  id: string
  nickname: string
  relation: string
  status: 'pending' | 'active' | 'rejected'
  today: {
    answered: number
    accuracy: number
    minutes: number
  }
  week: {
    answered: number
    newWords: number
    accuracy: number
    activeDays: number
  }
  pendingRewards: number
  weakWords: number
}

export interface TrendPoint {
  date: string
  label: string
  answered: number
  correct: number
  accuracy: number
  minutes: number
}

export interface WeakWordReport {
  id: string
  spelling: string
  chineseDef: string
  phonetic: string | null
  accuracy: number
  totalAttempts: number
  consecutiveWrong: number
  errorTypes: string[]
}

export interface ReviewExplanation {
  wordId: string
  spelling: string
  reason: string
  nextReviewTime: string | null
}

export interface TypeErrorStat {
  type: QuestionType
  label: string
  ability: QuestionAbility
  answered: number
  correct: number
  wrong: number
  accuracy: number
  topErrors: Array<{ spelling: string; chineseDef: string; wrong: number }>
}

export interface ParentReport {
  child: {
    id: string
    nickname: string
  }
  today: StudentDashboard['today']
  week: {
    answered: number
    correct: number
    accuracy: number
    minutes: number
    newWords: number
    activeDays: number
  }
  units: Array<{
    id: string
    unitName: string
    textbookName: string
    wordCount: number
    learnedWords: number
    masteredWords: number
    progress: number
  }>
  weakWords: WeakWordReport[]
  reviewExplanations: ReviewExplanation[]
  trend: TrendPoint[]
  pendingRewards: number
  /** 按题型统计的错题情况（与趋势图同窗口：近 7 天或近 30 天），正确率从低到高排。 */
  typeStats: TypeErrorStat[]
}

export interface RecentAnswer {
  id: string
  answeredAt: string
  questionType: QuestionType
  typeLabel: string
  sessionMode: string
  /** 题干：释义选词是中文释义，补全字母是挖空后的拼写，句子填空是挖空的句子，听词选音是目标词；看图/听音选词这里只是题面说明，图和录音见 word。 */
  prompt: string | null
  userAnswer: string
  correctAnswer: string
  /** 听词选音：孩子选的那段录音属于哪个词（由录音地址解析得到） */
  userAnswerWord: string | null
  /** 听词选音：正确答案那段录音属于哪个词 */
  correctAnswerWord: string | null
  isCorrect: boolean
  /** 这条记录的题目纠错报告状态；未提交为 null。 */
  errorReportStatus: QuestionErrorReportStatus | null
  word: {
    id: string
    spelling: string
    chineseDef: string
    phonetic: string | null
    imageUrl: string | null
    audioUrl: string | null
  }
}

export interface RecentAnswersResponse {
  answers: RecentAnswer[]
}

// 题目纠错：家长对孩子一条答题记录提交题目错误，管理员确认后
// 给报告人家庭自动发放一个月会员（2026-12-26 定）。
export type QuestionErrorReportStatus = 'pending' | 'confirmed' | 'rejected'

export interface QuestionErrorReport {
  id: string
  recordId: string
  studentUserId: string
  studentNickname: string | null
  reporterNickname: string | null
  reporterEmail: string | null
  wordId: string
  spelling: string | null
  questionType: QuestionType
  typeLabel: string
  prompt: string | null
  correctAnswer: string
  userAnswer: string
  note: string | null
  status: QuestionErrorReportStatus
  reviewedAt: string | null
  createdAt: string
}

export interface IncentiveRule {
  id: string
  familyId: string
  triggerType: IncentiveTrigger
  triggerParams: Record<string, string | number | boolean>
  rewardDescription: string
  enabled: boolean
  createdAt: string
  eventCount?: number
}

export interface IncentiveEvent {
  id: string
  familyId: string
  studentUserId: string
  studentName?: string
  ruleId: string
  triggerType: IncentiveTrigger
  triggerParams: Record<string, string | number | boolean>
  rewardDescription: string
  triggeredAt: string
  status: IncentiveStatus
  confirmedAt: string | null
  redeemedAt: string | null
  note: string | null
}

export interface FamilyInvite {
  id: string
  familyId: string
  parentName: string
  relation: string
  createdAt: string
}

export interface StudentRewards {
  rules: IncentiveRule[]
  events: IncentiveEvent[]
  invites: FamilyInvite[]
  counts: Record<IncentiveStatus, number>
}

export interface AdminStats {
  users: { students: number; parents: number; admins: number }
  active: { dau: number; wau: number; mau: number }
  practice: {
    todaySessions: number
    todayAnswers: number
    weekAnswers: number
    reviewAnswers: number
  }
  coverage: {
    totalWords: number
    withImage: number
    approvedImages: number
    pendingImages: number
    imageRate: number
  }
  incentives: {
    rules: number
    familiesWithRules: number
    usageRate: number
    pendingEvents: number
  }
  recentEvents: IncentiveEvent[]
}

export interface FilterOption {
  label: string
  value: string
}

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  definition_choice: '释义选词',
  letter_fill: '补全字母',
  sentence_fill: '句子填空',
  image_choice: '看图选词',
  audio_choice: '听音选词',
  pronunciation_choice: '听词选音',
  collocation_choice: '搭配选择',
}

/**
 * 句子填空等价写法（2027-01-02 用户定）：every day / everyday、
 * mum / mom、colour / color、favourite / favorite 四对互判对，
 * 词条（或人工题正确答案）是哪种、填另一种都算对。入参须是已按
 * 句首规则定好大小写的正确答案，只认规范形式，大小写严格规则对
 * 两种写法一视同仁：句首 Every day / Everyday、Mum / Mom、
 * Colour / Color、Favourite / Favorite 都对，小写开头仍错；句中
 * every day / everyday、mum / mom、colour / color、
 * favourite / favorite 都对，Every Day 类仍错。不要泛化成去空格
 * 或英美拼写判题（playfootball、after school 题填 afterschool、
 * metre 题填 meter 之类仍判错），其他题型不适用。返回可接受答案
 * 列表（含原样），前后端判题共用同一份，避免漂移。注：mom 不在
 * 词库、只有 mum 词条（例句句首 Mum），等价表按正确答案形态
 * 匹配，与词条是否存在无关。
 */
export function sentenceFillAcceptedAnswers(correctAnswer: string): string[] {
  const normalized = correctAnswer.trim().replace(/\s+/g, ' ')
  const variants: Record<string, string> = {
    'every day': 'everyday',
    'Every day': 'Everyday',
    everyday: 'every day',
    Everyday: 'Every day',
    mum: 'mom',
    Mum: 'Mom',
    mom: 'mum',
    Mom: 'Mum',
    colour: 'color',
    Colour: 'Color',
    color: 'colour',
    Color: 'Colour',
    favourite: 'favorite',
    Favourite: 'Favorite',
    favorite: 'favourite',
    Favorite: 'Favourite',
  }
  const variant = variants[normalized]
  return variant ? [normalized, variant] : [correctAnswer]
}

export type QuestionAbility = 'listening' | 'spelling' | 'meaning'

/**
 * 题型 → 能力维度：听力（听不懂）、拼写（不会写）、词义（不懂意思）。
 * 搭配题已停用，不归入任何维度。
 */
export const QUESTION_TYPE_ABILITY: Record<QuestionType, QuestionAbility | null> = {
  audio_choice: 'listening',
  pronunciation_choice: 'listening',
  letter_fill: 'spelling',
  sentence_fill: 'spelling',
  definition_choice: 'meaning',
  image_choice: 'meaning',
  collocation_choice: null,
}

export const QUESTION_ABILITY_LABELS: Record<QuestionAbility, string> = {
  listening: '听力',
  spelling: '拼写',
  meaning: '词义',
}

export const QUESTION_ABILITY_HINTS: Record<QuestionAbility, string> = {
  listening: '听不懂',
  spelling: '不会写',
  meaning: '不懂意思',
}

export const MVPS_QUESTION_TYPES: QuestionType[] = [
  'definition_choice',
  'letter_fill',
  'sentence_fill',
  'image_choice',
]

export const INCENTIVE_TRIGGER_LABELS: Record<IncentiveTrigger, string> = {
  unit_complete: '完成指定单元学习',
  streak_days: '连续学习 N 天',
  daily_accuracy: '今日正确率达到 X%',
  weekly_wrong_lt: '本周错词少于 N 个',
  review_count: '完成指定数量复习',
}

export const INCENTIVE_STATUS_LABELS: Record<IncentiveStatus, string> = {
  pending_confirm: '待确认',
  pending_redeem: '待兑现',
  redeemed: '已兑换',
  revoked: '已撤销',
}

export const GRADE_OPTIONS = [
  '一年级',
  '二年级',
  '三年级',
  '四年级',
  '五年级',
  '六年级',
  '七年级',
  '八年级',
  '九年级',
]

export function formatIncentiveCondition(
  triggerType: IncentiveTrigger,
  params: Record<string, string | number | boolean>,
): string {
  switch (triggerType) {
    case 'unit_complete':
      return `完成指定单元学习${params.unitName ? `（${params.unitName}）` : ''}，掌握度达到 ${params.minStrength ?? 1} 级`
    case 'streak_days':
      return `连续学习 ${params.days ?? 7} 天`
    case 'daily_accuracy':
      return `单日完成 ${params.minAnswers ?? 10} 题，正确率达到 ${params.accuracy ?? 80}%`
    case 'weekly_wrong_lt':
      return `本周完成 ${params.minAnswers ?? 20} 题，错词少于 ${params.wrongLimit ?? 5} 个`
    case 'review_count':
      return `单日完成复习 ${params.count ?? 20} 题`
    default:
      return '自定义条件'
  }
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '0 分钟'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return '不足 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
}

export function formatDateCN(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('zh-CN', {
    month: 'short',
    day: 'numeric',
  })
}

// 完整年月日，如「2027年1月5日」，会员有效期这类要看清年份的日期用它。
export function formatDateFullCN(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })
}

export function formatDateTimeCN(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
