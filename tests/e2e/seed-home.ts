// Synthetic data for the Начало e2e (tests/e2e/home.spec.ts). A separate group with its own OWNER, so other specs'
// counts never change and these counts are exact. No vendor call: shipments are rows as the warehouse syncs leave them.
//   today:        1 order at FHB (2 units), 1 at euShipments, 1 waiting for its store tag (not at a warehouse)
//   10 days ago:  4 orders at FHB
// → last 7 days: 3 orders (FHB 1); last 30 days: 7 orders (FHB 5).
import { zonedDayStart, zonedDay } from "@/lib/tz";
import { bootstrapOwner } from "@/server/auth/users";
import { systemDb } from "@/server/db/client";

export const HOME_PASSWORD = "e2e-home-password-not-secret";
const H = 3_600_000;

export async function seedHome() {
  const owner = await bootstrapOwner({
    email: "e2e-home@example.com",
    name: "E2E Home",
    accountName: "Тест група Начало",
    password: HOME_PASSWORD,
  });
  const sys = systemDb();
  const accountId = owner.account.id;
  const company = await sys.company.findFirstOrThrow({ where: { accountId } });
  const store = await sys.store.create({
    data: {
      accountId,
      companyId: company.id,
      domain: "e2e-home.myshopify.com",
      code: "HM",
      name: "Магазин Начало",
      currency: "EUR",
    },
  });
  const fhb = await sys.fulfillmentConnection.create({
    data: { accountId, companyId: company.id, name: "FHB Начало", type: "FHB_V3", liveMode: "READ_ONLY" },
  });
  const eu = await sys.fulfillmentConnection.create({
    data: {
      accountId,
      companyId: company.id,
      name: "euShipments Начало",
      type: "EUSHIPMENTS",
      liveMode: "READ_ONLY",
    },
  });
  // "Today" in the account's zone (default Europe/Sofia): a few minutes ago, never before today's local midnight
  // and never in the future.
  const now = Date.now();
  const midnight = zonedDayStart(zonedDay(new Date(now), "Europe/Sofia"), "Europe/Sofia").getTime();
  const today = new Date(Math.max(now - 10 * 60_000, midnight));
  const tenDaysAgo = new Date(now - 10 * 24 * H);

  let k = 0;
  const order = async (
    placed: Date,
    qty: number,
    status: "SHIPPED" | "AWAITING_TAG",
    connectionId?: string,
  ) => {
    const o = await sys.order.create({
      data: {
        accountId,
        companyId: company.id,
        storeId: store.id,
        source: "SHOPIFY",
        number: `#HM-${++k}`,
        customerName: `Тест Начало ${k}`,
        currency: "EUR",
        subtotal: 20,
        total: 20,
        paymentMethod: "COD",
        codAmount: 20,
        codLocalAmount: 20,
        codLocalCurrency: "EUR",
        placedAt: placed,
        status,
        countryCode: "BG",
      },
    });
    await sys.orderLine.create({
      data: { accountId, orderId: o.id, title: "Синтетичен продукт", quantity: qty, unitPrice: 10 },
    });
    if (connectionId)
      await sys.fulfillment.create({
        data: {
          accountId,
          orderId: o.id,
          connectionId,
          externalId: `HM-${k}`,
          status: "ACCEPTED",
          carrier: "GLS",
          submittedAt: placed,
        },
      });
  };
  await order(today, 2, "SHIPPED", fhb.id);
  await order(today, 1, "SHIPPED", eu.id);
  await order(today, 1, "AWAITING_TAG");
  for (let i = 0; i < 4; i++) await order(tenDaysAgo, 1, "SHIPPED", fhb.id);
  return { email: owner.user.email, password: HOME_PASSWORD, totp: owner.totpSecret };
}
