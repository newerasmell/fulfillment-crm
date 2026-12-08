import { expect, test } from "@playwright/test";
import { login } from "./helpers";

const PAGES: [string, string][] = [
  ["/", "Начало"],
  ["/orders", "Поръчки"],
  ["/shipments", "Товарителници"],
  ["/returns", "Връщания"],
  ["/tickets", "Тикети от склада"],
  ["/products", "Продукти и наличности"],
  ["/inbound", "Приемане на стока"],
  ["/manual-shipments", "Ръчни пратки и етикети"],
  ["/cod", "Наложен платеж"],
  ["/invoices", "Фактури"],
  ["/reports", "Справки"],
  ["/warehouses", "Складове и връзки"],
  ["/stores", "Магазини"],
  ["/routing", "Правила за маршрут"],
  ["/settings/countries", "Държави"],
  ["/ai", "AI асистент"],
  ["/directory", "Офиси, PUDO, потребители"],
  ["/settings/members", "Фирми и потребители"],
  ["/settings/credentials", "Ключове за достъп"],
  ["/settings/audit", "Одит лог"],
  ["/settings/jobs", "Системни задачи"],
];

test("every menu entry opens its page; key screens are captured", async ({ page }) => {
  await login(page);
  const nav = page.getByRole("navigation", { name: "Основна навигация" });
  for (const [href, title] of PAGES) {
    await page.goto(href);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(nav.getByRole("link", { name: title, exact: true })).toHaveAttribute("aria-current", "page");
  }
  for (const [href, name] of [
    ["/", "home"],
    ["/orders", "orders-empty"],
    ["/settings/members", "members"],
    ["/settings/audit", "audit"],
  ] as const) {
    await page.goto(href);
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: `docs/screens/p0-${name}.png`, fullPage: true });
  }
});

test("header: warehouse scope, create menu, Ctrl K search, language switch", async ({ page }) => {
  await login(page);
  const scope = page.getByRole("group", { name: "Склад" });
  const saved = page.waitForResponse((r) => r.request().method() === "POST"); // server action sets the cookie
  await scope.getByRole("button", { name: "FHB" }).click();
  await expect(scope.getByRole("button", { name: "FHB" })).toHaveAttribute("aria-pressed", "true");
  await saved;
  await page.reload();
  await expect(
    page.getByRole("group", { name: "Склад" }).getByRole("button", { name: "FHB" }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Създай" }).click();
  await expect(page.getByRole("menuitem", { name: /Ръчна пратка/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Търсене" })).toBeVisible();
  await page.getByRole("button", { name: "Затвори" }).click();

  await page.getByRole("button", { name: "Профил и език" }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Home");
  await page.getByRole("button", { name: "Profile and language" }).click();
  await page.getByRole("menuitemradio", { name: "Български" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Начало");
});

test("on a phone the menu is a drawer behind ☰", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/orders");
  const nav = page.getByRole("navigation", { name: "Основна навигация" });
  const menu = page.getByRole("button", { name: "Отвори менюто" });
  await expect(nav).toBeHidden();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await menu.click();
  await expect(nav).toBeVisible();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Затвори менюто" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await expect(menu).toBeFocused();
  await menu.click();
  await nav.getByRole("link", { name: "Начало", exact: true }).click();
  await expect(page).toHaveURL("/");
  await expect(nav).toBeHidden();
  // The page starts right under the header and nothing scrolls sideways.
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
});

test("profile menu: dark theme and the previous look are per browser and survive a reload", async ({
  page,
  context,
}) => {
  await login(page);
  const html = page.locator("html");
  const menu = page.getByRole("button", { name: "Профил и език" });
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect(html).toHaveAttribute("data-ui", "new");
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Тъмна" }).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Стар" }).click();
  await expect(html).toHaveAttribute("data-ui", "classic");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(html).toHaveAttribute("data-ui", "classic");
  // "Според системата" follows the operating system, resolved before the page paints.
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Нов" }).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await menu.click();
  await page.getByRole("menuitemradio", { name: "Според системата" }).click();
  await expect(html).toHaveAttribute("data-theme", "dark"); // at once, and still after the refresh
  await page.waitForLoadState("networkidle");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  // Back to the defaults for the tests after this one (the session cookie stays).
  for (const name of ["ui-theme", "ui-style"]) await context.clearCookies({ name });
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect(html).toHaveAttribute("data-ui", "new");
});

test("the sidebar collapses to an icon rail and the choice survives a reload", async ({ page, context }) => {
  await login(page);
  const nav = page.getByRole("navigation", { name: "Основна навигация" });
  await page.getByRole("button", { name: "Свий менюто" }).click();
  await expect(nav).toHaveAttribute("data-collapsed", "true");
  // Names are hidden, the links stay (named by their title tooltip).
  await expect(nav.getByText("Поръчки", { exact: true })).toBeHidden();
  await expect(nav.getByRole("link", { name: "Поръчки", exact: true })).toBeVisible();
  await page.reload();
  await expect(nav).toHaveAttribute("data-collapsed", "true");
  await page.getByRole("button", { name: "Разгъни менюто" }).click();
  await expect(nav).not.toHaveAttribute("data-collapsed");
  await expect(nav.getByText("Поръчки", { exact: true })).toBeVisible();
  // On a phone a collapsed choice changes nothing: the drawer shows the names.
  await page.getByRole("button", { name: "Свий менюто" }).click();
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Отвори менюто" }).click();
  await expect(nav.getByText("Поръчки", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Разгъни менюто" })).toBeHidden();
  await context.clearCookies({ name: "ui-nav" });
});
