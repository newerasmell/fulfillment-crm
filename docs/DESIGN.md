# UI design direction

We do **not** copy or scrape the vendor panels (ZOE, euShipments cabinet). We build one unified interface
for both warehouses, using the **vocabulary and grouping the team already knows** from those panels.
Screenshots of the vendor panels go in `docs/reference-screens/` **locally only** (they show real stock and
COD data, so `*.png` there is git-ignored and never committed) and work as a **coverage checklist**: every field or action
visible there must exist somewhere in the CRM, or be listed under "stays in the vendor panel" below.

Concept canvas (6 screens, clickable): the "Fulfillment CRM — дизайн концепция" artifact in Claude.
It is the visual reference for P0-11 and every UI task.

## Principles
1. **Familiar words, one place.** Menu groups follow euShipments (Работа / Склад / Пари / Справки /
   Настройки); names follow both panels (Товарителници, Приемане на стока, Наложен платеж, RMA → Връщания).
2. **Exceptions first.** Начало starts with "Изисква внимание" (за преглед, блокирани, с грешки, върнати за
   възстановяване, тикети, изчерпване). Every number links to the filtered list.
3. **Warehouse scope everywhere.** A segmented control in the header: Всички складове / FHB / euShipments.
   It filters every screen. Warehouse identity colours are used the same way everywhere (chips, chart
   series, dots), always with the name next to the colour.
4. **Show what will be sent.** Order detail shows the routing rule and the exact vendor payload.
5. **Original vs corrected.** Automatic corrections show the original crossed out; the original is kept.
6. **Keyboard first.** Ctrl/Cmd K search (order, AWB, customer, phone, SKU, EAN); J/K; A/H/R; "+ Създай"
   menu in the header (like ZOE "Create"): manual shipment, stock receipt, product.
7. **Every decision teaches the AI** (reason codes, "Не е вярно — защо?").
8. **Safety and freshness visible.** Mode per connection in the sidebar footer and on Складове; every stock
   number shows source and age (FHB push vs euShipments snapshot).
9. **Original names as hints.** In the warehouse mirror, each tab shows our Bulgarian name and the vendor's
   original name under it (e.g. "Приемане на стока / Stock receipts").

## Navigation (sidebar)
- Фирма on top: filter "Всички фирми" or one company of the group (only the companies the user may see); a
  group switcher appears above it only for people in more than one group.
- **Начало**
- **Работа:** Поръчки (badge: за преглед) · Товарителници (incl. tracking) · Връщания · Тикети от склада
- **Склад:** Продукти и наличности · Приемане на стока · Ръчни пратки и етикети
- **Пари:** Наложен платеж · Фактури · Справки
- **Настройки:** Складове и връзки · Магазини · Правила за маршрут · AI асистент · Офиси, PUDO, потребители
- Footer card: "Режим на складовете" (FHB · На живо, euShipments · Канарче 6/10) → Складове.
Header: search · warehouse scope · "+ Създай" · notifications · profile/language.

## Mapping from the vendor panels
| CRM | ZOE (FHB) | euShipments |
|---|---|---|
| Начало | — | Дашборд |
| Поръчки | Orders | Импорт → Поръчки/Товарителници |
| Товарителници | Shipments, Tracking | Статистика → Товарителници |
| Връщания | Return | RMA |
| Тикети от склада | Tickets | — |
| Продукти и наличности | Stock (+Archive, History) | Фулфилмънт → Продукти |
| Приемане на стока | Stock receipts | Фулфилмънт → Приемане на стока |
| Ръчни пратки и етикети | Create → shipment (Joy) | Товарителници (createAWB) |
| Наложен платеж | COD | Статистика → Наложен платеж |
| Фактури | — | Статистика → Списък с фактури |
| Справки | Stats | Статистика |
| Складове и връзки | API, Settings | Настройки → Ecommerce интеграции |
| Магазини | — | Интеграции → Електронни магазини |
| Офиси, PUDO, потребители | — | Информация → PUDO локации, Адресна книга, Клиентски данни |

**Stays in the vendor panel (no API for it — show a "в ZOE ↗" / "в euShipments ↗" link):**
ZOE batches and expiry dates, Extra material, Marketing, ticket text/replies (FHB API only sends ticket
event notifications); euShipments expiring products, news, work schedule.
**Unclear, ask the team:** euShipments "Дневни операции"; which Stats/Статистика reports are used weekly.

## Key screens (see the canvas)
1. **Начало** — attention cards; today KPIs (orders, items sold, AWBs, countries, couriers, with
   yesterday comparison and FHB/euShipments split); stacked bar chart of AWBs for 30 days per warehouse
   with hover readout; COD by currency (чака от куриера / получен / изплатен); per-country bars
   coloured by warehouse; recent events.
2. **Поръчки** — tabs with counts (За преглед, Готови, Блокирани, В транзит, Всички), filter chips,
   import from file, CSV/XLS export, table with warehouse chip + courier, checks chip, AI suggestion,
   sticky dark bulk bar.
3. **Поръчка** — customer & address with corrections, items with stock per warehouse, AI card,
   pre-flight checks, routing + payload preview, timeline, sticky decision bar.
4. **Продукти и наличности** — modelled on ZOE Stock: tabs (Наличности, Движения, Комплекти, Архив,
   Известия, Партиди и срокове ↗), search by name/SKU/RTM…/RSK…/EAN, quick filters with counts
   (Всички, С наличност, Нулева, Тестери, Свършват до 7 дни, Разминаване със Shopify),
   "Тестерите под оригинала" grouping, columns: product + TESTER badge, our SKU + EAN
   ("EAN = код в склада" or real EAN with "реален, от FHB" when the warehouse corrected it), FHB internal
   (RTM…) and external (RSK…) code, FHB physical/free, euShipments, Shopify, state; pagination 50/page.
   Right panel: codes, EAN history, stock per warehouse, last movements, actions.
5. **Складове и връзки** — connection cards (account: ZOE client id, euShipments company — real values come from the connection record; mode stepper;
   today numbers; freshness; "Отвори ZOE ↗"), emergency stop, mirror section with FHB/euShipments switch
   whose tabs follow each vendor's own menu with the original names under them, alerts feed.
6. **Карта на менюто** — the mapping table above, for onboarding the team.

## Tokens
Style B "плътен оперативен", chosen by the owner in the UI redesign (December 2026): dense, calm, every
table row readable. Tokens live in `src/app/globals.css` (`@theme`); never put raw hex in components.

| Token | Value | Use |
|---|---|---|
| bg | #EEF0F3 | app background (cool grey) |
| surface / surface-2 | #FFFFFF / #F6F7F9 | cards, tables / zebra rows, switchers, disabled fields |
| line | #D9DDE3 / soft #E8EBEF | borders / row dividers |
| hover | #F1F3F6 | hover on rows, menu items, ghost buttons |
| ink | #111418 (ink-2 #3A4049) | text |
| muted / label | #575E69 / #5D6470 | secondary text, table heads |
| accent | #1F4FD1, soft #E5ECFC, strong #163C9F | primary actions, active nav/tab, links, focus ring |
| FHB | #5B3CC4, chip #EFEAFB / text #4A2FA8 | warehouse identity (unchanged) |
| euShipments | #1F9A96, chip #E2F3F2 / text #136B68 | warehouse identity (unchanged) |
| ok | #17663B on #E3F2E9 | passed checks, ready |
| warn | #934204 on #FCEFE1 | warnings, held, auto-corrections |
| block | #A2190F on #FBE7E5 | blocking problems, destructive actions |
| dark panel | #111418 | AI card, bulk-action and decision bars |
| radius | card 6px (`rounded-card`), control 5px (`rounded-ctl`), pills 999px | |

FHB/euShipments chart pair validated for colour-blind separation (ΔE ≥ 18 deutan/tritan) and ≥3:1
contrast on white. Status colours are never reused for warehouses. Status is never colour-only.

**Type.** IBM Plex Sans 14px / 1.45 (UI), JetBrains Mono (ids, codes, numbers, tabular). Page title 22px
semibold; card title 15–16px semibold; labels and table heads 12px semibold, sentence case (no tracked
capitals). Standard Cyrillic shapes (`locl` off), as approved in the style mock-up.

**Density.** Controls 36px from `md` up, 44px on phones (`min-h-11 md:min-h-9`, see `src/components/ui/form.ts`).
Table rows about 38px (`tdCls`), every other row tinted (base layer in globals.css), hover tint on rows.
Card padding 16px, page gutter 16px (phone) / 24px (desktop), 16px between blocks.

**Shell.** Sidebar 248px, sticky, with its own scroll; "Режим на складовете" pinned at its foot. Menu items
are one line (long names end in "…", full name on hover). On phones the sidebar is a drawer behind ☰ in the
header (Escape or the backdrop closes it); the page starts right under the header.

**Dark theme.** Same style B at night (tokens redefined once, under `:root[data-theme="dark"]`). React renders
only the saved choice (`data-theme-pref`); a fixed inline script in the root layout sets `data-theme` before
first paint and follows the operating system live for "Според системата". Chosen per browser in the profile menu (cookie
`ui-theme`; default light). Warehouse colours stay violet / teal, lighter; solid status buttons keep a deep
fill so their white label stays readable. Never put `bg-white`/`text-black` on a surface: use the tokens.

**"Стар вид" (temporary).** While the redesign is tried out, the profile menu can switch to the previous
look (cookie `ui-style=classic`: old palette, Inter, 10/12px radii, 44px controls, capital table heads).
Layout fixes (menu, phone drawer, tables) stay in both. Remove the switch and its CSS block in globals.css
once the team has settled on the new look.

**States.** Focus: 2px accent outline. Disabled: grey fill + muted text + not-allowed cursor (never a faded
brand colour). Native selects share one arrow. Placeholders are sentence case.

UI language: Bulgarian default, English available; vendor status names shown as received
(e.g. "Information received") next to our Bulgarian status.
