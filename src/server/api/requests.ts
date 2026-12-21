import { z } from "zod";
import { validInboxUrl } from "@/lib/inbox";
import { withAccountTransaction } from "@/server/db/client";
import { isGorgiasTicketUrl } from "./bot-cancel";
import type { ApiCaller } from "./keys";
import { INBOX_REQUEST_KINDS, INBOX_REQUEST_TASK, type InboxRequestKind } from "./inbox-request-kinds";
import { findOrderByNumberAndEmail } from "./orders";

type Env = Record<string, string | undefined>;

/**
 * POST /api/v1/requests (owner decision 2026-12-21; docs/api/README.md): the support inbox (a separate app over
 * Gorgias) files a customer's replacement or return request. The ONLY effect is one CRM task (Alert, isTask, WARNING)
 * on the order for a person to review, plus its audit row — nothing goes to a warehouse or Shopify, no refund, no
 * order status change. The order's e-mail must match (compared here, never echoed; a mismatch is the same 404 as an
 * unknown number, so order numbers cannot be probed). One open task per order and kind: a repeat is a 409.
 */

export { INBOX_REQUEST_KINDS, INBOX_REQUEST_TASK, type InboxRequestKind } from "./inbox-request-kinds";
const KIND_BG: Record<InboxRequestKind, string> = { replacement: "замяна", return: "връщане" };
export const INBOX_REQUEST_SOURCE = "api.requests";

/** Control characters (newline and tab aside) become spaces: the task is plain text only. */
const plain = (v: string, keepNewlines: boolean) =>
  // eslint-disable-next-line no-control-regex
  v.replace(keepNewlines ? /[\u0000-\u0008\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ");

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v ? plain(v, false) : null));

export const InboxRequestInput = z.strictObject({
  order_number: z.string().trim().min(1).max(41),
  email: z.string().trim().max(200).nullable(),
  kind: z.enum(INBOX_REQUEST_KINDS),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .transform((v) => plain(v, true)),
  // Not trimmed: the links are checked and stored exactly as given.
  ticket_url: z.string().max(500).nullable(),
  inbox_url: z.string().max(500).nullable(),
  agent: nullableText(100),
});
export type InboxRequestInput = z.output<typeof InboxRequestInput>;

/** Pure: the links' check (env = where INBOX_BASE_URL is read). Null when fine, else which field is wrong. */
export function badLinkOf(
  input: Pick<InboxRequestInput, "ticket_url" | "inbox_url">,
  env: Env = process.env,
) {
  if (input.ticket_url !== null && !isGorgiasTicketUrl(input.ticket_url)) return "ticket_url" as const;
  // Like ticket_url: given exactly in its normalised form (what is checked is what is stored and linked).
  if (input.inbox_url !== null && validInboxUrl(input.inbox_url, env) !== input.inbox_url)
    return "inbox_url" as const;
  return null;
}

const AGENT_LABEL = "Служител в inbox: ";
const TICKET_LABEL = "Тикет: ";
const INBOX_LABEL = "Разговор в inbox: ";
const REASON_LABEL = "Причина: ";

/** Pure: the task's title and body (Bulgarian, plain text; the order number without "#", as other tasks store it). */
export function inboxRequestTask(o: {
  number: string;
  kind: InboxRequestKind;
  reason: string;
  agent: string | null;
  ticketUrl: string | null;
  inboxUrl: string | null;
}) {
  const number = o.number.replace(/^#+/, "");
  const title = `Заявка от inbox: ${KIND_BG[o.kind]} на ${number}`;
  // The reason (the only multi-line field) is LAST: the lines before it are ours alone, so the page can read the
  // links back from them (inboxRequestBodyView) without a free-text line ever being taken for one.
  const body = [
    `Клиентът иска ${KIND_BG[o.kind]} (заявка от inbox — нищо не е изпратено към склад или Shopify). Прегледайте и решете.`,
    ...(o.agent ? [`${AGENT_LABEL}${o.agent}`] : []),
    ...(o.ticketUrl ? [`${TICKET_LABEL}${o.ticketUrl}`] : []),
    ...(o.inboxUrl ? [`${INBOX_LABEL}${o.inboxUrl}`] : []),
    `${REASON_LABEL}${o.reason}`,
  ].join("\n");
  // Bounded by the input limits (reason ≤ 1000, agent ≤ 100, two checked links): never cut, so the reason stays whole.
  return { title, body };
}

/** One line of an inbox-request task as the page shows it: plain text, or a link that passed its check again now. */
export type InboxBodyLine = { text: string; label?: string; href?: string };

/**
 * Pure: an inbox-request task's body for the page. Only the lines BEFORE „Причина:“ can be links (the reason is the
 * last, free-text field and is never linkified), and only after the same check as at creation, made again now: a
 * Gorgias ticket link (isGorgiasTicketUrl) or a link on the currently configured inbox host. Everything else is text.
 */
export function inboxRequestBodyView(body: string, env: Env = process.env): InboxBodyLine[] {
  const out: InboxBodyLine[] = [];
  let inReason = false;
  for (const line of body.split("\n")) {
    if (!inReason && line.startsWith(REASON_LABEL)) inReason = true;
    if (!inReason && line.startsWith(TICKET_LABEL)) {
      const url = line.slice(TICKET_LABEL.length);
      if (isGorgiasTicketUrl(url)) {
        out.push({ text: line, label: TICKET_LABEL, href: url });
        continue;
      }
    }
    if (!inReason && line.startsWith(INBOX_LABEL)) {
      const url = line.slice(INBOX_LABEL.length);
      if (validInboxUrl(url, env) === url) {
        out.push({ text: line, label: INBOX_LABEL, href: url });
        continue;
      }
    }
    out.push({ text: line });
  }
  return out;
}

/** Where the task is seen in the CRM: the order's page (its open tasks are listed there). */
export function crmOrderUrl(orderId: string, env: Env = process.env) {
  const base = (env.APP_URL || env.RENDER_EXTERNAL_URL || "").replace(/\/+$/, "");
  return `${base}/orders/${orderId}`;
}

export type InboxRequestOutcome =
  | { kind: "not_found" }
  | { kind: "duplicate"; id: string; url: string }
  | { kind: "created"; id: string; url: string };

export async function createInboxRequest(
  caller: ApiCaller,
  input: InboxRequestInput,
  env: Env = process.env,
): Promise<InboxRequestOutcome> {
  const { accountId } = caller;
  // No e-mail: the same 404 as a wrong one (never a hint that the number exists).
  if (!input.email) return { kind: "not_found" };
  // Most recent first; a number repeated across stores: the newest whose e-mail matches.
  const [order] = await findOrderByNumberAndEmail(accountId, input.order_number, input.email);
  if (!order) return { kind: "not_found" };
  const taskKind = INBOX_REQUEST_TASK[input.kind];
  return withAccountTransaction(accountId, async (tx, { lockKey, lockForUpdate }) => {
    // The Order row first, as the bot's auto-cancel takes it: a cancel and a first request never interleave (the
    // cancel either sees this task and refuses, or the request lands on an order already cancelled).
    await lockForUpdate("Order", order.id);
    // Two requests at once for the same order and kind: one task (the second waits, then sees it).
    await lockKey(`inbox-request:${order.id}:${input.kind}`);
    const open = await tx.alert.findFirst({
      where: {
        accountId,
        kind: taskKind,
        entityType: "Order",
        entityId: order.id,
        status: { not: "RESOLVED" },
      },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (open) return { kind: "duplicate" as const, id: open.id, url: crmOrderUrl(order.id, env) };
    const task = inboxRequestTask({
      number: order.number,
      kind: input.kind,
      reason: input.reason,
      agent: input.agent,
      ticketUrl: input.ticket_url,
      inboxUrl: input.inbox_url,
    });
    const alert = await tx.alert.create({
      data: {
        accountId,
        kind: taskKind,
        isTask: true,
        severity: "WARNING",
        title: task.title,
        body: task.body,
        entityType: "Order",
        entityId: order.id,
      },
      select: { id: true },
    });
    // Actor: the API key (no user — this is not an employee working on the order). The reason stays in the task.
    await tx.auditLog.create({
      data: {
        accountId,
        action: "order.inbox_request",
        entityType: "Order",
        entityId: order.id,
        after: {
          kind: input.kind,
          alertId: alert.id,
          apiKeyId: caller.keyId,
          source: INBOX_REQUEST_SOURCE,
          agent: input.agent,
          ticketUrl: input.ticket_url,
          inboxUrl: input.inbox_url,
        },
      },
    });
    return { kind: "created" as const, id: alert.id, url: crmOrderUrl(order.id, env) };
  });
}
