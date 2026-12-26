-- 题目纠错（2026-12-26 用户定）：家长在「近期答题」里对具体一条答题记录
-- 提交题目错误，管理员审核确认后给报告人家庭自动发放一个月会员。
-- 快照题目内容（词/题型/题面/正确答案/孩子答案），原题后来被改也不影响审核。
-- record_id 唯一：同一条答题记录只能提交一次，防重复刷奖励。
CREATE TABLE question_error_report (
  id TEXT PRIMARY KEY,
  reporter_user_id TEXT NOT NULL,
  student_user_id TEXT NOT NULL,
  record_id TEXT NOT NULL UNIQUE,
  word_id TEXT NOT NULL,
  question_type TEXT NOT NULL,
  prompt TEXT,
  correct_answer TEXT NOT NULL,
  user_answer TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_qer_status_created ON question_error_report(status, created_at);
CREATE INDEX idx_qer_reporter ON question_error_report(reporter_user_id, created_at);
