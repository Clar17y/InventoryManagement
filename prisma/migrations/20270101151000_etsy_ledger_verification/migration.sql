ALTER TYPE "EtsyFeeReconciliationStatus" ADD VALUE 'LEDGER_VERIFIED' AFTER 'PAYMENT_SYNCED';
ALTER TYPE "EtsyFeeReconciliationSource" ADD VALUE 'ETSY_LEDGER' AFTER 'ETSY_PAYMENT_API';

-- Existing sales have no queued check. A shop is bound at Etsy import time.
ALTER TABLE "Sale"
    ADD COLUMN "etsyLedgerShopId" TEXT,
    ADD COLUMN "etsyLedgerNextCheckAt" TIMESTAMP(3),
    ADD COLUMN "etsyLedgerAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "etsyLedgerNote" TEXT,
    ADD COLUMN "vatOnSellerFees" DECIMAL(10,2);

CREATE INDEX "Sale_etsyLedgerNextCheckAt_id_idx" ON "Sale"("etsyLedgerNextCheckAt", "id");
