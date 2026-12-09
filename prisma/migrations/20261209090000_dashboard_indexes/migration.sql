-- Начало (2026-12-09): shipments handed / shipped per day. Additive only.
CREATE INDEX IF NOT EXISTS "Fulfillment_accountId_submittedAt_idx" ON "Fulfillment"("accountId", "submittedAt");

CREATE INDEX IF NOT EXISTS "Fulfillment_accountId_shippedAt_idx" ON "Fulfillment"("accountId", "shippedAt");
