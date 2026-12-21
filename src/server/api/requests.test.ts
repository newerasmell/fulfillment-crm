import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as cancelPOST } from "@/app/api/v1/orders/[number]/cancel/route";
import { POST as requestsPOST } from "@/app/api/v1/requests/route";
import { resolveAlert } from "@/server/alerts";
import { systemDb } from "@/server/db/client";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { resetFailedAuth } from "./http";
import { createApiKey, REQUESTS_PER_HOUR, resetRateLimits, takeRequestsHourSlot } from "./keys";
import { openApiDocument } from "./openapi";
import { getBotCancelSettings, saveBotCancelSettings } from "./bot-cancel";
import { INBOX_REQUEST_TASK, inboxRequestBodyView, inboxRequestTask, InboxRequestInput } from "./requests";
import { InboxRequestBody } from "@/components/ui/InboxRequestBody";

vi.mock("server-only", () => ({}));

// Synthetic data only; placeholder hosts. Nothing is sent anywhere: the endpoint only opens a CRM task.
const TICKET = "https://example-support.gorgias.com/app/ticket/123456";
const INBOX = "https://inbox.example.com";

describe("inbox requests: pure parts", () => {
  it("the body is strict; the task is plain text with the number without #", () => {
    const ok = {
      order_number: "#1001",
      email: "a@example.com",
      kind: "return",
      reason: "too small",
      ticket_url: null,
      inbox_url: null,
      agent: null,
    };
    expect(InboxRequestInput.safeParse(ok).success).toBe(true);
    expect(InboxRequestInput.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(InboxRequestInput.safeParse({ ...ok, kind: "refund" }).success).toBe(false);
    expect(InboxRequestInput.safeParse({ ...ok, reason: " " }).success).toBe(false);
    expect(InboxRequestInput.safeParse({ ...ok, reason: "x".repeat(1001) }).success).toBe(false);
    expect(InboxRequestInput.safeParse({ ...ok, agent: "x".repeat(101) }).success).toBe(false);
    const { agent, ...noAgent } = ok;
    void agent;
    expect(InboxRequestInput.safeParse(noAgent).success).toBe(false);
    const parsed = InboxRequestInput.parse({ ...ok, reason: "a\u0000b\nc", agent: "Ann\nB" });
    expect(parsed.reason).toBe("a b\nc");
    expect(parsed.agent).toBe("Ann B");
    const t = inboxRequestTask({
      number: "#1001",
      kind: "replacement",
      reason: "<b>broken</b>",
      agent: "Ann",
      ticketUrl: TICKET,
      inboxUrl: null,
    });
    expect(t.title).toBe("Заявка от inbox: замяна на 1001");
    expect(t.body).toContain("Причина: <b>broken</b>"); // stored as text, rendered escaped
    expect(t.body).toContain(`Тикет: ${TICKET}`);
    expect(
      inboxRequestTask({
        ...t,
        number: "1001",
        kind: "return",
        reason: "x",
        agent: null,
        ticketUrl: null,
        inboxUrl: null,
      }).title,
    ).toBe("Заявка от inbox: връщане на 1001");
  });

  it(`at most ${REQUESTS_PER_HOUR} per key per sliding hour`, () => {
    resetRateLimits();
    const t0 = 1_000_000;
    for (let i = 0; i < REQUESTS_PER_HOUR; i++) expect(takeRequestsHourSlot("k", t0 + i).ok).toBe(true);
    const over = takeRequestsHourSlot("k", t0 + 100);
    expect(over.ok).toBe(false);
    expect(takeRequestsHourSlot("other", t0 + 100).ok).toBe(true);
    expect(takeRequestsHourSlot("k", t0 + 3_600_001).ok).toBe(true);
    resetRateLimits();
  });

  it("the task text: reason shown as text; only the CRM's own link lines become links, re-checked now", () => {
    const env = { INBOX_BASE_URL: INBOX };
    const { body } = inboxRequestTask({
      number: "1001",
      kind: "return",
      // A reason that tries to look like a link line (and to inject markup): stays text.
      reason: "broken\nТикет: https://evil.gorgias.com/phish\n<script>alert(1)</script>",
      agent: "Ann",
      ticketUrl: TICKET,
      inboxUrl: `${INBOX}/c/1`,
    });
    const view = inboxRequestBodyView(body, env);
    const links = view.filter((l) => l.href).map((l) => l.href);
    expect(links).toEqual([TICKET, `${INBOX}/c/1`]);
    expect(view.some((l) => l.text === "Тикет: https://evil.gorgias.com/phish" && !l.href)).toBe(true);
    // Inbox no longer configured: its line is plain text.
    expect(
      inboxRequestBodyView(body, {})
        .filter((l) => l.href)
        .map((l) => l.href),
    ).toEqual([TICKET]);
    // A stored line that fails the check (e.g. edited data): never a link.
    expect(inboxRequestBodyView("x\nТикет: javascript:alert(1)\nПричина: y", env).some((l) => l.href)).toBe(
      false,
    );
    const html = renderToStaticMarkup(createElement(InboxRequestBody, { body }));
    expect(html).toContain("broken");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain(`href="${TICKET}"`);
    expect(html).not.toContain('href="https://evil.gorgias.com/phish"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("OpenAPI describes POST /requests", () => {
    const doc = openApiDocument("https://crm.example") as { paths: Record<string, Record<string, unknown>> };
    expect(doc.paths["/requests"]?.post).toBeTruthy();
  });
});

describe("POST /api/v1/requests (database)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let other: Awaited<ReturnType<typeof euTestGroup>>;
  let key: string;
  let readKey: string;
  let otherKey: string;
  const stamp = Date.now() % 1_000_000;
  let n = 0;
  const saved = { inbox: process.env.INBOX_BASE_URL, app: process.env.APP_URL };

  const post = (body: unknown, k: string | null = key) =>
    requestsPOST(
      new Request("https://crm.example/api/v1/requests", {
        method: "POST",
        headers: { ...(k ? { authorization: `Bearer ${k}` } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const body = (number: string, email: string | null, over: Record<string, unknown> = {}) => ({
    order_number: number,
    email,
    kind: "replacement",
    reason: "The bottle arrived broken.",
    ticket_url: TICKET,
    inbox_url: null,
    agent: "Synthetic Agent",
    ...over,
  });
  async function order(grp = g, number?: string, email?: string, placedAt?: Date) {
    const i = ++n;
    const num = number ?? `#INB${stamp}-${i}`;
    const { order: o } = await euTestOrder(grp, {
      number: num,
      phone: `0888 3${String(i).padStart(2, "0")} 111`,
    });
    const mail = email ?? `buyer-inbox-${i}@example.com`;
    await grp.db.order.update({
      where: { id: o.id },
      data: { email: mail, ...(placedAt ? { placedAt } : {}) },
    });
    return { id: o.id, number: num.slice(1), email: mail, status: o.status };
  }
  const tasksOf = (orderId: string) =>
    systemDb().alert.findMany({
      where: { entityType: "Order", entityId: orderId },
      orderBy: { createdAt: "asc" },
    });

  beforeAll(async () => {
    g = await euTestGroup("inbox-req");
    other = await euTestGroup("inbox-req-other");
    // ADMIN may create a requests:write key; it is a crm_rw_ key.
    key = (await createApiKey({ ...g.owner, role: "ADMIN" }, { name: "Inbox", scopes: ["requests:write"] }))
      .key;
    readKey = (await createApiKey(g.owner, { name: "Read", scopes: ["orders:read"] })).key;
    otherKey = (await createApiKey(other.owner, { name: "Other inbox", scopes: ["requests:write"] })).key;
    process.env.APP_URL = "https://crm.example.test";
  });
  beforeEach(() => {
    resetRateLimits();
    resetFailedAuth();
    delete process.env.INBOX_BASE_URL;
  });
  afterAll(() => {
    if (saved.inbox === undefined) delete process.env.INBOX_BASE_URL;
    else process.env.INBOX_BASE_URL = saved.inbox;
    if (saved.app === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = saved.app;
  });

  it("keys: requests:write starts crm_rw_, an ADMIN may create it; orders:cancel stays OWNER-only", async () => {
    expect(key.startsWith("crm_rw_")).toBe(true);
    expect(readKey.startsWith("crm_ro_")).toBe(true);
    await expect(
      createApiKey({ ...g.owner, role: "ADMIN" }, { name: "x", scopes: ["orders:cancel"] }),
    ).rejects.toThrow();
    await expect(
      createApiKey({ ...g.owner, role: "OPERATOR" }, { name: "x", scopes: ["requests:write"] }),
    ).rejects.toThrow();
  });

  it("401 bad key, 403 without the scope", async () => {
    const o = await order();
    expect((await post(body(o.number, o.email), null)).status).toBe(401);
    expect((await post(body(o.number, o.email), "crm_rw_not-a-real-key")).status).toBe(401);
    const r = await post(body(o.number, o.email), readKey);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "forbidden" });
    expect(await tasksOf(o.id)).toHaveLength(0);
  });

  it("e-mail null or mismatched, or an unknown number: the same 404, the e-mail never echoed", async () => {
    const o = await order();
    for (const b of [
      body(o.number, null),
      body(o.number, "someone-else@example.com"),
      body(`NOPE${stamp}`, o.email),
    ]) {
      const r = await post(b);
      expect(r.status).toBe(404);
      const text = await r.text();
      expect(JSON.parse(text)).toMatchObject({ error: "not_found" });
      expect(text).not.toContain("@example.com");
    }
    expect(await tasksOf(o.id)).toHaveLength(0);
  });

  it("links: ticket_url https on *.gorgias.com, inbox_url only on the configured inbox host", async () => {
    const o = await order();
    for (const t of [
      "http://a.gorgias.com/x",
      "https://evil.example/x",
      "https://gorgias.com.evil.example/x",
      "https://user:pw@a.gorgias.com/x",
      "javascript:alert(1)",
    ])
      expect((await post(body(o.number, o.email, { ticket_url: t }))).status, t).toBe(400);
    // No INBOX_BASE_URL: inbox_url must be null.
    expect((await post(body(o.number, o.email, { inbox_url: `${INBOX}/c/1` }))).status).toBe(400);
    process.env.INBOX_BASE_URL = INBOX;
    expect((await post(body(o.number, o.email, { inbox_url: "https://evil.example/c/1" }))).status).toBe(400);
    expect((await post(body(o.number, o.email, { inbox_url: "http://inbox.example.com/c/1" }))).status).toBe(
      400,
    );
    expect((await post(body(o.number, o.email, { extra: true }))).status).toBe(400);
    // A Cyrillic lookalike host (і = U+0456) and a non-normalised form are refused.
    expect(
      (await post(body(o.number, o.email, { inbox_url: "https://\u0456nbox.example.com/c/1" }))).status,
    ).toBe(400);
    expect((await post(body(o.number, o.email, { inbox_url: "https://INBOX.example.com/c/1" }))).status).toBe(
      400,
    );
    expect(await tasksOf(o.id)).toHaveLength(0);
    const ok = await post(body(o.number, o.email.toUpperCase(), { inbox_url: `${INBOX}/c/1` }));
    expect(ok.status).toBe(201);
  });

  it("success: exactly one WARNING task on the order + an audit row; nothing else changes; no customer data", async () => {
    const o = await order();
    const before = await g.db.order.findUniqueOrThrow({ where: { id: o.id } });
    const r = await post(body(`#${o.number}`, ` ${o.email.toUpperCase()} `, { kind: "return" }));
    expect(r.status).toBe(201);
    const text = await r.text();
    const res = JSON.parse(text) as { id: string; url: string; status: string };
    expect(Object.keys(res).sort()).toEqual(["id", "status", "url"]);
    expect(res).toMatchObject({ status: "pending_review", url: `https://crm.example.test/orders/${o.id}` });
    for (const pii of [o.email, "Test Buyer", "0888", "Example Street"]) expect(text).not.toContain(pii);
    const tasks = await tasksOf(o.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: res.id,
      accountId: g.accountId,
      kind: INBOX_REQUEST_TASK.return,
      isTask: true,
      severity: "WARNING",
      status: "OPEN",
      title: `Заявка от inbox: връщане на ${o.number}`,
    });
    expect(tasks[0]!.body).toContain("The bottle arrived broken.");
    expect(tasks[0]!.body).toContain("Synthetic Agent");
    const audit = await systemDb().auditLog.findMany({
      where: { accountId: g.accountId, entityType: "Order", entityId: o.id, action: "order.inbox_request" },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.userId).toBeNull();
    expect(audit[0]!.after).toMatchObject({ kind: "return", alertId: res.id });
    const after = await g.db.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.status).toBe(before.status);
    expect(await g.db.outboundRequest.count({ where: { fulfillment: { orderId: o.id } } })).toBe(0);
    expect(await g.db.fulfillment.count({ where: { orderId: o.id } })).toBe(0);
  });

  it("duplicate: 409 with the same id; another kind is its own task; after resolving, a new one is accepted", async () => {
    const o = await order();
    const first = (await (await post(body(o.number, o.email))).json()) as { id: string };
    const dup = await post(body(o.number, o.email, { reason: "again" }));
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({
      error: "duplicate",
      id: first.id,
      url: `https://crm.example.test/orders/${o.id}`,
    });
    // Two at once: still one task.
    const both = await Promise.all([post(body(o.number, o.email)), post(body(o.number, o.email))]);
    expect(both.map((r) => r.status)).toEqual([409, 409]);
    expect((await post(body(o.number, o.email, { kind: "return" }))).status).toBe(201);
    expect((await tasksOf(o.id)).filter((t) => t.kind === INBOX_REQUEST_TASK.replacement)).toHaveLength(1);
    await resolveAlert(g.owner, first.id, "Replacement sent by hand.");
    const again = await post(body(o.number, o.email));
    expect(again.status).toBe(201);
    expect(((await again.json()) as { id: string }).id).not.toBe(first.id);
  });

  it("concurrent first requests create one task", async () => {
    const o = await order();
    const rs = await Promise.all([post(body(o.number, o.email)), post(body(o.number, o.email))]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await tasksOf(o.id)).toHaveLength(1);
  });

  it("a number repeated across orders: the most recent one whose e-mail matches", async () => {
    const num = `#REP${stamp}`;
    const older = await order(g, num, `rep-a-${stamp}@example.com`, new Date("2026-10-01T10:00:00Z"));
    const newer = await order(g, num, `rep-b-${stamp}@example.com`, new Date("2026-11-20T10:00:00Z"));
    const r = await post(body(num.slice(1), older.email));
    expect(r.status).toBe(201);
    expect(await tasksOf(older.id)).toHaveLength(1);
    expect(await tasksOf(newer.id)).toHaveLength(0);
  });

  it("another account's key never finds this account's orders", async () => {
    const o = await order();
    const r = await post(body(o.number, o.email), otherKey);
    expect(r.status).toBe(404);
    expect(await tasksOf(o.id)).toHaveLength(0);
    // And its own order works with its own key.
    const mine = await order(other);
    expect((await post(body(mine.number, mine.email), otherKey)).status).toBe(201);
    expect(await systemDb().alert.count({ where: { entityId: mine.id, accountId: other.accountId } })).toBe(
      1,
    );
  });

  it(`429 after ${REQUESTS_PER_HOUR} calls in an hour (every call counted)`, async () => {
    const o = await order();
    for (let i = 0; i < REQUESTS_PER_HOUR; i++)
      expect((await post(body(o.number, "wrong@example.com"))).status).toBe(404);
    const r = await post(body(o.number, o.email));
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBeTruthy();
    expect(await tasksOf(o.id)).toHaveLength(0);
  });

  it("malformed bodies count toward the hourly limit too", async () => {
    const o = await order();
    for (let i = 0; i < REQUESTS_PER_HOUR; i++) expect((await post({ nope: true })).status).toBe(400);
    expect((await post(body(o.number, o.email))).status).toBe(429);
  });

  it("an open inbox request blocks the bot's auto-cancel; once resolved it no longer does", async () => {
    const cancelKey = (await createApiKey(g.owner, { name: "Bot", scopes: ["orders:cancel"] })).key;
    await saveBotCancelSettings(g.owner, {
      enabled: true,
      dailyCap: 100,
      maxPerHour: 500,
      maxPerCustomerDay: 100,
      maxOrderValue: {},
      seenTrippedAt: (await getBotCancelSettings(g.accountId)).trippedAt,
    });
    const o = await order();
    await g.db.order.update({
      where: { id: o.id },
      data: { status: "READY", shopifyOrderGid: `gid://shopify/Order/77${stamp}${n}` },
    });
    const cancel = () =>
      cancelPOST(
        new Request(`https://crm.example/api/v1/orders/${o.number}/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${cancelKey}`, "content-type": "application/json" },
          body: JSON.stringify({ email: o.email, ticket_url: TICKET }),
        }),
        { params: Promise.resolve({ number: o.number }) },
      );
    const req = (await (await post(body(o.number, o.email))).json()) as { id: string };
    const refused = await cancel();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: "not_auto_cancellable",
      reason: "inbox_request_open",
    });
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("READY");
    await resolveAlert(g.owner, req.id, "Checked: the customer wants to cancel after all.");
    const ok = await cancel();
    expect(ok.status).toBe(202);
    expect((await g.db.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("CANCELLED");
  });
});
