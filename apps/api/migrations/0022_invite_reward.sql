-- 邀请码裂变：每个已注册家长都能创建邀请码，朋友用码注册成功后，
-- 创建人家庭自动 +30 天会员。reward_granted_at 记录奖励到账时间，
-- 非空表示已发过，防止重复发放；管理员发的码不产生奖励。
ALTER TABLE invite_code ADD COLUMN reward_granted_at TEXT;

CREATE INDEX idx_invite_code_created_by ON invite_code(created_by, created_at);
