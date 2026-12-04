import type { z } from "zod";
import * as Eu from "@/integrations/eushipments/schemas";
import * as Joy from "@/integrations/fhb-joy/schemas";
import * as V3 from "@/integrations/fhb-v3/schemas";
import type { SpecVendor } from "./sources";

/**
 * Which vendor endpoints our adapters actually call, and the Zod schema each successful response is parsed
 * with (owner 2026-12-04: a documentation change on an endpoint we never call dropped every warehouse to DRY_RUN).
 * The spec watcher uses this to decide whether a "breaking" spec change really affects us (impact.ts).
 *
 * Paths are relative to the client's base URL; `{}` stands for one path segment we fill in. A call without a
 * `response` schema (DELETE, binary) is still "used": any breaking change on it counts.
 * usage.test.ts scans every adapter client for its calls, so a new call without an entry here fails CI.
 */

export interface EndpointUse {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  response?: z.ZodType;
}

export interface VendorUsage {
  /** Prefix the spec puts before our relative paths (euShipments documents `/api/v1/...`). */
  specPrefix: string;
  endpoints: readonly EndpointUse[];
}

export const ENDPOINT_USAGE: Record<SpecVendor, VendorUsage> = {
  FHB_V3: {
    specPrefix: "",
    endpoints: [
      { method: "POST", path: "/login", response: V3.FhbLoginResponse },
      { method: "GET", path: "/product", response: V3.FhbProductView },
      { method: "GET", path: "/product/all", response: V3.FhbProductPage },
      { method: "POST", path: "/product", response: V3.FhbProductView },
      { method: "PUT", path: "/product", response: V3.FhbProductView },
      { method: "GET", path: "/order", response: V3.FhbOrderView },
      { method: "GET", path: "/order/history", response: V3.FhbOrderPage },
      { method: "POST", path: "/order", response: V3.FhbOrderView },
      { method: "PUT", path: "/order", response: V3.FhbOrderView },
      { method: "DELETE", path: "/order" },
      { method: "GET", path: "/parcel-service", response: V3.FhbParcelServices },
      { method: "GET", path: "/delivery-point/{}", response: V3.FhbDeliveryPoints },
      { method: "GET", path: "/stock/all", response: V3.FhbStockLevels },
      { method: "GET", path: "/stock", response: V3.FhbStockLevel },
      { method: "GET", path: "/stock/movements", response: V3.FhbStockMovementPage },
      { method: "GET", path: "/rma/list", response: V3.FhbRmaPage },
      { method: "GET", path: "/return/list", response: V3.FhbReturnPage },
      { method: "GET", path: "/return/{}", response: V3.FhbReturn },
      { method: "GET", path: "/return/{}/photo/{}" },
      { method: "GET", path: "/cod/list", response: V3.FhbCodPage },
      { method: "GET", path: "/cod", response: V3.FhbCod },
      { method: "GET", path: "/stock-receipt", response: V3.FhbStockReceiptView },
      { method: "POST", path: "/stock-receipt", response: V3.FhbStockReceiptView },
      { method: "PUT", path: "/stock-receipt", response: V3.FhbStockReceiptView },
      { method: "DELETE", path: "/stock-receipt" },
    ],
  },
  FHB_JOY: {
    specPrefix: "",
    endpoints: [
      { method: "POST", path: "/login", response: Joy.JoyLoginResponse },
      { method: "POST", path: "/shipments", response: Joy.JoyShipmentLabel },
      { method: "GET", path: "/shipments", response: Joy.JoyShipmentLabel },
      { method: "DELETE", path: "/shipments" },
      { method: "GET", path: "/shipment", response: Joy.JoyShipmentInfo },
      { method: "GET", path: "/labels", response: Joy.JoyLabels },
      { method: "POST", path: "/packages", response: Joy.JoyHalLink },
      { method: "GET", path: "/packages", response: Joy.JoyPackageInfo },
      { method: "DELETE", path: "/packages" },
      { method: "GET", path: "/delivery-point", response: Joy.JoyDeliveryPoints },
    ],
  },
  EUSHIPMENTS: {
    specPrefix: "/api/v1",
    endpoints: [
      { method: "POST", path: "/fulfilment/create-order", response: Eu.CreateOrderResponse },
      { method: "POST", path: "/fulfilment/create-product", response: Eu.CreateProductResponse },
      { method: "POST", path: "/fulfilment/attach-pdf-files", response: Eu.AttachPdfResponse },
      { method: "POST", path: "/fulfilment/create-request", response: Eu.CreateRequestResponse },
      { method: "POST", path: "/fulfilment/create-transfer", response: Eu.CreateTransferResponse },
      { method: "DELETE", path: "/orders-delete/{}", response: Eu.DeleteOrderResponse },
      // Not in the published collection (found by the vendor's support); kept so the scan test knows it.
      { method: "DELETE", path: "/orders/{}", response: Eu.DeleteOrderResponse },
      { method: "POST", path: "/fulfilment/orders-history", response: Eu.OrdersHistoryResponse },
      { method: "GET", path: "/get-user-companies", response: Eu.UserCompaniesResponse },
      { method: "GET", path: "/couriers/{}", response: Eu.CouriersResponse },
      { method: "POST", path: "/fulfilment/warehouses", response: Eu.WarehousesResponse },
      { method: "GET", path: "/get-countries", response: Eu.CountriesResponse },
      { method: "GET", path: "/get-cities/{}", response: Eu.CitiesResponse },
      { method: "GET", path: "/offices-by-courier/{}", response: Eu.OfficesPageResponse },
      { method: "GET", path: "/get-status/{}", response: Eu.AwbStatusResponse },
      { method: "GET", path: "/fulfilment/get-prod-avails", response: Eu.ProdAvailsResponse },
      { method: "GET", path: "/fulfilment/get-request-status/{}", response: Eu.RequestStatusResponse },
      { method: "POST", path: "/fulfilment/booking-request-status", response: Eu.BookingStatusResponse },
      { method: "GET", path: "/check-cod-by-order/{}", response: Eu.CodInfo.nullable() },
      { method: "GET", path: "/fulfilment/get-products", response: Eu.GetProductsResponse },
    ],
  },
};

const segments = (path: string) => path.split("?")[0]!.split("/").filter(Boolean);

/** A spec key without the vendor's path prefix: the collection's layout changed, so we cannot tell what it is. */
export const PREFIX_MISMATCH = "prefix_mismatch" as const;

/**
 * The endpoint we call that a normalised spec key ("GET /x/{id}" or "GET /api/v1/x [Name]") is about: undefined
 * when we do not call it, PREFIX_MISMATCH when the key cannot be placed (treated as affecting us).
 */
export function usedEndpoint(
  vendor: SpecVendor,
  specKey: string,
): EndpointUse | typeof PREFIX_MISMATCH | undefined {
  const m = /^([A-Z]+) (\S+)/.exec(specKey);
  if (!m) return PREFIX_MISMATCH;
  const [, method, rawPath] = m;
  const usage = ENDPOINT_USAGE[vendor];
  let path = rawPath!;
  if (usage.specPrefix) {
    if (!path.startsWith(`${usage.specPrefix}/`)) return PREFIX_MISMATCH;
    path = path.slice(usage.specPrefix.length);
  }
  const spec = segments(path);
  return usage.endpoints.find((e) => {
    if (e.method !== method) return false;
    const ours = segments(e.path);
    if (ours.length !== spec.length) return false;
    // Our `{}` matches anything; a spec placeholder only matches our `{}`.
    return ours.every((s, i) => s === "{}" || (s === spec[i] && !/^\{.*\}$/.test(s)));
  });
}
