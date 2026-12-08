import { API_RATE_PER_MINUTE } from "./keys";
import { STOCK_BATCH_MAX } from "./stock";

/** OpenAPI 3.1 description of the read-only API (served at /api/v1/openapi.json; no secrets, no data). */
export function openApiDocument(baseUrl: string) {
  const err = (description: string) => ({
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  });
  const common = {
    "401": err("Missing, unknown or revoked API key."),
    "403": err("The key does not have this scope."),
    "429": err(`More than ${API_RATE_PER_MINUTE} requests per minute for this key (see Retry-After).`),
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "Fulfillment CRM — read-only API",
      version: "1.0.0",
      description:
        "Read-only stock and order status for support tools. Nothing is written. No customer data in any answer. " +
        `Auth: "Authorization: Bearer <key>" or "X-API-Key: <key>". Limit: ${API_RATE_PER_MINUTE} requests/minute per key.`,
    },
    servers: [{ url: `${baseUrl}/api/v1` }],
    security: [{ bearer: [] }, { apiKey: [] }],
    paths: {
      "/stock": {
        get: {
          summary: "Stock of a product: by SKU, barcode or name",
          description:
            "Exactly one of sku / barcode / q. sku matches our SKU and the Shopify variant SKU of any store (with or " +
            "without the store's SKU prefix). barcode matches our EANs, the Shopify variant barcode and the warehouse EAN. " +
            "q: every word must appear in the name or SKU (max 20 results).",
          parameters: [
            { name: "sku", in: "query", schema: { type: "string", maxLength: 100 } },
            { name: "barcode", in: "query", schema: { type: "string", maxLength: 60 } },
            { name: "q", in: "query", schema: { type: "string", minLength: 2, maxLength: 100 } },
          ],
          responses: {
            "200": {
              description: "Matching products",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      items: { type: "array", items: { $ref: "#/components/schemas/StockItem" } },
                    },
                  },
                },
              },
            },
            "400": err("Not exactly one of sku / barcode / q."),
            "404": err("No product matches."),
            ...common,
          },
        },
      },
      "/stock/batch": {
        post: {
          summary: `Stock of up to ${STOCK_BATCH_MAX} SKUs at once`,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["skus"],
                  properties: {
                    skus: {
                      type: "array",
                      minItems: 1,
                      maxItems: STOCK_BATCH_MAX,
                      items: { type: "string" },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "One entry per requested SKU (found or not)",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      items: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            requested: { type: "string" },
                            found: { type: "boolean" },
                            items: { type: "array", items: { $ref: "#/components/schemas/StockItem" } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": err("Not a JSON body with 1–50 SKUs."),
            ...common,
          },
        },
      },
      "/orders/{number}": {
        get: {
          summary: "Order status by its Shopify number (e.g. 1-GR10578, HR2808)",
          parameters: [
            {
              name: "number",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^#?[A-Za-z0-9-]{1,40}$" },
            },
            {
              name: "email",
              in: "query",
              description:
                "Optional check: the order's e-mail (compared, never returned; a mismatch is a 404).",
              schema: { type: "string" },
            },
            {
              name: "zip",
              in: "query",
              description:
                "Optional check: the delivery postcode (compared, never returned; a mismatch is a 404).",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "The order (the most recent one when a number repeats)",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
            },
            "404": err("No order with this number."),
            ...common,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer" },
        apiKey: { type: "apiKey", in: "header", name: "X-API-Key" },
      },
      schemas: {
        Error: {
          type: "object",
          properties: { error: { type: "string" }, message: { type: "string" } },
        },
        StockItem: {
          type: "object",
          properties: {
            sku: { type: "string" },
            barcode: { type: ["string", "null"] },
            name: { type: "string" },
            brand: {
              type: ["string", "null"],
              description:
                "The product's brand, else its original's (a tester), else the account's brand its name starts with.",
            },
            brand_inferred: {
              type: "boolean",
              description:
                "true when `brand` was guessed from the name (not set on the product or its original).",
            },
            size_ml: { type: ["number", "null"], description: "From the product name (e.g. '100 ml')." },
            type: { type: ["string", "null"], description: "EDP, EDT, PARFUM, EXTRAIT, ELIXIR, EDC …" },
            is_tester: { type: "boolean", description: "Marked a tester, or the name says TESTER / ТЕСТЕР." },
            on_hand: { type: "integer", description: "Physically at the warehouses (their last report)." },
            reserved: {
              type: "integer",
              description:
                "What is there but may not be sold = on_hand − available: held for orders, blocked units, units the warehouse holds.",
            },
            available: {
              type: "integer",
              description: "Free to sell = min(warehouse free, on_hand − reserved), never below 0.",
            },
            incoming: {
              type: "array",
              description: "Open deliveries to a warehouse (still expected); eta null when not known.",
              items: {
                type: "object",
                properties: { qty: { type: "integer" }, eta: { type: ["string", "null"], format: "date" } },
              },
            },
            restock_status: {
              type: "string",
              enum: ["in_stock", "expected", "not_expected", "discontinued"],
              description:
                "discontinued = archived in the CRM; in_stock = available > 0; expected = a delivery is on its way; " +
                "not_expected = none available and no delivery known.",
            },
            warehouses: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  on_hand: { type: "integer" },
                  reserved: { type: "integer" },
                  available: { type: "integer" },
                  updated_at: { type: ["string", "null"], format: "date-time" },
                },
              },
            },
            shopify_skus: {
              type: "array",
              items: { type: "string" },
              description: "Linked Shopify variant SKUs.",
            },
            updated_at: {
              type: ["string", "null"],
              format: "date-time",
              description: "Newest warehouse stock report behind these numbers.",
            },
          },
        },
        Order: {
          type: "object",
          properties: {
            order_number: { type: "string" },
            status: {
              type: "string",
              enum: [
                "processing",
                "awaiting_stock",
                "at_warehouse",
                "packing",
                "shipped",
                "delivered",
                "returning",
                "returned",
                "cancelled",
                "on_hold",
              ],
            },
            store: { type: ["string", "null"] },
            placed_at: { type: "string", format: "date-time" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  sku: { type: ["string", "null"] },
                  name: { type: "string" },
                  qty: { type: "integer" },
                  allocation: {
                    type: "string",
                    enum: [
                      "reserved",
                      "awaiting_stock",
                      "picked",
                      "shipped",
                      "cancelled",
                      "on_hold",
                      "unknown",
                    ],
                  },
                  expected_ship_date: {
                    type: ["string", "null"],
                    format: "date",
                    description: "Always null for now: no warehouse gives a date before dispatch.",
                  },
                },
              },
            },
            shipments: {
              type: "array",
              items: {
                type: "object",
                required: ["source", "status", "tracking_numbers"],
                properties: {
                  source: {
                    type: "string",
                    enum: ["warehouse", "shopify"],
                    description: "shopify = shipped outside the CRM (Shopify's own fulfillment).",
                  },
                  warehouse: { type: ["string", "null"] },
                  status: {
                    type: "string",
                    enum: [
                      "at_warehouse",
                      "packing",
                      "shipped",
                      "delivered",
                      "returning",
                      "returned",
                      "on_hold",
                    ],
                  },
                  carrier: { type: ["string", "null"] },
                  tracking_numbers: { type: "array", items: { type: "string" } },
                  shipped_at: { type: ["string", "null"], format: "date-time" },
                  delivered_at: { type: ["string", "null"], format: "date-time" },
                  warehouse_status_raw: {
                    type: ["string", "null"],
                    description:
                      "The warehouse's own status, as it reports it (FHB e.g. 'pending', euShipments e.g. 'Awaiting pickup'); " +
                      "null before the warehouse has reported one. Shopify parcels: null.",
                  },
                  warehouse_status_at: {
                    type: ["string", "null"],
                    format: "date-time",
                    description:
                      "Since when the parcel has had that status (its first report of it); null when not known.",
                  },
                  warehouse_cancellable: {
                    type: "boolean",
                    description:
                      "The parcel can still be stopped: queued in the CRM and its create-order never sent, or at the " +
                      "warehouse while it allows a cancel (FHB 'pending'; euShipments before pickup).",
                  },
                },
              },
            },
            cancel: {
              type: "object",
              description:
                "Can the order still be stopped before it leaves? Read-only — the API never cancels. not_sent_yet: " +
                "cancelling in Shopify is enough (once the CRM has seen the cancel — cancelled_in_shopify — it never " +
                "sends the order; read the order again after cancelling to confirm). at_warehouse_cancellable: cancel in " +
                "Shopify AND a person cancels it at the warehouse. possible false: being_sent (ask again in a minute), " +
                "unknown (the send result is not known yet — a person checks), warehouse_processing (picked, packed, " +
                "held or a status the CRM does not know), shipped, already_cancelled — the customer refuses the parcel instead.",
              required: ["possible", "needs_warehouse_cancel", "cancelled_in_shopify", "reason"],
              properties: {
                possible: { type: "boolean" },
                needs_warehouse_cancel: { type: "boolean" },
                cancelled_in_shopify: {
                  type: "boolean",
                  description:
                    "The CRM has seen the order cancelled in Shopify (usually within a minute of it).",
                },
                reason: {
                  type: "string",
                  enum: [
                    "not_sent_yet",
                    "at_warehouse_cancellable",
                    "being_sent",
                    "unknown",
                    "warehouse_processing",
                    "shipped",
                    "already_cancelled",
                  ],
                },
              },
            },
            verified: {
              type: "boolean",
              description:
                "true when email was sent and matched; tracking numbers are only given then (zip alone never unlocks them).",
            },
            other_orders_with_this_number: { type: "integer" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
      },
    },
  };
}
