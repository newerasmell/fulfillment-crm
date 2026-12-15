import { logger } from "@/lib/logger";
import { scrubText } from "@/lib/scrub";
import { accountDb } from "@/server/db/client";
import { settleOrderTasksNow } from "@/server/order-tasks";
import { syncWarehouseCases } from "@/server/warehouse-cases/cases";

/**
 * After the one-shipment poll that follows „Номерът в склада е сменен“: the order's „Блокирани в склад“ case and
 * its tasks whose cause is gone (e.g. the renamed shipment turned out delivered) are settled at once (owner report
 * 2026-12-15), not at the next 30-minute sweep. Same rules as the sweep; history stays. Never throws.
 */
export async function settleAfterReferencePoll(accountId: string, fulfillmentId: string) {
  try {
    const f = await accountDb(accountId).fulfillment.findUnique({
      where: { id: fulfillmentId },
      select: { orderId: true },
    });
    if (!f) return 0;
    try {
      await syncWarehouseCases(accountId);
    } catch (err) {
      logger.warn(
        { fulfillmentId, err: scrubText(String((err as Error)?.message ?? err), 300) },
        "case settle after reference poll failed",
      );
    }
    return await settleOrderTasksNow(accountId, f.orderId, "eushipments.vendor_reference");
  } catch (err) {
    logger.warn(
      { fulfillmentId, err: scrubText(String((err as Error)?.message ?? err), 300) },
      "settle after reference poll failed",
    );
    return 0;
  }
}
