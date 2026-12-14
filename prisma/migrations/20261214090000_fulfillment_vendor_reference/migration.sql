-- "Номерът в склада е сменен" (owner approval 2026-12-14): someone renamed an order's reference in the euShipments
-- cabinet and orders-history (looked up by reference only) never found it again. Additive only: one nullable column
-- with no default and no backfill (every existing row stays NULL = "the warehouse uses our externalId"), and a unique
-- index that Postgres treats as distinct for NULLs, so it applies cleanly on a database that already holds rows.
BEGIN;

-- AlterTable
ALTER TABLE "Fulfillment" ADD COLUMN "vendorReference" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Fulfillment_connectionId_vendorReference_key" ON "Fulfillment"("connectionId", "vendorReference");

COMMIT;
