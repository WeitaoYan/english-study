-- 分题型记掌握：每个词、每种题型单独记一个强度。
-- 原来的 word_mastery 只按词记一个强度，释义选择答对和句子填空答对加的分一样，
-- 一个词光靠认（释义/看图/听音）就能刷到“已掌握”，一次都没写过。
-- 这张表让每种题型走同一套 SRS（答对 +1、答错 -2、连对满 3 次多 +1，间隔 1/1/3/7/15/30 天），
-- 某题型强度 >= 3 才算该题型过关；一个词要全部可出题型都过关才算掌握。
-- 历史答题记录 practice_record 里有题型，回放它即可补算（见 tools/backfill-type-mastery.py）。
CREATE TABLE IF NOT EXISTS word_type_mastery (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  word_id TEXT NOT NULL REFERENCES word(id) ON DELETE CASCADE,
  question_type TEXT NOT NULL,
  strength INTEGER NOT NULL DEFAULT 0,
  consecutive_correct INTEGER NOT NULL DEFAULT 0,
  consecutive_wrong INTEGER NOT NULL DEFAULT 0,
  total_attempts INTEGER NOT NULL DEFAULT 0,
  correct_attempts INTEGER NOT NULL DEFAULT 0,
  last_answered_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, word_id, question_type)
);
CREATE INDEX IF NOT EXISTS idx_wtm_user_word ON word_type_mastery(user_id, word_id);
CREATE INDEX IF NOT EXISTS idx_wtm_user_type ON word_type_mastery(user_id, question_type);
