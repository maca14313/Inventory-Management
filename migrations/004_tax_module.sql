-- 004_tax_module (MySQL / MariaDB dialect)
-- Idempotent migration (safe to re-run).
--
-- ETHIOPIAN TAX MODULE (ታክስ):
--   TaxConfig — the 10 Ethiopian tax types (direct + indirect), configured per
--               enterprise: bilingual names (English / Amharic), category,
--               proclamation description, rate (flat or progressive bands as
--               JSON), POS applicability, sort order and an on/off toggle.
--   SaleTax   — the per-sale tax breakdown snapshot: every indirect tax
--               (VAT / Excise / Surtax …) applied to a POS sale with the rate,
--               taxable base and amount captured at sale time (one row per
--               sale+taxKey, deleted with the sale).
--
-- Index/column additions tolerate ER 1060/1061/1050 in the runner, so
-- re-runs stay safe on MySQL 5.7/8 and MariaDB 10.4+ alike.

CREATE TABLE IF NOT EXISTS `TaxConfig` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `enterpriseId` INT NOT NULL, `taxKey` VARCHAR(64) NOT NULL, `nameEn` VARCHAR(255) NOT NULL, `nameAm` VARCHAR(500) NOT NULL DEFAULT '', `category` VARCHAR(32) NOT NULL DEFAULT 'indirect', `description` TEXT NOT NULL, `rate` DOUBLE NOT NULL DEFAULT 0, `rateMode` VARCHAR(32) NOT NULL DEFAULT 'flat', `bandsJson` TEXT NULL, `appliesToSale` TINYINT(1) NOT NULL DEFAULT 0, `sortOrder` INT NOT NULL DEFAULT 0, `isEnabled` TINYINT(1) NOT NULL DEFAULT 1, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `TaxConfig_enterpriseId_fkey` FOREIGN KEY (`enterpriseId`) REFERENCES `Enterprise`(`id`) ON DELETE CASCADE ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE UNIQUE INDEX `TaxConfig_eid_key_idx` ON `TaxConfig`(`enterpriseId`,`taxKey`);
CREATE INDEX `TaxConfig_enterpriseId_idx` ON `TaxConfig`(`enterpriseId`);

CREATE TABLE IF NOT EXISTS `SaleTax` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `saleId` INT NOT NULL, `taxKey` VARCHAR(64) NOT NULL, `nameEn` VARCHAR(255) NOT NULL, `nameAm` VARCHAR(500) NOT NULL DEFAULT '', `category` VARCHAR(32) NOT NULL DEFAULT 'indirect', `rate` DOUBLE NOT NULL DEFAULT 0, `base` DOUBLE NOT NULL DEFAULT 0, `amount` DOUBLE NOT NULL DEFAULT 0, `createdAt` BIGINT NOT NULL, CONSTRAINT `SaleTax_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `Sale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE UNIQUE INDEX `SaleTax_sale_key_idx` ON `SaleTax`(`saleId`,`taxKey`);
CREATE INDEX `SaleTax_saleId_idx` ON `SaleTax`(`saleId`);
