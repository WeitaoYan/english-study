-- D1 读优化第三轮（2026-12-24，针对 12-23 晚间逐查询采样五条大头）。
--
-- ④ 窗口统计治本：practice_daily 按（用户, 中国日）汇总答题数/答对数/
-- 时长。日历（30 天）、连签（121 天）、家长周期统计原来每次扫窗口内
-- 全部答题记录（活跃学生一天 30 题，30 天窗口就是约 900 行/次），
-- 改读汇总表后只读天数行。答题接口与 practice_record 同批 upsert
-- 维护（写额度宽裕，每答一题多写 1 行汇总）；存量在此回填。
-- 迁移与新代码部署之间旧代码答的题不会进汇总，部署后需跑一次
-- 全量对账 upsert（见提交说明），之后靠答题路径双写保持一致。
CREATE TABLE IF NOT EXISTS practice_daily (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) WITHOUT ROWID;
INSERT INTO practice_daily (user_id, day, answered, correct, duration_ms)
SELECT user_id, date(answered_at, '+8 hours'), COUNT(*),
       COALESCE(SUM(is_correct), 0), COALESCE(SUM(duration), 0)
FROM practice_record
WHERE user_id IS NOT NULL
GROUP BY user_id, date(answered_at, '+8 hours')
ON CONFLICT (user_id, day) DO UPDATE SET
  answered = excluded.answered,
  correct = excluded.correct,
  duration_ms = excluded.duration_ms;

-- ② 学生首页待复习统计：word_mastery 按用户取 word_id/is_weak/
-- next_review_time/strength 全部 index-only，不回表。
CREATE INDEX IF NOT EXISTS idx_wm_user_cover
  ON word_mastery(user_id, word_id, is_weak, next_review_time, strength);
-- 指定课本词单子查询：child_textbook -> unit -> unit_word 全程覆盖索引。
CREATE INDEX IF NOT EXISTS idx_child_textbook_student_cover
  ON child_textbook(student_user_id, textbook_id);
DROP INDEX IF EXISTS idx_child_textbook_student;
CREATE INDEX IF NOT EXISTS idx_unit_word_unit_cover
  ON unit_word(unit_id, enabled, word_id, sort_order);
DROP INDEX IF EXISTS idx_unit_word_unit;

-- ③ word_type_mastery 两条查询路径都变 index-only：
-- 按词 IN 查（核心三项判定）与按题型查（专项轮换 last_answered_at、
-- 核心三项全量取回）。旧索引是新索引前缀，建新删旧。
CREATE INDEX IF NOT EXISTS idx_wtm_user_word_cover
  ON word_type_mastery(user_id, word_id, question_type, strength, last_answered_at);
DROP INDEX IF EXISTS idx_wtm_user_word;
CREATE INDEX IF NOT EXISTS idx_wtm_user_type_cover
  ON word_type_mastery(user_id, question_type, word_id, strength, last_answered_at);
DROP INDEX IF EXISTS idx_wtm_user_type;

-- ⑤ 管理员单词列表 ORDER BY updated_at DESC, spelling 原来全表扫+排序
-- （词库 2251 行，每翻一页扫一遍）；加排序索引后只读当页行。
CREATE INDEX IF NOT EXISTS idx_word_updated_spelling
  ON word(updated_at DESC, spelling);

-- ① 管理员概览 DAU/WAU/MAU 原来扫全部 practice_session 再 CASE 计数；
-- 加 start_time >= 30 天前下限后走此索引只读近 30 天会话。
CREATE INDEX IF NOT EXISTS idx_session_start_user
  ON practice_session(start_time, user_id);
