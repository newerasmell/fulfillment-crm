import type { PgBoss } from "pg-boss";
import { logger } from "@/lib/logger";
import { QUEUES } from "@/server/jobs/queues";
import { processWeightWrite, sweepWeightWrites } from "@/server/products/shopify-weight";
import { processOrderCancel, sweepOrderCancels } from "@/server/shopify/order-cancel-write";
import { processTagWrite, sweepTagWrites } from "@/server/shopify/tag-write";
import { processWriteBack, sweepWriteBacks } from "./writeback";

/** Worker side of the fulfill track: Shopify write-back sweep + sender (one row at a time, idempotent). */
export async function registerFulfillWorkers(boss: PgBoss, opts: { pollingIntervalSeconds: number }) {
  await boss.work(QUEUES.shopifyWriteBack.name, opts, async () => {
    const s = await sweepWriteBacks();
    for (const id of s.ready) {
      const status = await processWriteBack(id);
      logger.info({ writeBackId: id, status }, "shopify write-back processed");
    }
    if (s.created || s.rearmed || s.stale)
      logger.info({ ...s, ready: s.ready.length }, "shopify write-back sweep");
  });
  await boss.work(QUEUES.shopifyTagWrite.name, opts, async () => {
    const s = await sweepTagWrites();
    for (const id of s.ready) {
      const status = await processTagWrite(id);
      logger.info({ tagWriteId: id, status }, "shopify tag write processed");
    }
    if (s.stale) logger.info({ stale: s.stale, ready: s.ready.length }, "shopify tag write sweep");
  });
  await boss.work(QUEUES.shopifyOrderCancel.name, opts, async () => {
    const s = await sweepOrderCancels();
    for (const id of s.ready) {
      const status = await processOrderCancel(id);
      logger.info({ orderCancelId: id, status }, "shopify order cancel processed");
    }
    if (s.stale || s.tripped)
      logger.info(
        { stale: s.stale, ready: s.ready.length, tripped: s.tripped },
        "shopify order cancel sweep",
      );
  });
  await boss.work(QUEUES.shopifyWeightWrite.name, opts, async () => {
    const s = await sweepWeightWrites();
    for (const id of s.ready) {
      const status = await processWeightWrite(id);
      logger.info({ weightWriteId: id, status }, "shopify weight write processed");
    }
    if (s.stale || s.ready.length)
      logger.info({ stale: s.stale, ready: s.ready.length }, "shopify weight sweep");
  });
}
