import type { Role } from "@/generated/prisma/client";

/**
 * Role matrix (SPEC §3). One place that decides who may do what; UI hides what the server would refuse,
 * but the server check (`requirePermission`) is the one that counts.
 */
export const PERMISSIONS = {
  "account.read": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE", "VIEWER"],
  "companies.manage": ["OWNER", "ADMIN"],
  "companies.archive": ["OWNER"],
  "account.settings": ["OWNER", "ADMIN"],
  "members.manage": ["OWNER", "ADMIN"],
  "members.grantOwner": ["OWNER"],
  "credentials.write": ["OWNER", "ADMIN"],
  /**
   * API keys that change something (scope orders:cancel) and the support bot's auto-cancel switch / daily cap
   * (Настройки → API ключове; owner decision 2026-12-08): OWNER only.
   */
  "api.writeKeys": ["OWNER"],
  "stores.manage": ["OWNER", "ADMIN"],
  "stores.raiseMode": ["OWNER"],
  /** Archive, restore or delete a store (Магазини → Архивирай / Възстанови / Изтрий). */
  "stores.archive": ["OWNER"],
  "stores.sync": ["OWNER", "ADMIN", "OPERATOR"],
  "products.match": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  /** "Съмнителни връзки": confirm a link whose names disagree, or unlink it (stock push + order checks). */
  "products.suspicious": ["OWNER", "ADMIN", "OPERATOR"],
  "connections.manage": ["OWNER", "ADMIN"],
  "connections.raiseMode": ["OWNER"],
  "outbox.killSwitch": ["OWNER"],
  "outbox.confirmCanary": ["OWNER", "ADMIN", "OPERATOR"],
  "orders.review": ["OWNER", "ADMIN", "OPERATOR"],
  "orders.fulfill": ["OWNER", "ADMIN", "OPERATOR"],
  "stock.manage": ["OWNER", "ADMIN", "WAREHOUSE"],
  "inbound.manage": ["OWNER", "ADMIN", "WAREHOUSE"],
  "audit.read": ["OWNER", "ADMIN"],
  "jobs.admin": ["OWNER", "ADMIN"],
  /** Create/update products at a warehouse (an FHB product id is permanent). */
  "vendorProducts.write": ["OWNER", "ADMIN"],
  /** Edit or cancel an order at the warehouse while it is still editable there. */
  "orders.cancelAtWarehouse": ["OWNER", "ADMIN", "OPERATOR"],
  /** Queue a read-only refresh of a warehouse mirror (GET calls only). */
  "connections.sync": ["OWNER", "ADMIN", "OPERATOR"],
  /** See the exact vendor payloads in the outbox (they carry customer addresses). */
  "outbox.payloads": ["OWNER", "ADMIN"],
  /** Start an euShipments read-side sync by hand (read calls only). */
  "eushipments.sync": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  "apiWatch.read": ["OWNER", "ADMIN"],
  "apiWatch.manage": ["OWNER", "ADMIN"],
  /** Routing rules (Настройки → Правила за маршрут): view, create, edit, reorder, delete. */
  "routing.manage": ["OWNER", "ADMIN"],
  /** Raw payloads on the order detail (Shopify order JSON, routing JSON, outbox payloads): admin only. */
  "orders.rawPayloads": ["OWNER", "ADMIN"],
  /** The review records list (decisions, diffs of customer data, time spent). */
  "reviews.read": ["OWNER", "ADMIN", "OPERATOR"],
  /** Configure the review reason codes. */
  "reviews.reasonCodes": ["OWNER", "ADMIN"],
  /** Alerts and tasks: assign and resolve with a note (Сигнали и задачи). */
  "alerts.manage": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  /** Product lines: create/rename/archive lines and put companies into them (Настройки → Линии и фирми). */
  "lines.manage": ["OWNER", "ADMIN"],
  /** Master catalogue tool, mapping import and match decisions of a line (Продукти). */
  "lines.catalogue": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  /** "Пренасочи към друг склад" after sending: cancel at the old warehouse, then send from another (P4-09). */
  "orders.reroute": ["OWNER", "ADMIN"],
  /**
   * "Откажи в склада" on the order page: cancel an active shipment at its warehouse from the CRM (irreversible at
   * the vendor). OWNER/ADMIN only — a stricter subset of orders.cancelAtWarehouse (which also covers edits).
   */
  "orders.cancelShipment": ["OWNER", "ADMIN"],
  /** Stock board thresholds (discrepancy threshold, stale hours, run-out days). */
  "stock.settings": ["OWNER", "ADMIN"],
  /** Shopify inventory push: preview, queue a push now, map Shopify locations to warehouses. */
  "inventory.push": ["OWNER", "ADMIN"],
  /** Shopify write that creates inventory levels (inventoryActivate at a mapped location): OWNER only. */
  "inventory.activate": ["OWNER"],
  /** Returns board: mark processed with a note, notify support, load return photos (Връщания). */
  "returns.manage": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  /** COD board and its CSV export (amounts per shipment and company). */
  "cod.read": ["OWNER", "ADMIN", "OPERATOR"],
  /** AI assistant (Настройки → AI асистент): agreement dashboard, suggestions on the order detail. */
  "ai.read": ["OWNER", "ADMIN", "OPERATOR"],
  /** Change AI autonomy (enable shadow mode, promote/demote, thresholds) and the group's AI stop switch. */
  "ai.manage": ["OWNER"],
  /** Confirm or reject the daily audit sample of autopilot approvals. */
  "ai.audit": ["OWNER", "ADMIN", "OPERATOR"],
  /** Accept or reject validator proposals from the weekly rule mining. */
  "ai.rules": ["OWNER", "ADMIN"],
  /** The full prompt/response log (it carries customer data). */
  "ai.log": ["OWNER", "ADMIN"],
  /** Тикети от склада: mark an FHB ticket "прегледан" with a note (P10-02). */
  "tickets.review": ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE"],
  /** Товарителници: the "забавени" threshold (days shipped without delivery) (P10-01). */
  "shipments.settings": ["OWNER", "ADMIN"],
  /** Фактури (P10-05): per-order invoice numbers / PDF links from the FHB order mirror. */
  "invoices.read": ["OWNER", "ADMIN", "OPERATOR"],
  /** Справки (P10-04): aggregate reports and their CSV (COD and review figures, so not for viewers). */
  "reports.read": ["OWNER", "ADMIN", "OPERATOR"],
  /** Настройки → Държави: the group's own phone rules (and local currency) per destination country. */
  "countries.manage": ["OWNER", "ADMIN"],
  /** Master product weight (Продукти, order screen "Въведи тегло"), warehouse suggestions, bulk fill. */
  "products.weight": ["OWNER", "ADMIN", "OPERATOR"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export const ROLES: readonly Role[] = ["OWNER", "ADMIN", "OPERATOR", "WAREHOUSE", "VIEWER"];

export function can(role: Role | null | undefined, permission: Permission): boolean {
  return !!role && (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export class ForbiddenError extends Error {
  constructor(public readonly permission: Permission) {
    super(`Forbidden: missing permission ${permission}`);
    this.name = "ForbiddenError";
  }
}

export function assertCan(role: Role | null | undefined, permission: Permission) {
  if (!can(role, permission)) throw new ForbiddenError(permission);
}

/** Only an OWNER may create or remove another OWNER; nobody can grant above their own role. */
export function canAssignRole(actor: Role, target: Role): boolean {
  if (target === "OWNER") return actor === "OWNER";
  return can(actor, "members.manage");
}
