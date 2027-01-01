CREATE TABLE "StockReceiptImport" (
    "requestId" UUID NOT NULL,
    "itemsHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockReceiptImport_pkey" PRIMARY KEY ("requestId")
);
