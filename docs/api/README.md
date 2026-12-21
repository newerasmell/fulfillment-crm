# Support API (stock, order status, the bot's auto-cancel)

For outside tools that must **read** CRM data, first of all the support AI bot (Gorgias + n8n Cloud). Everything is
read-only except one write: the bot's **auto-cancel** of a not-yet-approved order (`POST /orders/{number}/cancel`,
scope `orders:cancel`, off until the owner turns it on — see [below](#auto-cancel-by-the-support-bot)). No answer
carries customer data (name, address, phone, e-mail, payment). The support inbox (a separate app over Gorgias) can also
file a replacement / return request (`POST /requests`, scope `requests:write`): it only opens a task in the CRM.

- **Base URL:** `https://<your CRM host>/api/v1` (production: the Render web service URL).
- **OpenAPI 3.1:** `GET /api/v1/openapi.json` (public, describes the API only).
- **Auth:** `Authorization: Bearer <key>` or `X-API-Key: <key>`. Keys are created and revoked in the CRM:
  Настройки → **API ключове** (OWNER / ADMIN). A key is shown once at creation; only its SHA-256 is stored. Each key
  has its scopes: `stock:read`, `orders:read`, `orders:cancel` (the auto-cancel; only an OWNER can create such a key)
  and `requests:write` (the support inbox's [replacement / return requests](#replacement--return-requests-support-inbox);
  OWNER or ADMIN). A key with any write scope (`orders:cancel` or `requests:write`) starts `crm_rw_` — it writes
  something into the CRM — read-only keys `crm_ro_`. Revoking works at once.
- **Limits:** 120 requests per minute per key (`429` + `Retry-After` above that); 30 failed logins per minute per
  client IP (the address Render's proxy saw, as the CRM login reads it: `TRUSTED_PROXY_HOPS`, default 1 — confirm it
  once against the web log's "login request" line; then `429` for a minute). A live key is never blocked by its
  address's failures (a shared n8n Cloud address); any other key from that address gets `429` without a lookup. Counted in the web process's memory (one instance): the
  counters restart with a deploy. Answers are JSON, UTF-8, never cached.
- **Exact lookups:** SKUs and order numbers are matched exactly (case-insensitive); `%` and `_` are plain characters,
  never wildcards. Order numbers may contain letters, digits and `- . _ /` (`#` in front is optional).
- **Errors:** `{"error": "...", "message": "..."}` with `400` (bad parameters), `401` (missing / unknown / revoked
  key), `403` (key without this scope), `404` (no product / order), `409` (auto-cancel refused; an open request already exists), `429` (limit), `500`.

## Stock

`GET /stock?sku=<SKU>` · `GET /stock?barcode=<EAN>` · `GET /stock?q=<words>` (exactly one) → `{"items": [...]}`

`POST /stock/batch` with `{"skus": ["...", "..."]}` (1–50) → `{"items": [{"requested", "found", "items": [...]}]}`

Matching:

- `sku`: our SKU **or** the Shopify variant SKU of any of the stores, with or without the store's SKU prefix. The CRM
  already links every Shopify variant to its product (Продукти → links), so the SKU from a Shopify order works as is
  — no separate mapping table is needed. Each item lists its linked Shopify SKUs in `shopify_skus`.
- `barcode`: our EANs, the Shopify variant barcode, the warehouse's EAN.
- `q`: every word must appear in the name or SKU (e.g. `Dior Sauvage 100`), at most 20 results.

Each item:

| field | meaning |
| --- | --- |
| `sku`, `barcode`, `name` | the CRM product |
| `brand` | the product's brand; filled from the Shopify product's Vendor on the product sync — only an empty brand, never the shop's own name, only from a confirmed / exact-SKU link; a product without one answers with its original's brand (a tester), else the account's brand its name starts with |
| `brand_inferred` | `true` when `brand` was guessed from the name — say "probably" to a customer |
| `is_tester` | the product is marked a tester, or its name says "TESTER" / "ТЕСТЕР" |
| `size_ml`, `type` | from the product (type field, else the name: EDP / EDT / PARFUM / EXTRAIT / ELIXIR / EDC; size from "100 ml") — `null` when not stated |
| `on_hand` | physically at the warehouses (their last report) |
| `reserved` | what is there but may not be sold = `on_hand − available` (held for orders not yet inside the warehouse's numbers, units a warehouse could not give, units the warehouse itself holds). Per warehouse: the CRM's own hold there |
| `available` | free to sell = min(warehouse free, on_hand − reserved), never below 0 — the number the CRM pushes to Shopify |
| `incoming` | open deliveries to a warehouse still expected: `[{"qty", "eta"}]` (`eta` null when unknown) |
| `restock_status` | `discontinued` (archived in the CRM) › `in_stock` (available > 0) › `expected` (a delivery is on its way) › `not_expected` |
| `warehouses` | per warehouse: `name`, `on_hand`, `reserved`, `available`, `updated_at` |
| `updated_at` | the newest warehouse stock report behind the numbers |

For the bot: say "back in stock" only when `available > 0`; when `restock_status` is `expected`, quote `incoming[].eta`
(or "a delivery is on its way" when it is null); `not_expected` / `discontinued` mean no restock is known.

## Order status

`GET /orders/{number}` — the number as in Shopify (`1-GR10578`, `HR2808`, `SK7689`; `#` optional). Optional check:
`?email=<order e-mail>` or `?zip=<delivery postcode>` — compared on the server, never returned; a mismatch is a `404`.

**Shopify numbers run in sequence, so tracking numbers are only returned with the matching `email`
(`"verified": true`); a postcode covers a whole town and is easy to guess, so `zip` narrows the order but never
unlocks tracking. Without the e-mail, `tracking_numbers` is empty; the status, lines and parcels' state still come.**

`order_number`, `status`, `store`, `placed_at`, `items[]` (`sku`, `name`, `qty`, `allocation`, `expected_ship_date`),
`shipments[]` (live parcels only: `source`, `warehouse`, `status`, `carrier`, `tracking_numbers`, `shipped_at`,
`delivered_at` — `source: "shopify"` for an order shipped outside the CRM: Shopify's own fulfillment, no warehouse,
no dates; never a fulfillment the CRM itself wrote; `warehouse_status_raw`: the warehouse's own status as it reports
it, e.g. FHB `pending`, euShipments `Awaiting pickup` — `null` before its first report; `warehouse_status_at`: since
when it has had that status; `warehouse_cancellable`: the parcel can still be stopped),
`cancel` (`possible`, `needs_warehouse_cancel`, `cancelled_in_shopify`, `reason`, `bot_cancelled` — the support bot
cancelled it through `POST /orders/{number}/cancel`), `updated_at`. When the number repeats across stores, the most recent (matching) order is returned and
`other_orders_with_this_number` says how many others exist.

**Stopping an order (`cancel`).** Read-only: GET never cancels anything (the bot's own cancel of a not-yet-approved
order is the separate `POST /orders/{number}/cancel` below).

- `possible: true, needs_warehouse_cancel: false` (`not_sent_yet`): nothing has left the CRM — cancelling the order in
  Shopify is enough. The CRM never sends an order once it has seen it cancelled there (`cancelled_in_shopify: true`,
  usually within a minute); read the order again after cancelling to confirm.
- `possible: true, needs_warehouse_cancel: true` (`at_warehouse_cancellable`): the warehouse still allows a cancel
  (FHB `pending`, euShipments before pickup); cancel in Shopify AND a person cancels it at the warehouse („Откажи в
  склада“ in the CRM).
- `possible: false`: `being_sent` (right now — ask again in a minute), `unknown` (the send's result is not known yet;
  a person checks it), `warehouse_processing` (picked, packed, held by the warehouse or a status the CRM does not
  know), `shipped`, `already_cancelled` — promise no cancel; the customer refuses the parcel on delivery.

`status` (public set, never the CRM's internal names): `processing` (with us, being checked / prepared),
`awaiting_stock`, `at_warehouse`, `packing`, `shipped`, `delivered`, `returning`, `returned`, `cancelled`,
`on_hold` (held — a person looks at it).

`allocation` per line: `cancelled` · `shipped` (left the warehouse) · `picked` (the warehouse is processing it) ·
`reserved` (at the warehouse, or with us and reserved) · `awaiting_stock` (this line waits for stock —
„Липсващи артикули“) · `on_hold` · `unknown` (the warehouse's status is not known). `expected_ship_date` is `null`: no
warehouse gives a date before dispatch.

## Auto-cancel by the support bot

Owner decision 2026-12-08: when a customer asks to cancel, the bot may cancel the order itself — **only while nobody
in the CRM has approved it or worked on it**. It sends its own Telegram message for a person to review the ticket in
every case (cancelled or not).

`POST /orders/{number}/cancel` with a JSON body:

```json
{ "email": "<the order's e-mail>", "ticket_url": "https://<account>.gorgias.com/app/ticket/<id>", "reason": "optional" }
```

- `email` (required): compared on the server like the GET's check, never returned; a mismatch is a `404`.
- `ticket_url` (required): `https`, host ending with `.gorgias.com`, at most 300 characters, no spaces, backslashes
  or control characters, no user / password / port, and given exactly in its normalised form (what `new URL(x).href`
  gives back — e.g. a lower-case host, a `/` after a bare host); anything else is a `400`. It is stored and sent to
  Shopify exactly as given.
- `reason` (optional, ≤ 200): kept in the CRM only.
- Key scope `orders:cancel` (else `403`). Only an OWNER creates such a key; only an OWNER turns the feature on and sets
  the daily cap and the [circuit breaker](#circuit-breaker)'s limits (Настройки → API ключове → „Автоматично анулиране
  от бота“; off by default, cap 20). All are in the audit log.

Answers:

| HTTP | body | meaning |
| --- | --- | --- |
| `202` | `{"status": "cancelled_in_crm", "shopify": "pending", "prepaid": false, "order_number": "…", "telegram_note": null}` | cancelled in the CRM now; Shopify follows within minutes (`prepaid` is always `false` and `telegram_note` always `null` here — kept for compatibility) |
| `200` | the same shape | a repeat: this bot already cancelled the order — nothing changed, no second task, the cap is not counted again; `shopify` is the current state |
| `409` | `{"error": "auto_cancel_disabled"}` | the owner has not turned it on — nothing changed |
| `409` | `{"error": "auto_cancel_tripped", "reason": "hourly_burst" \| "same_customer" \| "shopify_failed", "message": "…"}` | the [circuit breaker](#circuit-breaker) turned auto-cancel off (this call or an earlier one) — nothing changed; only notify a person. Answered for every call until the owner re-enables it |
| `409` | `{"error": "not_auto_cancellable", "reason": "…", "cancel": {…}, "telegram_note": null}` | not cancelled; `cancel` is the GET's `cancel` object. Only notify a person (for `prepaid`, paste `telegram_note`) |
| `429` | `{"error": "daily_cap_reached"}` | the account's limit of bot cancels for today (the account's time zone) is used up — nothing changed |
| `404` | `{"error": "not_found"}` | no order with this number **and** e-mail |
| `400` | `{"error": "bad_request"}` | missing / bad `email` or `ticket_url` |

Refusal `reason`s: `already_cancelled` (cancelled in the CRM or in Shopify) · `approved` (approved or further along) ·
`on_hold` (held by a person, or held for its quantity) · `employee_working` (an employee has touched it: a status change,
review / address edit, COD or payment change, phone waiver, warehouse or product choice, a comment, a tag a person
asked for, any change a person made that is in the audit log) · `has_shipment` (a shipment exists, or it was shipped
outside the CRM) · `not_shopify` (not a Shopify order) · `ambiguous` (the number and e-mail fit more than one order,
e.g. in two stores — none is cancelled; `cancel` is `null`) · `prepaid` (owner change 2026-12-09: an order paid in
advance is **never** auto-cancelled — a person cancels it and refunds the money in Shopify) · `high_value` (the order
total is above the owner's limit for its currency — see [Circuit breaker](#circuit-breaker); does not turn the feature
off) · `inbox_request_open` (owner decision 2026-12-21: an open replacement / return request from the support inbox —
[`POST /requests`](#replacement--return-requests-support-inbox) — is on the order; a person decides first. Once that
task is resolved it no longer blocks). For every other reason
`cancel` describes exactly the order that was refused. A refusal writes nothing: no task, no cap used.

`prepaid` = any money was received for the order: the CRM's payment method is PREPAID (not cash on delivery — the
store's COD gateway list, or a person's COD change; an unpaid non-COD order counts too), **or** a COD order is partly
paid (gift card, deposit: the COD amount is below the total, or Shopify's outstanding amount is below the total). Every
`not_auto_cancellable` refusal of such an order — whatever its reason, e.g. `on_hold` — carries `telegram_note`,
exactly „ПЛАТЕНА - ВАЖНО! Поръчката е предплатена — не е анулирана автоматично. Служител трябва да я прегледа, да я
анулира и да върне парите с refund в Shopify.“ — paste it into the Telegram message verbatim. Other answers
(`auto_cancel_disabled`, `auto_cancel_tripped`, `daily_cap_reached`, `ambiguous`, an unpaid order) have no / a null
`telegram_note`.

### Circuit breaker

Owner decision 2026-12-09. Limits are set by the OWNER in the same form (Настройки → API ключове → „Автоматично
анулиране от бота“), audit-logged; defaults in brackets:

| rule | limit | what happens |
| --- | --- | --- |
| Hourly burst | `maxPerHour` (5), 1–500 | more than this many successful bot cancels in the last 60 minutes: call number limit + 1 (the 6th with defaults) is refused `409 auto_cancel_tripped`, reason `hourly_burst`, and auto-cancel **turns itself off** |
| Same customer | `maxPerCustomerDay` (2), 1–100 | more than this many bot cancels for the same order e-mail (whitespace removed, case-insensitive — as the order lookup compares it) in 24 hours: call number limit + 1 (the 3rd with defaults) is refused, reason `same_customer`, and it turns off |
| Shopify failure | — | any bot cancel ending FAILED in Shopify (any error, incl. `prepaid_at_send`): it turns off, reason `shopify_failed` (the cancel in the CRM stands; its own CRITICAL task says what to do in Shopify) |
| High value | `maxOrderValue` per currency (`EUR` 150, `CZK` 3800 ≈ 300 BGN) | order total (its own currency) **above** the limit: `409 not_auto_cancellable`, reason `high_value` — per order, does **not** turn it off. A currency without an entry is **not limited**; the owner adds / edits / removes currency rows (ISO 4217, 3 upper-case letters, amount > 0) |

"Successful bot cancels" = the CRM's ShopifyOrderCancel rows (one per bot cancel) created in the window for the
account, whatever Shopify did with them since. The counts and the decision are taken under the same account-wide lock
as the daily cap: two calls at once never go over a limit. Checked after every per-order refusal (a refused order
never counts or trips), before the daily cap.

When it trips: `enabled` is set to false with `trippedAt`, `trippedReason` and a short detail (order numbers only,
never the e-mail), the audit log gets `api.bot_cancel.tripped` (system), and ONE CRITICAL task „Автоматичното анулиране
от бота е СПРЯНО: <причина>“ opens listing the orders (a later failure while it is off adds its order to the same
task, or opens a new one if that task was already resolved by hand). A trip lost after a Shopify failure (a crash or a
database error in between) is made by the sender's next sweep (every minute): any FAILED row changed within the last
24 h and since the owner's last re-enable trips a breaker that is not tripped (or is merged into the detail / task of
one that is). An account configured before the breaker existed has no "last re-enable" yet: its first sweep records
one (now) — failures before it are settled and trip nothing — and the rule applies from then on. Every call then answers `409 auto_cancel_tripped` with the trip's `reason` (vs `auto_cancel_disabled` when the
owner simply turned it off). The settings page shows a red banner (reason, when, orders). Only the OWNER re-enables it:
tick „Включено“ and „Запази“ — that clears the trip and resolves the task (the form always sends the trip it showed — none
included — and a trip newer than that is not cleared blind: `tripped_meanwhile`, refresh first). The CRM never messages Telegram about it; that stays the bot's job (a `409` is the
bot's cue to notify a person).

What the "employee working" check cannot see: anything done **directly in Shopify admin** (a staff member's tag, a
hold, an edit, a note there) — only what people did in the CRM counts. And a small window: an action in the CRM that
does not change the order row itself (e.g. a comment, „Потвърди“ in „Липсващи артикули“) landing in the same instant
as the bot's call can come just after the bot's check; the order is then already cancelled and the person sees it as
cancelled. An approve, hold or any status change never races it (both take the order's row lock).

`shopify`: `pending` (queued or waiting for Shopify to confirm) · `done` · `dry_run` (the store only records writes:
nothing was cancelled in Shopify — a person does it; the CRM opened a task) · `not_sent` (the store is read-only for
the CRM; same) · `failed` (Shopify refused; a person cancels it there — CRITICAL task „Анулирането в Shopify не мина“;
or money turned out to be received just before the cancel — the CRM order became PREPAID/partly paid, or Shopify
reports a received amount — then the cancel is **not sent**, lastError `prepaid_at_send`, and a CRITICAL task
„ПЛАТЕНА - ВАЖНО! Анулирана в CRM, но НЕ в Shopify: …“: a person reviews, cancels in Shopify and refunds).

**Money: the API never refunds.** A payment only authorized (not captured) counts as not received: Shopify voids the authorization on cancel. In Shopify the order is cancelled with `refundMethod: {originalPaymentMethodsRefund:
false}` (Shopify's documented "cancel without refunding"; an only-authorized payment is voided by Shopify anyway),
restocked, reason `CUSTOMER`, the customer notified. Paid and partly paid orders are refused before anything happens
(above) and checked again right before the Shopify cancel (`prepaid_at_send`); the no-refund setting stays as a last
safety net.

In the CRM: the order moves to CANCELLED (timeline: cause `bot_cancel`, source `api.bot_cancel`, the ticket link as
the reason), a task „Анулирана от Gorgias бот: <number> — прегледайте тикета“ with the ticket link opens (WARNING),
and the cancel is in the audit log. In Shopify (store mode
„Записване в Shopify“ LIVE): the order is cancelled, the ticket link goes into the cancel's staff note and is appended
as a line to the order note (the customer's note is kept; never twice), and the tags `cancelled-by-gorgias-bot` and
`human-check-gorgias-ticket` are added (Shopify's API cannot write timeline comments).

## Replacement / return requests (support inbox)

Owner decision 2026-12-21. The support inbox (a separate app over Gorgias) files a customer's replacement or return
request; a person in the CRM reviews and decides. **The only effect is one task in the CRM** — nothing is sent to a
warehouse or Shopify, nothing is refunded, the order's status does not change.

`POST /requests` with a JSON body (exactly these fields, no others):

```json
{
  "order_number": "1001",
  "email": "<the order's e-mail>",
  "kind": "replacement",
  "reason": "The bottle arrived broken.",
  "ticket_url": "https://<account>.gorgias.com/app/ticket/<id>",
  "inbox_url": "https://inbox.example.com/conversations/<id>",
  "agent": "<agent name>"
}
```

- `order_number`: as in Shopify (`#` optional), exact like `GET /orders/{number}`. A number repeated across stores: the
  most recent order whose e-mail matches.
- `email` (string or `null`): **required to match** the order's e-mail (compared on the server, case and spaces
  ignored, never returned). `null` or a mismatch is a `404` — the same as an unknown number, so order numbers cannot be
  probed.
- `kind`: `replacement` | `return`. `reason`: 1–1000 characters (plain text: control characters become spaces).
  `agent` (string or `null`): ≤ 100, one line.
- `ticket_url` (string or `null`): `https`, host ending with `.gorgias.com`, the same rules as the auto-cancel's
  `ticket_url` (normalised form, no user / port / spaces).
- `inbox_url` (string or `null`): `https` on exactly the host of the CRM's `INBOX_BASE_URL` environment variable
  (no user / password / spaces), given exactly in its normalised form (what `new URL(x).href` gives back) — like
  `ticket_url`, it is stored and linked exactly as given. When `INBOX_BASE_URL` is not set, `inbox_url` must be
  `null`. Anything else is a `400`.
- Key scope `requests:write` (else `403`); an OWNER or ADMIN creates the key (Настройки → API ключове → „Заявки за
  замяна / връщане“). `orders:cancel` is unaffected.
- **Limit:** besides the 120 / minute per key, at most **30 calls per key per hour** on this endpoint — every
  authenticated call counts, whatever its answer — a `400` or `404` too (`429` + `Retry-After`). Counted in the web process's memory like the
  per-minute limit (restarts with a deploy).

Answers:

| HTTP | body | meaning |
| --- | --- | --- |
| `201` | `{"id": "…", "url": "https://<CRM host>/orders/<id>", "status": "pending_review"}` | the task is open; `url` is the order's page in the CRM, where its open tasks are listed (a bare path when the CRM has no `APP_URL` / `RENDER_EXTERNAL_URL`) |
| `409` | `{"error": "duplicate", "message": "…", "id": "…", "url": "…"}` | an open (not resolved) task of the same kind already exists for this order — nothing changed; once a person resolves it, a new request is accepted. `replacement` and `return` are separate |
| `404` | `{"error": "not_found", "message": "…"}` | no order with this number **and** e-mail (also for `email: null`) |
| `400` | `{"error": "bad_request", "message": "…"}` | not a valid body: unknown or missing fields, bad `ticket_url` / `inbox_url` |

In the CRM: ONE task (WARNING) „Заявка от inbox: замяна на <номер>“ / „Заявка от inbox: връщане на <номер>“ (the
number without `#`, kind `inbox_request_replacement` / `inbox_request_return`) on the order, its text holding the
reason, the agent and the links (shown under the task's title on the order page and in Сигнали и задачи, as plain
text; only the ticket / inbox lines the CRM wrote itself become links, after their check passes again — the reason is
never linkified); the audit log gets `order.inbox_request` (actor: the API key, no user). **While such a task is open,
the bot's auto-cancel refuses the order** (`409 not_auto_cancellable`, reason `inbox_request_open`). No answer carries
customer data.

**Link back to the inbox.** When `INBOX_BASE_URL` is set (e.g. `https://inbox.example.com` — the real host is set only
in Render's environment), every Shopify order page shows „Разговор в inbox ↗“ to
`${INBOX_BASE_URL}/go/order/<number without #>` (new tab), and so does each inbox-request task in Сигнали и задачи.
Unset: no link. `INBOX_BASE_URL` must point only at the owner-controlled inbox: order numbers are sent there in the
link.

## n8n

HTTP Request node → Authentication: *Generic Credential Type* → *Header Auth*: name `Authorization`, value
`Bearer <key>` (stored in n8n's credentials, never in the workflow). URL e.g.
`https://<host>/api/v1/stock?sku={{ $json.sku }}`. Treat `404` as "not in the CRM", `429` as "retry after
`Retry-After` seconds".

## Order history

The CRM holds the orders it imported from Shopify (since each store was connected). Older ones answer `404` until
they are imported: Магазини → the store → **Внеси стари поръчки** (N days back, read-only from Shopify). Orders
already fulfilled in Shopify come in as shipped outside the CRM (no work); still-open ones enter the usual queues.
