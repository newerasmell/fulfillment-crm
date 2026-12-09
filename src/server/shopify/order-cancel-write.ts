import type { OutboundStatus, Prisma, StoreWriteMode } from "@/generated/prisma/client";
import type { ShopifyClient } from "@/integrations/shopify/client";
import { ShopifyError } from "@/integrations/shopify/errors";
import { isDefiniteGraphqlRejection } from "@/integrations/shopify/fulfillments";
import {
  BOT_CANCEL_TAGS,
  ORDER_CANCEL_MUTATION,
  ORDER_CANCEL_READ_QUERY,
  notePlan,
  ORDER_NOTE_UPDATE_MUTATION,
  OrderCancelReadSchema,
  OrderCancelSchema,
  orderCancelVariables,
  OrderNoteUpdateSchema,
  shopifyMoneyReceived,
} from "@/integrations/shopify/order-cancel";
import { ORDER_TAGS_ADD_MUTATION, OrderTagsAddSchema, tagDelta } from "@/integrations/shopify/order-tags";
import { logger } from "@/lib/logger";
import { scrubText } from "@/lib/scrub";
import {
  BOT_CANCEL_TASK,
  botCancelSettingsOf,
  getBotCancelSettings,
  initFailuresSettled,
  moneyReceived,
  PREPAID_TITLE_PREFIX,
  tripBotCancel,
} from "@/server/api/bot-cancel";
import { recordAudit } from "@/server/audit";
import { systemDb, withSystemTransaction } from "@/server/db/client";
import type { StoreClientFactory } from "@/server/fulfill/writeback";
import { globalOutboxPaused } from "@/server/outbox/outbox";
import { shopifyClientForStore } from "@/server/shopify/store-client";

/**
 * The support bot's cancel → Shopify (ShopifyOrderCancel; owner decision 2026-12-08, src/server/api/bot-cancel.ts).
 * The SENDER is the mode gate, on the store's CURRENT writeBackMode ("Записване в Shopify"), like the tag sender:
 *   READ_ONLY → REFUSED (nothing read or sent) + a task to cancel it by hand in Shopify;
 *   DRY_RUN → the exact mutations recorded (the note from the CRM's copy), nothing sent, + the same task;
 *   LIVE → read the order {cancelledAt note tags}, then only what is still missing, each step safe to repeat:
 *     1. orderCancel (no refund, restock, notify the customer, the ticket link in staffNote) unless already
 *        cancelled. Shopify cancels in a background job: the row stays PENDING until a read-back shows cancelledAt,
 *        and orderCancel is never sent again while an earlier one may still be running (CANCEL_CONFIRM_MS).
 *        orderCancelUserErrors → a definite refusal (unless the read-back shows it cancelled after all).
 *     2. orderUpdate note: the ticket line appended to the current note (the customer's note is kept; skipped when
 *        the link is already there).
 *     3. tagsAdd cancelled-by-gorgias-bot + human-check-gorgias-ticket (only those still missing).
 * Account kill switch / global pause park the row as PAUSED. Unclear answers retry with backoff; after
 * ORDER_CANCEL_MAX_ATTEMPTS, or on a definite refusal: FAILED + a CRITICAL task „Анулирането в Shopify не мина“.
 * Every FAILED also trips the bot's auto-cancel breaker (tripBotCancel, src/server/api/bot-cancel.ts) — first, never
 * throwing; a trip lost there is made by the next sweep (healBreakerTrips).
 */

export const ORDER_CANCEL_MAX_ATTEMPTS = 6;
export const ORDER_CANCEL_STALE_MS = 10 * 60_000;
/**
 * How long an accepted (or unclear) orderCancel job may take before the sender sends the cancel again. While it may
 * still run, the row is re-read every CANCEL_WAIT_MS and those waits do not count as attempts; a re-send after the
 * window always reads first, and a refusal of it while an earlier job may be running is retried (read back first).
 */
export const CANCEL_CONFIRM_MS = 10 * 60_000;
export const CANCEL_WAIT_MS = 60_000;
/** lastError when money turned out to be received right before the cancel (it is then never sent). */
export const PREPAID_AT_SEND = "prepaid_at_send";
/** Recorded in `request.note` and the audit entry when the ticket line would not fit the order note. */
export const NOTE_SKIPPED_TOO_LONG = "skipped_too_long";
export const ORDER_CANCEL_FAILED_TASK = "shopify_order_cancel_failed";
const backoffMs = (attempt: number) => Math.min(60 * 60_000, 60_000 * 2 ** Math.max(0, attempt - 1));
const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as Prisma.InputJsonValue;

const defaultClients: StoreClientFactory = (accountId, storeId, opts) =>
  shopifyClientForStore(accountId, storeId, opts);

type Row = {
  id: string;
  accountId: string;
  storeId: string;
  orderId: string;
  ticketUrl: string;
  cancelRequestedAt: Date | null;
  order: { shopifyOrderGid: string | null; number: string; note: string | null };
};
type Claim =
  | { kind: "skip" }
  | { kind: "done"; status: OutboundStatus; accountId: string; mode: StoreWriteMode }
  | { kind: "go"; attempts: number; row: Row };

async function audit(row: { id: string; accountId: string; orderId: string }, what: string, after: object) {
  await recordAudit({
    accountId: row.accountId,
    action: `shopify.order_cancel.${what}`,
    entityType: "Order",
    entityId: row.orderId,
    after: { orderCancelId: row.id, ...after },
  });
}

/** The operator task: Shopify was not (or not fully) cancelled — do it by hand. One open task per order. */
async function openTask(
  row: Pick<Row, "accountId" | "orderId" | "ticketUrl" | "order">,
  t: { severity: "WARNING" | "CRITICAL"; title: string; detail: string },
) {
  const db = systemDb();
  const open = await db.alert.findFirst({
    where: {
      accountId: row.accountId,
      kind: ORDER_CANCEL_FAILED_TASK,
      entityType: "Order",
      entityId: row.orderId,
      status: { not: "RESOLVED" },
    },
    select: { id: true },
  });
  if (open) return;
  const body = [t.detail, `Тикет: ${row.ticketUrl}`].join("\n");
  await db.alert.create({
    data: {
      accountId: row.accountId,
      kind: ORDER_CANCEL_FAILED_TASK,
      isTask: true,
      severity: t.severity,
      title: t.title,
      body: body.slice(0, 2000),
      entityType: "Order",
      entityId: row.orderId,
    },
  });
}

const number = (row: { order: { number: string } }) => row.order.number.replace(/^#+/, "");

/** Only the error's kind goes into the breaker's detail (the text before the first ":"), never Shopify's message. */
const errorKind = (lastError: string | null) =>
  (lastError ?? "").split(":")[0]!.trim().slice(0, 60) || "failed";

/**
 * Circuit breaker (owner decision 2026-12-09): any bot cancel that ends FAILED in Shopify (any lastError, incl.
 * prepaid_at_send) turns the bot's auto-cancel off until the owner re-enables it. Called right after the row is
 * FAILED, before its task and audit; never throws — a trip lost here is made by the next sweep (healBreakerTrips).
 */
async function tripOnFailed(row: Pick<Row, "id" | "accountId" | "order">, lastError: string) {
  try {
    await tripBotCancel(row.accountId, "shopify_failed", {
      orders: [number(row)],
      limit: null,
      error: errorKind(lastError),
    });
  } catch (err) {
    logger.error(
      { orderCancelId: row.id, err: scrubText((err as Error).message) },
      "bot cancel breaker: trip failed (the next sweep retries it)",
    );
  }
}

/** How far back the sweep looks for FAILED rows whose trip may have been lost. */
export const BREAKER_HEAL_LOOKBACK_MS = 24 * 60 * 60_000;
const HEAL_ROWS_PER_ACCOUNT = 50;

/**
 * Self-healing trip (owner decision 2026-12-09), every sweep:
 *  1. An account with bot auto-cancel settings but no `failuresSettledAt` yet (configured before the breaker existed)
 *     gets it once (initFailuresSettled): its earlier failures are settled — nothing trips on this sweep.
 *  2. Per account (grouped first, so one noisy account never crowds out the others), the FAILED rows of the last 24 h
 *     changed after `failuresSettledAt` (the owner's last re-enable) mean a lost trip (a crash or a database error
 *     between FAILED and the trip): not tripped → trip it now; already tripped → the missing orders are merged into
 *     its detail / task. The trip re-checks `failuresSettledAt` under the lock (a re-enable meanwhile wins).
 * Errors are logged per account, never thrown. Returns how many accounts it tripped.
 */
export async function healBreakerTrips(now: Date = new Date()) {
  const db = systemDb();
  let tripped = 0;
  try {
    const accounts = await db.account.findMany({ select: { id: true, settings: true } });
    for (const a of accounts) {
      const raw = (a.settings as Record<string, unknown> | null)?.botAutoCancel;
      if (!raw || typeof raw !== "object" || botCancelSettingsOf(a.settings).failuresSettledAt) continue;
      try {
        if (await initFailuresSettled(a.id))
          logger.info({ accountId: a.id }, "bot cancel breaker: failures settled (first sweep)");
      } catch (err) {
        logger.error(
          { accountId: a.id, err: scrubText((err as Error).message) },
          "bot cancel breaker: init failed",
        );
      }
    }
  } catch (err) {
    logger.error({ err: scrubText((err as Error).message) }, "bot cancel breaker: init sweep failed");
  }
  try {
    const lookback = new Date(now.getTime() - BREAKER_HEAL_LOOKBACK_MS);
    const groups = await db.shopifyOrderCancel.groupBy({
      by: ["accountId"],
      where: { status: "FAILED", updatedAt: { gt: lookback } },
    });
    for (const { accountId } of groups) {
      try {
        const st = await getBotCancelSettings(accountId);
        if (!st.failuresSettledAt) continue; // its init failed above: next sweep
        const since = new Date(Math.max(lookback.getTime(), Date.parse(st.failuresSettledAt)));
        let lost = await db.shopifyOrderCancel.findMany({
          where: { accountId, status: "FAILED", updatedAt: { gt: since } },
          select: { id: true, updatedAt: true, lastError: true, order: { select: { number: true } } },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          take: HEAL_ROWS_PER_ACCOUNT,
        });
        if (st.trippedAt) {
          const known = st.trippedDetail?.orders ?? [];
          if (known.length >= 20) continue; // the detail is full: nothing more to merge
          lost = lost.filter((r) => !known.includes(r.order.number.replace(/^#+/, "")));
        }
        if (!lost.length) continue;
        lost.reverse(); // oldest first, as the orders happened
        const newest = lost[lost.length - 1]!;
        const newlyTripped = await tripBotCancel(
          accountId,
          "shopify_failed",
          {
            orders: lost.map((r) => r.order.number.replace(/^#+/, "")),
            limit: null,
            error: errorKind(newest.lastError),
          },
          now,
          { failedAt: newest.updatedAt },
        );
        if (newlyTripped) tripped++;
        logger.warn(
          { accountId, orderCancelIds: lost.map((r) => r.id), newlyTripped },
          "bot cancel breaker: lost trip healed",
        );
      } catch (err) {
        logger.error(
          { accountId, err: scrubText((err as Error).message) },
          "bot cancel breaker: heal failed",
        );
      }
    }
  } catch (err) {
    logger.error({ err: scrubText((err as Error).message) }, "bot cancel breaker: heal sweep failed");
  }
  return tripped;
}

/** The mutations for an order whose current note is `note` (DRY_RUN records exactly these). */
function requestOf(gid: string, ticketUrl: string, note: string | null, tags: readonly string[]) {
  const plan = notePlan(note, ticketUrl);
  return {
    cancel: { mutation: ORDER_CANCEL_MUTATION, variables: orderCancelVariables(gid, ticketUrl) },
    ...(plan.kind === "append"
      ? { note: { mutation: ORDER_NOTE_UPDATE_MUTATION, variables: { input: { id: gid, note: plan.note } } } }
      : plan.kind === "too_long"
        ? { note: NOTE_SKIPPED_TOO_LONG }
        : {}),
    ...(tags.length ? { tags: { mutation: ORDER_TAGS_ADD_MUTATION, variables: { id: gid, tags } } } : {}),
  };
}

/** Processes one row. Safe to call concurrently and repeatedly (row lock + status machine). */
export async function processOrderCancel(
  id: string,
  clients: StoreClientFactory = defaultClients,
  now: Date = new Date(),
): Promise<OutboundStatus | "skipped"> {
  const claim: Claim = await withSystemTransaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "ShopifyOrderCancel" WHERE id = ${id} FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return { kind: "skip" };
    const row = await tx.shopifyOrderCancel.findUniqueOrThrow({
      where: { id },
      include: {
        store: { select: { writeBackMode: true } },
        account: { select: { outboxPaused: true } },
        order: { select: { shopifyOrderGid: true, number: true, note: true } },
      },
    });
    if (row.status !== "PENDING" && row.status !== "PAUSED") return { kind: "skip" };
    if (row.nextAttemptAt && row.nextAttemptAt > now) return { kind: "skip" };
    const mode = row.store.writeBackMode;
    const done = async (status: OutboundStatus, data: Prisma.ShopifyOrderCancelUpdateManyMutationInput) => {
      // Scoped by the row's account from here on (the lock above is the only unscoped read).
      await tx.shopifyOrderCancel.updateMany({
        where: { id, accountId: row.accountId },
        data: { ...data, status, evaluatedMode: mode },
      });
      return { kind: "done" as const, status, accountId: row.accountId, mode };
    };
    if (globalOutboxPaused() || row.account.outboxPaused) return done("PAUSED", { lastError: "paused" });
    if (mode === "READ_ONLY") return done("REFUSED", { lastError: "store_read_only" });
    if (!row.order.shopifyOrderGid) return done("REFUSED", { lastError: "not_a_shopify_order" });
    if (mode === "DRY_RUN")
      return done("DRY_RUN_RECORDED", {
        lastError: null,
        request: json(requestOf(row.order.shopifyOrderGid, row.ticketUrl, row.order.note, BOT_CANCEL_TAGS)),
      });
    const attempts = row.attempts + 1;
    await tx.shopifyOrderCancel.updateMany({
      where: { id, accountId: row.accountId },
      data: { status: "SENDING", evaluatedMode: mode, attempts, lockedAt: now, lastError: null },
    });
    return { kind: "go", attempts, row };
  });
  if (claim.kind === "skip") return "skipped";
  if (claim.kind === "done") {
    if (claim.status !== "PAUSED") {
      const r = await systemDb().shopifyOrderCancel.findFirstOrThrow({
        where: { id, accountId: claim.accountId },
        include: { order: { select: { shopifyOrderGid: true, number: true, note: true } } },
      });
      await audit(r, claim.status === "REFUSED" ? "refused" : "dry_run", { lastError: r.lastError });
      // Nothing reached Shopify: the order is still open there.
      await openTask(r, {
        severity: "CRITICAL",
        title: `Анулирането в Shopify не е изпратено (${claim.mode === "DRY_RUN" ? "пробен режим" : "магазинът е само за четене"}): ${number(r)} — анулирайте ръчно в Shopify`,
        detail: "Поръчката е анулирана в CRM от бота за поддръжка, но в Shopify още е отворена.",
      });
    }
    return claim.status;
  }
  return run(claim, clients, now);
}

async function run(claim: Extract<Claim, { kind: "go" }>, clients: StoreClientFactory, now: Date) {
  const db = systemDb();
  const { row } = claim;
  const gid = row.order.shopifyOrderGid!;
  const sent: Record<string, unknown> = {};
  const finalize = async (data: Prisma.ShopifyOrderCancelUpdateManyMutationInput, status: OutboundStatus) => {
    const res = await db.shopifyOrderCancel.updateMany({
      where: { id: row.id, accountId: row.accountId, status: "SENDING" },
      data: { ...data, status, ...(Object.keys(sent).length ? { request: json(sent) } : {}) },
    });
    return res.count === 1 ? status : currentStatus(row);
  };
  const fail = async (reason: string) => {
    const s = await finalize({ lastError: reason }, "FAILED");
    if (s === "FAILED") {
      await tripOnFailed(row, reason);
      await openTask(row, {
        severity: "CRITICAL",
        title: `Анулирането в Shopify не мина: ${number(row)} — анулирайте ръчно в Shopify`,
        detail: `Поръчката е анулирана в CRM от бота за поддръжка, но Shopify отказа: ${reason}`,
      });
      await audit(row, "failed", { lastError: reason });
    }
    return s;
  };
  /** Money was received: the cancel is NOT sent; a person reviews, cancels in Shopify and refunds. */
  const failPrepaid = async () => {
    const s = await finalize({ lastError: PREPAID_AT_SEND }, "FAILED");
    if (s === "FAILED") {
      await tripOnFailed(row, PREPAID_AT_SEND);
      await openTask(row, {
        severity: "CRITICAL",
        title: `${PREPAID_TITLE_PREFIX} Анулирана в CRM, но НЕ в Shopify: ${number(row)} — по поръчката има получени пари`,
        detail:
          "Поръчката е анулирана в CRM от бота за поддръжка, но НЕ е анулирана в Shopify, защото по нея има получени " +
          "пари. Служител трябва да я прегледа, да я анулира в Shopify и да върне парите с refund.",
      });
      await audit(row, "failed", { lastError: PREPAID_AT_SEND });
    }
    return s;
  };
  const retryLater = (detail: string) =>
    claim.attempts >= ORDER_CANCEL_MAX_ATTEMPTS
      ? fail(`max attempts: ${detail}`)
      : finalize(
          { lastError: detail, nextAttemptAt: new Date(now.getTime() + backoffMs(claim.attempts)) },
          "PENDING",
        );
  /** Shopify's cancel job may still be running: look again soon (a look-only attempt is not counted). */
  const waitForJob = () =>
    finalize(
      {
        // An attempt that sent orderCancel counts; one that only looked again does not.
        attempts: sent.cancel ? claim.attempts : claim.attempts - 1,
        lastError: "waiting for Shopify to confirm the cancel",
        nextAttemptAt: new Date(now.getTime() + CANCEL_WAIT_MS),
      },
      "PENDING",
    );
  const definite = (err: unknown) =>
    err instanceof ShopifyError &&
    (err.code === "auth_failed" ||
      (err.code === "graphql_error" &&
        !err.graphqlCodes.includes("THROTTLED") &&
        isDefiniteGraphqlRejection(err.graphqlCodes)));
  const onError = (step: string, err: unknown) => {
    const detail = `${step}: ${scrubText((err as Error).message)}`;
    if (definite(err)) return fail(`${(err as ShopifyError).code}: ${detail}`);
    logger.warn({ orderCancelId: row.id, err: detail }, "shopify order cancel outcome unknown");
    return retryLater(detail); // every step reads first: the next attempt sends only what is still missing
  };

  let client: ShopifyClient;
  try {
    client = (await clients(row.accountId, row.storeId, { maxRetries: 0 })).client;
  } catch (err) {
    return fail(`no Shopify client: ${scrubText((err as Error).message)}`);
  }
  const read = async () => {
    const r = await client.query(ORDER_CANCEL_READ_QUERY, { id: gid }, OrderCancelReadSchema);
    return r.order;
  };

  let order: Awaited<ReturnType<typeof read>>;
  try {
    order = await read();
  } catch (err) {
    return onError("read", err);
  }
  if (!order) return fail("order_not_found");

  // 1. The cancel (async job at Shopify).
  let waitingForCancel = false;
  if (!order.cancelledAt) {
    const recent =
      row.cancelRequestedAt && now.getTime() - row.cancelRequestedAt.getTime() < CANCEL_CONFIRM_MS;
    if (recent) waitingForCancel = true;
    else {
      // Never cancel an order with money received (owner change 2026-12-09): the CRM order is read again now (a
      // person's COD change since the bot's call) and Shopify's received amount was just read above.
      const crm = await db.order.findFirst({
        where: { id: row.orderId, accountId: row.accountId },
        select: { paymentMethod: true, total: true, codAmount: true, raw: true },
      });
      if (!crm || moneyReceived(crm) || shopifyMoneyReceived(order)) return failPrepaid();
      // Marked before the call: an unclear answer counts as "may be running", never as "not sent".
      await db.shopifyOrderCancel.updateMany({
        where: { id: row.id, accountId: row.accountId, status: "SENDING" },
        data: { cancelRequestedAt: now },
      });
      const variables = orderCancelVariables(gid, row.ticketUrl);
      sent.cancel = { mutation: ORDER_CANCEL_MUTATION, variables };
      try {
        const r = await client.query(ORDER_CANCEL_MUTATION, variables, OrderCancelSchema);
        const errs = r.orderCancel?.orderCancelUserErrors ?? [];
        if (!r.orderCancel || errs.length) {
          // Cancelled meanwhile (by a person, or an earlier job of ours that finished)? Then it is done.
          const again = await read().catch(() => null);
          const detail = scrubText(
            errs.map((e) => `${e.code ?? "?"} ${e.message}`).join("; ") || "no result returned",
          );
          // An earlier orderCancel of ours (sent, or with an unclear answer) may still be running: Shopify refuses a
          // second one while it does. Not a refusal of the cancel — read back again later.
          if (!again?.cancelledAt && row.cancelRequestedAt)
            return retryLater(`orderCancel refused while an earlier one may be running: ${detail}`);
          if (!again?.cancelledAt)
            return fail(
              `orderCancel rejected: ${scrubText(
                errs.map((e) => `${e.code ?? "?"} ${e.message}`).join("; ") || "no result returned",
              )}`,
            );
        } else waitingForCancel = !r.orderCancel.job?.done;
      } catch (err) {
        return onError("orderCancel", err);
      }
    }
  }

  // 2. The ticket link appended to the order note (the customer's note stays).
  const plan = notePlan(order.note, row.ticketUrl);
  const noteSkipped = plan.kind === "too_long";
  if (noteSkipped) sent.note = NOTE_SKIPPED_TOO_LONG;
  if (plan.kind === "append") {
    const variables = { input: { id: gid, note: plan.note } };
    sent.note = { mutation: ORDER_NOTE_UPDATE_MUTATION, variables };
    try {
      const r = await client.query(ORDER_NOTE_UPDATE_MUTATION, variables, OrderNoteUpdateSchema);
      const errs = r.orderUpdate?.userErrors ?? [];
      if (!r.orderUpdate || errs.length)
        return fail(
          `orderUpdate (note) rejected: ${scrubText(errs.map((e) => e.message).join("; ") || "no result returned")}`,
        );
    } catch (err) {
      return onError("orderUpdate", err);
    }
  }

  // 3. The two tags.
  const add = tagDelta(order.tags, BOT_CANCEL_TAGS, []).add;
  if (add.length) {
    sent.tags = { mutation: ORDER_TAGS_ADD_MUTATION, variables: { id: gid, tags: add } };
    try {
      const r = await client.query(ORDER_TAGS_ADD_MUTATION, { id: gid, tags: add }, OrderTagsAddSchema);
      const errs = r.tagsAdd?.userErrors ?? [];
      if (!r.tagsAdd || errs.length)
        return fail(
          `tagsAdd rejected: ${scrubText(errs.map((e) => e.message).join("; ") || "no result returned")}`,
        );
    } catch (err) {
      return onError("tagsAdd", err);
    }
  }

  // The cancel job has not finished yet: confirmed by the next attempt's read-back (not counted as an attempt).
  if (waitingForCancel) return waitForJob();

  const status = await withSystemTransaction(async (tx) => {
    const res = await tx.shopifyOrderCancel.updateMany({
      where: { id: row.id, accountId: row.accountId, status: "SENDING" },
      data: {
        status: "SENT",
        sentAt: now,
        lastError: null,
        ...(Object.keys(sent).length ? { request: json(sent) } : {}),
      },
    });
    if (res.count !== 1) return null;
    // An earlier failure of this cancel is settled now.
    await tx.alert.updateMany({
      where: {
        accountId: row.accountId,
        kind: ORDER_CANCEL_FAILED_TASK,
        entityType: "Order",
        entityId: row.orderId,
        status: { not: "RESOLVED" },
      },
      data: { status: "RESOLVED", resolvedAt: new Date() },
    });
    // The note could not take the ticket line: the bot's task says where the link is instead.
    if (noteSkipped) {
      const task = await tx.alert.findFirst({
        where: {
          accountId: row.accountId,
          kind: BOT_CANCEL_TASK,
          entityType: "Order",
          entityId: row.orderId,
          status: { not: "RESOLVED" },
        },
        select: { id: true, body: true },
      });
      const line =
        "Линкът към тикета НЕ е добавен в бележката на поръчката в Shopify (бележката е твърде дълга) — той е в бележката на анулирането (staff note).";
      if (task && !(task.body ?? "").includes(line))
        await tx.alert.updateMany({
          where: { id: task.id, accountId: row.accountId },
          data: { body: `${task.body ?? ""}\n${line}`.slice(0, 2000) },
        });
    }
    return "SENT" as const;
  });
  if (!status) return currentStatus(row);
  await audit(row, "sent", {
    steps: Object.keys(sent),
    ...(noteSkipped ? { note: NOTE_SKIPPED_TOO_LONG } : {}),
  });
  return status;
}

const currentStatus = async (row: { id: string; accountId: string }) =>
  (await systemDb().shopifyOrderCancel.findFirstOrThrow({ where: { id: row.id, accountId: row.accountId } }))
    .status;

/**
 * Due rows (all accounts, worker): crashed sends back to PENDING (every step reads first), then everything ready; and
 * any bot-cancel breaker trip lost after a FAILED is made (healBreakerTrips).
 */
export async function sweepOrderCancels(now: Date = new Date(), limit = 100) {
  const db = systemDb();
  const stale = await db.shopifyOrderCancel.updateMany({
    where: { status: "SENDING", lockedAt: { lt: new Date(now.getTime() - ORDER_CANCEL_STALE_MS) } },
    data: { status: "PENDING", lastError: "worker stopped during the Shopify call" },
  });
  const ready = await db.shopifyOrderCancel.findMany({
    where: {
      OR: [
        { status: "PENDING", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        ...(globalOutboxPaused() ? [] : [{ status: "PAUSED" as const, account: { outboxPaused: false } }]),
      ],
    },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
  });
  const tripped = await healBreakerTrips(now);
  return { stale: stale.count, ready: ready.map((r) => r.id), tripped };
}
