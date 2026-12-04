import { beforeAll, describe, expect, it } from "vitest";
import { euTestGroup } from "@/server/eushipments/test-fixtures";
import { redactBotToken } from "./notify";
import { createTestNotification, notificationStatus, NOTIFY_TEST_KIND } from "./notify-status";

describe("notification status and test notification (DB)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  beforeAll(async () => {
    g = await euTestGroup("notify-status");
  });

  it("shows nothing sent before any notification", async () => {
    const s = await notificationStatus(g.accountId);
    expect(s.map((c) => c.channel)).toEqual(["telegram", "email"]);
    expect(s.every((c) => c.lastSentAt === null && c.lastError === null)).toBe(true);
  });

  it("a test notification is a new CRITICAL alert each time; the previous one is closed", async () => {
    const t = Date.now();
    const a = await createTestNotification(g.accountId, g.owner.userId, new Date(t));
    // At most one a minute (each is a real message in the shared chat).
    await expect(
      createTestNotification(g.accountId, g.owner.userId, new Date(t + 30_000)),
    ).rejects.toMatchObject({ code: "too_soon" });
    const b = await createTestNotification(g.accountId, g.owner.userId, new Date(t + 2 * 60_000));
    expect(a.id).not.toBe(b.id);
    const open = await g.db.alert.findMany({
      where: { kind: NOTIFY_TEST_KIND, status: { not: "RESOLVED" } },
    });
    expect(open.map((x) => x.id)).toEqual([b.id]);
    expect(open[0]!.severity).toBe("CRITICAL");
  });

  it("reports the last success, and a failure only when it is newer than that success", async () => {
    const [x, y] = await g.db.alert.findMany({ where: { kind: NOTIFY_TEST_KIND }, take: 2 });
    const t0 = new Date("2026-12-01T10:00:00Z");
    await g.db.alertNotification.create({
      data: {
        accountId: g.accountId,
        alertId: x!.id,
        channel: "telegram",
        status: "FAILED",
        error: "telegram HTTP 401",
        createdAt: t0,
      },
    });
    let tg = (await notificationStatus(g.accountId)).find((c) => c.channel === "telegram")!;
    expect(tg).toMatchObject({ lastSentAt: null, lastError: "telegram HTTP 401" });
    const t1 = new Date("2026-12-01T11:00:00Z");
    await g.db.alertNotification.create({
      data: {
        accountId: g.accountId,
        alertId: y!.id,
        channel: "telegram",
        status: "SENT",
        sentAt: t1,
        createdAt: t1,
      },
    });
    tg = (await notificationStatus(g.accountId)).find((c) => c.channel === "telegram")!;
    expect(tg).toMatchObject({ lastSentAt: t1, lastError: null });
  });

  it("is per account, and never shows the bot token a provider error may quote", async () => {
    const other = await euTestGroup("notify-status-other");
    const s = await notificationStatus(other.accountId);
    expect(s.every((c) => c.lastSentAt === null && c.lastError === null)).toBe(true);
    const alert = await other.db.alert.create({
      data: { accountId: other.accountId, kind: NOTIFY_TEST_KIND, severity: "CRITICAL", title: "t" },
    });
    await other.db.alertNotification.create({
      data: {
        accountId: other.accountId,
        alertId: alert.id,
        channel: "telegram",
        status: "FAILED",
        error: "fetch failed: https://api.telegram.org/bot1234:SECRET-not-real/sendMessage",
      },
    });
    const tg = (await notificationStatus(other.accountId)).find((c) => c.channel === "telegram")!;
    expect(tg.lastError).toBe("fetch failed: https://api.telegram.org/bot***/sendMessage");
    expect(redactBotToken("x /bot99:abc/y")).toBe("x /bot***/y");
  });
});
