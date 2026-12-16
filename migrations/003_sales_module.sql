-- 003_sales_module (MySQL / MariaDB dialect)
-- Idempotent migration (safe to re-run).
--
-- SALES / POS MODULE:
--   Customer      — optional customer records (credit sales require one)
--   Sale          — one POS transaction: cashier, customer, prices snapshot,
--                   discounts, tax, payments, balance due, void state
--   SaleItem      — line item: quantity, unit price, UNIT COST AT TIME OF SALE
--                   (FIFO weighted average captured from Lots at sale time —
--                   purchase cost recorded at stock-in flows into profit)
--   SalePayment   — 1..N payments per sale (method, amount, reference)
--   SaleReturn    — per-item sale returns (refund amount, method, restock)
--
-- Index/column additions tolerate ER 1060/1061/1050 in the runner, so
-- re-runs stay safe on MySQL 5.7/8 and MariaDB 10.4+ alike.

CREATE TABLE IF NOT EXISTS `Customer` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `enterpriseId` INT NOT NULL, `name` VARCHAR(255) NOT NULL, `phone` VARCHAR(255) NOT NULL DEFAULT '', `email` VARCHAR(500) NOT NULL DEFAULT '', `address` VARCHAR(1000) NOT NULL DEFAULT '', `notes` TEXT NOT NULL, `isActive` TINYINT(1) NOT NULL DEFAULT 1, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `Customer_enterpriseId_fkey` FOREIGN KEY (`enterpriseId`) REFERENCES `Enterprise`(`id`) ON DELETE CASCADE ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE INDEX `Customer_enterpriseId_idx` ON `Customer`(`enterpriseId`);
CREATE INDEX `Customer_name_idx` ON `Customer`(`name`);

CREATE TABLE IF NOT EXISTS `Sale` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `enterpriseId` INT NOT NULL, `warehouseId` INT NOT NULL, `saleCode` VARCHAR(255) NOT NULL, `cashierId` INT NULL, `customerId` INT NULL, `customerName` VARCHAR(255) NOT NULL DEFAULT '', `subtotal` DOUBLE NOT NULL DEFAULT 0, `discountAmount` DOUBLE NOT NULL DEFAULT 0, `taxRate` DOUBLE NOT NULL DEFAULT 0, `taxAmount` DOUBLE NOT NULL DEFAULT 0, `total` DOUBLE NOT NULL DEFAULT 0, `amountPaid` DOUBLE NOT NULL DEFAULT 0, `balanceDue` DOUBLE NOT NULL DEFAULT 0, `refundedAmount` DOUBLE NOT NULL DEFAULT 0, `status` VARCHAR(64) NOT NULL DEFAULT 'completed', `notes` TEXT NOT NULL, `voidedAt` BIGINT NULL, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `Sale_enterpriseId_fkey` FOREIGN KEY (`enterpriseId`) REFERENCES `Enterprise`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `Sale_warehouseId_fkey` FOREIGN KEY (`warehouseId`) REFERENCES `Warehouse`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `Sale_cashierId_fkey` FOREIGN KEY (`cashierId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE, CONSTRAINT `Sale_customerId_fkey` FOREIGN KEY (`customerId`) REFERENCES `Customer`(`id`) ON DELETE SET NULL ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE UNIQUE INDEX `Sale_saleCode_key` ON `Sale`(`saleCode`);
CREATE INDEX `Sale_enterpriseId_idx` ON `Sale`(`enterpriseId`);
CREATE INDEX `Sale_warehouseId_idx` ON `Sale`(`warehouseId`);
CREATE INDEX `Sale_cashierId_idx` ON `Sale`(`cashierId`);
CREATE INDEX `Sale_customerId_idx` ON `Sale`(`customerId`);
CREATE INDEX `Sale_createdAt_idx` ON `Sale`(`createdAt`);
CREATE INDEX `Sale_status_idx` ON `Sale`(`status`);

CREATE TABLE IF NOT EXISTS `SaleItem` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `saleId` INT NOT NULL, `productId` INT NOT NULL, `warehouseId` INT NOT NULL, `quantity` INT NOT NULL DEFAULT 0, `unit` VARCHAR(64) NOT NULL DEFAULT 'piece', `unitPrice` DOUBLE NOT NULL DEFAULT 0, `unitCost` DOUBLE NOT NULL DEFAULT 0, `discount` DOUBLE NOT NULL DEFAULT 0, `lineTotal` DOUBLE NOT NULL DEFAULT 0, `notes` TEXT NOT NULL, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `SaleItem_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `Sale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `SaleItem_productId_fkey` FOREIGN KEY (`productId`) REFERENCES `Product`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `SaleItem_warehouseId_fkey` FOREIGN KEY (`warehouseId`) REFERENCES `Warehouse`(`id`) ON DELETE CASCADE ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE INDEX `SaleItem_saleId_idx` ON `SaleItem`(`saleId`);
CREATE INDEX `SaleItem_productId_idx` ON `SaleItem`(`productId`);
CREATE INDEX `SaleItem_createdAt_idx` ON `SaleItem`(`createdAt`);

CREATE TABLE IF NOT EXISTS `SalePayment` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `saleId` INT NOT NULL, `method` VARCHAR(64) NOT NULL DEFAULT 'cash', `amount` DOUBLE NOT NULL DEFAULT 0, `reference` VARCHAR(255) NULL, `receivedById` INT NULL, `paidAt` BIGINT NOT NULL, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `SalePayment_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `Sale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `SalePayment_receivedById_fkey` FOREIGN KEY (`receivedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE INDEX `SalePayment_saleId_idx` ON `SalePayment`(`saleId`);
CREATE INDEX `SalePayment_method_idx` ON `SalePayment`(`method`);
CREATE INDEX `SalePayment_paidAt_idx` ON `SalePayment`(`paidAt`);

CREATE TABLE IF NOT EXISTS `SaleReturn` ( `id` INT NOT NULL PRIMARY KEY AUTO_INCREMENT, `saleId` INT NOT NULL, `saleItemId` INT NOT NULL, `quantity` INT NOT NULL DEFAULT 0, `unitPrice` DOUBLE NOT NULL DEFAULT 0, `refundAmount` DOUBLE NOT NULL DEFAULT 0, `restock` TINYINT(1) NOT NULL DEFAULT 1, `reason` VARCHAR(255) NOT NULL DEFAULT '', `refundMethod` VARCHAR(64) NOT NULL DEFAULT 'cash', `appliedToBalance` DOUBLE NOT NULL DEFAULT 0, `notes` TEXT NOT NULL, `returnedAt` BIGINT NOT NULL, `createdAt` BIGINT NOT NULL, `updatedAt` BIGINT NOT NULL, CONSTRAINT `SaleReturn_saleId_fkey` FOREIGN KEY (`saleId`) REFERENCES `Sale`(`id`) ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT `SaleReturn_saleItemId_fkey` FOREIGN KEY (`saleItemId`) REFERENCES `SaleItem`(`id`) ON DELETE CASCADE ON UPDATE CASCADE ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE INDEX `SaleReturn_saleId_idx` ON `SaleReturn`(`saleId`);
CREATE INDEX `SaleReturn_saleItemId_idx` ON `SaleReturn`(`saleItemId`);
CREATE INDEX `SaleReturn_returnedAt_idx` ON `SaleReturn`(`returnedAt`);
CREATE INDEX `SaleReturn_refundMethod_idx` ON `SaleReturn`(`refundMethod`);
