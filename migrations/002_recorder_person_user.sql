-- 002_recorder_person_user (MySQL / MariaDB dialect)
-- Idempotent migration (safe to re-run) — adds the personUserId link columns
-- from 001 for databases created by the very first schema revision.
-- MySQL has no "ADD COLUMN IF NOT EXISTS"; the runner tolerates ER 1060
-- (Duplicate column name) and ER 1061 (Duplicate key name).

ALTER TABLE `StockInRecorder` ADD COLUMN `personUserId` INT NULL;
ALTER TABLE `StockOutRecorder` ADD COLUMN `personUserId` INT NULL;
ALTER TABLE `ReturnRecorder` ADD COLUMN `personUserId` INT NULL;
ALTER TABLE `NonReturnableRecorder` ADD COLUMN `personUserId` INT NULL;
CREATE INDEX `StockInRecorder_personUserId_idx` ON `StockInRecorder`(`personUserId`);
CREATE INDEX `StockOutRecorder_personUserId_idx` ON `StockOutRecorder`(`personUserId`);
CREATE INDEX `ReturnRecorder_personUserId_idx` ON `ReturnRecorder`(`personUserId`);
CREATE INDEX `NonReturnableRecorder_personUserId_idx` ON `NonReturnableRecorder`(`personUserId`);
