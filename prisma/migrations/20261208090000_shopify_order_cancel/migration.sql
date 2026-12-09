-- The support bot's auto-cancel of not-yet-approved orders (owner decision 2026-12-08). Additive only: one new
-- table, no column of an existing table changes, so it applies cleanly on a database that already holds data.

-- CreateTable
CREATE TABLE "ShopifyOrderCancel" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "ticketUrl" TEXT NOT NULL,
    "reason" TEXT,
    "prepaid" BOOLEAN NOT NULL,
    "apiKeyId" TEXT,
    "status" "OutboundStatus" NOT NULL DEFAULT 'PENDING',
    "evaluatedMode" "StoreWriteMode",
    "request" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lockedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "cancelRequestedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopifyOrderCancel_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ShopifyOrderCancel_accountId_createdAt_idx" ON "ShopifyOrderCancel"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "ShopifyOrderCancel_status_nextAttemptAt_idx" ON "ShopifyOrderCancel"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "ShopifyOrderCancel_accountId_id_key" ON "ShopifyOrderCancel"("accountId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ShopifyOrderCancel_accountId_orderId_key" ON "ShopifyOrderCancel"("accountId", "orderId");

-- AddForeignKey
ALTER TABLE "ShopifyOrderCancel" ADD CONSTRAINT "ShopifyOrderCancel_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopifyOrderCancel" ADD CONSTRAINT "ShopifyOrderCancel_accountId_storeId_fkey" FOREIGN KEY ("accountId", "storeId") REFERENCES "Store"("accountId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShopifyOrderCancel" ADD CONSTRAINT "ShopifyOrderCancel_accountId_orderId_fkey" FOREIGN KEY ("accountId", "orderId") REFERENCES "Order"("accountId", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Tenant isolation (as every table with accountId). The worker sender runs as the system role.
ALTER TABLE "ShopifyOrderCancel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ShopifyOrderCancel" FORCE ROW LEVEL SECURITY;
CREATE POLICY account_isolation ON "ShopifyOrderCancel" USING (crm_rls_allows("accountId")) WITH CHECK (crm_rls_allows("accountId"));
