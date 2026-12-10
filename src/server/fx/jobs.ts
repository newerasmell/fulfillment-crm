import type { PgBoss } from "pg-boss";
import { logger } from "@/lib/logger";
import { QUEUES } from "@/server/jobs/queues";
import { fxRatesEmpty, syncEcbRates, type FetchLike } from "./ecb";

export interface FxWorkerOptions {
  /** Transport for the ECB GETs (tests pass a mock; default: global fetch). */
  fetchImpl?: FetchLike;
  /**
   * Queue one run now while no rate is stored yet. Only the real worker (src/worker/main.ts) sets it, so a test that
   * registers the workers never reaches the network.
   */
  firstLoad?: boolean;
}

/** ECB reference rates: the daily cron (queue fx.ecbRates), plus one run at worker start while the table is empty. */
export async function registerFxWorkers(
  boss: PgBoss,
  opts: { pollingIntervalSeconds: number },
  fx: FxWorkerOptions = {},
) {
  await boss.work(QUEUES.fxEcbRates.name, opts, async () => {
    // syncEcbRates never throws; a failed fetch keeps the stored rates and the 18:31 run tries again.
    await syncEcbRates({ fetchImpl: fx.fetchImpl });
  });
  if (!fx.firstLoad) return;
  try {
    if (await fxRatesEmpty()) await boss.send(QUEUES.fxEcbRates.name, {}, { singletonKey: "first-load" });
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "could not queue the first ECB rates load");
  }
}
