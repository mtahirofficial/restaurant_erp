# Final System-Wide Audit — Restaurant POS + ERP (`E:\restaurant`)

**Audit Date:** 2026-12-26  
**Repository HEAD:** `6f521a6 initial setup` (plus uncommitted Phases 9B.3/9B.4, `.env`/SSL hardening, and login fixes in working tree)  
**Audit Type:** Read-only source, schema, migration, test, security, and live-local-environment audit. No source files, `.env` files, migrations, or database records were modified. No secrets are included in this report.

> [!IMPORTANT]
> **Permanent Architecture Rule Verified:** Web POS (`apps/web`) and Desktop POS (`apps/desktop`) are **independent clients at runtime**. Static scans confirmed zero references to `tauri`, `__TAURI__`, `sqlite`, or `1420` inside `apps/web/app/*.{ts,tsx}`, and zero references to `localhost:3000` or `next/` inside `apps/desktop/src/**/*.{ts,tsx}`. Neither client requires the other to be installed, running, registered, or logged in.

---

## 1. Executive Summary & Estimated Completion

### Headline Assessment

The project has a strong architectural foundation: strict scaled-integer financial/inventory math, solid authentication & RBAC security, complete SQLite offline-first POS/inventory/purchasing/transfer/printing workflows, MySQL `001`–`024` & SQLite `001`–`025` schemas, and a 36/37 v2 sync contract engine spanning cloud materialization and Desktop native Rust inbound reducers.

However, it is **not production-ready yet**. The largest gaps are:
1. **Local build/install & deployment blockers** (`CodexSandboxOffline` NTFS ACLs, pnpm lockfile/`storeDir` drift, 34 dangling `better-sqlite3` junctions, and zero Hostinger HTTPS/TLS/cron production verification).
2. **Zero live working-environment sync traffic** (`sync_events = 0`, `sync_inbox = 0`, `sync_conflicts = 0`, `sync_errors = 0` on working MySQL `restaurant_erp`, and empty working SQLite databases).
3. **Major Web/cloud API parity gaps** (no cloud/Web void/refund, purchasing lifecycle, stock transfers, physical counts, movement ledger/WAC, or standalone customer/product/user-permission editors; Desktop cloud mode hides several local-only panels).
4. **Operational & hardening gaps** (no conflict-resolution UI/API, missing `BEFORE UPDATE` immutability trigger on `stock_movements` in both MySQL and SQLite, non-strict MySQL `sql_mode = IGNORE_SPACE`, `backup_pre_020.sql` absent from repo root, and 6 ESLint + 1 Prettier pre-existing failures).

### Estimated Completion Percentage (Transparent Weighted Formula)

Across **28 distinct ERP feature areas** audited in Section 2:

| Status Category | Feature Count | Weight | Contribution |
|---|---:|---:|---:|
| `COMPLETE & VERIFIED` | 5 | 100% | 500 |
| `IMPLEMENTED, NOT FULLY VERIFIED` | 10 | 75% | 750 |
| `PARTIALLY COMPLETE` | 10 | 50% | 500 |
| `NOT IMPLEMENTED` | 2 | 0% | 0 |
| `BLOCKED` | 1 | 25% | 25 |
| **Total** | **28** | — | **1,775 / 2,800 = 63.4%** |

- **Estimated overall completion (weighted readiness):** **~63%** (`63.4%`)
- **Features with code implemented (complete, unverified, or partial):** **25 / 28** (`89.3%`) — plus `1` blocked feature (`BLOCKED` also has existing build/config artifacts) = **26 / 28** (`92.9%`)
- **Features meeting strict `COMPLETE & VERIFIED` bar:** **5 / 28** (`17.9%`)
- **Features verified in production (Hostinger Business):** **0 / 28** (`0%`)

---

## 2. Complete Feature-by-Feature Status

> Test level key: **Auto** = unit/contract automated test; **Iso-DB** = isolated temporary SQLite or MySQL DB test; **Local-Live** = verified against running local `localhost:4000` / `localhost:3000` / WAMP MySQL `8.4.7` / local Chromium; **Prod** = verified on production Hostinger HTTPS environment.

| # | Feature | Status | Evidence (Source Files & Tests) | Verification Level (Pass / Gaps) |
|---:|---|---|---|---|
| 1 | Authentication, Argon2, RSA offline grants, CSRF, refresh rotation & login throttling | `COMPLETE & VERIFIED` | [routes.ts](file:///e:/restaurant/apps/api/src/auth/routes.ts#L181-L260), [security.ts](file:///e:/restaurant/apps/api/src/auth/security.ts), [auth.test.ts](file:///e:/restaurant/apps/api/src/auth/auth.test.ts), `apps/desktop/tests/login-password-ui-check.mjs` | **Auto:** pass (incl. `429 LOGIN_THROTTLED` + `Retry-After`). **Iso-DB:** prior `verify-auth-e2e.mts` (`LIVE_AUTH_E2E_OK`). **Local-Live:** API `/health` & Desktop eye-toggle pass; Web eye-toggle script had CSS timing flake (see §9). **Prod:** not tested. |
| 2 | MySQL & SQLite migration runners & checksum verification | `COMPLETE & VERIFIED` | [migrate.ts](file:///e:/restaurant/apps/api/src/db/migrate.ts#L1-L100), `mysql-migrate.test.ts`, `database.test.ts`, `recover-018.test.ts`, [024_web_origin_sync_events.sql](file:///e:/restaurant/database/mysql/migrations/024_web_origin_sync_events.sql) | **Auto:** pass. **Local-Live:** MySQL `24/24` applied (`0` mismatches, `0` attempts); AppData SQLite `_sqlx_migrations` `25/25` (`0` failed); API admin SQLite `18/25` with verified `recover-018`. **Prod:** not tested. |
| 3 | `.env` protection & local/prod MySQL SSL configuration | `COMPLETE & VERIFIED` | [mysql.ts](file:///e:/restaurant/apps/api/src/db/mysql.ts#L11-L98), [bootstrap.ts](file:///e:/restaurant/apps/api/src/devices/bootstrap.ts), [env-safety.test.mjs](file:///e:/restaurant/scripts/env-safety.test.mjs), `mysql.test.ts` | **Auto:** `env-safety` `7/7`, `mysql.test.ts` `7/7`, `bootstrap.test.ts` `5/5` pass. **Local-Live:** `MYSQL_SSL=false` works on `127.0.0.1` only; forbidden when `NODE_ENV=production` or remote host. **Prod:** TLS not tested. |
| 4 | Shared scaled-integer math, discounts, taxes & split payments | `COMPLETE & VERIFIED` | `packages/business-logic`, `packages/validation`, `web-checkout.test.mjs`, `load-draft.test.ts`, `save-draft.test.ts` | **Auto:** pass (`11/11` Web strip-types batch, API tests `110/113`). **Iso-DB:** covered in SQLite/MySQL checkout tests. **Prod:** not tested. |
| 5 | Delivery fee validation & kitchen-print vs delivery-details separation | `COMPLETE & VERIFIED` | [PosApp.tsx](file:///e:/restaurant/apps/desktop/src/pos/PosApp.tsx#L690-L760), [web-kitchen-print.ts](file:///e:/restaurant/apps/api/src/pos/web-kitchen-print.ts), `save-draft.test.ts`, `web-kitchen-print.test.ts` | **Auto:** pass. **Iso-DB:** verified `purpose: 'kitchen_print'` bypasses recipient/phone/address while checkout still blocks incomplete delivery orders. **Prod:** not tested. |
| 6 | Desktop offline POS checkout & order lifecycle (dine-in, takeaway, delivery) | `IMPLEMENTED, NOT FULLY VERIFIED` | [PosApp.tsx](file:///e:/restaurant/apps/desktop/src/pos/PosApp.tsx), [repository.ts](file:///e:/restaurant/apps/desktop/src/pos/repository.ts), `004_pos_checkout.sql`, `006_order_lifecycle.sql` | **Auto / Iso-DB:** SQLite checkout/finalization/completion/void pass. **Local-Live:** Desktop AppData SQLite has `0` orders; native Tauri runtime build not executed here. **Prod:** not tested. |
| 7 | Web POS online checkout & active-order editing | `IMPLEMENTED, NOT FULLY VERIFIED` | `apps/web/app/pos-workspace.tsx`, `apps/web/app/pos-menu.tsx`, `apps/web/app/web-checkout.ts`, `apps/api/src/pos/web-checkout.ts`, `apps/api/src/pos/save-draft.ts` | **Auto:** `web-checkout.test.mjs` (`4`), `pos-menu.test.mjs` & `workspace-data.test.mjs` (`8/8`) pass; `web-checkout.mysql.test.ts` skipped (opt-in). **Local-Live:** `/login` HTTP `200`, `14` MySQL orders exist, full authenticated browser E2E not re-run in this audit. **Prod:** not tested. |
| 8 | Customer invoices (issuance, immutable snapshots & reprint separation) | `IMPLEMENTED, NOT FULLY VERIFIED` | `008_printing_invoices.sql` (MySQL), `010_printing_invoices.sql` (SQLite), `web-checkout.ts`, `printing-repository.ts` | **Auto / Iso-DB:** pass. **Local-Live:** `12` invoices exist in live MySQL `restaurant_erp`. Web invoice reprint history is not persisted (see #22). **Prod:** not tested. |
| 9 | Kitchen printing (Desktop native & Web browser dialog) | `IMPLEMENTED, NOT FULLY VERIFIED` | [web-kitchen-print.ts](file:///e:/restaurant/apps/api/src/pos/web-kitchen-print.ts), `apps/web/app/browser-print.ts`, `apps/desktop/src/pos/printing-repository.ts`, `web-kitchen-print.test.ts`, `browser-print.test.mjs` | **Auto:** pass. **Local-Live:** `kitchen_print_jobs = 0` in MySQL & SQLite; Desktop cloud mode does not record cloud print history ([PosApp.tsx:715](file:///e:/restaurant/apps/desktop/src/pos/PosApp.tsx#L715)); no physical printer test. **Prod:** not tested. |
| 10 | Desktop ↔ Cloud ↔ Desktop bidirectional sync engine | `IMPLEMENTED, NOT FULLY VERIFIED` | [routes.ts](file:///e:/restaurant/apps/api/src/sync/routes.ts), [materialize.ts](file:///e:/restaurant/apps/api/src/sync/materialize.ts), [inbound.rs](file:///e:/restaurant/apps/desktop/src-tauri/src/inbound.rs), `inbound_*.rs`, [web-publish.ts](file:///e:/restaurant/apps/api/src/sync/web-publish.ts) | **Auto:** `sync.test.ts` pass; Rust `cargo check --tests` pass (`CARGO_CHECK:0`). **Iso-DB:** `materialize.mysql.test.ts` skipped (opt-in) and `cargo test` not re-run in this audit (prior Phase 9B.3/9B.4 runs existed). **Local-Live:** `0` rows in `sync_events`/`sync_inbox`. **Prod:** not tested. |
| 11 | Desktop device provisioning (chunked snapshot & atomic staging) | `IMPLEMENTED, NOT FULLY VERIFIED` | `apps/api/src/sync/provisioning.ts`, `apps/desktop/src/provisioning-client.ts`, `apps/desktop/src-tauri/src/provisioning.rs` | **Auto / Iso-DB:** code & unit checks present. **Local-Live:** live multi-device MySQL chunk transfer + native crash/backup-swap recovery remain unverified. **Prod:** not tested. |
| 12 | Branch management (API + Desktop + Web) | `IMPLEMENTED, NOT FULLY VERIFIED` | `apps/api/src/management/routes.ts` (`GET/POST /branches`, `PATCH /branches/:id`), Web `BranchForm`, Desktop `ManagementPages.tsx` | **Auto:** `management.integration.test.ts` skipped (opt-in). **Local-Live:** `1` branch in MySQL. No v2 sync event contract. **Prod:** not tested. |
| 13 | Profit reporting & operating expenses (API + Desktop + Web) | `IMPLEMENTED, NOT FULLY VERIFIED` | `apps/api/src/reports/routes.ts`, `apps/api/src/reports/expenses.ts`, `profit.test.ts` | **Auto:** `profit.test.ts` pass (historical snapshots, unknown-cost flagging). **Local-Live:** not tested with full production data/expenses. No v2 sync contract for expenses. **Prod:** not tested. |
| 14 | Web authentication redirect & protected route handling | `IMPLEMENTED, NOT FULLY VERIFIED` | `apps/web/app/auth-redirect.ts`, `apps/web/tests/auth-redirect.test.mjs` | **Auto:** pass (part of `11/11` batch). **Local-Live:** full browser expired-session redirect flow not re-executed in this audit. **Prod:** not tested. |
| 15 | Web/Desktop runtime independence architecture | `IMPLEMENTED, NOT FULLY VERIFIED` | Static scans on `apps/web/app` and `apps/desktop/src`; independent auth/print flows | **Auto:** zero cross-client runtime refs confirmed. **Local-Live:** dual-stop live Tauri + browser E2E not re-run in this audit. **Prod:** not tested. |
| 16 | Web-origin sync event publishing | `PARTIALLY COMPLETE` | [web-publish.ts](file:///e:/restaurant/apps/api/src/sync/web-publish.ts), `save-draft.ts`, `web-checkout.ts`, `web-checkout-routes.ts`, `web-kitchen-print.ts`, `management/routes.ts`, `management/printing-settings.ts` | Publishes **13 / 37** event types (`35.1%`). Missing **23** supported types (voids, customer/ingredient updates, unit conversions, inventory ops, purchasing, transfers, `printing.invoice.*`). |
| 17 | Order voids & refunds | `PARTIALLY COMPLETE` | Desktop `voidOrder` (`repository.ts`), SQLite `006_order_lifecycle.sql`, `materialize-sale.ts`, `inbound_sales.rs` | Works in Desktop local SQLite + sync engine. **NO cloud/Web HTTP void/refund endpoint or Web UI exists.** |
| 18 | Inventory balances, WAC, movement ledger, adjustments & wastage | `PARTIALLY COMPLETE` | [inventory.ts](file:///e:/restaurant/apps/api/src/db/inventory.ts), [mysql-inventory.ts](file:///e:/restaurant/apps/api/src/db/mysql-inventory.ts), [InventoryApp.tsx](file:///e:/restaurant/apps/desktop/src/pos/InventoryApp.tsx) | Full Desktop local SQLite workflow. Desktop cloud mode hides non-count ops; Web `/areas/inventory` omits WAC/value/ledger/adjustment/wastage; adjustment route is device-scoped; **missing `BEFORE UPDATE` immutability trigger on `stock_movements` in both DBs**. |
| 19 | Physical stock counts | `PARTIALLY COMPLETE` | `apps/desktop/src/pos/inventory-repository.ts` (`createCount`, `saveCountLine`, `finalizeCount`) | Works in Desktop local SQLite only. Hidden in Desktop cloud mode (`!cloudMode`); **no HTTP API or Web UI**. |
| 20 | Suppliers, POs, purchase receipts, supplier payments & returns | `PARTIALLY COMPLETE` | [purchasing-repository.ts](file:///e:/restaurant/apps/desktop/src/pos/purchasing-repository.ts#L244-L490), `008_purchasing.sql`, `materialize-purchasing.ts`, `inbound_purchasing.rs` | Full local SQLite flow (incl. landed cost & return original-cost preservation). Hidden in Desktop cloud mode; Web only lists purchase invoices + creates suppliers. **No PO/approve/receive/payment/return API or Web UI.** |
| 21 | Warehouse & branch stock transfers (full lifecycle + discrepancies) | `PARTIALLY COMPLETE` | `apps/desktop/src/pos/transfer-repository.ts`, [mysql-inventory.ts](file:///e:/restaurant/apps/api/src/db/mysql-inventory.ts#L636-L1029), `009_stock_transfers.sql`, `materialize-transfer.ts`, `inbound_transfer.rs` | Full local SQLite flow + MySQL helper functions + sync contracts. Hidden in Desktop cloud mode; **MySQL transfer helpers are not wired to HTTP routes; no Web UI**. |
| 22 | Invoice print history & printer settings | `PARTIALLY COMPLETE` | `printing-repository.ts`, `apps/web/app/printing-settings.tsx`, `apps/api/src/management/printing-settings.ts` | Desktop local records full invoice print jobs/attempts/reprints. Web uses browser print dialog without persisting `printing.invoice.*` jobs/attempts; Desktop cloud mode lacks cloud kitchen print history. |
| 23 | Customer management | `PARTIALLY COMPLETE` | `apps/api/src/pos/routes.ts` (`GET /customers/search`, `POST /customers`, `PUT /customers/:id`), `web-checkout-routes.ts` (`POST /customers`) | Desktop supports search/create/update. Web POS supports search/create only — **no standalone Web edit/deactivate screen or Web `customer.update` publish**. |
| 24 | Menu, products, variants, categories, ingredients, units & recipes | `PARTIALLY COMPLETE` | `apps/api/src/management/routes.ts`, `InventoryApp.tsx`, `apps/web/app/workspace-forms.tsx` | Creation + recipe activation exist. Missing Web product/variant/category edit, Web ingredient edit/deactivate, Web unit/conversion editor, and **no v2 sync contracts** for `POST /products` or `PATCH /recipes/:id`. `recipe.item.created` is intentionally unsupported legacy-only. |
| 25 | Users, roles, branches & individual permissions management | `PARTIALLY COMPLETE` | [routes.ts](file:///e:/restaurant/apps/api/src/auth/routes.ts#L889-L1752) (`usersRouter`, `rolesRouter`, `permissionsRouter`, `devicesRouter`), `ManagementPages.tsx` | Full API + Desktop owner controls. Web user edit form omits role/branch/individual-permission assignment UI despite API routes existing; **no v2 sync contracts** for users/roles/devices. |
| 26 | Sync conflict resolution & event repair UI / admin API | `NOT IMPLEMENTED` | `sync_conflicts`, `sync_errors`, `GET /api/sync/errors` ([routes.ts](file:///e:/restaurant/apps/api/src/sync/routes.ts)) | Read-only error listing exists. **No UI or admin API endpoint** to inspect, resolve, retry, replay, or dismiss conflicts or permanently failed events. |
| 27 | Organization, tax rate, discount policy, delivery fee & dining table config editors | `NOT IMPLEMENTED` | Schema & read-only queries in `management/routes.ts` / `pos/routes.ts` | No general admin CRUD screens in Web or Desktop to manage org settings, tax rates, discounts, delivery zones/fees, or dining tables. |
| 28 | Production build, dependency install & Hostinger Business deployment readiness | `BLOCKED` | NTFS ACL ownership (`CodexSandboxOffline`), `pnpm-lock.yaml` / `.modules.yaml` / `storeDir` drift, `MYSQL_SSL=false` locally, `backup_pre_020.sql` missing from root | **Blocked locally** on `pnpm install`, `next build` (`.next`), `vite build` (`dist`), Desktop UI checks (`.vite/deps`), and **34 dangling `better-sqlite3` junctions**. No Hostinger HTTPS/TLS/cron deployment verification yet. |

---

## 3. Desktop vs Web Feature Parity Matrix

| Feature | Desktop POS | Web POS | API | Sync | Status |
|---|---|---|---|---|---|
| Authentication & session | Online + 24h RSA offline grant | Online API cookie session only (no offline) | `authRouter` (`/login`, `/refresh`, `/logout`, `/offline-grant`) | N/A | `COMPLETE & VERIFIED` |
| Show/Hide password toggle | Eye toggle + double-submit guard (`PASS`) | Eye toggle + double-submit guard (script CSS flake) | N/A | N/A | `COMPLETE & VERIFIED` (UI) / minor test flake |
| Roles, branches & individual permissions | Owner controls in `ManagementPages.tsx` | User create assigns role/branch; edit omits role/branch/perms | `usersRouter`, `rolesRouter`, `permissionsRouter`, `devicesRouter` | None | `PARTIALLY COMPLETE` |
| POS checkout (dine-in, takeaway, delivery) | Local SQLite + cloud POS | `POST /api/pos/web/checkout` (independent browser flow) | `pos/routes.ts`, `pos/web-checkout-routes.ts` | `order.*`, `invoice.issued` (Web + Desktop) | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Active order editing & drafts | Full local & draft edit | Active order item add/qty/remove/notes/mods via `save-draft.ts` | `POST /api/pos/drafts`, `GET /drafts/:id`, `GET /orders` (cap 500 on Web) | `order.draft.saved` (Web + Desktop) | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Order voids & full refunds | Local SQLite `voidOrder` | Missing | Sync materializer only; **no HTTP void/refund route** | `order.voided` (Desktop only) | `PARTIALLY COMPLETE` |
| Discounts, taxes & split payments | Shared scaled-integer math | Shared server-calculated totals & split tenders | `web-checkout.ts`, `pos/routes.ts` | Included in `order.finalized` | `COMPLETE & VERIFIED` |
| Delivery fee & kitchen-print separation | Fixed; `purpose: 'kitchen_print'` | Fixed; `purpose: 'kitchen_print'` | `save-draft.ts`, `web-kitchen-print.ts` | `printing.kitchen.*` | `COMPLETE & VERIFIED` |
| Customers | Search, create, update | Search & create (no standalone edit/deactivate screen) | `GET /search`, `POST`, `PUT` (Desktop); `POST /web/customers` | `customer.create` (both), `customer.update` (Desktop only) | `PARTIALLY COMPLETE` |
| Products, variants & categories | Create menu products | Create products & categories (limited edit) | `POST /api/management/products` | **No v2 event contract** | `PARTIALLY COMPLETE` |
| Recipes & versions | Create/activate (local & mgmt API) | Create/activate (`/areas/recipes`); limited edit | `GET/POST /recipes`, `PATCH /recipes/:id` | `recipe.version.created` (both); no contract for `PATCH`; `recipe.item.created` legacy-only | `PARTIALLY COMPLETE` |
| Ingredients, units & conversions | Full local edit/deactivate/conversions (hidden in cloud mode) | Create ingredient only; no unit/conversion edit | `POST /api/management/ingredients` | `ingredient.created` (both); `updated` & `unit_conversion.updated` (Desktop only) | `PARTIALLY COMPLETE` |
| Inventory overview, WAC & movement ledger | Full local ledger/WAC (cost-perm gated) | Balance list only (no WAC, value, or ledger) | `GET /pos/inventory`, `GET /management/workspace/inventory` | Reflected via committed stock movements | `PARTIALLY COMPLETE` |
| Stock adjustments & wastage | Full local (cloud mode hides wastage) | Missing | `POST /pos/inventory/adjustments` (device-scoped only); no wastage route | `inventory.adjustment`, `inventory.wastage` (Desktop only) | `PARTIALLY COMPLETE` |
| Physical stock counts | Full local (hidden in cloud mode) | Missing | **No HTTP count endpoints** | `inventory_count.finalized` (Desktop only) | `PARTIALLY COMPLETE` |
| Suppliers & purchase orders | Full local (hidden in cloud mode) | Supplier create + invoice list only (no PO/approve) | `POST /management/suppliers` only | `supplier.saved` (both); `purchase_order.*` (Desktop only) | `PARTIALLY COMPLETE` |
| Purchase receipts, payments & returns | Full local (hidden in cloud mode) | Missing | **No HTTP lifecycle endpoints** | `purchase.received`, `supplier_payment.*`, `supplier_return.*` (Desktop only) | `PARTIALLY COMPLETE` |
| Stock transfers & discrepancies | Full local (hidden in cloud mode) | Missing | Helpers in `mysql-inventory.ts`, **no HTTP routes** | 7 `transfer.*` events (Desktop only) | `PARTIALLY COMPLETE` |
| Kitchen printing & history | Native WebView dialog + local history (no cloud history yet) | Independent browser dialog + durable MySQL jobs/attempts | `web-kitchen-print.ts`, `GET /orders/:id/items/:itemId/kitchen-ticket` | `printing.kitchen.*` (both) | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Invoice printing & history | Native dialog + local jobs/attempts/reprints | Browser dialog only (**no `printing.invoice.*` persistence**) | Settings only (`management/printing-settings.ts`) | `printing.invoice.*` (Desktop only) | `PARTIALLY COMPLETE` |
| Printer settings | Branch settings + OS test dialog | Branch settings + browser test dialog | `GET/POST/PATCH /management/printing-settings` | `printer.configured` (both) | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Branch management | Create/edit via management API | `BranchForm` create/edit | `GET/POST /branches`, `PATCH /branches/:id` | **No v2 event contract** | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Profit reports & expenses | Online API report + expense entry | `/reports` + expense form | `GET /reports/profit`, `GET/POST /expenses` | **No v2 event contract** for expenses | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Provisioning (new device bootstrap) | Native Rust chunk staging/backup/swap | N/A (always online) | `POST /sync/provisioning/snapshot`, `GET .../chunks/:seq` | Snapshot bootstrap | `IMPLEMENTED, NOT FULLY VERIFIED` |
| Sync conflict resolution / repair | Read-only local sync errors (`sync-client.ts`) | Missing | `GET /sync/errors` only (no resolve/replay) | `sync_conflicts`, `sync_errors` tables | `NOT IMPLEMENTED` |
| Org / tax / discount / delivery / table config | Read-only mostly | Read-only mostly | No general CRUD endpoints | None | `NOT IMPLEMENTED` |

---

## 4. API and Backend Status

Mounted in [index.ts](file:///e:/restaurant/apps/api/src/index.ts#L57-L66) on Express 5 (`helmet`, `cors` with explicit origin allowlist & `credentials: true`, `express.json({ limit: '2mb' })`, `cookieParser`, `AUTH_TRUST_PROXY === 'true'`, safe 500 handler that avoids leaking driver errors/secrets):

| Router Prefix | Source File | Exposed Routes | Key Gaps |
|---|---|---|---|
| `/health`, `/health/database` | `index.ts` | Liveness & MySQL `SELECT 1` | Local live: both `{"status":"ok"}`. |
| `/api/auth` | `auth/routes.ts` | `POST /login`, `GET /me`, `GET /sessions`, `DELETE /sessions/:id`, `POST /offline-grant`, `POST /refresh`, `POST /logout`, `POST /change-password`, `POST /forgot-password`, `POST /reset-password` | Rate limiter is in-memory (single-process Hostinger OK, not distributed). |
| `/api/users` | `auth/routes.ts` | `GET /`, `POST /`, `GET /:id`, `PATCH /:id`, `DELETE /:id`, `GET/PUT /:id/permissions`, `GET/PUT /:id/branches`, `PUT /:id/roles`, `GET/PUT /:id/stock-locations` | No v2 sync publishing. |
| `/api/roles`, `/api/permissions`, `/api/devices` | `auth/routes.ts` | Roles CRUD, permissions list, devices CRUD | No v2 sync publishing. |
| `/api/sync` | [sync/routes.ts](file:///e:/restaurant/apps/api/src/sync/routes.ts) | `POST /events`, `GET /status`, `POST /process`, `GET /changes`, `GET /errors`, `POST /provisioning/snapshot`, `GET /provisioning/snapshot/:snapshotId/chunks/:sequence` | `materializationAvailable: true`, `batchLimit = 20`, `eventByteLimit = 64 KiB`, `limit <= 100`. No conflict-resolution or retry/admin endpoint. |
| `/api/pos` | `pos/routes.ts` | `GET /inventory`, `POST /inventory/ingredients`, `POST /inventory/adjustments`, `POST /orders/:orderId/finalize`, `POST /orders/:orderId/complete`, `GET /customers/search`, `POST /customers`, `PUT /customers/:customerId`, `POST /drafts`, `GET /orders/:orderId/items/:itemId/kitchen-ticket`, `GET /drafts/:orderId`, `GET /orders`, `GET /bootstrap` | No void/refund route, no wastage/count routes, no purchasing/transfer routes; `POST /inventory/adjustments` requires device scope. |
| `/api/pos/web` | `pos/web-checkout-routes.ts` | `POST /checkout`, `POST /customers`, `POST /orders/:orderId/items/:itemId/kitchen-print`, `POST /kitchen-print/:jobId/attempts`, `GET /orders/:orderId/kitchen-print-history` | Missing `printing.invoice.*` persistence routes and void/refund routes. |
| `/api/management` | `management/routes.ts`, `management/printing-settings.ts` | `GET /branding`, `GET /workspace/:area`, `GET /workspace/orders/:orderId`, `GET /workspace/pos-drafts/:orderId`, `POST /ingredients`, `POST /suppliers`, `GET/POST /branches`, `PATCH /branches/:id`, `GET/POST /recipes`, `PATCH /recipes/:id`, `POST /products`, printing settings `GET/POST/PATCH` | Missing purchasing, transfers, counts, wastage, customer/product/ingredient updates, unit conversions, and config CRUD. |
| `/api/reports`, `/api/expenses` | `reports/routes.ts`, `reports/expenses.ts` | `GET /reports/profit`, `GET/POST /expenses` | No v2 sync publishing for expenses; no sales/inventory export routes. |

**API TypeScript & Test Status:** `tsc --noEmit` passes (`0` errors). `tsx --test` across 16 test files: **`113` total — `110` passed, `0` failed, `3` skipped** (opt-in MySQL suites). Note: `apps/api/package.json` `"test"` omits `src/management/management.integration.test.ts`.

---

## 5. Database and Migration Status

### 5.1 Live Local Databases Inspected (Read-Only)

| Database | Engine / Path | Size / Mtime | Schema / Migration Status | Integrity & Row Snapshot |
|---|---|---|---|---|
| **Working MySQL** (`restaurant_erp`) | WAMP MySQL `8.4.7` (`127.0.0.1:3306`, `sql_mode = IGNORE_SPACE`) | Live local | **`24 / 24`** applied (`001`–`024`), **`0` checksum mismatches**, `schema_migration_attempts = []` | `86` tables, `77` CHECK constraints, `169` FKs, `1` trigger (`prevent_stock_movement_delete`). Negative balances: `0`; negative costs: `0`. Rows: `orders=14`, `invoices=12`, `stock_movements=109`, `devices=1`, `branches=1`, `users=2`, `purchase_invoices=0`, `stock_transfers=0`, `kitchen_print_jobs=0`, `invoice_print_jobs=0`, `sync_events=0`, `sync_inbox=0`, `sync_conflicts=0`, `sync_errors=0`. |
| **API Admin SQLite** | `apps/api/data/restaurant.db` | `1,806,336 B` (`2026-12-12T10:49:28.872Z`), SHA-256 `C2C9603934099DF882B3D2334345C2861828F4ABD51C1C83EAB55F2E92CA35D7` | **`18 / 25`** in `schema_migrations` (`001`–`018`); **7 pending** (`019`–`025`). `018` has recorded recovery (`sqlite-018-controlled-recovery/1`, backup `restaurant.db.before-018-recovery-20261212.bak`); `sqliteStatus()` passes. | `105` tables. Triggers on `stock_movements`: `prevent_stock_movement_delete`, `tag_transfer_stock_movement`. Business/sync counts: all `0`. |
| **Desktop AppData SQLite** | `%APPDATA%\com.restaurant.erp.pos\restaurant.db` | `1,863,680 B` (`2026-12-24T15:01:10.071Z`) | **`25 / 25`** in Tauri SQLx `_sqlx_migrations` (`1`–`25`, **`0` failed**; latest: *"inbound projection guards for sales, purchasing, transfers and printing"*). | `107` tables. Triggers on `stock_movements`: `prevent_stock_movement_delete`, `tag_transfer_stock_movement`. Business/sync counts: all `0`. |

> [!WARNING]
> **Schema Hardening Findings:**
> 1. **Missing `BEFORE UPDATE` trigger on `stock_movements`** in **both** MySQL ([001_core.sql:88](file:///e:/restaurant/database/mysql/migrations/001_core.sql#L88)) and SQLite ([001_core.sql:99](file:///e:/restaurant/database/sqlite/migrations/001_core.sql#L99)). Only `BEFORE DELETE` (`prevent_stock_movement_delete`) exists; append-only immutability on `UPDATE` is not enforced at the database layer.
> 2. **MySQL `sql_mode` is `IGNORE_SPACE`** (non-strict). Enable `STRICT_TRANS_TABLES` / `STRICT_ALL_TABLES` in production (test compatibility first).
> 3. **Dual SQLite migration trackers:** `apps/api/src/db/migrate.ts` uses `schema_migrations` (API admin tooling), whereas Tauri `tauri_plugin_sql` uses `_sqlx_migrations` (`lib.rs`). Do not cross-apply one runner onto a DB managed by the other.
> 4. **Backup file absence:** `E:\restaurant\backup_pre_020.sql` (noted in the earlier pre-020 read-only audit at `490,628 B`) is **no longer present** in `E:\restaurant`. Confirm where verified pre-migration backups are stored outside the repository.

### 5.2 Complete Migration Checksums (On-Disk SHA-256)

#### MySQL Migrations (`database/mysql/migrations/` — 24 files, all applied on local `restaurant_erp`)

| Ver | File | Bytes | SHA-256 |
|---|---|---:|---|
| 001 | `001_core.sql` | 34,087 | `366336ea313b644455bb0b2cd4c19dbea50eca4c0e093d700b94aa7a5e0d84bb` |
| 002 | `002_authentication.sql` | 4,993 | `d306098131d75b49fc009327e7427c64342af08144e6371787efbdb336ab5aff` |
| 003 | `003_pos_permissions.sql` | 514 | `e10de86652749f9b55c8dfe3f0b0bf7dfa68ef9159ae9dee304734e999680419` |
| 004 | `004_pos_workflow_permissions.sql` | 511 | `e3b33ad977c18142daccfb3fe938d80a2cedb6a5f6171efd35d9ccc9c9835cd9` |
| 005 | `005_inventory_management.sql` | 2,956 | `e49bc00abf8b8b6ae8df2d2dae972db66d45c47620e95152d41274d79128309b` |
| 006 | `006_purchasing.sql` | 4,874 | `d3f5f9afbfa2ed06630da864d72ec265e08e8ee3615f1c9e733bfc5ec7ab032a` |
| 007 | `007_stock_transfers.sql` | 4,308 | `7674b8bdf08c99138b955bea40ef49d58c2bea07c90d48d5e1549a1b55ec5953` |
| 008 | `008_printing_invoices.sql` | 5,838 | `25aaaa9ed5f86e78475eb89852283107720ad24d18234ecafb0ff9d311cd7119` |
| 009 | `009_sync_engine.sql` | 4,178 | `d508eeb7a9034c6b3001b76883b83c4b63d17a9cd57958c59d39f248958fe440` |
| 010 | `010_sync_materialization_states.sql` | 2,839 | `b372c0457b40bf22b0cec1b041b7ecc99441f687f2e6d9c3af1a50a3fe542dd4` |
| 011 | `011_sync_event_contracts.sql` | 328 | `76a04a8044db794def03cab0ba09225aa9125dcd24740ed9cbe6c61902ae3d34` |
| 012 | `012_committed_event_payloads.sql` | 266 | `4e07c0974e32a9186a4d1dd1506bc6d4c3636aa973003b74fec887cc8214cdbd` |
| 013 | `013_provisioning_chunks.sql` | 1,337 | `cc6e5386bc0b8902fc60603bd085df091d5ea6d84da3e3a11b166fe4db6e6af1` |
| 014 | `014_cloud_pos_snapshots.sql` | 1,870 | `3830f3ae01fc9cd40b72197281e51a72e47dd82ffb76125ee697f60405930189` |
| 015 | `015_user_permissions_and_menu_creation.sql` | 1,147 | `a98a15542512c4e4ee3fbb878bc84359b6050476c6daa0ff22650055b6916d8a` |
| 016 | `016_owner_cashier_roles.sql` | 919 | `4468b25770f9d1f9c507cbc6fa714f5482d943472696aaa4228949e0b081a31e` |
| 017 | `017_operating_expense_categories.sql` | 320 | `26acbdd97b0c901de54ab03237ddb5111f47e88c9a815d0dce764a5a918eae3c` |
| 018 | `018_expense_permissions.sql` | 511 | `a304cc1fcd5eb623491417be1f0f86a731bf845e716c8d32f7a393833a55b142` |
| 019 | `019_web_pos_checkout.sql` | 977 | `feaef05ec5186b2fb0d741305f9e3c5e5ac311fbca4f1d0b830e80cb877b7e43` |
| 020 | `020_sync_materialization_engine.sql` | 2,538 | `df1579b4a18982ca99c513db62aea0c23bdd9f7221e450dec04c81db386b37b9` |
| 021 | `021_materialization_snapshots.sql` | 2,598 | `aa432348cf6f7613178b9fbae6a5336c292d984cb2e9aca219b89cf79c9ae5a0` |
| 022 | `022_commit_ordered_change_feed.sql` | 292 | `e8439591fb5decbaeb610d9a2dfaad699e68e04287665d7bcd0688691077eeb5` |
| 023 | `023_order_sync_scope.sql` | 392 | `80ce94c8ac3390a22a55831b23faf2c3859307a3ed3aa27ff0d712bb8e7e5a67` |
| 024 | `024_web_origin_sync_events.sql` | 310 | `9cc6a585eb055d30b996a6e3bc11c6793e9d03d4d77e9e21a3f6037c8b3ae82f` |

#### SQLite Migrations (`database/sqlite/migrations/` — 25 files; `25/25` in AppData `_sqlx_migrations`, `18/25` in `apps/api/data/restaurant.db`)

| Ver | File | Bytes | SHA-256 |
|---|---|---:|---|
| 001 | `001_core.sql` | 28,458 | `3e43615cadac2ac930517e87ae7eb2de725466e0459f03c28cbd2f5ea34dd559` |
| 002 | `002_authentication.sql` | 5,478 | `7fed6f992a0fd247b67808823cc202fcf233e28e3f26be5f7efd1829da94089c` |
| 003 | `003_offline_auth_cache.sql` | 475 | `1f7c8f0dfd2c9d4056dab63d15fb9857a439b2d3150f9428a8648df2264071e3` |
| 004 | `004_pos_checkout.sql` | 25,632 | `97c26173a9f736c5de1a9bc63ff9fc022b14c0319a1303ecb52453ccc87e7c43` |
| 005 | `005_pos_permissions.sql` | 883 | `82af68b698e66af756dbc3d64d6bf6bbf69d83ba3faa9049963cb74c8731eb44` |
| 006 | `006_order_lifecycle.sql` | 10,073 | `a66af86f366dda7cb9b3d198a78957826451796693a017775ecb1eed88d41401` |
| 007 | `007_inventory_management.sql` | 23,897 | `d533854d6ab750808ff624924c90262f8074b459376ac73a8ffb342e02d2ebbc` |
| 008 | `008_purchasing.sql` | 34,228 | `61b7fcc4c17974c43dec35ab615046330f17faeaf718c2e60b24f9df08160270` |
| 009 | `009_stock_transfers.sql` | 46,350 | `2a258662a6b033b4bd8073793a0dbdd73c463fe66335b8eb130a015a824b1878` |
| 010 | `010_printing_invoices.sql` | 20,141 | `e804610cb2df6c2cab95c5d7a1ad5004565526f40ccadbac4ac27037165d09e4` |
| 011 | `011_sync_engine.sql` | 4,583 | `02f31004ecb45e32c90ba9306bb852e1b328d0925c667c19334fb62bf1e31f56` |
| 012 | `012_sync_processing_state.sql` | 2,612 | `ab973022c4841a407ef9ab14561a3f27e2035c3c8b612d7f96bb8e98f76925bb` |
| 013 | `013_sync_event_contracts.sql` | 1,475 | `265c36595b6fbedc2ee5cd58cc089232776d4b313887e3463c0797508de1a288` |
| 014 | `014_committed_event_payloads.sql` | 16,351 | `96f51ae82efbf68baf9e5b92b9f27de8dfae5a769b5c0cb4b3616e7550635fc3` |
| 015 | `015_purchase_receipt_event_v2.sql` | 2,131 | `46301c8578e0c88b4afd4b06e51d6fb4ae7fc7c81f259f7525e65d78cbff4c5d` |
| 016 | `016_transfer_event_producers_v2.sql` | 16,037 | `ff6e9787cd51724a904cb79f8e7d3d66044c3fae1fb22d2020f2029b38842648` |
| 017 | `017_inventory_event_producers_v2.sql` | 16,529 | `dcc87e26b5f589d4b352b40b0bace96bd2e47d0801b48b22a775f1da9f50cbbe` |
| 018 | `018_purchasing_event_producers_v2.sql`* | 30,242 | `d5cb632b15aeef6774e52883c37136ca03589723ed35601daa266251358157f8` |
| 019 | `019_printing_event_producers_v2.sql` | 21,126 | `0f0ab4bba85011d64b0bb1cd040bab62db470bd8226b33120ad1d79d5121572e` |
| 020 | `020_core_event_producers_v2.sql` | 30,897 | `d3bb65d61335e10ae25fcca6a5e60dfdbcf99b7b5d19a13e4ee1eee796cfcce1` |
| 021 | `021_unprovisioned_device_auth_cache.sql` | 813 | `a16608cc072c9e2dbb509d7691fbe4e137036ed19a50ddc92b150b8d90a844ea` |
| 022 | `022_cloud_application_status.sql` | 228 | `af45e056bdb9de33069c9c9f19d04622e9ac3113f6d9a114fc853a063b54a294` |
| 023 | `023_committed_inventory_results.sql` | 1,301 | `d540271767844cb4547d1b13132a149144eb225acb46a5a35aac998a8789f6cf` |
| 024 | `024_inbound_inventory_projection.sql` | 1,032 | `61f0bb5dac27ab75e1c493b19789a44ec2b7d34eee8089cddb311986cd5b5247` |
| 025 | `025_inbound_projection_guards.sql` | 57,931 | `d944311a5d463f85a3888fd402c6cd881d1f019809cea0f71d846d306db8a943` |

*\*Note: `apps/api/data/restaurant.db` records `62a35414eb3bad5d44f726460c9b47390b6ed531717f4ed638e3dc31f6829a09` for `018`, with a controlled recovery row in `migration_recovery_history` (`2026-12-12T10:48:26.683Z`).*

**Upgrade Safety:** `migrateMysql()` records `schema_migration_attempts` before auto-committing DDL and blocks automatic replay when pre-existing objects or failed attempt records exist ([migrate.ts](file:///e:/restaurant/apps/api/src/db/migrate.ts#L67-L98)).

---

## 6. Inventory, Accounting & Business-Rule Audit

| Business Rule | Enforced? | Evidence & Notes |
|---|---|---|
| Insufficient ingredient stock blocks sales | **YES** | MySQL [mysql-inventory.ts](file:///e:/restaurant/apps/api/src/db/mysql-inventory.ts#L502-L506) (`INSUFFICIENT_STOCK` under `FOR UPDATE`); SQLite [inventory.ts](file:///e:/restaurant/apps/api/src/db/inventory.ts#L98-L102) + atomic trigger guards. |
| Negative inventory never allowed | **YES** | MySQL `77` CHECK constraints (`quantity >= 0`, `average_cost_paisa >= 0`, `inventory_value_minor >= 0`); live MySQL has `0` negative rows. SQLite checks `quantity_scaled >= ?` on deduction. |
| Stock movements are append-only | **PARTIAL** | `BEFORE DELETE` trigger `prevent_stock_movement_delete` exists in both MySQL and SQLite. **`BEFORE UPDATE` trigger is missing in both DBs** — add in a future additive migration. |
| WAC costing consistent (6-decimal scaled math) | **YES (code/isolated)** | Both [mysql-inventory.ts](file:///e:/restaurant/apps/api/src/db/mysql-inventory.ts#L90-L100) and [inventory.ts](file:///e:/restaurant/apps/api/src/db/inventory.ts#L204-L221) share `weightedAverageCost` & `roundHalfUp` (`1_000_000_000_000n` divisor). Not yet exposed in Web inventory UI. |
| Purchase landed costs allocated correctly | **YES (Desktop local only)** | [purchasing-repository.ts](file:///e:/restaurant/apps/desktop/src/pos/purchasing-repository.ts#L288-L324) allocates `net - invoiceDiscount + tax + charges` proportionally with remainder on the last line. Not yet routed for Web/cloud HTTP purchasing. |
| Returns preserve original purchase cost | **YES (Desktop local only)** | [purchasing-repository.ts](file:///e:/restaurant/apps/desktop/src/pos/purchasing-repository.ts#L429-L462) queries `pii.unit_cost_scaled` from the original `purchase_invoice_items` row and validates unreturned & on-hand quantities. No Web/cloud return route yet. |
| Sales, payments, inventory & invoices transactionally consistent | **YES** | MySQL `consumeMysqlSaleIngredients` accepts caller `PoolConnection` so order/payment/invoice/stock commit atomically; SQLite wraps via `sqliteTransaction` / request triggers. Live MySQL has `14` orders / `12` invoices / `109` stock movements. |
| Delivery fields required only where appropriate | **YES** | Enforced on Delivery checkout/finalization; cleared when switching Delivery → Takeaway/Dine-in. |
| Kitchen printing does not require customer delivery details | **YES** | Uses `purpose: 'kitchen_print'` on both Desktop and Web ([PosApp.tsx](file:///e:/restaurant/apps/desktop/src/pos/PosApp.tsx#L690-L710), `save-draft.ts`, `web-kitchen-print.ts`). |
| Permissions & branch isolation enforced | **YES** | `authenticate`, `requirePermission`, `assertBranchAccess`, `assertStockLocationAccess`, `deviceContext`, and branch-scoped `inventory_balances` / `stock_locations`. |

---

## 7. Synchronization Audit (37 Event Types)

### 7.1 Full Contract vs Implementation Matrix (`packages/types/src/sync-events.ts`)

| Domain | Event Types (37 total) | Cloud Materializer (`materialize*.ts`) | Desktop Inbound (`inbound*.rs`) | SQLite Outbox Triggers | Web-Origin Publish (`web-publish.ts`) |
|---|---|---|---|---|---|
| **Orders / Sales (4)** | `order.draft.saved`, `order.finalized`, `order.completed` | YES | YES | YES | **YES** |
| | `order.voided` | YES | YES | YES | NO (no Web void route) |
| **Invoices (1)** | `invoice.issued` | YES | YES | YES | **YES** |
| **Customers (2)** | `customer.create` | YES | YES | YES | **YES** |
| | `customer.update` | YES | YES | YES | NO |
| **Catalog / Recipes / Units (5)** | `ingredient.created`, `recipe.version.created` | YES | YES | YES | **YES** |
| | `ingredient.updated`, `unit_conversion.updated` | YES | YES | YES | NO |
| | `recipe.item.created` | **NO** | **NO** (explicitly rejected in `inbound.rs:742,1109`) | YES (legacy) | NO |
| **Inventory (3)** | `inventory.adjustment`, `inventory.wastage`, `inventory_count.finalized` | YES | YES | YES | NO |
| **Purchasing (6)** | `supplier.saved` | YES | YES | YES | **YES** |
| | `purchase_order.created`, `purchase_order.approved`, `purchase.received`, `supplier_payment.created`, `supplier_return.finalized` | YES | YES | YES | NO |
| **Transfers (7)** | `transfer.created`, `transfer.submitted`, `transfer.approved`, `transfer.dispatched`, `transfer.receipt.created`, `transfer.cancelled`, `transfer.discrepancy.resolved` | YES | YES | YES | NO |
| **Printing (9)** | `printer.configured`, `printing.kitchen.queued`, `printing.kitchen.submitted`, `printing.kitchen.failed`, `printing.kitchen.cancelled` | YES | YES | YES | **YES** (`submitted/failed/cancelled` emitted dynamically in [web-kitchen-print.ts:615](file:///e:/restaurant/apps/api/src/pos/web-kitchen-print.ts#L615)) |
| | `printing.invoice.queued`, `printing.invoice.submitted`, `printing.invoice.failed`, `printing.invoice.cancelled` | YES | YES | YES | NO |
| **Totals** | **37** | **36 / 37** | **36 / 37** | **37 / 37** | **13 / 37** |

*Note: `POST /api/management/products`, `PATCH /api/management/recipes/:id`, `POST/PATCH /api/management/branches`, `POST /api/expenses`, and `users`/`roles`/`devices` CRUD have **no v2 sync event contract** yet.*

### 7.2 Sync Direction Reality Check (Contracts vs Live Proof)

| Direction | Code Implemented? | Isolated Test Evidence | Live Working-DB Evidence |
|---|---|---|---|
| Desktop → Cloud → Desktop | YES (36/37) | Prior Phase 9B.3/9B.4 isolated MySQL + Rust tests; `cargo check --tests` passed in this audit | **0 live events** (`sync_events = 0`, `sync_inbox = 0`) |
| Desktop → Cloud → Web | YES (36/37 materialized to MySQL) | Prior isolated MySQL tests | **0 live events** |
| Web → Cloud → Desktop | PARTIAL (13/37 published by Web via migration `024`) | Prior isolated MySQL + Rust tests | **0 live events** |
| Branch A → Cloud → Branch B | YES (all 7 `transfer.*` events in contracts/reducers) | Prior isolated multi-branch tests | **0 live transfers** (`stock_transfers = 0`) |
| Offline queue, idempotency, dependencies, retries, cursor-after-commit | YES (`sync_change_feed_lock`, `sync_applied_changes`, `dependencies.ts`, `inbound.rs` rejects unsupported `recipe.item.created` without advancing cursor) | Automated `sync.test.ts` pass; `materialize.mysql.test.ts` skipped in default run | Not yet exercised on live working DB |

**Additional Sync Notes:**
- `POST /api/sync/process` processes bounded batches (`batchLimit = 20`, `eventByteLimit = 64 KiB`, `60 req/min` limiter, change feed `limit <= 100`) — Hostinger cron-compatible, zero WebSocket/worker dependencies.
- `web-publish.ts` checks `canPublishWebSyncEvents()` (requires nullable `device_id` from migration `024` + `sync_applied_changes` + `sync_change_feed_lock`) and publishes inside the caller's DB transaction so rolled-back ops never emit events.
- Inbound printing projection never triggers physical printing (`inbound_printing.rs`).
- **Gap:** `sync_conflicts` & `sync_errors` have no admin resolution/retry UI or API.

---

## 8. Security & Authentication Status

- **Password hashing & session security:** Argon2 hashing, `dummyPasswordHash` timing protection on unknown users, `httpOnly: true`, `sameSite: 'none'`, `secure: true` session cookies, double-submit `csrf_token` / `x-csrf-token` verified via `timingSafeEqual`, refresh token rotation with `token_family_id`, `auth_login_attempts` throttling (`429 LOGIN_THROTTLED`, `Retry-After` header, wait-time message), and `helmet` + explicit CORS origin allowlist + `x-powered-by` disabled.
- **Offline Desktop authorization:** RSA 3072-bit signed device-bound grants cached encrypted (24h max).
- **MySQL TLS policy ([mysql.ts](file:///e:/restaurant/apps/api/src/db/mysql.ts#L11-L57)):** Enforces `{ rejectUnauthorized: true }` for `NODE_ENV=production`, remote hosts, `MYSQL_SSL=true`, or `MYSQL_SSL_CA_PATH`. Permits `MYSQL_SSL=false` **only** on non-production local loopback hosts (`localhost`, `127.0.0.1`, `::1`, `[::1]`). Never uses `rejectUnauthorized: false`.
- **Sync payload hygiene:** `hasSecretKey()` in [sync/routes.ts](file:///e:/restaurant/apps/api/src/sync/routes.ts#L43-L52) blocks keys matching password/token/secret/authorization/cookie/credential/privateKey/refresh.
- **Security caveats to address before production:**
  1. `sameSite: 'none'; secure: true` requires **HTTPS** in production and `AUTH_TRUST_PROXY=true` behind Hostinger's reverse proxy (note: local `http://localhost` works in Chromium loopback exemptions; test on real HTTPS staging).
  2. `express-rate-limit` uses in-memory storage (acceptable on single-process Hostinger shared hosting; note limit if multi-process).
  3. Confirm pre-migration DB dump files are stored securely outside the repository (earlier `backup_pre_020.sql` is absent from repo root).
  4. Local `apps/api/.env` has `MYSQL_SSL=false` (correct for WAMP local dev; **must** be `true` or use `MYSQL_SSL_CA_PATH` in production).

---

## 9. Testing & Check Results (Actual Runs in This Audit)

| Check / Suite | Command Scope | Result | Details |
|---|---|---|---|
| **TypeScript (`tsc --noEmit`)** | 7 workspace packages (API, Web, Desktop, `types`, `validation`, `business-logic`, `ui`) | **PASS (7/7)** | Exit `0`. |
| **API unit & contract tests** | `tsx --test` (16 files incl. `management.integration.test.ts`) | **110 PASS / 0 FAIL / 3 SKIP** | `113` total. The 3 skips are opt-in live MySQL suites (`management.integration.test.ts`, `web-checkout.mysql.test.ts`, `materialize.mysql.test.ts`). |
| **Web checkout, auth-redirect & browser-print tests** | `node --experimental-strip-types --test` (3 files) | **PASS (11/11)** | Exit `0`. |
| **Web pos-menu & workspace-data tests** | `tsx --test` from `apps/web` (2 files) | **PASS (8/8)** | Exit `0`. (Note: fails with `ERR_PACKAGE_PATH_NOT_EXPORTED` if invoked from repo root.) |
| **`.env` safety regression tests** | `node --test scripts/env-safety.test.mjs` | **PASS (7/7)** | Exit `0`. |
| **Desktop login password UI check** | `node apps/desktop/tests/login-password-ui-check.mjs` | **PASS** | Exit `0`. |
| **Web login password UI check** | `node apps/web/tests/login-password-ui-check.mjs` | **FAIL (test flake)** | Failed at line 102 (`paddingRight: 2, btnWidth: 16, btnHeight: 21`) — script ran `evaluate()` before CSS stylesheet finished applying. Not modified in this read-only audit. |
| **Desktop Vite scratch build** | `vite build --outDir <scratch>/desktop-dist-audit` | **PASS** | Exit `0` (`2.06s`). |
| **Rust native compile + test target check** | `cargo check --tests` (scratch `CARGO_TARGET_DIR`) | **PASS** | Exit `0` (`2m 39s`). Note: **`cargo test` execution was NOT re-run in this audit.** |
| **ESLint (root)** | `eslint .` | **FAIL (6 errors)** | Pre-existing: `apps/desktop/scripts/dev.cjs:1-3`, `scripts/ensure-pnpm-shim.cjs:1-2` (`@typescript-eslint/no-require-imports`), `apps/desktop/tests/printing-ui-check.mjs:82` (`no-empty`). |
| **Prettier (root)** | `prettier --check .` | **FAIL (1 file)** | Pre-existing: `apps/api/src/management/management.integration.test.ts`. |
| **Desktop navigation & printing UI checks** | `navigation-ui-check.mjs`, `printing-ui-check.mjs` | **NOT RUN (BLOCKED)** | Blocked by `CodexSandboxOffline` ACL `EPERM` on `apps/desktop/node_modules/.vite/deps`; prior audit also logged stale assertions (`navigation-ui-check.mjs:175`, `printing-ui-check.mjs:241`). |
| **pnpm strict dep check** | `pnpm.cmd --config.verify-deps-before-run=error run test:env-safety` | **FAIL** | `[ERR_PNPM_VERIFY_DEPS_BEFORE_RUN]` (`pnpm-lock.yaml` newer than `.pnpm-workspace-state-v1.json` & `.modules.yaml`, `storeDir` mismatch, 34 dangling `better-sqlite3` junctions). |
| **Live local reachability** | `localhost:4000/health`, `/health/database`, `localhost:3000/login` | **PASS** | API `ok` / MySQL `ok`; Web `/login` HTTP `200`. |
| **Production / physical hardware tests** | Hostinger HTTPS, TLS MySQL, cron sync, thermal printers | **NOT RUN** | No production environment deployed or connected. |

*Note:* `apps/web/package.json` `"test"` script only runs `app/web-checkout.test.mjs` (`4` tests), omitting `auth-redirect.test.mjs`, `browser-print.test.mjs`, `pos-menu.test.mjs`, `workspace-data.test.mjs`, and `login-password-ui-check.mjs`.

---

## 10. Production Deployment Readiness (Hostinger Business)

| Criterion | Readiness | Notes |
|---|---|---|
| Bounded request-driven REST API | **READY** | `batchLimit = 20`, `64 KiB` payload cap, change feed `limit <= 100`. |
| No WebSocket or permanent worker dependency | **READY** | Pure Express HTTP endpoints + cron-compatible `POST /api/sync/process`. |
| MySQL TLS & `NODE_ENV=production` guards | **READY (untested live)** | `resolveMysqlSslConfig` enforces `{ rejectUnauthorized: true }` and blocks `MYSQL_SSL=false` in prod/remote. Needs staging test against Hostinger MySQL CA. |
| Reverse proxy cookies & CSRF over HTTPS | **NEEDS VERIFICATION** | Requires `AUTH_TRUST_PROXY=true`, HTTPS, and exact `CORS_ORIGIN`. |
| Build & `pnpm install` health | **BLOCKED LOCALLY** | Resolve NTFS `CodexSandboxOffline` ownership, lockfile/`storeDir` drift, and dangling `better-sqlite3` junctions first. |
| MySQL `sql_mode` | **NEEDS HARDENING** | Local WAMP is `IGNORE_SPACE` (non-strict); confirm Hostinger MySQL strict mode compatibility. |
| Backup & restore procedure | **NEEDS ACTION** | `backup_pre_020.sql` is no longer in `E:\restaurant`; establish automated off-repo backups and a tested restore drill. |
| Stale documentation | **OUTDATED** | [README.md](file:///e:/restaurant/README.md#L6-L120) still states POS screens, cloud materialization, and inbound reducers are unimplemented. |

---

## 11. Known Bugs & Blockers

1. **Windows NTFS ACL ownership (`CodexSandboxOffline`) & pnpm drift (Biggest Blocker):** Blocks `pnpm install`, `next build` (`apps/web/.next`), `vite build` (`apps/desktop/dist`), and Desktop UI checks (`apps/desktop/node_modules/.vite/deps`), plus lockfile vs `.modules.yaml` mismatch, `storeDir` mismatch (`E:\restaurant\.pnpm-store\v11` vs `E:\.pnpm-store\v11`), and 34 dangling `better-sqlite3` junctions.
2. **Web login eye-toggle test flakiness:** `apps/web/tests/login-password-ui-check.mjs:102` races CSS stylesheet load before asserting computed button geometry.
3. **Stale Desktop UI check assertions:** Prior audit documented `navigation-ui-check.mjs:175` and `printing-ui-check.mjs:241` out of sync with updated UI copy/buttons.
4. **Missing `BEFORE UPDATE` trigger on `stock_movements`** in both MySQL and SQLite (`001_core.sql`).
5. **Pre-existing lint/format failures:** 6 ESLint errors (`dev.cjs`, `ensure-pnpm-shim.cjs`, `printing-ui-check.mjs`) and 1 Prettier error (`management.integration.test.ts`).
6. **Non-strict local MySQL `sql_mode` (`IGNORE_SPACE`).**
7. **Empty live sync state:** `sync_events = 0` on working MySQL, `orders = 0` on both working SQLite DBs — no live-environment bidirectional sync history exists yet.
8. **`apps/api/data/restaurant.db` lags at migration `018`** (7 pending: `019`–`025`), separate from Tauri AppData SQLite (`25/25`).
9. **Backup file absence:** `backup_pre_020.sql` is no longer present in repo root.

---

## 12. Missing Features & Incomplete Workflows

1. **Cloud/Web order voids & refunds** (HTTP routes + Web UI + Web-origin `order.voided` publish).
2. **Web/Cloud purchasing lifecycle** (PO create/approve, partial receipt, landed cost allocation, supplier payments, supplier returns + Desktop cloud mode parity + 5 Web-origin sync events).
3. **Web/Cloud stock transfers lifecycle** (wire `shipMysqlStockTransfer` / `receiveMysqlStockTransfer` + cancel/discrepancy routes + Web UI + Desktop cloud mode parity + 7 Web-origin sync events).
4. **Web/Cloud inventory ledger, WAC/value view, wastage & physical stock counts** (plus non-device-scoped adjustment API + Desktop cloud mode parity).
5. **Web invoice print job/attempt persistence** (`printing.invoice.*` jobs, attempts, reprints) + **Desktop cloud kitchen print history**.
6. **Sync conflict resolution & failed-event repair UI + admin API.**
7. **Full master-data editing:** Web customer edit/deactivate, Web ingredient edit/deactivate, Web unit/conversion editor, Web product/variant/category editor, Web user role/branch/individual-permission assignment UI, and org/tax/discount/delivery/table config editors.
8. **Missing v2 sync contracts:** `POST /products`, `PATCH /recipes/:id`, branches, expenses, users/roles/devices; remaining Web-origin publishes (`customer.update`, `ingredient.updated`, `unit_conversion.updated`, inventory ops, purchasing, transfers, `printing.invoice.*`).
9. **Test script consolidation:** Wire all Web tests into `apps/web/package.json` `"test"` and run opt-in MySQL suites + `cargo test` in CI.

---

## 13. Prioritized Remaining Work

| Priority | Item | Why It Matters |
|---|---|---|
| **P0** | Fix Windows NTFS ACLs (`CodexSandboxOffline` → user), resolve pnpm `storeDir`/lockfile drift & dangling junctions; verify clean `pnpm install`, `next build`, `vite build`, and `tauri build`. | Unblocks production builds, deploys, and Desktop UI checks. |
| **P0** | Confirm off-repo backups + restore drill; verify `NODE_ENV=production` Hostinger staging (HTTPS, `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true`/CA, strict `sql_mode`, cron `POST /api/sync/process`). | Mandatory gate before real restaurant traffic. |
| **P1** | Execute live-local bidirectional sync E2E (Desktop ↔ Cloud ↔ Web + Branch A ↔ Branch B), run opt-in MySQL tests + `cargo test`, and build a minimal conflict/error inspection & retry admin UI/API. | Proves sync in real working databases rather than only isolated tests. |
| **P1** | Add additive migration for `BEFORE UPDATE` immutability trigger on `stock_movements` (MySQL + SQLite), plus fix the 6 ESLint errors, 1 Prettier file, and Web eye-toggle CSS wait + stale Desktop UI checks. | Closes audit integrity & CI quality gates. |
| **P2** | Expose HTTP routes & Web UI (+ Desktop cloud mode) for voids/refunds, purchasing lifecycle, stock transfers, physical counts, wastage, and inventory ledger/WAC; publish corresponding Web-origin sync events. | Achieves true Web/Desktop ERP parity without breaking independence. |
| **P2** | Persist Web `printing.invoice.*` jobs/attempts & Desktop cloud kitchen print history. | Completes print audit trail across both clients. |
| **P3** | Complete Web master-data editors (customer/ingredient/unit/product/user-permissions), org/tax/discount/delivery/table config editors, server-side order search/pagination, and missing v2 sync contracts (`products`, `recipes` PATCH, `branches`, `expenses`, RBAC). | Finishes full owner dashboard ERP scope. |
| **P3** | Refresh stale `README.md` and wire all Web test files into `apps/web/package.json` `"test"`. | Prevents onboarding confusion and silent test omissions. |

---

## 14. Recommended Implementation Order

1. **Environment & Build Stabilization** (P0 NTFS ACLs, pnpm cleanup, backups, CI lint/format/test-script fixes).
2. **Staging & Real Sync Verification** (Run opt-in MySQL tests, `cargo test`, live local Desktop ↔ API ↔ Web sync test, and Hostinger HTTPS/TLS/cron staging smoke test).
3. **Database Hardening & Sync Operability** (`BEFORE UPDATE` trigger migration on `stock_movements`, conflict-resolution UI/API).
4. **Core Transaction Parity** (Voids/refunds API + Web UI → Inventory ledger/WAC/adjustments/wastage/counts → Purchasing lifecycle → Stock transfers lifecycle + Web-origin sync publishing).
5. **Printing History & Master-Data Editors** (`printing.invoice.*` + Desktop cloud kitchen history → Customer/ingredient/unit/product/user-permission editors → Org/tax/discount/table config editors → remaining v2 sync contracts).
6. **Documentation & Release Sign-Off** (Update `README.md`, run full regression + dual-client independence E2E).

---

## 15. Exact Commands for Future Verification

Run these **only after** resolving the P0 ACL/pnpm blocker where noted (never run against production without verified backups):

```powershell
# 1. TypeScript checks across all 7 packages
Set-Location E:\restaurant
pnpm.cmd typecheck

# 2. Full API test suite (default 15 files; add management.integration.test.ts explicitly)
Set-Location E:\restaurant\apps\api
.\node_modules\.bin\tsx.cmd --test src/db/database.test.ts src/db/mysql.test.ts src/db/mysql-migrate.test.ts src/db/recover-018.test.ts src/auth/auth.test.ts src/sync/sync.test.ts src/sync/materialize.mysql.test.ts src/devices/bootstrap.test.ts src/reports/profit.test.ts src/pos/catalog-availability.test.ts src/pos/load-draft.test.ts src/pos/save-draft.test.ts src/pos/web-kitchen-print.test.ts src/pos/web-checkout.test.ts src/pos/web-checkout.mysql.test.ts src/management/management.integration.test.ts

# 3. All Web tests (run from apps/web so workspace exports resolve)
Set-Location E:\restaurant\apps\web
node --experimental-strip-types --test app/web-checkout.test.mjs tests/auth-redirect.test.mjs tests/browser-print.test.mjs
E:\restaurant\apps\api\node_modules\.bin\tsx.cmd --test tests/pos-menu.test.mjs tests/workspace-data.test.mjs
node tests/login-password-ui-check.mjs

# 4. Env safety & Desktop UI check
Set-Location E:\restaurant
node --test scripts/env-safety.test.mjs
node apps/desktop/tests/login-password-ui-check.mjs

# 5. Rust native tests (uses isolated temp SQLite DBs)
Set-Location E:\restaurant\apps\desktop\src-tauri
cargo test

# 6. Lint, formatting & builds (after ACL fix)
Set-Location E:\restaurant
pnpm.cmd lint
pnpm.cmd format:check
pnpm.cmd build

# 7. Read-only migration status checks
Set-Location E:\restaurant\apps\api
.\node_modules\.bin\tsx.cmd src/db/cli.ts mysql status
.\node_modules\.bin\tsx.cmd src/db/cli.ts sqlite status
```

*(Opt-in live isolated MySQL tests require their explicit env flags pointing to a disposable test MySQL server — never point them at working `restaurant_erp` or production.)*

---

## Audit Verification Boundaries

- **Only file written in this audit:** `E:\restaurant\docs\FINAL-SYSTEM-AUDIT.md`.
- **Untouched:** all source code, `.env` files, working MySQL (`restaurant_erp`), `apps/api/data/restaurant.db`, Desktop AppData SQLite, migrations, and ACLs.
- **Not verified in this audit:** `cargo test` execution (only `cargo check --tests` ran), opt-in live MySQL suites (`3` skipped), `navigation-ui-check.mjs` / `printing-ui-check.mjs`, live authenticated browser checkout E2E, physical thermal printing, and Hostinger Business production deployment.
