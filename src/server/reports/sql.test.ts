import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { systemDb } from "@/server/db/client";
import { reportQueries } from "./sql";

// Synthetic data only; every test works in its own accounts (the test DB is shared).

let seq = 0;
async function accountWithOrders(n: number) {
  const sys = systemDb();
  const tag = `${Date.now()}-${++seq}`;
  const account = await sys.account.create({ data: { name: `ReportQueries ${tag}` } });
  for (let i = 0; i < n; i++)
    await sys.order.create({
      data: {
        accountId: account.id,
        source: "MANUAL",
        number: `#RQ-${tag}-${i}`,
        currency: "EUR",
        subtotal: 1,
        total: 1,
        paymentMethod: "PREPAID",
        placedAt: new Date(),
      },
    });
  return account.id;
}

describe("reportQueries (one read-only, RLS-scoped transaction)", () => {
  it("returns [] for no queries without opening a transaction", async () => {
    await expect(reportQueries("any-account", [])).resolves.toEqual([]);
  });

  it("an unfiltered SELECT sees only the account's own rows (RLS), every query in the batch", async () => {
    const a = await accountWithOrders(2);
    const b = await accountWithOrders(3);
    const count = Prisma.sql`SELECT count(*)::int AS n FROM "Order"`;
    expect(await reportQueries(a, [count, count])).toEqual([[{ n: 2 }], [{ n: 2 }]]);
    expect(await reportQueries(b, [count])).toEqual([[{ n: 3 }]]);
  });

  it("refuses writes: INSERT and UPDATE fail as read-only and change nothing", async () => {
    const a = await accountWithOrders(1);
    await expect(
      reportQueries(a, [
        Prisma.sql`INSERT INTO "Company" (id, "accountId", name, "createdAt", "updatedAt")
                   VALUES ('rq-company', ${a}, 'x', now(), now()) RETURNING id`,
      ]),
    ).rejects.toThrow(/read-only transaction/);
    await expect(
      reportQueries(a, [
        Prisma.sql`UPDATE "Order" SET note = 'changed' WHERE "accountId" = ${a} RETURNING id`,
      ]),
    ).rejects.toThrow(/read-only transaction/);
    const order = await systemDb().order.findFirstOrThrow({ where: { accountId: a } });
    expect(order.note).toBeNull();
    expect(await systemDb().company.count({ where: { id: "rq-company" } })).toBe(0);
  });
});
