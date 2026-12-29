-- 邮箱认证与密码找回（2026-12-29 用户定）：不强制认证，但只有认证过的邮箱
-- 才能自助找回密码；未认证的找回请求明确提示先认证或联系管理员。
-- 存量用户 email_verified_at 为空即未认证，不回填。
ALTER TABLE user ADD COLUMN email_verified_at TEXT;

-- 认证/找回令牌只存 SHA-256 哈希，明文只出现在邮件链接里；
-- 一次性使用（used_at 非空即失效），认证 24 小时、找回 1 小时过期。
CREATE TABLE email_token (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('verify', 'reset')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_email_token_user_type_created ON email_token(user_id, type, created_at);
