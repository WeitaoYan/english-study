-- 家长可设置的孩子单元练习每局题数（默认 10）。
-- 只管单元练习模式每局出多少题；复习模式仍由 review_daily_limit 管，
-- 专项练习题数由套题本身定，错词重练由错词数定。
ALTER TABLE family_member ADD COLUMN practice_limit INTEGER NOT NULL DEFAULT 10;
