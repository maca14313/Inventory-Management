-- 005_offline_reports_expenses (MySQL / MariaDB dialect)
-- Idempotent migration (safe to re-run).
--
-- EXPENSES + LOT EXPIRY + REPORT EXTENSIONS:
--   Expense        — operating cost entries (rent, utilities, salaries,
--                    transport, supplies, maintenance, marketing, tax_fees,
--                    other) booked to an enterprise and optionally to a
--                    warehouse. spentAt (BIGINT epoch ms) is the BUSINESS
--                    date the cost was incurred on — expense reports bucket
--                    on it, not on createdAt. Feeds db.reports.expenses and
--                    the reports suite (purchases/expenses/quarter/year).
--   Lot.expiryDate — optional lot/batch expiry timestamp (BIGINT epoch ms,
--                    conceptually right after receivedDate). Set from product
--                    registration (registerItems) and stock-in item creation;
--                    NULL = no expiry tracking for that lot (fully backward
--                    compatible).
--
-- Index/column additions tolerate ER 1060/1061/1050 in the runner, so
-- re-runs stay safe on MySQL 5.7/8 and MariaDB 10.4+ alike.

CREATE TABLE IF NOT EXISTS `Expense` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `enterpriseId` INT NOT NULL, `warehouseId` INT NULL, `category` VARCHAR(64) NOT NULL DEFAULT 'other', `description` VARCHAR(1000) NOT NULL DEFAULT '', `amount` DOUBLE NOT NULL DEFAULT 0, `spentAt` BIGINT NOT NULL, `createdById` INT NULL, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `Expense_enterpriseId_fkey` FOREIGN KEY (`enterpriseId`) REFERENCES `Enterprise`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `Expense_warehouseId_fkey` FOREIGN KEY (`warehouseId`) REFERENCES `Warehouse`(`id`) ON DELETE SET NULL ON UPDATE CASCADE, CONSTRAINT `Expense_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE INDEX `Expense_enterpriseId_idx` ON `Expense`(`enterpriseId`);
CREATE INDEX `Expense_warehouseId_idx` ON `Expense`(`warehouseId`);
CREATE INDEX `Expense_category_idx` ON `Expense`(`category`);
CREATE INDEX `Expense_spentAt_idx` ON `Expense`(`spentAt`);

ALTER TABLE `Lot` ADD COLUMN `expiryDate` BIGINT NULL;
CREATE INDEX `Lot_expiryDate_idx` ON `Lot`(`expiryDate`);
