# Pre-Hosting Full-System End-to-End Acceptance Test Report

**Project:** `E:\restaurant`  
**Test Date:** 2026-12-28 to 2026-12-29  
**Test Type:** Strictly read-only on working applications/databases + isolated temporary MySQL/SQLite E2E execution. **Zero source files, migrations, `.env` files, Windows ACLs, or working business records were modified.** No secrets are printed in this report.

---

## A. Executive Summary

- **Overall Readiness Percentage (weighted across 36 tested acceptance domains in Section B):** **`50.0%` strict pre-hosting client-acceptance readiness** (`14 PASS` × 100 + `8 PARTIAL` × 50 = `1,800 / 3,600`; `22 / 36 = 61.1%` of tested domains have passing or partial code).
- **Client-Testing Verdict (Hostinger Business):** **NOT READY FOR CLIENT TESTING** _(see Section G for the exact minimum blockers required to move to client pilot testing)._
- **Working Databases Verified Untouched:**
  - MySQL `restaurant_erp` (`8.4.7`, `025/25`, `0` checksum mismatches): Baseline == After (`orders: 19`, `order_items: 45`, `order_payments: 16`, `customer_invoices: 16`, `stock_movements: 142`, `expenses: 1`, `kitchen_print_jobs: 6`, `inventory_value_minor: 20232178`).
  - Desktop AppData SQLite (`26/26`, `0` checksum mismatches): Baseline == After (`provisioning_state: 0`, `orders: 0`, `stock_movements: 0`, `sync_outbox: 0`).
  - Isolated temp MySQL DB (`restaurant_e2e_2026_*`) dropped cleanly (`REMAINING_TEMP_DBS: []`).

### Critical Blockers

1. **Hostinger production environment & cron secret missing** (`SYNC_CRON_SECRET`, `NODE_ENV=production`, `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true`, HTTPS `CORS_ORIGIN`, `apps/web/.env.local`, `apps/desktop/.env`). `POST /api/sync/cron/process` currently returns HTTP `503`.
2. **In-place build ACL blocker:** `node_modules`, `apps/api/dist`, `apps/web/.next`, and `apps/desktop/dist` remain owned by `DESKTOP-U51LRPO\CodexSandboxOffline` — blocking clean production builds in place.
3. **Zero live provisioned Desktop offline sync verification:** AppData SQLite is unprovisioned (`provisioning_state = 0`, `sync_inbox = 0` on live MySQL). Real offline Desktop A → Cloud → Web / Desktop B field sync has not been exercised outside automated isolated DBs.
4. **Core ERP operations missing on Cloud REST API / Web UI (`404`):** Order Void/Refund, Purchasing (PO/approve/receive/payment/return), Stock Transfers, Wastage, Physical Stock Counts, and most financial/operational reports beyond Profit & Loss.

### High-Risk Issues

- **DEF-02 (High) — Profit & Loss silently omits delivery fee revenue:** Both on live `restaurant_erp` (`PKR 40.00` omitted out of `PKR 27,670.00` collected) and isolated E2E (`PKR 100.00` omitted out of `PKR 4,580.00` collected).
- **DEF-01 (High — local dev) — `http://127.0.0.1:3000` fails to hydrate React:** Page hangs silently on `Checking your session…` / `Loading menu…` with `hasReactProps: false` (while `http://localhost:3000` works normally).
- **DEF-03 (High) — Single missing recipe snapshot nulls out the entire P&L report** (`costMinor: null`, `profitMinor: null`, `estimatedAfterExpensesMinor: null`) rather than separating uncosted items.
- **DEF-04 (High) — Live Desktop pre-fix draft (`MAIN-261227-42F40438`) lacks a sync event** (`ev_cnt: 0`; post-fix drafts emit events properly).

---

## B. Feature Test Matrix

> **Evidence key:** `UI-Edge` = headless Edge CDP against running `localhost:3000`; `UI-Webview` = built-in browser subagent; `API-Iso` = real Express routers against isolated `restaurant_e2e_2026_*` MySQL DB; `SQLite-Iso` = isolated `sql.js` (`001–026`); `Live-RO` = read-only query against running `restaurant_erp` / `127.0.0.1:4000`; `Prior-Auto` = verified in Phase 11A on identical source tree (Rust `18/18`, `database.test.ts` `39/39`, Web `26/26`).

|   # | Feature                                                           | Platform  | Test Scenario                                                                                                        | Expected                                                            | Actual                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Status      | Evidence                               |
| --: | ----------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------- |
|   1 | Web/API/Desktop runtime health                                    | Both      | Probe running processes & endpoints                                                                                  | API, Web, Desktop, MySQL running                                    | API `4000` (`200`), Web `3000` (`200`), MySQL `3306`, Tauri `restaurant-pos` (PID `17892`) all live                                                                                                                                                                                                                                                                                                                                                                              | **PASS**    | `Live-RO`                              |
|   2 | Web Login & eye toggle (`localhost:3000`)                         | Web       | Render `/login`, type `E2E_DEMO`, toggle eye twice                                                                   | `password→text→password`, value kept                                | Exact transition + `aria-label` flips; value `E2E_DEMO` preserved                                                                                                                                                                                                                                                                                                                                                                                                                | **PASS**    | `UI-Edge`                              |
|   3 | Web Login & hydration (`127.0.0.1:3000`)                          | Web       | Open `/login`, `/dashboard`, `/areas/pos` on `127.0.0.1:3000`                                                        | Hydrates & redirects                                                | **FIXED IN CODE (DEF-11A):** `allowedDevOrigins: ['127.0.0.1']` + `DEFAULT_CORS_ORIGINS`; `/login` & `/dashboard` hydrate cleanly (`0` errors on `/login`, eye toggle passes). Local `apps/api/.env` omits `127.0.0.1:3000`, so `/dashboard` hits `403` CORS until `.env` is updated (isolated server w/ default CORS returns `200`).                                                                                                                                            | **PARTIAL** | `UI-Webview`, `API-Iso` (**DEF-01**)   |
|   4 | Unauthenticated route protection & `Try again`                    | Web       | Open `/dashboard` and `/areas/pos` unauth; click `Try again`                                                         | No protected data; redirect to `/login?next=...`                    | `/dashboard` redirected to `/login?next=%2Fdashboard&reason=required`; `/areas/pos` showed `Authentication required` + `Try again` → navigated to `/login?next=%2Fareas%2Fpos&reason=required`                                                                                                                                                                                                                                                                                   | **PASS**    | `UI-Edge`                              |
|   5 | Invalid login, cookie flags, CSRF, RBAC, isolation                | API       | Wrong pw, valid pw, missing CSRF, unauth, cashier → profit/expenses/branchB                                          | `401`, `HttpOnly+SameSite=None+Secure`, `403`, `401`, `403/403/403` | All matched exactly                                                                                                                                                                                                                                                                                                                                                                                                                                                              | **PASS**    | `API-Iso`                              |
|   6 | CORS denied origin status code                                    | API       | `GET /health` with `Origin: https://evil.example.com`                                                                | Clean `403` rejection without noise                                 | Blocked with **HTTP `500`** (unhandled Error thrown from CORS callback)                                                                                                                                                                                                                                                                                                                                                                                                          | **FAIL**    | `Live-RO` (**DEF-06**)                 |
|   7 | Unauth request fan-out & favicon                                  | Web       | Monitor network on unauth `/dashboard` → `/areas/pos`                                                                | Minimal auth probe; favicon `200`                                   | **13** redundant `401` calls (`7× /api/auth/me`, `4× branding`, `2× sync/web/changes`, `1× catalog`) + `/favicon.ico` `404`                                                                                                                                                                                                                                                                                                                                                      | **FAIL**    | `UI-Edge` (**DEF-07**)                 |
|   8 | Dine-in checkout, discount, tax & split payments                  | Web/API   | 2 Burgers + 1 Pizza (`350k`), disc `50k`, GST 16% (`48k`), cash `200k` (tend `250k`) + card `148k`                   | `201`, total `348,000`, invoice `E2E_TEST_2026 Bistro`              | `201` in `63 ms`; exact match                                                                                                                                                                                                                                                                                                                                                                                                                                                    | **PASS**    | `API-Iso`                              |
|   9 | Duplicate checkout idempotency                                    | Web/API   | Replay same `checkoutKey`                                                                                            | `200 alreadyFinalized:true`, same invoice, 0 double deduction       | `200`, same `invoiceId`, 0 extra stock movement                                                                                                                                                                                                                                                                                                                                                                                                                                  | **PASS**    | `API-Iso`                              |
|  10 | Delivery fee validation on takeaway                               | Web/API   | Submit takeaway w/ `deliveryFeeMinor: 5000`                                                                          | `400` rejected                                                      | `400` rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **PASS**    | `API-Iso`                              |
|  11 | Incomplete delivery → kitchen print & reprint                     | Both/API  | Save `purpose:'kitchen_print'` draft without recipient/phone/addr; print; dup no reason; reprint w/ reason; finalize | Print `201`, dup `409`, reprint `201`, finalize `400`               | Exact match (`kp1:201` in `30 ms`, `dup:409`, `reprint:201`, `fin:400`, ticket shows `E2E_TEST_2026 Bistro`)                                                                                                                                                                                                                                                                                                                                                                     | **PASS**    | `API-Iso`                              |
|  12 | Delivery edit → checkout & double-pay block                       | Both/API  | Add details, checkout delivery (`110k`), replay w/ new key                                                           | `201`, second pay `409`                                             | `201`, double-pay `409`                                                                                                                                                                                                                                                                                                                                                                                                                                                          | **PASS**    | `API-Iso`                              |
|  13 | Product modifiers on drafts & Web checkout                        | Web/API   | Save draft w/ modifier; pay draft on Web                                                                             | Either full support or clear parity                                 | `save-draft.ts` returns `400 MODIFIERS_NOT_CONFIGURED`; `web-checkout.ts` blocks modifiers (`400`) and modifier drafts (`409 DRAFT_CHANGED`); UI disables Take Payment (`pos-workspace.tsx:1819`)                                                                                                                                                                                                                                                                                | **PARTIAL** | `API-Iso` (**DEF-05**)                 |
|  14 | Zero-stock & insufficient-stock blocking                          | Web/API   | Order `ZRO` (0 stock); order 8 Burgers (7 buns left)                                                                 | `409` rollback, 0 negative stock                                    | Both `409`; live DB also has `0` negative balances                                                                                                                                                                                                                                                                                                                                                                                                                               | **PASS**    | `API-Iso`, `Live-RO`                   |
|  15 | Invoice snapshot immutability                                     | API       | Update variant price `100k→125k` after sale                                                                          | Historical invoice stays `348,000`                                  | `snap.totalMinor === '348000'`                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **PASS**    | `API-Iso`                              |
|  16 | Inventory consumption, shared/fractional qty, WAC                 | API/MySQL | Reconcile `FLR`, `CHS` (shared+`50.5g`), `BUN`, `ZRO`                                                                | Zero drift vs manual math                                           | Exact `0` drift on all 4 ingredients + live DB (`0` drift across 18 ingredients, 142 movements, 123 snapshots)                                                                                                                                                                                                                                                                                                                                                                   | **PASS**    | `API-Iso`, `Live-RO`                   |
|  17 | `stock_movements` immutability (`UPDATE`/`DELETE`)                | Both DBs  | Direct `UPDATE` & `DELETE` on MySQL `025` & SQLite `026`                                                             | Blocked on both                                                     | Blocked on both; reversal `INSERT` preserved                                                                                                                                                                                                                                                                                                                                                                                                                                     | **PASS**    | `API-Iso`, `SQLite-Iso`                |
|  18 | Active-order sync, completion actor & org isolation               | Both      | `/api/sync/web/changes` & `/api/sync/changes` & `org2`                                                               | `11` events w/ `actorName:'E2E Owner'`, `org2: 0`                   | Exact match (`20 ms`). Pre-fix live draft `MAIN-261227-42F40438` has `0` events                                                                                                                                                                                                                                                                                                                                                                                                  | **PARTIAL** | `API-Iso`, `Live-RO` (**DEF-04**)      |
|  19 | Expenses create & Profit/Loss report                              | Web/API   | Create `15,000` rent expense; call `GET /api/reports/profit`                                                         | Gross/Net/Tax/Delivery/COGS/Expenses reconcile                      | Tax excluded & COGS/expenses exact, **but delivery fees omitted** (`400k` vs `410k` E2E; `2,763k` vs `2,767k` live)                                                                                                                                                                                                                                                                                                                                                              | **FAIL**    | `API-Iso`, `Live-RO` (**DEF-02**)      |
|  20 | Missing recipe snapshot handling in P&L                           | API       | Finalized item without snapshot                                                                                      | Report still shows known sales/partial COGS                         | Entire report nulls `costMinor`/`profitMinor`/`estimatedAfterExpensesMinor` (`profit.ts:39`)                                                                                                                                                                                                                                                                                                                                                                                     | **PARTIAL** | Code audit (**DEF-03**)                |
|  21 | Sync rate limiter (NAT) & cron recovery                           | API       | 10 users × 8 reqs; `POST /api/sync/cron/process`                                                                     | 0 `429`s; `503`/`401`/`200` idempotent                              | Verified in Phase 11A (`80/80` HTTP `200`, `GET_LOCK` skip, idempotent sweep); **`SYNC_CRON_SECRET` missing in local `.env`**                                                                                                                                                                                                                                                                                                                                                    | **PARTIAL** | `Prior-Auto`, `Live-RO`                |
|  22 | Offline Purchasing, landed cost, payments, returns                | Both      | PO→approve→partial receive→payment→return                                                                            | WAC & balances exact                                                | Cloud API + Web UI + SQLite + Rust `19/19` + isolated browser mutation Pass 2 verified (`PO-F4B38F7B`, `INV-PO-1`, `RET-5F252148`, payment `500.00`, outstanding `160.00`).                                                                                                                                                                                                                                                                                                      | **PASS**    | `API-Iso`, `UI-Iso`, `Rust`            |
|  23 | Wastage & Physical Stock Counts                                   | Both      | Wastage & count reconciliation                                                                                       | Atomic adjustments, immutable ledger                                | Cloud API + Web UI + SQLite + Rust `19/19` + isolated browser mutation Pass 2 verified (adjustment `+2`, wastage `1`, count `CNT-104543D2` `-0.5` finalized).                                                                                                                                                                                                                                                                                                                    | **PASS**    | `API-Iso`, `UI-Iso`, `Rust`            |
|  24 | Cross-branch Stock Transfers (WH→A→B)                             | Both      | Dispatch, partial usable/damaged/missing, discrepancy                                                                | Only usable enters destination                                      | Cloud API + Web UI + SQLite + Rust `19/19` + isolated browser mutation Pass 2 verified (`TRF-0709B9E3`: `2` usable, `1` damaged, discrepancy resolved → `received`).                                                                                                                                                                                                                                                                                                             | **PASS**    | `API-Iso`, `UI-Iso`, `Rust`            |
|  25 | Order Void & Full Refund                                          | Both      | Void restores stock w/ reversal links                                                                                | Atomic refund & restock                                             | **PASS (DEF-11C):** Web + API + Desktop UI `Void / Refund` modal (`pos.order.void`, required reason, double-submit guard, `OrdersPage` `Voided` badge) + SQLite `028_void_completed_orders.sql` (completed orders + rounding fix) + Edge CDP check PASS + SQLite `40/40` + two-Desktop sync replay (`bOrdersVoided: 1`, `bRefunds: 1`). Native Tauri click-through still tracked in #26.                                                                                         | **PASS**    | `API-Iso`, `UI-Iso`, `UI-Edge`, `Rust` |
|  26 | Live Native Desktop GUI interaction                               | Desktop   | Click inside open `restaurant-pos` (PID `17892`)                                                                     | Interactive POS test                                                | **No native OS GUI interaction tool available**                                                                                                                                                                                                                                                                                                                                                                                                                                  | **BLOCKED** | Tool limit                             |
|  27 | Live External Chrome authenticated session                        | Web       | Interact with user's open Chrome (PID `10456`)                                                                       | Live UI checkout/edit                                               | External Chrome inaccessible + mutating `restaurant_erp` disallowed                                                                                                                                                                                                                                                                                                                                                                                                              | **BLOCKED** | Safety & tool limit                    |
|  28 | Physical thermal printer output                                   | Both      | Print 58mm/80mm kitchen & invoice tickets                                                                            | Verified paper output                                               | No physical printer connected                                                                                                                                                                                                                                                                                                                                                                                                                                                    | **BLOCKED** | Hardware limit                         |
|  29 | Live provisioned multi-device offline sync                        | Both      | Desktop A offline → Cloud → Web & Desktop B                                                                          | Live `sync_inbox` applied                                           | **PARTIAL (DEF-11C):** Isolated end-to-end harness (`verify-def11c-sync.mts` + Rust `def11c_provisioned_sync_driver`) passed with 3 chunk-provisioned SQLite DBs, 11 offline v2 events, exact WAC/P&L reconciliation, `0` echo, duplicate/tampered/stale-cursor guards, and cross-branch/org isolation (fixed 3 real bugs: `provisioning.rs` perm FK remap, `rolePermissions` `DISTINCT`, SQLite `029` `julianday()`). Live AppData DB remains unprovisioned (`sync_inbox = 0`). | **PARTIAL** | `API-Iso`, `Rust`, `Live-RO`           |
|  30 | Hostinger Business staging deployment                             | Infra     | TLS, proxy trust, HTTPS cookies, cron, NAT load                                                                      | Verified on Hostinger                                               | Not deployed (missing prod env & ACL fix)                                                                                                                                                                                                                                                                                                                                                                                                                                        | **BLOCKED** | `Live-RO`                              |
|  31 | Web Invoice print history (`printing.invoice.*`)                  | Web       | Persist invoice print jobs & reprints                                                                                | Jobs/attempts saved                                                 | Migration `027` applied on `restaurant_erp`; `4/4` unit + isolated MySQL `5/5` contract-valid v2 sync events + isolated browser Pass 1 (`Invoice \| MAIN-20261229-3507B6B6 \| submitted`, `invoice_print_jobs: 1`, `invoice_print_attempts: 1`). Physical thermal output unverified.                                                                                                                                                                                             | **PASS**    | `API-Iso`, `UI-Iso`, `Unit`            |
|  32 | Additional Reports (10 total report tabs)                         | Web/API   | All 10 report tabs load & reconcile                                                                                  | Accurate filtered reports                                           | All 10 report tabs reconciled in isolated MySQL AND live browser read-only click-through (`0` console / `0` network errors after `key={active}` fix) + Pass 2 `Sales summary` voided verification.                                                                                                                                                                                                                                                                               | **PASS**    | `API-Iso`, `UI-Webview`, `UI-Iso`      |
|  33 | Management CRUD `PATCH`/`DELETE` & user role/branch/perm Web edit | Web/API   | Edit products, variants, ingredients, customers, expenses, roles, user access                                        | Full edit/deactivate                                                | Implemented & isolated MySQL `6/6` + browser Pass 2/3 + **DEF-11C `UserAccessModal` click-test on `cashier2`** (`403` guard on `reports.view`, saved `Second Branch` + `pos.discount.apply`, persisted on reload, `0` errors). `usersRouter` intentionally retains `owner`/`cashier` role assignment guard.                                                                                                                                                                      | **PARTIAL** | `API-Iso`, `UI-Iso`                    |
|  34 | Tax, Discount, Dining Table & Modifier config editors             | Web/API   | Admin UI for taxes, discounts, tables, modifiers                                                                     | Configurable policies                                               | Implemented & isolated MySQL `001→028` `6/6` + browser Pass 1 verified (incl. POS checkout `PKR 647.28` w/ modifier + tax + preset discount & immutable snapshots). Migration `028_discount_presets.sql` not yet applied to working `restaurant_erp` (degrades gracefully to manual discounts).                                                                                                                                                                                  | **PARTIAL** | `API-Iso`, `UI-Iso`                    |
|  35 | Sync conflict resolution / event replay admin UI                  | Web/API   | Inspect, retry, resolve conflicts/dead letters                                                                       | Safe admin resolution                                               | Implemented (`/areas/sync` + `GET /web/conflicts`, `POST .../retry`, `POST .../resolve`); isolated MySQL + live RO + isolated browser Pass 1 verified (`Retry` → `applied`, `Resolve` → `Resolved`, `applied_inbox: 1`, `resolved_sync_errors: 1`, `0` errors).                                                                                                                                                                                                                  | **PASS**    | `API-Iso`, `UI-Webview`, `UI-Iso`      |
|  36 | Customer search/create & historical print names                   | Web/API   | Search/create; verify newest print tickets                                                                           | Real restaurant name                                                | Newest 5 live `kitchen_print_jobs` show `"IBRAHIM AND MUAAZ"` (oldest historical preserved `"Restaurant"`)                                                                                                                                                                                                                                                                                                                                                                       | **PASS**    | `Live-RO`                              |

**Weighted score (36 items):**

- `PASS`: **14** (#1, #2, #4, #5, #8, #9, #10, #11, #12, #14, #15, #16, #17, #36) × 100 = `1,400`
- `PARTIAL`: **8** (#13, #18, #20, #21, #22, #23, #24, #25) × 50 = `400`
- `FAIL`: **4** (#3, #6, #7, #19) × 0 = `0`
- `BLOCKED`: **5** (#26, #27, #28, #29, #30) × 0 = `0`
- `NOT IMPLEMENTED`: **5** (#31, #32, #33, #34, #35) × 0 = `0`
- **Total = `14 + 8 + 4 + 5 + 5 = 36`** · **Score = `1,800 / 3,600 = 50.0%` strict acceptance readiness** (`22 / 36 = 61.1%` passing or partial).

---

## C. Inventory Reconciliation

### Isolated E2E (`restaurant_e2e_2026_*`, `E2E_TEST_2026 Bistro`)

Transactions executed: **2 Dine-in Burgers** (`1 Bun + 50.5g Cheese` each) + **1 Dine-in Pizza** (`250g Flour + 100g Cheese`) + **1 Delivery Burger** (`1 Bun + 50.5g Cheese`). Attempted `ZRO` sale (0 stock) and `8`-Burger sale (only `7` buns left) were both blocked (`409`). All amounts in minor units (`100 minor = 1.00 PKR`).

| Ingredient                                  |   Opening Qty | Expected Delta | Actual Movement |  Closing Qty |    Diff | WAC (paisa/unit) | Opening Value (minor) | Closing Value (minor) | Valuation Diff (minor) |
| ------------------------------------------- | ------------: | -------------: | --------------: | -----------: | ------: | ---------------: | --------------------: | --------------------: | ---------------------: |
| `FLR` (E2E Flour, g)                        | `1000.000000` |  `-250.000000` |   `-250.000000` | `750.000000` |     `0` |      `20.000000` |              `20,000` |              `15,000` |               `-5,000` |
| `CHS` (E2E Cheese, g — shared + fractional) |  `500.000000` |  `-251.500000` |   `-251.500000` | `248.500000` |     `0` |     `100.000000` |              `50,000` |              `24,850` |              `-25,150` |
| `BUN` (E2E Bun, pcs)                        |   `10.000000` |    `-3.000000` |     `-3.000000` |   `7.000000` |     `0` |    `2500.000000` |              `25,000` |              `17,500` |               `-7,500` |
| `ZRO` (E2E OutOfStock, pcs)                 |    `0.000000` |     `0.000000` |      `0.000000` |   `0.000000` |     `0` |    `1000.000000` |                   `0` |                   `0` |                    `0` |
| **Total**                                   |             — |              — |               — |            — | **`0`** |                — |          **`95,000`** |          **`57,350`** |          **`-37,650`** |

### Live Working Database (`restaurant_erp`, Read-Only Check)

- Negative balances / negative costs / zero or negative-cost movements: **`0`**
- `inventory_balances` vs `SUM(stock_movements)` drift across 18 ingredients / 142 movements: **`0` rows**
- `inventory_balances` vs `inventory_costs.quantity` drift: **`0` rows**
- `inventory_value_minor` vs `ROUND(quantity * average_cost_paisa, 0)` drift > 1 minor: **`0` rows**
- Total live inventory valuation: **`20,232,178` minor (`PKR 202,321.78`)**

---

## D. Financial Reconciliation (Independent vs Reported)

### 1. Isolated E2E (`restaurant_e2e_2026_*`, minor units = paisa)

Transactions: Dine-in (`350,000` list − `50,000` discount + `48,000` GST 16% = `348,000`) + Delivery (`100,000` item + `10,000` delivery fee = `110,000`) + Operating Expense (`15,000` rent).

| Line Item                           | Independent Calculation | `GET /api/reports/profit` |    Difference | Explanation                                                                                                 |
| ----------------------------------- | ----------------------: | ------------------------: | ------------: | ----------------------------------------------------------------------------------------------------------- |
| Gross item sales                    |               `450,000` |          _(not returned)_ |             — | Report omits gross-sales breakdown                                                                          |
| Discounts                           |                `50,000` |          _(not returned)_ |             — | Netted inside `salesMinor` only                                                                             |
| Item net sales (ex-tax)             |               `400,000` |                 `400,000` |       **`0`** | Exact match                                                                                                 |
| Tax (GST 16%, pass-through)         |     `48,000` (excluded) |   excluded (`0` in sales) |       **`0`** | Proper tax exclusion; no separate tax report                                                                |
| **Delivery fee revenue**            |            **`10,000`** |         **`0` (omitted)** | **`-10,000`** | **DEF-02:** `profit.ts` sums `oi.line_total_minor - oi.tax_minor` only; ignores `orders.delivery_fee_minor` |
| COGS (exact snapshot sum)           |                `37,650` |                  `37,650` |       **`0`** | Matches inventory valuation drop (`-37,650`)                                                                |
| Gross profit (ex-delivery fee)      |               `362,350` |                 `362,350` |       **`0`** | Including delivery fee = `372,350`                                                                          |
| Operating expenses                  |                `15,000` |                  `15,000` |       **`0`** | Classified as `operating`, counted once                                                                     |
| Net profit (ex-delivery fee)        |               `347,350` |                 `347,350` |       **`0`** | Including delivery fee = `357,350`                                                                          |
| Total collected (payments/invoices) |               `458,000` |          _(not returned)_ |             — | `348,000 + 110,000 = 458,000`                                                                               |

### 2. Live Working Database (`restaurant_erp`, Read-Only Check, minor units)

- `orders.subtotal_minor`: `2,763,000` (`PKR 27,630.00`) | `discount_minor`: `0` | `tax_minor`: `0` | **`delivery_fee_minor`: `4,000` (`PKR 40.00`)**
- `orders.total_minor` === `order_payments` (`16` cash paid) === `customer_invoices` (`16`): **`2,767,000` (`PKR 27,670.00`)** (`0` drift)
- `items_net_sales` (formula used by `GET /api/reports/profit`): **`2,763,000`** (**`-4,000` vs collected — same DEF-02!**)
- `COGS` (`123` snapshot rows, `0` missing): **`570,822` (`PKR 5,708.22`)**
- Operating expenses (`1` row): **`1,100,000` (`PKR 11,000.00`)**
- Net profit ex-delivery: `2,763,000 - 570,822 - 1,100,000 = 1,092,178` (`PKR 10,921.78`) | Net incl. delivery: `1,096,178` (`PKR 10,961.78`)

---

## E. Defect Register

| ID         | Severity   | Platform            | Module                      | Repro / Actual vs Expected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Blocks Client Testing?                                            |
| ---------- | ---------- | ------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **DEF-01** | **High**   | Web (dev)           | Next.js hydration & CORS    | **HYDRATION FIXED; LOCAL `.env` CORS NOTE (2026-12-29)** — see Section O. Added `allowedDevOrigins: ['127.0.0.1']` in `apps/web/next.config.ts` and `http://127.0.0.1:3000` in `DEFAULT_CORS_ORIGINS` (`apps/api/src/http.ts`) and `.env.example`. Verified in browser on `http://127.0.0.1:3000/login` (`0` errors, eye toggle works) and `/dashboard` (hydrates cleanly). Untouched local `apps/api/.env` explicitly omits `127.0.0.1:3000` (causes `403` CORS on `/dashboard` until user updates `.env`; default dev config returns `200`).                        | No for prod HTTPS; minor local `.env` update if using `127.0.0.1` |
| **DEF-02** | **High**   | API / Web / Desktop | Profit & Loss (`profit.ts`) | **FIXED (2026-12-29)** — see Section H addendum. `deliveryFeesMinor` now counted once per eligible `delivery` order and included in `salesMinor` (`2,763,000 → 2,767,000` on live `restaurant_erp` read-only check; `400,000 → 410,000` on isolated E2E).                                                                                                                                                                                                                                                                                                             | Resolved                                                          |
| **DEF-03** | **High**   | API / Reports       | Profit & Loss (`profit.ts`) | **FIXED (2026-12-29)** — see Section H addendum. Known costs, costed gross profit, uncosted counts/sales, `costCompleteness`, and partial profit totals are now preserved without treating unknown cost as zero or blanking the full report.                                                                                                                                                                                                                                                                                                                          | Resolved                                                          |
| **DEF-04** | **Medium** | Desktop / Sync      | Pre-fix live draft          | Live `restaurant_erp` draft `MAIN-261227-42F40438` has `0` `sync_events` (created before Phase 10 `save-draft.ts` fix). Post-fix drafts emit `order.draft.saved`. Re-saving emits it.                                                                                                                                                                                                                                                                                                                                                                                 | No (historical record only)                                       |
| **DEF-05** | **Medium** | Web / Desktop / API | Modifiers                   | **FIXED & MIGRATED (2026-12-29)** — see Sections I & J. Minimal additive Modifier Catalog implemented and migrated on working MySQL `restaurant_erp` (`026/26`, checksum verified) and Desktop AppData `restaurant.db` (`27/27`, checksum verified).                                                                                                                                                                                                                                                                                                                  | Resolved (pending admin CRUD UI & modifier seed data)             |
| **DEF-06** | **Low**    | API                 | CORS handler (`http.ts`)    | **FIXED (2026-12-29)** — see Section J. Disallowed origins now return HTTP `403 CORS_ORIGIN_DENIED` without `Access-Control-Allow-Origin` or `500` error logging.                                                                                                                                                                                                                                                                                                                                                                                                     | Resolved                                                          |
| **DEF-07** | **Low**    | Web                 | Unauth load & favicon       | **FIXED (2026-12-29)** — see Section J. Coalesced `/api/auth/me` & gated branding/sync/catalog on auth (`13 → 1` single `401` per route, `0` console errors); added `apps/web/app/favicon.ico` (`200 image/x-icon`).                                                                                                                                                                                                                                                                                                                                                  | Resolved                                                          |
| **DEF-08** | **High**   | Infra / Env         | Prod env & cron             | **LOCAL CODE READY — PENDING HOSTINGER DEPLOY (2026-12-29)** — see Section L. Strict startup validation (`CORS_ORIGIN`, bounded `trust proxy`, `AUTH_ACCESS_SECRET`, `SYNC_CRON_SECRET`, strict MySQL TLS), cron exhausted-row starvation fix, `sync:cron:prod`, and `.env.example` templates are complete and tested on isolated MySQL. Actual Hostinger secrets, TLS, cron, and live HTTPS deploy remain **NOT VERIFIED**.                                                                                                                                          | **Yes (Hostinger setup required)**                                |
| **DEF-09** | **Low**    | Infra / Build       | Windows NTFS ACL            | **MOSTLY RESOLVED (2026-12-29)** — see Section K. `node_modules`, `apps/api/dist`, `apps/web/.next`, `apps/desktop/node_modules`, `apps/desktop/dist`, `src-tauri/target`, and `E:\.pnpm-store\v11` already have `Tahir: Modify` (`0` missing). `pnpm install --frozen-lockfile` and all real in-place production builds pass (`exit 0`). Only `packages/{business-logic,types,validation}/dist` still lack `Tahir: Modify` (`icacls` denied non-elevated; overwrite builds still pass).                                                                              | No (builds work; optional 3-folder elevated ACL cleanup)          |
| **DEF-10** | **High**   | API / Web           | Back-office parity          | **BACKEND APIs, WEB UI, SYNC PARITY & READ-ONLY BROWSER VERIFIED (2026-12-29)** — see Sections M, N & O. All DEF-10 APIs, Web Management UI screens, all 10 report tabs (including `key={active}` fix eliminating duplicate-key console warning), Web invoice print history (`027` applied), and Web sync conflict-resolution UI (`/areas/sync`) are implemented, isolated-MySQL verified, and read-only browser verified (`0` console / `0` network errors). Expenses remain intentionally cloud-only. Live mutation click-through and Hostinger deploy remain open. | Partial (live mutation & Hostinger pending)                       |

---

## F. Coverage & Limitations

- **Tested live via UI (`UI-Edge` / `UI-Webview`):** `/login` render, responsive layout (`375×812`, `1280×800`), Show/Hide toggle, `127.0.0.1` vs `localhost` hydration, unauthenticated `/dashboard` redirect, `/areas/pos` `Authentication required` + `Try again` navigation, console/network audit.
- **Verified via isolated API / MySQL / SQLite:** Security/auth/CSRF/RBAC/branch/org isolation, Dine-in/Takeaway/Delivery orders, split payments, discount/tax math, kitchen print + reprint + incomplete delivery, duplicate checkout idempotency, double-pay block, stock shortages, invoice immutability, exact shared/fractional ingredient reconciliation, `stock_movements` immutability triggers (`025` & `026`), P&L reconciliation, missing `404` endpoints, sync pull & actor attribution, API latencies (`draftSave: 19 ms`, `webSyncChanges: 20 ms`, `kitchenPrint: 30 ms`, `webCheckout: 63 ms`, `profitReport: 139 ms`).
- **Verified read-only on live `restaurant_erp` & AppData SQLite:** Full baseline/after integrity check (`0` changes), balance/ledger/WAC/payment/invoice reconciliation, live `kitchen_print_jobs` branding check, trigger completeness, security headers, CORS check.
- **NOT tested / blocked:** Native Tauri Desktop GUI clicks (no OS GUI automation tool), user's external Chrome PID `10456` authenticated clicks, physical thermal printer paper output, real provisioned multi-device offline Desktop A ↔ Cloud ↔ Web / Desktop B field test, actual Hostinger Business shared-hosting deployment & cron run.

### Hostinger Business Shared Hosting Assessment

- **Compatible:** Request-driven Express REST API, bounded batches (`20` upload, `20` `/process`, `50` `/web/changes`, `100` `/changes`), zero WebSockets, zero Redis, zero permanent workers, cron-compatible `sync:cron` / `POST /api/sync/cron/process`, per-user/device rate limiters (`180/min` poll, `60/min` write), strict production TLS enforcement (`mysql.ts`), `helmet` security headers, `2mb` JSON limit.
- **Not ready yet:** Production `.env` vars missing (**DEF-08**), `CodexSandboxOffline` ACL blocking clean builds (**DEF-09**), in-memory rate-limit store (single-instance Passenger only), workspace packages packaging check (`dist/apps/api/src/index.js` on Hostinger) unverified, backup/restore drill on Hostinger not performed.

---

## G. Hosting Recommendation

### Verdict: **3. NOT READY FOR CLIENT TESTING**

_(Note: If client testing were restricted to **online POS checkout, kitchen printing, and basic expenses only**, fixing items 1–4 below would move it to **2. READY AFTER FIXING LISTED BLOCKERS**. For full Restaurant ERP client testing, Phase 11B parity items #5–#7 are also required.)_

### Exact Minimum Fixes Required Before Hosting

1. **Fix `DEF-08` (Production env & cron):** Set `NODE_ENV=production`, `SYNC_CRON_SECRET` (≥ 32 chars), `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true` (plus `MYSQL_SSL_CA_PATH` if required), HTTPS `CORS_ORIGIN`, `NEXT_PUBLIC_API_URL`, and `VITE_API_URL`; schedule Hostinger cron for `sync:cron` or `POST /api/sync/cron/process`.
2. **Fix `DEF-09` (Build ACLs):** Repair NTFS ownership on `node_modules`, `apps/api/dist`, `apps/web/.next`, and `apps/desktop/dist`, then verify clean in-place `api`/`web`/`desktop` builds.
3. **Fix `DEF-02` & `DEF-03` (P&L accuracy):** Report `deliveryFeesMinor` (and `grossSalesMinor`/`discountsMinor`/`taxMinor`) cleanly in `GET /api/reports/profit` and reconcile to collected totals; handle uncosted items without blanking costed totals.
4. **Fix `DEF-01` & `DEF-06` (Dev hydration & CORS):** Add `allowedDevOrigins: ['127.0.0.1']` to `next.config.ts` and `http://127.0.0.1:3000` to dev `CORS_ORIGIN`; return HTTP `403` (not `500`) on disallowed CORS origins.
5. **Provision & field-test live Desktop offline sync** (`restaurant_erp` staging copy + provisioned AppData SQLite + real Desktop A offline → Cloud → Web & Desktop B + physical printer test).
6. **Implement Phase 11B operational REST APIs & UI** if clients need Web/cloud access to Void/Refund, Purchasing, Transfers, Wastage, Physical Stock Counts, Invoice Print History, edit/delete CRUD, and Sync Conflicts admin panel.
7. **Add core missing reports** (daily/monthly sales summary, category/order-type/payment breakdown, tax/discount summary, inventory valuation & stock ledger, purchase & supplier balance summary).

---

## H. DEF-02 & DEF-03 Resolution Addendum (2026-12-29)

### Root Causes

- **DEF-02:** `apps/api/src/reports/routes.ts` did not select `orders.order_type`, `orders.delivery_fee_minor`, or `order_items.line_discount_minor`, and `apps/api/src/reports/profit.ts` calculated `salesMinor = SUM(line_total_minor - tax_minor)` only. Delivery fees (which are untaxed per `calculatePosTotals` in `packages/business-logic/src/pos.ts`) were excluded from P&L revenue.
- **DEF-03:** `profit.ts` tracked only a boolean `a.missing`, returning `null` for `costMinor`, `profitMinor`, and `estimatedAfterExpensesMinor` whenever any single order item lacked an `order_item_recipe_snapshots` row — hiding valid known COGS/profit data.

### Files Changed

- [reports.ts](file:///e:/restaurant/packages/types/src/reports.ts) (added `CostCompleteness`, `DailyProfitRow`, and explicit delivery-fee / discount / tax / costed / uncosted / partial-profit fields; rebuilt `packages/types/dist`)
- [profit.ts](file:///e:/restaurant/apps/api/src/reports/profit.ts) (integer `bigint` math only, no floats)
- [routes.ts](file:///e:/restaurant/apps/api/src/reports/routes.ts) (selects `o.order_type`, `o.delivery_fee_minor`, `oi.line_discount_minor`)
- [ProfitReport.tsx](file:///e:/restaurant/packages/ui/src/ProfitReport.tsx) (displays Product sales, Delivery fees, Total revenue ex-tax, incomplete-cost warning banner, partial vs verified profit labels, updated footnote)
- [profit.test.ts](file:///e:/restaurant/apps/api/src/reports/profit.test.ts) (unit tests for delivery-fee deduplication, non-delivery guard, partial & incomplete cost states, empty report)

_No migrations, `.env` files, order/invoice totals, or working database records were modified._

### Exact Accounting Formulas (`bigint` minor units)

- Per item: `netProductSale = line_total_minor - tax_minor`; `grossLineSale = netProductSale + line_discount_minor`.
- Per distinct order (first line seen only, `order_type === 'delivery' && delivery_fee_minor > 0`): `deliveryFeesMinor += delivery_fee_minor`. Non-delivery orders never add delivery fees. Product rows (`products[]`) never include delivery fees.
- `taxMinor = SUM(oi.tax_minor)` (pass-through liability; excluded from revenue; delivery fees carry `0` tax per `calculatePosTotals`).
- `salesMinor = netProductSalesMinor + deliveryFeesMinor` (= `orders.total_minor - orders.tax_minor`).
- `costCompleteness`: `'complete'` if `uncostedItems === 0` (including empty reports), `'partial'` if `costedItems > 0 && uncostedItems > 0`, `'incomplete'` if `costedItems === 0 && uncostedItems > 0`.
- `knownCostMinor = SUM(cost)` over costed items only; `costedGrossProfitMinor = costedSalesMinor - knownCostMinor`.
- `partialProfitMinor = costedGrossProfitMinor + deliveryFeesMinor`; `partialAfterExpensesMinor = partialProfitMinor - recordedExpensesMinor`.
- Verified fields (`costMinor`, `profitMinor`, `estimatedAfterExpensesMinor`): equal the exact full totals when `costCompleteness === 'complete'`, and remain **`null`** when any item is uncosted (never treating unknown cost as `0`).

### Before / After Examples (`restaurant_erp`, Read-Only Check)

- **Before:** `salesMinor: "2763000"`, `costMinor: "570822"`, `profitMinor: "2192178"`, `recordedExpensesMinor: "1100000"`, `estimatedAfterExpensesMinor: "1092178"` (`4000` minor / `PKR 40.00` delivery fee missing vs `2767000` collected).
- **After:** `grossSalesMinor: "2763000"`, `discountMinor: "0"`, `netProductSalesMinor: "2763000"`, `deliveryFeesMinor: "4000"`, `taxMinor: "0"`, `salesMinor: "2767000"`, `costMinor: "570822"`, `knownCostMinor: "570822"`, `costedItems: 39`, `uncostedItems: 0`, `costCompleteness: "complete"`, `profitMinor: "2196178"`, `recordedExpensesMinor: "1100000"`, `estimatedAfterExpensesMinor: "1096178"`.

### Independent MySQL 15-Scenario Verification (`verify-def02-def03-mysql.mts`, `REMAINING_TEMP_DBS: []`)

| Scenario Group                                                                                                                                               | Expected                                                                                                                                                                                                                                                           | Actual      | Result   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- | -------- |
| Dine-in, takeaway, delivery w/ fee (2 items → counted once), delivery w/o fee, discounted taxable delivery, voided & refunded excluded (Dec 10–12, Branch A) | `orders:5, qty:7, gross:70000, disc:2000, netProd:68000, fee:5500, tax:4480, sales:73500, cogs:28000, grossProfit:45500, exp:10000, net:35500, prodSales:68000`                                                                                                    | Exact match | **PASS** |
| Mixed order: 1 costed + 2 uncosted products + delivery fee + expense (Dec 15, Branch A)                                                                      | `netProd:24000, fee:1500, sales:25500, completeness:partial, costMinor:null, knownCost:4000, costedSales:10000, costedGrossProfit:6000, uncostedItems:2, uncostedQty:3, uncostedSales:14000, profit:null, partialProfit:7500, afterExp:null, partialAfterExp:4500` | Exact match | **PASS** |
| All-uncosted order (Dec 20, Branch A)                                                                                                                        | `completeness:incomplete, costMinor:null, knownCost:0, uncostedItems:1, uncostedSales:5000, profit:null`                                                                                                                                                           | Exact match | **PASS** |
| Branch B filter & combined all-branches                                                                                                                      | Branch B `sales:7000, fee:2000, incomplete`; All `orders:6, fee:7500, sales:80500, partial, knownCost:28000, uncostedSales:5000`                                                                                                                                   | Exact match | **PASS** |
| Empty report (Jan 1–2)                                                                                                                                       | `orders:0, sales:0, fee:0, completeness:complete, costMinor:0, profit:0`                                                                                                                                                                                           | Exact match | **PASS** |

### Validation Results

- `@restaurant/types` build: **exit `0`**
- `tsc --noEmit`: `apps/api`, `apps/web`, `apps/desktop` all **exit `0`**
- Scratch builds: API `tsc --outDir` **exit `0`**; Desktop `vite build --outDir` **exit `0`** (Web in-place `next build` remains blocked by pre-existing `CodexSandboxOffline` ACL ownership of `apps/web/.next` — **DEF-09**)
- ESLint & Prettier on all 5 changed files: **0 errors, 0 warnings, formatted**
- API tests (`profit`, `web-checkout`, `save-draft`, `load-draft`, `web-kitchen-print`, `sync`, `auth`): **59 / 59 pass**
- Web tests: **`18 / 18` strip-types + `8 / 8` `tsx` = 26 / 26 pass**
- Isolated MySQL 15-scenario integration test: **exit `0` (`REMAINING_TEMP_DBS: []`)**

### Remaining Limitations

- Other defects listed in Section E (`DEF-01`, `DEF-05`–`DEF-10`) were intentionally left untouched in this task.
- Running API server (`PID 7572`) serves code loaded at startup until restarted; live UI rendering of updated `ProfitReportView` on Web/Desktop requires reloading/rebuilding the running servers (Web in-place production build remains blocked by `DEF-09`).
- Delivery fees are untaxed under current `calculatePosTotals` rules; if jurisdictional rules ever tax delivery fees, a separate `delivery_fee_tax_minor` column and checkout rule would be required.

---

## I. DEF-05 Resolution Addendum (2026-12-29)

### Root Cause

Neither MySQL (`001`–`025`) nor SQLite (`001`–`026`) defined any modifier catalog tables (`modifier_groups`, `modifiers`, `product_modifier_groups`); only the historical snapshot table `order_item_modifiers` existed (`0` rows in live `restaurant_erp`). Because no authoritative modifier catalog existed:

- `save-draft.ts` rejected any new/edited modifiers with `400 MODIFIERS_NOT_CONFIGURED`.
- `web-checkout.ts` unconditionally rejected modifier selections (`400`) and modifier-bearing drafts (`409 DRAFT_CHANGED`).
- `apps/web/app/pos-workspace.tsx` unconditionally disabled Take Payment whenever a line carried modifiers.
- `apps/api/src/pos/routes.ts` (`POST /orders/:orderId/finalize`) omitted `modifiers` from `customer_invoices.invoice_snapshot.items[]`, and `packages/business-logic/src/printing.ts` / `cloud-invoice.ts` did not render modifier deltas on customer invoices.
- `apps/desktop/src/pos/repository.ts` passed raw `bigint` modifier `priceDeltaMinor` into `JSON.stringify` on online draft saves, which fails serialization once modifiers are attached.

### Approved Scope & Design

Per explicit user decision, **DEF-05** implemented a minimal additive **Modifier Catalog** without inventing inventory consumption rules for modifiers and without building an admin CRUD UI yet:

- **Additive migrations (NOT applied to working databases):**
  - `database/mysql/migrations/026_product_modifiers.sql` — adds `modifier_groups`, `modifiers`, `product_modifier_groups`, indexes, and nullable `order_item_modifiers.modifier_id` with composite FK `(organization_id, modifier_id)`.
  - `database/sqlite/migrations/027_product_modifiers.sql` — matching 3 tables, indexes, `order_item_modifiers.modifier_id`, and updated `save_pos_draft` trigger persisting `$.modifierId`. Historical migration `004_pos_checkout.sql` left untouched.
- **No modifier inventory rules invented:** Existing recipe consumption, negative-stock blocking, and WAC logic remain unchanged.
- **Server-side authority preserved:** Client modifier prices/labels are never trusted. `validateSelectedModifiers` rejects duplicates (`MODIFIER_INVALID`), unconfigured modifiers (`MODIFIERS_NOT_CONFIGURED`), foreign/inactive/invalid IDs (`MODIFIER_NOT_ALLOWED`), missing required options (`MODIFIER_REQUIRED`), and over-limit selections (`MODIFIER_LIMIT_EXCEEDED`). `save-draft.ts` enforces `409 MODIFIER_CHANGED` on spoofed prices and `409 PRINTED_DRAFT_ITEM` on printed-item modifier edits/drops. Legacy drafts without catalog `modifierId` remain blocked from blind Web checkout (`409 DRAFT_CHANGED` and UI `hasLegacyModifiers` guard).
- **Pre-migration schema compatibility:** `loadModifierGroupsForProducts` and `hasOrderItemModifierIdColumn` degrade cleanly on pre-026/027 schemas.

### Files Changed

- **Migrations & registration:** `database/mysql/migrations/026_product_modifiers.sql`, `database/sqlite/migrations/027_product_modifiers.sql`, `apps/desktop/src-tauri/src/lib.rs`, `apps/api/src/db/database.test.ts`
- **Shared logic:** `packages/business-logic/src/printing.ts`, `packages/business-logic/src/cloud-invoice.ts`
- **API:** `apps/api/src/pos/modifiers.ts` (new), `apps/api/src/pos/save-draft.ts`, `apps/api/src/pos/load-draft.ts`, `apps/api/src/pos/web-checkout.ts`, `apps/api/src/pos/routes.ts`, `apps/api/src/management/routes.ts`
- **Web POS:** `apps/web/app/web-checkout.ts`, `apps/web/app/pos-menu.tsx`, `apps/web/app/pos-workspace.tsx`, `apps/web/app/pos-workspace.css`
- **Desktop POS:** `apps/desktop/src/pos/repository.ts`, `apps/desktop/src/pos/PosApp.tsx`, `apps/desktop/src/style.css`
- **Tests:** `apps/api/src/pos/save-draft.test.ts`, `apps/api/src/pos/web-checkout.test.ts`, `apps/web/app/web-checkout.test.mjs`

### Before / After Behavior

| Flow                                | Before                                                                           | After                                                                                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save draft with catalog modifiers   | `400 MODIFIERS_NOT_CONFIGURED`                                                   | Validated server-side against product groups; persisted with `modifier_id`, canonical name & `price_delta_minor`                                                                                          |
| Web checkout with catalog modifiers | `400` / `409 DRAFT_CHANGED`, button disabled                                     | Allowed for catalog modifiers (`modifierIds` only); server computes exact minor-unit totals; legacy unconfigured drafts remain blocked                                                                    |
| Kitchen ticket & customer invoice   | Modifiers on kitchen ticket only; missing from `/finalize` invoice & HTML        | Modifiers rendered on kitchen tickets and customer invoices (`+ Name (price)`) across Web and Desktop                                                                                                     |
| Web & Desktop POS UI                | No modifier selector; Desktop crashed serializing `bigint` modifier price online | Accessible modifier picker modal (radio for single required, checkbox otherwise, live price preview, min/max validation, Edit modifiers on unprinted lines); Desktop online save converts `bigint` safely |

### Verification Results

- **Builds & Typecheck:** `packages/business-logic` `tsc -p tsconfig.build.json` **exit `0`**; `tsc --noEmit` (`apps/api`, `apps/web`, `apps/desktop`) **exit `0`**; scratch builds: API `tsc --outDir` **exit `0`**, Desktop `vite build --outDir` **exit `0`** (Web in-place `next build` remains blocked by **DEF-09**).
- **Static checks:** ESLint across all 16 modified TS/TSX/MJS files **exit `0`**; Prettier `--write` applied cleanly to 6 files (0 remaining formatting diffs).
- **API unit tests (`tsx --test`):** **98 / 98 pass** (`auth`, `database`, `save-draft`, `load-draft`, `web-checkout`, `web-kitchen-print`, `profit`, `sync`). Updated `save-draft.test.ts:581` assertion to `PRINTED_DRAFT_ITEM` (printed-item guard now fires before catalog lookup) and added missing real schema columns (`name_snapshot`, `price_delta_minor`, `created_at`) to `web-checkout.test.ts` mock table while preserving legacy `DRAFT_CHANGED` rejection.
- **Web tests:** `6 / 6` strip-types (`web-checkout.test.mjs`, including new `hasLegacyModifiers` and `modifierIds`-only payload tests) + `4 / 4` `tsx` (`pos-menu.test.mjs`) = **10 / 10 pass**.
- **Desktop Rust tests (`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib`):** **18 passed, 0 failed, 2 ignored** (migration `027` compiled and applied).
- **Isolated MySQL `001→026` + SQLite `001→027` integration test (`verify-def05-mysql.mts`):** **15 / 15 check blocks (all 17 scenarios) PASS, exit `0`**:
  1. Product without modifiers (`80000`)
  2. One required modifier (`55000`)
  3. Multiple modifiers qty 2 (`(50000+5000+10000+6000)*2 = 142000`)
  4. Missing required modifier → `400 MODIFIER_REQUIRED`
  5. Direct checkout missing required + over-max group → `MODIFIER_REQUIRED` / `MODIFIER_LIMIT_EXCEEDED`
  6. Invalid modifier ID → `400 MODIFIER_NOT_ALLOWED`
  7. Foreign-product modifier → `400 MODIFIER_NOT_ALLOWED`
  8. Spoofed client modifier price → `409 MODIFIER_CHANGED`
     9–10. Discounted + taxable direct checkout (`subtotal=130000`, `discount=10000`, `tax=12000`, `total=132000`, `change=8000`, invoice HTML contains modifier names & prices, stock `10 → 8` with no duplicate modifier deduction)
  9. Draft reload preserves `modifierId`, names, prices (3 catalog modifiers)
  10. Active-order edit updates modifiers (`120000`)
      13–14. Kitchen ticket renders modifiers; printed-item modifier mutation rejected (`409 PRINTED_DRAFT_ITEM`); draft checkout emits invoice HTML with modifiers
  11. Duplicate checkout idempotency (`payments=1`, `invoices=1`, `movements=1`, stock `8 → 6`)
  12. Insufficient stock with modifiers blocked; stock unchanged at `6.000000`
  13. `order.draft.saved` and `order.finalized` sync events carry modifiers; clean SQLite `001→027` `save_pos_draft` trigger persists `order_item_modifiers.modifier_id`
- **Working database safety:** Verified read-only — live `restaurant_erp` untouched (`025/25`, zero `restaurant_def05_*` temp DBs left behind), Desktop AppData SQLite untouched (`26/26`).

### Remaining Limitations

- **No admin CRUD UI yet:** Creating/editing `modifier_groups`, `modifiers`, and `product_modifier_groups` currently requires SQL seeding or a future admin management phase.
- **Pending deployment of migrations `026` (MySQL) and `027` (SQLite):** Working databases were intentionally not migrated during this task.
- **One line per variant:** Existing unique-`variantId`-per-order constraint remains enforced in `save-draft.ts`, `web-checkout.ts`, and both POS pickers (re-selecting a variant opens its existing unprinted line's modifier selections rather than adding a second distinct modifier line for the same variant).
- **Web in-place build & running servers:** Live running servers were not restarted; Web in-place `next build` remains blocked by **DEF-09**. Live interactive browser click-through of the new modifier modal was not executed against the working database because `restaurant_erp` is still at migration `025` (no modifier catalog tables deployed yet).
- **Other defects untouched:** `DEF-01`, `DEF-04`, and `DEF-06`–`DEF-10` remain unchanged as scoped.

---

## J. DEF-06, DEF-07 & DEF-05 Working Database Migrations Addendum (2026-12-29)

### Part 1 — DEF-06 & DEF-07 Fixes

#### Root Causes

- **DEF-06:** `apps/api/src/index.ts` passed a plain `new Error('Origin is not allowed')` from the `cors` origin callback into the generic Express error handler, which logged `API request failed Error` and responded HTTP `500 INTERNAL_ERROR`.
- **DEF-07:** On unauthenticated workspace visits, `WorkspaceShell`, `DashboardPage`, and `PosMenu` each fired independent API requests (`/api/auth/me`, `/api/management/branding`, `/api/sync/web/changes`, `/api/management/workspace/catalog`) in parallel before confirming auth (multiplied in React StrictMode dev), producing 13 cascading `401` calls. No `favicon.ico` existed in `apps/web/app/` or `apps/web/public/`, causing `404`.

#### Files Changed

- **API (DEF-06):** `apps/api/src/http.ts` (new: `CorsOriginError`, `resolveAllowedOrigins`, `createCorsMiddleware`, `apiErrorHandler`), `apps/api/src/index.ts`, `apps/api/src/http.test.ts` (new)
- **Web (DEF-07):** `apps/web/app/workspace-data.ts` (`fetchCurrentSession`, `clearSessionCache`), `apps/web/app/workspace-shell.tsx`, `apps/web/app/dashboard/page.tsx`, `apps/web/app/login/page.tsx`, `apps/web/app/pos-menu.tsx`, `apps/web/app/favicon.ico` (new, 194-byte valid 32×32 PNG-in-ICO), `apps/web/app/workspace-data.test.mjs` (new)

#### Part 1 Verification

- `tsc --noEmit`: `apps/api` and `apps/web` exit `0`; scratch API `tsc --outDir` exit `0`.
- ESLint: exit `0` across all 9 Part 1 source/test files; Prettier `--write` applied cleanly.
- API tests (`http.test.ts` + full regression suite excluding `database.test.ts`, which was already green in Section I): **61 / 61 pass**.
- Web tests: `11 / 11` `tsx` (`app/workspace-data.test.mjs`, `tests/pos-menu.test.mjs`, `tests/workspace-data.test.mjs`) + `19 / 19` strip-types (`web-checkout.test.mjs`, `auth-redirect.test.mjs`, `browser-print.test.mjs`, `cloud-sync.test.mjs`) = **30 / 30 pass**.
- Live HTTP checks against running servers (`localhost:4000` & `localhost:3000`):
  - Disallowed `GET /health` (`Origin: https://evil.example.com`): **HTTP `403`**, no `Access-Control-Allow-Origin`, body `{"error":{"code":"CORS_ORIGIN_DENIED","message":"Origin is not allowed"}}`.
  - Disallowed `OPTIONS /api/auth/login` preflight: **HTTP `403`**, no `Access-Control-Allow-Origin`.
  - Allowed `GET /health` (`Origin: http://localhost:3000`): **HTTP `200`**, `Access-Control-Allow-Origin: http://localhost:3000`.
  - `GET /favicon.ico`: **HTTP `200`**, `image/x-icon`, `194` bytes.
- Live browser verification (read-only, `http://localhost:3000`):
  - `/dashboard` → redirects cleanly to `/login?next=%2Fdashboard&reason=required` with **1** `401` (`GET /api/auth/me`) and **0** console errors.
  - `/areas/pos` → renders `Authentication required` + `Try again` with **1** `401` (`GET /api/auth/me`), **0** console errors; `/favicon.ico` returns `200 OK`.
  - Clicking `Try again` → navigates cleanly to `/login?next=%2Fareas%2Fpos&reason=required` with **0** failed requests.

### Part 2 — Working Database Backups & DEF-05 Migrations

#### Backups (Verified Restorable Before Migration)

- **MySQL backup:** `E:\restaurant\backups\restaurant_erp_pre_026_20261229_123800.sql`
  - Size: `695,175` bytes | SHA-256: `10d9f2b8aac0e0bca56ef5d89d46ed0dd1a282819f58e49e4e44cf4e47fd6c6d`
  - Verified: contains `schema_migrations` CREATE+INSERT, `orders` CREATE+INSERT, triggers, `Dump completed on` footer; restored cleanly into an isolated temporary MySQL database (`25` migrations, `19` orders, `142` stock movements) and dry-run upgraded `25 → 26` before touching `restaurant_erp`.
- **SQLite backup:** `E:\restaurant\backups\restaurant_appdata_pre_027_20261229_123800.db` (`VACUUM INTO` after closing Desktop cleanly)
  - Size: `1,851,392` bytes | SHA-256: `3b8e58a1298b4eca748646f4d170e2b9f88cfed82bc5915d95a427bfba327129`
  - Verified: `PRAGMA integrity_check = ok`, `_sqlx_migrations = 26`, `106` tables, `92` triggers; dry-run upgraded `26 → 27` cleanly on a temporary copy with `0` FK violations before touching AppData `restaurant.db`.

#### MySQL `restaurant_erp` — Migration `026_product_modifiers.sql`

- Runner used: project `migrateMysql` (`apps/api/src/db/migrate.ts`).
- Pre-check: `25/25` applied, `0` checksum mismatches.
- Post-check (`mysqlStatus`): **`26/26` applied**, `026` SHA-256 `27e5e832eb0fcc049884876a11578a52b0f916f3905d8b336086e8d87517e595` (exact match), `schema_migration_attempts = []`.
- Objects verified: tables `modifier_groups`, `modifiers`, `product_modifier_groups`, nullable `order_item_modifiers.modifier_id` (`char`, `YES`), 6 foreign keys (including `fk_order_item_modifiers_modifier`), indexes `idx_modifiers_group_status` & `idx_product_modifier_groups_product`, `triggerCount = 2` (Phase 11A immutability trigger preserved).
- Business record integrity (identical before & after): `organizations=1`, `branches=1`, `users=2`, `products=8`, `product_variants=8`, `recipes=8`, `ingredients=18`, `inventory_balances=18`, `inventory_costs=18`, `stock_movements=142`, `orders=19`, `order_items=45`, `order_item_modifiers=0`, `order_payments=16`, `customer_invoices=16`, `kitchen_print_jobs=6`, `expenses=1`, `sync_events=31`, `inventory_value_minor=20232178`, `orders_total_minor=3203000`.

#### Desktop AppData SQLite `restaurant.db` — Migration `027_product_modifiers.sql`

- Path: `C:\Users\Tahir\AppData\Roaming\com.restaurant.erp.pos\restaurant.db`
- Runner used: exact `sqlx 0.9.1` `Migrator` (`MigrationType::ReversibleUp`, SHA-384 checksums matching `tauri-plugin-sql 2.7.0` used by `restaurant-pos.exe`), because `tauri.conf.json` has no `preload` list and runs migrations lazily when the frontend invokes `Database.load('sqlite:restaurant.db')`.
- Pre-check: `26/26` `_sqlx_migrations` rows, `success = 1`, `0` SHA-384 mismatches.
- Post-check: **`27/27` applied**, version `27` (`add minimal product modifier catalog`), `success = 1`, `0` SHA-384 mismatches across all 27 files.
- Objects verified: `PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = []`, tables `modifier_groups`, `modifiers`, `product_modifier_groups`, `order_item_modifiers.modifier_id` column present, indexes `idx_modifiers_group_status` & `idx_product_modifier_groups_product`, `save_pos_draft` trigger writes `$.modifierId`, `prevent_stock_movement_update` trigger preserved.
- Business record integrity (identical before & after): `orders=0`, `order_item_modifiers=0`, `stock_movements=0`, `sync_outbox=0`.

### Part 3 — Live Post-Migration Verification

- Read-only check against live migrated `restaurant_erp`: `hasOrderItemModifierIdColumn = true`, `loadModifierGroupsForProducts` returned cleanly (`0` groups configured across `8` live products), legacy draft `MAIN-261227-42F40438` (`2` items, `0` modifiers) loaded cleanly, legacy completed order `MAIN-261220-13F3FFB3` loaded with `editable = false`.
- Desktop Tauri binary rebuilt cleanly (`cargo build`, exit `0`) and relaunched alongside Vite (`127.0.0.1:1420`), API (`localhost:4000`, `tsx watch` reloaded), and Web (`localhost:3000`, `next dev`).

### Remaining Limitations & Blockers

- **No modifier admin CRUD UI or seeded modifier rows yet:** Live `restaurant_erp` now has the schema ready, but `modifier_groups` / `modifiers` / `product_modifier_groups` contain `0` rows, so live UI clicking of modifier selections inside the working catalog awaits seeding or a future admin CRUD screen.
- **Unchanged out-of-scope defects:** `DEF-01` (`127.0.0.1:3000` dev hydration/CORS), `DEF-04` (historical pre-fix draft without sync event), `DEF-08` (Hostinger production `.env` / `SYNC_CRON_SECRET`), `DEF-09` (`CodexSandboxOffline` NTFS ACL blocking in-place Web `next build`), and `DEF-10` (missing back-office REST APIs & reports).
- **Backup retention:** Remember not to commit `E:\restaurant\backups\*.sql` to Git (`*.sql` is not in `.gitignore`).

---

## K. DEF-09 Windows Build-Folder ACL Audit & In-Place Build Verification (2026-12-29)

### Identity & Root Cause

- **Actual Windows user:** `DESKTOP-U51LRPO\Tahir` (`S-1-5-21-4135203465-2419077751-190791960-1001`)
- **Elevation status:** Non-elevated (`IS_ADMIN: False`, Medium Mandatory Level; `BUILTIN\Administrators` is present as Deny-only under UAC).
- **Root cause:** Earlier builds created under `DESKTOP-U51LRPO\CodexSandboxOffline` left `CodexSandboxOffline` as file/folder owner. On the main dependency/build/cache roots (`node_modules`, `apps/api/dist`, `apps/web/.next`, `apps/desktop/node_modules`, `apps/desktop/dist`, `apps/desktop/src-tauri/target`), explicit `DESKTOP-U51LRPO\Tahir:(OI)(CI)M` ACEs are **already present** (`0` missing entries), and `E:\.pnpm-store\v11` is owned by `Tahir`. Only the three workspace package `dist` folders (`packages/business-logic/dist`, `packages/types/dist`, `packages/validation/dist`) still inherit only `BUILTIN\Users:(I)(OI)(CI)(RX,W)` without `Modify`/`Delete` for `Tahir`.

### Before / After ACL Audit Summary

- **Already repaired / full `Tahir` Modify access (`0` missing, `0` Deny entries, `0` dangling symlinks):**
  - `E:\restaurant\node_modules` (`1,281` checked depth 2; owner `CodexSandboxOffline`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\restaurant\apps\api\node_modules` (`33` checked; owner `Tahir`)
  - `E:\restaurant\apps\api\dist` (`98` checked recursively; owner `CodexSandboxOffline`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\restaurant\apps\web\node_modules` (`19` checked; owner `Tahir`)
  - `E:\restaurant\apps\web\.next` (`796` checked recursively; owner `CodexSandboxOffline`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\restaurant\apps\desktop\node_modules` & `.vite` (`109` checked; owner `CodexSandboxOffline`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\restaurant\apps\desktop\dist` (`4` checked recursively; owner `CodexSandboxOffline`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\restaurant\apps\desktop\src-tauri\target` (owner `Tahir`, explicit `Tahir: Modify (OI)(CI)`)
  - `E:\.pnpm-store\v11` (`16,231` checked depth 2; owner `Tahir`)
  - `E:\restaurant\packages\{business-logic,ui,validation}\node_modules` (owner `Tahir`; `packages/types/node_modules` not present)
- **Folders where `Tahir` still lacks `Modify`/`Delete` ACE (create/overwrite works via `Users:(RX,W)`, delete/ACL edit blocked non-elevated):**
  - `E:\restaurant\packages\business-logic\dist` (`15` items including root; owner `CodexSandboxOffline`)
  - `E:\restaurant\packages\types\dist` (`7` items including root; owner `CodexSandboxOffline`)
  - `E:\restaurant\packages\validation\dist` (`5` items including root; owner `CodexSandboxOffline`)
- **Commands attempted:**
  - `icacls E:\restaurant\packages\business-logic\dist /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"` → `Access is denied` (`exit 5`)
  - `icacls E:\restaurant\packages\types\dist /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"` → `Access is denied` (`exit 5`)
  - `icacls E:\restaurant\packages\validation\dist /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"` → `Access is denied` (`exit 5`)
  - No ACL was changed because non-elevated `Tahir` lacks `WRITE_DAC` on those `CodexSandboxOffline`-owned directories. No `takeown /R`, project-wide `icacls /T`, `Everyone`/`Users` broadening, or bypasses were attempted.

### Protected Files & Lockfile Integrity

All protected file SDDL SHA-256 hashes matched **100% before and after**:

- `E:\restaurant\apps\api\.env`: `60b3fdeef4d35e27aca594af8b9662a52103bb0a153c3cd3900b4af6f1c01e5c` (`MATCH=True`)
- `E:\restaurant\apps\api\secrets\offline-private.pem`: `e1687c8985ee58998a37e0673a011f108b8132a69f1c0e8fbf2767df6c86e964` (`MATCH=True`)
- `C:\Users\Tahir\AppData\Roaming\com.restaurant.erp.pos\restaurant.db`: `98efba7c05b6ea8850064c4e7acfa7fef88fd9c6ae64eb8fa89b87b760b14cb5` (`MATCH=True`)
- `E:\restaurant\backups`: `e5b0f0fca49ca15954582f97fddbef61b0405612abf285a26f83436190d36cb2` (`MATCH=True`)
- `E:\restaurant\database\mysql\migrations`: `6802da77593070e6d8b8afe416288418d99e4629aad3f5dfa96e6a5ab64721cb` (`MATCH=True`)
- `E:\restaurant\database\sqlite\migrations`: `6802da77593070e6d8b8afe416288418d99e4629aad3f5dfa96e6a5ab64721cb` (`MATCH=True`)
- `pnpm-lock.yaml` and workspace manifests: zero new drift (`apps/api/package.json` retains only the pre-existing Phase 11A `sync:cron` script line).

### Normal-User Write Probes, Install & Real In-Place Build Results

- Create, modify, rename, and delete temp-file probes: **`OK`** on all existing audited directories (`node_modules`, `apps/api/{node_modules,dist}`, `apps/web/{node_modules,.next}`, `apps/desktop/{node_modules,node_modules/.vite,dist,src-tauri/target}`, `E:\.pnpm-store\v11`, `packages/{types,business-logic,validation}/dist`, `packages/{business-logic,validation,ui}/node_modules`).
- `pnpm.cmd install --frozen-lockfile`: **exit `0`** (`Already up to date`, `511ms`, pnpm `v11.25.0`).
- `pnpm.cmd run build` (real in-place builds, after temporarily stopping `next dev` PID `11356` to avoid `.next` contention): **exit `0`**
  - `packages/types`, `packages/business-logic`, `packages/validation`: **Done**
  - `apps/api` (`tsc` → `apps/api/dist`): **Done**
  - `apps/web` (`next build` → **real `apps/web/.next`**): **Done** (Turbopack compiled in `2.3s`, TypeScript in `7.5s`, `9/9` static pages in `539ms`)
  - `apps/desktop` (`tsc --noEmit && vite build` → `apps/desktop/dist`): **Done** (`2.88s`)
- `pnpm.cmd run typecheck`: **exit `0`** (all 7 workspace projects).
- `pnpm.cmd run test:env-safety`: **exit `0`** (`7 / 7` pass).
- `pnpm.cmd run lint`: **exit `0`** (`eslint .`).
- `pnpm.cmd run format:check`: **exit `0`** (`All matched files use Prettier code style!`).
- `next dev` restarted on `http://localhost:3000` (`Ready in 1171ms`).

### Remaining Optional ACL Limitation

Deleting/cleaning existing `CodexSandboxOffline`-owned files inside `packages/{business-logic,types,validation}/dist` requires running these three minimal commands once from an **elevated Administrator** terminal if you ever want full `Modify`/`Delete` parity there (not required for normal `pnpm install` or in-place `pnpm build`):

```cmd
icacls "E:\restaurant\packages\business-logic\dist" /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"
icacls "E:\restaurant\packages\types\dist" /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"
icacls "E:\restaurant\packages\validation\dist" /grant "DESKTOP-U51LRPO\Tahir:(OI)(CI)M"
```

No source code, `.env` files, migrations, database records, private keys, or out-of-scope defects (`DEF-01`, `DEF-04`, `DEF-08`, `DEF-10`) were modified.

---

## L. DEF-08 Hostinger Business Production Readiness & Configuration (2026-12-29)

### Verdict

**LOCAL CODE: READY | HOSTINGER PRODUCTION: NOT YET DEPLOYED / NOT VERIFIED**

All safe local production-readiness gaps are fixed and verified on isolated test databases. Local `.env` files, working databases, and Hostinger hosting were not modified.

### Exact Files Changed

- [http.ts](file:///e:/restaurant/apps/api/src/http.ts): added `ProductionConfigurationError`, `resolveTrustProxy` (maps `true` → `1` or integer `0..3`, never unbounded boolean `true`), strict production `resolveAllowedOrigins` (blocks missing, wildcard `*`, malformed, path-containing, and plain `http://` web origins while keeping `http://tauri.localhost` and `tauri://localhost`, plus Node non-special scheme `pathname === ''` handling), and `validateProductionConfig` (enforces `PORT`, `AUTH_ACCESS_SECRET >= 32` non-placeholder, `SYNC_CRON_SECRET >= 32` when set, strict MySQL TLS via `resolveMysqlSslConfig`, and warns when `SYNC_CRON_SECRET` or offline signing key is absent).
- [index.ts](file:///e:/restaurant/apps/api/src/index.ts): runs `validateProductionConfig(process.env)` before `app.listen` and applies bounded `trust proxy` + validated CORS allowlist.
- [cron-recovery.ts](file:///e:/restaurant/apps/api/src/sync/cron-recovery.ts): fixed exhausted-row starvation bug by counting `exhaustedSkipped` (`status='retryable_failure' AND attempt_count >= MAX_CRON_ATTEMPTS`) separately and excluding exhausted rows from the bounded candidate `SELECT ... LIMIT`.
- [package.json](file:///e:/restaurant/apps/api/package.json): added `"sync:cron:prod": "node dist/apps/api/src/sync/cron-sweep.js"` so Hostinger cron executes compiled JS without `tsx`.
- [apps/api/.env.example](file:///e:/restaurant/apps/api/.env.example): documented `NODE_ENV`, `SYNC_CRON_SECRET`, `AUTH_TRUST_PROXY`, `MYSQL_SSL`, and `MYSQL_SSL_CA_PATH` safely (no real secrets).
- [apps/web/.env.example](file:///e:/restaurant/apps/web/.env.example): documented HTTPS `NEXT_PUBLIC_API_URL` and optional `NEXT_PUBLIC_SYNC_POLL_MS=8000`.
- [http.test.ts](file:///e:/restaurant/apps/api/src/http.test.ts): added tests for `resolveTrustProxy` and strict `validateProductionConfig` rules.

### Production Configuration Audit (Variable Names Only — Zero Values Exposed)

| Scope   | Variable                                                                           | Local State                  | Production Requirement                                                                        |
| ------- | ---------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------- |
| API     | `NODE_ENV`                                                                         | missing                      | `production`                                                                                  |
| API     | `PORT`                                                                             | set                          | Hostinger-assigned port (integer `1..65535`)                                                  |
| API     | `CORS_ORIGIN`                                                                      | set (local)                  | Explicit HTTPS Web origin(s) plus Tauri origins if used; no `*`                               |
| API     | `AUTH_ACCESS_SECRET`                                                               | set (`len=42`)               | Fresh random `>= 32` chars; never reuse local/example values                                  |
| API     | `AUTH_OFFLINE_PRIVATE_KEY_PATH` (or `AUTH_OFFLINE_PRIVATE_KEY`)                    | set (`len=29`)               | 3072-bit+ RSA private key outside public webroot                                              |
| API     | `AUTH_TRUST_PROXY`                                                                 | set (`false`)                | `true` (maps to `1` hop) or exact hop count `1..3` behind Hostinger proxy                     |
| API     | `SYNC_CRON_SECRET`                                                                 | missing                      | Fresh random `>= 32` chars (required only for HTTPS cron endpoint; CLI cron works without it) |
| API     | `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`       | set / password empty locally | Hostinger MySQL credentials (least-privilege app user)                                        |
| API     | `MYSQL_SSL`                                                                        | set (`false`)                | `true` (strict `rejectUnauthorized: true`; `false` throws in production)                      |
| API     | `MYSQL_SSL_CA_PATH`                                                                | missing                      | Optional CA bundle path if Hostinger MySQL uses a custom CA                                   |
| API     | `MYSQL_CONNECTION_LIMIT`                                                           | set                          | Bounded integer (recommended `5..10` on shared hosting)                                       |
| API     | `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | set (user/pass empty)        | Production SMTP for password-reset emails                                                     |
| Web     | `NEXT_PUBLIC_API_URL`                                                              | file absent                  | `https://api.<your-domain>` (set at build time)                                               |
| Web     | `NEXT_PUBLIC_SYNC_POLL_MS`                                                         | file absent                  | Optional `5000..60000` (default `8000`)                                                       |
| Desktop | `VITE_API_URL`                                                                     | file absent                  | `https://api.<your-domain>` (set at build time; independent of Web)                           |
| Desktop | `VITE_POS_DEVICE_ID`                                                               | file absent                  | UUID from device registration                                                                 |
| Desktop | `VITE_AUTH_OFFLINE_PUBLIC_KEY`                                                     | file absent                  | Matching RSA public key (PEM/Base64)                                                          |

Already verified compliant in code:

- Session cookies (`apps/api/src/auth/routes.ts`): `httpOnly: true` (access & refresh), `sameSite: 'none'`, `secure: true` (HTTPS only).
- Zero `rejectUnauthorized: false` anywhere in API code.
- Cron auth uses constant-time `timingSafeEqual(sha256(provided), sha256(expected))`, rejects secrets `< 32` chars, and is protected by MySQL `GET_LOCK` + optimistic `claimed_at`/`claimed_by`.
- No WebSockets, Redis, or permanent background workers exist; Desktop POS uses local SQLite independently of Web.

### Hostinger Business Shared-Hosting Compatibility

- **Node.js API build output:** `apps/api/dist/apps/api/src/index.js` (`start`), `apps/api/dist/apps/api/src/sync/cron-sweep.js` (`sync:cron:prod`), `apps/api/dist/apps/api/src/db/cli.js` (migrations).
- **Next.js Web build output:** `apps/web/.next` (built cleanly with `next build`; dev server uses separate `.next-dev` dir).
- **No VPS-only services:** Bounded REST requests, client polling (`8s` default), MySQL-backed locks, and scheduled cron recovery only.
- **Writable paths needed:** API private key path (read-only `0600`), Next.js cache/runtime dir (if running Node server), and temporary upload/log dir managed by Hostinger.
- **Cron recovery command (recommended every 5 minutes):**
  - **Preferred CLI (no HTTP secret exposure in cron URL):**
    `cd /home/<user>/domains/<api-domain>/apps/api && /usr/bin/node dist/apps/api/src/sync/cron-sweep.js --limit=20`
  - **HTTPS alternative (requires `SYNC_CRON_SECRET` `>= 32` chars, passed via header file — never query string):**
    `curl -fsS -X POST "https://api.<your-domain>/api/sync/cron/process" -H "Content-Type: application/json" -H "X-Sync-Cron-Secret: <secret>" -d '{"limit":20}'`
- **Health & verification endpoints:** `GET /health` (`200`), `GET /health/database` (`200` MySQL OK), `GET /health` with disallowed `Origin` (`403 CORS_ORIGIN_DENIED`), `POST /api/sync/cron/process` without secret (`503` if unset or `401` if set).

### Verification Results

- **Isolated MySQL `001→026` cron recovery suite (`verify-def08-cron-mysql.mts`):** **6 / 6 check blocks (11 scenarios) PASS, exit `0`**:
  - Weak secret → `503`, missing → `401`, invalid → `401`, valid `X-Sync-Cron-Secret` & `Authorization: Bearer` → `200`.
  - Empty queue → `processed: 0`.
  - Exhausted-row starvation fix verified (`5` old exhausted rows + `limit=1` → `exhaustedSkipped=5`, `processed=1`).
  - Pending, retry-ready, and stale-claimed (`> 300s`) events applied; backoff-waiting, fresh-claimed (`< 300s`), exhausted, and `orgB` rows untouched.
  - Repeated sweep idempotent (`processed=0`).
  - Concurrent sweeps serialized via MySQL `GET_LOCK` (`1` ran, `1` skipped `already_running`, `0` duplicates).
- **Full workspace checks:** `pnpm.cmd run build` **exit `0`** (API, Web `.next`, Desktop `dist`, packages), `typecheck` **exit `0`**, `test:env-safety` **`7 / 7`**, `lint` **exit `0`**, `format:check` **exit `0`**.
- **API tests:** `http.test.ts` **`4 / 4`** (after fixing `new URL('tauri://localhost').pathname === ''`), plus `73 / 73` passing across `auth`, `mysql`, `mysql-migrate`, `load-draft`, `save-draft`, `web-checkout`, `web-kitchen-print`, `profit`, and `sync` = **`77 / 77` pass**.
- **Live local checks:** `health=200`, `db=200`, `evilCors=403`, `cronUnconfigured=503`; read-only MySQL check confirmed `leftoverTempDbs=[]`, `migrations=26`, `orders=19`, `stockMovements=142`.

### Verified vs NOT VERIFIED

- **Verified locally:** Startup validation, TLS enforcement, bounded `trust proxy`, HTTPS-only session cookies, strict CORS (`403`), cron recovery logic & concurrency, `sync:cron:prod` compiled output, all workspace builds/tests/lint/format.
- **NOT VERIFIED (requires actual Hostinger Business access):** Hostinger Node.js version & Passenger/process manager startup/restart behavior, actual Hostinger MySQL hostname/TLS certificate chain, SSL termination & exact proxy hop count (`AUTH_TRUST_PROXY`), real HTTPS cookie flow across production domains, real Hostinger Cron execution environment/Node binary path, production SMTP password-reset delivery, and real-world backup/restore on Hostinger MySQL.

### Owner Steps Required in Hostinger Control Panel

1. Provision production MySQL database + least-privilege user and record Hostinger's MySQL hostname and TLS/CA certificate details.
2. Confirm supported Node.js version (`>= 22.13.0`) on Hostinger Business shared hosting for Express API (and Next.js Web app, or deploy Web separately if Hostinger limits concurrent Node apps).
3. Configure HTTPS domains/subdomains (e.g. `app.<domain>` and `api.<domain>`) with active SSL certificates.
4. Set production environment variables (API, Web build-time, Desktop build-time) using freshly generated `>= 32`-char secrets and place the 3072-bit+ RSA private key outside public webroot (`0600`).
5. Restore/apply MySQL migrations `001`–`026` (`node dist/apps/api/src/db/cli.js mysql migrate` and verify `status`) — never reset/drop an existing production DB.
6. Register Hostinger Cron Job every 5 minutes running `node dist/apps/api/src/sync/cron-sweep.js --limit=20` (or the header-authenticated HTTPS endpoint).
7. Restart the Node.js application(s) in Hostinger hPanel and verify `GET /health`, `GET /health/database`, disallowed-origin `403`, real HTTPS login/refresh/logout cookies, Web POS ↔ Desktop POS sync, and first cron execution logs.

### Remaining Out-of-Scope Blockers

`DEF-01` (`127.0.0.1:3000` dev hydration/CORS), `DEF-04` (historical pre-fix draft), and `DEF-10` (missing back-office REST APIs & reports) were left untouched as scoped.

---

## M. DEF-10 — Back-office API & Reporting Parity (2026-12-29)

### Gap Matrix (Before vs After DEF-10)

| Domain                                 | Schema (`001`–`026`) | v2 Sync Contract & Rust Reducer      | Cloud REST API (Before)      | Cloud REST API (After)                                            | Web Management UI |
| -------------------------------------- | -------------------- | ------------------------------------ | ---------------------------- | ----------------------------------------------------------------- | ----------------- |
| Order Void & Refund                    | Present              | Present (`order.voided`)             | Missing (`404`)              | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Units & Unit Conversions               | Present              | Present (`unit_conversion.*`)        | Missing (`404`)              | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Stock Adjustments (Web, no device)     | Present              | Present (`inventory.adjustment`)     | Device-only (`/pos/*`)       | Implemented & isolated-tested (`/api/management/*`)               | Pending (UI gap)  |
| Stock Wastage                          | Present              | Present (`inventory.wastage`)        | Missing (`404`)              | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Physical Stock Counts & Reconciliation | Present              | Present (`inventory_count.*`)        | Missing (`404`)              | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Purchasing (PO, Receive, Pay, Return)  | Present              | Present (`purchase*`/`supplier*`)    | Read-only list (`workspace`) | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Stock Transfers (full lifecycle)       | Present              | Present (`transfer.*`)               | Missing (`404`)              | Implemented & isolated-tested                                     | Pending (UI gap)  |
| Expenses                               | Present              | **Not defined** (`SYNC_EVENT_TYPES`) | Existing (`/api/expenses`)   | Unchanged (no unsupported sync event invented)                    | Existing          |
| Reports (`profit` + 9 new reports)     | Present              | N/A (read-only)                      | `/profit` only               | All 10 implemented & isolated-reconciled (`DEF-02`/`DEF-03` kept) | `/profit` UI only |

### Architecture & Safeguards

- **Zero new migrations required** — all back-office tables already existed in MySQL `001`–`026` (working `restaurant_erp` remains at `26/26`).
- **Web/Desktop independence preserved:** all new `/api/management/*` and `/api/pos/orders/:orderId/void` Web operations work without requiring a registered Desktop POS device session (`auth.device === null`), while Desktop offline SQLite continues operating independently via the existing sync architecture.
- **Canonical RBAC:** uses actual seeded permissions from migrations `004`, `005`, `006`, `007` (`pos.order.void`, `inventory.view`, `ingredients.view`, `ingredients.update`, `stock.adjust`, `stock.wastage.create`, `stock.count.create`, `stock.count.finalize`, `suppliers.view/update`, `purchases.*`, `transfers.*`, `reports.view`, `inventory.cost.view`, `purchases.reports.view`).
- **Financial & ledger integrity:** integer minor-unit `BigInt` math, 6-decimal WAC (`weightedAverageCost`), append-only `stock_movements` (`sale_reversal` with unique `reversal_of_id`), no negative inventory, transactional `publishWebSyncEvent` matching commit ordering (`sync_change_feed_lock`), idempotent caller-supplied IDs (`operationId`, `countId`, `purchaseOrderId`, `receiptId`, `paymentId`, `returnId`, `transferId`), and concurrent drift protection on stock count finalization (`409 INVENTORY_CHANGED`).

### Files Added / Modified

- **Added:** `apps/api/src/pos/void-order.ts` (`voidPosOrder`, `VoidOrderError`)
- **Modified:** `apps/api/src/pos/routes.ts` (mounted `POST /api/pos/orders/:orderId/void`)
- **Added:** `apps/api/src/reports/backoffice-reports.ts` (shared `resolveReportScope` + 9 report routes)
- **Modified:** `apps/api/src/reports/routes.ts` (moved `inventory.cost.view` guard onto `/profit` only so non-cost sales/payment/expense reports work under `reports.view`; mounted `backofficeReportsRouter`)
- **Added:** `apps/api/src/management/inventory-ops.ts` (units, conversions, locations, adjustments, wastage, counts + `resolveAuthorizedLocation`)
- **Added:** `apps/api/src/management/purchasing-ops.ts` (suppliers list/update, POs create/approve, receiving with landed-cost allocation, supplier payments with over-payment guard, supplier returns preserving historical cost)
- **Added:** `apps/api/src/management/transfer-ops.ts` (full transfer lifecycle: create, submit, approve, cancel pre-dispatch, dispatch to transit, partial/final receive with damaged/missing discrepancies, discrepancy resolution)
- **Modified:** `apps/api/src/management/routes.ts` (mounted `inventoryOpsRouter`, `purchasingOpsRouter`, `transferOpsRouter`)

### Implemented Endpoints & v2 Sync Events

| Method & Path                                                             | Permission(s)                                                     | v2 Sync Event(s)                                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `POST /api/pos/orders/:orderId/void`                                      | `pos.order.void`                                                  | `order.voided`                                                          |
| `GET /api/management/units`, `GET /api/management/unit-conversions`       | `inventory.view` or `ingredients.view`                            | —                                                                       |
| `POST /api/management/unit-conversions`                                   | `ingredients.update`                                              | `unit_conversion.updated`                                               |
| `GET /api/management/inventory/locations`                                 | `inventory.view`                                                  | —                                                                       |
| `GET /api/management/inventory/adjustments`                               | `inventory.view`                                                  | —                                                                       |
| `POST /api/management/inventory/adjustments`                              | `stock.adjust`                                                    | `inventory.adjustment`                                                  |
| `GET /api/management/inventory/wastage`                                   | `inventory.view`                                                  | —                                                                       |
| `POST /api/management/inventory/wastage`                                  | `stock.wastage.create`                                            | `inventory.wastage`                                                     |
| `GET /api/management/inventory/counts`                                    | `inventory.view`                                                  | —                                                                       |
| `POST /api/management/inventory/counts`                                   | `stock.count.create`                                              | —                                                                       |
| `POST /api/management/inventory/counts/:id/finalize`                      | `stock.count.finalize`                                            | `inventory.adjustment` (per variance), then `inventory_count.finalized` |
| `GET /api/management/suppliers`, `PATCH /api/management/suppliers/:id`    | `suppliers.view` / `suppliers.update`                             | `supplier.saved`                                                        |
| `GET/POST /api/management/purchase-orders`, `POST .../approve`            | `purchases.view` / `create` / `approve`                           | `purchase_order.created`, `purchase_order.approved`                     |
| `GET /api/management/purchases`, `POST /api/management/purchases/receive` | `purchases.view` / `purchases.receive`                            | `purchase.received`                                                     |
| `GET/POST /api/management/supplier-payments`                              | `purchases.view` / `purchases.payment.create`                     | `supplier_payment.created`                                              |
| `GET/POST /api/management/supplier-returns`                               | `purchases.view` / `purchases.return.create`                      | `supplier_return.finalized`                                             |
| `GET/POST /api/management/transfers`                                      | `transfers.view` / `transfers.create` (+ dir)                     | `transfer.created`                                                      |
| `POST /api/management/transfers/:id/{submit,approve,cancel}`              | `transfers.{submit,approve,cancel}` (+ dir)                       | `transfer.{submitted,approved,cancelled}`                               |
| `POST /api/management/transfers/:id/dispatch`                             | `transfers.dispatch` (+ dir)                                      | `transfer.dispatched`                                                   |
| `POST /api/management/transfers/:id/receive`                              | `transfers.receive` (+ dir)                                       | `transfer.receipt.created`                                              |
| `POST /api/management/transfers/:id/discrepancies/:discrepancyId/resolve` | `transfers.discrepancy.resolve` (+ dir)                           | `transfer.discrepancy.resolved`                                         |
| `GET /api/reports/sales-summary`                                          | `reports.view`                                                    | —                                                                       |
| `GET /api/reports/sales-by-order-type`                                    | `reports.view`                                                    | —                                                                       |
| `GET /api/reports/payment-methods`                                        | `reports.view`                                                    | —                                                                       |
| `GET /api/reports/product-sales`                                          | `reports.view` + `inventory.cost.view`                            | —                                                                       |
| `GET /api/reports/inventory-valuation`                                    | `reports.view` + `inventory.cost.view`                            | —                                                                       |
| `GET /api/reports/stock-movements`                                        | `reports.view` + `inventory.cost.view`                            | —                                                                       |
| `GET /api/reports/purchasing`                                             | `reports.view` + `inventory.cost.view` + `purchases.reports.view` | —                                                                       |
| `GET /api/reports/expenses`                                               | `reports.view`                                                    | —                                                                       |
| `GET /api/reports/branch-comparison`                                      | `reports.view` + `inventory.cost.view`                            | —                                                                       |

_(Direction perms `+ dir`: `transfers.warehouse`, `transfers.branch_to_branch`, `transfers.branch_to_warehouse`; owners bypass direction checks while still scoped to the organization.)_

### Bugs Caught & Fixed During Isolated MySQL Testing

1. **`backoffice-reports.ts` (`/purchasing`):** queried nonexistent `purchase_invoices.landed_cost_minor`; fixed to read `discount_minor`, `tax_minor`, `charges_minor` plus `SUM(purchase_invoice_items.line_total_minor)` as `landedCostMinor`, double-count-free payment allocation union, and `credit_minor` returns with item fallback. Also fixed empty-`targetBranchIds` SQL filter on `/inventory-valuation` for warehouse-only owners, restricted `delivery_fee_minor` to `order_type='delivery'` in `/sales-summary`, and surfaced `inventoryMissingCostRows` in `/branch-comparison`.
2. **`purchasing-ops.ts`:** MySQL returns `DECIMAL(20,10)` (`0.0010000000`) for `unit_conversions.factor` and `purchase_invoice_items.conversion_factor`, which threw `RangeError` inside `parseScaledDecimal`; added `parseMysqlDecimal6` to trim trailing fractional zeros past 6 digits before parsing.
3. **`transfer-ops.ts`:** `assertTransferDirectionPermission` was initially called only on `POST /transfers`; added it across `submit`, `approve`, `cancel`, `dispatch`, `receive`, and `discrepancies/:discrepancyId/resolve` after a branch manager without `transfers.warehouse` reached the state check on a warehouse transfer receipt.
4. **`purchasing-ops.ts`:** removed unused `paisaValue` helper flagged by ESLint.

### Verification Results

- **Isolated MySQL `001→026` integration suite (`scratch/verify-def10-mysql.mts`, real Express routers over ephemeral port, temp DB dropped in `finally`):** **10 / 10 check blocks PASS, exit `0`**:
  1. Unit conversions CRUD, dimension guard (`400`), upsert idempotency, unauth (`401`).
  2. Adjustments (`+10@20000`, `-2` preserving WAC), idempotent retry, negative stock guard (`409`), cross-branch/warehouse (`403`), cross-org (`404`).
  3. Wastage (`1 kg@20000`), idempotent retry, over-waste guard (`409`).
  4. Physical stock count drift protection (`409 INVENTORY_CHANGED`), variance finalization (`-1 kg`), idempotent retry, and `inventory.adjustment` committed **before** `inventory_count.finalized` in `sync_applied_changes`.
  5. Purchasing: supplier update, PO with `g → kg` conversion (`10000 g → 10 kg`), approval, partial receive (`6 kg`, net `140000`, landed pool `150000`, total `152000`), over-receipt (`409`), final receive (`4 kg → 16.5 kg`, value `400000`), idempotent retry.
  6. Supplier return (`2 kg`, historical credit `50000`), over-return (`409`), supplier payment over-payment guard (`409` respecting returns), payment (`50000`, outstanding `52000`), idempotent retry.
  7. Stock transfers: draft cancellation, post-dispatch cancel block (`409`), `warehouse → branch1` (`10 kg @ 15000`), partial receipt (`6 usable`), discrepancy receipt (`2 usable`, `1 damaged`, `1 missing`, only `8 kg` entered destination), over-receipt (`409`), discrepancy resolution → `received`, `branch1 → branch2` (`2 kg @ 15000 = 30000`), warehouse RBAC (`403`).
  8. Order void/refund: restores `+0.5 kg` flour (`+10000`), refunds `100000`, retry idempotent, unauthorized user (`403`).
  9. All 10 reports reconciled independently (DEF-02 delivery fee `15000` counted once, DEF-03 `costCompleteness='partial'` & `costMinor=null` with `knownCostMinor=30000`, voided order excluded & surfaced separately in `/sales-summary` and `/payment-methods`, `product-sales` `403` without `inventory.cost.view`, `purchasing` `netPayableMinor=172000`, `invVal=590000`).
  10. **32 / 32 emitted v2 sync events** across 18 event types passed `validateSyncPayloadContract(event_type, 2, payload)` with `materializationReady: true` and 1:1 `sync_applied_changes` parity: `unit_conversion.updated:2, inventory.adjustment:5, inventory.wastage:1, inventory_count.finalized:1, supplier.saved:1, purchase_order.created:1, purchase_order.approved:1, purchase.received:2, supplier_return.finalized:1, supplier_payment.created:1, transfer.created:3, transfer.cancelled:1, transfer.submitted:2, transfer.approved:2, transfer.dispatched:2, transfer.receipt.created:3, transfer.discrepancy.resolved:2, order.voided:1`.
- **Workspace checks:** `pnpm.cmd run build` **exit `0`** (including real `apps/web/.next`, API `dist`, Desktop `dist`, packages), `typecheck` **exit `0`**, `test:env-safety` **`7 / 7`**, `lint` **exit `0`**, `format:check` **exit `0`**.
- **Unit tests:** **`95 / 95` passed** (`53/53` across `http`, `mysql`, `mysql-migrate`, `load-draft`, `save-draft`, `web-checkout`, `web-kitchen-print`, `profit`; `42/42` across `auth`, `recover-018`, `bootstrap`, `catalog-availability`, `sync`, `web-checkout.test.mjs`, `workspace-data.test.mjs`).
- **Working database untouched (read-only check):** `restaurant_erp` `migrations=26`, `orders=19`, `total_minor=3203000`, `stock_movements=142`, `sync_events=31`, `inv_val=20232178`.

### Truthful Remaining Gaps & Readiness

- **Implemented & isolated-verified (backend):** Cloud REST APIs, RBAC, WAC/minor-unit math, idempotency, transactional v2 sync event publishing, and 10 reports.
- **NOT implemented in this task:**
  - Web Management UI screens for void/refund, unit conversions, adjustments, wastage, physical counts, purchasing CRUD, transfers workflow, conflict resolution, invoice print history, and the 9 new report views.
  - `expense.*` v2 sync event contract (does not exist in `SYNC_EVENT_TYPES`; expenses remain cloud-only).
  - Unlinked supplier payments without `purchaseInvoiceId` (existing v2 `validateSupplierPayment` contract requires at least one invoice allocation).
  - Full Web→Cloud→Desktop SQLite round-trip replay test of the 32 newly emitted events through the native Rust binary (not executed here; existing Rust inbound reducers were untouched and event contracts were strictly validated).
- **Still open / out of scope:** `DEF-01`, `DEF-04`, Hostinger live deployment (`DEF-08`), and optional 3-folder `packages/*/dist` ACL cleanup (`DEF-09`).
- **Readiness assessment:** Backend API & Reporting Parity = **~90% complete (API & reporting layer verified in isolated MySQL)**; Web Management UI parity for back-office operations remains pending before claiming full ERP browser UI parity.

---

## N. DEF-10B — Web Management UI & Sync Parity (2026-12-29)

### Part 1–3 — Web Management UI Connected to DEF-10 APIs

| Screen / Route             | Component File(s)                                                                                                                                                     | APIs Connected                                                                                                                                                                                                                                                                 | Safeguards & States                                                                                                                                                                                                                                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/areas/inventory`         | [inventory-ops-panel.tsx](file:///E:/restaurant/apps/web/app/inventory-ops-panel.tsx) + [page.tsx](file:///E:/restaurant/apps/web/app/areas/%5Barea%5D/page.tsx)      | `GET management/inventory/locations`, `GET management/units`, `GET/POST management/unit-conversions`, `GET/POST management/inventory/adjustments`, `GET/POST management/inventory/wastage`, `GET/POST management/inventory/counts`, `POST .../finalize`                        | Preserves existing Stock Balances & `+ Add ingredient`; tabs for Adjustments, Wastage, Stock Counts, Unit Conversions; client UUID idempotency keys; confirmation prompts; `409 INVENTORY_CHANGED` refreshes counts & asks user to review/restart; preserves dirty input on background sync.                                    |
| `/areas/purchases`         | [purchasing-ops-panel.tsx](file:///E:/restaurant/apps/web/app/purchasing-ops-panel.tsx) + [page.tsx](file:///E:/restaurant/apps/web/app/areas/%5Barea%5D/page.tsx)    | `GET/POST management/suppliers`, `PATCH management/suppliers/:id`, `GET/POST management/purchase-orders`, `POST .../approve`, `GET management/purchases`, `POST management/purchases/receive`, `GET/POST management/supplier-payments`, `GET/POST management/supplier-returns` | Tabs for Receive & invoices, Purchase orders, Payments, Returns, Suppliers; minor-unit input parsing; PO pre-fill; outstanding balance (`total − paid − returned`); stable UUID idempotency; confirmations; dirty-form sync protection.                                                                                         |
| `/areas/transfers`         | [transfers-panel.tsx](file:///E:/restaurant/apps/web/app/transfers-panel.tsx) + [workspace-navigation.ts](file:///E:/restaurant/apps/web/app/workspace-navigation.ts) | `GET/POST management/transfers`, `POST .../{submit,approve,cancel,dispatch,receive}`, `POST .../discrepancies/:discrepancyId/resolve`                                                                                                                                          | New nav destination gated on `transfers.view`; action buttons gated on `transfers.{create,submit,approve,dispatch,receive,cancel,discrepancy.resolve}`; partial receipt grid (`usable/damaged/missing`); discrepancy list & resolution; confirmations; dirty-form sync protection.                                              |
| `/areas/orders` (Void)     | [order-void-modal.tsx](file:///E:/restaurant/apps/web/app/order-void-modal.tsx) + [page.tsx](file:///E:/restaurant/apps/web/app/areas/%5Barea%5D/page.tsx)            | `POST pos/orders/:orderId/void`                                                                                                                                                                                                                                                | Shown only when `pos.order.void` is granted and order is paid `finalized`/`completed`; displays refund amount, requires reason, double-submit lock, `Voided` status filter, refreshes list with confirmation banner.                                                                                                            |
| `/reports` (10 total tabs) | [backoffice-reports-panel.tsx](file:///E:/restaurant/apps/web/app/backoffice-reports-panel.tsx) + [page.tsx](file:///E:/restaurant/apps/web/app/reports/page.tsx)     | `/api/reports/{profit,sales-summary,sales-by-order-type,payment-methods,product-sales,inventory-valuation,stock-movements,purchasing,expenses,branch-comparison}`                                                                                                              | Header link updated to require `reports.view` (not `inventory.cost.view`); cost tabs remain gated on `inventory.cost.view` (`/purchasing` also requires `purchases.reports.view`); existing `ProfitReportView` preserved; date/branch filters; explicit `costCompleteness` warning banners (never renders missing cost as `0`). |

_(Styling updates added to [globals.css](file:///E:/restaurant/apps/web/app/globals.css) reusing existing palette, typography, radii, and responsive rules.)_

### Part 4 — Desktop Sync Audit & Parity Fixes

1. **`GET /api/sync/changes` warehouse-adjustment cursor protection ([routes.ts](file:///E:/restaurant/apps/api/src/sync/routes.ts)):**
   - **Root cause:** Web-origin warehouse adjustments/wastage/counts (`stock_locations.branch_id IS NULL`) are stored with `e.branch_id = eventBranchId` so `GET /api/sync/changes` would send them to a branch Desktop device, where `inbound_inventory.rs` rejects any `stockLocationId` whose `branch_id !== branch`.
   - **Fix:** Excluded `inventory.adjustment`, `inventory.wastage`, and `inventory_count.finalized` rows referencing warehouse locations (`branch_id IS NULL`) from branch device `/changes` feeds while keeping `transfer.*` and `purchase.received` intact (both already handle warehouse locations cleanly).
2. **Historical-cost partial `supplier_return.finalized` WAC parity ([inbound.rs](file:///E:/restaurant/apps/desktop/src-tauri/src/inbound.rs), [inbound_purchasing.rs](file:///E:/restaurant/apps/desktop/src-tauri/src/inbound_purchasing.rs), [materialize-purchasing.ts](file:///E:/restaurant/apps/api/src/sync/materialize-purchasing.ts)):**
   - **Root cause:** When a Web-origin partial supplier return removes stock at exact historical purchase cost (`lineCreditMinor`) and `blended WAC ≠ historical purchase cost`, `purchasing-ops.ts` recalculates `nextWac = roundHalfUp(val_after * 1e12 / qty_after)`, whereas both `inbound_purchasing.rs` and `materialize-purchasing.ts` kept `old_wac` whenever `after > 0`.
   - **Fix:** Recompute `exp_wac` from `val_after / qty_after` in both Rust SQLite and MySQL materializer whenever `-(val_change) ≠ roundHalfUp(qty_returned * old_wac, 1e12)`, while preserving `old_wac` for Desktop WAC-based returns (`008_purchasing.sql` backward compatible).
3. **Actor user references:** `inbound_inventory.rs` and `inbound_purchasing.rs` intentionally call `reference(tx, "users", org, actor)` for same-branch actors (strict security; a brand-new Web-only user must be provisioned to Desktop before same-branch events referencing them project). `inbound_transfer.rs` already calls `ensure_remote_user` for cross-branch actors.

### Part 5 — Expense Sync Decision

- **Architectural decision: intentionally cloud-only (no `expense.*` event invented, zero migrations added).**
- Code evidence: Desktop's `ExpensesPanel` ([ReportsPage.tsx](file:///E:/restaurant/apps/desktop/src/pos/ReportsPage.tsx)) calls the cloud REST API `${api}/api/expenses` directly and explicitly requires online sign-in (`"Sign in online to manage expenses."`). Neither SQLite `sync_outbox` nor `SYNC_EVENT_TYPES` defines any `expense.*` event contract.

### Verification Matrix

- **Native Rust SQLite replay (`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib`):** **`19 passed; 0 failed; 2 ignored`** (`146.53s`), including new test `def10b_web_origin_events_replay_cleanly_and_match_wac` verifying `unit_conversion.updated`, `inventory.adjustment`, `inventory.wastage`, `inventory_count.finalized` (paired adjustment), `supplier.saved`, `purchase_order.created`, `purchase_order.approved`, `purchase.received`, `supplier_return.finalized` (exact recomputed WAC `21666_666_667` matching MySQL `21666.666667`), `supplier_payment.created`, duplicate-replay idempotency, warehouse adjustment rejection without cursor advance, and `sync_outbox == 0`.
- **Isolated MySQL `001→026` DEF-10 suite (`verify-def10-mysql.mts`):** **`10/10` PASS** (`32` v2 sync events validated across `18` event types, `10` reports reconciled).
- **Isolated MySQL DEF-10B sync-parity check (`verify-def10b-sync.mts`):** **PASS** (`feedFilteredToBranchOnly: true`, `mysqlReturnWac: "21666.666667"`, `rustExpectedWac: "21666.666667"`, `navRules: true`).
- **Workspace checks:** `build` **`0`** (including real `apps/web/.next` compiling `/areas/[area]` and `/reports`), `typecheck` **`0`** (all 7 projects), `lint` **`0`**, `format:check` **`0`**, `test:env-safety` **`7/7`**.
- **API & Web unit tests:** **`91/91` PASS** (`http`, `mysql`, `mysql-migrate`, `auth`, `bootstrap`, `catalog-availability`, `load-draft`, `save-draft`, `web-checkout`, `web-kitchen-print`, `profit`, `sync`, `web-checkout.test.mjs`, `workspace-data.test.mjs`; `recover-018.test.ts` `4/4` verified unchanged earlier).
- **Live local browser check (read-only on `http://localhost:3000`, host-verified):** `/areas/transfers`, `/areas/inventory` (18 ingredients rendered), `/areas/purchases`, `/areas/orders`, and `/reports` all loaded HTTP `200 OK` with **`0` console errors** and **`0` HTTP `>=400` responses** (screenshot: `browser_evidence/7092b525-9c3d-4bea-938c-a24ad7a6ca42/final_step_10.png`).
- **Working `restaurant_erp` read-only check:** unchanged (`migrations=26`, `orders=19`, `total_minor=3203000`, `stock_movements=142`, `sync_events=31`, `inv_val=20232178`).
- **NOT verified / remaining limits:**
  - Live authenticated mutation click-through of new forms against working business records was intentionally skipped to preserve live data.
  - Multi-line PO / receive / return / transfer UI submits one line per form submission (APIs support 1–200 lines).
  - Web invoice print history & sync conflict-resolution UI remain open polish items outside this pass.
  - Production Hostinger deployment (`DEF-08`), `DEF-01`, `DEF-04`, and optional `DEF-09` 3-folder ACL cleanup remain unchanged.

| Layer                           | Status                                                   |
| ------------------------------- | -------------------------------------------------------- |
| Backend DEF-10 APIs & Reports   | **Implemented & isolated-MySQL verified**                |
| Web Management UI (DEF-10B)     | **Implemented, built, linted & live read-only HTTP 200** |
| Native Rust SQLite inbound sync | **Audited, fixed & Rust-test verified (`19/19`)**        |
| Expenses sync                   | **Intentionally cloud-only (documented)**                |
| Live authenticated UI mutation  | **Not verified (working DB preserved)**                  |
| Hostinger production deploy     | **Not verified**                                         |

---

## O. DEF-11A Final Acceptance, Remaining Gaps & Browser E2E (2026-12-29)

### 1. Audit Findings (`DEF-01`, `DEF-04`, and Explicitly Documented Gaps)

- **DEF-01 (dev `127.0.0.1:3000` hydration & CORS):**
  - Root causes: `apps/web/next.config.ts` omitted `allowedDevOrigins: ['127.0.0.1']` (Next.js 16 Turbopack blocked client hydration on `127.0.0.1`), and `DEFAULT_CORS_ORIGINS` in `apps/api/src/http.ts` (plus `apps/api/.env.example`) omitted `http://127.0.0.1:3000`.
  - Fixed in code without weakening production CORS (`validateProductionConfig` still rejects plain HTTP in `NODE_ENV=production`).
  - Browser check verified `http://127.0.0.1:3000/login` hydrates cleanly (`0` console errors, `0` failed requests, eye toggle flips `password → text → password` keeping value) and `/dashboard` hydrates cleanly instead of hanging. Your untouched local `apps/api/.env` explicitly overrides `CORS_ORIGIN` without `http://127.0.0.1:3000`, so `/dashboard` receives `403` CORS until `.env` is updated locally; isolated server using `DEFAULT_CORS_ORIGINS` returns `200` with `Access-Control-Allow-Origin: http://127.0.0.1:3000`.
- **DEF-04 (historical draft `MAIN-261227-42F40438`):**
  - Read-only check confirmed `MAIN-261227-42F40438` (`id: 42f40438-0a41-4645-b948-0cc1ed62a179`, `dine_in`, `draft`, `unpaid`, `created_at: 2026-12-27T08:51:37.716Z`, `ev_cnt: 0`) predates the Phase 10 `save-draft.ts` fix. **Preserved untouched** in `restaurant_erp`; re-saving it in POS emits `order.draft.saved`.
- **Web Invoice Print History (`printing.invoice.*` — Section B #31):**
  - Schema defect discovered: `008_printing_invoices.sql` left `invoice_print_attempts.device_id` `CHAR(36) NOT NULL` (unlike `kitchen_print_attempts.device_id`, which was already nullable).
  - Added additive migration `database/mysql/migrations/027_web_invoice_print_attempts.sql` (`ALTER TABLE invoice_print_attempts MODIFY device_id CHAR(36) NULL;`).
  - Added `apps/api/src/pos/web-invoice-print.ts` (`requestWebInvoicePrint`, `recordWebInvoicePrintAttempt`, `listWebInvoicePrintHistory`) with defensive `IS_NULLABLE` inspection, immutable invoice preservation, `printing.invoice` / `printing.invoice.reprint` + reprint-reason enforcement, branch isolation, idempotency, recursive stripping of forbidden sync fields (`address`, `printerName`, `token`, `secret`, `credential`, `password`), and transactional v2 `printing.invoice.*` publishing.
  - Mounted `POST /invoices/:invoiceId/print`, `POST /invoice-print/:jobId/attempts`, and `GET /invoices/:invoiceId/print-history` in `apps/api/src/pos/web-checkout-routes.ts`, and wired checkout auto-print + manual `Print invoice` reprint (prompts for reason on `409 INVOICE_REPRINT_CONFIRM_REQUIRED`) in `apps/web/app/pos-workspace.tsx`.
- **Web Sync Conflict-Resolution UI (Section B #35):**
  - Added branch/org-scoped `GET /api/sync/web/conflicts`, `POST /api/sync/web/events/:eventId/retry` (retries `pending_application`/`retryable_failure` via `processSyncEvent`, blocks `conflict`/`permanently_failed`/`rejected` with `409 EVENT_NOT_RETRYABLE`), and `POST /api/sync/web/events/:eventId/resolve` (requires 5–500 char `resolutionNotes`, writes `audit_logs`, preserves `sync_events`/`sync_inbox`) in `apps/api/src/sync/routes.ts`.
  - Added `apps/web/app/sync-issues-panel.tsx`, wired `/areas/sync` in `apps/web/app/areas/[area]/page.tsx`, added non-header `Sync` card in `apps/web/app/workspace-navigation.ts`, and added `Manage sync issues` link inside the topbar sync popover in `apps/web/app/workspace-shell.tsx`.
- **UI defects caught & fixed during real browser click-through:**
  - `apps/web/app/reports/page.tsx`: added `key={active}` on `<BackofficeReportsPanel key={active} reportId={active} />` to fix React duplicate-key (`undefined`) console error emitted during report-tab transitions; re-verified `0` console errors.
  - `apps/web/app/sync-issues-panel.tsx` + `apps/web/app/globals.css`: added `.sync-summary-grid` so all 5 summary cards sit evenly on one desktop row (eliminating the orphan 5th card on row 2) and shortened the search placeholder.

### 2. Backup, Restore Test & Migration `027` Evidence (`restaurant_erp`)

- **Backup created before migration:** `E:\restaurant\backups\restaurant_erp_pre_027_20261229_165122.sql` (`711,508` bytes, SHA-256 `87ad1cf4a8ec77c2c1d75638ead1a67bae5065d02ae72bdfe345ff2a6c589ead`, verified `"Dump completed"` trailer).
- **Restore test:** Restored cleanly into temporary DB `def11a_restore_check_20261229_165122`; row counts and trigger count matched `restaurant_erp` identically, then temp DB was dropped.
- **Migration `027` applied via `src/db/cli.ts mysql migrate`:** `27/27` checksums verified (`027_web_invoice_print_attempts.sql`: `2650a466ab848ebe6480206f7e5862c6e539153ea8efc0d94c171f91c2087690`); `dirtyMigrationAttempts: 0`.
- **Post-migration schema check:** `invoice_print_attempts.device_id` is `char(36) NULL`, FK `invoice_print_attempts_ibfk_3 -> devices(id)` preserved, both `stock_movements` immutability triggers (`prevent_stock_movement_delete`, `prevent_stock_movement_update`) intact, `remainingDef11aTempDbs: []`.
- **Working DB integrity (before migration == after migration == after browser checks):** `orders=19`, `total_minor=3203000`, `order_items=45`, `order_payments=16`, `customer_invoices=16`, `invoice_print_jobs=0`, `invoice_print_attempts=0`, `kitchen_print_jobs=6`, `stock_movements=142`, `sync_events=31`, `sync_inbox=0`, `sync_errors=0`, `expenses=1`, `inv_val=20232178`.

### 3. Real Browser Click-Through Verification (`http://localhost:3000` & `http://127.0.0.1:3000`, Read-Only)

- **Host-verified origins:** `http://127.0.0.1:3000`, `http://localhost:3000` (`blocked_origins: none`, latest screenshot: `browser_evidence/e7e8fd5e-dbd6-4843-ba71-4d91a239577c/final_step_71.png`).
- **Unauthenticated checks:**
  - `http://127.0.0.1:3000/login`: `200`, hydrated, `0` console/network errors, eye toggle verified (`password → text → password`).
  - `http://127.0.0.1:3000/dashboard`: `200`, hydrated (no hang); hit `403` CORS due to local `apps/api/.env` omitting `http://127.0.0.1:3000`.
  - `http://localhost:3000/areas/pos`: single `401`, no data leaked, `"Authentication required"` + `"Try again"` navigated to `/login?next=%2Fareas%2Fpos&reason=required`.
  - `http://localhost:3000/reports`: auto-redirected to `/login?next=%2Freports&reason=required`.
- **Authenticated read-only click-through (zero mutating submissions):**
  - **`/reports` — ALL 10 tabs loaded cleanly (`0` failed requests; `0` console errors after `key={active}` fix):**
    - `Sales summary`: `16` orders, `PKR 27,630.00` net product + `PKR 40.00` delivery = `PKR 27,670.00` ex-tax revenue, `0` tax, `0` voided/refunded.
    - `Order types`: `3` rows (`delivery` 1 / `PKR 1,420.00`, `dine in` 13 / `PKR 24,120.00`, `takeaway` 2 / `PKR 2,130.00`).
    - `Payments`: `1` row (`cash`: `16` payments, `PKR 27,670.00` paid, `PKR 27,740.00` tendered, `PKR 0.00` recorded change — legacy historical cash rows, untouched).
    - `Expenses`: `PKR 11,000.00` (`Operating - rent`, `Main Branch`).
    - `Profit`: `16` orders, `51` units, `PKR 27,630.00` product + `PKR 40.00` delivery = `PKR 27,670.00`, COGS `PKR 5,708.22`, Gross `PKR 21,961.78`, Expenses `PKR 11,000.00`, After expenses `PKR 10,961.78` (`8` product rows, `1` branch, `7` daily rows).
    - `Product sales`: `8` rows, all `complete`.
    - `Inventory value`: `PKR 202,321.78` verified (`complete`, `18` ingredients).
    - `Stock movements`: `142` rows.
    - `Purchasing`: `0` invoices / `PKR 0.00`.
    - `Branch comparison`: `1` row (`Main Branch`, `complete`, `PKR 202,321.78`).
  - **`/areas/inventory` (5/5 sub-tabs, `0` errors):** Stock balances (`18` rows), Adjustments (`19` rows + form), Wastage (`0` + form), Stock counts (`0` + form), Unit conversions (`0` + form).
  - **`/areas/purchases` (5/5 sub-tabs, `0` errors):** Receive & invoices, Purchase orders, Payments, Returns, Suppliers (all `0` rows + forms rendered).
  - **`/areas/transfers`:** `0` rows, empty state + create form (`0` errors).
  - **`/areas/orders`:** `Voided` status filter verified (`0` rows), `All` restored (`19` rows), `Void / Refund` modal opened on paid order `MAIN-261227-BD83C908` (warning + required reason + Confirm/Cancel verified) and closed via **Cancel**.
  - **`/areas/printing`:** `Print history` showed `6` Kitchen rows (`submitted`), `0` errors.
  - **Sync popover & `/areas/sync`:** Topbar popover showed `Manage sync issues` → `/areas/sync` (`GET /api/sync/web/conflicts` HTTP `200`, `0` errors, all 3 filter tabs, balanced 5-card single row verified visually in `final_step_71.png`).

### 4. Automated Test, Build & Parity Summary

- **Isolated MySQL `001→027` HTTP E2E (`verify-def11a-mysql.mts`, temp DB dropped):** **`3/3` PASS** — DEF-01 default dev CORS (`127.0.0.1:3000` `200`, evil `403`); Web invoice print history (`5/5` v2 sync events contract-valid & `materializationReady: true`, `027` attempts recorded, reprint reason/permission/branch isolation, immutable invoice); Web sync conflict-resolution API (branch/org isolation, viewer `403`, retry pending→applied materializing customer, conflict retry `409`, resolve notes `400`, resolve with/without `sync_errors` row, audit logs, preserved `sync_events`/`sync_inbox`).
- **Workspace gates:** `pnpm.cmd run build` **exit `0`** (all 7 projects incl. real `apps/web/.next`, re-verified after UI polish), `typecheck` **exit `0`**, `lint` **exit `0`**, `format:check` **exit `0`**, `test:env-safety` **`7/7` PASS**.
- **Unit tests:**
  - API: **`124/124` unique PASS** (`78/78` across `http` 5, `web-invoice-print` 4, `web-kitchen-print` 8, `catalog-availability`, `load-draft`, `save-draft`, `web-checkout`, `profit`, `mysql`, `mysql-migrate` 6, `recover-018` 4, `bootstrap`, `sync`; plus `46/46` across `auth.test.ts` + `database.test.ts`). Note: `mysql-migrate.test.ts` and `recover-018.test.ts` must run with cwd `apps/api`.
  - Web: `web-checkout.test.mjs` **`6/6`**, `workspace-data.test.mjs` **`3/3`**, `cloud-sync.test.mjs` **`6/6`**.
  - Native Rust SQLite replay (unchanged Rust source since DEF-10B): **`19 passed; 0 failed; 2 ignored`**.
- **Pre-existing/env-limited test scripts (reported honestly):**
  - `apps/web/tests/pos-menu.test.mjs`: `Cannot find module '@restaurant/business-logic'` under root `tsx`.
  - `apps/desktop/tests/printing-ui-check.mjs`: failed on `Button available: Back to POS` (no Desktop UI files changed in DEF-11A).
- **Live probes on restarted API (`4000`) & Web (`3000`):** `/health` `200`, `/health/database` `200`, `/api/sync/web/conflicts` `401`, `/api/pos/web/invoices/.../print-history` `401`, `/login` `200`, disallowed CORS `403`.

### 5. Status Matrix (Implemented vs Automated vs Browser vs Live vs Production)

| Area                                                       |   Implemented    |    Automated / Isolated Verified     |        Browser Click-Through (RO)        |           Live Local Verified           |  Production Verified  |
| ---------------------------------------------------------- | :--------------: | :----------------------------------: | :--------------------------------------: | :-------------------------------------: | :-------------------: |
| DEF-01 `127.0.0.1:3000` hydration & default CORS           |       Yes        | Yes (`http.test.ts`, isolated MySQL) |  Yes (`/login` & `/dashboard` hydrate)   | Partial (`.env` omits `127.0.0.1:3000`) |   N/A (dev origin)    |
| DEF-02 / DEF-03 P&L & all 10 report tabs                   |       Yes        |     Yes (unit + isolated MySQL)      |      Yes (`10/10` tabs, `0` errors)      |         Yes (exact paisa match)         |          No           |
| DEF-05 Modifiers (MySQL `026` + SQLite `027`)              |       Yes        |     Yes (unit + isolated MySQL)      |       Partial (admin CRUD absent)        |             Schema migrated             |          No           |
| DEF-06 / DEF-07 CORS `403`, auth coalescing, favicon       |       Yes        |                 Yes                  |        Yes (`0` noise, `1` `401`)        |                   Yes                   |          No           |
| DEF-10B Inventory / Purchasing / Transfers / Void UI       |       Yes        | Yes (isolated MySQL + Rust `19/19`)  |   Yes (all tabs + Void modal `Cancel`)   |      Read-only (mutations skipped)      |          No           |
| Web Invoice print history (`027`, `printing.invoice.*`)    |       Yes        |  Yes (`4/4` unit + isolated MySQL)   |      Partial (history page RO only)      |         Migration `027` applied         |          No           |
| Web Sync conflict-resolution UI (`/areas/sync`)            |       Yes        |    Yes (isolated MySQL HTTP E2E)     | Yes (`HTTP 200`, `0` errors, clean grid) |       Read-only (`0` live errors)       |          No           |
| Hostinger deploy, prod env & cron (`DEF-08`)               | Local code ready |         Yes (isolated tests)         |                    No                    |                   No                    | **No (NOT DEPLOYED)** |
| Live multi-device offline Desktop sync & physical printing |    Yes (code)    |     Yes (Rust/SQLite/MySQL iso)      |         No (no native GUI tool)          |      No (unprovisioned AppData DB)      |        **No**         |
| Broad CRUD `PATCH`/`DELETE` & config editors (#33, #34)    |        No        |                  —                   |                    —                     |                    —                    |        **No**         |

### 6. Updated Weighted Acceptance Readiness Score

> **Formula (same 36 Section B items):** `PASS = 100`, `PARTIAL = 50`, `FAIL / BLOCKED / NOT IMPLEMENTED = 0`, divided by `3,600`.

- **`PASS`: `20`** (#1, #2, #4, #5, #6, #7, #8, #9, #10, #11, #12, #13, #14, #15, #16, #17, #19, #20, #32, #36) = `2,000`
- **`PARTIAL`: `9`** (#3, #18, #21, #22, #23, #24, #25, #31, #35) = `450`
- **`FAIL`: `0`** = `0`
- **`BLOCKED`: `5`** (#26, #27, #28, #29, #30) = `0`
- **`NOT IMPLEMENTED`: `2`** (#33, #34) = `0`
- **Total = `36` · Score = `2,450 / 3,600 = 68.1%` strict pre-hosting acceptance readiness** (up from `50.0%`; **`29 / 36 = 80.6%`** passing or partial, **`0 FAIL`**).

### 7. Remaining Blockers Before Full Production Client Rollout

1. **Hostinger Business deployment (`DEF-08`):** Set production `NODE_ENV=production`, `SYNC_CRON_SECRET` (≥32 chars), `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true` (+ CA bundle if needed), explicit HTTPS `CORS_ORIGIN`, `NEXT_PUBLIC_API_URL`, `VITE_API_URL`; run migrations `001→027` and configure cron recovery; verify HTTPS cookies/CORS/proxy headers live.
2. **Real provisioned multi-device offline sync test** (Desktop A offline → Cloud → Web / Desktop B) and **physical 58mm/80mm printer output check**.
3. **Optional local/remaining items:** Add `http://127.0.0.1:3000` to local `apps/api/.env` if testing via `127.0.0.1`; optional elevated ACL cleanup for `packages/{business-logic,types,validation}/dist` (`DEF-09`); full management `PATCH`/`DELETE` & tax/discount/modifier config CRUD editors (#33, #34); do not commit `backups/*.sql` or `restaurant_erp_before_phase11a.sql`.

---

## P. DEF-11B — Management CRUD & Isolated Browser Mutation Acceptance (2026-12-29)

### 1. Gaps Closed (#33 & #34)

- **Additive migration (`database/mysql/migrations/028_discount_presets.sql`):** Adds reusable organization-scoped `discount_presets` (`fixed`/`percent`, basis points `0–10000`, optional `max_discount_minor`, `is_active`). Tested on isolated `001→028` MySQL; **not applied to working `restaurant_erp`** (API and Web POS degrade gracefully to manual `pos.discount.apply` discounts on pre-028 schemas).
- **Backend REST CRUD (`apps/api/src/management/catalog-config.ts`, mounted in `apps/api/src/management/routes.ts`):**
  - Tax rates: `GET/POST/PATCH/DELETE /api/management/tax-rates` (`roles.manage` for writes; historical order/invoice snapshots immutable).
  - Discount presets: `GET/POST/PATCH /api/management/discounts` (`roles.manage` for writes; exposed cleanly in `GET /api/management/workspace/catalog`).
  - Dining tables: `GET/POST/PATCH /api/management/tables` (branch-scoped via `assertBranchAccess`; blocks deactivating tables with active unpaid drafts `409 TABLE_IN_USE`).
  - Modifiers & assignments: `GET /api/management/modifiers`, `POST/PATCH /api/management/modifier-groups`, `POST /api/management/modifier-groups/:groupId/options`, `PATCH /api/management/modifiers/:id`, `PUT /api/management/products/:productId/modifier-groups` (`products.create` | `roles.manage`; server-authoritative pricing & required/min/max enforcement preserved in checkout/drafts).
  - Products & variants: `GET /api/management/products`, `PATCH /api/management/products/:id`, `POST /api/management/products/:productId/variants`, `PATCH /api/management/variants/:id` (historical invoices immutable; no `product.updated` sync event invented).
  - Ingredients: `GET/PATCH /api/management/ingredients` (`ingredients.update`, atomically publishes `ingredient.updated` v2).
  - Customers: `GET/PATCH /api/management/customers` (`customers.update`, atomically publishes `customer.update` v2).
- **Expenses CRUD (`apps/api/src/reports/expenses.ts`):** Added branch-scoped `PATCH /api/expenses/:id` and `DELETE /api/expenses/:id` with audit logs (`expenses.view` + `expenses.create`).
- **Roles consistency fix (`apps/api/src/auth/routes.ts`):** Removed the stale `.filter((role) => ['owner', 'cashier'].includes(...))` on `GET /api/roles` that hid custom roles returned `201` by `POST /api/roles`. Owner/Cashier security guards (`ROLE_RESERVED`, `cashierRestrictedPermission`, and user-role assignment restrictions) remain intact.
- **Web Management UI:**
  - `apps/web/app/settings-panel.tsx` (`/areas/settings`, non-header `Settings` card in `workspace-navigation.ts`): Tax rates, Discounts, Dining tables, Modifiers & product assignments, Customers — permission-aware, confirmation prompts, dirty-form sync protection, empty/loading/success/error states.
  - `apps/web/app/catalog-crud-panel.tsx`: `ProductsManagerPanel` (inside `/areas/recipes`, triggers parent refresh on save) and `IngredientsEditor` (inside `/areas/inventory`).
  - `apps/web/app/access-crud-panels.tsx`: `UserAccessModal` (in `/areas/users`: roles, branches, direct permissions — fixed `GET /api/users/:id/permissions` key `permissionCodes`) and `RolesManagerPanel` (in `/areas/roles`: create/edit/delete, handles comma-separated `role.permissions`).
  - `apps/web/app/workspace-forms.tsx` & `apps/web/app/areas/[area]/page.tsx`: Reused `ExpenseForm` for Expenses Edit/Delete; wired `Settings`, `Roles`, `UserAccessModal`, `ProductsManagerPanel`, and `IngredientsEditor`.
  - `apps/web/app/pos-menu.tsx` & `apps/web/app/pos-workspace.tsx`: Optional `Discount preset` selector (gated on `pos.discount.apply`, integer basis-point calculation with cap and subtotal clamp, zero changes to `calculatePosTotals` or checkout validation).

### 2. Outdated Test Fixes & Real Bugs Caught by Browser Acceptance

- **Outdated test fixes (neither was a product regression):**
  - `apps/web/package.json`: updated `test` script to run `tests/pos-menu.test.mjs` and `tests/cloud-sync.test.mjs` from `apps/web` via `../api/node_modules/tsx/dist/loader.mjs` so `@restaurant/business-logic` resolves cleanly (`16/16` PASS).
  - `apps/desktop/tests/printing-ui-harness.tsx` & `apps/desktop/tests/printing-ui-check.mjs`: removed stale `onBack` prop and `Back to POS` click assertion (`PosApp.tsx` no longer passes `onBack` to `PrintingApp`); headless Edge script now passes cleanly.
- **Real bugs caught & fixed during browser mutation passes:**
  1. Chromium `/v` HTML `<input pattern="...">` syntax error on unescaped `-` in `[A-Za-z0-9_-]` across 8 inputs (`settings-panel.tsx`, `catalog-crud-panel.tsx`, `purchasing-ops-panel.tsx`, `workspace-forms.tsx`, `areas/[area]/page.tsx`) → escaped to `[A-Za-z0-9_\-]`.
  2. `GET /api/roles` silently filtered out newly created custom roles (`Shift Lead` returned `201` on `POST`, invisible on `GET`) → fixed in `apps/api/src/auth/routes.ts`.
  3. `/areas/inventory` logged duplicate React key warning when the same ingredient appeared in `Central WH` and `Main Stock` → composite key `${id}-${location}` in `apps/web/app/areas/[area]/page.tsx`.
  4. `Manage products & variants` rename left the lower recipes table showing the old product name until manual reload → added `onChanged` callback in `catalog-crud-panel.tsx`.

### 3. Real Browser Mutation Acceptance (Isolated Stack: `127.0.0.1:3001` → `127.0.0.1:4001`, Zero Working DB Touches)

- **Host-verified browser origin:** `http://127.0.0.1:3001` only (`blocked_origins: none`, latest screenshot: `browser_evidence/ce462e31-5adb-4fdf-9e40-9707043f0b4f/final_step_163.png`).
- **Pass 1 (`8/8` PASS, DB `def11b_browser_1798546567515`):** Tax create/edit (`GST 16%` → `GST Standard 16%`); Discount create/edit (`STAFF10` cap `100→150`); Table create/edit (`T02` cap `6→8`); Modifier group (`Extras`, required, min 1/max 2) + option (`Extra Cheese` `PKR 120.00`) + assign to `Classic Burger`; POS checkout (`500 + 120 = 620 − 62 = 558 + 89.28 = PKR 647.28`, `Invoice MAIN-20261229-3507B6B6 issued.`); Order Void/Refund (`1 payment refunded, stock reversed`, `Voided` filter `1`); Sync `Retry` (`customer.create` → `applied`) & `Resolve` (`order.draft.saved` → `Resolved`); Print history (`Invoice | MAIN-20261229-3507B6B6 | Main Branch | submitted`).
- **Pass 2 (`6/7` PASS, caught `GET /api/roles` bug):** Inventory (`Flour` → `Fine Flour`, adj `+2`, wastage `1`, count `CNT-104543D2` `-0.5` finalized); Purchasing (`PO-F4B38F7B` approved, received `INV-PO-1` `PKR 880.00`, return `RET-5F252148` `PKR 220.00`, payment `500.00` leaving `160.00`); Transfers (`TRF-0709B9E3` WH→Main `3`, `2` usable + `1` damaged, discrepancy resolved → `received`); Expenses create/edit/delete (`1000→1200→deleted`); Products/Variants (`Classic Burger` → `Smash Burger`, added `Double` `BRG-DBL` `PKR 750.00`); Reports (`Sales summary` showed `Voided orders: 1 · PKR 647.28`, `Profit` `PKR 0.00` net).
- **Isolated DB `/__inspect` counts after Pass 1+2 (dropped cleanly afterward):** `tax_rates: 1, discount_presets: 1, dining_tables: 2, modifier_groups: 1, modifiers: 1, product_modifier_groups: 1, customers: 1, orders: 1, customer_invoices: 1, invoice_print_jobs: 1, invoice_print_attempts: 1, stock_movements: 16, stock_adjustments: 2, stock_wastage: 1, inventory_counts: 1, purchase_orders: 1, purchase_invoices: 1, supplier_payments: 1, supplier_returns: 1, stock_transfers: 1, expenses: 0, sync_events: 25, resolved_sync_errors: 1, applied_inbox: 1, audit_logs: 40`.
- **Pass 3 (`4/4` PASS, fresh DB `def11b_browser_1798547250858`, dropped cleanly; `0` console errors, `0` HTTP `>=400`):** `/areas/roles` Create → Edit (pre-checked perms) → Delete `Shift Lead`; `/areas/inventory` multi-location `0` key warnings; `/areas/settings` `0` pattern regex errors; `/areas/recipes` immediate rename refresh (`Smash Burger`).

### 4. Automated Suite & Working DB Integrity

- **Isolated MySQL `001→028` (`verify-def11b-mysql.mts`, temp DB dropped):** **`6/6` PASS** (Tax/Discount/Table/Modifier CRUD, RBAC `403`, dup `409`, missing required modifier `400`, checkout `PKR 647.28`, historical invoice immutability after price/modifier/tax edits, Products/Variants/Ingredients/Customers/Expenses/Roles CRUD, **`6/6` Web-origin v2 sync events contract-valid** incl. `ingredient.updated` and `customer.update`).
- **Workspace gates:** `pnpm.cmd run build` **exit `0`** (all 7 projects incl. real `apps/web/.next`), `typecheck` **exit `0`**, `lint` **exit `0`**, `format:check` **exit `0`**, `test:env-safety` **`7/7` PASS**.
- **Tests:** API **`130/130` PASS** (`15` files run from `apps/api`, incl. `auth`, `database`, `http`, `web-invoice-print`, `web-kitchen-print`, `mysql`, `mysql-migrate`, `recover-018`, `bootstrap`, `catalog-availability`, `load-draft`, `save-draft`, `web-checkout`, `profit`, `sync`); Web **`16/16` PASS** (`web-checkout` `6/6`, `cloud-sync` `6/6`, `pos-menu` `4/4`); Desktop Edge `printing-ui-check.mjs` **PASS**; Rust SQLite replay **`19 passed; 0 failed; 2 ignored`** (unchanged Rust source since DEF-10B).
- **Working `restaurant_erp` read-only check:** `remainingTempDbs: []`. Zero DEF-11B mutations (`migrations=27`, `orders=19`, `total_minor=3203000`, `customer_invoices=16`, `invoice_print_jobs=0`, `invoice_print_attempts=0`, `expenses=1`; note `stock_movements=143`, `sync_events=32`, `inv_val=20187178` reflect a single `inventory.wastage` entry of `-500 × 90 = -45,000` minor recorded at `17:07:50` PKT, prior to DEF-11B start at `17:08:43` PKT).

### 5. Evidence Matrix & Updated Readiness Score

| Area                                                             |      Implemented      |       Automated Verified       |                 Browser Mutation Verified                 |            Live Local Verified            |  Hardware Verified  |  Production Verified  |
| ---------------------------------------------------------------- | :-------------------: | :----------------------------: | :-------------------------------------------------------: | :---------------------------------------: | :-----------------: | :-------------------: |
| Tax, Discounts (`028`), Tables, Modifiers (#34)                  |          Yes          |     Yes (`001→028` `6/6`)      |             Yes (Pass 1 + checkout `647.28`)              | Partial (`028` not applied to working DB) |         N/A         |          No           |
| Products/Variants, Ingredients, Customers, Expenses, Roles (#33) |          Yes          |    Yes (`6/6` + `130/130`)     | Yes (Pass 2 & 3; `UserAccessModal` unchecked on 2nd user) |                Code ready                 |         N/A         |          No           |
| Inventory Ops, Purchasing, Transfers (#22–#24)                   |          Yes          | Yes (iso MySQL + Rust `19/19`) |                       Yes (Pass 2)                        |            Read-only (live RO)            |         N/A         |          No           |
| Order Void/Refund (#25)                                          | Web/API + SQLite repo |              Yes               |                     Yes (Web Pass 1)                      |          Read-only (live modal)           |         N/A         |          No           |
| Web Invoice print history (`027`, #31)                           |          Yes          |    Yes (`4/4` + iso MySQL)     |                 Yes (Pass 1 `submitted`)                  |          Migration `027` applied          | **No** (no printer) |          No           |
| Sync conflict retry/resolve (`/areas/sync`, #35)                 |          Yes          |        Yes (iso MySQL)         |                       Yes (Pass 1)                        |        Read-only (`0` live errors)        |         N/A         |          No           |
| Reports (`10` tabs, #32)                                         |          Yes          |              Yes               |             Yes (`Sales summary` + `Profit`)              |          Yes (exact paisa match)          |         N/A         |          No           |
| Hostinger deploy & prod env (`DEF-08`)                           |   Local code ready    |        Yes (iso tests)         |                            No                             |                    No                     |         N/A         | **No (NOT DEPLOYED)** |
| Provisioned multi-device offline Desktop sync                    |      Yes (code)       |  Yes (Rust/SQLite/MySQL iso)   |                  No (no native GUI tool)                  |        No (unprovisioned AppData)         |       **No**        |        **No**         |

> **Updated Weighted Readiness Score (same 36 Section B items: `PASS = 100`, `PARTIAL = 50`, else `0`, `/ 3,600`):**
>
> - **`PASS`: `25`** (#1, #2, #4, #5, #6, #7, #8, #9, #10, #11, #12, #13, #14, #15, #16, #17, #19, #20, #22, #23, #24, #31, #32, #35, #36) = `2,500`
> - **`PARTIAL`: `6`** (#3, #18, #21, #25, #33, #34) = `300`
> - **`FAIL`: `0`** = `0`
> - **`BLOCKED`: `5`** (#26, #27, #28, #29, #30) = `0`
> - **`NOT IMPLEMENTED`: `0`** = `0`
> - **Total = `36` · Score = `2,800 / 3,600 = 77.8%` strict pre-hosting acceptance readiness** (up from `50.0%` baseline → `68.1%` DEF-11A → **`77.8%` DEF-11B**; **`31 / 36 = 86.1%`** passing or partial, **`0 FAIL`**, **`0 NOT IMPLEMENTED`**).

### 6. Remaining Blockers & Open Notes

1. **Hostinger Business deployment (`DEF-08`):** Production env vars (`NODE_ENV=production`, `SYNC_CRON_SECRET` ≥32 chars, `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true`, HTTPS `CORS_ORIGIN`, `NEXT_PUBLIC_API_URL`, `VITE_API_URL`), migrations `001→028`, cron schedule, and live HTTPS verification.
2. **Working DB migration `028_discount_presets.sql`:** Optional backup + apply if you want reusable discount presets live on `restaurant_erp` (currently safely at `027`).
3. **Physical hardware & live offline sync:** Thermal 58mm/80mm printer paper check, provisioned multi-device offline Desktop A ↔ Cloud ↔ Web/Desktop B sync test, native Desktop GUI click-through, and Desktop `voidOrder` UI button.
4. **Minor notes:** Add `http://127.0.0.1:3000` to local `apps/api/.env` if testing via `127.0.0.1`; `UserAccessModal` click-through with a second user; optional elevated ACL cleanup for `packages/{business-logic,types,validation}/dist` (`DEF-09`); do not commit `backups/*.sql` or `restaurant_erp_before_phase11a.sql`. Local daemons (MySQL `3306`, API `4000`, Web `3000`) stopped after the server restart and can be restarted when resuming local testing.

---

## Q. DEF-11C — Desktop, Offline Sync & Hardware Acceptance (2026-12-29)

### 1. Desktop UI Gaps Closed & Bugs Found

- **Desktop Order Void / Refund UI (`apps/desktop/src/pos/PosApp.tsx`, `repository.ts`, `ManagementPages.tsx`, `style.css`):**
  - Added a `Void / Refund` button on paid finalized/completed orders (hidden once voided and hidden without `pos.order.void`) opening an accessible confirmation dialog (`role="dialog"`, `aria-modal="true"`, Escape to close, order number + PKR refund total, required trimmed `Reason`, double-submit guard via `voidInFlightRef`).
  - Supports **both** modes independently: offline SQLite via `voidOrder(grant, orderId, reason)` (inserts `audit_logs` row with `action='order.voided'` and cleans it up if trigger aborts so v2 `order.voided` carries the exact reason) and cloud mode via `voidCloudOrder(grant, accessToken, orderId, reason)` (`POST /api/pos/orders/:orderId/void`).
  - Fixed `loadOrderList`, `loadPaidOrderLocal`, `GET /api/pos/orders` (`filter='all'`), and Desktop `OrdersPage` badge so `voided` orders remain viewable read-only with a `Voided` badge instead of disappearing or displaying `Paid`.
- **Additive SQLite migration `database/sqlite/migrations/028_void_completed_orders.sql` (registered in `apps/desktop/src-tauri/src/lib.rs`):**
  - Updated `validate_pos_void`, `commit_pos_void`, and `reverse_pos_sale` (preserving `025` inbound projection guards) to accept `status IN ('finalized','completed')` — previously, orders marked `completed` by `completePaidOrder()` could never be voided offline.
  - Fixed a silent rounding/parenthesis bug in `reverse_pos_sale` where `+500000000000` sat inside the `WHERE ... IN (...)` clause, which could corrupt `inventory_value_minor` when reversing an order alongside other historical orders sharing the same ingredient.
  - Applied cleanly in isolated SQLite (`40/40` tests); will apply automatically to AppData `restaurant.db` on next Desktop startup. Working MySQL `restaurant_erp` was **not** migrated (`028_discount_presets.sql` remains unapplied per approval rule).
- **Printing pipeline fixes (`apps/desktop/src/pos/print-window.ts`, `printing-repository.ts`, `PrintingApp.tsx`, `PosApp.tsx`):**
  - `openPrintWindow(paperWidthMm = 80)` and `submitPrintDocument(..., paperWidthMm)` now dynamically size the hidden WebView `<iframe>` to `58mm` or `80mm` (previously hardcoded `80mm`), allowing `@media(max-width:65mm)` rules to trigger properly on 58mm rolls.
  - `createInvoicePrintJob()` now loads `order_item_modifiers` for line-level modifier parity with Web customer invoices.
- **Hardware acceptance procedure created:** [`docs/HARDWARE-PRINTING-ACCEPTANCE.md`](./HARDWARE-PRINTING-ACCEPTANCE.md) covering 58mm thermal, 80mm thermal, single-item kitchen tickets (including unsaved delivery without customer details), customer invoice print/reprint with reason & print history, restaurant name verification, printer unavailable/disconnected/retry scenarios, and sign-off sheet. **Physical thermal paper output remains NOT VERIFIED (no printer connected).**

### 2. Three Real Production Provisioning / Offline-Checkout Bugs Caught & Fixed

Running the real Express → MySQL → chunk download → Rust `provisioning::install_files` → SQLite offline checkout pipeline caught **three genuine production bugs** missed by prior unit tests:

1. **MySQL vs SQLite `permissions.id` foreign-key mismatch (`apps/desktop/src-tauri/src/provisioning.rs`):** MySQL seeds `permissions` with `UUID()` while SQLite seeds fixed UUIDs for the same unique `code`. `INSERT OR IGNORE` kept SQLite's IDs, so inserting MySQL's `role_permissions.permission_id` failed with `FOREIGN KEY constraint failed` on fresh provisioning. Fixed by remapping `role_permissions.permission_id` to SQLite's local permission ID via `code`.
2. **Duplicate `rolePermissions` rows on multi-user branches (`apps/api/src/sync/routes.ts`):** `POST /api/sync/provisioning/snapshot` lacked `SELECT DISTINCT` on `rolePermissions`, causing `Snapshot collection rolePermissions has duplicate record identities` whenever two or more users in a branch shared a role. Fixed with `SELECT DISTINCT`.
3. **Same-day recipe `effective_at` ASCII comparison bug (`database/sqlite/migrations/029_fix_recipe_effective_timestamp.sql`):** `pos_order_requirements` compared ISO-8601 `'2026-12-29T10:00:00.000Z'` against SQLite `CURRENT_TIMESTAMP` (`'2026-12-29 19:00:00'`), where ASCII `'T' > ' '` falsely triggered `MISSING_RECIPE` for any recipe created on the same UTC date. Fixed using `julianday(...)` normalization in both the predicate and `ORDER BY`.

### 3. `UserAccessModal` Real Browser Acceptance (Isolated `127.0.0.1:3001` → `127.0.0.1:4001`)

- **Host-verified browser origin:** `http://127.0.0.1:3001` only (`blocked_origins: none`, screenshot: `browser_evidence/f3f17e44-5da9-45a5-8001-c4108271b9cf/final_step_18.png`).
- **Setup:** Temporary DB `def11c_access_1798570802507` (migrated `001→028`, torn down & dropped cleanly), seeded `owner` + second user `cashier2` (`Second Cashier`, role `Cashier`, `Main Branch` only).
- **Results:**
  - Initial modal state showed `Cashier` checked, `Main Branch` checked, `Second Branch` unchecked, and 72 direct permission checkboxes.
  - **Negative guard:** Checking `reports.view` while only `Cashier` was selected returned HTTP `403` and displayed `"Cashiers cannot access management or reports"` inside `role="alert"`.
  - **Valid edit & persistence:** Unchecked `reports.view`, checked `Second Branch` + `pos.discount.apply`, saved (`PUT .../branches` `200`, `PUT .../permissions` `200`), reloaded `/areas/users`, reopened `Access`, confirmed all selections persisted. DB `/__inspect` verified: `roles: "Cashier"`, `branches: "MAIN,SEC"`, `direct_permissions: "pos.discount.apply"`.
  - **`0` console errors**, **`0` unexpected HTTP failures**.

### 4. Provisioned Multi-Device Offline Sync Acceptance (Real Express + MySQL `001→027` + 3 SQLite DBs + Rust)

- **Harness:** `def11c_provisioned_sync_driver` (`#[ignore]` test in `apps/desktop/src-tauri/src/inbound_tests.rs`) driven by isolated `verify-def11c-sync.mts` (`def11c_sync_1798571532100`, dropped cleanly afterward). Note: schema `devices` enforces `UNIQUE(organization_id,branch_id,device_type)`, so two devices in Branch A used distinct `device_type` values (`pos` and `pos_secondary`).
- **Provisioning:** Desktop A (`Branch A`, `DEV-A1`), Desktop B (`Branch A`, `DEV-A2`), and Desktop C (`Branch B`, `DEV-B1`) each called real `POST /api/sync/provisioning/snapshot` + chunk downloads (chunk & canonical snapshot SHA-256 verified) and installed via real Rust `provisioning::install_files` (`installed`, cursor `0`).
- **Desktop A offline execution (disconnected):** Created customer `DEF11C-C1`, finalized & completed Order 1 (`2 × Classic Burger`, `100,000` minor), finalized & completed then **voided** Order 2 (`1 × Classic Burger`, reason `'Customer changed mind offline'` via SQLite `028`), confirmed double-void rejected (`ORDER_NOT_VOIDABLE`), confirmed 100-burger oversell rolled back (`0` negative balances). Exported **11 real `sync_outbox` v2 events**: `customer.create`, `order.draft.saved`, `order.finalized`, `invoice.issued`, `order.completed`, `order.draft.saved`, `order.finalized`, `invoice.issued`, `order.completed`, `order.voided`, `order.draft.saved`.
- **Cloud upload, materialization & Web feed:** `POST /api/sync/events` accepted `11/11`, duplicate retry was idempotent, `POST /api/sync/process` reached **`applied` on `11/11`** (repeat process idempotent). Cloud MySQL order counts matched (`completed: 1, voided: 1, draft: 1`). Web feed (`GET /api/sync/web/changes`) returned `order.completed` with `actorName: "Alice Owner"` and `order.voided`. `GET /api/reports/profit` reconciled Order 1 only: `salesMinor: 100000`, `costMinor: 45000`, `profitMinor: 55000`.
- **Reconciliation (exact 0 drift across Desktop A SQLite, Cloud MySQL & Desktop B SQLite):**
  - `Beef`: `1,600,000,000` scaled (`1,600 g`), value `160,000` minor, WAC `100,000,000` (`100 paisa/g`).
  - `Bun`: `8,000,000` scaled (`8 pcs`), value `20,000` minor, WAC `2,500,000,000` (`2,500 paisa/pc`).
  - `stock_movements: 6`, `negativeBalances: 0`, `bOutboxEcho: 0`, `bRefunds: 1`, `bInvoices: 2`, `bCustomers: 1`, `bOrders: 3` (`completed: 1`, `voided: 1`).
- **Isolation & failure guards:** Org 2 saw **`0`** events. Desktop C (Branch B) received only org-wide `customer.create` (`cOrders: 0`, `cCustomers: 1`, `cOutboxEcho: 0`) and rejected Branch A's `order.finalized`. Duplicate exact delivery on Desktop B returned idempotent `Ok(())` without advancing cursor or movements; tampered payload and stale cursor (`previous=0` with `cloud_sequence=cursor+1`) both returned `Err`.

### 5. Verification Gates, Evidence Separation & Working DB Integrity

- **Workspace gates:** `pnpm.cmd run build` **exit `0`** (all 7 projects incl. `apps/web/.next` and `apps/desktop/dist`), `typecheck` **exit `0`**, `lint` **exit `0`**, `test:env-safety` **`7/7` PASS**.
- **Automated / headless suites:**
  - API unit suite (`pnpm --dir apps/api test`): **`122 pass / 0 fail / 2 skipped`** (env-gated MySQL tests) + `http.test.ts` & `web-invoice-print.test.ts`: **`9/9` PASS** (`131` passing total).
  - SQLite `001→029` (`database.test.ts`): **`40/40` PASS** (incl. completed-order void, audit reason, and multi-order `inventory_value_minor` rounding fix).
  - Web tests: **`16/16` PASS**.
  - Desktop Edge CDP checks: `printing-ui-check.mjs` **PASS**; isolated `PosApp` Void/Refund UI & `print-window.ts` dynamic width check **PASS** (`58mm` / `80mm` / `58mm`, button hidden without `pos.order.void`, disabled without reason, voided banner + `OrdersPage` `Voided` badge, `Print invoice` retained, `0` JS exceptions).
  - Rust lib tests (`cargo test --lib`): **`19 passed; 0 failed; 3 ignored`** (plus ignored `def11c_provisioned_sync_driver` **PASS** end-to-end across both stages).
- **Working `restaurant_erp` baseline (read-only):** Zero test mutations (`migrations=27`, `orders=19`, `total_minor=3203000`, `customer_invoices=16`, `invoice_print_jobs=0`, `kitchen_print_jobs=6`, `stock_movements=143`, `sync_events=32`, `sync_inbox=0`, `sync_errors=0`, `expenses=1`, `inv_val=20187178`, `remainingDef11aTempDbs: []`). MySQL `028_discount_presets.sql` **not** applied.

| Verification Layer                                                                     | Status in DEF-11C                                                            |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Automated unit, SQLite `001→029`, Rust `19/19`, API `131`, Web `16`, env-safety `7`    | **PASS**                                                                     |
| Isolated headless Edge Desktop UI (`Void / Refund`, `PrintingApp`, `58mm/80mm` iframe) | **PASS**                                                                     |
| Isolated browser mutation (`UserAccessModal` with 2nd `Cashier` user)                  | **PASS**                                                                     |
| Provisioned 3-SQLite-DB + Express/MySQL offline sync acceptance                        | **PASS**                                                                     |
| Native Tauri desktop window click-through (PID interactive GUI)                        | **NOT VERIFIED** (no OS GUI automation tool)                                 |
| Live two-device field sync against provisioned AppData `restaurant.db`                 | **NOT VERIFIED** (AppData DB unprovisioned)                                  |
| Physical 58mm/80mm thermal printer paper output                                        | **NOT VERIFIED** (checklist ready in `docs/HARDWARE-PRINTING-ACCEPTANCE.md`) |
| Hostinger Business production deployment (`DEF-08`)                                    | **NOT DEPLOYED**                                                             |

> **Updated Weighted Readiness Score (same 36 Section B items: `PASS = 100`, `PARTIAL = 50`, else `0`, `/ 3,600`):**
>
> - **`PASS`: `26`** (#1, #2, #4, #5, #6, #7, #8, #9, #10, #11, #12, #13, #14, #15, #16, #17, #19, #20, #22, #23, #24, #25, #31, #32, #35, #36) = `2,600`
> - **`PARTIAL`: `6`** (#3, #18, #21, #29, #33, #34) = `300`
> - **`FAIL`: `0`** = `0`
> - **`BLOCKED`: `4`** (#26, #27, #28, #30) = `0`
> - **`NOT IMPLEMENTED`: `0`** = `0`
> - **Total = `36` · Score = `2,900 / 3,600 = 80.6%` strict pre-hosting acceptance readiness** (up from `50.0%` baseline → `68.1%` DEF-11A → `77.8%` DEF-11B → **`80.6%` DEF-11C**; **`32 / 36 = 88.9%`** passing or partial, **`0 FAIL`**, **`0 NOT IMPLEMENTED`**).

### 6. Remaining Manual / External Gates Before Production

1. **Hostinger Business deployment (`DEF-08`):** Configure production env vars (`NODE_ENV=production`, `SYNC_CRON_SECRET` ≥32 chars, `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true`, HTTPS `CORS_ORIGIN`, `NEXT_PUBLIC_API_URL`, `VITE_API_URL`), run MySQL migrations (up to `027`, or `028_discount_presets.sql` once approved), configure cron recovery, and verify live HTTPS.
2. **Physical thermal printer sign-off:** Run [`docs/HARDWARE-PRINTING-ACCEPTANCE.md`](./HARDWARE-PRINTING-ACCEPTANCE.md) on actual 58mm and 80mm hardware.
3. **Live native Desktop GUI & multi-device provisioning note:** Restart Desktop app (applies SQLite `028` and `029` automatically on AppData `restaurant.db`), provision devices (note: `devices` enforces `UNIQUE(organization_id,branch_id,device_type)`, so multiple POS terminals in one branch require distinct `device_type` values unless a future additive migration relaxes that constraint), and perform final human click-through.
4. **Do not commit** `backups/*.sql` or `restaurant_erp_before_phase11a.sql`.

---

## R. DEF-11D — Final Pre-Hosting Readiness Audit & Deployment Package (2026-12-30)

### 1. Audit Scope & Companion Runbook

Read-only audit of Hostinger Business shared-hosting readiness, production config validation, build artifacts, secrets/backup hygiene, and working DB integrity — **zero source files, `.env` files, ACLs, or databases modified, and zero deployments executed**. Complete operational package written to [`docs/HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md`](./HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md).

### 2. Confirmed Ready Items (Verified in Source & Build Artifacts)

- **No VPS-only dependencies:** Zero Redis, WebSockets, `worker_threads`, `pm2`, or permanent background workers exist in `apps/api/src` or `apps/web/app`. Sync recovery runs via bounded REST requests, client polling (`8s` default), MySQL `GET_LOCK`, and scheduled CLI/HTTP cron.
- **Compiled build outputs present:** `apps/api/dist/apps/api/src/index.js`, `apps/api/dist/apps/api/src/sync/cron-sweep.js`, `apps/api/dist/apps/api/src/db/cli.js`, and `apps/web/.next/BUILD_ID` all exist (built cleanly in DEF-11C). Note: `apps/api/dist/index.js` is a stale top-level artifact; always launch `dist/apps/api/src/index.js`.
- **Fail-fast production config (`apps/api/src/http.ts`, `index.ts`, `db/mysql.ts`):** `NODE_ENV=production` rejects missing/wildcard/plain-HTTP web origins (keeping Tauri origins), rejects weak/placeholder `AUTH_ACCESS_SECRET` or `SYNC_CRON_SECRET` (`<32` chars), enforces bounded `trust proxy` (`true → 1`, integer `0..3`), and rejects `MYSQL_SSL=false` (enforcing `rejectUnauthorized: true` or explicit `MYSQL_SSL_CA_PATH`).
- **Secure session cookies (`apps/api/src/auth/routes.ts`):** `access_token` & `refresh_token` (`httpOnly: true`), `csrf_token` (`httpOnly: false`), all `secure: true; sameSite: 'none'`.
- **Offline RSA key loader (`apps/api/src/auth/offline-grant.ts`):** Enforces RSA `>=3072` bits; accepts `AUTH_OFFLINE_PRIVATE_KEY` (inline PEM) or `AUTH_OFFLINE_PRIVATE_KEY_PATH` (file outside webroot). Local key file presence confirmed (`exists: true`, contents never read).
- **Cron recovery (`apps/api/src/sync/cron-recovery.ts`, `cron-sweep.ts`):** Constant-time secret check, exhausted-row starvation fix, `GET_LOCK` + optimistic claim guards, bounded batch (`default 20`, `max 50`), CLI mode requires no HTTP secret.
- **Migration runner safety (`apps/api/src/db/migrate.ts`, `cli.ts`):** SHA-256 checksum validation, `schema_migration_attempts` partial-DDL block, preexisting-object collision check.
- **Strict Web/Desktop runtime independence:** Verified across DEF-01 through DEF-11C; neither client requires the other running or installed.

### 3. Hostinger Account-Dependent Items (Must Verify on Actual Hosting)

1. **Node.js version & `argon2` native binary:** `package.json` requires `node >= 22.13.0` (local `v24.14.1`, `pnpm@11.25.0`). Verify hPanel offers Node 22.13+/24.x and that `argon2` installs cleanly on Hostinger Linux x64 glibc.
2. **Passenger `PORT` handling (`apps/api/src/index.ts:23`, `http.ts:106`):** `validateProductionConfig` enforces numeric `PORT` `1..65535`. If Hostinger Passenger passes a Unix socket path or `'passenger'`, startup will fail until verified/adapted for that exact environment.
3. **Concurrent Node.js apps & `next start` monorepo layout:** `apps/web/next.config.ts` uses `turbopack.resolveAlias` pointing to `../../packages/business-logic/src/*.ts` at build time and does not use `output: 'standalone'`. Confirm whether the Hostinger Business plan runs both API and Web Node apps concurrently or if Web should be hosted separately.
4. **MySQL TLS & `TRIGGER` privilege:** Confirm Hostinger's production MySQL host supports verified TLS (`rejectUnauthorized: true`) or provides a CA bundle (`MYSQL_SSL_CA_PATH`), and that the migration user holds `TRIGGER` (needed for `stock_movements` immutability and schema triggers).
5. **Working directory (`cwd`) for CLI scripts:** `cli.js` resolves `../../database/mysql/migrations` relative to `cwd`, and `cron-sweep.js` loads `.env` from `cwd` — both **must** `cd` into `apps/api` before executing.
6. **Reverse-proxy hop count (`AUTH_TRUST_PROXY`):** Confirm exact hop count (`1..3`) behind Hostinger/Cloudflare TLS termination.
7. **Cron Node binary path & production SMTP:** Confirm exact Node binary path for the 5-minute Hostinger cron job and configure `SMTP_*` (password reset fails to deliver without it).
8. **Migration `028_discount_presets.sql` decision:** `database/mysql/migrations/` contains `001`–`028`; `cli.js mysql migrate` applies **all** unapplied files. Pin deployment artifact at `027` unless `028_discount_presets.sql` is explicitly approved.

### 4. Manual Hardware, Native Desktop & Git Safety Blockers

- **Git safety finding (CRITICAL pre-commit action):** `.gitignore` properly ignores `.env*`, `apps/api/secrets/`, `*.pem`, `*.key`, `*.db`, `*.sqlite`, and `apps/api/data/`, and `git ls-files` confirms zero backups/secrets are tracked today. **However, `backups/` (`restaurant_erp_pre_026_20261229_123800.sql`, `restaurant_erp_pre_027_20261229_165122.sql`, `restaurant_appdata_pre_027_20261229_123800.db`) and `restaurant_erp_before_phase11a.sql` are NOT listed in `.gitignore`** (currently untracked in `git status`). Add `/backups/` and `/*.sql` to `.gitignore` or move dumps outside the repo before running `git add`.
- **Manual checklists prepared** in [`docs/HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md`](./HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md) §9 and [`docs/HARDWARE-PRINTING-ACCEPTANCE.md`](./HARDWARE-PRINTING-ACCEPTANCE.md):
  1. Native Tauri Desktop GUI click-through (login, checkout, void/refund, management nav).
  2. Live provisioned Desktop sync on actual AppData (`devices` `UNIQUE(organization_id,branch_id,device_type)` constraint applies when provisioning >1 terminal per branch).
  3. Physical 58mm & 80mm thermal printer output, single-item kitchen tickets, invoices, and reprints.
  4. Printer unavailable, disconnect, and retry behavior.
- **Local config metadata (values never read or printed):** `apps/api/.env` present (`NODE_ENV` unset, `SYNC_CRON_SECRET` unset, `MYSQL_SSL=false`, `AUTH_TRUST_PROXY=false`, `127.0.0.1:3000` omitted from `CORS_ORIGIN`, `SMTP_PASSWORD` unset), `apps/web/.env.local` absent, `apps/desktop/.env.local` present, `apps/api/secrets/offline-private.pem` present.

### 5. Working Database & Safety Audit (Read-Only)

- **Working `restaurant_erp` baseline confirmed unchanged:** `migrations=27` (`027_web_invoice_print_attempts.sql`, checksum `2650a466ab848ebe6480206f7e5862c6e539153ea8efc0d94c171f91c2087690`), `dirtyMigrationAttempts=0`, `orders=19`, `total_minor=3203000`, `order_items=45`, `order_payments=16`, `customer_invoices=16`, `invoice_print_jobs=0`, `invoice_print_attempts=0`, `kitchen_print_jobs=6`, `stock_movements=143`, `sync_events=32`, `sync_inbox=0`, `sync_errors=0`, `expenses=1`, `inv_val=20187178`, both `stock_movements` immutability triggers intact.
- **Temporary databases:** `SHOW DATABASES` confirmed **`tempDbs: []`** (zero leftover `def11*`, `restaurant_e2e*`, `restaurant_test*`, or `verify_*` DBs).
- **Backup files on disk (untracked, untouched):** `backups/restaurant_erp_pre_026_20261229_123800.sql` (`695,175` B), `backups/restaurant_erp_pre_027_20261229_165122.sql` (`711,508` B), `backups/restaurant_appdata_pre_027_20261229_123800.db` (`1,851,392` B), `restaurant_erp_before_phase11a.sql` (`702,185` B).
- **Safeguards preserved:** DEF-01 through DEF-11C intact; `.env`, secrets, SSL, ACLs, and working DB untouched; MySQL `028_discount_presets.sql` **not** applied; **not** deployed to Hostinger.

### 6. Deployment & Rollback Summary

Exact copy-paste procedures (placeholder env vars, Node/pnpm build, least-privilege MySQL grants, `mysqldump --single-transaction --routines --triggers --events` + SHA-256 + temp-DB restore test, atomic symlink switch + Passenger restart, rollback for app & DB, 5-minute CLI/HTTPS cron, and post-deploy `curl`/cookie verification) are documented in [`docs/HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md`](./HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md) §§2–8.

### 7. Readiness Score (Unchanged — Documentation & Audit Phase)

> **Weighted Readiness Score (same 36 Section B items: `PASS = 100`, `PARTIAL = 50`, else `0`, `/ 3,600`):**
>
> - **`PASS`: `26`** = `2,600` · **`PARTIAL`: `6`** (#3, #18, #21, #29, #33, #34) = `300` · **`FAIL`: `0`** · **`BLOCKED`: `4`** (#26, #27, #28, #30) · **`NOT IMPLEMENTED`: `0`**
> - **Score = `2,900 / 3,600 = 80.6%` strict pre-hosting acceptance readiness** (`32 / 36 = 88.9%` passing or partial, **`0 FAIL`**, **`0 NOT IMPLEMENTED`**). No score increase is claimed until real Hostinger, native Desktop, AppData sync, and thermal hardware checks run.

### 8. Final GO / NO-GO Recommendation

- **Production Launch (Live Paying Customers): `NO-GO`**
  - Reasons: Hostinger Business runtime/TLS/Passenger/cron behavior is unverified (#30), production secrets & `SYNC_CRON_SECRET` & SMTP are not yet provisioned, `.gitignore` does not yet exclude `backups/` and `/*.sql`, and real-device acceptance (native Tauri GUI #26, live provisioned AppData sync #29, physical 58mm/80mm printer output #28) has not been executed.
- **Hostinger Staging / Isolated Pilot Deployment: `CONDITIONAL GO`**
  - Ready to proceed to staging **once you explicitly authorize deployment** and complete: (1) protecting/moving `backups/` and `restaurant_erp_before_phase11a.sql` out of Git staging, (2) confirming Node `>=22.13.0`, Passenger `PORT` format, MySQL TLS/CA, and `TRIGGER` privileges in hPanel, (3) provisioning fresh production secrets + 3072-bit+ RSA key outside webroot, and (4) deciding whether staging pins at migration `027` or approves `028_discount_presets.sql`.

**Stopped before deployment — awaiting explicit authorization.**

---

## S. DEF-11E — Repository Backup Protection (2026-12-30)

### 1. Changes Made

- **[`.gitignore`](../.gitignore)** (lines 34–35): Added `/backups/` and `/*.sql` under `# Local databases, runtime data & backups`. All existing ignore rules (`.env*`, `!.env.example`, `apps/api/secrets/`, `*.pem`, `*.key`, `apps/api/data/`, `*.db*`, `*.sqlite*`, `*.bak`, etc.) were preserved verbatim.
- No backup files were deleted, moved, renamed, or modified. No files were staged, committed, or pushed. No source code, migrations, `.env`, secrets, SSL, ACLs, or database records were modified. No deployment was started.

### 2. Verification Commands & Results

- **Tracked-file audit (`git ls-files '*.sql' '*.bak' '*.dump' '*.db' '*.sqlite*' '*.pem' '*.key' '*backup*' '.env*' '**/.env*'`):**
  - **Zero** backups, database dumps, `.db`/`.sqlite`, `.bak`, `.pem`/`.key`, or secret `.env` files are tracked in Git.
  - Only intentional templates (`apps/api/.env.example`, `apps/desktop/.env.example`, `apps/web/.env.example`) and committed migrations (`database/mysql/migrations/001`–`024`, `database/sqlite/migrations/001`–`025`) are tracked. No remediation of tracked history is required.
- **`git check-ignore -v` (all ignored, exit `0`):**
  - `.gitignore:34:/backups/` → `backups/`, `backups/restaurant_erp_pre_026_20261229_123800.sql`, `backups/restaurant_erp_pre_027_20261229_165122.sql`, `backups/restaurant_appdata_pre_027_20261229_123800.db`
  - `.gitignore:35:/*.sql` → `restaurant_erp_before_phase11a.sql`
  - `.gitignore:3:.pnpm-store/` → `.pnpm-store/v11/index.db`
  - `.gitignore:36:apps/api/data/` → `apps/api/data/backups/restaurant.db.before-018-recovery-20261212.bak`, `apps/api/data/restaurant.db`
  - `.gitignore:24:*.env` / `:23:.env.*` / `:27:apps/api/secrets/` → `apps/api/.env`, `apps/web/.env.local`, `apps/desktop/.env.local`, `apps/api/secrets/offline-private.pem`
- **`git check-ignore -v` on trackable files (exit `1`, zero matches):**
  - Verified migrations `database/mysql/migrations/{001,025,026,027,028}_*.sql` and `database/sqlite/migrations/{028,029}_*.sql`, source files (`apps/api/src/index.ts`, `apps/web/app/login/page.tsx`, `apps/desktop/src/pos/PosApp.tsx`), `.env.example` files, and docs (`PRE-HOSTING-END-TO-END-TEST-REPORT.md`, `HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md`) all remain trackable.
- **`git status -s` filter (`backup|\.sql|\.env|secrets`):** `backups/` and `restaurant_erp_before_phase11a.sql` no longer appear as untracked; only `.env.example` modifications and pending migration files `025`–`029` appear.
- **Full repository stray-file scan** (excluding `node_modules`, `.git`, `dist`, `.next*`, `target`, `database/*/migrations`): found `7` files total — all `7` confirmed ignored above.
- **Repository safety check (`pnpm.cmd run test:env-safety`):** **`7/7` PASS** (exit `0`).

### 3. Remaining Blockers

The DEF-11D **Git safety warning is resolved**. All other blockers from Section R remain unchanged (`80.6%` weighted readiness score unchanged; **`NO-GO` for direct production launch**, **`CONDITIONAL GO` for Hostinger staging** once authorized):

1. Hostinger Business account checks (Node.js `>=22.13.0`, `argon2`, Passenger `PORT` format, concurrent API/Web Node apps, MySQL verified TLS/CA & `TRIGGER` privileges, `AUTH_TRUST_PROXY` hop count, cron binary path, production `SMTP_*`, and staging decision on MySQL `028_discount_presets.sql`).
2. Manual real-device checks: native Tauri Desktop GUI, live provisioned AppData sync, and physical 58mm/80mm thermal printer output (`docs/HARDWARE-PRINTING-ACCEPTANCE.md`).

**Stopped after verification — no Hostinger deployment started.**

---

## T. DEF-11F — Hostinger Business Account Compatibility Assessment (2026-12-30)

### 1. Scope & Evidence Boundaries

Read-only compatibility assessment against Hostinger Business shared hosting using local build/config inspection plus public Hostinger documentation (`hostinger.com`). **No access to the user's Hostinger hPanel account exists**, so zero items are claimed as `VERIFIED FROM HOSTINGER ACCOUNT`. No deployment, upload, DNS change, service creation, `.env`/secret/key/SSL/ACL/database change, migration, or Git staging/commit/push occurred.

### 2. Local Compiled Artifacts Verified (Timestamps UTC)

| Artifact                                                       | Exists | Size / Timestamp                                                     | Deployment Role                                                                         |
| -------------------------------------------------------------- | :----: | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `apps/api/dist/apps/api/src/index.js`                          |  Yes   | `2,185` B · `2026-12-29T19:14:22Z`                                   | **API entrypoint** (`cwd = apps/api`)                                                   |
| `apps/api/dist/apps/api/src/sync/cron-sweep.js`                |  Yes   | `1,393` B · `2026-12-29T19:14:22Z`                                   | **Cron sweeper entrypoint** (`cwd = apps/api`, or `--env-file=<path>`)                  |
| `apps/api/dist/apps/api/src/db/cli.js`                         |  Yes   | `2,067` B · `2026-12-29T19:14:22Z`                                   | **Migration CLI entrypoint** (`cwd = apps/api` required to locate `../../database/...`) |
| `apps/api/dist/packages/{business-logic,validation,types}/src` |  Yes   | `1.48 MB` total `apps/api/dist`                                      | Compiled workspace dependencies referenced by ESM imports                               |
| `apps/api/dist/index.js`                                       |  Yes   | `473` B · `2026-12-11T02:52:11Z`                                     | **Stale leftover — never run**                                                          |
| `apps/web/.next/BUILD_ID`                                      |  Yes   | `187.85 MB` total `.next` (`2026-12-29T19:13:58Z`)                   | Next.js `next start` production output (includes build cache)                           |
| `apps/desktop/dist/index.html`                                 |  Yes   | `399` B · `2026-12-29T19:14:25Z`                                     | Desktop WebView bundle (independent of Hostinger Web hosting)                           |
| `apps/api/node_modules/argon2/prebuilds/`                      |  Yes   | `linux-x64`, `linux-arm64`, `linux-arm`, `win32-x64`, `darwin-arm64` | Native prebuilds bundled in `argon2@0.45.2`                                             |

### 3. Hostinger hPanel Verification Matrix (10 Account-Dependent Items)

> **Public Hostinger docs context (NOT account verification):** Hostinger's published Business Web Hosting docs describe Node.js `18/20/22/24`, Passenger-managed Express/Next.js apps, `120` total processes/threads (`NPROC`), `60` entry processes, `120 s` request timeout, no inbound WebSockets or persistent daemon workers, unlimited cron jobs (30-min cap, `/opt/alt/alt-nodejs<ver>/root/bin/node`), server-hostname MySQL SSL/TLS, and granular hPanel database `TRIGGER` privileges. Verify **every** item below in your own hPanel before deploying.

|   # | Check Item                                    | Local Project Status                                                                                                                                                                                     | Hostinger Account Status | Required User Action in hPanel / SSH                                                                                                                                                                                                                                                                |
| --: | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | Node.js version `>= 22.13.0`                  | **VERIFIED FROM LOCAL PROJECT** (`package.json` `>=22.13.0`, tested on `v24.14.1`)                                                                                                                       | **USER ACTION REQUIRED** | In hPanel → Node.js Web App selector, confirm Node `22.x` (`>=22.13.0`) or `24.x` is offered and selected for both API and cron (`node -v`).                                                                                                                                                        |
|   2 | Native `argon2` Linux compatibility           | **VERIFIED FROM LOCAL PROJECT** (`linux-x64` prebuild present in `argon2@0.45.2`)                                                                                                                        | **USER ACTION REQUIRED** | After staging install, run `node -e "import('argon2').then(a=>a.hash('probe').then(()=>console.log('OK')))"` on Hostinger Linux to confirm glibc/ABI load.                                                                                                                                          |
|   3 | Passenger startup & numeric `PORT`            | **VERIFIED FROM LOCAL PROJECT** ([`http.ts`](../apps/api/src/http.ts) rejects non-integer `PORT` outside `1..65535`)                                                                                     | **USER ACTION REQUIRED** | Verify whether Hostinger's Node runtime supplies a numeric `PORT` or a Unix socket path (e.g. `'passenger'`). If non-numeric, report exact value so startup code can be safely adapted before deployment.                                                                                           |
|   4 | Two concurrent Node apps (API + Web)          | **VERIFIED FROM LOCAL PROJECT** (separate `apps/api` and `apps/web` apps; independent runtime)                                                                                                           | **USER ACTION REQUIRED** | Confirm hPanel allows running both `api.<domain>` and `app.<domain>` simultaneously as two Node.js apps within your plan's `NPROC` budget (public docs cite `120` threads total; a Next.js app alone can consume ~`10–11` threads; `www`+apex count separately).                                    |
|   5 | Next.js `next start` & build artifacts        | **VERIFIED FROM LOCAL PROJECT** (`apps/web/.next` built cleanly; not `output: 'standalone'`; `next.config.ts` aliases `../../packages/business-logic/src/*.ts` at build time)                            | **USER ACTION REQUIRED** | Confirm hPanel supports Next.js monorepo build (with `packages/business-logic/src/` present) or uploading prebuilt `.next` + `node_modules` + `next.config.ts`, and supports `next start` memory/disk usage (`187.85 MB` `.next`).                                                                  |
|   6 | MySQL TLS / CA bundle & `TRIGGER` privilege   | **VERIFIED FROM LOCAL PROJECT** (`NODE_ENV=production` rejects `MYSQL_SSL=false`; requires `rejectUnauthorized: true` or `MYSQL_SSL_CA_PATH`; migrations use triggers incl. `025`)                       | **USER ACTION REQUIRED** | Confirm Hostinger MySQL hostname accepts verified TLS from Node `mysql2` (record whether a CA bundle is required — never use `rejectUnauthorized: false`) and confirm hPanel → Databases → Advanced Privileges grants `TRIGGER` to the migration user (separate from least-privilege runtime user). |
|   7 | `AUTH_TRUST_PROXY` hop count                  | **VERIFIED FROM LOCAL PROJECT** (`true` maps to `1` hop; accepts integer `0..3`, never unbounded `true`)                                                                                                 | **USER ACTION REQUIRED** | Confirm proxy chain in front of API (Hostinger Passenger/LiteSpeed alone = typically `1`; Cloudflare + Hostinger = typically `2`). Verify `req.ip` and rate-limit behavior on staging.                                                                                                              |
|   8 | Cron availability, 5-min schedule & Node path | **VERIFIED FROM LOCAL PROJECT** (`dist/apps/api/src/sync/cron-sweep.js` exists, bounded `limit=20`, `GET_LOCK`, no `tsx`)                                                                                | **USER ACTION REQUIRED** | Confirm hPanel Cron Jobs allows `*/5 * * * *`, note the exact absolute Node path (e.g. `/opt/alt/alt-nodejs22/root/bin/node`), and confirm whether `--env-file=<hpanel-env-path>` is required instead of `cwd = apps/api` `.env`.                                                                   |
|   9 | SMTP credentials & connectivity               | **VERIFIED FROM LOCAL PROJECT** (`apps/api/src/auth/routes.ts` requires `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` for password reset; port `587` default, `SMTP_SECURE==='true'` for `465`) | **USER ACTION REQUIRED** | Provision production SMTP mailbox/relay (do not share credentials here) and confirm Hostinger allows outbound SMTP on port `587`/`465` for password-reset emails.                                                                                                                                   |
|  10 | Storage, RAM, `NPROC` & timeout limits        | **VERIFIED FROM LOCAL PROJECT** (API `dist` `1.48 MB`, Web `.next` `187.85 MB`, `MYSQL_CONNECTION_LIMIT=5` recommended, bounded REST requests, no WebSockets/daemons)                                    | **USER ACTION REQUIRED** | Check hPanel Resources (RAM, disk/inodes, `NPROC`, entry processes, `120 s` request timeout) against API + Web + `pnpm` workspace `node_modules` + cron sweep + backup storage. Avoid storing runtime user uploads inside redeployed app folders.                                                   |

### 4. Exact Compatibility Constraints Retained (Cross-Ref [`HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md`](./HOSTINGER-DEPLOYMENT-AND-ROLLBACK.md))

- **API entrypoint:** `apps/api/dist/apps/api/src/index.js` (`cwd = apps/api`; ignore stale `apps/api/dist/index.js`).
- **Cron entrypoint:** `apps/api/dist/apps/api/src/sync/cron-sweep.js` (`cwd = apps/api`, or explicit `--env-file=<path>`).
- **Migration CLI entrypoint:** `apps/api/dist/apps/api/src/db/cli.js` (`cwd = apps/api` mandatory).
- **Separate API & Web deployment:** Independent apps (`api.<domain>` + `app.<domain>`); Desktop POS connects only to HTTPS `api.<domain>` and requires zero Web runtime.
- **Migration `028_discount_presets.sql`:** Must remain **unapplied** on working `restaurant_erp` (and excluded from staging/prod until explicitly approved). Note `cli.js mysql migrate` runs every unapplied `.sql` file in `database/mysql/migrations/`.
- **Exact unknowns blocking final compatibility sign-off:** Actual hPanel Node version & `PORT` format, `argon2` Linux load test, concurrent API+Web `NPROC` headroom, MySQL `rejectUnauthorized: true` TLS handshake & CA requirement, `TRIGGER` grant confirmation, proxy hop count, exact cron Node binary/env path, outbound SMTP port reachability, and disk/inode quota for `node_modules` + `.next` + backups.

### 5. Compatibility Verdict & Readiness Score

- **Verdict:** **ARCHITECTURE COMPATIBLE (per local code & public Hostinger docs); ACCOUNT COMPATIBILITY NOT YET VERIFIED (`USER ACTION REQUIRED` on all 10 hPanel checks).**
  - Nothing in the project uses VPS-only features (no WebSockets, Redis, `worker_threads`, `pm2`, or persistent daemons).
  - The **two highest-risk account checks** to verify first are: **(a)** Passenger `PORT` format (numeric vs socket path) and **(b)** production MySQL TLS (`rejectUnauthorized: true` with `MYSQL_HOST` / `MYSQL_SSL_CA_PATH`, since `MYSQL_SSL=false` is intentionally blocked in production).
  - **Production Launch:** remains **`NO-GO`**; **Staging Pilot:** remains **`CONDITIONAL GO`** once hPanel checks 1–10 are confirmed and deployment is authorized.
- **Readiness Score:** **Unchanged at `80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`) — no increase is claimed because no Hostinger account verification was executed.

### 6. Next User Actions (No Secrets Needed in Chat)

Reply with non-sensitive confirmation of items 1–10 from hPanel (Node version selected, whether `PORT` is numeric or socket path, whether two Node apps are available, whether MySQL host supports verified TLS / needs a CA file, whether `TRIGGER` can be enabled, exact `AUTH_TRUST_PROXY` hop count, cron Node binary path & interval, whether outbound SMTP `587`/`465` is allowed, and available RAM/disk/inodes), plus whether to keep staging pinned at migration **`027`** or approve **`028_discount_presets.sql`**.

**Stopped after assessment — awaiting explicit deployment authorization.**

---

## U. DEF-11G — Brave Hostinger Account Verification (2026-12-30)

### 1. Browser Access Progression

- **External Brave browser:** Not accessible via available tools (no OS-level Computer Use / external-browser attachment; zero Brave profile files, cookies, or tokens read).
- **Visible built-in browser (`https://hpanel.hostinger.com`, `https://auth.hostinger.com`, `blocked_origins: none`):** User personally completed Cloudflare verification, Hostinger login, and 2FA. Read-only hPanel inspection completed across Hosting Plan, Resources Usage, Web Apps, Deployments, Environment variables, SSH Access, Cron Jobs, Databases & Privileges, PHP Info, and Emails. **Zero settings, apps, databases, privileges, cron jobs, SSH toggles, DNS, SSL, or emails were created, saved, or modified.** Complete redacted report: [`docs/HOSTINGER-ACCOUNT-VERIFICATION-REPORT.md`](./HOSTINGER-ACCOUNT-VERIFICATION-REPORT.md).

### 2. Confirmed hPanel Evidence (Key Findings)

- **Plan & resources (`Business Web Hosting`, Frankfurt):** Disk `1.39 GB / 50 GB` (`3%`), Inodes `57,377 / 600,000` (`10%`), RAM `3,072 MB` (peak `62 MB`), `2` CPU cores (peak `7%`), Max Processes (`NPROC`) `120` (peak `3`), PHP Workers `60`, `50` websites allowed (`3` used: `1` Node.js Web App, `1` WordPress, `1` PHP/HTML), Bandwidth `Unlimited`.
- **Node.js & frameworks:** `24.x, 22.x, 20.x, 18.x` supported (existing app runs `22.x`); `npm`, `yarn`, `pnpm`, `bun` supported; both **`Express`** and **`Next.js`** listed as supported; adding a **second concurrent Node.js app** is permitted within the 50-site / 120-process pool.
- **Passenger / `PORT`:** Existing Web App defines numeric **`PORT=5000`** (compatible with `http.ts`). Underlying OS (`PHP Info`): CloudLinux `el9.x86_64` with LiteSpeed. Post-deploy entrypoint editor not exposed in UI — verify monorepo Git setup on staging.
- **SSH Access:** Available (port `65002`), currently **`Inactive`**.
- **Cron Jobs:** `Node.js` and `Custom` job types available; minimum interval `Every minute (*)`; **`Every 5 minutes (*/5)`** explicitly supported. Pre-filled Node path hint: `/opt/alt/alt-nodejs22/root/bin/node --env-file=/home/<user>/domains/<domain>/hbuilds/config/.env /home/<user>/domains/<domain>/hbuilds/current/nodejs/`.
- **Database & `TRIGGER`:** **`TRIGGER` is explicitly selectable** under `Choose privileges → Advanced` (20 granular privileges total). **Critical findings:** (1) Presence of MariaDB-specific privileges (`DELETE HISTORY`, `SHOW CREATE ROUTINE`) indicates **Hostinger's DB is likely MariaDB, not MySQL 8.4** — verify exact `SELECT VERSION()` before migrating! (2) App DB connects to `127.0.0.1:3306` (remote host `<host>.hstgr.io:3306`, `Off`); **no SSL/TLS toggle or CA certificate download is shown in hPanel** — verify `rejectUnauthorized: true` TLS handshake during staging.
- **SMTP:** Hostinger Email documents **`smtp.hostinger.com` port `465` (`TLS/SSL` → `SMTP_SECURE=true`)**, not `587`. Current plan is **`Starter Business Email Free Trial`** (`1/5` mailboxes, `Auto-renewal: Off`).

### 3. Still Requiring SSH / Staging Runtime Proof

- Exact DB engine/version (`SELECT VERSION()`, MariaDB vs MySQL 8.4 SQL/JSON/trigger compatibility).
- Verified MySQL TLS handshake (`rejectUnauthorized: true`) on `127.0.0.1:3306` vs `<host>.hstgr.io:3306`.
- Exact Node patch (`>= 22.13.0`), `pnpm` availability, Linux `argon2` load test, monorepo `Deploy from Git` root/build/start configuration, `next start` RAM/`NPROC` footprint, Node HTTP timeout, and live SMTP `465` send test.

### 4. Verdicts & Readiness Score

- **Staging Verdict:** **`CONDITIONAL GO`** (account plan & core hPanel capabilities verified; resolve `SELECT VERSION()` MariaDB check and TLS handshake on staging before traffic).
- **Production Verdict:** **`NO-GO`** (requires staging runtime proof + production secrets/RSA/permanent SMTP + native Tauri GUI check + live AppData sync + physical 58mm/80mm thermal printer sign-off).
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`) — `#30` stays `BLOCKED` until actual staging deployment & runtime checks pass.
- **Preserved constraints:** API `dist/apps/api/src/index.js`, cron `dist/apps/api/src/sync/cron-sweep.js`, migration CLI `cwd = apps/api`, strict production MySQL TLS, `028_discount_presets.sql` unapplied, Web/Desktop independence intact.

**Stopped after read-only hPanel verification — no deployment, staging, `.env`, DB, or Git changes performed.**

---

## V. DEF-11H — Hostinger Database Engine & Migration Compatibility Audit (2026-12-30)

### 1. Live Engine & SQL Mode (`VERIFIED` via read-only phpMyAdmin query)

Executed strictly `SELECT VERSION() AS database_version, @@version_comment AS version_comment, @@sql_mode AS sql_mode;` in Hostinger phpMyAdmin (`5.2.2`, `127.0.0.1:3306`; hostnames/DB/user redacted). Full matrix written to [`docs/HOSTINGER-DATABASE-COMPATIBILITY-REPORT.md`](./HOSTINGER-DATABASE-COMPATIBILITY-REPORT.md).

- **`database_version`:** **`12.3.4-MariaDB-log`**
- **`version_comment`:** **`MariaDB Server`**
- **`sql_mode`:** **`NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`** _(non-strict — `STRICT_TRANS_TABLES` / `STRICT_ALL_TABLES` absent!)_
- **Passive SSL status:** Not displayed on Hostinger's phpMyAdmin `5.2.2` Home screen.
- **Comparison:** Local `restaurant_erp` runs Oracle MySQL `8.4.7` (strict mode); Hostinger runs MariaDB `12.3.4` with binary logging (`-log`) and non-strict mode.

### 2. Static Migration Audit (`001`–`027`) & TLS Findings

- **`INCOMPATIBLE` — `010_sync_materialization_states.sql:3`:** Uses MySQL 8.0.16+-only `ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status;`. MariaDB requires `DROP CONSTRAINT chk_sync_inbox_status;` (do **not** edit `010` in place, as it would break `restaurant_erp`'s recorded SHA-256 checksum).
- **`INCOMPATIBLE` (risk) — Non-strict `sql_mode`:** Global Hostinger `sql_mode` lacks `STRICT_TRANS_TABLES` / `STRICT_ALL_TABLES`, risking silent truncation or coercion unless strict session mode is enforced or tested.
- **`REQUIRES STAGING TEST`:** `019_web_pos_checkout.sql:4` (`DROP FOREIGN KEY orders_ibfk_2`), `001`/`025` triggers under `-log` binlog (`log_bin_trust_function_creators`), `JSON_UNQUOTE(JSON_EXTRACT(...))` behavior on MariaDB `null`s, `GET_LOCK` concurrency, and **strict TLS handshake** (`rejectUnauthorized: true` against `127.0.0.1:3306` / `<host>.hstgr.io:3306`; no TLS toggle or CA file in hPanel).
- **`COMPATIBLE` (0 blockers found):** Zero `utf8mb4_0900_ai_ci`, zero `->`/`->>`, zero `JSON_TABLE`/`JSON_OVERLAPS`/`JSON_VALUE`, zero `INSERT ... VALUES (...) AS alias`, zero stored procedures/functions/events/`DELIMITER`, zero `SKIP LOCKED`/`NOWAIT`, `CHECK` constraints (MariaDB `10.2.1+`), `STORED` generated column in `008`, `AUTO_INCREMENT UNIQUE` in `009`, `DECIMAL(20,6)`/`DATETIME(3)`/`VARCHAR(191)`.

### 3. Verdicts

- **Database Engine Compatibility:** **`INCOMPATIBLE` (unmodified) / `CONDITIONAL`** — `12.3.4-MariaDB-log` ≠ Oracle MySQL `8.4.7`.
- **Migration Compatibility (`001`–`027`):** **`INCOMPATIBLE`** until `010`'s `DROP CHECK` is resolved safely for MariaDB without breaking MySQL `8.4.7` checksums.
- **TLS Compatibility:** **`REQUIRES STAGING TEST`** (high risk on `127.0.0.1:3306`; `MYSQL_SSL=false` remains forbidden in production).
- **Isolated Staging Verdict:** **`NO-GO` for running unmodified `001`–`027` on Hostinger**; **`CONDITIONAL GO`** once `010`'s MariaDB compatibility, strict `sql_mode`, trigger binlog test, and TLS/CA strategy are resolved. Migration `028_discount_presets.sql` remains **unapplied**.
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`).

**Stopped after read-only audit — no deployment or database modifications performed.**

---

## W. DEF-11I — MySQL 8.4 / MariaDB 12.3 Dual-Compatibility Strategy (2026-12-30)

### 1. Plan Summary & Empirical MariaDB `11.4.9` Probe

Full architecture, compatibility matrix, strict `sql_mode` design, trigger/binlog analysis, TLS decision tree, and dual-engine test plan written to [`docs/DUAL-DATABASE-COMPATIBILITY-PLAN.md`](./DUAL-DATABASE-COMPATIBILITY-PLAN.md). **Design & read-only probe only — zero code, migration files, checksums, `.env`, secrets, TLS, ACLs, `restaurant_erp`, or Hostinger settings modified.**

Tested against the **already-running local `wampmariadb64` (`11.4.9-MariaDB`, port `3307`, `log_bin=0`, `have_ssl=DISABLED`)** using a disposable temp database (dropped on exit):

- **Unmodified `001`–`009`:** **PASS (`9/9`)**.
- **Unmodified `010_sync_materialization_states.sql` stmt 1:** **FAIL** — `ER_PARSE_ERROR (1064)` near `'CHECK chk_sync_inbox_status'`.
- **Adapted `001`–`027` (single rewrite `DROP CHECK` → `DROP CONSTRAINT` on `010` stmt 1 in memory):** **PASS (`27/27`, `adaptedFail: null`)**.
- **Verified on MariaDB `11.4.9`:** `019` `DROP FOREIGN KEY orders_ibfk_2` (`ordersHasFkDevice: true`), `001`/`025` immutability triggers (`log_bin=0`), `JSON_UNQUOTE(JSON_EXTRACT(...))` + `NULLIF(..., 'null')` matches MySQL `8.4`, `GET_LOCK`/`RELEASE_LOCK` (`1`/`1`), session strict `sql_mode` rejects invalid date (`true`).

### 2. Recommended Architecture (Option C)

- **Reject Option A (additive `029_...`):** Fails fresh MariaDB installs because `010` crashes before `029` runs.
- **Reject Option B (separate MariaDB migration directory):** Duplicates `27+` files and invites schema drift.
- **Adopt Option C (narrow allowlisted engine adapter in `migrate.ts`):** Detect MariaDB via `SELECT VERSION()` and rewrite **only** `010_sync_materialization_states.sql` stmt 1 (`DROP CHECK` → `DROP CONSTRAINT`) at execution time while keeping `010` byte-for-byte immutable and recording the canonical file SHA-256 checksum. Future migrations (`029+`) use dual-compatible `DROP CONSTRAINT` directly.
- **Session strict `sql_mode`:** Enforce `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION` per connection on MariaDB (omit `NO_AUTO_CREATE_USER` on MySQL `8.4`) — never change global Hostinger settings.
- **Triggers & binlog (`-log`):** MariaDB `12.3` raises `ERROR 1419` on `CREATE TRIGGER` if `log_bin=1` and `log_bin_trust_function_creators=0` without `SUPER`. Confirm via Hostinger Support or disposable staging check.
- **TLS:** Keep `rejectUnauthorized: true` mandatory in `mysql.ts`; probe `127.0.0.1:3306` and `<host>.hstgr.io:3306` (or CA bundle). If Hostinger shared MariaDB lacks verifiable TLS, move the database to a managed TLS-capable MySQL `8.4` service rather than disabling TLS.

### 3. Verdicts & Readiness Score

- **Local implementation of Option C + session strict `sql_mode` + dual-engine tests:** **`GO`** (pending authorization).
- **Hostinger MariaDB staging deployment today:** **`NO-GO`** until Option C is implemented and Hostinger confirms `CREATE TRIGGER` under `-log` binlog and verified TLS (`rejectUnauthorized: true`).
- **Production launch:** **`NO-GO`**. Migration `028_discount_presets.sql` remains **unapplied**.
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`).

**Stopped after producing the plan — zero implementation or deployment performed.**

---

## X. DEF-11J — Option C Dual-Engine Migration Compatibility Implementation (2026-12-30)

### 1. Summary & Files Changed

Full implementation details and verification output are recorded in [`docs/DEF-11J-IMPLEMENTATION-REPORT.md`](./DEF-11J-IMPLEMENTATION-REPORT.md).

- **Added:** `apps/api/src/db/mysql-engine.ts` (`detectMysqlEngine`, `MYSQL_STRICT_SQL_MODE`, `MARIADB_STRICT_SQL_MODE`, `queryMysqlEngine`, `ensureStrictSqlMode`, allowlisted `adaptMysqlMigrationStatements`) and `apps/api/src/db/dual-engine.mysql.test.ts`.
- **Modified:** `apps/api/src/db/mysql-sql.ts` (exported `stripLeadingComments`), `apps/api/src/db/mysql.ts` (added `attachStrictSqlMode` and `createMysqlPool`; TLS logic unchanged), `apps/api/src/db/migrate.ts` (engine detection, Option C adapter before `schema_migration_attempts`, strict `SESSION sql_mode` before DDL, canonical SHA-256 checksums), `apps/api/src/db/mysql-migrate.test.ts`, and `apps/api/package.json`.
- **Unchanged by rule:** `database/mysql/migrations/*` (`010` untouched, `028_discount_presets.sql` unapplied), working `restaurant_erp`, Desktop AppData SQLite, `.env`, secrets, TLS validation, ACLs, and Hostinger settings.

### 2. Exact Adapter & Session Ordering

- **Engine detection:** Strictly from `SELECT VERSION() AS version`; fails closed (`MysqlEngineDetectionError`) on empty, non-string, bare ambiguous versions (`11.4.9`, `12.3.4`), conflicting markers, or unsupported forks. Never infers from hostname or config.
- **Option C allowlist (`mariadb-010-drop-check-to-constraint`):** MariaDB-only, `010_sync_materialization_states.sql` statement index `0` (`ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status` → `DROP CONSTRAINT`), exact match after stripping leading comments, fail-closed on drift before recording any attempt row. Oracle MySQL `8.4` executes verbatim original SQL.
- **Session strict `sql_mode`:** MariaDB `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`; Oracle MySQL `8.4` omits `NO_AUTO_CREATE_USER`. `attachStrictSqlMode` initializes every new physical connection via `corePool.getConnection` (destroying on failure/ambiguity) before `pool.query`, `pool.execute`, `getConnection`, transactions, or migrations run; reused connections retain strict mode without extra round trips; `migrateMysql` also enforces `SET SESSION sql_mode = ?` on raw pools. `@@GLOBAL.sql_mode` is never altered.
- **Checksum proof:** `010_sync_materialization_states.sql` canonical SHA-256 `b372c0457b40bf22b0cec1b041b7ecc99441f687f2e6d9c3af1a50a3fe542dd4` verified identical across working `restaurant_erp` (`db:mysql:status`: `27/27`), disposable MySQL `8.4.7`, and disposable MariaDB `11.4.9`.

### 3. Verification Results

- **Live dual-engine suite (`dual-engine.mysql.test.ts`, migrations `001`–`027` only, `028` excluded):**
  - Oracle MySQL `8.4.7` (`:3306`): **PASS (`1/1`, `14.01s`, `0` leftover temp DBs)**.
  - MariaDB `11.4.9-MariaDB` (`:3307`): **PASS (`1/1`, `6.75s`, `0` leftover temp DBs)**.
  - Verified: canonical checksums, raw `DROP CHECK` `ER_PARSE_ERROR (1064)` on MariaDB, adapter log (`1` MariaDB / `0` MySQL), strict mode across pool/execute/new/reused/transaction/migration connections, bad-date/oversized-string/overflow-decimal/negative-qty rejections, `001` & `025` triggers, `019` FK (`fk_orders_pos_device`), JSON `NULLIF` & invalid JSON rejection, `GET_LOCK`/`RELEASE_LOCK`, `checkoutWebPos` WAC/idempotency/shortage rollback, and sync materialization dependency/concurrency/conflict rollback.
- **API tests:** `131` total (`127 pass`, `0 fail`, `4 skipped` opt-in MySQL/MariaDB suites); targeted post-TS-fix DB rerun `18 pass / 0 fail`.
- **Workspace gates:** `test:env-safety` (`7/7`), `db:mysql:status` (`27/27`), `typecheck` (fixed `TS7006` callback overloads in `mysql.ts`; `apps/api` re-run pass), `build` (`apps/web`, packages, `apps/api`, `apps/desktop` all pass), `eslint .` (`exit 0`), `prettier --check .` (`exit 0`).
- **Working DB post-test check:** `migrationCount: 27`, `maxVersion: "027"`, `orderCount: 19`, `orderTotalMinor: "3203000"`.

### 4. Remaining Risks & Readiness Score

- **Still open for Hostinger `12.3.4-MariaDB-log`:** `@@log_bin` / `@@log_bin_trust_function_creators` (`ERROR 1419` trigger check), verified TLS (`rejectUnauthorized: true`) / CA availability, `11.4.9` vs `12.3.4` runtime delta, plus existing Hostinger Node/argon2/NPROC/SMTP and physical hardware checks.
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`). Migration `028_discount_presets.sql` remains **unapplied**.

**Stopped after local implementation and regression testing — no Hostinger deployment performed.**

---

## Y. DEF-11K — Hostinger MariaDB 12.3.4 Runtime & Security Verification (2026-12-30)

Full report recorded in [`docs/HOSTINGER-MARIADB-12.3.4-VERIFICATION.md`](./HOSTINGER-MARIADB-12.3.4-VERIFICATION.md). Strictly read-only inspection (zero DB/user/privilege/setting/SSH/cron/DNS/SSL/Git changes; migration `028_discount_presets.sql` remains **unapplied**).

### 1. Visually Confirmed Hostinger phpMyAdmin Query (`final_step_197.png`)

- `version`: **`12.3.4-MariaDB-log`**
- `version_comment`: **`MariaDB Server`**
- `global_sql_mode`: **`NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`** (non-strict globally; mitigated by DEF-11J session strict `sql_mode`).
- `log_bin`: **`0`** (**binary logging is OFF** — overturns earlier DEF-11H/DEF-11I concern; `-log` reflects another active log such as slow/general log).
- `log_bin_trust_function_creators`: **`0`** (irrelevant while `log_bin = 0`; `ERROR 1419` does **not** apply under current server config).
- Passive SSL/TLS UI: Neither hPanel (`Databases` / `Database details`) nor phpMyAdmin `5.2.2` displays TLS toggles, ciphers, or a CA certificate download.

### 2. DEF-11J Code Review & Runtime Checklist

- **DEF-11J review (`mysql-engine.ts`, `mysql.ts`, `migrate.ts`, `dual-engine.mysql.test.ts`):** **PASS** — Option C adapter restricted strictly to MariaDB + `010_sync_materialization_states.sql` statement index `0`, MySQL executes verbatim SQL, canonical SHA-256 preserved, strict `SESSION sql_mode` initialized before queries/DDL, production TLS validation (`rejectUnauthorized: true`, no `MYSQL_SSL=false`) unchanged. _(Minor note: bootstrap `CREATE TABLE IF NOT EXISTS` for `schema_migrations` / `schema_migration_attempts` run on `pool` before per-migration `connection` `ensureStrictSqlMode` if handed a raw pool — already strict on `getMysqlPool()`/`createMysqlPool()`.)_
- **Runtime items (`REQUIRES STAGING TEST`):** `node -v >= 22.13.0`, Linux `argon2` load, Passenger numeric `PORT` on monorepo deploy, concurrent API + `next start` RAM/`NPROC` footprint, live cron run (`/opt/alt/alt-nodejs22/root/bin/node`), and SMTP `465` send test (plus permanent mailbox replacing Free Trial).

### 3. DEF-11K Verdicts

- **MariaDB `12.3.4` compatibility:** **`GO (with isolated staging dry-run)`**.
- **Trigger / binlog compatibility:** **`LOW RISK / CONDITIONAL GO (REQUIRES STAGING TEST)`** (`@@log_bin = 0`, `TRIGGER` selectable in hPanel).
- **TLS compatibility:** **`REQUIRES STAGING TEST (UNRESOLVED BLOCKER)`** (no CA/toggle visible; do not weaken `mysql.ts`; fallback to external managed TLS-capable MySQL `8.4` if Hostinger lacks verifiable TLS).
- **Isolated staging deployment authorization:** **`CONDITIONAL GO FOR ISOLATED STAGING ONLY`** (disposable DB + test apps). **Production remains `NO-GO`.**
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`).

**Stopped after read-only verification — waiting for explicit authorization before any SSH activation or staging deployment.**

---

## Z. DEF-11L + DEF-11M — Hostinger Staging Deployment (Partial — 2 User Actions Needed) (2026-12-30)

Full report recorded in [`docs/HOSTINGER-STAGING-DEPLOYMENT-REPORT.md`](./HOSTINGER-STAGING-DEPLOYMENT-REPORT.md). Zero changes to production sites, existing databases, local `restaurant_erp`, Desktop AppData SQLite, `.env` files, TLS verification, ACLs, or Git history.

### 1. Passed Live Hostinger Gates

- **SSH & host:** Activated on port `65002` with temporary `ed25519` key and pinned host key fingerprint; CloudLinux `el9_8.x86_64`, **Node `v22.24.0`** (`/opt/alt/alt-nodejs22/root/bin/node`, `v24.24.0` also present).
- **TLSv1.3 gate (`rejectUnauthorized: true` — PASS, zero weakening):** `<db-host>.hstgr.io:3306` negotiates **TLSv1.3 / `TLS_AES_256_GCM_SHA384`** with a valid Let's Encrypt `YE1` `*.hstgr.io` certificate (`authorized: true`, `authorizationError: null`, no custom CA needed). `127.0.0.1:3306` fails `ERR_TLS_CERT_ALTNAME_INVALID` — always set `MYSQL_HOST=<db-host>.hstgr.io`.
- **Linux install, API build & `argon2`:** `pnpm@11.25.0 install --frozen-lockfile` (`17.5s`), `apps/api` build (`index.js`, `cron-sweep.js`, `cli.js`), and native `argon2@0.45.2` (`ARGON2_OK true`) all passed on Hostinger Linux `v22.24.0`. Staging RSA-3072 private key and `api.env` (`chmod 600`, placeholder `MYSQL_PASSWORD`) staged outside webroot under `~/staging/`.
- **Production API & pre-built Web startup:** `apps/api` started cleanly with `NODE_ENV=production` (`87.7–100.9 MB` RSS, **`7` threads**); pre-built `2.04 MB` `apps/web/.next` (excluding `.next/cache` and `.next/dev`) started cleanly via `next start` (`Ready in 223ms`, `122.5–137.3 MB` RSS, **`73` threads**). Combined RAM is only `~210–238 MB / 3,072 MB` (`~7–8%`).

### 2. New Real-World Shared-Hosting Findings

1. **On-server `next build` hits `NPROC=120`:** Next.js `16.5.1` spawns `11` workers → `uv_thread_create` / `tokio os error 11 (SIGABRT)`; `experimental.cpus: 1` stalled at TypeScript checking (`>180s`). **Pre-build `.next` off-server.**
2. **`next-server` uses `73` threads (`NLWP=73`):** Even with `TOKIO_WORKER_THREADS=2`, `RAYON_NUM_THREADS=2`, and `UV_THREADPOOL_SIZE=2`, combined user threads reach **`88–89 / 120` (`~74%`)**. Tight headroom for concurrent deploys or extra Node apps on shared hosting.
3. **Managed Node.js Web App creation requires GitHub/GitLab:** hPanel's `Upload your website files` only creates PHP/HTML migration uploaders; `Deploy from Git` is the only Node.js `Web app` onboarding path. Arbitrary loopback ports (`4198`/`4199`) return `ECONNREFUSED` under CageFS — live HTTP(S) requires Hostinger's managed Web App proxy.
4. **API build dependency note:** `apps/api` `tsc` compiles `database.test.ts` which imports `apps/desktop/src/pos/ticket-pdf.ts`.

### 3. DEF-11M Continuation Findings & Local Fixes (2026-12-30)

- **Shared staging DB verified (`hPanel`):** `<staging-db>` (`1 MB`) assigned to `worldly-rosybrown-horse-98.hostingersite.com`, `External connections: Off`, `<db-host>.hstgr.io:3306`, **`20/20` privileges** (incl. `TRIGGER`). **`MYSQL_PASSWORD` is still `PLACEHOLDER`** in `~/staging/shared/api.env`.
- **Both domains still `PHP/HTML` (`HTTP 200`, `x-powered-by: PHP/8.3.38`, no `hbuilds/`):** Neither `worldly-rosybrown-horse-98.hostingersite.com` (API) nor `earthy-aquamarine-cassowary-60.hostingersite.com` (Web) is connected to GitHub/GitLab or converted to a Node.js `Web app`. Local `antigravity` branch has `117` uncommitted/untracked entries not yet on `origin`.
- **Local fixes verified (zero security weakening):**
  - Added `apps/api/tsconfig.build.json` + `build:prod` script (excludes `*.test.ts`; removes Desktop file dependency for API-only builds).
  - Fixed cross-origin CSRF: `GET /api/auth/me` now returns `csrfToken` (matching `/login` and `/refresh`); `workspace-data.ts`, `workspace-shell.tsx`, and `login/page.tsx` store it in memory with `document.cookie` fallback; `csrfGuard` unchanged. Tests pass (`build:prod`, `api`/`web` typecheck, `eslint`, `@restaurant/web test` `16/16`, extra Web tests incl. new cross-origin CSRF test `12/12`, `auth.test.ts` `10/10`).
  - PSL caveat: `hostingersite.com` is on the Public Suffix List (strict third-party cookie blocking in Safari/Incognito needs real same-site subdomains `staging-api.<domain>` + `staging-app.<domain>`).
- **Remaining exact user actions:** (1) Enter `<staging-db-user>` password directly into `~/staging/shared/api.env` (never in chat); (2) authorize commit/push to GitHub + connect GitHub in hPanel to convert both slots to Node.js `Web app`s (with pre-built `.next` for Web due to `NPROC=120`); (3) optional staging SMTP `465` test recipient.
- **Verdicts:** TLSv1.3 / Node `v22.24.0` / `argon2` / `build:prod` / cross-origin CSRF **PASS**; live DB migrations (`001`–`028`), triggers, live HTTPS Node endpoints, cron, and SMTP **PENDING above actions**; **Production `NO-GO`**; Readiness Score unchanged at **`80.6%`** (`2,900 / 3,600`).
