import { BOT_CANCEL_CAP_MAX, BOT_CANCEL_DEFAULTS, PREPAID_REFUSAL_TELEGRAM_NOTE } from "./bot-cancel";
import { API_RATE_PER_MINUTE, REQUESTS_PER_HOUR } from "./keys";
import { STOCK_BATCH_MAX } from "./stock";

/**
 * OpenAPI 3.1 description of the API (served at /api/v1/openapi.json; no secrets, no data). Read-only except the
 * support bot's auto-cancel (POST /orders/{number}/cancel, owner decision 2026-12-08) and the support inbox's
 * replacement / return requests (POST /requests, owner decision 2026-12-21: a CRM task only).
 */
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
      title: "Fulfillment CRM — support API",
      version: "1.2.0",
      description:
        "Stock and order status for support tools, read-only — the one write is POST /orders/{number}/cancel (the " +
        "support bot's auto-cancel of a not-yet-approved order; scope orders:cancel; off until the owner turns it on; " +
        "never refunds) — and POST /requests (the support inbox files a replacement / return request; scope " +
        "requests:write; it only opens a CRM task for a person). No customer data in any answer. " +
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
      "/orders/{number}/cancel": {
        post: {
          summary: "Auto-cancel a not-yet-approved order the customer asked to cancel (support bot)",
          description:
            "Scope orders:cancel (a key only an OWNER can create); the owner must have turned auto-cancel on in the CRM " +
            "(Настройки → API ключове), with a daily cap per account. The CRM cancels ONLY an order nobody has approved, " +
            "held or worked on yet (statuses before approval, no shipment, no employee action); otherwise 409 " +
            "not_auto_cancellable with the reason and the same `cancel` object GET /orders/{number} returns — then only " +
            "notify a person. On success the order is CANCELLED in the CRM at once; Shopify follows within minutes: " +
            "cancelled WITHOUT a refund (restocked, the customer notified), the ticket link in the staff note and the " +
            "order note, tags cancelled-by-gorgias-bot and human-check-gorgias-ticket. The API NEVER refunds, and a " +
            "order with money received (PREPAID or a partly paid COD order) is never auto-cancelled: 409 reason prepaid with `telegram_note` to paste into Telegram " +
            "verbatim (a person cancels and refunds it). " +
            "Idempotent: repeating the call for an order this bot already cancelled answers 200 with the same body and " +
            "changes nothing. Circuit breaker (owner decision 2026-12-09; limits set by the owner, defaults in " +
            `brackets): an order total above the per-currency limit (${Object.entries(
              BOT_CANCEL_DEFAULTS.maxOrderValue,
            )
              .map(([c, v]) => `${c} ${v}`)
              .join(
                ", ",
              )}; a currency without a limit is not limited) is refused 409 not_auto_cancellable reason ` +
            `high_value (no trip). More than maxPerHour (${BOT_CANCEL_DEFAULTS.maxPerHour}) bot cancels in the last 60 ` +
            `minutes, or more than maxPerCustomerDay (${BOT_CANCEL_DEFAULTS.maxPerCustomerDay}) for the same order ` +
            "e-mail in 24 hours: the call that would go over is refused 409 auto_cancel_tripped AND auto-cancel turns " +
            "itself off; a bot cancel that fails in Shopify turns it off too. While off after a trip every call answers " +
            "409 auto_cancel_tripped (reason hourly_burst | same_customer | shopify_failed) until the owner re-enables it " +
            "in the CRM — only notify a person.",
          parameters: [
            {
              name: "number",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^#?[A-Za-z0-9._/-]{1,40}$" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["email", "ticket_url"],
                  properties: {
                    email: {
                      type: "string",
                      maxLength: 200,
                      description:
                        "The order's e-mail (compared on the server, never returned; a mismatch is a 404).",
                    },
                    ticket_url: {
                      type: "string",
                      format: "uri",
                      maxLength: 300,
                      description:
                        "The Gorgias ticket: an https URL whose host ends with .gorgias.com, no whitespace, backslash, " +
                        "control character, user, password or port, given in its normalised form (URL.href).",
                    },
                    reason: {
                      type: "string",
                      maxLength: 200,
                      description: "Optional; stored in the CRM only, never sent to Shopify.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "202": {
              description: "Cancelled in the CRM now; the Shopify cancel is queued.",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BotCancel" } } },
            },
            "200": {
              description: "Already cancelled by the bot earlier (repeat): the same body, nothing changed.",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BotCancel" } } },
            },
            "400": err("Not a JSON body with email and a Gorgias https ticket_url (≤ 300 characters)."),
            "404": err("No order with this number and e-mail."),
            "409": {
              description:
                "Not cancelled: error auto_cancel_disabled (the owner has not turned it on), auto_cancel_tripped (the " +
                "circuit breaker turned it off — this call or earlier; `reason` hourly_burst | same_customer | " +
                "shopify_failed; until the owner re-enables it) or not_auto_cancellable (with `reason` and `cancel`).",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      error: {
                        type: "string",
                        enum: ["auto_cancel_disabled", "auto_cancel_tripped", "not_auto_cancellable"],
                      },
                      message: { type: "string" },
                      reason: {
                        type: "string",
                        enum: [
                          "already_cancelled",
                          "approved",
                          "on_hold",
                          "employee_working",
                          "has_shipment",
                          "not_shopify",
                          "ambiguous",
                          "prepaid",
                          "high_value",
                          "inbox_request_open",
                          "hourly_burst",
                          "same_customer",
                          "shopify_failed",
                        ],
                        description:
                          "not_auto_cancellable: already_cancelled … prepaid, high_value (the order total is above the " +
                          "owner's limit for its currency), inbox_request_open (an open replacement / return request " +
                          "from POST /requests is on the order). auto_cancel_tripped: hourly_burst, same_customer, " +
                          "shopify_failed.",
                      },
                      telegram_note: {
                        type: ["string", "null"],
                        description: `For any refusal of an order with money received (PREPAID or partly paid; reason prepaid or any other) exactly "${PREPAID_REFUSAL_TELEGRAM_NOTE}" (paste it into Telegram verbatim); else null.`,
                      },
                      cancel: {
                        description:
                          "The GET /orders/{number} `cancel` object of exactly the order refused; null for ambiguous " +
                          "(the number and e-mail fit several orders — none is cancelled).",
                        type: ["object", "null"],
                      },
                    },
                  },
                },
              },
            },
            "429": err(
              `daily_cap_reached (the account's daily limit of bot cancellations, 1–${BOT_CANCEL_CAP_MAX}, in the ` +
                `account's time zone), or rate_limited (more than ${API_RATE_PER_MINUTE} requests/minute; Retry-After).`,
            ),
            "401": common["401"],
            "403": common["403"],
          },
        },
      },
      "/requests": {
        post: {
          summary: "File a customer's replacement or return request as a CRM task (support inbox)",
          description:
            "Scope requests:write. Opens ONE task (WARNING) on the order for a person to review — nothing is sent to " +
            "a warehouse or Shopify, nothing is refunded, the order's status does not change. email is required and " +
            "must match the order's e-mail (compared on the server, case and spaces ignored, never returned): null or " +
            "a mismatch answers 404 like an unknown number. order_number as in Shopify (# optional, exact); a number " +
            "repeated across stores: the most recent order whose e-mail matches. ticket_url: https, host *.gorgias.com, " +
            "in its normalised form. inbox_url: https on the CRM's configured inbox host (must be null when none is " +
            "configured). An open task of the same kind for the order: 409 duplicate with its id and url; once a " +
            `person resolves it, a new request is accepted. Limit: ${REQUESTS_PER_HOUR} calls per key per hour on this ` +
            "endpoint (every call counted), on top of the per-minute limit.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["order_number", "email", "kind", "reason", "ticket_url", "inbox_url", "agent"],
                  properties: {
                    order_number: { type: "string", maxLength: 41 },
                    email: { type: ["string", "null"], maxLength: 200 },
                    kind: { type: "string", enum: ["replacement", "return"] },
                    reason: { type: "string", minLength: 1, maxLength: 1000 },
                    ticket_url: { type: ["string", "null"], maxLength: 500 },
                    inbox_url: { type: ["string", "null"], maxLength: 500 },
                    agent: { type: ["string", "null"], maxLength: 100 },
                  },
                },
              },
            },
          },
          responses: {
            "201": {
              description: "The task is open in the CRM.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["id", "url", "status"],
                    properties: {
                      id: { type: "string" },
                      url: {
                        type: "string",
                        description: "The order's page in the CRM (its open tasks are listed there).",
                      },
                      status: { type: "string", enum: ["pending_review"] },
                    },
                  },
                },
              },
            },
            "400": err("Not a valid body: unknown / missing fields, a bad ticket_url or inbox_url."),
            "404": err("No order with this number and e-mail (also when email is null)."),
            "409": {
              description: "An open request of this kind already exists for the order: its id and url.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      error: { type: "string", enum: ["duplicate"] },
                      message: { type: "string" },
                      id: { type: "string" },
                      url: { type: "string" },
                    },
                  },
                },
              },
            },
            "429": err(
              `More than ${API_RATE_PER_MINUTE} requests per minute, or ${REQUESTS_PER_HOUR} per hour on this endpoint, for this key (see Retry-After).`,
            ),
            "401": common["401"],
            "403": common["403"],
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
        BotCancel: {
          type: "object",
          required: ["status", "shopify", "prepaid", "order_number", "telegram_note"],
          properties: {
            status: { type: "string", enum: ["cancelled_in_crm"] },
            shopify: {
              type: "string",
              enum: ["pending", "done", "dry_run", "not_sent", "failed"],
              description:
                "The Shopify side: pending (queued / waiting for Shopify), done, dry_run (the store only records " +
                "writes — not cancelled in Shopify), not_sent (the store is read-only for the CRM), failed (a person " +
                "cancels it in Shopify; the CRM opened a task).",
            },
            prepaid: {
              type: "boolean",
              description:
                "Always false (a prepaid order is refused with 409 reason prepaid since 2026-12-09); kept for compatibility.",
            },
            order_number: { type: "string" },
            telegram_note: {
              type: ["string", "null"],
              description:
                "Always null on success (a prepaid order is never auto-cancelled — see the 409 reason prepaid); kept for compatibility.",
            },
          },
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
                "Can the order still be stopped before it leaves? GET never cancels (the support bot's own cancel is POST " +
                "/orders/{number}/cancel; bot_cancelled tells it did). not_sent_yet: " +
                "cancelling in Shopify is enough (once the CRM has seen the cancel — cancelled_in_shopify — it never " +
                "sends the order; read the order again after cancelling to confirm). at_warehouse_cancellable: cancel in " +
                "Shopify AND a person cancels it at the warehouse. possible false: being_sent (ask again in a minute), " +
                "unknown (the send result is not known yet — a person checks), warehouse_processing (picked, packed, " +
                "held or a status the CRM does not know), shipped, already_cancelled — the customer refuses the parcel instead.",
              required: [
                "possible",
                "needs_warehouse_cancel",
                "cancelled_in_shopify",
                "reason",
                "bot_cancelled",
              ],
              properties: {
                bot_cancelled: {
                  type: "boolean",
                  description: "The support bot cancelled this order (POST /orders/{number}/cancel).",
                },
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
