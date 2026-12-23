-- D1 读行数优化（2026-12-23 剖查方案 1+2+3a+4 的索引部分）。
--
-- 方案 1（治本）：practice_record 冗余 user_id。原来窗口统计只能按
-- answered_at 扫全站记录再逐条回查 session 过滤用户，日活涨上去是
-- O(日活²)；加列后统计直接按 (user_id, answered_at) 走覆盖索引，
-- 只读自己的记录。user_id 不加外键：加外键要重建表（practice_record
-- 被 practice_session 级联引用，重建有删数据风险），且答题插入时
-- user_id 与 session.user_id 同源双写，不会不一致。
ALTER TABLE practice_record ADD COLUMN user_id TEXT;
UPDATE practice_record
SET user_id = (
  SELECT ps.user_id FROM practice_session ps
  WHERE ps.id = practice_record.session_id
);
-- 窗口统计覆盖索引：今日/本周/日历/题型统计/错词词单/激励结算
-- 需要的列全在索引里，index-only，不回表。
CREATE INDEX IF NOT EXISTS idx_record_user_time
  ON practice_record(user_id, answered_at, session_id, word_id, is_correct, duration, question_type);
-- 新词判定 NOT EXISTS 逐词探查「这个词以前答过没有」与家长报告
-- 弱词错题型按词探查：(user_id, word_id, answered_at) 直接定位。
CREATE INDEX IF NOT EXISTS idx_record_user_word_time
  ON practice_record(user_id, word_id, answered_at);

-- 方案 2（保险丝）：三个小索引，防每请求 O(家庭总数) 扫描。
-- 孩子视角令牌每次请求验成员关系、会员/限额按 student_user_id 查，
-- 原来 family / family_member 都没有对应索引。
CREATE INDEX IF NOT EXISTS idx_family_parent
  ON family(parent_user_id);
CREATE INDEX IF NOT EXISTS idx_family_member_student
  ON family_member(student_user_id, status, enabled);
CREATE INDEX IF NOT EXISTS idx_incentive_event_student
  ON incentive_event(student_user_id, triggered_at);

-- 方案 3a：WORD_COLUMNS 四条子查询变 index-only（建新删旧，
-- 旧索引是 0017 的 (word_id, status, created_at) 与 unit_word 的
-- (word_id)，新索引是它们的超集）。
CREATE INDEX IF NOT EXISTS idx_word_image_cover
  ON word_image(word_id, status, created_at DESC, image_url, attribution);
DROP INDEX IF EXISTS idx_word_image_word_status_created;
CREATE INDEX IF NOT EXISTS idx_word_audio_cover
  ON word_audio(word_id, status, created_at DESC, audio_url);
DROP INDEX IF EXISTS idx_word_audio_word_status_created;
CREATE INDEX IF NOT EXISTS idx_unit_word_word_cover
  ON unit_word(word_id, enabled, sort_order, unit_id);
DROP INDEX IF EXISTS idx_unit_word_word;

-- 方案 4：仪表盘 recentSessions 按 end_time DESC 取近 5，
-- 原索引 (user_id, start_time) 对不上排序，要扫全部 session 再排。
CREATE INDEX IF NOT EXISTS idx_session_user_end
  ON practice_session(user_id, end_time DESC);
