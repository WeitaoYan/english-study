-- 会员兑换码：管理员生成后发给家长，家长在家长端自助兑换续会员，一个码只能用一次。
-- code 存规范化形式（大写、无连字符），展示时格式化为 XXXX-XXXX-XXXX；
-- days 是面额天数（月付 30 / 年付 365 / 自定义）；note 是管理员备注（如卖给谁/渠道）；
-- used_by_family_id/used_by_user_id/used_at 记录兑换的家庭与家长；
-- revoked_at 非空表示管理员已作废，未使用的码可作废，已使用的不能。
CREATE TABLE redemption_code (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  days INTEGER NOT NULL,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_by_family_id TEXT,
  used_by_user_id TEXT,
  used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_redemption_code_created ON redemption_code(created_at);

-- 兑换失败记录：按家长账号限速（近 1 小时失败 10 次后暂停兑换），防暴力猜码。
-- 只记失败，成功不记；旧记录在写入时顺手清理。
CREATE TABLE redemption_attempt (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_redemption_attempt_user ON redemption_attempt(user_id, created_at);
