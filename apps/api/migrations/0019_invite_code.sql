-- 注册邀请码：家长注册必须持有未使用、未作废的邀请码，一个码只能用一次。
-- code 存规范化形式（大写、无连字符），展示时格式化为 XXXX-XXXX。
-- note 是管理员给码的备注（如发给谁）；used_by/used_at 记录注册者；
-- revoked_at 非空表示管理员已作废，未使用的码可作废，已使用的不能。
CREATE TABLE invite_code (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_by TEXT,
  used_at TEXT,
  revoked_at TEXT
);
