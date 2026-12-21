-- 会员系统：会员挂在家庭上，一个家长付费、全家孩子都能用。
-- membership_expires_at 为空或已过期时，学生不能开新练习局（已开的局可答完）；
-- 家长端查看报告等不受限。新注册家庭给 14 天试用（见 lib/membership.ts）。
ALTER TABLE family ADD COLUMN membership_expires_at TEXT;

-- 存量家庭是会员系统上线前注册的，先给到 2099，避免上线当天把老用户锁在门外；
-- 管理员可在后台「会员管理」逐个调整到期时间。
UPDATE family SET membership_expires_at = '2099-12-31T23:59:59.000Z'
WHERE membership_expires_at IS NULL;

-- 每次开通/延长/试用的流水：手动收款对账靠它（谁付的、加了多少天、备注）。
-- 不设外键，家庭删除后流水仍保留备查。
CREATE TABLE membership_grant (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  days INTEGER NOT NULL,
  note TEXT,
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at_after TEXT NOT NULL
);
CREATE INDEX idx_membership_grant_family ON membership_grant(family_id, created_at);
