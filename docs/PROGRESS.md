# Progress log

Claude Code updates this file at the end of every task: what was done, what is next, decisions taken,
open questions.

## Current phase
Phase 0 — Foundation (tasks done; waiting for GATE P0-G1)

## Decisions
- 2026-10-28: Production APIs only, no vendor sandboxes. Staged liveMode per connection (READ_ONLY → DRY_RUN → CANARY → LIVE).
- 2026-10-28: Stack and architecture per CLAUDE.md / SPEC.md. Vendor specs captured on this date.

- 2026-10-29: The GitHub repo is public. No real business data in git (see CLAUDE.md). Companies, stores,
  store codes, vendor accounts and routing are entered in the deployed CRM; only placeholders here.
- 2026-10-29: Hosting on the existing Render account, as new services (web, worker, Postgres) next to the
  existing ones.

- 2026-10-29: Versions pinned at build time: Next.js 16.4, React 19.3, Prisma 7.10 (driver adapter `@prisma/adapter-pg`,
  client generated to `src/generated/prisma`, config in `prisma.config.ts`), TypeScript 6.0 (typescript-eslint
  does not support TS 7 yet), Auth.js `next-auth@5` beta, pg-boss 12, Zod 4, Vitest 5, Playwright 1.63.
- 2026-10-29: Tenant isolation = `accountDb(accountId)` (injects/guards accountId in every query) + forced Postgres
  RLS on every table with `accountId` (`app.account_id` set per operation, `app.bypass_rls` only via `systemDb()`).
  The app must connect as a NON-superuser (superusers bypass RLS). Locally: role `crm_app`; on Render the default
  database user is not a superuser.
- 2026-10-29: pgvector is not a trusted extension: locally it is installed in `template1` (docker/db-init.sql) so
  the app role, the Prisma shadow DB and test DBs all have it. The first migration runs `CREATE EXTENSION IF NOT
  EXISTS vector` (Render allows it for the database user).
- 2026-10-29: Every relation between business tables is a composite FK (accountId, xId) → (accountId, id), so no row can
  point at another account's parent (FK checks ignore RLS). Optional relations use `onDelete: NoAction`; accounts are
  never hard-deleted. AuditLog is append-only (select/insert policies + trigger). Scoped clients disable `$transaction`
  and raw SQL; use `withAccountTransaction` (atomic, accountId injected) / `withSystemTransaction`.
- 2026-10-29: Auth = Auth.js credentials provider, JWT session (12 h) re-validated against the DB on every request
  (`sessionVersion`, `disabled`). 2FA (TOTP) is mandatory for every user, with replay protection; login rate limit
  5 failures / 15 min per email+IP, 20 per IP, 30 per email (only attempts that pass the per-IP limits count
  towards the email-wide one, so one source cannot lock a user out elsewhere); attempts are recorded before the
  check and purged hourly. The client IP
  is the right-most X-Forwarded-For entry (`TRUSTED_PROXY_HOPS`, default 1, for Render's proxy).
- 2026-10-29 (phase audit): people join through single-use invitation links (72 h; OWNER bootstrap 24 h). An admin
  never sees anyone's password or 2FA key: a new person chooses both on the link, an existing user must sign in
  and accept. The invitation page looks the same either way. The 2FA key for a new profile is generated on every
  page view and only travels sealed inside the form (30 min), so previewing a link reveals nothing reusable.
  Residual risk until links are emailed by the app: whoever holds a link (the inviter) could open it first and
  create the profile for that email — invite only people you would also give a password to.
- 2026-10-29: Outbox: `enqueueOutboundInTx` is idempotent per (connectionId, idempotencyKey); a DRY_RUN/REFUSED/FAILED
  row can be re-armed, a SENT/UNCERTAIN/in-flight one never. CANARY daily cap counts per UTC day. Global emergency
  pause: env `OUTBOX_PAUSED=1`; per-account kill switch = OWNER action (Складове и връзки → Аварийно спиране: all
  connections → READ_ONLY + pause, and every request still waiting is HELD with its CANARY confirmation cleared).
  Held requests never leave by themselves: an OWNER releases them explicitly and they are evaluated against the
  current mode (READ_ONLY refuses, CANARY asks again). Lock order is connection row → request row everywhere, so
  sender, kill switch and mode changes cannot deadlock; the CANARY cap counts in-flight and UNCERTAIN sends.
  The sweep fetches new work first with its own limit; parked rows are re-picked only when their condition can
  have changed (next UTC day for the cap, lifted pause).
- 2026-10-29: Re-arming a request and confirming a CANARY request are both conditional writes (status checked at
  write time, connection locked first), so a stale read can never resurrect an in-flight or held request. Leaving
  CANARY re-queues requests that were waiting for a click or for the next day's cap. Phase audit: docs/audits/phase-0.md.
- 2026-10-29: Review.embedding is `vector(1024)` (Voyage voyage-3.5 default size); revisit before P8-01 if another
  embedding model is chosen (changing it later needs a migration on a populated table).
- 2026-10-29: Sidebar per DESIGN.md plus four phase-0 admin entries under Настройки (Фирми и потребители, Ключове за
  достъп, Одит лог, Системни задачи). shadcn/ui components are added when the first complex widget needs one
  (dialogs/tables in phase 1); the phase-0 shell uses Tailwind with the DESIGN.md tokens.
- 2026-10-29: Render Blueprint in region `frankfurt`, plans starter/starter/basic-256mb; migrations run as
  `preDeployCommand` on web AND worker (a failed migration stops the deploy instead of crash-looping); the worker
  also refuses to start if a migration is missing, and the web app refuses to start on an RLS-bypassing DB role.

- 2026-11-02 (owner decision): the tenant is the business GROUP (Account); companies (Company) live inside it.
  Products and stock are group-wide so another company's warehouse can serve an order — recorded in the CRM only
  (no intercompany invoicing yet). Staff can be limited to companies (permission, not a DB wall); owners see all.
  Companies are archived, never deleted. companyId on Store/FulfillmentConnection/Order is nullable until the
  backfill migration has run everywhere; a later migration makes it NOT NULL.
- 2026-11-02: GATE P0-G1 in progress: Render web + worker + Postgres live (Frankfurt); owner enrolment pending.

- 2026-11-02 (P1-01, Shopify docs checked via the Shopify dev docs): client credentials grant confirmed —
  POST https://{shop}/admin/oauth/access_token (form: client_id, client_secret, grant_type=client_credentials),
  works only when the Dev Dashboard app and the store are in the same Shopify organisation (`shop_not_permitted`
  otherwise), token valid 24 h (expires_in 86399), refreshed by repeating the request. Webhooks are signed with
  HMAC-SHA256 of the raw body using the app's client secret (X-Shopify-Hmac-Sha256); deduplicate on
  X-Shopify-Webhook-Id. API version pinned to 2026-10 (latest stable, supported until 2027-10-16).
  WebhookSubscriptionInput uses `uri` in 2026-10. Stores outside the organisation would need the
  authorization-code flow — not built until a store needs it.

- 2026-11-02 (P1-02..06): Shopify 2026-10 schema checks — Customer has no email/phone (use
  `defaultEmailAddress.emailAddress` / `defaultPhoneNumber.phoneNumber`); ProductVariant has no `barcode`
  (use `barcodes(first:N){nodes{value}}`); `Order.risk` is `OrderRiskSummary!` {recommendation, assessments};
  webhook topics ORDERS_CREATE/UPDATED/CANCELLED/EDITED, REFUNDS_CREATE, PRODUCTS_UPDATE, APP_UNINSTALLED;
  `orders/edited` carries `order_edit.order_id`, `refunds/create` carries `order_id`.
  Decisions: webhook bodies are only pointers — the worker re-reads the order/product from Shopify; dedupe key
  is `<storeId>:<X-Shopify-Webhook-Id>`; when one shop is connected in two groups, the HMAC decides which store
  sent it. Webhooks are registered by the worker against `<public web URL>/api/webhooks/shopify`; the web service passes its public URL
  (RENDER_EXTERNAL_URL, or APP_URL) in the job payload — Render's `fromService host` is an internal name Shopify rejects.yaml). Order lines of not-yet-synced variants get a stub StoreVariantLink so the
  product sync / matching queue can attach them later. Manual variant links are never overwritten by auto-match.
  Before approval Shopify edits apply directly (lines, untouched address, cancellation); after approval only
  Shopify's status fields follow and meaningful changes open operator tasks. Test orders are imported ON_HOLD. Saved views in the orders list are URL-based for now (filters live in the query string).
  Phase 1 audit: docs/audits/phase-1.md (query-cost cap, stately queues, import lock, post-approval protection).

- 2026-11-02 (first live store): webhook URL fixed (see above); orders Shopify already reports FULFILLED when first
  imported get the new status FULFILLED_EXTERNALLY (outside the review queue, no tasks on later changes); "last sync"
  shows the time of the last run. Decision with the owner: master products are created from the warehouse catalogues
  (phases 2–3), not from Shopify variants — until then store variants stay unmatched.

- 2026-11-02 (wave 1, parallel agents): FHB v3 adapter (P2-01…P2-08), euShipments adapter (P3-01…P3-06) and the API
  change watcher (P9-01, P9-02) built in separate worktrees, each audited and fixed — docs/audits/wave-1.md; decisions and
  spec findings verbatim in docs/wave-1-notes.md (INTEGRATION_NOTES updated where the code deviates). Nothing calls a vendor
  yet: new connections start READ_ONLY; FHB has no test flag (DRY_RUN only records), euShipments DRY_RUN uses testMode:true.

- 2026-11-02 (wave 2, phase 4): order pipeline state machine (every Order.status change goes through
  src/server/pipeline with an OrderEvent), validator engine (OrderCheck, hard/soft findings, suggested fixes),
  routing rules + admin page, order review screen with editable address, decisions and review records, single/bulk
  Fulfill through the outbox (CANARY confirmation bound to the payload), Shopify fulfillment write-back (store mode
  gate in the sender), alerts/tasks list with email/Telegram providers (off until configured). Audit:
  docs/audits/wave-2.md; notes: docs/wave-2-notes.md.
  Behaviour change on deploy: the check sweep picks up existing IMPORTED orders and moves them to CHECKING, then
  READY or NEEDS_REVIEW (they are only checked, nothing is sent).
- 2026-11-02 decisions with the owner: operators can choose the warehouse by hand (P4-09); companies are grouped
  into product lines, one line per company (P5-00); master products come from the warehouse catalogues.
- 2026-11-02 (wave 3): product lines + master catalogue from a warehouse catalogue, line filter, Excel/CSV mapping,
  coverage (P5-00); manual warehouse choice "Изпрати от" and safe reroute "Пренасочи" (P4-09, database triggers forbid
  two active shipments per order); stock board, inbound creation, Shopify inventory push, off by default (P5-01..03);
  returns and COD boards (P6-01..02); FHB Joy labels, euShipments AWBs, manual shipments and bulk label PDF behind the
  outbox (P7-01..03); AI reviewer with embeddings, policies L0–L2, audit sample, kill switch and rule mining, off without
  ANTHROPIC_API_KEY (P8-01..04). Each track was audited and fixed: docs/audits/wave-3.md; decisions and open questions
  per track: docs/wave-3-notes.md. All migrations are additive (new tables, nullable columns or defaults).
  Open owner questions from wave 3: Shopify app scopes read_locations/read_inventory/write_inventory (for P5-03);
  support address for returns (RETURNS_SUPPORT_EMAIL_TO / RETURNS_SUPPORT_TELEGRAM_CHAT_ID); 14-day return/COD
  thresholds; is FHB's local returns service active (SPEC §11.6); whether L2 autopilot also submits (now: approve,
  then Fulfill by a person); AI high-value default amounts; retention of the AI prompt log; Joy parcel-service codes.
- 2026-11-03 (wave 4, phase 10): the five menu screens that were still placeholders — Товарителници, Тикети от склада,
  Офиси/PUDO/потребители, Справки, Фактури — built from data the system already mirrors (no new vendor writes). New tables:
  ShipmentBoardSettings, FhbTicket, FhbTicketEvent (+ report/directory indexes, pg_trgm for search). Audit:
  docs/audits/wave-4.md; notes: docs/wave-4-notes.md. Owner questions: euShipments cabinet URL for link-outs; FHB: does order
  delivery_point take the delivery-point id or external_code; euShipments per-AWB invoice fields could be read later.
- 2026-11-03 (owner request: full store editing + delete): Магазини → store page has "Данни на магазина" (name, company,
  currency, countries, domain, code; OWNER/ADMIN, audited before/after) and "Архив и изтриване" (OWNER only, new
  permission `stores.archive`). Rules (src/server/store-lifecycle.ts): the code is editable only while the store has no
  orders and no fulfillments (it is in every deterministic vendor id); the domain only while nothing was imported from or
  written to the shop (a domain change clears variant links/locations/inventory mirror and re-runs the connection test →
  webhook registration); a company move changes future orders only and, with matched variants, must stay in the same
  product line. Archive = new nullable Store.archivedAt/archivedById (migration 20261103120000_store_archive, additive):
  reconcile/backfill/sync/test/registration, Shopify inventory read + push (sweep, create, sender), and the API live
  check skip archived stores; webhooks for them are acknowledged (200) and not stored, already stored events become
  IGNORED; a `shopify.removeWebhooks` job deletes our subscriptions (webhookSubscriptionDelete, checked against Admin API
  2026-10) — failures shown with a retry button; a shop still used by another live store keeps them. Archived stores are
  hidden from pickers (routing — unless a rule already names them —, stock board) and listed under a collapsed
  "Архивирани"; orders stay visible/searchable (orders filter shows them as "архивиран"). Restore re-runs the
  connection test. Delete only without orders, fulfillments, write-backs, inventory pushes or routing rules, confirmed by
  typing the code; removes variant links, locations, inventory levels and the vault credential if nothing else uses it.
  A connected store with webhooks is archived first and deleted by the removal job after it succeeded (an OWNER may
  force the delete after a failed removal). Decision: Shopify fulfillment write-backs of an archived store's already
  shipped orders still run (they are not a sync job and keep Shopify's order status right).
  Audit fixes: a domain change resets writeBackMode/inventoryPushMode to READ_ONLY/DISABLED (audited; only an OWNER
  raises them again), marks the store's queued Shopify events IGNORED, and queues a removal of our webhooks on the old
  shop (same credential, `oldDomain` job); events now carry `shopDomain` and the worker ignores one whose shop no
  longer matches the store. The removal job decides the purge from the store (`deleteRequested` + archived), not the
  job payload (jobs are coalesced per store). The intake tries live stores before archived ones; a shop counts as
  shared only with another live store on the same app (same client id). Order imports take `store:<id>` as a shared
  advisory lock, store edits/deletes exclusively, so the "no orders yet" re-check is serialised with a first import.

- 2026-11-03 (fix at the source, owner request): per-country phone rules and master product weights.
  Настройки → Държави lists every country: the euShipments guideline rules (BG RO GR PL CZ HU SK HR) read-only, our
  own rules (CountrySetting.phoneRules, Zod-checked) for the others; normalisePhone / normalisePhoneE164 take the
  group's rule through every caller (euShipments orders and AWBs, FHB orders, Joy labels, order checks, review
  edits); built-in always wins. On the order screen a phone finding of an undocumented country offers
  "Добави правило за <CC>" (pre-filled from the order's phone, live preview, warning to confirm with the warehouse);
  saving re-checks every open (pre-approval) order of the group to that country (25 inline, the rest via
  orders.check). euShipments weight_missing now names the product (`product:<id>.weightGrams`) and the order screen
  offers "Въведи тегло"; the master weight is also editable on Продукти → product page (OWNER/ADMIN/OPERATOR,
  `products.weight`), audited with source/author, and re-checks open orders with that product. Suggestions: euShipments
  get-products WEIGHT (kg), FHB product weight (unit undocumented — shown, one click only), Shopify variant weight
  (`inventoryItem.measurement.weight`, now read by the variant sync). "Попълни теглата от склада" fills only masters
  without a weight from euShipments (conditional update, never overwrites). Optional "Обнови теглото и в Shopify":
  ShopifyWeightWrite, one row per (variant, weight), gated in the sender by the new per-store "Тегло към Shopify"
  mode (DISABLED default → DRY_RUN records the exact productVariantsBulkUpdate payload → LIVE reads back, sends,
  reads back on an unclear answer; raising is OWNER-only). Migration additive (nullable columns, a defaulted column,
  one new table with RLS). Shopify 2026-10 fields checked with the Shopify docs/schema tools. Owner to do: add the
  `write_products` scope to the Shopify app (release + reinstall) before raising the weight mode to LIVE; confirm
  the CY phone format (+357 + 8 digits) with euShipments; then DRY_RUN → check the recorded payload → LIVE.
  Audit fixes (same day): the weight sender refuses a row whose weight is no longer the master weight
  ("superseded") in the claim, right before the mutation and in the stale-SENDING sweep, so an older retry or a
  crashed send can never put a stale weight back over a newer one; tests now cover 5xx/network + read-back,
  backoff → FAILED + task, crash recovery and definite rejections. Weight actions respect company/line scope
  (restricted members: their lines' masters + masters without a line). A custom phone rule must use the
  country's ITU calling code (`calling_code_mismatch`; the form shows it read-only). Lower-case address country
  codes are re-checked too. Decision for the owner to confirm before merge (CLAUDE.md "ask before changing the
  data model of an existing table with data"): the additive columns on Product (weightSource/SetAt/SetById),
  Store (weightWriteMode, default DISABLED) and StoreVariantLink (shopifyWeightGrams) — no existing value changes.
  Before LIVE: run `pnpm check:live` with VARIANT_WEIGHT_READ_QUERY against one store (the mutation args/inputs were
  re-checked in the Admin schema: productVariantsBulkUpdate(productId, variants), InventoryItemMeasurementInput.weight).

- 2026-11-03 Shopify lifecycle write-back (owner request: "the order must be fulfilled in Shopify, and when
  tracking appears it goes back to Shopify and the statuses change"). Per shipment, through the same sender
  (writeBackMode gate at send time, claim, read-back before every send/retry, UNCERTAIN + task, kill switch):
  FULFIL (one per shipment; per-store "Маркирай изпълнена в Shopify" = ON_TRACKING default — unchanged — or
  ON_ACCEPT: fulfillmentCreate once the warehouse accepted it, without tracking and with notifyCustomer=false when
  there is no number yet; choosing ON_ACCEPT is OWNER-only) → TRACKING (fulfillmentTrackingInfoUpdate, one per
  tracking value, notifyCustomer from the store setting; carrier mapped to Shopify's documented spelling, else
  sent as we have it) → EVENT (fulfillmentEventCreate, one per FulfillmentEventStatus: SHIPPED → IN_TRANSIT,
  DELIVERED/COD_PAID → DELIVERED, RETURNING/RETURN_RECEIVED/EXCEPTION → FAILURE; never an earlier status after a
  final one, in our rows or in Shopify → REFUSED "superseded_by_…"). TRACKING/EVENT rows wait in LIVE until the
  FULFIL row is SENT (REFUSED "fulfillment_not_in_shopify" if it never will be). A fulfilment without tracking is
  recognised in the read-back as a Shopify fulfillment that did not exist at our first attempt and holds exactly
  our lines (stored with the request as readBack). Cancelled / re-routed shipments never write (sweep + claim).
  Migration additive: ShopifyWriteBack.kind/value (defaults), trackingNumber nullable, unique widened to
  (shipment, kind, value) — new index created before the old one is dropped; Store.fulfilTrigger default
  ON_TRACKING. Scopes (2026-10 docs): fulfillmentCreate / fulfillmentTrackingInfoUpdate need
  write_merchant_managed_fulfillment_orders (or write_third_party_/write_assigned_fulfillment_orders for
  locations run by a fulfillment-service app); fulfillmentEventCreate needs write_fulfillments; the read-back
  `fulfillment(id)` needs read_orders. Owner to do: make sure the Shopify app has write_fulfillments (release +
  reinstall if it was added), then choose the trigger per store and check the DRY_RUN rows on an order page.
  Audit fixes: (1) any final event already in Shopify (DELIVERED / FAILURE) supersedes the other one; (2) EXCEPTION
  → DELAYED (rank 1.5, not final), so DELIVERED still follows a temporary courier exception; FAILURE only for
  returns; (3) an UNCERTAIN FULFIL keeps its TRACKING / EVENT rows waiting, and rows REFUSED
  "fulfillment_not_in_shopify" are re-armed by the sweep once their FULFIL row is SENT with a gid; (4) a shipment
  cancelled / re-routed after its FULFIL was SENT opens one task "shopify_writeback_orphaned" (marker in lastError);
  the replacement shipment of the same order with the same lines adopts that Shopify fulfillment (read back: not
  cancelled/failed, same lines, not taken by another live shipment) — SENT without fulfillmentCreate,
  trackingNumber cleared so its tracking follows as a TRACKING row; no fulfillmentCancel path; (5) DRY_RUN rows
  re-armed for LIVE drop their request (fresh read-back key); fulfillment read-back pages fulfillmentLineItems /
  events (reverse: true) with pageInfo.hasNextPage — an incomplete page throws (retry before send, UNCERTAIN
  after an unknown outcome). Open for the owner before merge: existing LIVE stores start sending tracking updates
  and status events (DELIVERED may trigger Shopify's customer notification) for shipments of the last 14 days
  with a FULFIL row, and the additive Store / ShopifyWriteBack columns need the owner's OK (CLAUDE.md).

- 2026-11-03 "Откажи в склада" from the CRM (owner request: "if we do not want to use the warehouse panels — how do we
  delete from our CRM? e.g. we make a mistake"). Order page → Пратки: per active shipment a button "Откажи в склада"
  (new permission orders.cancelShipment = OWNER/ADMIN; orders.cancelAtWarehouse stays OWNER/ADMIN/OPERATOR for edits
  and label voids), offered only while the vendor still allows it (FHB raw `pending`; euShipments New / Information
  received / Awaiting pickup and ≤ 14 days — the same rule reroute uses), otherwise "вече не може да се откаже оттук —
  само в кабинета на склада". Label shipments (FHB Joy / AWB) are not offered here: their documented void stays on the
  manual shipment page (link shown). Confirmation dialog with a required reason ("warehouse" codes; new default
  "Изпратена по грешка") + note + acknowledgement; timeline entry + audit. Queued through the outbox with the SAME keys
  as reroute (`fhb.order.delete:<id>`, `delete:<ref>`), marked `warehouseCancel` in the CRM-only payload context; the
  order row lock + the outbox key make a double click / concurrent request one request ("already_requested"); refused
  while a reroute is open. The sender's liveMode gate decides (READ_ONLY refused, DRY_RUN recorded and shown on the
  card, CANARY confirm button, LIVE sent). Vendor confirms (FHB DELETE / read-back gone; euShipments delete effect,
  orders-history "Deleted" or twice "not found" for a CRM delete): shipment CANCELLED, ORDER → BLOCKED (cause vendor,
  src/server/override/cancel-effects.ts) with an info entry "отказана в склада от <user>: <reason>" — so "Изпрати
  отново" (new id) or "Откажи поръчката". Before, a CRM-requested euShipments delete moved the order to CANCELLED and
  an FHB delete did not move it at all. A later "Deleted" never moves BLOCKED on to CANCELLED. Vendor refuses (FHB
  4xx, euShipments delete error — new adapter effect orderDeleteRejected): shipment unchanged, task
  "warehouse_cancel_refused" on the order. Reroute-owned shipments are never touched (reroute flow unchanged).
  "Откажи поръчката": the pipeline's cancel rule now also allows BLOCKED / EXCEPTION / UNKNOWN (user only), guarded:
  no active shipment and (from those states) no vendor write of the order PENDING/PAUSED/AWAITING/HELD/SENDING/
  UNCERTAIN; it is the review 'block' decision (reason required, Review record, BLOCKED_TASK_KIND Shopify task), shown
  as "Откажи поръчката" in the decision bar. No migration. Tests: src/server/override/warehouse-cancel.test.ts, e2e
  tests/e2e/cancel-at-warehouse.spec.ts (DRY_RUN request, confirmed cancel simulated by the real euShipments effect).
  Audit fixes (same day): a delete counts as "CRM-requested" (BLOCKED with attribution, no cabinet task) only when its
  outbox row actually left the CRM (SENDING / SENT / UNCERTAIN) — a DRY_RUN / READ_ONLY / FAILED row followed by a
  cabinet deletion still raises the CRITICAL eushipments_cancelled_at_vendor task (cancel-effects CANCEL_LEFT_CRM).
  A reroute is now refused ("cancel_requested") while a warehouse cancel of the shipment is in flight, and never
  attaches to an existing cancel row. euShipments dialog says plainly that the order can NOT go to euShipments again
  (same `{PREFIX}-{number}` reference) — only another warehouse or cancel; FHB keeps "new id". An euShipments 401 on the
  delete is not reported as a warehouse refusal (no task; card "not sent: credentials"). Explicit accountId on the
  membership/alert lookups. New tests: CANARY confirm path, euShipments 503 → orders-history read-back, FHB network
  error → GET /order 404 read-back, markGoneAtVendor requested/not-requested paths, reroute-after-cancel refusal.

- 2026-11-03 "Съмнителни връзки" (owner report: SKUs were reused — an old product's SKU now belongs to another
  perfume, and the SKU link joined them silently). SKU after prefix stays the only matching key (owner decision); names
  are now CHECKED on every existing link: src/server/products/name-agreement.ts (pure) normalises both names (accents,
  case, punctuation, "Default Title", Cyrillic → Latin + spelling folds, noise words decant/tester/eau/de/…, the
  master's brand, SKUs repeated in a name), keeps volumes in ml and the concentration (EDP/EDT/EDC/extrait) as
  separate signals and compares the core words (typos tolerated; words shared by many masters — brands — weigh less).
  Flag = score < 0.55, or a different volume / concentration; a name that is only the SKU / "Default Title" is no
  signal. Store variant → master name and warehouse product (raw.name) → master name are checked separately.
  New table SuspiciousLink (additive migration 20261103180000, RLS) holds flagged / confirmed links for the screens;
  refreshed batched after the Shopify product sync / product webhook, FHB and euShipments product syncs, manual links
  (matching queue, suggestions, warehouse link screens), catalogue runs and mapping imports. The safety brakes do NOT
  rely on that table: they evaluate live from current names — the Shopify inventory push skips such a variant (or a
  variant whose warehouse product at that location is flagged) with skipped reason "suspicious_link" + hint, and the
  order check adds the SOFT finding order.line_name_mismatch ("Името в магазина и в склада се различават — проверете
  връзката"), never hard. Card "Съмнителни връзки (N)" on Продукти и наличности and on Основни продукти по линии
  (master SKU, both names, score, reasons) + count on the coverage card; actions (new permission products.suspicious:
  OWNER/ADMIN/OPERATOR): "Потвърди (същият продукт е)" stores the confirmation with the product + both names (any name
  change re-flags) and "Развържи" unlinks (audited; a variant is marked matchMethod "unlinked" so the Shopify sync and
  the catalogue auto-link never re-link it by SKU; lines of orders not sent anywhere lose the product). Both re-check
  the affected open orders. Tests:
  src/server/products/suspicious.test.ts; e2e tests/e2e/suspicious.spec.ts (seed tests/e2e/seed-suspicious.ts).
- 2026-11-03 Suspicious links, audit fixes. (1) Same-family products were missed (the containment overlap made any
  subset name agree: "X" vs "X Elixir", "X EDP" vs "X Intense EDP"). The score is now the weighted Dice alone plus
  explicit signals, each its own reason: flanker words (intense/elixir/extreme/absolu/sport/noir/night/profondo/
  limited/edition/prive/oud/very/…, one side has one the other lacks → "flanker"), gender (men vs women incl. the
  Bulgarian forms, both named and different → "gender"; unisex is compatible), numbers other than sizes ("… 2" vs
  "… 3" or on one side only → "number"; a bare "100" equal to the other side's 100 ml is fine), parfum / le parfum /
  extrait as a concentration of its own (not EDP), and a word SUBSTITUTION (each side has a heavy word, weight ≥ 0.5,
  the other lacks → "name"). Extra words on ONE side only (a brand in a store title) are still tolerated unless they
  are flanker words — a one-sided unknown word is deliberately not flagged (brand-style prefixes/suffixes would flood
  the list and stop the stock push). Volumes also parse oz / fl oz (→ ml, rounded to the sold size) and g / гр.
  (2) "Развържи" on a warehouse product now sticks: VendorProduct.unlinkedAt (additive nullable migration
  20261103200000); FHB product sync, FHB apply, euShipments product sync and create effect, catalogue masters phase
  and line auto-link all skip it; a person's own link (warehouse link screens, suggestions, mapping import) clears it,
  the euShipments manual unlink sets it. (3) Confirm is idempotent (conditional update: a second / concurrent click
  returns alreadyConfirmed, audited once). (4) The line filter of the suspicious list / coverage count uses the
  master's CURRENT line, not the copy taken at refresh. Tests added for link_changed, >500-row paging (find + stale
  removal), unlink vs FHB/eu sync and autoLinkLine, vendor-side order finding.

- 2026-11-03 "Активирай продуктите в тази локация" (owner request after the live test: a store with two Shopify
  locations mapped to two warehouses; the push preview only showed the first, because the products are not stocked at
  the second and the plan skips them as not_stocked_at_location). On Магазин → Наличности към Shopify every mapped,
  active location has the button with N = linked variants (productId set, tracked) whose inventory item has no level
  there but is known from another location's level (src/server/stock/activate.ts, one entry per item). OWNER only (new
  permission inventory.activate), a second click confirms the count (the job is not queued when the count changed),
  audited (inventory.activation_queued / _dry_run / _sent / _failed). Writes: inventoryActivate(inventoryItemId,
  locationId) @idempotent(key) — 2026-10 schema/reference checked; no available/onHand (level starts at 0, the next
  push sets the warehouse number). Not inventoryBulkToggleActivation: it toggles one item across many locations (no
  batching for many items at one location), can deactivate, and does not document @idempotent. Own outbox
  (InventoryActivation + lines, new tables only, RLS): the store's inventoryPushMode at send time (DISABLED → REFUSED,
  DRY_RUN → the exact requests stored at creation are shown on the page, LIVE → sent), kill switch / OUTBOX_PAUSED →
  PAUSED, an unmapped location → REFUSED, one open job per store + location (advisory lock), row-lock claim, the write
  client never retries; per item a deterministic key per (store, item, location) (activationIdempotencyKey); batches
  of 50 are read back first (nodes → inventoryLevel(locationId)) so an already-stocked item is "already" (success); a
  userError with a level afterwards is "already", without one "failed" (message shown); an unknown outcome is read
  back (level → activated, else retried later with the same key). After a LIVE success the worker queues the store's
  Shopify inventory read. The preview's "Пропуснати" shows not_stocked_at_location per location with a hint to the
  button. Location names: "#2" / "#3" are the merchant's real Shopify names; owner decision — the CRM shows
  every location exactly as Shopify names it and never replaces it (the mapped warehouse is shown next to it).
  Tests: src/server/stock/activate.test.ts, src/integrations/shopify/inventory.test.ts, e2e tests/e2e/stock.spec.ts.
  Auditor fixes (same day): the job stores the mode the owner confirmed under (InventoryActivation.createdMode,
  additive nullable column, migration 20261103200000) and sends only when that AND the current mode are LIVE — a job
  confirmed as a dry run and raised to LIVE while it waited is REFUSED `mode_raised_after_confirm` (new click needed);
  THROTTLED / HTTP 429 on inventoryActivate (not executed) stops the run and re-arms it in 30 s with the same keys
  without spending an attempt (was: an unknown outcome that used up attempts); lockedAt is refreshed per item and
  finalize/heartbeat require the claim's attempts number, so a long run is not processed twice after a stale re-arm;
  the per-location hint now counts exactly the button's items (tracked, one per inventory item). The 2026-10
  reference excerpt (args, payload, required @idempotent, deprecated stockAtLegacyLocation) is in INTEGRATION_NOTES §6.

- 2026-11-06 Shopify carrier (owner report: an ACS Greece number shown in Shopify as "DHL Express"). euShipments
  shipments now carry the courier name; it maps to Shopify's documented spelling (exact name, or a carrier word in
  it: ACS / Speedy / GLS / DPD / Packeta / Inpost / Cyprus Post / DHL). When the name is none of them (or missing),
  a LIVE FULFIL-with-tracking / TRACKING write-back is held AWAITING_CONFIRMATION `carrier_unknown` and a task
  "Изберете куриер за Shopify" opens; the order page (both designs) shows a banner with Shopify's companies. The pick
  (setShipmentCarrier, orders.fulfill, only for a shipment with a held row, never for a name Shopify knows) is
  remembered per group and courier name (ShopifyCarrierAlias, new table + RLS, migration 20261106120000) and
  releases the person's held rows of that name; a shipment with no carrier gets the company as its carrier. The
  sweep re-checks held rows: gone shipment / superseded number → REFUSED, carrier known now or store not LIVE →
  PENDING, else the task stays open. A held TRACKING row keeps later ones waiting; a number the shipment no longer
  has is never sent. DRY_RUN records as before. No screen yet to list / correct remembered aliases (audit log
  `shipment.shopify_carrier_set` has every pick).
- 2026-11-06 Добави магазин: the form keeps what was typed on an error and names the wrong field (was: every field
  cleared + "Проверете полетата"; usually the domain was the site's own instead of *.myshopify.com).

- 2026-11-09 Само поръчки с таг (owner request after the staff presentation): per store (Магазини → store → "Само поръчки
  с таг", StoreOrderTag, new table + RLS, cascade with the store; migration 20261109100000 also adds the enum value
  AWAITING_TAG — additive). Shopify orders without the tag (case-insensitive) are AWAITING_TAG: not checked (checkOrder
  refuses, recheck skips), not reviewed, never sent, out of every orders tab incl. "Всички", Начало and reports; shown
  in the "Чака таг" tab (only while non-empty). The tag appearing (Shopify re-import) → tag_added → IMPORTED. Tag
  removed before anything was queued (IMPORTED…READY, APPROVED, SUBMIT_FAILED) → tag_missing → AWAITING_TAG (an
  approved one takes Shopify's new data); already queued/sent → untouched + task shopify_tag_removed_after_send.
  Saving the setting (stores.manage) re-sorts the store's not-yet-sent orders, each decided in its own transaction
  under the import locks; saving again repairs an interrupted re-sort. Backstop guard store_tag_missing on approve,
  queue, release and restart (AI autopilot, bulk fulfil, a released hold, a restart). ON_HOLD orders are left to
  the operator (released only with the tag). Waiting orders keep their stock reserved (Shopify counts them sold).

- 2026-11-10 Обща наличност + противосаботаж (owner request). Stores of a line that sell from one warehouse (their
  Shopify location mapped to it) already share one sellable number (warehouse − CRM reservations of orders not yet
  inside the warehouse numbers). New: (1) fast sync — a 1-minute cron (stock.fastPush) takes the products of every
  order changed since its previous run (Order.updatedAt, new index; 3-minute overlap so late commits are never
  missed; cursor StockSyncCursor), plans only those products for every store selling them (reservations read only for
  them) and queues one InventoryPush per store at once (trigger "fast"). Nothing is written on the order paths; a
  variant re-linked to another master bumps its open orders' updatedAt so the move is seen. Any push younger than
  PUSH_PLAN_TTL_MS takes the numbers of the moment it is sent (older ones still expire); after a SENT push our copy
  of Shopify's numbers follows, so the next run sees nothing to resend. A store whose push is still open keeps the
  run's window (cursor not moved, up to 15 min) and a push waiting for its retry is sent at once. Pushes run 6 at a
  time.
  The 10-minute full push stays as the safety net. (2) Противосаботаж per product line (LineStockGuard: on/off, max
  units of one product, max units in the order): a new Shopify order above a limit is QTY_HOLD — reserves nothing,
  tab "Подозрителни", task order_qty_hold; "Одобри" → review (or AWAITING_TAG), from then on reserved; "Откажи" →
  CANCELLED. Settings → "Синхронизация на наличности" shows the guard per line and the groups (warehouse → stores
  with their push mode). Returned parcels give units back when the warehouse books them in (its own stock).
  Migration 20261110100000 (enum value, LineStockGuard, StockSyncCursor, index Order(accountId, updatedAt); additive).
  Not covered by the fast sync (the 10-minute push covers them): a line removed from an order, a relinked product, a
  new warehouse snapshot, more than 3000 changed products in one run.
- 2026-11-10 follow-ups (live test): paid-in-full orders (nothing outstanding, total > 0) are never quantity-held, and
  a held order that gets paid is released by the import; the fast sync sends every line of the changed products to
  stores where an order changed (Shopify moved its own number there: a sale, a cancel with "Restock"), the sender's
  read deciding what differs. Shopify write-back of a shipment Shopify split over several locations: its lines are
  moved (fulfillmentOrderMove) to the location mapped to the warehouse the parcel left, then one fulfillmentCreate;
  FULFIL rows failed earlier with "multiple_locations" are re-armed once by the sweep.

- 2026-11-10 "Липсващи артикули" (Поръчки → Липсващи артикули): a Shopify order tagged out_of_stock (by a person)
  is followed from the import (OrderStockWait). Every 2 minutes (stock.waitEvaluate) the free units per warehouse,
  after every OTHER order's reservations, are shared among the followed orders oldest first, each taking its lines
  from ONE warehouse. out_of_stock + every missing item in an open CRM inbound request → "Чака зареждане" (tag →
  waiting_for_stock); waiting → PARTIAL (task per new item back) → READY (task once; an out_of_stock order whose items
  all came back is READY too) → "Потвърди" sets the store's confirmation tag (none: only the flow tag is removed) and
  the import moves it into review. Tags go to Shopify through the ShopifyTagWrite outbox (writeBackMode gate; read →
  tagsAdd → tagsRemove, idempotent; our copy follows). Needs the write_orders scope (GATE: add it to the app version,
  release, approve in every store). Only CRM inbound requests count (FHB/euShipments have no list of requests made in
  their portals). Design choice: an older order that is partly covered keeps its units even if its other items never
  come; a younger order needing them waits (FIFO).
  Migration 20261111100000 (two new tables; additive).

- 2026-11-11 missing items follow-ups: the flow's tags match whatever the spelling ("Waiting for stock" =
  waiting_for_stock); orders tagged before the feature (or with a missed webhook) are found every 2 minutes by their
  tags; confirming an order a person held (ON_HOLD) releases it into review once Shopify has the confirmation tag (in
  the name of the person who confirmed). Automatic out_of_stock per store (Липсващи артикули → settings,
  stores.manage; Store.outOfStockAutoTagSince, migration 20261111120000, additive): a new order (since it was switched
  on, within its first day, LIVE stores only) that no ONE warehouse of its line can fill — counting its own reserved
  units, after the waiting orders' share — gets the tag by itself, once; unknown products, stale or missing warehouse
  numbers are left to people. A confirmed release only lifts a hold older than the click (otherwise a task). Tag
  comparison (incl. the store's confirmation gate) ignores case, spaces, underscores, hyphens. The tag search for
  untracked orders runs every 30 minutes.

- 2026-11-11 HUF cash on delivery is rounded to the whole forint (half-up) before it goes to a warehouse (FHB v3,
  euShipments, Joy manual labels); the COD board, reports and shipments show/expect the rounded amount; the order
  page shows the Shopify amount with "(към склада: …)". Начало "С грешки" now opens the new orders tab "С грешки"
  (orders with an open task), the same definition as the card.

- 2026-11-11 Couriers Shopify does not list ("Друг куриер": own name + tracking link template). Shipments the
  warehouse sends without a courier (null, "" or spaces): the courier picked once is remembered per warehouse
  connection + destination country + company (ShopifyCarrierAlias key `NOCARRIER:<connection>:<CC>:<company>`,
  upper-case so no typed name can match it); the shipments waiting with the same key are released at once and the
  next ones take it by themselves (also in DRY_RUN). Changing or forgetting a remembered courier needs
  stores.manage; Настройки → Линкове за проследяване lists them with "Забрави" (audited).
- 2026-11-11 Shopify tokens (cached in memory up to 24 h) keep the rights the app had when they were issued: a
  right approved later (write_orders) was still reported missing. "Тествай връзката" now always takes a new token,
  the hourly scope refresh re-reads once with a new token when something is missing, and an ACCESS_DENIED drops the
  cached token (the request itself is never re-sent). Open (later task): ACCESS_DENIED still counts as "rejected
  before execution" for fulfillment write-backs; Shopify does not document that a mutation never runs when a
  nested field is denied — classify it as definite only with no data and root-level error paths.
- 2026-11-11 "Провери в склада": a deploy restarted the worker inside an euShipments create-order; the request went
  UNCERTAIN ("worker stopped during the vendor call"), the order stayed "На опашка", it was not at the warehouse and
  nothing could send it again. On the order's shipments an OWNER/ADMIN now asks the worker to look it up
  (src/server/outbox/recheck.ts) — only for create-orders cut off by a stopped worker whose read-back is a lookup
  by our reference (euShipments orders-history, FHB GET /order), LIVE/CANARY call and connection, not paused, the
  shipment still QUEUED/SUBMITTING, 15+ min after the call began. Found → SENT; absent → PENDING through the gate
  (CANARY confirmation cleared); failed/deleted there → stays UNCERTAIN. Never automatic (an automatic version
  was dropped after the audit: old and person-handled requests, DRY_RUN, updates/deletes). The sender's finalize
  is fenced by the attempt; a SENT request resolves its "unknown result" task. Not offered when a person already
  closed that task; a failed check is shown on the order and noted on the task; a reference deleted at the
  warehouse is left to a person. Open (later task): one overall deadline for a vendor send (incl. the FHB client's
  semaphore wait and 429 retries), so the 15-minute rule is enforced, not assumed.
- 2026-11-11 Phones: the Italian mobile 392 783 8955 went out as +392 783 8955 (it begins with "39", Italy's code).
  FHB/E.164: in a country WITHOUT a trunk prefix a number of at most the longest national length stays national
  (IT 10, GR 10, PL/CZ/ES/PT/LU 9, DK/NO/CY/MT/EE/LV 8; a group rule without trunk: 10); countries with a trunk
  prefix are unchanged (their national numbers are written with "0…"). euShipments rules: a number whose own
  length is a valid national length is read as national (only custom rules can be affected). Tests per country.
- 2026-11-11 "Липсващи артикули": units back in stock go to paid orders first (Shopify financial status PAID or
  PARTIALLY_REFUNDED; AUTHORIZED/PENDING are unpaid), then oldest first — within the waiting orders, and within the
  new orders of the automatic out_of_stock (the waiting orders are served before new ones, as before). An order
  already READY keeps its units (a later paid order never takes them).
- 2026-11-11 Order page: a square link icon opens the order in the store's Shopify admin in a new tab.
- 2026-11-11 Speedy offices (orders to BG on an euShipments warehouse). The checkout writes the office into the
  shipping address line 1: `Office Speedy [<speedy id>] <NAME>: <address>, <city>, <zip>, BG`. The euShipments API
  takes `recipient.officeId` = the ID from GET /offices-by-courier (mirrored in EushipmentsOffice; its
  COURIER_OFFICE_ID is now stored as `courierOfficeId`). Recognised (src/integrations/eushipments/speedy-office.ts)
  and matched to ONE office of the order's courier: by `courierOfficeId` = the bracket number when the name agrees,
  else by the exact normalised name; ambiguous / none / no courier → block "office_unresolved" (never sent as an
  address). Order page "Доставка": До адрес / До офис + office search (Order.deliveryOffice; null = automatic).
  Other countries unchanged. Open: confirm on production data that Speedy's bracket id equals COURIER_OFFICE_ID
  ("Офиси, PUDO" shows it after the next office sync); until then the name match carries it.
- 2026-11-11 "lost the tag Confirmed after it was sent" task on an order whose Shopify tags had it: an app rewriting
  the tags made one import see the order without it. The task now closes by itself when an import sees the tag
  again. Open (owner decision): the same transient rewrite sets an APPROVED, not yet sent order aside
  (AWAITING_TAG), so it has to be reviewed and approved again.
- 2026-11-12 Наличности failed with "Unable to start a transaction in the given time" during a burst of Shopify
  webhooks: every scoped query holds a pooled connection for its RLS transaction and pg's default pool is 10. Pool
  per process is DB_POOL_MAX (5–50, default 10, set in render.yaml). 2026-11-12: the basic-256mb database went down under
  load (P1001 during a deploy, then Unavailable); every connection costs its memory, so the pool stays 10 (raised only after watching it under load). The owner upgraded it to basic-1gb in Render; render.yaml says the same (a blueprint sync
  would otherwise try to change it back). Missing bg/en label stock.push.trigger.fast added. The real failure
  of Наличности with 4000+ masters: one read of every master × its variants in every store passed PostgreSQL's 32767
  bind parameters ("query parameter limit exceeded"). The board now reads the ids first, then the rows in chunks
  (≤ ~20 000 parameters each); 4500 masters × 12 stores load in ~2 s locally. The stock-alert sweep
  (discrepancies.ts) now reads flat and joins in memory. Open: stock/push.ts, stock/activate.ts and
  lines/suggestions.ts still read one store / line with a nested relation (fails around 16k rows per store or line).
- 2026-11-12 Speedy offices without a default courier for BG: the "Доставка" search lists the offices of every
  office-delivering courier of the country with the courier's name; the office a person picks decides the courier
  (stored in Order.deliveryOffice.courierId, sent as courierId). Nothing is picked automatically.
- 2026-11-12 Phones with several national prefixes: Lithuania moved from 8 to 0 in 2025 and orders come with both.
  The built-in LT rule (FHB/E.164) takes "0,8"; a country's own rule (Настройки → Държави) accepts several prefixes,
  comma-separated (up to 4). The longest prefix that leaves a valid length is dropped; a national-style number is sent with the
  first prefix; one digit short is refused (never sent with the prefix inside). FHB/E.164 knows LT's national length
  (8): a prefix after +370 is dropped, another length is refused. One-prefix countries behave as before. pg-boss
  pools: worker 5, web 2.
- 2026-11-12 euShipments "not found" never cancels any more: an owner-reported order was in the cabinet in "Information received"
  while orders-history kept answering "not found"; after two such polls the CRM cancelled the shipment, blocked the
  order and its task said to send it again (a duplicate). Now "not found" only opens a task ("check the cabinet, do
  not send again"). Shipments the older code gave up ("not found at euShipments", cancelled, order still BLOCKED by
  it, no other active shipment) are still asked for 14 days and made active again when orders-history lists them
  (not as deleted): order BLOCKED → ACCEPTED (cause vendor_reinstate, system only), tasks closed, an orphaned Shopify
  fulfillment is theirs again (its refused Shopify rows go out again). If the CRM had asked to delete it, or the
  order was handled since (latest event is not that block, another active shipment, re-routed), nothing changes and
  one CRITICAL task says it is live in the cabinet (possible double). Old "send it again" tasks are retitled.
  A delete the CRM sent with a lost answer is still confirmed by "not found" twice. Read-back after an unclear
  create no longer trusts "not found" (stays UNCERTAIN); after "Провери в склада" an OWNER/ADMIN who checked the
  cabinet can press "Проверих в кабинета — няма я, изпрати" (euShipments only; also after a timeout whose read-back
  could not decide). An order whose earlier euShipments shipment was given up on "not found" is not sent again
  (any warehouse, any reference) while that shipment's task is open. The delete read-back no longer takes one
  "not found" as the delete. The "not found" task waits for a second poll 30+ min after the send and closes by
  itself when listed. A failed pre-send orders-history check is a plain retry (create-order never left). Open: ask euShipments why orders-history does not
  list orders in "Information received" — the pre-send check relies on it to prevent duplicates.

- 2026-11-13 FHB: "Откажи в склада" / "Пренасочи" of an order a colleague had cancelled by hand in ZOE was refused
  (NOT_EXISTING_ORDER_ERROR — ZOE renames it "{id}#STORNO#…") and the reroute stuck. Now the FHB delete looks the
  order up among rejected orders: cancelled in ZOE = the delete is done (shipment CANCELLED, the reroute completes).
- 2026-11-13 Order page "Провери задачите": the order's open tasks are checked against what the CRM records now and
  those whose cause is gone are closed with a note (src/server/order-tasks.ts: "the warehouse refused the cancel"
  once every shipment a refusal is about (refusal events / refused re-routes) is cancelled by the warehouse's word — not on euShipments "not found"; failed /
  unclear Shopify write-backs; an orphaned Shopify fulfillment once a live shipment took it over for real).
  reroute_uncertain, warehouse_cancel_not_blocked and kinds without a rule are closed only by a person. Thumbnails
  load only from cdn.shopify.com; a removed Shopify image shows until the order is updated again. Orders list: prepaid rows on a pale green
  background. Order items: a thumbnail (Shopify line's variant image — `image { url(transform) }` now in the order
  query, so orders imported or updated from now on; else the product's own first image).
- 2026-11-18 "Позволи за тази поръчка" for a phone (src/server/review/phone-waiver.ts, OrderPhoneWaiver — new table,
  additive migration): on a phone block (order / euShipments / FHB), anyone who reviews orders can allow the order's
  phone as written with a reason; the dialog shows exactly what goes to the warehouse. Only numbers with a country
  code; bound to the exact phone; audited; a "Разрешено" warning replaces the block and can be taken back.
- 2026-11-18 Shipments the warehouse cannot fill (src/server/stock/stuck-shipments.ts, with the stock alerts every
  30 min): an FHB shipment "Приета от склада" 6+ hours after the send, with no status news for an hour, whose
  warehouse's fresh snapshot shows not one unit of an item it carries (its own FulfillmentLines; physical 0, free 0)
  gets one CRITICAL task per order — "пренасочете към X" when another (not READ_ONLY) warehouse of the line has the
  whole order, else "откажете в склада с причина „Няма наличност“"; it closes by itself when the shipment moves on or
  the units are back. euShipments: its one available number already leaves out accepted orders (owner: both
  warehouses hold the units), so 0 alone proves nothing — there the task opens only after a day without a new status
  and says "проверете в кабинета". Movement = the shipment's latest status event. Nothing is cancelled
  automatically: a person checks and cancels with „Няма наличност“. A warehouse cancel with the reason „Няма наличност“, once the
  warehouse itself confirms it (never on euShipments "not found"), restarts the order (BLOCKED → IMPORTED as the
  person who asked, "follow" mode — never rolls the cancel back) and queues the out_of_stock tag, so it lands in
  „Липсващи артикули“; when that cannot happen (store not LIVE to Shopify, the store-tag guard) the order stays
  BLOCKED with a task to do it by hand.
- 2026-11-18 (owner report): after a "Няма наличност" cancel the order started over, but the next Shopify import saw the
  Shopify fulfillment the CRM itself had written (for the cancelled shipment) and moved it to "Изпратена извън CRM";
  the store's "Confirmed" tag stayed. Now the order query reads `fulfillments { id status }`, and only a live Shopify
  fulfillment the CRM did not write (gid not on a SENT FULFIL write-back) means "shipped outside the CRM" (without
  the list: outside, as before). The move to „Липсващи артикули“ also removes the store's confirmation tag (the flow
  sets it again when the order can ship). "Започни отначало" works from "Изпратена извън CRM" only when the CRM wrote
  a Shopify fulfillment for a shipment cancelled at the warehouse AND every live Shopify fulfillment of the order is
  the CRM's own (the stored order must list them), and follows an out_of_stock tag at once. The Shopify fulfillment
  itself stays (never cancelled by the CRM): a later shipment of the same lines takes it over, or a person cancels
  it in Shopify.
- 2026-11-18 (owner report): an old order (14.10, fulfilled and paid, archived) appeared because its customer reopened the
  expired order-status page — Shopify records that as an update, the webhook imported the order for the first time
  as "Изпратена извън CRM" (correct) and raised "cash on delivery but nothing outstanding". That task is no longer
  opened for an order Shopify already shows fulfilled, and "Провери задачите" closes it once the order is shipped
  or cancelled.
- 2026-11-18 Cancelled orders stayed under "С грешки": their task "blocked in the CRM but still open in Shopify —
  cancel or refund it in the shop" was never closed after the shop did it. The alerts sweep (every 10 min) and
  "Провери задачите" now close it once Shopify shows the order cancelled, voided or refunded.
- 2026-11-18 (owner report): a „Няма наличност“ cancel was refused (FHB NOT_UPDATABLE_ORDER_ERROR, already in work) and
  the warehouse shipped the parcel after all; the "складът отказа да откаже" task stayed. It now closes (button and
  the 10-min alerts sweep) when every refused shipment is cancelled by the warehouse's word or — for a no-stock cancel
  only — shipped. Any other reason (customer cancelled…) keeps it. Also: the orphaned-fulfillment task closes by
  itself when the new shipment takes the Shopify fulfillment over.
- 2026-11-18 „Блокирани в склад“ (owner request; real case: euShipments orders in "Awaiting pickup" for days, emails
  unanswered). src/server/warehouse-cases/: a shipment the warehouse accepted but has not handed to the courier
  (euShipments ACCEPTED; FHB ACCEPTED/PROCESSING) is stuck from `flagHours` after the CRM sent it (Sat/Sun not counted
  by default). One case per company × warehouse; levels 12 h watch / 24 h first email / 48 h reminder / 72 h final
  notice + decision (owner: shipped or cancelled within 2–3 days), per company in Настройки → Мейли към склада
  (CompanyEscalationSettings: company Gmail, To/Cc/escalation addresses, hours, discount %, customer template).
  Stage 1 = copy / paste: the CRM assembles English plain-text emails (src/lib/warehouse-case-emails.ts), a person
  sends them from the company's Gmail and presses „Изпратено“, pastes replies, and writes to the customer
  (replacement / refund / discount code typed in). One task per warehouse while an email is due (CRITICAL at the
  decision level); the case closes when every shipment moved. Order page banner. Nothing is cancelled or sent by the
  CRM. SkuIncident: a no-stock cancel / re-route of an euShipments shipment keeps its unit out of sale there (counted
  as reserved in crmReservations → push, missing-items, board; subtracted in routing); two within 14 days freeze the
  product at that warehouse; unlocked by a reply "we have it" (ticked order) or by hand with a note. FHB physical is
  honest, so no incident there. Migration 20261118200000_warehouse_cases: five new tables only. Next (owner): Gmail
  API sending after approval, then reading replies; daily report.
- 2026-11-19 „Изпрати замяна“ (owner request: a free new parcel when one arrived broken / incomplete / wrong / was
  lost). Built on Ръчни пратки (a MANUAL order M…, same checks / approval / Fulfill): the order page button opens
  „Нова пратка“ filled from the order (company, recipient, products at price 0, no COD; all editable), a reason is
  required (damaged / missing item / wrong item / lost / other + text). Stored in ManualShipment.params.replacement
  (no migration); the order gets the tag `replacement`; both orders show the link (src/server/labels/replacement.ts).
  The header „Създай“ menu now opens Ръчна пратка and Приемане на стока (it said „скоро“).
- 2026-11-21 A manual order without a template takes the Shopify order number it is for (optional, "#" dropped):
  kept as the tag `shopify:<NUMBER>` (no migration), found by the order list search and the global search, shown on
  the order page with a link to that CRM order when it exists (src/lib/shopify-ref.ts).
- 2026-11-23 Quick stock check in „Нова ръчна пратка“: under each product line, its units in every warehouse of the
  member's companies (physical, and free = the number „Провери“ checks: stored sellable minus SkuIncident holds),
  plus the totals (src/server/labels/stock-view.ts). A Shopify number shared by two stores of one company is shown
  without a link.
- 2026-11-23 „Общо в складовете“ on Продукти → Наличност: units per warehouse and per company at a glance (physical,
  free as on the board, products with stock), over the board's products (line filter, archived products out, first
  link per product and warehouse); flat reads (bind-parameter limit) and a failure never takes the board down
  (src/server/stock/totals.ts). Real order numbers / company names removed from comments, tests and docs (public repo);
  one remains in an applied migration's comment, which cannot change without breaking its checksum.
- 2026-11-23 FHB carrier events (owner report: FHB keeps orders "sent" while DPD already returns them). Each
  `tracking_events` entry is stored once (FulfillmentEvent source `fhb:courier`, keyed by date|code|carrier code|text;
  the sync re-applies an order when a key is new). The order page shows the latest carrier status (FHB, or the
  carrier text euShipments sends). A recent (≤14 days) return to the sender on a parcel FHB still calls sent opens one
  task `parcel_returning` (decided from what is stored, in the same transaction; a closed task stays closed); it closes
  when the order leaves SHIPPED or a replacement is sent. The CRM status is unchanged (FHB's own return decides).
  Carrier events are not warehouse movement for the no-stock check. src/server/fhb/courier.ts.
- 2026-11-23 Нова ръчна пратка: the product list became a search (SKU, name or warehouse code, the whole catalogue,
  archived left out); lines carry their own id so a removed line never hands its picker to the next.
- 2026-11-23 Products created directly in a warehouse (ZOE / the euShipments cabinet) stayed unlinked warehouse
  products (no master with that SKU), so an inbound could not find them however long one waited. After every
  product sync, unlinked products of a warehouse whose catalogue is the line's source (a finished „Каталог“ run)
  become masters of the line, by the catalogue's own rules (at most 200 per run, database only; a removed link is
  never redone) — src/server/lines/catalogue.ts adoptNewWarehouseProducts. „Нова доставка“ has „Обнови продуктите от
  склада“ (one product read of that warehouse; the queue keeps one job per warehouse). A warehouse that never had a
  „Каталог“ run is not adopted automatically: run it once from Линии.
- 2026-11-23 euShipments cancel by euShipments' own order id (DELETE /orders/{id}) when the create returned one;
  references are not unique there (owner case: a delete by reference was refused for an order in Awaiting pickup).
- 2026-11-23 „Order stuck in SHIPPED for over 240 h“ filled „С грешки“ with 130+ parcels that were moving. A shipped
  order is now a task only when the carrier / warehouse has reported nothing for 5 days (SHIPPED_QUIET_DAYS); a
  carrier event closes it, and it comes back if the parcel goes quiet again (only a person's close is final).
- 2026-11-23 Excel import in „Създаване в склада“: a template per warehouse type with exactly its columns (FHB: SKU,
  name, EAN, photo, HS code, country; euShipments: SKU, name, barcode, weight g, length/width/height mm, HS code),
  every row checked before anything is written (limits from the vendor references), then each row becomes / completes
  a master of the line and is created in the warehouse through the existing writers (outbox, live mode). Max 200
  rows, 2 MB. src/server/products/import.ts.
- 2026-11-23 New warehouse products of a warehouse that is NOT the line's catalogue source (owner: one warehouse is
  the source, the others are matched to it): after a product sync, only rows created after the line's first finished
  „Каталог“ run AND after the first completed product sync that ran the adoption for that warehouse (a watermark
  stored once per line as a sync-state row, resource/kind "adopt:<lineId>", hidden on the FHB page) become masters;
  its older unmatched products stay as they are. The creation time comes from the row id (Prisma cuid v1: "c" + ms in
  base 36). No migration. "New" = first returned by the vendor after the watermark: if a vendor list starts returning
  older products it used to omit, those count as new. Products created between the line's run and the first sync
  after this deploy are not adopted automatically — „Добави като основен продукт“ covers them.
- 2026-11-23 „Нова доставка“ also finds the warehouse's products without a master (by code or name) with „Добави като
  основен продукт“: one row through the same rules as the „Каталог“ run (an existing master of the line with that SKU
  is linked, never renamed; another line's SKU or a person's removed link is refused). inbound.manage + lines.catalogue.
- 2026-11-23 „Добави като основен продукт“ took ~1 min per click in production: it ran autoLinkLine (the whole
  line) in the web request. Now up to 200 rows per click („Добави всички (N)“, chunks of 50, a failed chunk is
  reported and the rest go on, one audit entry) and the line's auto-link runs in the worker (queue lines.autoLink,
  stately per line; an enqueue failure only logs).
- 2026-11-24 „С грешки“: each order's tasks can be closed right there („Затвори задачите“ with a preset reason or a
  note; also for the selected orders in the bulk bar, max 100). Each task is resolved as on „Задачи“ (note, audit); a
  closed stuck-order task is not raised again while the order stays in that status.
- 2026-11-24 FHB cancels an order it will not ship (ticket: "not able to send the order with COD to Cyprus") by
  moving it to the carrier "STORNO OBJEDNAVKY" with status still "sent". Now: shipment CANCELLED, order EXCEPTION
  (only that may follow SHIPPED; a person cancels or sends it again), one task. Not in the FHB reference.
- 2026-11-24 euShipments: a cancel / reroute refused because the order is already gone counts as cancelled only on
  euShipments' exact word: 404 "does not exist" for our own euShipments id, or orders-history Deleted for our reference
  carrying our AWB (INTEGRATION_NOTES §4.3). Otherwise the refusal stands (never a duplicate shipment).
- 2026-11-24 A shipped order whose carrier says it was handed to the recipient (GLS "Podpísané na papieri", FHB still
  "sent") is not stuck: the sweep skips / closes its task, and the order page marks the courier line "доставена".
  The CRM status is not changed by carrier text (the warehouse decides DELIVERED).
- 2026-11-24 „Нова ръчна пратка“: name, phone, country, street, city and postcode are required (red "*", marked red
  and named when missing); the COD box is red at 0 and creating with 0 COD asks for a confirmation.
- 2026-11-24 „Обнови от Shopify“ on an order (stores.sync): re-reads that one order now (queue shopify.refreshOrder,
  one per order); an APPROVED order not yet sent goes back to review first so its amounts follow Shopify. Order
  totals use Shopify's current amounts (currentTotalPriceSet / currentSubtotalPriceSet) after edits.
  The refresh re-applies the same Shopify version (force; never an older one): an edit that came while the order was
  past approval was only recorded, and is applied once the order is back in review. Known limit: a phone changed in
  Shopify while approved is taken as an operator edit after the reopen (kept, not replaced). Orders before approval
  whose current total differs from the original are re-checked once after deploy (fingerprint includes the total).
- 2026-11-24 Order comments (owner request): a „Коментари“ card on the order page (date, time, author; never edited)
  and the latest comment under the status in the orders list. New table OrderComment (migration
  20261124120000_order_comments: one new table with RLS, nothing existing changes). Write: alerts.manage roles.
- 2026-11-24 „Прикачи към поръчка от Shopify“ on a manual order (optional, orders.fulfill): search the Shopify
  order by number (same company; prefilled from the typed Shopify number); the manual shipment moves to that order
  (its lines by product, or the whole order for a label parcel), the order follows it (pipeline cause manual_link),
  its open tasks close, Shopify gets the tracking through the usual write-back; the manual record → CANCELLED with a
  link. Refused while the Shopify order has a live shipment, a warehouse write or a Shopify write-back on its way, while
  the manual shipment has a write / reroute on its way, when the parcel does not cover the whole order, when the order
  is cancelled / voided / refunded in Shopify, or (unless confirmed, then a task) when the COD differs. Only the tasks
  the shipment answers close (also those on the order's old refused shipments). Label parcels reserve no stock.
- 2026-11-24 „Нова ръчна пратка“: „Поръчка от Shopify“ — search an order (number / customer) and fill the form from it
  (recipient, country, lines with prices, COD in the destination currency, Shopify number); optional fields moved to
  the bottom; the default country follows the company (its stores' first country) until a person changes it.
- 2026-11-24 Orders store filter: a multi-select grouped by product line, alphabetical (`store=a,b`, `store=all`).
  „Моите магазини“ (settings, every member): the list starts with those stores. New table MemberStorePreference
  (migration 20261124200000_member_store_preferences: one new table with RLS).
- 2026-11-24 euShipments: an AWB answering `canceled/deleted` (GET /get-status, unique per parcel) is exact proof of a
  delete — used after a refused delete and by an hourly read-only check (queue eushipments.awbCheck) of live shipments
  of orders with an open task: deleted → shipment CANCELLED, order BLOCKED (confirmed cancel, or a task).
  „Складът я е изтрил — потвърди ръчно“ after a refused cancel: a person confirms with a note (audited).
- 2026-11-24 A no-stock cancel confirmed by the warehouse also tags the Shopify order `cancelled by warehouse <name>`
  (with out_of_stock, the store tag removed as before).
- 2026-11-24 „Провери задачите“ closes the sweep's order-state tasks (submit failed, blocked, unknown, stuck) as soon as
  the order left that state. Attaching a manual shipment finds the manual order's live shipment when its ManualShipment
  has no shipment id; an order cancelled in the CRM is final and refused.
- 2026-12-01 API feedback from the bot's team: `is_tester` also from the name ("TESTER"); `brand` filled from the
  Shopify product's Vendor on the product sync (empty only); an order shipped outside the CRM shows Shopify's own
  parcel (`source: "shopify"`, tracking with the e-mail). The order query now reads the fulfillments' trackingInfo.
- 2026-12-01 Read-only API for the support bot (Gorgias / n8n), docs/api/README.md: `GET /api/v1/stock` (sku / barcode /
  q), `POST /api/v1/stock/batch` (≤ 50), `GET /api/v1/orders/{number}`, `GET /api/v1/openapi.json`. Keys: new table
  ApiKey (migration 20261201090000, RLS; only the SHA-256 stored; scopes stock:read / orders:read; shown once,
  revoked at once; audited), managed in Настройки → API ключове (OWNER / ADMIN). 120 req/min per key (in memory, one
  web instance). Stock numbers = the stock board's (reservations + blocked units); no customer data in any answer.
- 2026-11-26 Product Excel import into euShipments also takes euShipments' own import file (owner: "it imports in
  their cabinet, ours refuses it"): name, barcode, length/width/height (cm), weight (kg), reference number (= SKU;
  the connection's prefix is stripped so an existing master is found), description ignored; cm / kg converted to
  mm / g (decimals with a dot or comma in those columns only). Weight goes to euShipments in whole hundredths of a kg
  (their numeric(15.2)).
- 2026-11-26 Production: the owner raised fulfillment-crm-web to Standard (1 CPU, 2 GB) after out-of-memory restarts
  on 23, 24 and 26.11 (512 MB starter at 60–80 % all day); render.yaml `plan: standard` so a Blueprint sync keeps it.
- 2026-11-25 Orders store filter is one choice, applied at once (owner request): „Моите магазини (N)“ (default, no
  `store` in the URL), „Всички магазини“ (`store=all`) or ONE store (`store=<id>`, only its orders); the member's
  stores first, grouped by line, the others under „Други магазини“. The choice survives opening an order and coming
  back; a store link outside the current company / line counts as no choice. A search with no hit in the current tab
  names the tabs where it is („Намерена в:“). Search still follows the store choice (decision: no silent widening).
- 2026-11-25 Deleted at euShipments, then shown live again by a stale orders-history status (before the poller fix): the
  hourly AWB job opens one task per such shipment (nothing changed automatically — a delete by reference is not exact
  proof), and „Складът я е изтрил — потвърди ръчно“ is offered on it; a person who checked the cabinet confirms with a
  note (same lock as the poller), and the order follows like any confirmed cancel. A task a person closed is never
  reopened and then hides the button.
- 2026-11-25 Fix: a REFUSED / SIMULATED reroute no longer stops the Shopify fulfillment cancel of a confirmed warehouse
  delete (only CANCEL_QUEUED / DONE — adopted by the new shipment — and UNCERTAIN — a person decides — do).
- 2026-11-25 After a confirmed warehouse cancel (euShipments answer / AWB check / by hand / FHB delete) the order's
  „Блокирани в склад“ case and every task whose cause is gone close at once (not at the 10-min sweep), with a note.
  The order history says how euShipments proved the delete (accepted / every AWB canceled/deleted / id does not
  exist / orders-history). Shopify: the fulfillment of such a shipment is cancelled (`fulfillmentCancel`, new
  write-back kind CANCEL — migration 20261125090000 adds one enum value only), when nothing else of the order is
  live. Blocked units: each blocked unit is in its order's history (sku_held / sku_released), the SKU watch lists the
  orders behind each hold, and „История на блокираните бройки“ shows 90 days (warehouse, product, order, when, who
  released it and why). Fix: „Обнови от Shopify“ failed silently when a line removed in Shopify was still on an old
  refused shipment (FK) — such a shipment no longer lists it, and a failed refresh is now a task. Also a NULL-safe
  rawStatus filter (a cancelled shipment without rawStatus counted as "not proven").
- 2026-11-24 Audit fixes for this batch: the AWB proof needs EVERY AWB of the shipment (≤ 3) deleted; the hourly check
  covers only ACCEPTED / PROCESSING, takes the shipment lock before the order lock, rotates through all problem
  shipments (200 per run) and leaves a connection after 3 failed lookups. Hand confirm: never after a 401, and the
  refused request's reason (no stock) is carried to „Липсващи артикули“. Manual form from a Shopify order: warns
  (confirm + soft finding `manual.shopify_order_live`) when the order still has a shipment at a warehouse; the local
  COD pair only when complete; line prices left empty when the COD is in another currency. „Моите магазини“ only
  within the active company / line. Decision: COD edited by euShipments in its cabinet cannot be read back before
  delivery (no COD field in orders-history / get-status) — edits go through the CRM / Shopify.
- 2026-11-24 FHB refused a Czech COD order (2185,10 CZK) with `INVALID_COD_VALUE_ERROR` (3 retries by hand). CZK
  joins HUF as a whole-unit COD currency (WHOLE_UNIT_COD_CURRENCIES): rounded half-up before every warehouse /
  label write; the COD board accepts the rounded amount or the amount as sent before (no false mismatches); on FHB
  v3 a fractional CZK COD is now a hard pre-flight block. Pending: owner confirmation of half-up rounding for CZK.
- 2026-11-23 „Изтегли поръчките сега“ in „Поръчки“ (stores.sync): queues the scheduled read-only order pull
  (reconcile) for every connected store the member sees; one waiting pull per store (stately, the same key as the
  schedule), so repeated clicks add nothing. Shows the oldest last pull of those stores; the list refreshes itself.
- 2026-11-23 „С грешки“ shows each order's open tasks (why it is there; a stuck order with the status it is stuck in).
- 2026-11-23 Production: the web service (Starter, 512 MB) ran out of memory once at 18:29 and restarted by itself.
  Memory sat ~65–70 % for days and ~90 % on a busy Monday; no single heavy read found in the new code (the catalogue
  is small). Recommended to the owner: Standard instance for the web service.
- 2026-12-04 Spec watcher: a "breaking" documentation change dropped every FHB and euShipments connection to DRY_RUN
  (FHB: pick-up point address fields may now be null; euShipments: an example error code 503 → 403) although neither
  touched anything we call and read. Now only a breaking change that affects our integration drops connections
  (src/server/api-watcher/impact.ts, fail-safe: what cannot be decided affects us): anything on an endpoint we call
  that we SEND, a removed / deprecated endpoint we call, a field we read that was removed, became optional or gained
  an enum value (new statuses still demote, as before), a status our code branches on (2xx, 400, 404, 409), or a
  documented type change our Zod schema would reject (a coerce schema never counts as accepting null). No effect:
  endpoints we do not call (usage.ts — endpoints and response schemas of the three adapter clients; a CI test scans
  every client call and its schema), other error statuses and error bodies, fields we do not read, and type changes
  our schema accepts. The rest is a WARNING with "none affect us" in the title and a reason per change above the
  upgrade brief. Also: „Системни задачи“ dead letters now show the failed job's own error (pg-boss keeps it on the
  source job; the page read the empty copy) and the FHB sync resource; a time-dependent FHB test pinned to its dates.
- 2026-12-04 FHB orders / rma sync of one connection failed every run since 2026-11-28 (dead letters: the DB guard
  `crm_two_active_shipments`): the warehouse still reported an active status for a shipment the CRM had already
  closed (SUBMIT_FAILED / CANCELLED) while the order had another active shipment, and the update tried to reactivate
  it. Now a shipment the CRM closed while the order has another active one never moves the order, whatever FHB
  says about it (also STORNO, after a person cancelled the duplicate in ZOE); an active status keeps it closed (raw
  status recorded, vendor status in the event payload) and raises, in the same transaction, a CRITICAL task
  `fhb_closed_shipment_active` to check ZOE for a duplicate order. One shipment that cannot be applied no longer
  stops the page: a CRITICAL task `fhb_apply_failed`, the rest goes on. Database outages and deadlocks still fail
  the job (retried); 5 failures on one page fail it as well (a bug of ours, reported by the watchdog); an rma page
  with a failure does not advance lastOkAt (its window reads from there, so the return is read again); a manual
  single-order refresh reports the failure.
- 2026-12-04 Self-healing, layer 1 (no AI; owner: a stopped sync or queued orders blocked work for hours while
  nobody was online). (a) Sync watchdog `ops.syncWatchdog` every 15 min (src/server/ops/sync-watchdog.ts): for every
  enabled FHB / euShipments connection with credentials, a periodic read sync with no success for 2 h is queued
  again (GET/list only; not when it ran in the last 30 min or fails on credentials). Still stale at 2.5 h → ONE
  CRITICAL alert per connection (`sync.stale`): the syncs, since when and the error CODE only (the title reaches the
  phone; vendor text stays in the body). The worker sends it at once. The open alert's text follows the outage; a
  sync that stops later replaces it with a new alert (paged again); it closes itself (auto_resolve note) when every
  sync is fresh and reopens instead of paging if it breaks again within the hour; nothing pages during 45 min after
  a worker restart; syncs whose alert a person closed stay silent until they recover. euShipments: watched once the
  connection ever worked; a failing connection test (which stops every poll) is the reason and is re-tested every
  30 min. FHB sync database errors now record the Prisma code and table (`db_error:P2028:Order`). Stuck pg-boss jobs
  need nothing extra: the supervisor fails an ACTIVE job after its expiry (≤ 1 h), well before 2 h. Known gap: the
  watchdog runs in the worker, so a worker that is down entirely is not reported by it (layer 2: an outside check).
  Decision: these alert titles are Bulgarian (the owner reads them on the phone). (b) „Системни задачи“ shows the
  stopped syncs and, per channel (telegram / email), this group's last notification sent and a current failure (a
  Telegram token quoted in an error is masked, also when stored); „Изпрати пробно известие“ creates a CRITICAL test
  alert (audited, at most one a minute) that the worker sends within 10 min. (c) A warehouse in CANARY / LIVE with
  QUEUED orders whose create request was recorded in DRY_RUN shows „Изпрати N чакащи поръчки“: one normal fulfil
  batch (checks run again, the same request is re-armed under the current mode — a double click still gives one
  shipment and one request).

- 2026-12-07 UI redesign (branch claude/ui-redesign), step 1 of the screen-by-screen work: audit of the current
  look (screenshots on synthetic data, not committed), three style directions shown to the owner as a clickable
  mock-up, owner chose B "плътен оперативен" with 14px text and low rows. Foundation slice done: style B tokens
  and base rules (globals.css), IBM Plex Sans, compact shared controls (form.ts, radii, 36px controls on md+),
  new shell (sticky sidebar with own scroll, phone drawer behind ☰, one-line menu items, compact mode card and
  header), sentence-case labels. No page moved, no function removed; business logic untouched. Next slices:
  order detail (items table), orders list filters, stock board, warehouse mirrors, then the remaining screens.
- 2026-12-07 UI redesign, screens: order detail items table (product column keeps its width, warehouse
  heads in normal case and wrapping; CopyValue no longer breaks a word in half), orders list (full-width search
  on phones, one chevron on the store filter, count pills, rows on one line with sideways scroll), stock boards
  (CRM and FHB: no empty side column without a chosen product, warehouse heads on one line, Shopify column wide
  enough for the mismatch reason), Начало (denser attention and today cards, one row on desktop), grid tracks and
  cards may shrink (no page scrolls sideways on a 390px phone: checked on every menu page with all seeded
  accounts), the menu scrolls to the current page. Known, not from the redesign: e2e stores-edit.spec.ts step
  "archived store is an option in the orders store filter" fails on main too (the filter became a custom menu).
- 2026-12-07 UI redesign, extras asked by the owner: dark theme (profile menu: Светла / Тъмна / Според
  системата, cookie per browser, default light); temporary "Вид: Нов / Стар" switch in the profile menu so the
  team can compare with the previous look while testing (remove it once settled); Next.js 16.4.3 → 16.4.6
  (security advisories for <=16.4.4; eslint-config-next to match). `pnpm audit --prod` still lists cross-spawn
  and effect (transitive, not used by our code) — left for a separate dependency update.
- 2026-12-08 After going live (owner feedback): theme and Нов / Стар switches visible in the header, header
  controls aligned right, slim menu scrollbar; orders list compact (6 columns, every column but „Статус“ as wide as
  its content, open issues and the last comment under the status chip) so „С грешки“ no longer scrolls sideways.
- 2026-12-08 Orders list stretches with the screen (number and total fixed, customer and warehouse in %, status
  takes the rest; min 1040px then sideways scroll). Sidebar can collapse to an icon rail (md+, cookie ui-nav per
  browser; „‹ Свий менюто“ at its foot); in the rail each warehouse connection still shows its mode as a coloured
  letter. Decision: the account / line / company switchers are hidden in the rail (expand to switch; the line band
  still shows the line).
- 2026-12-08 „Чака таг“ vs „Липсващи артикули“ (owner report): a warehouse cancel for „Няма наличност“ takes the
  store's confirmation tag away on purpose (it comes back from „Липсващи артикули“ when the stock does), so the order
  is AWAITING_TAG while followed there — and looked stuck in the „Чака таг“ tab. Decision: that tab and its count
  leave out orders with an OrderStockWait row (a search still finds them there, marked); the order page and the list
  show a „Липсващи артикули“ chip linking there instead of „Чака таг“. No change to tags or statuses.
- 2026-12-08 Shopify would not take a fulfilment (owner report, an order sent to a warehouse whose Shopify location
  did not stock two of its lines): Shopify's "All line items must be stocked at the same location" was read as "out
  of stock" and a line was removed in Shopify from a parcel already packed. Now:
  1. the FULFIL task is in Bulgarian and says first that the parcel goes anyway and the Shopify order must not be
     changed; for a refused move it names the lines not stocked at the warehouse's location only when the CRM's
     last read of the levels shows it (else "some of" the moved lines — no guess stated as fact) and the fix
     („Активирай продуктите в тази локация“); for Shopify's own fulfillment errors it says a retry will not help;
  2. „Опитай пак“ on a FAILED FULFIL row (orders.fulfill, company scope, audited): only for a LIVE store, a
     writable shipment, inside the write-back window and not after Shopify's own fulfillment error; due again, the
     order's tasks are settled at once; the sender reads first and keeps the read-back key, so nothing is
     fulfilled twice;
  3. a soft check `stock.shopify_location_not_stocked` before sending, only when Shopify would split the order
     (no single location stocks every line by the last read; Shopify order, store not READ_ONLY, warehouse mapped
     to a location);
  4. a Shopify change while a shipment is queued, being sent, accepted, processing, on hold, blocked or in an
     unmapped status at the warehouse is a CRITICAL task in Bulgarian listing what changed (items by variant —
     removed and added again is no change —, total, address, contact; payment only on a COD parcel, e.g. "платена
     в Shopify" = the customer would pay twice); an open task is escalated and later changes are appended. A
     payment-only change on a prepaid order, and anything after shipping, stays the old WARNING.
  „Опитай пак“ shows only where the server would take it (LIVE store, writable shipment, window, reason).
  Decision: activation stays an owner's click (not automatic on a refused move).
  Decision: the FULFIL and order-change task texts are stored in Bulgarian only (owner's request; the operators read
  Bulgarian) — an exception to the i18n-key rule for UI copy; the other write-back task titles are still English.
  A later case on an open task goes on top of its body (the 2000-character limit cuts the oldest).
- 2026-12-08 /api/v1/stock `brand` (support-bot report: a tester without a brand while its sibling had one): a
  product without a brand answers with its original's brand (a tester's parent), else the account's brand its name
  starts with (longest, whole words; else null), and `brand_inferred: true` for a guess so the bot can say
  "probably". Read-time only, nothing written to products.
- 2026-12-08 Shopify cancel vs the warehouse (support-bot question about urgent cancels): an order cancelled in
  Shopify after approval stayed approved and could still be sent. Now `fulfillOrder` refuses it
  (`shopify_cancelled`) and the outbox refuses a create-order for it at send time (also one queued before the
  cancel), with one task „Не е изпратена към склада: … е анулирана в Shopify“. GET /api/v1/orders/{number} adds
  `cancel` (`possible`, `needs_warehouse_cancel`, `reason`) and `shipments[].warehouse_cancellable` (the same rule
  as „Откажи в склада“), so the bot promises no cancel a warehouse cannot do. A shipment still waiting in the CRM
  (DRY_RUN backlog, refused / failed create-order) stops as soon as the import sees the cancel (or at „Изпрати“);
  one whose create-order may be at the warehouse (sending / sent / unknown) is left alone and answers `being_sent` /
  `unknown`, never „Shopify is enough“. Also `cancel.cancelled_in_shopify` and, approved by the owner via the bot,
  `shipments[].warehouse_status_raw` / `warehouse_status_at` (the warehouse's own status, courier and write-back
  events skipped). Decision: the API stays read-only; a bot write endpoint is for later, if the owner decides.
- 2026-12-08 Auto-cancel by the support bot (owner decision; docs/api/README.md „Auto-cancel by the support bot“):
  `POST /api/v1/orders/{number}/cancel` {email, ticket_url (https *.gorgias.com, ≤ 300), reason?}, scope
  `orders:cancel` (only an OWNER creates such a key; it starts `crm_rw_`). Off by default: Account.settings
  `botAutoCancel {enabled, dailyCap = 20}`, OWNER only, audited (Настройки → API ключове). One transaction with the
  bot-cap advisory lock and the Order row locked: allowed only from IMPORTED / CHECKING / NEEDS_REVIEW / READY /
  AWAITING_TAG, not cancelled anywhere, no shipment, no employee action (user OrderEvent, Review session, COD
  override, phone waiver, warehouse / line product choice, comment, a person's tag change, any user audit entry on the
  order); else 409 `not_auto_cancellable` + reason + the GET's `cancel`. Success: new pipeline cause `bot_cancel`
  (system, source `api.bot_cancel`, the ticket link as reason), a task `bot_cancelled_check_ticket` (WARNING;
  CRITICAL „ПЛАТЕНА - ВАЖНО! …“ when prepaid), audit `order.bot_cancelled`, a row in the NEW table ShopifyOrderCancel
  (migration 20261208090000, RLS) → 202; a repeat → 200, nothing changes. Response `prepaid` + `telegram_note` (the
  owner's exact „ПЛАТЕНА - ВАЖНО! …“ text for prepaid, else null). Sender `processOrderCancel` (queue
  shopify.orderCancel, every minute; store writeBackMode gate, pause → PAUSED, READ_ONLY → REFUSED / DRY_RUN →
  recorded, both with a task to cancel by hand): read {cancelledAt note tags}; orderCancel (reason CUSTOMER,
  restock, notifyCustomer, ticket link in staffNote) unless cancelled — an async job, so the row stays PENDING until
  the read-back shows cancelledAt and the cancel is never re-sent within 10 min; the ticket line appended to the
  note (customer's note kept, never twice); tagsAdd cancelled-by-gorgias-bot + human-check-gorgias-ticket. Retries
  with backoff, 6 attempts, then FAILED + CRITICAL „Анулирането в Shopify не мина: … — анулирайте ръчно в Shopify“.
  GET /orders/{number} `cancel.bot_cancelled`. The import of the Shopify cancel later only updates Shopify's fields
  (CANCELLED is not before approval; no task — tested). CLAUDE.md's "AI never cancels" rule now names this exception.
  Decision: NO refund — `refundMethod: {originalPaymentMethodsRefund: false}` is sent explicitly (Shopify's documented
  "cancel without refunding" example); the 2026-10 reference does not say what an omitted refundMethod does, so it
  is never omitted. Decision: "prepaid" = Order.paymentMethod PREPAID (the CRM's existing COD vs PREPAID notion,
  incl. a person's COD override); an unpaid non-COD order is flagged too (safer to look than to stay silent).
  Decision: QTY_HOLD counts as on_hold; a FULFILLED_EXTERNALLY order or a manual shipment as has_shipment.
  Audit fixes (same day): `ticket_url` must be its own normalised `URL.href` with no whitespace / backslash / control
  characters (no text can ride into Shopify's notes); several orders with the same number + e-mail → 409 `ambiguous`
  (none cancelled), and a refusal's `cancel` describes exactly the refused order; waiting for Shopify's cancel job
  (re-read every minute, ≤ 10 min) does not use up attempts, and a refused re-send while an earlier job may run is
  retried after a read-back; a note too long for the ticket line is left alone (`skipped_too_long` in the request and
  audit, said in the CRM task); INTEGRATION_NOTES §6 lists orderCancel / orderUpdate and the per-store write gate.
- 2026-12-09 Bot auto-cancel, owner change: a PREPAID order (Order.paymentMethod, as before) is never auto-cancelled —
  409 `not_auto_cancellable`, reason `prepaid`, the exact order's `cancel` and `telegram_note` „ПЛАТЕНА - ВАЖНО!
  Поръчката е предплатена — не е анулирана автоматично. Служител трябва да я прегледа, да я анулира и да върне парите с
  refund в Shopify.“; nothing written (no task, no cap). Checked after the other refusals; a repeat for an order the
  bot already cancelled is answered as before. Success has no prepaid branch any more (task always WARNING, no
  prefix). Decision: the success body keeps `prepaid` (always false) and `telegram_note` (always null) for
  compatibility with the bot's workflow; every 409 now carries `telegram_note` (null except for `prepaid`). The
  sender keeps `refundMethod: {originalPaymentMethodsRefund: false}` as a safety net.
- 2026-12-09 Bot auto-cancel, final audit: "prepaid" now means any money received — PREPAID, or a COD order with
  codAmount < total or raw totalOutstandingSet < total (`moneyReceived`); every `not_auto_cancellable` refusal of such
  an order carries the prepaid `telegram_note` (reason unchanged). The sender re-reads the CRM order and Shopify's
  totalReceivedSet / displayFinancialStatus (2026-10 Admin schema) right before orderCancel; money received → the
  cancel is not sent, row FAILED `prepaid_at_send`, CRITICAL task „ПЛАТЕНА - ВАЖНО! Анулирана в CRM, но НЕ в Shopify“.
  Removed the dead prepaid branch of the sender's task; ShopifyOrderCancel.prepaid is always false (kept for
  compatibility).
- 2026-12-09 Bot auto-cancel circuit breaker (owner decision; docs/api/README.md „Circuit breaker“). No migration:
  Account.settings.botAutoCancel gains `maxPerHour` (5), `maxPerCustomerDay` (2), `maxOrderValue` {EUR 150, CZK 3800}
  and, while tripped, `trippedAt` / `trippedReason` / `trippedDetail {orders, limit, error}` (order numbers only).
  In `botCancelOrder`, under the existing account-wide `bot-cancel-cap` advisory lock (settings re-read under it):
  after the per-order refusals, order total > the limit for its currency → 409 `not_auto_cancellable` `high_value` (no
  trip; a currency without an entry is not limited); ShopifyOrderCancel rows of the account in the last 60 min ≥
  maxPerHour, or in 24 h for the same order e-mail (all whitespace removed + lower-case, exactly as
  findOrderByNumberAndEmail; compared in code over the account's 24 h rows — a SQL `contains` cannot find a stored
  e-mail with whitespace inside, and Prisma does not escape LIKE wildcards there) ≥ maxPerCustomerDay → `tripInTx` (also takes the
  `account-settings` lock the settings form takes): enabled=false + trip fields, audit `api.bot_cancel.tripped`
  (system), ONE CRITICAL task `bot_cancel_tripped` „Автоматичното анулиране от бота е СПРЯНО: …“ → 409
  `auto_cancel_tripped` + reason; later calls answer the same until re-enabled (vs `auto_cancel_disabled`). The
  Shopify sender's `fail` / `failPrepaid` (every FAILED, incl. `prepaid_at_send`) call `tripBotCancel(…,
  "shopify_failed")` FIRST (before the task and audit), logging `{orderCancelId}` and never throwing; a lost trip is
  made by `healBreakerTrips` in `sweepOrderCancels`: (1) an account with botAutoCancel settings but no
  `failuresSettledAt` (configured before the breaker) gets it once (`initFailuresSettled`, cap + settings locks) and
  trips nothing on that sweep — no hard-coded date, so a deploy never trips on today's older failures; (2) per account
  (groupBy first, ≤ 50 newest rows each, so a noisy account cannot crowd out others) FAILED rows of the last 24 h
  changed after `failuresSettledAt` trip an untripped breaker or are merged into a tripped one's detail / task; the
  trip re-checks `failuresSettledAt` under the lock (`guard`), so a re-enable meanwhile wins. `failuresSettledAt` =
  the later of the clock and the account's newest FAILED updatedAt (Prisma sets updatedAt on the writer's clock), set on
  a re-enable and on the first save / init. An already-tripped account gets the new order(s) added to the detail
  (exact dedupe) and to the open task — or a new task if it was resolved by hand. Settings
  form: two limits + editable currency rows (ISO 4217, > 0, no duplicates), red banner while tripped; OWNER only
  (server-side `assertCan`). Decisions: saving „Включено“ clears the trip AND resolves its task; saving off keeps the
  trip; the form must send the trip it showed (`seenTrippedAt`, required, null = none) so a newer trip is never cleared blind
  (`tripped_meanwhile`); the settings save takes the cap lock then the settings lock (the trip's order);
  a Shopify FAILED trips even when the owner had already turned it off (shown as tripped); the breaker is checked
  before the daily cap; the error kind (text before the first ":") is the only part of lastError kept in the detail.
  No Telegram from the CRM (the generic CRITICAL-alert notifier, if configured by env, is unchanged). Tests:
  src/server/api/bot-cancel-breaker.test.ts (burst, same customer, high value EUR/CZK/no-limit, Shopify FAILED ×2 → one
  task, re-enable, non-owner, validation, concurrency at the limit, 61 min / 25 h window edges, whitespace inside an
  e-mail, a resolved task then a new failure) and bot-cancel-breaker-heal.test.ts (the trip throws once, the next
  sweep trips; first-sweep initialisation then a lost trip; older than the look-back; merge into a tripped account;
  the guard after a re-enable); bot-cancel.test.ts uses loose limits and re-enables after its FAILED cases.

- 2026-12-09 Начало redesign (owner spec; done, BACKLOG P10-06): the page follows the header warehouse switcher and the sidebar company scope
  (the ORDER's company, as on Товарителници / Справки); queries in `src/server/dashboard/`: the four time windows, COD
  and the chart run as three statements in ONE read-only transaction (`reportQueries` in src/server/reports/sql.ts —
  RLS + explicit accountId), index range scans per window on the new `Fulfillment (accountId, submittedAt)` and
  `(accountId, shippedAt)` indexes (migration 20261209090000_dashboard_indexes, additive). Days are
  the ACCOUNT's time zone (Account.timezone, default Europe/Sofia; fixes the old server-`setHours` day), DST-safe via
  `src/lib/tz.ts` (`zonedInstant`, `zonedMsIntoDay` added). Decisions:
  - „спрямо вчера“ = yesterday from 00:00 up to the same wall-clock time as now (clamped on DST nights).
  - Warehouse scope: an order belongs to FHB / euShipments when it has an ACTIVE shipment (not SUBMIT_FAILED /
    CANCELLED — the DB guard crm_fulfillment_one_active allows one per order, so an order is at one warehouse at most;
    a live FHB + live euShipments pair cannot exist) at one of that warehouse's connections; orders not yet at any
    warehouse count only under „Всички складове“ (hint at the foot of the page). Shipments filter by connection type.
  - Поръчки = placed in the window, every status but CANCELLED (AWAITING_TAG and QTY_HOLD included, shown as „от тях:
    N чакат таг · M задържани“, ICU plurals); Продадени бройки = their units — under a warehouse scope the scoped
    shipment's FulfillmentLine quantities (the order's lines when it has no line rows); Държави = distinct countries.
  - Товарителници = shipments with `submittedAt` in the window (set only when the warehouse ACCEPTED it, so never
    accepted ones have none), minus inactive ones (CANCELLED = annulled AWB, SUBMIT_FAILED; a past day's count can drop
    when an AWB is annulled later). Изпратени = `shippedAt` in the window, same active-shipment rule (not CANCELLED /
    SUBMIT_FAILED). Куриери = distinct carriers (case-insensitive) of those handed or shipped shipments (FHB stores
    carrier codes, euShipments names). One rule everywhere: inactive shipments never count.
  - Наложен платеж (Днес / Вчера до HH:MM) = by shipments handed to a warehouse that day, like euShipments' "Преглед
    наложен платеж", counted once per order: every FHB / euShipments payload carries the order's whole COD (no split
    COD) and only one shipment per order is active, so this equals the COD board's per-shipment figure (DISTINCT ON
    keeps it so if reships are ever allowed). The COD board's expected amount (local currency, whole units for
    HUF/CZK), per currency, never summed across currencies (an EUR total comes with the exchange-rates work).
  - За период (`?period=`, server-rendered; a small client select navigates): default „Последните 7 дни“ (current,
    never empty on Monday morning). Rolling presets compare with the n days just before; тази/предната седмица with the
    same weekdays a week earlier; този месец with the same days of the previous month (clamped to its end); предния
    месец with the whole month before (lengths may differ by up to 3 days). A period that ends today is cut at now and
    its previous period at the same wall-clock time. Change shown as „увеличение: +22% (+2)“ / „намаление: −20% (−117)“
    (ok / block tokens plus ▲▼ and the word, never colour-only); previous 0 → „увеличение: +3 (преди: 0)“.
  - Графика: last 30 days by day handed (`submittedAt`, account time zone), inline SVG (no library), token colours
    (FHB violet, euShipments teal, total ink) in both themes; under „Всички“ one line per warehouse + total with a
    legend and the total's value above each point (per-warehouse values in the hover tooltip and the table); with one
    warehouse a single labelled line. Accessible: role=img + title/desc (useId ids), each series its own marker
    (total ◆, FHB ●, euShipments ■) and dash pattern, mirrored in the legend; a visible „Покажи като таблица“
    (<details>) data table; horizontal scroll inside the card on phones. A zone Postgres does not know (old aliases
    such as Asia/Calcutta that Intl still accepts) falls back to Europe/Sofia for the whole page.
  - Последни поръчки: by placedAt (desc), now INCLUDING AWAITING_TAG orders with their „Чака таг“ chip (they are
    counted in today's orders now); same warehouse scope rule. `dashboardSummary` keeps only the attention counts.
  - Tests: unit (periods, DST, 23:30 Sofia), DB (counts, scopes incl. member / product line / other account, FHB Joy
    in the FHB series, reroute + partial shipment, Postgres time zone fallback) and e2e tests/e2e/home.spec.ts
    (period select in the URL, FHB scope, chart + table). BACKLOG P10-06.
- 2026-12-09 „Заделени“ drill-down on „Общо в складовете“ (owner request): each warehouse line of the card shows
  „заделени N“ (a link) next to „свободни“; it opens a panel under the card (?reserved=<connectionId>, the board's
  ?p= pattern) with age buckets (днес / 1–2 / 3–7 / над 7 дни, calendar days in Account.timezone), units per reason
  (order not at a warehouse yet, shipment QUEUED/SUBMITTING, ACCEPTED/PROCESSING after the snapshot, SKU hold),
  order statuses (existing `orderStatus.*` labels), a warning „X бр. от поръчки по-стари от 2 дни — прегледай и
  откажи“, the double-counting note for unrouted orders, and the contributing orders (oldest first, capped at 200,
  „N не са показани“) linking to the order page, where cancelling happens. Decisions: one source of truth —
  `reservationContributions` (levels.ts) returns every (order, warehouse, product) contribution and
  `orderReservations`/`crmReservations` now sum it; the card and the drill-down read the same cells
  (`totalsScope` in totals.ts: header company scope, product line, first link per product and warehouse with a
  number). The card's N is what the CRM holds (`shownReserved`): a frozen product (FROZEN_UNITS internally) is shown
  as its shelf units, so the number stays readable; it equals the drill-down's total (tested), while „свободни“ keeps
  its clamped meaning. Company scope: every contribution counts (a warehouse of company A may ship company B's
  order) in the total, by reason and unrouted; only the member's own orders (activeCompanyId, else companyScope —
  never the product line) are named and split by status and age; the rest show as one line „N бр. от поръчки на
  други фирми“ (otherCompanyUnits / otherCompanyOrders). A failed read shows an inline error card (logged). Reads the cells' products only (chunks of 5000); ?reserved= is
  Zod-validated. Contributions carry orderStatus (+ shipmentStatus for shipments). Reads only, no migration, no new
  dependency. Tests: src/server/stock/reserved.test.ts (incl. a table pinning crmReservations' exact values per rule).

- 2026-12-09 COD total in EUR (owner request: one total over every currency, official ECB daily reference rates,
  fetched automatically). New global table `FxRate` (date, currency, perEur, fetchedAt; unique (date, currency);
  migration 20261209120000_fx_rates, additive, tested on a database with existing rows) — public reference data like
  ApiSpecVersion: no accountId/RLS, in GLOBAL_MODELS, read and written only with systemDb() (src/server/fx/rates.ts).
  Worker queue `fx.ecbRates` 16:31 + 18:31 Europe/Berlin (QueueDef gained `cronOptions` {tz, missed}); first run also
  loads the 90-day history (INTEGRATION_NOTES §9). Наложен платеж: bold „Общо в EUR“ footer row in „Суми по валута“
  (each money column + Пратки) with the hint „≈ по курс на ЕЦБ от {date}“ (oldest rate date used), „BGN по фиксиран
  курс 1,95583“ when BGN appears, „без {CUR} — няма курс“ per currency without a rate; „По фирми“ gets a bold
  „{фирма} · Общо в EUR“ row under each company that has more than EUR alone (a column would repeat on every
  currency row). Shown only when there is a non-EUR currency. CSV: two columns appended after the existing ones,
  `expected_cod_eur` (latest rate, empty without one) and `fx_rate_date` (ECB reference date of that rate, empty for
  EUR and BGN) — a total line would break the one-row-per-shipment file. The CSV is converted and rounded to cents
  per row, while the page converts each currency's total once, so a sum of the CSV column can differ from the page's
  EUR total by a few cents. Decision: totals use the
  latest available rate, not the delivery-date rate; `toEur(amount, cur, rates, on?)` supports a date for later use.
  Exported for reuse: `toEur`, `eurTotals`, `fxRatesFrom`, `isCurrencyCode` (pure, src/server/fx/convert.ts),
  `loadLatestFxRates`, and `codEurTotal` (src/server/cod/board.ts). BACKLOG: P10-07 (P10-06 is the home dashboard).
  Начало: the COD table „Наложен платеж“ (Днес / Вчера by currency) gets the same bold „Общо в EUR“ row over both
  columns (`homeDashboard().codEur`, latest ECB rates, BGN fixed) and the same hint under it (rate date, BGN, missing
  currencies, no currency), only when a currency other than EUR is shown; i18n reuses `cod.eur.*`. Both pages take
  these rules from one pure module, src/server/fx/display.ts (`needsEurTotal`, `eurHintParts` → keys + params,
  `eurNothingConverted`): when nothing could be converted (only currencies without a rate) the EUR cells show „—“,
  not 0,00 €. Начало loads the rates only when its COD table has a currency other than EUR / BGN, and a failed load
  never fails the page (EUR and BGN stay summed, the rest is named). The dashboard's COD query now groups by the
  upper-cased currency (eur and EUR are one row). No home e2e assertion: its seed has EUR COD only.
  Audit fixes (same day): the download is capped while reading (Content-Length over 2 MB refused up front, otherwise
  the stream is counted and cancelled past the cap; timeout → `timeout`); each rate entry is validated on its own (a
  bad one is dropped and logged, only a day with no valid rate fails the file); sync health in the global
  ApiWatchSource row `ECB_FX` — a WARNING `fx.ecb_stale` to every group when the newest rate is over 3 working days
  old or 4 runs in a row failed, at most once per 24 h per group (src/server/fx/health.ts); the first-load job is
  queued only by the real worker (`fx: { firstLoad: true }` in src/worker/main.ts), so tests never reach the ECB;
  the "—" bucket (no expected COD) is labelled „без валута“, never asks for an EUR total and is not a missing
  currency (hint „без валута — не е включено“); with shipments left out, Пратки in the EUR row reads „4 / 5“
  (converted / all); the migration runs in BEGIN … COMMIT. Re-audit: lastError and the alert hold only a short reason
  code (timeout, HTTP <n>, network, too_large, unexpected_shape; the full message is logged only — a proxy error can
  carry a URL with credentials); an open `fx.ecb_stale` alert is updated in place when the reason changes.

- 2026-12-14 „Номерът в склада е сменен“ (owner approval; BACKLOG P10-08). Someone renamed an order's reference in the
  euShipments cabinet; orders-history is looked up by reference only, so the shipment stayed ACCEPTED, raised
  stuck/blocked tasks and missed the delivery. Migration `20261214090000_fulfillment_vendor_reference`: additive only,
  nullable `Fulfillment.vendorReference` (no default, no backfill) + unique (connectionId, vendorReference) — NULLs
  repeat freely in Postgres; tests/unit/migrations.test.ts now seeds euShipments Fulfillment rows and checks they
  survive. Effective reference = `vendorReference ?? externalId` (src/server/eushipments/reference.ts) in: the
  orders-history batch request and the per-item match by refNum (`pollEuOrders`, new one-shipment `pollEuOrder`), the
  tracking row's referenceNumber, the "not found" / gone-live / cancelled-at-vendor / delete-unconfirmed task texts
  (they show „<externalId> · в склада: <ref>“), check-cod-by-order (`pollEuCod`), the delete ctx.referenceNumber of all
  three cancel paths (`queueEuOrderDeletion`, „Откажи в склада“, reroute → `DELETE /orders-delete/{ref}`, its
  alreadyDeleted check and read-back), and `pnpm fixtures:record`. Unchanged by design: externalId, every idempotency
  key (`delete:<externalId>` …), the outbox, create-order and its pre-send orders-history check, FHB. Service
  `setVendorReference(actor, fulfillmentId, reference, reason?)` (src/server/eushipments/vendor-reference.ts):
  `connections.manage` (OWNER / ADMIN), company scope, euShipments only (`not_eushipments` for FHB), not CANCELLED /
  SUBMIT_FAILED, trimmed 1–64 of `[A-Za-z0-9._\-/]`, must differ from the current effective reference, must not equal
  another shipment's externalId or vendorReference on the connection (advisory lock per connection + the unique
  index); "" or our own externalId clears it. Audit `eushipments.vendor_reference_set` / `_cleared` with before/after
  and the reason. The tracking row takes the new reference and its "not found" streak restarts; then the web queues
  `eushipments.pollOrder` (new stately queue, singleton per shipment; the worker polls only that shipment and does not
  touch the connection's „orders“ sync row). A delete queued before the change keeps its old reference. UI: order page
  „Пратки“ (new and classic design) and the /shipments detail show „TST-1 · в склада: X“ and the inline form „Номерът в
  склада е сменен“ (Номер в склада сега, optional reason, Запази / Върни <externalId>) for OWNER / ADMIN; /shipments
  search also finds the warehouse reference. Tests: src/server/eushipments/vendor-reference.test.ts.
  Audit fixes (same day): a reference cannot be changed while a cancel at the warehouse is on its way or UNCERTAIN
  (outbox PENDING / PAUSED / AWAITING_CONFIRMATION / HELD / SENDING / UNCERTAIN → `cancel_in_flight`), and
  confirmDeleteByNotFound also requires the delete's ctx.referenceNumber to equal the current effective reference;
  editable only for ACCEPTED or later (QUEUED, SUBMITTING, SUBMIT_FAILED, UNKNOWN, CANCELLED … refused, service and UI);
  setVendorReference takes the shipment's poller lock (`eushipments:fulfillment:<id>`) and the poller applies an
  answer / writes the tracking row only while the effective reference still equals the one it asked for
  (`applyOrderHistory(…, { expectRef })` → `stale`); the "not found" streak counts only for the same tracked
  reference; the one-shipment poll only applies found answers (never a streak, a delete confirmation or a task);
  a reference two shipments of a connection are known by is not polled and opens one CRITICAL task
  `eushipments_reference_clash`; create-order blocks a reference that is another shipment's vendorReference
  (`reference_taken`) and reshipReference treats those as used. Remaining race (accepted): a create-order queued at
  the same moment a person records that very reference elsewhere — the clash task catches it at the next poll.
  Task texts of awb-check, the submit-failed task and the refused-cancel task also use „<externalId> · в склада: …“.
  Re-audit fixes (same day): setVendorReference also takes the Order row lock (after its two advisory keys, before
  the cancel_in_flight check), and every cancel path reads the reference and queues the delete under that same lock —
  queueEuOrderDeletion now reads + enqueues in one transaction (enqueueOutboundInTx, retried once on a unique
  violation), „Откажи в склада“ and the reroute already re-read the shipment under it — so a delete always carries
  the reference current when it is queued. Clearing works in any status (setting still needs ACCEPTED or later); the
  order page and /shipments show a clear-only „Върни <externalId>“ for a recorded reference on a shipment that is no
  longer editable (e.g. CANCELLED). CANCELLED / SUBMIT_FAILED shipments are ignored by the poller's clash check and
  by create-order (preflight and the in-transaction re-check), so a cancelled shipment's reference never blocks; the
  clash task says what to do („Номерът в склада е сменен“ → „Върни …“ or a new reference on the wrong shipment).
  Create-order re-checks `vendorReference = reference` inside its transaction under the connection's
  `eushipments:vendor-reference:<connectionId>` key (the key setVendorReference holds while it checks our
  externalIds), so the earlier "accepted race" is closed. Cost: creates of one connection now serialise on that key
  for the length of their (short, vendor-call-free) transaction. confirmDeleteByNotFound falls back to externalId only
  when the request's ctx.referenceNumber is missing or not a non-empty string. Cost of the poller's track(): every
  tracking write is now its own short transaction (advisory lock + one read + the upsert) instead of a bare upsert —
  about two extra round trips per polled shipment (≤ 5000 per connection per run); acceptable at the 15-minute cadence,
  revisit (e.g. one lock + batched check per orders-history batch) if polling time grows.
- 2026-12-15 P10-08 follow-up (owner report): after „Номерът в склада е сменен“ the one-shipment poll job now settles
  at once (src/server/eushipments/settle-after-poll.ts): syncWarehouseCases + settleOrderTasksNow, so a renamed shipment
  found delivered leaves „Блокирани в склад“ and its tasks close without waiting for the 30-minute sweep. Never throws.

- 2026-12-15 „Прикачи към поръчка от Shopify“ replaces a parcel in „Проблем“ (owner report; BACKLOG P10-09). An
  euShipments parcel ended „Damaged shipment“ (EXCEPTION) after leaving the warehouse (no restart, no warehouse
  cancel); a replacement went out as a manual order and attaching it was refused (`order_has_shipment`). Now
  `linkManualToShopifyOrder` attaches when the Shopify order's ONLY live shipments are EXCEPTION with a FINAL euShipments
  status (its rawStatus resolved against the account's EushipmentsStatusMapping table like the poller: confirmed,
  category EXCEPTION, final — Lost, Damaged, Destroyed, Rejected by courier, Claim opened, Compensation paid; „Under
  investigation“, „Underaudit“, „Search cancelled“, „COD Blocked by Authorities“, unknown texts and every non-euShipments
  EXCEPTION → `problem_not_final`, shown with its status, never asked), only for OWNER / ADMIN
  (`orders.cancelShipment`, checked in the transaction; an OPERATOR gets „Нямате право.“), after a confirmation:
  first `order_has_problem_shipment` (detail: reference + warehouse status), the UI confirms
  (`orders.linkManual.replaceProblem`) and resends `replaceProblemShipment: true` (same pattern as acknowledgeCod; both
  can follow each other). Any other live status still refuses (`order_has_shipment`), as do an open outbox write of the
  order's shipments and an open reroute (CANCEL_QUEUED / UNCERTAIN) of the problem shipment (`order_write_pending`).
  Locks: labels + euShipments keys of the manual AND the problem shipments (all labels keys sorted, then all
  euShipments keys sorted), then the Order rows; a shipment that turned EXCEPTION after the keys were taken refuses. In
  one transaction: each EXCEPTION shipment → CANCELLED (rawStatus kept) BEFORE the manual shipment moves
  (crm_fulfillment_one_active), a FulfillmentEvent `manual.link.replaced` (payload manual order id / number) marks it,
  its eushipmentsTracking row stops polling, the order goes EXCEPTION → the manual shipment's status (`manual_link`,
  strict — the rule already allowed it), its `eushipments_exception` task closes with the other answered tasks (note
  „… (replaces <ref>)“); audit `manual.link` after has `replacedFulfillmentIds`. No migration, no enum change.
  Readers: CANCELLED is outside euShipments POLLED_STATUSES, the GONE_NOT_FOUND re-poll needs that exact rawStatus,
  awb-check / flagRevivedDeletes / the label tracker look at live statuses only; FHB applies views to every known
  shipment, so `isSupersededShipment` / `isRerouteOwnedShipment` (pipeline) now also return true for the marker — FHB
  apply, euShipments applyOrderHistory, followShipment, delete confirmations / refusals never reactivate it, move the
  order or open the „closed shipment active“ task. Post-commit: `settleAfterWarehouseCancel` (cases, Shopify cancels,
  order tasks; never throws). Shopify: deliberately NOT cancelled — cancelStillDue refuses while another shipment of
  the order is live and the cancel is only for warehouse-proven deletes; the manual shipment's FULFIL adopts the old
  Shopify fulfillment (same lines) and its TRACKING row puts the new number on it (existing adoption path), so the
  order never shows unfulfilled in Shopify and no second fulfillment is created; the old FULFIL gets the usual orphan
  task, closed by the adoption. Order page „Пратки“ (new + classic): „Заменена с ръчна <номер>“ from the marker.
  Not followed after the replacement (accepted): a parcel replaced while „Claim opened“ — the one final EXCEPTION the
  status map keeps polling (stopsPolling) until „Compensation paid“ — is no longer polled, because the poller asks only
  POLLED_STATUSES (CANCELLED excluded; the GONE_NOT_FOUND re-poll needs that exact rawStatus), whatever its tracking
  row's stopPolling says. The compensation is then checked in the euShipments cabinet by hand.
  The „Заменена с ръчна“ marker is read with its own query (the timeline's events stop at 200).
  Tests: src/server/labels/link.test.ts (refuse / confirm / not final / OPERATOR / race after the pre-read / guards /
  cross-account / duplicate submit / readers / adoption end to end with mocked Shopify: FULFIL SENT with the old gid,
  `adopted_from_cancelled_shipment`, no fulfillmentCreate, TRACKING row with the new number, orphan task closed).

- 2026-12-16 Manual shipment of another company of the same line; reverse link; warehouse-reference search (owner /
  colleague report; BACKLOG P10-10). A Shopify order of company A ended „Damaged shipment“; the colleague sent a manual
  WAREHOUSE order from company B's warehouse (same product line, offered as "another company's warehouse") and created
  it under B, typing the Shopify number. (1) „Прикачи към поръчка от Shopify“ searched and linked only within the
  manual's company. Now search (findShopifyOrdersToLink) and link (linkManualToShopifyOrder) accept a Shopify order of
  another company of the SAME line (Company.lineId equal and non-null — src/server/labels/same-line.ts) when the actor's
  scope covers both (both rows are read with the scope: one missing → `not_found`); another line, or companies without a
  line → `other_company` as before. Every other guard is unchanged (P10-09 problem-shipment rules, COD, lines,
  permissions, locks). The search lists the own company's orders first and names another company („фирма …“).
  Number collisions (two companies may both have #1001): another company is looked at only when the manual's own
  company has no SHOPIFY order with that number — search box (another company's order with a number the own company
  also has is left out), shopifyOrderLiveFinding (the manual form's „already has a shipment“ warning) and the reverse
  view below (same-line.ts shopifyNumberCompanies / companiesWithShopifyNumber). Company-keyed effects checked: once
  attached, the shipment belongs to A's order exactly like a Shopify order of A routed to B's warehouse (normal routing
  already does this): warehouse cases use `connection.companyId ?? order.companyId` (B), COD board / reports / invoices
  use the order's company (A — the money is the Shopify order's), stock is per connection; nothing new to handle.
  (2) The Shopify order page (new + classic, via getOrderReview → `manuals`, labels/link.ts manualsSentFor) shows manual
  orders sent for it: not cancelled, tag `shopify:<number>` (the tag is the only place the typed number is stored), in
  its company or a same-line company in the actor's scope that has no Shopify order of its own with that number —
  „Ръчна пратка за тази поръчка: M… (статус) — прикачете я от ръчната поръчка“ — and attached ones
  (ManualShipment.fulfillment now on this order) as „Прикачена ръчна пратка M…“. On the manual order, attachedTo takes
  the actor: attached to an order of a company outside the member's scope → „Прикачена към поръчка на друга фирма“, no
  number, no link. (3) Warehouse ids are NOT changed (owner priority: never a duplicate shipment): manual shipments keep
  `M-{number}` (`M-M1001`) — the `M-` prefix is the namespace guard against hand-typed vendor orders, other FHB
  connections and an FHB read-back adopting a foreign order. Instead the orders list search also matches
  Fulfillment.externalId / vendorReference (the shipments board and header search already did) for queries of at least
  3 characters: matching order ids are resolved in a separate query (account- and company-scoped like the list, newest
  first, capped at 200) and added as `id IN (…)` to the search OR, for the list, the tab counts and prev/next alike, so
  `M-M1001` finds the order holding that shipment. No migration.
  Tests: src/server/labels/link-cross-company.test.ts (same-line search + link incl. the P10-09 replace path and the
  OPERATOR refusal, out-of-scope attachedTo for a B-only member, scope missing either company, another line / no line /
  another group, noise not shown, both companies with the same number → no cross match in search / reverse view /
  form warning, live-shipment warning cross-company, list search by externalId and vendorReference); link.test.ts
  attachedTo now takes the actor.

- 2026-12-21 Support inbox: replacement / return requests + link back (owner approval 2026-12-21; BACKLOG P10-11).
  `POST /api/v1/requests` (scope `requests:write`, src/server/api/requests.ts, route src/app/api/v1/requests) opens ONE
  WARNING task (`inbox_request_replacement` / `inbox_request_return`, entity the Order, title „Заявка от inbox: замяна
  на <номер>“ / „… връщане на <номер>“, number without `#` like the bot-cancel task) with reason, agent and links —
  nothing goes to a warehouse or Shopify, no status change; audit `order.inbox_request` with the API key as actor (no
  userId). While such a task is open the bot's auto-cancel refuses the order with the new reason
  `inbox_request_open` (bot-cancel.ts openInboxRequest, checked after employeeWorkedOn; a resolved task no longer
  blocks). The task's text (reason, agent, links) is shown under its title on both order designs and in Сигнали и
  задачи (components/ui/InboxRequestBody.tsx, plain text, whitespace-pre-line): the body keeps the reason as its LAST
  line so the links are read back only from the lines the CRM wrote before it, and each is a link only if it passes
  isGorgiasTicketUrl / the inbox-host check again at render — the reason is never linkified. Strict Zod body; the e-mail must
  match (null / mismatch / unknown number = the same 404); lookup = findOrderByNumberAndEmail (newest matching order).
  ticket_url reuses the auto-cancel's isGorgiasTicketUrl; inbox_url (in its normalised form, like ticket_url) must be https on exactly the host of the new
  optional env `INBOX_BASE_URL` (src/lib/inbox.ts; unset → inbox_url must be null; there is no central env schema in
  the repo, so the var is parsed with Zod there and documented in .env.example). Duplicate = an open task of the same
  kind on the order → 409 with its id/url, checked under an advisory lock per order+kind (two calls at once: one
  task); resolving it allows a new request. Answer url = `${APP_URL || RENDER_EXTERNAL_URL}/orders/<id>` (the order
  page lists its open tasks; same base as the alert notifications), a bare path without either. Limit: the existing
  120/min plus 30 per key per sliding hour on this endpoint, every authenticated call counted, a 400 / 404 too (in memory, like the
  per-minute one). Prefix decision: a key with ANY write scope (orders:cancel or requests:write) starts `crm_rw_`
  (it writes into the CRM); `orders:cancel` stays OWNER-only (OWNER_ONLY_SCOPES), `requests:write` OWNER or ADMIN
  (the API keys form offers it to both). The order page (both designs, Shopify orders) and inbox-request rows in
  Сигнали и задачи show „Разговор в inbox ↗“ → `${INBOX_BASE_URL}/go/order/<number without #>` (new tab,
  noopener noreferrer), hidden when unset; bg + en keys. No migration. Docs: docs/api/README.md (new section),
  openapi.ts (1.2.0). Tests: src/server/api/requests.test.ts, src/lib/inbox.test.ts.
- 2026-12-21 Local demo data (owner request 2026-12-21, for a colleague's local copy): `pnpm demo:seed`
  (tools/demo-seed.ts) fills the LOCAL dev DB with the same synthetic data as the e2e suite: group „Демо фирма“
  (demo@example.com / demo-password-not-secret, TOTP key printed) with the synthetic Shopify orders, FHB and
  euShipments mirrors and fulfil data, plus every e2e seed group, the demo user OWNER in each (account switcher).
  Refuses unless DATABASE_URL is localhost/127.0.0.1/::1/db, NODE_ENV is not production, no RENDER env, and every
  existing user has an @example.com e-mail; a second run is a no-op. No migration, no app code change.

## Open questions
See SPEC.md §11.
- For GATE P3-G1 (ask euShipments): (1) which endpoint returns a product's stored barcode (get-products has none) —
  until then the sent barcode is kept in VendorProduct.raw.barcodeSent; (2) what create-order returns with
  `testMode: true` (we treat 2xx without error text as a pass); (3) time zone of orders-history DATE values (read as
  Europe/Sofia); (4) is get-prod-avails CUST_NAME exactly the get-user-companies NAME (used to attribute stock rows
  when one token sees several companies).
- Owner: put vendor cabinet screenshots in docs/reference-screens/{fhb,eushipments}/ (local only, git-ignored) so the
  mirror screens can be checked field by field (P2-08 / P3-06 coverage check not done).

## Done
- P0-01 scaffold (pnpm, Next.js App Router, worker entry, ESLint+Prettier, Vitest, Playwright, pino, scripts).
- P0-02 docker-compose (Postgres 16 + pgvector), `.env.example`, throwaway test DB per `pnpm test` run (tests/test-db.ts).
- P0-03 full Prisma schema for SPEC §3 incl. enums (LiveMode, CrmOrderStatus, OutboundStatus…), ERD comment.
- P0-04 tenant-scoped DB client + RLS migration; isolation tests (src/server/db/tenant-isolation.test.ts); audit
  findings fixed (composite FKs, global models, real transactions, append-only audit log).
- P0-05 Auth.js email+password+TOTP, sessions, rate-limited login; e2e login with 2FA (tests/e2e/auth.spec.ts).
- P0-06 accounts, memberships, roles, account switcher, RBAC matrix (src/server/auth/rbac.ts) with tests.
- P0-07 credentials vault (AES-256-GCM, AAD-bound), write-only UI, log redaction; tests prove no secret leaks.
- P0-08 audit log service + UI list (Настройки → Одит лог).
- P0-09 pg-boss worker: queues, cron, retry/backoff, dead letters + view with redrive (Настройки → Системни задачи).
- P0-10 outbox + sender with the liveMode gate, CANARY confirmation + daily cap, kill switch, read-back on unknown
  outcome, UNCERTAIN tasks; duplicate-submit and concurrency tests.
- P0-11 i18n (bg default, en), shell per DESIGN.md, empty pages; Playwright smoke + screenshots in docs/screens/.
- P0-12 render.yaml (web, worker, Postgres) validated against Render's schema (`pnpm render:validate`), health
  endpoints `/api/health` and `/api/health/ready`; GitHub Actions CI (typecheck, lint, tests).

- P1-01 Shopify GraphQL client (client credentials token, cost-based throttling, retries, Zod).
- P1-02 Магазини: add store (company, domain, code, currency, countries, app credentials → vault), settings
  (COD gateways, SKU prefix, write-back / stock push modes — raising them is OWNER-only), credential rotation,
  connection test job, manual sync buttons.
- P1-03 `/api/webhooks/shopify` (raw-body HMAC, size cap, dedupe, fast 200) + processing and registration jobs.
- P1-04 order import (idempotent, out-of-order safe, COD detection, normalised + original address, risk, tags),
  15-minute reconcile cron (also re-queues stuck webhook events), backfill N days (audited).
- P1-05 variant import + SKU auto-match with prefix stripping; matching queue (Продукти): link to a master SKU or
  create the master product from the variant.
- P1-06 orders list (tabs with counts, search, store/country/payment filters, paging), read-only order detail,
  Начало with attention numbers, today vs yesterday KPIs, COD by currency, recent orders. E2E with synthetic
  fixtures (tests/e2e/shopify.spec.ts, seed in tools/e2e.ts).


## Next
- GATE P1-G1 (owner): Shopify Dev Dashboard → create one app in the organisation that owns the stores, the scopes
  in SPEC §4 plus protected customer data access (otherwise addresses come back empty), release a version and install it on every store; then in
  the CRM Магазини → Добави магазин enter domain, code, currency, countries and the app's client ID + secret.
  The connection test, webhook registration, product sync and first order sync start automatically. Then set the
  SKU prefix and the COD gateway names per store and clear the matching queue in Продукти.
- Then phase 2 (FHB).
