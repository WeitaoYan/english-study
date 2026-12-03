-- 音频审批：word_audio 加 status，AI 生成的录音先进待审核，管理员通过后才用于出题/播放。
-- 旧行（真人录音）默认 approved，不受影响；新增 AI 行插 status='pending'。
-- ALTER TABLE 加列不删表，word_audio 是叶子表（没有别的表引用它），安全。
ALTER TABLE word_audio ADD COLUMN status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE word_audio ADD COLUMN review_note TEXT;
ALTER TABLE word_audio ADD COLUMN reviewed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_word_audio_status ON word_audio(status, created_at);
