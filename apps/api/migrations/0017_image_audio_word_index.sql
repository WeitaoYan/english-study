-- 2026-12-04 D1 读额度爆掉的根因修复。
-- WORD_COLUMNS 里每个词都要跑 image_url / audio_url 两条子查询：
--   WHERE word_id = ? AND status = 'approved' ORDER BY created_at DESC LIMIT 1
-- 优化器选了 (status, created_at) 索引，导致每词先把全部已通过的图片/音频
-- 按时间倒序扫一遍再找该词的；没图/没录音的词要把整张表扫完。
-- 实测：只取 100 个词的图+音频地址就读了 132,475 行；一次复习拉 100 词
-- 约 60 万行，练几局就几百万，12-04 当天 21:00-23:00 练题烧掉 460 万行。
-- 新索引把 word_id、status、created_at 放同一棵树，优化器可直接定位到
-- 该词的行且已按 created_at 排好序，取最新一条只需读 1-2 行。
CREATE INDEX IF NOT EXISTS idx_word_image_word_status_created
  ON word_image(word_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_word_audio_word_status_created
  ON word_audio(word_id, status, created_at);
