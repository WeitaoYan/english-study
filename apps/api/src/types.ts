import type { Role } from '@english-study/shared'

export interface Env {
  DB: D1Database
  IMAGES?: R2Bucket
  AI?: Ai
  JWT_SECRET: string
  APP_ENV?: string
  COOKIE_DOMAIN?: string
  CORS_ORIGINS?: string
  AI_MODEL?: string
  MELO_TTS_TOKEN?: string
  MAIL_SEND_TOKEN?: string
  MAIL?: Fetcher
  WEB_ORIGIN?: string
}

export interface AuthUser {
  id: string
  role: Role
  nickname: string
  email: string | null
  emailVerified: boolean
  enabled: boolean
  switchedFromParent?: { id: string; nickname: string } | null
}

export type AppEnv = {
  Bindings: Env
  Variables: {
    user: AuthUser
  }
}

export interface UserRow {
  id: string
  role: Role
  nickname: string
  email: string | null
  password_hash: string
  parent_id: string | null
  email_verified_at: string | null
  enabled: number
  created_at: string
}

export interface WordRow {
  id: string
  spelling: string
  phonetic: string | null
  pos: string | null
  chinese_def: string
  english_def: string | null
  difficulty: number
  has_image: number
  image_id: string | null
  enabled: number
  examples: string
  collocations: string
  image_url?: string | null
  image_attribution?: string | null
  image_status?: string | null
  audio_url?: string | null
  unit_id?: string | null
}

export interface MasteryRow {
  id: string
  user_id: string
  word_id: string
  strength: number
  next_review_time: string | null
  last_review_time: string | null
  consecutive_correct: number
  consecutive_wrong: number
  accuracy: number
  is_weak: number
  recent_results: string
  total_attempts: number
  correct_attempts: number
  updated_at: string
}
