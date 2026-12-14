# Integration notes — read this before touching any adapter

This file is the curated, opinionated layer on top of the full vendor references in this folder
(`fhb-kika-v3.md`, `fhb-joy.md`, `eushipments.md`, plus the untouched originals in `raw/`).
The full references are the source of truth for field names and types. This file is the source of truth
for **how we use them**, the traps, and the mapping from our CRM model to each vendor.

Specs captured: 2026-10-28. FHB v3 changelog last entry 2026-07-29. euShipments booking v1.1 (Oct 2026),
status list "current as of July 2026".

---

## 0. Systems at a glance

| | FHB Kika API v3 (fulfillment) | FHB Joy API (labels only) | euShipments (inout.bg) |
|---|---|---|---|
| What it is | Full fulfillment: products, orders, stock, receipts, returns, COD | Label printing on FHB carrier contracts for parcels we pack ourselves | Fulfillment + courier AWBs + bookings + transfers |
| Prod base | `https://api.fhb.sk/v3` | `https://system.fhb.sk/api/joy` | `https://api1.inout.bg/api/v1` |
| Test option | **Not used** (we run production only; a sandbox exists at `api-dev.fhb.sk/v3`). **No test flag in production** — every write is real | None — every label is real (can be rejected while `printed`) | Production accepts **`testMode: true`** ("applies only to the production environment") — our validation pass, see §6 |
| Auth | `POST /login {app_id, secret}` → token; send `X-Authentication-Simple: base64(token)`; token expires (`expiration` in response) | `POST /login {appId, secret}` (camelCase!) → token valid 6h; same header, base64 | Static `Authorization: Bearer <token>` issued by euShipments |
| Creds from | ZOE: https://zoe2.fhb.sk | ZOE: https://zoe2.fhb.sk/api | Requested from euShipments support |
| Field style | snake_case | camelCase (and `psc` vs `zip` inconsistency) | camelCase in requests, UPPER_CASE in many responses |
| Push events | Yes: per-order `notification` URLs + per-product `notify_url` for stock | Yes: `_embedded.notifyLinks` | **No webhooks** — must poll |
| Error shape | `400 {message, violations: {"field.path": [{code, message}]}}`; `401 {message}`; `404 {message}` | `{status:"error", message, id:<field>}`; 405 = id in wrong place; 409 = exists / wrong state | `{error, code, message?}` with HTTP 400/401/404/409/422/500/503; text errors. **Some calls return per-item errors inside HTTP 200** (orders-history, COD) — always inspect each item |

---

## 1. Universal rules for all three adapters

1. **Idempotency first.** Every outbound create uses a deterministic external id derived from our record
   (never random). Before any retry after a timeout/5xx, READ BACK by that id
   (FHB `GET /order?id=`, Joy `GET /shipment?id=`, euShipments `orders-history` by `refNum`). Only re-send if
   the read-back proves the order does not exist. A duplicate shipment is the worst failure mode.
2. **Outbox pattern.** Writes go through a `outbound_requests` table (payload, attempt, response, status).
   The worker sends; the UI never calls vendors directly. Every request/response is stored (PII-redacted copy
   retained per retention policy) for audit and for the AI learning loop.
3. **Validate locally before sending** using the per-vendor validators in section 5. A vendor 400 should
   be rare; when it happens, map it to the exact UI field (FHB gives dotted paths like `recipient.address.zip`).
4. **Token handling.** Cache FHB/Joy tokens per credential set until `expiration - 5 min`; on any 401
   re-login once and retry once.
5. **Unknown enum values never crash.** Store the raw status string/ID, map through a table, default to
   `UNKNOWN` and raise an alert so the mapping gets extended (FHB already returns statuses that are not in
   its documented list — see 2.4).
6. **Null means JSON null.** euShipments explicitly rejects the string `"null"`. Never stringify nulls.
7. **Respect page sizes:** FHB product/all 250, order/history 100, rma/list 100, stock/movements 500;
   euShipments orders-history 1–100 refs per call; Joy labels max 100 ids.
8. **No rate limits are documented by any vendor.** Default to max 4 concurrent requests per credential set,
   exponential backoff on 429/5xx, jitter. Make it configurable.

---

## 2. FHB Kika API v3

### 2.1 Identifiers (critical)
- `product.id` — our pairing key, immutable, unique. Avoid `#`, `&`, `%`. Our convention: Shopify variant SKU
  with the connection's prefix (FHB account currently uses an **`R` prefix** on the store SKU, e.g. `RSK…`).
  Prefix rule is configured per fulfillment connection, never hard-coded.
- `product.ean` — **FHB may correct it to the real EAN on the box. Never overwrite FHB's EAN from Shopify.**
  The same product can arrive with different EANs per batch, so EAN is never a join key. Send EAN only on
  create; on update, omit `ean` unless a human explicitly edits it in the CRM.
- `order.id` — unique per FHB account. Several Shopify stores share one FHB account, so the id must include a
  store code: `{STORECODE}-{shopify order number}` (e.g. `PZA-10234`). Store codes are unique per FHB account.
- `order.variable_symbol` — **required, unique, digits only, max 10 chars.** Shopify order numbers collide
  across stores, so allocate from a per-FHB-connection numeric sequence and store it on our order.
- `order.uid` — FHB internal id, returned on create; store it.

### 2.2 Products
- `POST /product` create, `PUT /product?id=` update (send `new_id` to rename), `GET /product?id=`,
  `GET /product/all?page=` (250/page), `GET /product/archive?id=` (archives; 204).
- `name` max 150, `photo` URL max 255, `notify_url` max 255.
- Bundles/sets: `type: "multi"` with `items[{id, quantity}]`. Components must be existing, active, single.
  Promote single→multi via PUT is allowed; **multi→single is not** (`DEMOTE_NOT_SUPPORTED`).
- `customs_information {hs_code, country_of_origin, purchase_price}` — fill for non-EU flows.
- Stock fields on product: `stock_quantity` (physical) and `free_quantity` (what remains after open orders).
  **Use `free_quantity` as sellable stock.** `/stock/all` only returns `quantity` (physical).
- Stock push: set `notify_url` on every product to
  `https://<crm>/api/webhooks/fhb/{connectionId}/stock/{signedToken}` (Next.js API route, hence `/api`). Body: `{id, type(in|out), qty,
  stockQuantity, reason, serialNumbers[]}`; reason codes `1` manual, `2` sent order, `3` receipt,
  `4` returned order, `5` cancelled order. No signature is documented → the secret lives in the URL path;
  validate it and still treat payload as a hint (re-read `GET /product?id=` before trusting numbers).

### 2.3 Orders
- `POST /order` body essentials: `id`, `variable_symbol`, `recipient.address{name, street, city, zip,
  province?, country(ISO-2)}`, `recipient.contact{email ≤50, phone ≤20 international}`, `items[{id, quantity≥1}]`.
- Options: `parcel_service` (code from `GET /parcel-service`), `delivery_point` (+ `delivery_point_parameters`
  when the service requires them), `cod`, `value` (insurance), `sender`, `validate`, `note` ≤250,
  `invoice` (PDF URL), `invoice_number`, `invoice_date`, `print_delivery_note`, `print_sscc`,
  `invoice_detail` (customs, non-EU), `notification{confirmed, sent, delivered, returned, ticket_created,
  ticket_updated, ticket_closed}`.
- **COD must be in the destination country's local currency** (CZ→CZK, HU→HUF, PL→PLN, RO→RON, HR/SK/SI/BG/GR→EUR).
  Keep the country→currency table in the database, not in code. If the Shopify order currency differs from the destination's currency,
  convert with a stored daily rate, round per country rules, and show the conversion to the operator.
  Same for `value`.
- **Always send `validate: true`** so FHB refuses undeliverable addresses at import instead of later.
- Email > 50 chars: block in pre-flight (FHB will reject). Phone: normalise to E.164 (`+…`), ≤20.
- `PUT /order?id=` and `DELETE /order?id=` work **only while status is pending**. PUT replaces the line set
  (kept lines keep their reservation, omitted lines are removed).
- CRM "Откажи в склада" (order page, OWNER/ADMIN) queues `DELETE /order?id=` through the outbox only while the raw
  status is `pending`; success (or a read-back `GET /order` that no longer finds it) → shipment CANCELLED and the
  order BLOCKED (resend with a new `-N` id or cancel the order). A 4xx refusal leaves the shipment and opens a task.
- PUT "rewrites order with that ID … parameters are the same as for the POST method" (raw spec): the body is
  the POST body **without** `id`, `validate` and `invoice_number` (those three are not in the PUT schema).
  Because it is a rewrite, every update must re-send what the order was created with — `parcel_service`,
  `delivery_point`, `note` — or FHB drops them (a pick-up-point order would ship to the home address). The
  CRM defaults them from the shipment (`Fulfillment.carrier` / `deliveryPoint`, the last queued body's note).
- Free stock on an update: FHB's `free_quantity` already has this order's own reservation taken off, so the
  update pre-flight credits back the shipment's own quantities (only against snapshots taken after the order
  reached FHB).
- Update idempotency: one outbox key per change (`fhb.order.update:{id}:r{n}`, same for products and stock
  receipts). The same body as the latest revision reuses it (double click = one request); anything else is a
  new revision, so A→B→A sends A again instead of silently matching the first, already-sent A.
- `PUT /order/invoice?id=` customs only, allowed in raw statuses `new`, `imported`, `b2b_new`, `packed`.
- `POST /order/files` attach files (e.g. invoice PDF).
- Response bodies are **not wrapped**: the `response` key in the rendered reference is only the example's
  name; the body is the object itself.
- `GET /order?id=` answering 404 for an unknown id is **not documented** (only 200/401 are). The client treats a
  404 there as "absent" (read-back before a retry); any other error still throws, and a failed read-back
  makes the request UNCERTAIN.
- `GET /order?id=` or `?tracking=` full detail incl. `tracking_numbers`, `tracking_links`, `tracking_events`,
  `packages[]`, `package_returns[]`, `proof_of_delivery`, `created_at/shipped_at/delivered_at/returned_at`,
  `return_type` (`return|claim|write_off`), `sscc`, `packing_packages`.
- `GET /order/history?from&to&status&page` 100/page — the reconciliation sweep.
- Order webhooks: put signed URLs in `notification.*` on create:
  `https://<crm>/api/webhooks/fhb/{connectionId}/order/{fulfillmentId}/{event}/{signedToken}` (≤255 chars).
  The shipment id is in the path (and in the HMAC scope) because the payload format is not documented: the
  URL itself must say which order to re-read. On any call, re-read `GET /order?id=` and update from that. Do
  not parse the body as truth.
- Rounding (owner decision 2026-11-11; CZK added 2026-11-24 after FHB refused 2185,10 CZK with
  `INVALID_COD_VALUE_ERROR`): a COD in a whole-unit currency (HUF, CZK) is rounded half-up to the whole
  unit before it is sent (`collectableCod`, src/lib/cod-rounding.ts) — FHB v3 create/update, euShipments, FHB Joy
  manual labels — and the COD board expects that amount back. Other currencies go out with 2 decimals. A
  fractional HUF that still reaches a validator was not rounded and is a soft finding (`fhb.cod.fractional`). No rate table / conversion display exists yet: a COD in another currency is blocked
  unless a local-currency amount is stored on the order.

- `tracking_events` (order reads: date, message, event_code, carrier_event_code; the codes are not documented) are
  stored as carrier events (src/server/fhb/courier.ts). FHB's status stays `sent` while the carrier returns a parcel:
  a return to the sender is recognised from the carrier's text (several languages, tested) and only opens a task.

### 2.4 Status mapping (documented vs observed — handle both)
Documented: `pending, confirmed, sent, delivered, rejected` (+ `returned` accepted as history filter).
Seen in responses/other endpoints: `imported, new, b2b_new, packed`.

Edit (`PUT /order`) and cancel (`DELETE /order`) are documented as allowed **only in `pending`**
(otherwise 400 `NOT_UPDATABLE_ORDER_ERROR`). Do not assume `new`/`imported`/`b2b_new` are editable: offer
Edit/Cancel in the UI only when raw status is `pending`, and treat a 400 on the attempt as "locked".

| FHB raw | CRM fulfillment status |
|---|---|
| pending | ACCEPTED (editable/cancellable) |
| new, imported, b2b_new | ACCEPTED (treat as locked until proven otherwise) |
| confirmed, packed | PROCESSING (locked) |
| sent | SHIPPED |
| delivered | DELIVERED |
| returned (or `returned_at` not null) | RETURN_RECEIVED |
| rejected | BLOCKED + alert/task (needs operator) |
| anything else | UNKNOWN + alert |

`CrmOrderStatus` has no RETURNED or REJECTED value. `returned_at` is the date the shipment came back from the
carrier (RMA = back at the warehouse), which is SPEC §6.5's RETURN_RECEIVED; a rejected order is a vendor-side
problem that needs an operator, which is BLOCKED plus an operator task.

### 2.5 Stock, inbound, returns, COD, carriers
- `GET /stock/all`, `GET /stock?id=`, `GET /stock/history/{date}`, `GET /stock/movements?product&receipt&reason&from&to&page` (500/page).
- Inbound = **stock receipt**: `POST /stock-receipt {id ≤255, name ≤50, delivery_service?, tracking_code?,
  expected_date?, is_bianco?, items[{id, quantity}]}`; response gives `received` per line. PUT (modify) and
  DELETE are both allowed only while status is `created`.
- Returns from carrier (undelivered/refused, not storno): `GET /rma/list?from&to&page` (filter is on return
  date, sort is on order creation date).
- Local depot returns (paid extra service — may return nothing): `GET /return/list`, `GET /return/{uid}`,
  photos via `GET /return/{uid}/photo/{photoId}`.
- COD: `GET /cod?id=`, `GET /cod/list?status` with `waiting | received | paid`.
- Carriers: `GET /parcel-service` → `[{code, name}]`. PUDO: `GET /delivery-point/{code}?country=`;
  **`country` is mandatory for `gls_eu_pudo` and `dpd_eu_pudo`**; 404 means "none in that country".
  **Open question (P10-03):** the reference says only "`delivery_point`: string — Delivery point code"
  for orders, while `GET /delivery-point` returns both `id: integer` and `external_code: string`. It does
  not say which one `delivery_point` expects. Until FHB confirms, the /directory screen shows both, labelled
  `id` / `external_code` with equal prominence, and does not present either one as the value to paste.
- Default couriers per country (business choice, quality over cost): HU→GLS, CZ→PPL, PL→InPost,
  SI→DPD, HR→DPD; other countries use FHB recommendation once confirmed. Store as editable routing rules;
  resolve names to real codes from `/parcel-service` at runtime, never hard-code codes.

---

### 2.x Observed in production (2026-11-02, P2-09)
- `GET /order/history`, `GET /rma/list` and `GET /cod/list` list orders with **`id: null`** when the order was
  created outside an integration (e.g. by hand in ZOE). `uid` is always present. Mirrors key such orders as
  `uid:{uid}`; CRM shipments always have our id, so they never collide.
- `GET /stock/movements` sends `page` as a **string**; `page`/`total` are coerced to numbers on every list.

- 2026-11-03: an order **cancelled by hand in ZOE** comes back (order list / history) with its `id` renamed to
  `{our id}#STORNO#{6 random chars}` and status `rejected` (e.g. `1-TST2849#STORNO#TJX6KD`). Not documented. We match
  it to our shipment by the part before `#STORNO#` (or FHB's `uid`), mark the shipment `CANCELLED`, move the order
  to BLOCKED and open one CRITICAL task (`fhb_order_cancelled_in_zoe`): a person resends (new id `-2`) or cancels in
  Shopify. ZOE sends no notification for a cancel: the CRM learns it at the 30-min FHB sync (or "Пусни" → orders).
- 2026-11-13: a CRM `DELETE /order?id=` (cancel or reroute) of such an order answers 400 `violations.id:
  NOT_EXISTING_ORDER_ERROR` (the id was renamed). The adapter then scans `GET /order/history?status=rejected` (90
  days by creation date, ≤ 20 pages / 2 min) for `{id}#STORNO#…`: found → the delete is done (shipment CANCELLED, a
  reroute completes); not found, or the lookup fails → the refusal as before (press again later).
- 2026-11-24: FHB also cancels an order it will not ship (a ticket: "not able to send the order with COD to Cyprus")
  by moving it to the carrier `STORNO OBJEDNAVKY` — the status stays `sent`, the id is unchanged. Not documented.
  Before delivery (pending / new / imported / confirmed / packed / sent) the CRM treats it as cancelled in ZOE: shipment `CANCELLED`, order
  `EXCEPTION` (only that may follow SHIPPED; a person cancels or reroutes), one `fhb_order_cancelled_in_zoe` task. The
  30-min sync applies it although status and tracking did not change. A tracking already reported to Shopify on the
  earlier "sent" stays there (the task tells the person to act in Shopify).
- FHB does not ship COD to Cyprus (ticket 2026-11-20): route CY COD orders elsewhere.

## 3. FHB Joy API (label printing / manual parcels)

Use for **manual shipments we pack ourselves** (replacements, samples, B2B parcels) using FHB's carrier
contracts. Separate base URL, separate auth call, camelCase.

- `POST /login {appId, secret}` → token 6h.
- **Id placement rule:** POST → `id` in JSON body (sending `?id=` gives 405). GET/PUT/DELETE → `id`
  (or `ids`, `parcelService`) in the query string (omitting gives 405).
- Synchronous: `POST /shipments` creates + returns `packages[{id, tracking}]` and `label` (base64 PDF).
  Required: `id, parcelService, name(≥3), street(≥3), city(≥2), zip(3–12), country, email(≤50),
  phone(6–20 intl), variableSymbol, numberOfPackages`. Optional: `province`, `cod` (local currency!), `weight[]`
  (length must equal numberOfPackages), `deliveryPoint`, `labelOrientation P|L`, `sender`, `senderName`,
  `note` (no maximum in the reference for /shipments; the CRM applies 250 — **CRM limit, not from the
  reference**, mirrored from `/packages`), `invoiceDetail` (customs), `_embedded.notifyLinks[{confirmed,sent,delivered,returned}]`.
  `variableSymbol` must be numeric ≤10 for `posta_expres`.
- Asynchronous: `POST /packages` — note **`psc` (3–10)** instead of `zip`, `id` ≤30, name 3–100,
  street 3–255, city 2–50, `variableSymbol` ≤40, `note` ≤250. **`parcelService` is optional and silently
  defaults to `joy`** — always send it explicitly. `numberOfPackages` optional (default 1).
  `PUT /packages?id=` and `DELETE /packages?id=` only in `imported` state. Read-back: `GET /packages?id=`.
  Labels via `GET /labels?id=` or `?ids=a,b,c` (≤100, A6 PDF).
- Reprint: `GET /shipments?id=` — **not possible > 5 days after creation**.
- Cancel: `DELETE /shipments?id=` only in `printed` state (409 otherwise).
- Info: `GET /shipment?id=` → status `pending|confirmed|sent|delivered|returned|rejected|undefined`,
  tracking numbers/links/events (`_embedded` may be `[]` when empty — handle array-vs-object).
- 409 on create = id already exists → read back, never auto-retry with a new id.
- Packing lists: `POST/GET/DELETE /packing-list`, `POST/DELETE /packing-list-item` (handover manifests).
- As built (P7-01, `src/integrations/fhb-joy`): the outbox uses the synchronous `POST /shipments` only (packages
  are in the client, unused; packing lists and anonymization are not built). Joy has **no endpoint listing the
  parcel services enabled for an account**: their codes (and the pick-up-point-only ones) are entered on the
  FHB_JOY connection. No test flag → DRY_RUN only records; labels leave in CANARY/LIVE. Every real create first
  reads `GET /shipment?id=` (found → recovered, label re-fetched by reprint). The label PDF is stored in the CRM
  (`ShipmentLabel`), never in the outbox row. Status `rejected` → CANCELLED (voided label); tracking is polled
  (`GET /shipment`, every 30 min) — `notifyLinks` are not sent yet.

---

## 4. euShipments (inout.bg)

### 4.1 Account structure
- One API token can see several **companies**: `GET /get-user-companies` → `ID` = `companyId`/`senderId`.
  Store the mapping CRM account → euShipments companyId (one per legal entity).
- `GET /couriers/{companyId}`, `POST /fulfilment/warehouses`, `GET /get-countries`, cities, offices.
- Many calls require **`testMode`** in the body. Always send it explicitly (`0`/`false` in prod).

### 4.2 Products
- `POST /fulfilment/create-product {testMode, companyId, product{name ≤200, barcode ≤50, refNumber ≤100,
  description? ≤500, length, width, height (0.1–999 cm), weight (0.01–999 kg)}}` — the four dimension
  fields are **required flat fields**; keep them on our Product master and block creation when missing.
- `refNumber` is the join key used in orders and bookings; **must be unique within the company** (422 if it
  exists). Use the connection's SKU prefix rule (e.g. a company whose SKUs carry a country prefix such as `SK-`).
- **`barcode` must be unique across the whole euShipments system** (422 "This barcode is not unique for our
  system"). The same perfume EAN under two of our companies (e.g. two client companies at euShipments) will collide, and
  in rare cases a collision creates the product without a barcode. Handling: try the known EAN; on the
  uniqueness error, ask the operator (offer an internal barcode such as the prefixed SKU) — never retry
  blindly. After creation, read back via `get-products` and check the barcode actually stored.
- `GET /fulfilment/get-products?companyId=` → `[{ID, NAME, DESCRIPTION, LENGTH_ITEM, WIDTH, HEIGHT, WEIGHT,
  REFERENCE_NUMBER}]` (503 = no access to that company).
  The mirror keeps WEIGHT in `VendorProduct.raw.weight`; the CRM reads it as kg (the unit of create-product
  `weight`) and offers it as a suggestion for the master weight (Product.weightGrams), never applied silently.

### 4.3 Orders (fulfilment)
- `POST /fulfilment/create-order`. **An order is accepted only if stock is available in the warehouse**
  (spec). Our pre-flight must check `get-prod-avails` (a snapshot with `AVAIL_DATE`; show its age and
  warn when older than the configured threshold). Note: the observed "blocked orders" in status
  *Information received* / *Insufficient data* are our operational reading of the problem, not something
  the spec describes — treat long stays in those statuses as alerts (see 4.5).
- Required: `testMode`, `senderId`, `waybillAvailableDate` (today … +9 days), `recipient.name ≤100`,
  `recipient.phoneNumber`, `recipient.streetName` (unless `officeId`/`officeCode`), and either `cityId` or
  `countryIsoCode` (uppercase) + `cityName`, plus `zipCode` unless `region` is sent (`region` required for
  Romania), `awb{parcels, envelopes (may be 0), totalWeight ≥0.01, referenceNumber ≤100}`.
- **`awb.referenceNumber` uniqueness is NOT enforced by the API** — the spec only says it must be unique
  "to avoid duplicate shipments". We enforce it: unique constraint in our DB, and before any (re)submit
  call `orders-history` with that refNum. A missing order comes back inside HTTP 200 as an item with
  `error: "Not found order…"`, `errorCode: 404` — that (and only that) means "safe to send".
  **Observed 2026-11-12:** an order sitting in *Information received* in the cabinet was answered
  "Not found order" by orders-history for hours. So "not found" is NOT proof of absence: the pre-send check
  still refuses only a found reference, but "not found" never cancels a shipment, and after an unclear send it is
  never taken as "absent" (see read-back). Open question to euShipments.
  Use the same `{STORECODE}-{number}` as everywhere.
- Office delivery: `recipient.officeId` = `ID` from `GET /offices-by-courier/{courierId}` (streetName then optional;
  we send null). `COURIER_OFFICE_ID` is the courier's own office id. Speedy checkout addresses
  ("Office Speedy [id] NAME: …") are matched to that list — see src/server/eushipments/delivery-office.ts.
- Read-back after an unknown outcome uses the same lookup: found → created; the 404 item → **not decided**
  (see the 2026-11-12 observation) → UNCERTAIN + task, never re-sent on its own; a found item whose last status
  is Deleted/Cancelled → UNCERTAIN + task (our assumption, the spec is silent). A create-order cut off by a
  stopped worker is never retried on its own; an OWNER/ADMIN may press "Провери в склада" on the order
  (src/server/outbox/recheck.ts), which runs this lookup once in the worker. When it cannot decide, the same
  person may press "Проверих в кабинета — няма я, изпрати" after looking in the cabinet (audited; through the
  liveMode gate, CANARY asks for a new click).
- Polling: "not found" for a created shipment → one CRITICAL task "check the cabinet, do not send again";
  the shipment stays. Only for a delete the CRM sent with a lost answer, "not found" twice in a row confirms
  it. A shipment given up as "not found" by older code is made active again when orders-history lists it
  (not as deleted), if nothing happened to the order since; otherwise one CRITICAL task (possible double).
  The "not found" task opens on the second such poll, 30+ min after the send, and closes by itself once listed.
  While a shipment given up on "not found" has an open task, the order cannot be sent again (validator
  `order.previous_shipment_unconfirmed`, hard): a person checks the cabinet and closes the task.
- Delete read-back: a found item whose last status is Deleted → confirmed; "not found" confirms only a delete
  euShipments answered (reroute confirmation); after an unclear delete it is UNCERTAIN, and the poller takes
  "not found" twice — both polled after the delete went out, the delete UNCERTAIN (not still SENDING) — as the
  confirmation, with a task to check the cabinet before sending again. Listed as Deleted later closes that task.
- The pre-send orders-history check failing (error / unreadable item) means create-order was not called: the
  adapter throws `NotSentError` and the outbox retries with backoff (no read-back, no task).
- A create-order UNCERTAIN because its read-back could not decide (`…; read-back failed: …`) can be checked with
  "Провери в склада" like one cut off by a stopped worker.
- Content: `products[{refNumber, qty, price?, priceWithoutVat?}]` or `boxes[{refNumberBox, items[]}]`.
  For senders with Econt/Speedy cash-receipt config: **Σ(price × qty) must equal `awb.bankRepayment`**
  or the order is rejected — compute prices from Shopify line totals after discounts, then fix rounding on
  the last line.
- COD = `awb.bankRepayment`; `awb.shipmentPayer` only `sender|recipient`; `observations` ≤300 (notes);
  `courierId` optional (auto-assigned if omitted); `serviceName` one of `crossborder`,
  `eushipmentsairexpress`, `eushipmentsglobal economy`, `eushipmentsglobal premium`.
- `buildingNumber`: only the first 8 chars are kept, rest is appended to `addressText`.
  `addressText` is truncated to 100 chars on store. Pre-flight should warn when truncation will happen.
- Non-EU: `customsData{dutyPaymentInfo DDU|DDP, customsValue}` and/or `customs_declaration{products[], exportData{…, ioss_number}}`.
- Response: `{orderId, error, code}`; store `orderId`.
- PUDO/office: **use `recipient.officeId`** from `GET /offices-by-courier/{courierId}` (the docs contradict
  themselves on the `streetName` keyword — "to office:" vs "office" — so never rely on it).
- Delete: `DELETE /orders-delete/{refNumber}` or `/orders/{id}` — only in *Information received*,
  *Awaiting pickup* or *New*, and **not older than 14 days**. The CRM's "Откажи в склада" uses `/orders-delete/{refNumber}` through the
  outbox only inside that window; a confirmed delete (answer, or orders-history "Deleted" / "not found" twice for a delete
  the CRM sent — not a DRY_RUN/READ_ONLY/refused row) → shipment CANCELLED, order BLOCKED; a vendor error answer
  leaves the shipment and opens a task. After that the order can **never be sent to euShipments again** (the
  reference is always `{PREFIX}-{number}` and a deleted reference is refused by the pre-send check, on any
  connection sharing the credential): only another warehouse, or cancel the order.
- Delete refused for an order that is already gone (owner 2026-11-24): `/orders-delete/{ref}` answers 400 "The order
  cannot be deleted." (Deleted is not a deletable status); `/orders/{id}` answers 404 "The order does not exist.".
  The adapter (alreadyDeleted) counts it as deleted only on an exact answer: 404 "does not exist" by our own
  euShipments id, or — by reference only — orders-history ending in Deleted with OUR AWB. A by-id 400 is never checked
  by reference, and no AWB on our side is no proof (early statuses have none; references are not unique). Limitation:
  our AWB itself comes from orders-history by reference, so the by-id path is the reliable one.
  Also exact, on either path: `GET /get-status/{awb}?testMode=0` answering `"canceled/deleted"` for EVERY AWB we
  hold for the shipment (an AWB is unique; a re-labelled parcel keeps a live one). More than 3 AWBs, any other
  status, or a read error: no proof. (Owner 2026-11-24, case: deleted in the cabinet while orders-history still
  answered "Awaiting pickup" for the reference.)
- Hourly AWB check (queue `eushipments.awbCheck`, read-only `GET /get-status`): live euShipments shipments still at
  the warehouse (ACCEPTED / PROCESSING — never once the courier has it) of orders with an open task, at most 200 per
  run, rotating through all of them. Every AWB deleted → shipment CANCELLED; after a CRM cancel the order follows as a
  confirmed cancel (no stock → „Липсващи артикули“ + Shopify tags `out_of_stock`, `cancelled by warehouse <name>`),
  otherwise BLOCKED with the `eushipments_cancelled_at_vendor` task. A connection is left for the run after 3
  lookups in a row without an answer.
- Confirmed by hand (`warehouse_cancel.confirmed_by_hand`, audited, note required): only after the warehouse refused
  our cancel (not after a 401 — that never reached it) and with no write of the shipment on its way.
- COD edited by the warehouse in its cabinet is NOT readable before delivery: orders-history and get-status carry
  no COD field; the COD comes back only with the paid-COD lists. Such edits are made in the CRM / Shopify too.
- Attach invoice: `POST /fulfilment/attach-pdf-files` — **only before the AWB is generated** (422 after),
  one file per request, content must be a real PDF (signature checked). Attach immediately after create.

### 4.4 Phone rules (from euShipments guidelines — apply in pre-flight)
| Country | Format |
|---|---|
| RO, BG, GR, PL | national number **without** country prefix |
| CZ | `+420` / `00420` + 9 digits |
| HU | `+36` / `0036` + 9 digits — strip national `06` first (`06 30 123 4567` → `+36301234567`) |
| SK | `+421` / `00421` + 9 digits |
| HR | `+385` / `00385` + 9 digits |
Never send two prefixes. Store the original phone; send the normalised one; show both in the UI.
A person may allow ONE order's phone as written ("Позволи за тази поръчка", 2026-11-18, e.g. a Finnish mobile for an
Estonian address): only a number with its country code, sent as "+" and digits (E.164); bound to that exact phone
(OrderPhoneWaiver.phoneKey; the dialog sends the number it showed — a phone changed meanwhile is refused) — a
changed phone blocks again. euShipments only: FHB already takes any number with its country code (E.164). Our decision, not vendor documentation: the warehouse
may still refuse it (then a normal submit failure).

**Countries the guideline does not document** (e.g. CY): the CRM refuses the phone (`no_rule`) until the group
saves its OWN rule in Настройки → Държави (CountrySetting.phoneRules `{style, cc, trunk, lengths[]}`, OWNER/ADMIN,
audited). The eight guideline countries above always use the built-in rule (a stored custom rule for them is
ignored); a custom rule is our assumption, not vendor documentation — confirm it with euShipments before relying
on it. FHB / Joy keep their E.164 conversion from the ITU table; a custom calling code is only used for a country
that table does not know.

### 4.5 Status tracking (polling, no webhooks)
- `POST /fulfilment/orders-history {testMode, orders:[{refNum}] (1–100)}` → per order `awb`,
  `newReturnNumber`, `statusesHistory[{ID, STATUS, DATE, DATE_CREATED, COMMENT, PARTNER_VOUCHER}]`, `items`.
  **`statusesHistory[].ID` is a record id, not a status id.** Status must be mapped from the `STATUS`
  text. Per-item `error`/`errorCode` inside HTTP 200 must be checked.
- AWB level: `GET /get-status/{awb}` returns text only (`{"status": "Delivered"}`, plus the special value
  `"canceled/deleted"`); `GET /get-status/history/{awb}?lang=EN`; `GET /get-awb/{awb}` (unknown AWB → 422,
  not 404); courier call log `GET /check-actions/{awb}`.
- COD: `GET /check-cod-by-order/{referenceNumber}?testMode=` — keyed by our reference; "nothing found" is
  HTTP 200 with a null body.
- Poll cadence: open orders every 15 min in batches of 100; orders in final status stop polling,
  except returns which are polled until *Returned to Warehouse* / *Product returned to stock*.
- **A reference renamed in the cabinet.** orders-history (and check-cod-by-order, `DELETE /orders-delete/{ref}`) can
  only find an order BY reference, so an order renamed in the euShipments cabinet is never found again (it stays
  ACCEPTED, raises "not found"/stuck tasks and misses the delivery). An OWNER / ADMIN records the reference the
  warehouse uses now on the shipment („Номерът в склада е сменен“ → `Fulfillment.vendorReference`, unique per
  connection, audited, clearable). Every lookup of an existing order by reference uses `vendorReference ?? externalId`
  (src/server/eushipments/reference.ts); `externalId`, idempotency keys, the outbox and create-order never change, so
  this never resends anything. Only for shipments the warehouse has (ACCEPTED or later), and **never while a cancel
  at the warehouse is on its way or UNCERTAIN** (`cancel_in_flight`): the delete, its read-back and the "not found"
  delete confirmation must keep addressing the same reference (the confirmation also checks the delete's
  `ctx.referenceNumber` against the current one). A reference that two shipments of a connection are known by is
  never polled (orders-history cannot tell them apart): one CRITICAL task `eushipments_reference_clash`; create-order
  refuses a reference that is another live shipment's warehouse reference (re-checked inside its transaction), and a
  reship never picks one. A recorded reference can be cleared in any status; CANCELLED / SUBMIT_FAILED shipments are
  ignored by these clash checks. A reference change and a cancel serialise on the order row lock.

**Status mapping is by `STATUS` text.** Normalise before matching: trim, lowercase, replace Cyrillic
look-alike letters with Latin (spec has "Оn hold" with a Cyrillic О), unify dashes (spec uses a plain
hyphen in "Insufficient data - AWB not created"). Keep the mapping in a DB table seeded from the list
below (full list with "final" flags in `eushipments.md`); any unmapped text → UNKNOWN + alert.

| STATUS text (spec ID for reference) | CRM | Alert |
|---|---|---|
| New (7), Information received (20), Information sent to warehouse (23), Awaiting pickup (21), PreAlert (28) | ACCEPTED | if still here after N hours (configurable; default 24h on working days) |
| Packed (19), Scanned Waybill (18), Repackaged (74), Warehouse Pickup (47), Lastmile Accept (31) | PROCESSING | |
| any "Warehouse …" (16, 26, 30, 32, 33, 39, 45, 46, 48, 50, 68, 71, 75, 80, 86, 89), "Loaded hub …" / "Unloaded hub …" (55–66, 69, 70, 72, 73, 76–79, 81, 82, 87, 88, 90–93), Linhaul transit (41), Linehaul loading (49) | IN_TRANSIT | |
| In transit (2), On delivery (1), In the office (5), Redirected (14), Picked up (51) | IN_TRANSIT | |
| Unsuccessful delivery attempt (44) | IN_TRANSIT | warn |
| **Insufficient data - AWB not created (22), Insufficient data (43), Stockout (11), Wrong recipient data (40), Оn hold (37)** | **BLOCKED** | **immediate** |
| Delivered (3), COD paid (6) | DELIVERED | |
| Returning (17), Returned (4) | RETURNING | |
| **Returned to Warehouse (34), Product returned to stock (42), Returned to Client (36)** | **RETURN_RECEIVED** (closes the "was the return physically received?" gap) | notify support |
| Cancelled (8), Deleted (15), `canceled/deleted` (get-status) | CANCELLED | |
| Cancel (38) — spec marks it **not final** | CANCEL_PENDING (keep polling) | |
| Lost shipment (13), Damaged shipment (27), Destroyed (29), Rejected by courier (35), Claim opened (25), Compensation paid (24), COD Blocked by Authorities (54), Under investigation (67), Underaudit (53), Search cancelled (52) | EXCEPTION | yes |
| anything else | UNKNOWN | yes |

- `AVAIL_QTY` (get-prod-avails): per the owner (2026-11-18) accepted, not-yet-shipped orders already hold their units,
  so 0 does not prove a unit is missing. The "shipment without stock" check (src/server/stock/stuck-shipments.ts)
  therefore asks a person to check the cabinet only after a day with no new status of the shipment.
- "Awaiting pickup" (21) has no definition in the spec. The delete rule groups it with New / Information received as
  orders "not processed yet", so the CRM reads it as "not picked / handed over", not "packed, waiting for the courier".
  Delete is possible only in those statuses and only for 14 days: „Блокирани в склад“
  (src/server/warehouse-cases/) shows that date per shipment and escalates within 72 h.
- After a delete the spec says nothing about stock. Assumed (owner's real cases): the unit returns to `AVAIL_QTY`
  whether or not it is on the shelf, so a no-stock cancel records a SkuIncident that keeps it out of sale.
- No support / ticket API: warehouse contact is by email from the company's Gmail (stage 1: copy / paste).

### 4.6 Inbound (booking requests) and transfers
- `POST /fulfilment/create-request {testMode, companyId, warehouseId, courierInc?, trackNumb?,
  deliveryDate?, packagesCount?, clientReference?, ref1–3?, products[{refNumber, quantity}]}` → `requestId`.
  `clientReference`/`ref1–3`: **printable ASCII only, ≤100, immutable, not searchable, not unique** — put
  our inbound document number there anyway (it comes back in status calls). Duplicate refNumbers are merged
  and summed. If `courierInc`/`trackNumb`/`packagesCount` are sent they must be non-empty.
- **No idempotency for booking requests.** A timed-out create cannot be read back. Rule: never auto-retry;
  mark the inbound as UNCERTAIN and create an operator task to check the euShipments cabinet before
  resubmitting.
- `GET /fulfilment/get-request-status/{id}`; `POST /fulfilment/booking-request-status {companyId, bookingId}`
  → lifecycle (`created, received, closed, deleted`) + per-product booked vs accepted qty + warehouse comment.
  Accepted qty differing from booked qty → discrepancy task.
- Stock per warehouse: `GET /fulfilment/get-prod-avails` (no params; one row per product per warehouse).
- Transfers/scrap: `POST /fulfilment/create-transfer` requires **`externalRef` (≤100, unique per company)**;
  resending the same externalRef returns 409 `DUPLICATE_EXTERNAL_REF` with the existing protocol, so
  retries are safe — use a deterministic externalRef. `testMode: true` validates without persisting
  (dry-run).

### 4.7 Non-fulfilment courier AWBs
`createAWB` (incl. pallet and non-EU variants), `preAWB`, pickup AWB, `shipment-price` (quote),
`print/{awb}`, `merged/print`, `delete/{awb}`, `waybills-history`, `expedited-shipments`.
Used for manual shipments that do not leave the euShipments warehouse stock.
As built (P7-02): createAWB / preAWB support `testMode` (DRY_RUN validates); **neither can be read back by
reference** (waybills-history is strictly by AWB number) — an unknown outcome is UNCERTAIN + an operator task,
never retried; our DB unique (connection, externalId) is the duplicate guard. delete reads back through
waybills-history. Label: `print/{awb}` (printFileType 2) fetched after create and stored; bulk via
`merged/print` (≤ 50). Tracking by AWB via waybills-history, mapped with the §4.5 status table. Not built:
pallet / NON-EU variants, pickup AWB, INOUT label pre-AWBs, expedited-shipments. Pre-AWB orders are not tracked
(no AWB until euShipments creates one; no documented lookup).

---

## 5. Pre-flight validators (run on every order before "Fulfill" is enabled)

Hard blocks (cannot submit): missing required field; email > 50 (FHB/Joy); phone not normalisable for the
destination; COD currency not convertible; SKU without a product mapping for the target connection;
mapped product missing at the vendor; insufficient free stock (FHB `free_quantity`, euShipments avails
minus CRM-reserved); duplicate external id/reference; PUDO order without a valid delivery point/office;
euShipments Σ(price×qty) ≠ COD where cash-receipt config applies; `waybillAvailableDate` outside window.

Soft warnings (operator must acknowledge): street without a house number; zip/city mismatch for country;
name looks like a company/garbage; text will be truncated (euShipments building number/addressText);
stock snapshot older than threshold; repeat customer with previous refusals/returns; same address/phone
with multiple open orders; Shopify risk level medium/high; customer note present.

Every validator returns `{code, severity, field, message_bg, message_en, suggestedFix?}`. The AI layer
consumes the same structure (see SPEC.md §7).

---

## 6. Production-only rollout (no sandbox)

We integrate directly against production. Safety comes from staged modes per FulfillmentConnection,
enforced in the outbox sender:

| Mode | What is allowed | Exit criteria |
|---|---|---|
| **READ_ONLY** | Login + all GET/list calls. Mirror products, stock, orders history, receipts, returns, COD, carriers, PUDO into the CRM. Record fixtures (PII scrubbed). | Every response type parsed by our Zod schemas without errors for 3 days; SKU mapping coverage ≥ 99% |
| **DRY_RUN** | Build the exact payload for every real order, run all validators, show it in the UI as "would send". euShipments: send create-order / create-transfer with `testMode: true`. Nothing else is sent. | 200+ real orders dry-run with zero hard-block surprises; operator spot-checks payloads |
| **CANARY** | Real sends, but each one needs an explicit operator click on a confirmation showing the payload, and a daily cap (default 10). | 50 canary orders shipped and tracked end-to-end, statuses/write-back correct, no duplicates |
| **LIVE** | Normal operation incl. bulk Fulfill and (later) AI autopilot. | — |

Rules per vendor in production:
- **FHB v3:** no test flag — any POST /order is a real order. Products: create them in CANARY only after a
  dry-run review of the product list (wrong `id` is permanent; renames need `new_id`). An order sent by
  mistake can only be removed with `DELETE /order` while raw status is `pending` — wire a prominent
  "Cancel at warehouse" action and alert if a canary order leaves `pending` unexpectedly.
- **FHB Joy:** every label is real and billable. Test only with a real parcel you actually ship, or reject
  immediately (`DELETE /shipments` works only in `printed`).
- **euShipments:** `testMode: true` on production is documented as test usage; for transfers the spec says
  it validates end-to-end and persists nothing. **For create-order, confirm with euShipments support that
  `testMode: true` on production creates nothing visible to the warehouse** before relying on it in
  DRY_RUN. A real order sent by mistake can be deleted only in *Information received* / *Awaiting pickup* /
  *New* and within 14 days.
- **Shopify:** fulfillment write-back and inventory push follow the same modes per store
  (READ_ONLY → DRY_RUN preview → LIVE). Inventory push starts disabled.
  "Activate products at this location" (inventoryActivate, write_inventory, @idempotent required since 2026-04) uses
  the store's inventory push mode at send time too: DRY_RUN records the exact requests, LIVE sends; an item already
  stocked at the location is a success; unknown outcomes are read back (InventoryItem.inventoryLevel(locationId)).
  Checked 2026-11-03 against Admin API 2026-10 (Shopify MCP schema introspection + shopify.dev
  /docs/api/admin-graphql/2026-10/mutations/inventoryActivate): args `inventoryItemId: ID!`, `locationId: ID!`,
  `available: Int`, `onHand: Int` (both default 0 when omitted — we omit them); returns
  `InventoryActivatePayload { inventoryLevel: InventoryLevel, userErrors: [UserError!]! }` (UserError = field,
  message); "As of version 2026-04, the idempotency key is required and must be provided using the @idempotent
  directive". The docs also list `stockAtLegacyLocation: Boolean` as **Deprecated, default false** (introspection
  no longer shows it); we do not send it. If a mapped location is a legacy fulfillment-service location Shopify
  answers with a userError: the item ends `failed` with Shopify's message shown on the page and an operator task
  when every item fails — the fix is on the Shopify side (migrate the fulfillment service location), not a retry.
  The send is LIVE only when the store was LIVE both when the owner confirmed and at send time (a job confirmed as a
  dry run is REFUSED with `mode_raised_after_confirm` after a raise). Throttling (THROTTLED, HTTP 429) is "not
  executed": the run stops and re-arms in 30 s with the same keys, without spending an attempt.
  The write-back covers the whole lifecycle per shipment (2026-11): fulfillmentCreate (on tracking, or on
  acceptance without tracking and without a customer e-mail), fulfillmentTrackingInfoUpdate per new tracking
  number, fulfillmentEventCreate per status (IN_TRANSIT, DELAYED for a courier exception, then DELIVERED or
  FAILURE — in that order; nothing after a final one, ours or the carrier's). None has an idempotency key: the order /
  fulfillment is read back before every send and retry (events newest first; an incomplete page is unreadable). A
  shipment cancelled after its fulfilment reached Shopify opens a task; its replacement (same order + lines)
  reuses that Shopify fulfillment instead of creating one.
  Exception (owner 2026-11-25): `fulfillmentCancel(id: ID!)` (Admin GraphQL, FulfillmentCancelPayload {fulfillment
  {id status}, userErrors}) — write-back kind CANCEL, same modes, one per Shopify fulfillment — only for a shipment
  whose delete the warehouse confirmed: a delete the CRM sent and euShipments / FHB accepted, or a delete proved
  exactly (every AWB canceled/deleted, confirmed by hand). Never for one given up on "not found", re-routed away (the
  new shipment adopts the fulfillment), an FHB STORNO, a voided label or a cancel read from polling — those keep the
  operator task — nor for one whose task a person already closed. Also an order cancelled in the CRM: its Shopify
  fulfillment is cancelled too (nothing was shipped). Queued at the moment of the confirmed cancel, sent by the next
  sweep (≤ 2 min); checked again right before the send (a live shipment of the order, or another shipment holding
  the same fulfillment → refused, the task opens); read back first (already CANCELLED → done). A refused / failed
  CANCEL leaves the task to a person. Shopify reopens the fulfillment orders, so the order is no longer "Fulfilled".
  Per-store write gate (Store.writeBackMode, „Записване в Shopify“, checked in each sender at send time — READ_ONLY →
  REFUSED, DRY_RUN → the exact mutations recorded, LIVE → sent; account kill switch / global pause → PAUSED):
  fulfillment write-back (ShopifyWriteBack), order tags (ShopifyTagWrite, tagsAdd / tagsRemove) and the support
  bot's order cancel (ShopifyOrderCancel, below).
  **Support-bot order cancel** (owner decision 2026-12-08; src/integrations/shopify/order-cancel.ts,
  src/server/shopify/order-cancel-write.ts). Checked 2026-12-08 against the Admin API 2026-10 schema (Shopify MCP
  schema introspection) and shopify.dev /docs/api/admin-graphql/2026-10/mutations/orderCancel:
  `orderCancel(orderId: ID!, reason: OrderCancelReason!, restock: Boolean!, notifyCustomer: Boolean, refundMethod:
  OrderCancelRefundMethodInput, staffNote: String)` → `OrderCancelPayload { job: Job {id done query},
  jobResult: OrderCancelJobResult, orderCancelUserErrors: [OrderCancelUserError! {field message code}]! }`
  (codes INTERNAL_ERROR, INVALID, NOT_FOUND, NO_REFUND_PERMISSION, NO_REFUND_TO_STORE_CREDIT_PERMISSION,
  STORE_CREDIT_REFUND_*; stored raw). `OrderCancelRefundMethodInput` is @oneOf {originalPaymentMethodsRefund:
  Boolean, storeCreditRefund: {expiresAt}}. We send reason CUSTOMER, restock true, notifyCustomer true, `staffNote`
  (≤ 255 characters, staff only) with the ticket link and **`refundMethod: {originalPaymentMethodsRefund: false}`** —
  exactly Shopify's documented example "Cancel an order without refunding"; the reference does not say what an
  omitted refundMethod does, so it is never omitted (the deprecated `refund: Boolean` is not used). Since 2026-12-09 orders with money received (PREPAID,
  or a COD order partly paid) are refused by the API before anything is queued, and the sender re-checks right before
  the cancel: the CRM order (payment method, COD amount vs total, raw `totalOutstandingSet`) and Shopify's
  `Order.totalReceivedSet: MoneyBag!` / `displayFinancialStatus` (PAID, PARTIALLY_PAID) from the read-back query — if
  money was received the cancel is not sent (FAILED `prepaid_at_send`, CRITICAL task). So the no-refund setting is a
  last safety net. "Authorized
  payments will be voided regardless of this setting." The cancel runs as a background **job**: no user errors means
  the job was accepted, not that the order is cancelled — `Order.cancelledAt` is read back before the row is done;
  while a job may run (10 min) the cancel is not sent again, and a refusal of a later re-send is retried after a
  read-back. Not possible: already cancelled, pending payment authorizations, active returns, fulfillments that
  cannot be cancelled. Notes and tags may still change after a cancel: `orderUpdate(input: OrderInput! {id, note})` →
  `{order, userErrors {field message}}` appends the ticket line to `Order.note` (≤ 5000 characters; read first, the
  customer's note kept, never twice; too long → left alone and recorded as `skipped_too_long`), then the existing
  tagsAdd adds `cancelled-by-gorgias-bot` and `human-check-gorgias-ticket`. Shopify's Admin API cannot write timeline
  comments. Scope: write_orders.
  One exception, by design: **webhook subscriptions** (`webhookSubscriptionCreate`) are created in every
  mode, including READ_ONLY. They change no order, product, stock or customer data — only where Shopify
  sends change notifications — and without them reading is limited to the 15-minute reconcile. The worker
  creates only missing topics for our own URL and never deletes or edits other subscriptions.
- Kill switch: one OWNER action sets every connection of an account back to READ_ONLY and pauses the
  outbox; queued requests stay queued, nothing is dropped.
- Every production write is logged with request, response, user and mode, and visible on the order timeline.

---

## 7. Anthropic Messages API (AI reviewer, P8-02)

Reference: `anthropic.md` (every header and body field we send, with the quoted reference line); untouched
excerpts in `raw/anthropic-messages-api.md`. Not a warehouse vendor and no outbox: one read-style call per order
version that only fills an AiSuggestion. No key in the build environment; tests mock the transport.

## 8. Paid AI calls: limits (src/ai/budget.ts) and OpenAI embeddings

- Optional memory provider OpenAI (`OPENAI_API_KEY`, docs/integrations/openai-embeddings.md); Voyage wins when both keys
  are set, so at most one paid embedding provider is ever used. The local feature-hash provider always works.
- Hard daily caps per group (rolling 24 h, counted from AiInteraction): `AI_DAILY_REVIEW_LIMIT` (Claude reviews, default
  100) and `AI_DAILY_EMBEDDING_LIMIT` (embedding calls, default 300); 0 switches that kind off. Checked by the sweep, the
  reviewer (manual requests included) and every paid embedding call. 5 failed calls in a row within an hour pause that
  kind for an hour. Each event raises one alert per 24 h.

## 9. ECB euro reference rates (EUR totals on Наложен платеж)

- Source: `https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml` (and once, while no rate is stored,
  `eurofxref-hist-90d.xml`). Public, **read-only GET, no key, no account** — not a vendor and no outbox. Units of
  currency per 1 EUR, one `<Cube time>` per reference date (working days only, published about 16:00 CET).
- Worker queue `fx.ecbRates` (src/server/fx): 16:31 and 18:31 Europe/Berlin (pg-boss cron with a time zone), plus one
  run at worker start while the table is empty. Parsed without an XML library, Zod-validated, upserted into the global
  `FxRate` table on (date, currency) — idempotent, an ECB correction updates the row, unknown currencies are stored.
  A failure logs a warning and keeps the stored rates; the UI never sees an error. Downloads are capped at 2 MB
  (checked while reading) with a 20 s timeout; a malformed rate entry is dropped and logged, a day without any valid
  rate fails the file. Health: failures counted in ApiWatchSource `ECB_FX` (only a short reason code is stored:
  timeout, HTTP <n>, network, too_large, unexpected_shape; the full message goes to the log only). The WARNING alert
  `fx.ecb_stale` goes to **every group (account)**, since the rates are global: raised when the newest rate is over 3
  working days old or after 4 failed runs in a row, at most one new alert per 24 h per group; while one is open it is
  updated in place when the reason changes.
- Conversion (src/server/fx/convert.ts `toEur` / `eurTotals`): EUR as is; BGN at the fixed 1.95583 (euro since
  2026-01-01); otherwise the latest rate on or before the date (the totals use the latest). No rate → the currency is
  named as missing, never guessed. Recorded fixtures in src/server/fx/__fixtures__ (public data); tests never call the ECB.

