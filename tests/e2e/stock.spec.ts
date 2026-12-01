import { expect, test } from "@playwright/test";
import { login } from "./helpers";

// Synthetic data only (tests/e2e/seed-stock.ts): group "Тест група Склад" with an FHB and an euShipments warehouse
// (both DRY_RUN), four master products and store "Магазин С" with push DRY_RUN. Nothing reaches a vendor or Shopify:
// the web app only writes CRM rows and queues jobs (no worker runs during e2e).
const STOCK_OWNER = {
  email: process.env.E2E_STOCK_EMAIL ?? "",
  password: process.env.E2E_STOCK_PASSWORD ?? "",
  totp: process.env.E2E_STOCK_TOTP ?? "",
};

test("stock board, inbound from picker + upload, Shopify inventory preview and dry-run push", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await login(page, STOCK_OWNER);

  // Продукти и наличности: per master, columns per warehouse and store, quick filters with counts.
  await page.goto("/products/stock");
  await expect(page.getByRole("heading", { name: "Продукти и наличности", level: 1 })).toBeVisible();
  const table = page.getByRole("table", { name: "Наличности по продукт" });
  await expect(table.getByRole("columnheader", { name: /FHB Склад С/ })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: /euShipments Склад С/ })).toBeVisible();
  // „Общо в складовете“: units per company and warehouse at a glance.
  await expect(page.getByText("Общо в складовете")).toBeVisible();
  await expect(page.getByTestId("stock-totals-all")).toContainText(/Всичко: [\d\s ]+ бр\./);
  await expect(page.getByTestId("stock-totals-company").first()).toContainText("бр.");
  await expect(table.getByRole("columnheader", { name: "Shopify · SC" })).toBeVisible();
  // Testers under the original.
  const skus = await table
    .locator("tbody tr")
    .evaluateAll((rows) => rows.map((r) => r.getAttribute("data-testid")?.replace("stock-row-", "")));
  expect(skus).toEqual(["STK-FAST", "STK-ORIG", "STK-TEST", "STK-ZERO"]);
  const orig = page.getByTestId("stock-row-STK-ORIG");
  await expect(orig).toContainText("10"); // FHB sellable = min(free 10, physical 12)
  await expect(orig).toContainText("разминаване"); // Shopify 50 vs 15 sellable
  await expect(page.getByTestId("stock-row-STK-TEST")).toContainText("TESTER");

  const filters = page.getByRole("list", { name: "Бързи филтри" });
  await filters.getByRole("link", { name: /Тестери/ }).click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.getByTestId("stock-row-STK-TEST")).toBeVisible();
  await filters.getByRole("link", { name: /Разминаване със Shopify/ }).click();
  await expect(page.getByTestId("stock-row-STK-ORIG")).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await filters.getByRole("link", { name: /Свършват до 7 дни/ }).click();
  await expect(page.getByTestId("stock-row-STK-FAST")).toBeVisible();
  await expect(page.getByTestId("stock-row-STK-FAST")).toContainText("Свършва до");
  await filters.getByRole("link", { name: /Нулева/ }).click();
  await expect(page.getByTestId("stock-row-STK-ZERO")).toBeVisible();

  // Search by a warehouse code, open the right panel.
  await page.goto("/products/stock?q=RSK-STK-ORIG");
  await page.getByRole("link", { name: "Синтетичен парфюм 50 мл", exact: true }).click();
  const panel = page.getByTestId("stock-panel");
  await expect(panel).toContainText("RSK-STK-ORIG");
  await expect(panel).toContainText("EU-STK-ORIG");
  await expect(panel).toContainText("0000000000031");
  await expect(panel).toContainText("Склад FHB");
  await expect(panel).toContainText("+12");

  // Tabs: movements and notifications (with the threshold settings).
  const views = page.getByRole("navigation", { name: "Изгледи на наличностите" });
  await views.getByRole("link", { name: /Движения/ }).click();
  await expect(page.getByRole("cell", { name: "IN-E2E-0001" })).toBeVisible();
  await views.getByRole("link", { name: /Известия/ }).click();
  const settings = page.getByRole("form", { name: "Прагове" });
  await settings.getByLabel("Допустимо разминаване със Shopify (бр.)").fill("3");
  await settings.getByRole("button", { name: "Запази" }).click();
  await expect(settings.getByRole("status")).toHaveText("Запазено");

  // Приемане на стока → FHB receipt from the picker and an uploaded CSV.
  await page.goto("/inbound");
  await expect(page.getByRole("heading", { name: "Приемане на стока", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "+ Нова доставка" }).click();
  await page.waitForLoadState("networkidle");
  const form = page.getByRole("form", { name: "Нова доставка" });
  await form
    .getByRole("combobox", { name: "Склад", exact: true })
    .selectOption({ label: "FHB Склад С · FHB · DRY_RUN" });
  await form.getByLabel("Име на доставката").fill("Доставка e2e");
  await form.getByLabel("Добави продукт").fill("STK-ORIG");
  await form.getByRole("list", { name: "Намерени продукти" }).getByRole("button", { name: "Добави" }).click();
  await form.getByLabel("Количество за STK-ORIG").fill("5");
  await form.getByLabel("Файл с редове").setInputFiles({
    name: "lines.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("SKU;Количество\nRSK-STK-ZERO;3\nNOPE-1;1\n"),
  });
  await form.getByRole("button", { name: "Зареди редовете" }).click();
  await expect(form.getByRole("status")).toContainText("Добавени редове: 1 · с проблем: 1");
  await expect(form).toContainText("няма такъв продукт в линията");
  await expect(form.getByLabel("Количество за STK-ZERO")).toHaveValue("3");
  await form.getByRole("button", { name: "Създай приемане в FHB" }).click();
  await expect(page).toHaveURL(/\/inbound\/[a-z0-9]+$/);
  await expect(page.getByTestId("inbound-status")).toContainText("Чака изпращане");
  await expect(page.getByTestId("inbound-line-STK-ORIG")).toContainText("5");
  await expect(page.getByTestId("inbound-line-STK-ZERO")).toContainText("3");
  await expect(page.getByText("fhb.stockReceipt.create")).toBeVisible();

  // euShipments booking: the warehouse is required; the same form submitted twice is one booking.
  await page.goto("/inbound/new");
  await page.waitForLoadState("networkidle");
  await form
    .getByRole("combobox", { name: "Склад", exact: true })
    .selectOption({ label: "euShipments Склад С · euShipments · DRY_RUN" });
  await form.getByLabel("Име на доставката").fill("Booking e2e");
  await form.getByRole("combobox", { name: "Склад на euShipments" }).selectOption({ label: "Склад София" });
  await form.getByLabel("Добави продукт").fill("STK-ORIG");
  await form.getByRole("list", { name: "Намерени продукти" }).getByRole("button", { name: "Добави" }).click();
  await form.getByRole("button", { name: "Създай заявка за приемане" }).click();
  await expect(page).toHaveURL(/\/inbound\/[a-z0-9]+$/);
  await expect(page.getByText("eushipments.createRequest")).toBeVisible();
  await page.goto("/inbound?tab=all");
  await expect(page.locator("tbody tr")).toHaveCount(2);

  // „Моите магазини“: the member picks the stores they work with; the orders list starts filtered to them.
  await page.goto("/settings/my-stores");
  const myStores = page.getByRole("form", { name: "Моите магазини" });
  await myStores.getByRole("checkbox", { name: "Магазин С" }).check();
  await myStores.getByRole("button", { name: "Запази" }).click();
  await expect(myStores.getByRole("status")).toContainText("Запазено: 1 магазина.");
  await page.goto("/orders?tab=all");
  // The filter (owner request 2026-11-25): one choice, applied at once — „Моите магазини“ by default, „Всички
  // магазини“, or one store (only its orders).
  await expect(page.getByTestId("store-filter")).toContainText("Моите магазини (1)");
  await page.getByTestId("store-filter").click();
  const menu = page.getByRole("group", { name: "Магазини" });
  await menu.getByRole("button", { name: "Всички магазини" }).click();
  await expect(page).toHaveURL(/store=all/);
  await expect(page.getByTestId("store-filter")).toContainText("Всички магазини");
  await page.getByTestId("store-filter").click();
  await page.getByTestId("store-filter-mine").getByRole("button", { name: "Магазин С" }).click();
  await expect(page).toHaveURL(/store=c[a-z0-9]+/);
  await expect(page.getByTestId("store-filter")).toContainText("Магазин С");
  await expect(page.getByRole("link", { name: "#S-7001" })).toBeVisible();
  // Opening the order and going back keeps the choice (one store, not widened or turned into a list).
  await page.getByRole("link", { name: "#S-7001" }).click();
  await page.locator('a[href^="/orders?tab="]').filter({ hasText: "Поръчки" }).first().click();
  await expect(page).toHaveURL(/store=c[a-z0-9]+/);
  await expect(page.getByTestId("store-filter")).toContainText("Магазин С");
  // Back to the member's stores (no store in the URL), and the tab links keep the choice.
  await page.getByTestId("store-filter").click();
  await menu.getByRole("button", { name: "Моите магазини (1)" }).click();
  await expect(page).not.toHaveURL(/store=/);
  // A search never silently stays in one tab: the order is found and the tab it is in is named (owner 2026-11-25).
  await page.goto("/orders?q=S-7001");
  const elsewhere = page.getByTestId("search-other-tabs");
  await expect(elsewhere).toContainText("Намерена в:");
  await elsewhere.getByRole("link", { name: /Всички \(1\)/ }).click();
  await expect(page.getByRole("link", { name: "#S-7001" })).toBeVisible();

  // „Поръчки“: pull the stores' orders now (the scheduled read-only pull; this group's store has no credentials).
  await page.goto("/orders");
  await page.getByRole("button", { name: "Изтегли поръчките сега" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Няма свързани магазини за изтегляне." }),
  ).toBeVisible();

  // A product created in the warehouse's own cabinet (no master yet) is found and added as a master in one click.
  await page.goto("/inbound/new");
  await page.waitForLoadState("networkidle");
  await form
    .getByRole("combobox", { name: "Склад", exact: true })
    .selectOption({ label: "euShipments Склад Л · euShipments · DRY_RUN" });
  await form.getByLabel("Добави продукт").fill("NEWCAB");
  const notYet = form.getByRole("list", { name: "Продукти в склада без основен продукт" });
  await expect(notYet).toContainText("Синтетичен нов продукт от кабинета");
  await expect(notYet).toContainText("Синтетичен втори продукт от кабинета");
  // All of them in one click.
  await form.getByRole("button", { name: "Добави всички (2)" }).click();
  await expect(form.getByTestId("inbound-unlinked")).toBeHidden();
  await expect(form).toContainText("STK-NEWCAB-1");
  await expect(form).toContainText("STK-NEWCAB-2");
  // Now a master product: found as one.
  await form.getByLabel("Добави продукт").fill("STK-NEWCAB");
  await expect(form.getByRole("list", { name: "Намерени продукти" })).toContainText("Синтетичен нов продукт");

  // Магазин → Наличности към Shopify: location mapping, preview (sellable − buffer), dry-run push queued.
  await page.goto("/stores");
  await page.getByRole("link", { name: "Магазин С" }).first().click();
  await page.getByRole("link", { name: "Наличности към Shopify" }).click();
  await expect(page.getByTestId("push-mode")).toContainText("Пробно");
  const preview = page.getByRole("table", { name: "Преглед (пробно)" });
  // FHB sellable of STK-ORIG is 10, buffer 1 → 9 (Shopify has 50).
  await expect(preview.getByTestId("push-line-SC-STK-ORIG")).toContainText("9");
  await expect(preview.getByTestId("push-line-SC-STK-ORIG")).toContainText("-41");
  await page.getByRole("button", { name: /Пробно изпращане/ }).click();
  await expect(page.getByText("Изпращането е в опашката.")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("push-history-item").first()).toContainText("Чака");

  // Second location (euShipments): nothing stocked there in Shopify → hint in "Пропуснати" + activation (DRY_RUN).
  await expect(page.getByTestId("not-stocked-hints")).toContainText("Склад EU: 3 не се водят в локацията");
  const activate = page.getByRole("form", { name: "Активиране на продуктите в Склад EU" });
  await activate.getByRole("button", { name: "Активирай продуктите в тази локация (3)" }).click();
  await expect(activate).toContainText("Пробно: ще се запишат 3 заявки inventoryActivate");
  await activate.getByRole("button", { name: "Потвърди (3)" }).click();
  await expect(activate.getByText("Активирането е в опашката.")).toBeVisible();
  await page.reload();
  const job = page.getByTestId("activation-item").first();
  await expect(job).toContainText("Склад EU");
  await expect(job).toContainText("3 продукта");
  await expect(job.getByTestId("activation-request")).toContainText("inventoryActivate");
  await expect(job.getByTestId("activation-request")).toContainText("gid://shopify/InventoryItem/8801");
  await expect(job.getByTestId("activation-request")).toContainText("gid://shopify/Location/9903");
  await expect(job.getByTestId("activation-request")).not.toContainText("available");
  // A second click while the job is open queues nothing new.
  await activate.getByRole("button", { name: "Активирай продуктите в тази локация (3)" }).click();
  await activate.getByRole("button", { name: "Потвърди (3)" }).click();
  await expect(activate.getByText("Вече има активиране в процес за тази локация")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("activation-item")).toHaveCount(1);
  await page.screenshot({ path: "docs/screens/p5-inventory-activate.png", fullPage: true });

  // Read-only API for the support bot (owner request 2026-12-01): a key is created here, shown once, and reads stock.
  await page.goto("/settings/api-keys");
  const create = page.getByRole("form", { name: "Създай ключ" });
  await create.getByRole("textbox", { name: "Име" }).fill("Synthetic bot");
  await create.getByRole("button", { name: "Създай ключ" }).click();
  const apiKey = (await page.getByTestId("api-key-value").textContent())!.trim();
  expect(apiKey).toMatch(/^crm_ro_/);
  await page.reload();
  await expect(page.getByTestId("api-key-value")).toHaveCount(0); // never shown again
  await expect(page.getByTestId("api-key-row").filter({ hasText: "Synthetic bot" })).toBeVisible();
  const ok = await page.request.get("/api/v1/stock?sku=STK-FAST", {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  expect(ok.status()).toBe(200);
  const body = (await ok.json()) as {
    items: { sku: string; on_hand: number; available: number; restock_status: string }[];
  };
  expect(body.items[0]).toMatchObject({ sku: "STK-FAST", restock_status: "in_stock" });
  expect(body.items[0]!.available).toBeGreaterThan(0);
  expect((await page.request.get("/api/v1/stock?sku=STK-FAST")).status()).toBe(401);
  // Revoked: stops at once.
  await page
    .getByTestId("api-key-row")
    .filter({ hasText: "Synthetic bot" })
    .getByRole("button", { name: "Отнеми" })
    .click();
  await page.getByRole("button", { name: "Да, отнеми" }).click();
  await expect(page.getByTestId("api-key-row").filter({ hasText: "Synthetic bot" })).toContainText("Отнет");
  const revoked = await page.request.get("/api/v1/stock?sku=STK-FAST", { headers: { "x-api-key": apiKey } });
  expect(revoked.status()).toBe(401);
  expect((await page.request.get("/api/v1/openapi.json")).status()).toBe(200);
});
