import type { IconName } from "@/components/icons";
import type { Permission } from "@/server/auth/rbac";

export interface NavItem {
  href: string;
  key: string; // i18n key under "nav"
  icon: IconName;
  permission?: Permission;
}

export interface NavGroup {
  key: "work" | "warehouse" | "money" | "settings";
  items: NavItem[];
}

/** Sidebar per docs/DESIGN.md "Navigation". The last four settings items are additions for phase 0 admin. */
export const NAV_HOME: NavItem = { href: "/", key: "home", icon: "home" };

export const NAV_GROUPS: NavGroup[] = [
  {
    key: "work",
    items: [
      { href: "/orders", key: "orders", icon: "orders" },
      { href: "/orders/missing-stock", key: "missingStock", icon: "box" },
      { href: "/orders/stuck", key: "stuckAtWarehouse", icon: "warehouse" },
      { href: "/shipments", key: "shipments", icon: "truck" },
      { href: "/returns", key: "returns", icon: "returns" },
      { href: "/tickets", key: "tickets", icon: "ticket" },
      { href: "/alerts", key: "alerts", icon: "bell" },
    ],
  },
  {
    key: "warehouse",
    items: [
      { href: "/products", key: "products", icon: "box" },
      {
        href: "/products/to-warehouse",
        key: "toWarehouse",
        icon: "inbound",
        permission: "vendorProducts.write",
      },
      { href: "/inbound", key: "inbound", icon: "inbound" },
      { href: "/manual-shipments", key: "manualShipments", icon: "tag" },
    ],
  },
  {
    key: "money",
    items: [
      { href: "/cod", key: "cod", icon: "cash" },
      { href: "/invoices", key: "invoices", icon: "invoice" },
      { href: "/reports", key: "reports", icon: "chart", permission: "reports.read" },
    ],
  },
  {
    key: "settings",
    items: [
      { href: "/warehouses", key: "warehouses", icon: "warehouse" },
      { href: "/stores", key: "stores", icon: "store" },
      { href: "/routing", key: "routing", icon: "route" },
      { href: "/settings/countries", key: "countries", icon: "pin" },
      { href: "/settings/tracking-links", key: "trackingLinks", icon: "truck" },
      { href: "/settings/warehouse-emails", key: "warehouseEmails", icon: "bell" },
      { href: "/settings/my-stores", key: "myStores", icon: "store" },
      { href: "/settings/stock-sync", key: "stockSync", icon: "box", permission: "inventory.push" },
      { href: "/ai", key: "ai", icon: "sparkle", permission: "ai.read" },
      { href: "/directory", key: "directory", icon: "pin" },
      { href: "/settings/members", key: "members", icon: "users" },
      { href: "/settings/credentials", key: "credentials", icon: "key", permission: "credentials.write" },
      { href: "/settings/api-keys", key: "apiKeys", icon: "key", permission: "credentials.write" },
      { href: "/settings/audit", key: "audit", icon: "log", permission: "audit.read" },
      { href: "/settings/jobs", key: "jobs", icon: "cog", permission: "jobs.admin" },
      { href: "/settings/lines", key: "lines", icon: "box", permission: "lines.manage" },
    ],
  },
];

const ALL_HREFS = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.href));

/** The most specific menu entry wins: /products/to-warehouse lights only "Създаване в склада", not "Продукти". */
export function isActive(pathname: string, href: string) {
  if (href === "/") return pathname === "/";
  const under = (h: string) => pathname === h || pathname.startsWith(`${h}/`);
  if (!under(href)) return false;
  return !ALL_HREFS.some((h) => h !== href && h.length > href.length && h.startsWith(`${href}/`) && under(h));
}
