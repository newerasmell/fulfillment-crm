import { describe, expect, it } from "vitest";
import type { SpecChange } from "./diff";
import { assessImpact } from "./impact";

const breaking = (c: Omit<SpecChange, "severity">): SpecChange => ({ severity: "breaking", ...c });
const verdict = (vendor: Parameters<typeof assessImpact>[0], c: SpecChange) => {
  const r = assessImpact(vendor, [c]);
  return r.blocking.length ? "blocking" : r.tolerated[0]!.reason;
};

describe("spec change impact (what really affects our integration)", () => {
  it("an endpoint we never call does not affect us", () => {
    expect(verdict("FHB_V3", breaking({ kind: "endpoint_removed", endpoint: "GET /product/archive" }))).toBe(
      "not_used",
    );
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "field_removed",
          endpoint: "POST /api/v1/createAWB [Shipment_Creation_Web_Service]",
        }),
      ),
    ).toBe("not_used");
  });

  it("a removed or deprecated endpoint we call, and anything we send, affect us", () => {
    expect(verdict("FHB_V3", breaking({ kind: "endpoint_removed", endpoint: "GET /order/history" }))).toBe(
      "blocking",
    );
    expect(verdict("FHB_V3", breaking({ kind: "endpoint_deprecated", endpoint: "POST /order" }))).toBe(
      "blocking",
    );
    expect(
      verdict(
        "FHB_V3",
        breaking({
          kind: "field_added",
          endpoint: "POST /order",
          side: "request",
          field: "body:new_required",
        }),
      ),
    ).toBe("blocking");
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "field_added",
          endpoint: "POST /api/v1/fulfilment/create-order [Order_Creation_Web_Service]",
          side: "request",
          field: "body:x",
        }),
      ),
    ).toBe("blocking");
  });

  it("matches path placeholders both ways (spec {name}, Postman {} or a literal example id)", () => {
    const nullable = {
      side: "response" as const,
      kind: "type_changed" as const,
      before: "string",
      after: "string|null",
    };
    expect(
      verdict(
        "FHB_V3",
        breaking({ ...nullable, endpoint: "GET /delivery-point/{deliveryService}", field: "200:[].city" }),
      ),
    ).toBe("schema_accepts");
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "endpoint_removed",
          endpoint: "DELETE /api/v1/orders-delete/SAMPLE-1 [Order_Deletion_Web_Service]",
        }),
      ),
    ).toBe("blocking");
  });

  it("error responses and documented error codes do not affect us", () => {
    expect(
      verdict(
        "FHB_V3",
        breaking({
          kind: "type_changed",
          endpoint: "POST /order",
          side: "response",
          field: "400:message",
          before: "string",
          after: "integer",
        }),
      ),
    ).toBe("error_response");
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "enum_added",
          endpoint: "GET /api/v1/fulfilment/get-products [Product_List_Web_Service]",
          side: "response",
          field: "codes:Example",
          after: ["403"],
        }),
      ),
    ).toBe("error_response");
  });

  it("a 2xx field our schema does not read does not affect us", () => {
    expect(
      verdict(
        "FHB_V3",
        breaking({
          kind: "field_removed",
          endpoint: "GET /order",
          side: "response",
          field: "200:not_a_field_we_read",
        }),
      ),
    ).toBe("not_read");
  });

  it("a 2xx field we read: a type change is tried against our schema — accepted is fine, rejected affects us", () => {
    const login = { endpoint: "POST /login", side: "response" as const, kind: "type_changed" as const };
    // token is a required string: may now be null / a number → affects us.
    expect(
      verdict("FHB_V3", breaking({ ...login, field: "200:token", before: "string", after: "string|null" })),
    ).toBe("blocking");
    expect(
      verdict("FHB_V3", breaking({ ...login, field: "200:token", before: "string", after: "integer" })),
    ).toBe("blocking");
    // expiration is optional + nullable: may now be null → no effect.
    expect(
      verdict(
        "FHB_V3",
        breaking({ ...login, field: "200:expiration", before: "string", after: "string|null" }),
      ),
    ).toBe("schema_accepts");
  });

  it("a field we read that was removed, became optional or gained an enum value affects us, however lenient our schema", () => {
    const cod = { endpoint: "GET /cod", side: "response" as const };
    expect(verdict("FHB_V3", breaking({ ...cod, kind: "field_removed", field: "200:cod" }))).toBe("blocking");
    expect(
      verdict(
        "FHB_V3",
        breaking({ ...cod, kind: "required_changed", field: "200:cod", before: true, after: false }),
      ),
    ).toBe("blocking");
    expect(
      verdict(
        "FHB_V3",
        breaking({ endpoint: "GET /order", side: "response", kind: "field_removed", field: "200:status" }),
      ),
    ).toBe("blocking");
    expect(
      verdict(
        "FHB_V3",
        breaking({
          endpoint: "GET /order",
          side: "response",
          kind: "enum_added",
          field: "200:status",
          after: ["lost"],
        }),
      ),
    ).toBe("blocking");
  });

  it("never trusts a coerce schema with null, nor types it cannot sample (oneOf, any)", () => {
    const page = { endpoint: "GET /cod/list", side: "response" as const, kind: "type_changed" as const };
    // z.coerce.number() turns null into 0: a null total would end paging after page 1.
    expect(
      verdict("FHB_V3", breaking({ ...page, field: "200:total", before: "integer", after: "integer|null" })),
    ).toBe("blocking");
    const status = { endpoint: "GET /order", side: "response" as const, kind: "type_changed" as const };
    expect(
      verdict(
        "FHB_V3",
        breaking({ ...status, field: "200:status", before: "string", after: "integer/string" }),
      ),
    ).toBe("blocking");
    expect(
      verdict("FHB_V3", breaking({ ...status, field: "200:status", before: "string", after: "any" })),
    ).toBe("blocking");
    expect(
      verdict("FHB_V3", breaking({ ...status, field: "200:status", before: "string", after: "string uuid" })),
    ).toBe("blocking");
  });

  it("fields inside an object PHP may send as [] (objOrEmpty) are placed, not blocked", () => {
    const o = { endpoint: "GET /order", side: "response" as const, kind: "type_changed" as const };
    expect(
      verdict(
        "FHB_V3",
        breaking({ ...o, field: "200:recipient.address.city", before: "string", after: "string|null" }),
      ),
    ).toBe("schema_accepts");
    expect(
      verdict("FHB_V3", breaking({ ...o, kind: "field_removed", field: "200:recipient.address.city" })),
    ).toBe("blocking");
  });

  it("a path our schema cannot place (map values, array on an object) affects us", () => {
    const o = { endpoint: "GET /order", side: "response" as const, kind: "field_removed" as const };
    expect(verdict("FHB_V3", breaking({ ...o, field: "200:recipient{}.x" }))).toBe("blocking");
    expect(verdict("FHB_V3", breaking({ ...o, field: "200:status[].x" }))).toBe("blocking");
  });

  it("a status our code branches on (404 = not created, 409, 400) affects us; other error statuses do not", () => {
    const ord = { endpoint: "GET /order", side: "response" as const };
    expect(verdict("FHB_V3", breaking({ ...ord, kind: "field_removed", field: "404" }))).toBe("blocking");
    expect(verdict("FHB_V3", breaking({ ...ord, kind: "field_removed", field: "503" }))).toBe(
      "error_response",
    );
    expect(verdict("FHB_V3", breaking({ ...ord, kind: "field_removed", field: "404:message" }))).toBe(
      "error_response",
    );
    const codes = {
      endpoint: "POST /api/v1/fulfilment/create-transfer [Transfer_Creation_Web_Service]",
      side: "response" as const,
      kind: "enum_added" as const,
      field: "codes:Example",
    };
    expect(verdict("EUSHIPMENTS", breaking({ ...codes, after: ["409"] }))).toBe("blocking");
    expect(verdict("EUSHIPMENTS", breaking({ ...codes, after: ["201"] }))).toBe("blocking");
    expect(verdict("EUSHIPMENTS", breaking({ ...codes, after: ["403", "503"] }))).toBe("error_response");
    // A handled code dropped from the table (the diff marks codes removals breaking).
    expect(verdict("EUSHIPMENTS", breaking({ ...codes, kind: "enum_removed", before: ["409"] }))).toBe(
      "blocking",
    );
  });

  it("euShipments: enum tables and request changes on an endpoint we call affect us; a path without /api/v1 too", () => {
    const ep = "GET /api/v1/get-status/{} [Shipment_Status_Web_Service]";
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "enum_added",
          endpoint: ep,
          side: "response",
          field: "enum:Statuses",
          after: ["9=New"],
        }),
      ),
    ).toBe("blocking");
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({ kind: "type_changed", endpoint: ep, side: "request", field: "param:awb" }),
      ),
    ).toBe("blocking");
    expect(
      verdict("EUSHIPMENTS", breaking({ kind: "endpoint_removed", endpoint: "GET /v2/get-status/{} [X]" })),
    ).toBe("blocking");
  });

  it("euShipments: a removed documented field matters only when our schema names it", () => {
    const ep = "GET /api/v1/fulfilment/get-products [Product_List_Web_Service]";
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({ kind: "field_removed", endpoint: ep, side: "response", field: "field:NAME" }),
      ),
    ).toBe("blocking");
    expect(
      verdict(
        "EUSHIPMENTS",
        breaking({
          kind: "field_removed",
          endpoint: ep,
          side: "response",
          field: "field:noSuchFieldAnywhere",
        }),
      ),
    ).toBe("not_read");
  });

  it("non-breaking changes are not assessed", () => {
    const r = assessImpact("FHB_V3", [{ kind: "endpoint_added", severity: "additive", endpoint: "GET /x" }]);
    expect(r).toEqual({ blocking: [], tolerated: [] });
  });
});
