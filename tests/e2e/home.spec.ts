import { expect, test, type Page } from "@playwright/test";
import { login } from "./helpers";

/** The big number of a KPI card. */
const num = (page: Page, testId: string) => page.getByTestId(testId).locator(".font-mono").first();

// Synthetic data only (tests/e2e/seed-home.ts): today 3 orders (FHB 1, euShipments 1, 1 waiting for its tag),
// 4 FHB orders 10 days ago.
const HOME_OWNER = {
  email: process.env.E2E_HOME_EMAIL ?? "",
  password: process.env.E2E_HOME_PASSWORD ?? "",
  totp: process.env.E2E_HOME_TOTP ?? "",
};

test("Начало: today, period select in the URL, warehouse scope, chart and its table", async ({ page }) => {
  test.setTimeout(240_000);
  await login(page, HOME_OWNER);

  // Today, every warehouse: the order waiting for its tag counts too.
  await expect(num(page, "today-orders")).toHaveText("3");
  await expect(page.getByTestId("today-orders")).toContainText("от тях: 1 чака таг");
  await expect(num(page, "today-items")).toHaveText("4");
  await expect(num(page, "today-shipments")).toHaveText("2");
  await expect(page.getByTestId("today-cod")).toContainText("EUR");

  // Period: default last 7 days, then last 30 days through the select (URL ?period=).
  await expect(page.getByTestId("home-period")).toHaveValue("last7");
  await expect(num(page, "period-orders")).toHaveText("3");
  await page.getByTestId("home-period").selectOption("last30");
  await expect(page).toHaveURL(/[?&]period=last30/);
  await expect(num(page, "period-orders")).toHaveText("7");
  await expect(num(page, "period-shipments")).toHaveText("6");

  // Chart: three series with legend, SVG with title, table behind the toggle.
  const chart = page.getByTestId("home-chart");
  await expect(chart).toBeVisible();
  await expect(chart.locator("title").first()).toContainText("Товарителници по дни");
  for (const s of ["total", "fhb", "eu"]) await expect(page.getByTestId(`chart-legend-${s}`)).toBeVisible();
  const table = page.getByTestId("home-chart-table");
  await table.getByText("Покажи като таблица").click();
  await expect(table.locator("table")).toBeVisible();
  await expect(table.locator("tbody tr")).toHaveCount(30);
  await expect(table.locator("thead")).toContainText("euShipments");

  // FHB only: the euShipments order and the order not yet at a warehouse drop out; the period stays.
  await page.getByRole("group", { name: /склад/i }).getByRole("button", { name: "FHB" }).click();
  await expect(num(page, "today-orders")).toHaveText("1");
  await expect(page.getByTestId("today-orders")).not.toContainText("чака таг");
  await expect(num(page, "today-items")).toHaveText("2");
  await expect(page).toHaveURL(/[?&]period=last30/);
  await expect(num(page, "period-orders")).toHaveText("5");
  await expect(page.getByTestId("chart-legend-eu")).toHaveCount(0);

  // Back to every warehouse for later runs in the same browser state.
  await page
    .getByRole("group", { name: /склад/i })
    .getByRole("button", { name: /Всички/ })
    .click();
  await expect(num(page, "today-orders")).toHaveText("3");
});
