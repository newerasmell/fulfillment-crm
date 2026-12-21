// Демо данни за ЛОКАЛЕН CRM (за дизайн и тестове на ръка): измислени магазини, поръчки във всички статуси,
// складове FHB / euShipments, наличности, пратки, връщания, сигнали, AI преглед. Нищо истинско, нищо към мрежата.
//   pnpm demo:seed
// Вход: demo@example.com / demo-password-not-secret + код от приложение за 2FA (ключът се печата накрая).
// Групата „Демо фирма“ има основните данни; останалите тестови групи са в превключвателя горе вляво.
//
// ЗАЩИТА: отказва, ако базата не е на този компютър, ако е production или ако в нея има истински потребители.
// Наново от нулата: docker compose down -v && docker compose up -d db && pnpm db:deploy && pnpm demo:seed
import "dotenv/config";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db"]);
const DEMO_EMAIL = "demo@example.com";
const DEMO_PASSWORD = "demo-password-not-secret";

function refuse(why: string): never {
  console.error(`\nОТКАЗАНО: ${why}\nДемо данните са само за локалната тестова база.\n`);
  process.exit(2);
}

const url = process.env.DATABASE_URL ?? "";
let host = "";
try {
  host = new URL(url).hostname;
} catch {
  refuse("DATABASE_URL липсва или е невалиден.");
}
if (!LOCAL_HOSTS.has(host)) refuse(`базата е на "${host}", а не на този компютър.`);
if (process.env.NODE_ENV === "production" || process.env.RENDER || process.env.RENDER_SERVICE_ID)
  refuse("това изглежда като production (NODE_ENV=production или Render).");

const { basePrisma, systemDb } = await import("@/server/db/client");
const sys = systemDb();
// Само тестови адреси (@example.com) са позволени: истински потребител = истинска база.
const real = await sys.user.count({ where: { NOT: { email: { endsWith: "@example.com" } } } });
if (real > 0) refuse(`в базата има ${real} потребител(и) с истински имейл.`);
if (await sys.user.findUnique({ where: { email: DEMO_EMAIL } })) {
  console.log("Демо данните вече са заредени. За начало от нулата виж коментара в tools/demo-seed.ts.");
  await basePrisma().$disconnect();
  process.exit(0);
}

const { bootstrapOwner } = await import("@/server/auth/users");
const { totpUri } = await import("@/server/auth/totp");
const owner = await bootstrapOwner({
  email: DEMO_EMAIL,
  name: "Демо",
  accountName: "Демо фирма",
  password: DEMO_PASSWORD,
});
const accountId = owner.account.id;
const ctx = { userId: owner.user.id, accountId, role: "OWNER" as const, companyScope: null };
const company = await sys.company.findFirstOrThrow({ where: { accountId } });

// Основната група: магазин с поръчки от Shopify (синтетични), огледала на FHB и euShipments, изпращания.
const { createStore } = await import("@/server/stores");
const { importShopifyOrder } = await import("@/server/shopify/orders");
const { SYNTHETIC_ORDERS } = await import("@/integrations/shopify/__fixtures__/orders");
const store = await createStore(ctx, {
  companyId: company.id,
  name: "Демо магазин",
  domain: "demo-shop.myshopify.com",
  code: "DM",
  currency: "EUR",
  countries: ["BG", "RO"],
  clientId: "demo-client-id",
  clientSecret: "demo-client-secret-not-real",
});
const seeded = await sys.store.update({ where: { id: store.id }, data: { skuPrefix: "DM-" } });
for (const o of SYNTHETIC_ORDERS) await importShopifyOrder(accountId, seeded, o);
const { seedFhb } = await import("../tests/e2e/seed-fhb");
await seedFhb({ userId: owner.user.id, accountId }, company.id);
const { seedEuShipments } = await import("./e2e-eushipments");
await seedEuShipments(ctx, company.id);
const { seedFulfill } = await import("./e2e-fulfill");
await seedFulfill({ userId: owner.user.id, accountId }, company.id);

// Останалите екрани имат свои тестови групи (същите като в e2e); демо потребителят е OWNER във всяка.
const groups: Array<[string, () => Promise<{ email: string }>]> = [
  ["Преглед", async () => (await import("../tests/e2e/seed-review")).seedReview()],
  ["Линии", async () => (await import("../tests/e2e/seed-lines")).seedLines()],
  ["Ръчен склад", async () => (await import("../tests/e2e/seed-override")).seedOverride()],
  ["Откази", async () => (await import("../tests/e2e/seed-cancel")).seedCancel()],
  ["Наличности", async () => (await import("../tests/e2e/seed-stock")).seedStock()],
  ["Връщания и наложен платеж", async () => (await import("../tests/e2e/seed-returns")).seedReturns()],
  ["Етикети", async () => (await import("../tests/e2e/seed-labels")).seedLabels()],
  ["AI", async () => (await import("../tests/e2e/seed-ai")).seedAi()],
  ["Пратки", async () => (await import("../tests/e2e/seed-shipments")).seedShipments()],
  ["Указател", async () => (await import("../tests/e2e/seed-directory")).seedDirectory()],
  ["Справки", async () => (await import("../tests/e2e/seed-reports")).seedReports()],
  ["Правила и тегла", async () => (await import("../tests/e2e/seed-rules-weights")).seedRulesWeights()],
  ["Магазини", async () => (await import("../tests/e2e/seed-stores-edit")).seedStoresEdit()],
  ["Съмнителни връзки", async () => (await import("../tests/e2e/seed-suspicious")).seedSuspicious()],
  ["Блокирани в склад", async () => (await import("../tests/e2e/seed-stuck")).seedStuck()],
  ["Начало", async () => (await import("../tests/e2e/seed-home")).seedHome()],
];
for (const [label, run] of groups) {
  try {
    const o = await run();
    const m = await sys.membership.findFirstOrThrow({ where: { user: { email: o.email } } });
    await sys.membership.create({ data: { accountId: m.accountId, userId: owner.user.id, role: "OWNER" } });
    console.log(`✓ ${label}`);
  } catch (e) {
    console.warn(`… ${label}: пропуснато (${(e as Error).message.split("\n")[0]})`);
  }
}

// Опашките (pg-boss) — иначе бутоните, които пускат задачи, дават грешка без worker.
const { createBoss, ensureQueues } = await import("@/server/jobs/boss");
const boss = createBoss({ worker: true });
boss.on("error", () => undefined);
await boss.start();
await ensureQueues(boss);
await boss.stop({ graceful: false });
await basePrisma().$disconnect();

console.log(`
Готово. Вход на http://localhost:3000
  Имейл:   ${DEMO_EMAIL}
  Парола:  ${DEMO_PASSWORD}
  2FA:     добави ключа ${owner.totpSecret} в приложение за 2FA (Google Authenticator → + → Въведи ключ)
           или отвори: ${totpUri(owner.totpSecret, DEMO_EMAIL)}
`);
