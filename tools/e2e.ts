// Runs the Playwright suite against a throwaway database with a seeded OWNER.
//   pnpm test:e2e            (extra args go to `playwright test`)
import "dotenv/config";
import { spawnSync } from "node:child_process";
import { createTestDatabase } from "../tests/test-db";

const db = await createTestDatabase();
let status = 1;
try {
  process.env.DATABASE_URL = db.url;
  const { bootstrapOwner } = await import("@/server/auth/users");
  const { basePrisma, systemDb } = await import("@/server/db/client");
  const owner = await bootstrapOwner({
    email: "e2e-owner@example.com",
    name: "E2E Owner",
    accountName: "Тест фирма А",
    password: "e2e-password-not-secret",
  });
  // Synthetic Shopify data (fixtures, no network): one store with orders and an unmatched variant.
  const { createStore } = await import("@/server/stores");
  const { importShopifyOrder } = await import("@/server/shopify/orders");
  const { SYNTHETIC_ORDERS } = await import("@/integrations/shopify/__fixtures__/orders");
  const company = await systemDb().company.findFirstOrThrow({ where: { accountId: owner.account.id } });
  const store = await createStore(
    { userId: owner.user.id, accountId: owner.account.id, role: "OWNER", companyScope: null },
    {
      companyId: company.id,
      name: "Демо магазин",
      domain: "e2e-demo.myshopify.com",
      code: "DM",
      currency: "EUR",
      countries: ["BG", "RO"],
      clientId: "e2e-client-id",
      clientSecret: "e2e-client-secret-not-real",
    },
  );
  const seeded = await systemDb().store.update({ where: { id: store.id }, data: { skuPrefix: "DM-" } });
  for (const o of SYNTHETIC_ORDERS) await importShopifyOrder(owner.account.id, seeded, o);
  // Synthetic FHB mirror (wave 1, FHB track).
  const { seedFhb } = await import("../tests/e2e/seed-fhb");
  await seedFhb({ userId: owner.user.id, accountId: owner.account.id }, company.id);
  // Synthetic euShipments mirror (vendor mocked): tests/e2e/eushipments.spec.ts.
  const { seedEuShipments } = await import("./e2e-eushipments");
  await seedEuShipments(
    { userId: owner.user.id, accountId: owner.account.id, role: "OWNER", companyScope: null },
    company.id,
  );
  // Review queue (wave 2, review track): its own group and OWNER, so other specs' counts stay unchanged.
  const { seedReview } = await import("../tests/e2e/seed-review");
  const reviewer = await seedReview();
  // Synthetic Fulfill / write-back / alerts data (wave 2, fulfill track): tests/e2e/fulfill.spec.ts.
  const { seedFulfill } = await import("./e2e-fulfill");
  await seedFulfill({ userId: owner.user.id, accountId: owner.account.id }, company.id);
  // Product lines + master catalogue (wave 3, core track): its own group and OWNER (tests/e2e/lines.spec.ts).
  const { seedLines } = await import("../tests/e2e/seed-lines");
  const linesOwner = await seedLines();
  // Manual warehouse choice + reroute (wave 3, override track): its own group and OWNER (tests/e2e/override.spec.ts).
  const { seedOverride } = await import("../tests/e2e/seed-override");
  const overrideOwner = await seedOverride();
  // "Откажи в склада" / "Откажи поръчката": its own group and OWNER (tests/e2e/cancel-at-warehouse.spec.ts).
  const { seedCancel } = await import("../tests/e2e/seed-cancel");
  const cancelOwner = await seedCancel();
  // Stock board, inbound and Shopify inventory push (wave 3, stock track): own group (tests/e2e/stock.spec.ts).
  const { seedStock } = await import("../tests/e2e/seed-stock");
  const stockOwner = await seedStock();
  // Returns + COD boards (wave 3, returns track): its own group and OWNER (tests/e2e/returns-cod.spec.ts).
  const { seedReturns } = await import("../tests/e2e/seed-returns");
  const returnsOwner = await seedReturns();
  // Manual shipments and labels (wave 3, labels track): its own group and OWNER (tests/e2e/labels.spec.ts).
  const { seedLabels } = await import("../tests/e2e/seed-labels");
  const labelsOwner = await seedLabels();
  // AI assistant (wave 3, AI track): its own group and OWNER, reviewer run against a mocked transport (ai.spec.ts).
  const { seedAi } = await import("../tests/e2e/seed-ai");
  const aiOwner = await seedAi();
  // Shipments + warehouse tickets (wave 4, shipments track): its own group and OWNER (tests/e2e/shipments.spec.ts).
  const { seedShipments } = await import("../tests/e2e/seed-shipments");
  const shipmentsOwner = await seedShipments();
  // Directory + invoices (wave 4, directory track): its own group and OWNER (tests/e2e/directory.spec.ts).
  const { seedDirectory } = await import("../tests/e2e/seed-directory");
  const directoryOwner = await seedDirectory();
  // Справки (wave 4, reports track): its own group and OWNER (tests/e2e/reports.spec.ts).
  const { seedReports } = await import("../tests/e2e/seed-reports");
  const reportsOwner = await seedReports();
  // Phone rules per country + product weights (fix at the source): own group (tests/e2e/rules-weights.spec.ts).
  const { seedRulesWeights } = await import("../tests/e2e/seed-rules-weights");
  const rulesWeightsOwner = await seedRulesWeights();
  // Store edit / archive / delete (Магазини): its own group and OWNER (tests/e2e/stores-edit.spec.ts).
  const { seedStoresEdit } = await import("../tests/e2e/seed-stores-edit");
  const storesOwner = await seedStoresEdit();
  // "Съмнителни връзки" (SKU reused for another product): its own group and OWNER (tests/e2e/suspicious.spec.ts).
  const { seedSuspicious } = await import("../tests/e2e/seed-suspicious");
  const suspiciousOwner = await seedSuspicious();
  // „Блокирани в склад“: its own group and OWNER (tests/e2e/stuck-warehouse.spec.ts).
  const { seedStuck } = await import("../tests/e2e/seed-stuck");
  const stuckOwner = await seedStuck();
  // Начало (2026-12-09 redesign): its own group and OWNER (tests/e2e/home.spec.ts).
  const { seedHome } = await import("../tests/e2e/seed-home");
  const homeOwner = await seedHome();
  // The web app only enqueues; the queue schema is created here because no worker runs during e2e.
  const { createBoss, ensureQueues } = await import("@/server/jobs/boss");
  const boss = createBoss({ worker: true });
  boss.on("error", () => undefined);
  await boss.start();
  await ensureQueues(boss);
  await boss.stop({ graceful: false });
  await basePrisma().$disconnect();
  const run = spawnSync("pnpm", ["exec", "playwright", "test", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      E2E_DATABASE_URL: db.url,
      E2E_OWNER_EMAIL: owner.user.email,
      E2E_OWNER_PASSWORD: "e2e-password-not-secret",
      E2E_OWNER_TOTP: owner.totpSecret,
      E2E_REVIEW_EMAIL: reviewer.email,
      E2E_REVIEW_PASSWORD: reviewer.password,
      E2E_REVIEW_TOTP: reviewer.totp,
      E2E_LINES_EMAIL: linesOwner.email,
      E2E_LINES_PASSWORD: linesOwner.password,
      E2E_LINES_TOTP: linesOwner.totp,
      E2E_OVERRIDE_EMAIL: overrideOwner.email,
      E2E_OVERRIDE_PASSWORD: overrideOwner.password,
      E2E_OVERRIDE_TOTP: overrideOwner.totp,
      E2E_CANCEL_EMAIL: cancelOwner.email,
      E2E_CANCEL_PASSWORD: cancelOwner.password,
      E2E_CANCEL_TOTP: cancelOwner.totp,
      E2E_STOCK_EMAIL: stockOwner.email,
      E2E_STOCK_PASSWORD: stockOwner.password,
      E2E_STOCK_TOTP: stockOwner.totp,
      E2E_RETURNS_EMAIL: returnsOwner.email,
      E2E_RETURNS_PASSWORD: returnsOwner.password,
      E2E_RETURNS_TOTP: returnsOwner.totp,
      E2E_LABELS_EMAIL: labelsOwner.email,
      E2E_LABELS_PASSWORD: labelsOwner.password,
      E2E_LABELS_TOTP: labelsOwner.totp,
      E2E_LABELS_SEEDED: labelsOwner.seededNumber,
      E2E_AI_EMAIL: aiOwner.email,
      E2E_AI_PASSWORD: aiOwner.password,
      E2E_AI_TOTP: aiOwner.totp,
      E2E_SHIPMENTS_EMAIL: shipmentsOwner.email,
      E2E_SHIPMENTS_PASSWORD: shipmentsOwner.password,
      E2E_SHIPMENTS_TOTP: shipmentsOwner.totp,
      E2E_DIRECTORY_EMAIL: directoryOwner.email,
      E2E_DIRECTORY_PASSWORD: directoryOwner.password,
      E2E_DIRECTORY_TOTP: directoryOwner.totp,
      E2E_REPORTS_EMAIL: reportsOwner.email,
      E2E_REPORTS_PASSWORD: reportsOwner.password,
      E2E_REPORTS_TOTP: reportsOwner.totp,
      E2E_RW_EMAIL: rulesWeightsOwner.email,
      E2E_RW_PASSWORD: rulesWeightsOwner.password,
      E2E_RW_TOTP: rulesWeightsOwner.totp,
      E2E_STORES_EMAIL: storesOwner.email,
      E2E_STORES_PASSWORD: storesOwner.password,
      E2E_STORES_TOTP: storesOwner.totp,
      E2E_SUS_EMAIL: suspiciousOwner.email,
      E2E_SUS_PASSWORD: suspiciousOwner.password,
      E2E_SUS_TOTP: suspiciousOwner.totp,
      E2E_SUS_STORE: suspiciousOwner.storeId,
      E2E_STUCK_EMAIL: stuckOwner.email,
      E2E_STUCK_PASSWORD: stuckOwner.password,
      E2E_STUCK_TOTP: stuckOwner.totp,
      E2E_HOME_EMAIL: homeOwner.email,
      E2E_HOME_PASSWORD: homeOwner.password,
      E2E_HOME_TOTP: homeOwner.totp,
    },
  });
  status = run.status ?? 1;
} finally {
  await db.drop();
}
process.exit(status);
