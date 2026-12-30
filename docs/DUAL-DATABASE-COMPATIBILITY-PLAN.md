# MySQL 8.4 / MariaDB 12.3 Dual-Compatibility Plan (DEF-11I)

**Project:** `E:\restaurant`  
**Date:** 2026-12-30  
**Mode:** Design & empirical read-only probe only. **Zero application code edited, zero migration files modified, zero checksums altered, zero migrations run on `restaurant_erp`, zero Hostinger changes, zero deployments, zero Git commits.** Migration `028_discount_presets.sql` remains **unapplied**.

---

## 1. Executive Decision & Option Evaluation

Local development runs **Oracle MySQL `8.4.7`** (`127.0.0.1:3306`, strict SQL mode). Hostinger Business runs **`12.3.4-MariaDB-log`** (non-strict global `sql_mode`, binary logging enabled). An existing local **`wampmariadb64` (`MariaDB 11.4.9`, port `3307`)** was used with a disposable temp database (`def11i_maria_probe_*`, dropped on exit) to verify migrations `001`–`027` empirically.

### Strategy Comparison for `010_sync_materialization_states.sql:3` (`DROP CHECK` vs `DROP CONSTRAINT`)

| Option                                                                       | Fresh MariaDB Install                                                                                        | Existing MySQL 8.4 Upgrade (`restaurant_erp`)                                               | Schema Drift Risk                                                                                  | Checksum Impact                            | Verdict         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------- |
| **A. New additive compatibility migration (e.g., `029_...`)**                | **FAILS** — `migrateMysql` executes `001→009→010` sequentially and crashes at `010` before `029` is reached. | Unnecessary no-op                                                                           | Low                                                                                                | None                                       | **REJECTED**    |
| **B. Separate MariaDB migration stream (`database/mariadb/migrations/`)**    | Passes                                                                                                       | Passes                                                                                      | **HIGH** — duplicates 27+ files and every future migration; high risk of silent schema divergence. | Separate checksum histories                | **REJECTED**    |
| **C. Narrow, Allowlisted Engine-Specific Statement Adapter in `migrate.ts`** | **PASSES `27/27`** (proven on local MariaDB `11.4.9`!)                                                       | **ZERO change** — MySQL 8.4 executes verbatim original SQL; `010` file & SHA-256 unchanged. | **NONE** — single source of truth (`database/mysql/migrations/`).                                  | **Preserves exact canonical file SHA-256** | **RECOMMENDED** |

### Why Option C Is Safe & Exact Design

1. **Never edit `010_sync_materialization_states.sql`:** File stays byte-for-byte identical, keeping `restaurant_erp`'s `schema_migrations` checksum valid.
2. **Engine detection:** At the start of `migrateMysql(pool, directory)`, execute `SELECT VERSION() AS version` once. Activate MariaDB adaptations **only** when `/mariadb/i.test(version)`.
3. **Explicit, exact allowlist (never blind regex rewriting):**
   - Key each rewrite by `(migrationFilename, normalizedTargetClause)` — **currently exactly ONE entry**:
     - File: `010_sync_materialization_states.sql`
     - Match (single statement, stripping leading `--` comments only during match check): `ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status`
     - Rewrite on MariaDB execution only: `ALTER TABLE sync_inbox DROP CONSTRAINT chk_sync_inbox_status`
   - Do **not** generalize `DROP CHECK` across unknown migrations — future migrations (`029+`) must use **`DROP CONSTRAINT`**, which is natively valid on **both** MySQL `8.0.19+/8.4` and MariaDB `10.2+/12.3`.
4. **Checksum integrity:** `schema_migrations.checksum` always records `sha256(originalFileBytes)` so `mysqlStatus()` verifies disk file == recorded history on **both** engines without any mismatch exception.
5. **Logging:** Emit a single structured warning when an allowlisted MariaDB adaptation runs (e.g., `[migrate] MariaDB 12.3 adapter applied to 010_sync_materialization_states.sql statement 1`).
6. **Fresh install & upgrade behavior:**
   - **Fresh MySQL 8.4:** Runs `001`–`027` (or `028` when approved) verbatim.
   - **Existing MySQL 8.4 (`restaurant_erp` at `027`):** `010` is already recorded with its canonical SHA-256 → completely untouched; future `028+` run normally.
   - **Fresh MariaDB 11.4 / 12.3:** Runs `001`–`009` verbatim → adapts `010` stmt 1 → runs `011`–`027` verbatim (`27/27` proven on MariaDB `11.4.9`).
   - **Future migrations (`029+`):** Written directly in dual-compatible SQL (CI/test gate runs both MySQL `8.4.7` and MariaDB `11.4.9`).
7. **Defensive note on `019_web_pos_checkout.sql:4`:** `DROP FOREIGN KEY orders_ibfk_2` **passed** on MariaDB `11.4.9` (`ordersHasFkDevice: true`). Leave it untouched unless `SHOW CREATE TABLE orders` on Hostinger `12.3.4` ever names the FK differently.

---

## 2. Empirical Proof — Local MariaDB `11.4.9` Probe (Disposable Temp DB)

Tested on existing local `wampmariadb64` (`127.0.0.1:3307`, `11.4.9-MariaDB`, `log_bin: 0`, `have_ssl: DISABLED`; temp DB `def11i_maria_probe_*` dropped cleanly):

| Check                                                                                                  | Result                                                                                                                      |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Unmodified `001`–`009`                                                                                 | **PASS** (9/9)                                                                                                              |
| Unmodified `010_sync_materialization_states.sql` stmt 1                                                | **FAIL** — `ER_PARSE_ERROR (1064)`: `You have an error in your SQL syntax ... near 'CHECK chk_sync_inbox_status' at line 3` |
| Adapted `001`–`027` (only `010` `DROP CHECK` → `DROP CONSTRAINT`)                                      | **PASS (`27/27`, `adaptedFail: null`)**                                                                                     |
| `019_web_pos_checkout.sql` (`DROP FOREIGN KEY orders_ibfk_2`)                                          | **PASS** (`fk_orders_pos_device` present in `SHOW CREATE TABLE orders`)                                                     |
| `001` & `025` immutability triggers (`prevent_stock_movement_delete`, `prevent_stock_movement_update`) | **PASS** (both created cleanly under `log_bin: 0`)                                                                          |
| `JSON_UNQUOTE(JSON_EXTRACT('{"actorUserId":null}', '$.actorUserId'))`                                  | `raw_unquoted_null: "null"`, `nullif_null: null`, `val_str: "abc"` — **exact match with MySQL 8.4**                         |
| `GET_LOCK` / `RELEASE_LOCK`                                                                            | **PASS** (`acquire: 1`, `release: 1`)                                                                                       |
| Session strict `sql_mode` rejecting invalid date `'not-a-date'`                                        | **PASS** (`strictBadDateRejected: true`)                                                                                    |

---

## 3. MySQL `8.4.7` vs MariaDB `12.3.4-MariaDB-log` Compatibility Matrix

| Feature                                                  | MySQL `8.4.7` (Local) | MariaDB `11.4.9` (Probed)                     | Hostinger `12.3.4-MariaDB-log`                                | Strategy                                             |
| -------------------------------------------------------- | --------------------- | --------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| Migrations `001`–`009`, `011`–`027`                      | PASS                  | **PASS**                                      | Needs staging dry-run                                         | Keep single file stream                              |
| Migration `010` stmt 1 (`DROP CHECK`)                    | PASS                  | **FAIL `1064`** (passes w/ `DROP CONSTRAINT`) | **Incompatible unmodified**                                   | Option C allowlisted adapter                         |
| `CHECK` constraints (`61` defs)                          | Enforced              | **Enforced**                                  | Supported (`10.2.1+`)                                         | Keep                                                 |
| `STORED` generated column + unique index (`008`)         | PASS                  | **PASS**                                      | Supported (`10.2+`)                                           | Keep                                                 |
| `AUTO_INCREMENT UNIQUE` non-PK (`009`)                   | PASS                  | **PASS**                                      | Supported                                                     | Keep                                                 |
| `JSON` columns & `JSON_EXTRACT`/`JSON_UNQUOTE`           | Native JSON           | LONGTEXT alias + `json_valid`                 | Same MariaDB behavior                                         | Keep; test `mysql2` parsing in full integration test |
| `DECIMAL(20,6)`, `BIGINT`, `DATETIME(3)`, `VARCHAR(191)` | PASS                  | **PASS**                                      | Supported                                                     | Keep                                                 |
| `utf8mb4_unicode_ci` collation                           | Compatible            | **PASS**                                      | Server default verified                                       | Keep (zero `utf8mb4_0900_ai_ci`)                     |
| Global `sql_mode`                                        | Strict                | Strict (WAMP default)                         | **Non-strict** (`NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`) | **Session-level strict `sql_mode`** (Section 4)      |
| `CREATE TRIGGER` + `log_bin`                             | Works locally         | PASS (`log_bin=0`)                            | **`-log` active — `ERROR 1419` risk!**                        | Verify on Hostinger (Section 5)                      |
| `GET_LOCK` / `RELEASE_LOCK`                              | PASS                  | **PASS**                                      | Needs concurrency test                                        | Verify on staging                                    |
| Verified TLS (`rejectUnauthorized: true`)                | Disabled locally      | `DISABLED` locally                            | **No CA/toggle in hPanel**                                    | Mandatory probe (Section 6)                          |

---

## 4. Session-Level Strict SQL Mode Plan (No Global Hostinger Changes)

Hostinger's global `sql_mode` is `NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION` — lacking strict enforcement. Without strict mode, MariaDB can silently truncate `VARCHAR` values, coerce bad dates to `0000-00-00`, or accept invalid decimals instead of rejecting transactions.

### Design (Future Implementation Phase — Not Yet Edited)

1. **Apply per session in `apps/api/src/db/mysql.ts` (never `SET GLOBAL`):**
   - Use **`STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`** on MariaDB (note: `NO_AUTO_CREATE_USER` was removed in MySQL 8.0, so on MySQL 8.4 use **`STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`** — or detect engine on connect and omit `NO_AUTO_CREATE_USER` on MySQL 8.4!).
   - **Important `mysql2` pool race-condition safeguard:** Do **not** rely solely on fire-and-forget `pool.on('connection', (conn) => conn.query(...))` without guaranteeing ordering — instead, either queue `SET SESSION sql_mode = ...` synchronously on the `mysql2` callback connection stream inside `pool.on('connection', ...)` (`mysql2` serializes FIFO commands on that connection before releasing it back to the caller!) **and** verify with an integration test that the very first pooled query runs in strict mode.
   - Verify no existing legitimate query in `apps/api` violates strict mode (zero `0000-00-00` dates, zero implicit division-by-zero, zero oversized strings).
2. **Also apply in `migrate.ts` and `cron-sweep.ts`** automatically because both use `getMysqlPool()`!
3. **Test assertions:** Invalid date (`'not-a-date'`), out-of-range decimal, `VARCHAR` overflow, and division by zero must reject with SQL errors on **both** MySQL `8.4.7` and MariaDB `11.4.9`.

---

## 5. Trigger & Binary Logging Requirements (`12.3.4-MariaDB-log`)

- **MariaDB 12.3 rule (verified in MariaDB docs):** When binary logging is enabled (`log_bin=1`, indicated by Hostinger's `-log` suffix), `CREATE TRIGGER` fails with:
  > `ERROR 1419 (HY000): You do not have the SUPER privilege and binary logging is enabled (you *might* want to use the less safe log_bin_trust_function_creators variable)`
  - Having database-level **`TRIGGER` privilege alone is NOT sufficient** when `log_bin=1` **and** `log_bin_trust_function_creators=0`!
  - Shared-hosting users cannot grant global `SUPER` or run `SET GLOBAL log_bin_trust_function_creators=1`.
- **Two possibilities on Hostinger:**
  1. Hostinger sets `log_bin_trust_function_creators=1` globally (common on shared MariaDB hosts) → `001` & `025` triggers install cleanly with hPanel's `TRIGGER` grant.
  2. Hostinger keeps `log_bin_trust_function_creators=0` → `CREATE TRIGGER` fails with `ERROR 1419` (hard shared-hosting blocker for DB-level immutability triggers).
- **Required pre-staging check (non-destructive, 10 seconds once authorized on a disposable Hostinger test DB or via Hostinger Support):**
  - Check `SELECT @@log_bin, @@log_bin_trust_function_creators;` (read-only) — if `log_bin=1` and `trust_creators=0`, **ask Hostinger Support** whether trigger creation is allowed; otherwise move production DB to a TLS-capable managed MySQL 8.4 / MariaDB host that supports `TRIGGER` + verified TLS.
  - **Do NOT silently drop `prevent_stock_movement_delete` / `prevent_stock_movement_update`** without explicit security/accounting sign-off.

---

## 6. Verified TLS Strategy (`apps/api/src/db/mysql.ts`)

Current production policy in [`apps/api/src/db/mysql.ts`](../apps/api/src/db/mysql.ts) stays **unchanged and unweakened**:

- `NODE_ENV=production` rejects `MYSQL_SSL=false` even for `127.0.0.1`.
- `MYSQL_SSL=true` enforces `{ rejectUnauthorized: true }` (or `{ ca, rejectUnauthorized: true }` via `MYSQL_SSL_CA_PATH`).

### Hostinger Decision Tree (Zero Weakening)

1. **Test 1 — Local endpoint (`127.0.0.1:3306`) with `rejectUnauthorized: true`:** Probe from staging SSH using `mysql2`. (If Hostinger serves no TLS or a self-signed cert mismatched to `127.0.0.1`, this will fail as expected — **do NOT switch to `MYSQL_SSL=false` or `rejectUnauthorized: false`**.)
2. **Test 2 — Remote/hostname endpoint (`<host>.hstgr.io:3306`) with `rejectUnauthorized: true`:** Test whether the server certificate matches `<host>.hstgr.io` and chains to Linux system CAs (`/etc/ssl/certs`). Note: confirm `External connections` policy and latency if loopback TLS is unavailable.
3. **Test 3 — Custom CA bundle (`MYSQL_SSL_CA_PATH`):** Ask Hostinger Support if a downloadable MariaDB CA certificate exists.
4. **Fallback if Hostinger shared MariaDB offers NO verifiable TLS:** **Use an external managed MySQL `8.4` database with documented CA TLS** (e.g., AWS RDS, PlanetScale/Aiven/DigitalOcean Managed MySQL, or Hostinger VPS) while keeping API/Web on Hostinger Business — this simultaneously solves **engine parity (`8.4` = local)**, **verified TLS**, **strict `sql_mode`**, and **`TRIGGER` creation**!

---

## 7. Dual-Engine Isolated Test Plan (Before Any Staging Migration)

Run against **disposable temp databases only** (`def11i_*` / `dual_*`, dropped on exit; **never** `restaurant_erp`):

| Test Suite                                                                                           | Engine A: Local MySQL `8.4.7` (`:3306`) | Engine B: Local MariaDB `11.4.9` (`:3307`)            | Engine C: Hostinger `12.3.4-MariaDB-log` (Staging) |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------- | -------------------------------------------------- |
| Fresh migrations `001`–`027` + checksum verification (`mysqlStatus`)                                 | PASS (existing)                         | **Run after Option C impl** (`27/27` already probed!) | Disposable staging DB                              |
| Existing `027` re-run idempotency (`0` changes, checksums match)                                     | Required                                | Required                                              | Required                                           |
| `010` exact file SHA-256 unchanged                                                                   | Required                                | Required                                              | Required                                           |
| Trigger enforcement (`UPDATE`/`DELETE` `stock_movements` blocked)                                    | Required                                | Required                                              | **Mandatory (`-log` test)**                        |
| `CHECK` constraints (`paper_width_mm=99`, negative qty, invalid channel)                             | Required                                | Required                                              | Smoke test                                         |
| `008` `STORED` generated column + duplicate default printer rejection                                | Required                                | Required                                              | Smoke test                                         |
| `JSON` snapshots (`invoice_snapshot`, `event_snapshot`, `NULLIF` null handling)                      | Required                                | Required                                              | Smoke test                                         |
| Strict `sql_mode` (bad date, overflow decimal, long string rejected)                                 | Required                                | Required                                              | Mandatory                                          |
| `GET_LOCK` concurrent cron sweep (`1` ran, `1` `already_running`)                                    | Required                                | Required                                              | Mandatory                                          |
| Transaction rollback + WAC math + full `web-checkout` / `materialize` / `DEF-11B` / `DEF-11C` suites | Required                                | Required                                              | Smoke test                                         |

_(Note: Local MariaDB `11.4.9` is close to `12.3.4-MariaDB-log` but does not test `12.3.x` changes, `-log` binlog restrictions, or Hostinger TLS — Engine C staging remains mandatory.)_

---

## 8. Unresolved Hostinger Limitations & GO/NO-GO Verdict

- **Unresolved until SSH / Hostinger Support / staging:**
  1. Exact `@@log_bin` & `@@log_bin_trust_function_creators` values on Hostinger `12.3.4-MariaDB-log`.
  2. Whether `127.0.0.1:3306` or `<host>.hstgr.io:3306` supports verified TLS (`rejectUnauthorized: true`) or has a CA bundle.
  3. Whether `mysql2` + `argon2` + monorepo `Deploy from Git` + `next start` succeed under `120` `NPROC` / `3,072 MB` RAM.
  4. Difference between local MariaDB `11.4.9` and Hostinger `12.3.4-MariaDB-log`.
- **Verdicts:**
  - **Implementing Option C adapter + session strict `sql_mode` + dual-engine tests locally:** **`GO`** (once authorized; minimal, low-risk, zero change to `010` or `restaurant_erp`).
  - **Running migrations/staging on Hostinger MariaDB `12.3.4-MariaDB-log` today:** **`NO-GO`** until Option C is implemented and Hostinger confirms both `CREATE TRIGGER` (`ERROR 1419`) and verified TLS (`rejectUnauthorized: true`).
  - **Direct production launch:** **`NO-GO`** (per Sections R–V).

**Migration `028_discount_presets.sql` remains unapplied.**  
**Stopped after producing the plan — zero implementation or deployment performed.**
