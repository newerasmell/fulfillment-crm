/**
 * The reference euShipments knows a shipment by. Normally our externalId (what create-order sent as
 * awb.referenceNumber); when someone renamed the order in the euShipments cabinet, an OWNER / ADMIN records the new
 * one as Fulfillment.vendorReference ("Номерът в склада е сменен", owner approval 2026-12-14).
 *
 * Every call that addresses an EXISTING order by reference (orders-history polling and matching, check-cod-by-order,
 * DELETE /orders-delete/{ref} and its read-back) uses this. externalId itself, idempotency keys, the outbox and
 * create-order never change: a recorded reference never causes a resend.
 */
export function effectiveReference(f: { externalId: string; vendorReference?: string | null }): string {
  return f.vendorReference ?? f.externalId;
}

/** For task titles / bodies: „M-1009 · в склада: X“ when the warehouse uses another reference, else „M-1009“. */
export function referenceLabel(f: { externalId: string; vendorReference?: string | null }): string {
  return f.vendorReference ? `${f.externalId} · в склада: ${f.vendorReference}` : f.externalId;
}

/**
 * Statuses in which euShipments has the order (ACCEPTED or later): the only ones whose warehouse reference can be
 * recorded. Before (QUEUED / SUBMITTING …) the vendor may not have it yet; SUBMIT_FAILED / CANCELLED / UNKNOWN: it is
 * not there or not known to be.
 */
export const VENDOR_REFERENCE_STATUSES: ReadonlySet<string> = new Set([
  "ACCEPTED",
  "PROCESSING",
  "SHIPPED",
  "DELIVERED",
  "COD_PAID",
  "RETURNING",
  "RETURN_RECEIVED",
  "EXCEPTION",
  "ON_HOLD",
  "BLOCKED",
]);

/** Where „Номерът в склада е сменен“ applies: euShipments shipments the warehouse has (ACCEPTED or later). */
export function vendorReferenceEditable(f: { connectionType: string; status: string }): boolean {
  return f.connectionType === "EUSHIPMENTS" && VENDOR_REFERENCE_STATUSES.has(f.status);
}

/**
 * Shipments whose reference no longer stands for an order at euShipments (never created there, or cancelled): their
 * warehouse reference is ignored by the clash checks (create-order, the poller), so it never blocks anything.
 */
export const RELEASED_REFERENCE_STATUSES = ["CANCELLED", "SUBMIT_FAILED"] as const;

/** A recorded warehouse reference that may only be cleared (the shipment is no longer editable): „Върни …“ only. */
export function vendorReferenceClearOnly(f: {
  connectionType: string;
  status: string;
  vendorReference: string | null;
}): boolean {
  return f.connectionType === "EUSHIPMENTS" && !!f.vendorReference && !vendorReferenceEditable(f);
}
