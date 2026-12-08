import { beforeAll, describe, expect, it } from "vitest";
import { euTestGroup } from "@/server/eushipments/test-fixtures";
import { saveCredential } from "@/server/security/credentials";
import {
  ALERT_MS,
  FHB_WATCHED,
  STALE_MS,
  SYNC_STALE_KIND,
  errorCode,
  runSyncWatchdog,
  staleSyncs,
  staleTitle,
} from "./sync-watchdog";

const H = 3600_000;
const MIN = 60_000;

describe("staleSyncs / staleTitle / errorCode (pure)", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const created = new Date("2026-11-01T00:00:00Z");

  it("flags syncs without a success in 2 h, and missing rows from the connection's creation", () => {
    const rows = [
      {
        resource: "orders",
        lastOkAt: new Date(now.getTime() - 5 * H),
        lastRunAt: now,
        lastError: "db_error",
      },
      { resource: "stock", lastOkAt: new Date(now.getTime() - 10 * MIN), lastRunAt: now, lastError: null },
    ];
    const stale = staleSyncs(["orders", "stock", "rma"], rows, created, now);
    expect(stale.map((s) => s.resource)).toEqual(["orders", "rma"]);
    expect(stale[1]!.since).toEqual(created);
    expect(staleSyncs(["rma"], [], new Date(now.getTime() - H), now)).toEqual([]);
  });

  it("the title names the syncs, the hours and only an error CODE (it goes to the phone)", () => {
    const stale = staleSyncs(
      ["orders", "rma"],
      [
        {
          resource: "orders",
          lastOkAt: new Date(now.getTime() - 5 * H),
          lastRunAt: null,
          lastError: "db_error:P2028:Order",
        },
        { resource: "rma", lastOkAt: new Date(now.getTime() - 3 * H), lastRunAt: null, lastError: null },
      ],
      created,
      now,
    );
    expect(staleTitle("Склад А", stale, now)).toBe(
      "Склад А: синхронизацията е спряла (поръчки, RMA) от 5 ч. · db_error:P2028:Order",
    );
    // Never synced: no "700 h", just "never".
    const never = staleSyncs(["cod"], [], created, now);
    expect(staleTitle("Склад А", never, now)).toBe(
      "Склад А: синхронизацията е спряла (наложени платежи) — никога не е минала успешно",
    );
  });

  it("errorCode keeps machine codes and drops vendor free text", () => {
    expect(errorCode("db_error:P2028:Order")).toBe("db_error:P2028:Order");
    expect(errorCode("validation: Recipient Jane Example, street 5 is invalid")).toBe("validation");
    expect(errorCode("connection: unauthorized")).toBe("connection:unauthorized");
    expect(errorCode("orders-history: reference #1234 John Doe not found")).toBe("грешка");
    expect(errorCode(null)).toBeNull();
  });
});

describe("runSyncWatchdog (DB)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let fhbId: string;
  const old = new Date(Date.now() - 48 * H); // worker up long ago: no warm-up
  const sent: { kind: string; connectionId: string; resource?: string }[] = [];
  const send = {
    fhb: async (d: { connectionId: string; resource: string }) => {
      sent.push({ kind: "fhb", connectionId: d.connectionId, resource: d.resource });
      return "job";
    },
    eu: async (kind: string, d: { connectionId: string }) => {
      sent.push({ kind: `eu.${kind}`, connectionId: d.connectionId });
      return "job";
    },
    euTest: async (d: { connectionId: string }) => {
      sent.push({ kind: "eu.test", connectionId: d.connectionId });
      return "job";
    },
  };
  const run = (now: Date, workerStartedAt = old) =>
    runSyncWatchdog(send, now, { accountId: g.accountId, workerStartedAt });

  beforeAll(async () => {
    g = await euTestGroup("watchdog");
    const cred = await saveCredential(g.db, g.accountId, { label: "fhb", secret: "test-secret-not-real" });
    fhbId = (
      await g.db.fulfillmentConnection.create({
        data: {
          accountId: g.accountId,
          companyId: g.company.id,
          type: "FHB_V3",
          name: "FHB test",
          credentialId: cred.id,
          createdAt: new Date(Date.now() - 48 * H),
        },
      })
    ).id;
  });

  const alertsOf = (entityId: string) =>
    g.db.alert.findMany({
      where: { kind: SYNC_STALE_KIND, entityId, status: { not: "RESOLVED" } },
      orderBy: { createdAt: "asc" },
      select: { id: true, severity: true, title: true, body: true, status: true },
    });
  const setState = (
    resource: string,
    data: { lastOkAt?: Date; lastRunAt?: Date; lastError?: string | null },
  ) =>
    g.db.fhbSyncState.upsert({
      where: { connectionId_resource: { connectionId: fhbId, resource } },
      create: { accountId: g.accountId, connectionId: fhbId, resource, ...data },
      update: data,
    });
  const allFresh = async (now: Date) => {
    for (const r of FHB_WATCHED)
      await setState(r, { lastOkAt: new Date(now.getTime() - MIN), lastError: null });
  };

  it("re-queues a stale sync at 2 h, pages only at 2.5 h, and not during the worker's warm-up", async () => {
    const now = new Date(Date.now() + H);
    await allFresh(now);
    await setState("orders", {
      lastOkAt: new Date(now.getTime() - STALE_MS - 10 * MIN),
      lastRunAt: new Date(now.getTime() - H),
      lastError: "db_error:P0001",
    });
    sent.length = 0;
    let r = await run(now);
    expect(sent).toEqual([{ kind: "fhb", connectionId: fhbId, resource: "orders" }]);
    expect(r).toMatchObject({ requeued: 1, raised: 0 });
    expect(await alertsOf(fhbId)).toHaveLength(0);

    await setState("orders", { lastOkAt: new Date(now.getTime() - ALERT_MS - 10 * MIN) });
    r = await run(now, new Date(now.getTime() - 10 * MIN)); // the worker just restarted
    expect(r.raised).toBe(0);

    r = await run(now);
    expect(r.raised).toBe(1);
    const [a] = await alertsOf(fhbId);
    expect(a).toMatchObject({ severity: "CRITICAL" });
    expect(a!.title).toBe("FHB test: синхронизацията е спряла (поръчки) от 2 ч. · db_error:P0001");
    expect(a!.body).toContain("resources: orders");
    // A second pass updates, never duplicates.
    expect((await run(now)).raised).toBe(0);
    expect(await alertsOf(fhbId)).toHaveLength(1);
  });

  it("a sync that ran in the last 30 min, or fails on credentials, is not re-queued; another sync stopping replaces the alert", async () => {
    const now = new Date(Date.now() + H);
    const before = await alertsOf(fhbId);
    expect(before).toHaveLength(1);
    await setState("orders", { lastRunAt: new Date(now.getTime() - 5 * MIN) });
    await setState("rma", {
      lastOkAt: new Date(now.getTime() - 3 * H),
      lastRunAt: now,
      lastError: "auth_failed",
    });
    sent.length = 0;
    const r = await run(now);
    expect(sent).toEqual([]);
    // rma stopped as well: a new alert (notified again), the old one closed.
    expect(r.raised).toBe(1);
    const after = await alertsOf(fhbId);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before[0]!.id);
    expect(after[0]!.title).toContain("(поръчки, RMA)");
  });

  it("resolves by itself once every sync is fresh, and reopens (no new page) if it breaks within the hour", async () => {
    const now = new Date(Date.now() + H);
    await allFresh(now);
    expect((await run(now)).resolved).toBe(1);
    expect(await alertsOf(fhbId)).toHaveLength(0);
    const resolved = await g.db.alert.findFirstOrThrow({
      where: { kind: SYNC_STALE_KIND, entityId: fhbId },
      orderBy: { resolvedAt: "desc" },
      select: { id: true, notes: { select: { action: true } } },
    });
    expect(resolved.notes.map((n) => n.action)).toContain("auto_resolve");

    await setState("orders", { lastOkAt: new Date(now.getTime() - 3 * H) });
    const r = await run(new Date(now.getTime() + 15 * MIN));
    expect(r.raised).toBe(0);
    const [reopened] = await alertsOf(fhbId);
    expect(reopened?.id).toBe(resolved.id);
  });

  it("an outage a person closed stays silent; a sync that stops later still pages", async () => {
    const now = new Date(Date.now() + H);
    const [open] = await alertsOf(fhbId);
    await g.db.alert.update({ where: { id: open!.id }, data: { status: "RESOLVED", resolvedAt: now } });
    expect((await run(new Date(now.getTime() + 15 * MIN))).raised).toBe(0);
    expect(await alertsOf(fhbId)).toHaveLength(0);
    await setState("stock", { lastOkAt: new Date(now.getTime() - 3 * H) });
    expect((await run(new Date(now.getTime() + 30 * MIN))).raised).toBe(1);
    const [a] = await alertsOf(fhbId);
    expect(a!.title).toContain("наличности");
  });

  it("euShipments: never set up → not watched; a failing test is the reason and is retried, polls are not", async () => {
    const now = new Date(Date.now() + H);
    const cid = g.connection.id;
    await g.db.fulfillmentConnection.update({
      where: { id: cid },
      data: { createdAt: new Date(now.getTime() - 48 * H) },
    });
    sent.length = 0;
    await run(now);
    expect(sent.filter((s) => s.connectionId === cid)).toEqual([]);
    expect(await alertsOf(cid)).toHaveLength(0);

    await g.db.eushipmentsSync.create({
      data: {
        accountId: g.accountId,
        connectionId: cid,
        kind: "connection",
        lastOkAt: new Date(now.getTime() - 30 * H),
        lastStartedAt: new Date(now.getTime() - H),
        lastError: "unauthorized",
      },
    });
    await run(now);
    expect(sent.filter((s) => s.connectionId === cid)).toEqual([{ kind: "eu.test", connectionId: cid }]);
    const [alert] = await alertsOf(cid);
    expect(alert?.title).toContain("connection:unauthorized");
  });

  it("euShipments: polls are re-queued when the connection test is fine", async () => {
    const now = new Date(Date.now() + H);
    const cid = g.connection.id;
    await g.db.eushipmentsSync.updateMany({
      where: { connectionId: cid, kind: "connection" },
      data: { lastOkAt: now, lastError: null },
    });
    sent.length = 0;
    await run(now);
    expect(sent.filter((s) => s.connectionId === cid).map((s) => s.kind)).toEqual([
      "eu.products",
      "eu.stock",
      "eu.orders",
      "eu.bookings",
    ]);
  });

  it("does not watch a disabled connection, and closes its alert", async () => {
    const now = new Date(Date.now() + H);
    const cid = g.connection.id;
    expect(await alertsOf(cid)).toHaveLength(1);
    await g.db.fulfillmentConnection.update({ where: { id: cid }, data: { enabled: false } });
    sent.length = 0;
    await run(now);
    expect(sent.filter((s) => s.connectionId === cid)).toEqual([]);
    expect(await alertsOf(cid)).toHaveLength(0);
  });
});
