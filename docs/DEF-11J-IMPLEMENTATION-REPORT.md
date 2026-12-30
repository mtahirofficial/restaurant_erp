# DEF-11J — Option C Dual-Engine Migration Compatibility Implementation Report

**Project:** `E:\restaurant`  
**Date:** 2026-12-30  
**Scope:** Implement Option C narrow MariaDB adapter, explicit `SELECT VERSION()` engine detection, session-level strict `sql_mode`, and dual-engine regression tests (`MySQL 8.4.7` + `MariaDB 11.4.9`).  
**Deployment / Safety:** Local implementation and isolated testing only. Zero edits to `010_sync_materialization_states.sql` or any prior migration, zero edits to recorded migration history/checksums, migration `028_discount_presets.sql` remains **unapplied**, working `restaurant_erp` and Desktop AppData SQLite untouched, zero `.env` / secret / TLS / ACL / Hostinger changes, zero deployments, zero Git staging/commits/pushes.

---

## 1. Files Changed

| File                                                                                        | Change                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`apps/api/src/db/mysql-engine.ts`](../apps/api/src/db/mysql-engine.ts)                     | **New.** Engine classification (`detectMysqlEngine`), engine-specific strict SQL modes, `queryMysqlEngine`, `ensureStrictSqlMode`, and the single-entry allowlisted `adaptMysqlMigrationStatements` adapter.                                                                                 |
| [`apps/api/src/db/mysql-sql.ts`](../apps/api/src/db/mysql-sql.ts)                           | Exported existing `stripLeadingComments` helper (reused by `mysql-engine.ts`).                                                                                                                                                                                                               |
| [`apps/api/src/db/mysql.ts`](../apps/api/src/db/mysql.ts)                                   | Added `attachStrictSqlMode` and `createMysqlPool`; `getMysqlPool()` now uses `createMysqlPool(...)`. TLS logic (`resolveMysqlSslConfig`, `buildMysqlPoolOptions`) is unchanged.                                                                                                              |
| [`apps/api/src/db/migrate.ts`](../apps/api/src/db/migrate.ts)                               | `migrateMysql` detects engine via `SELECT VERSION()`, logs engine/version, applies Option C adapter **before** writing `schema_migration_attempts`, enforces `SET SESSION sql_mode = ?` on the migration connection before DDL, and records canonical file SHA-256 checksums.                |
| [`apps/api/src/db/mysql-migrate.test.ts`](../apps/api/src/db/mysql-migrate.test.ts)         | Updated mock pools for `SELECT VERSION()` / `SET SESSION sql_mode = ?` and added unit tests covering engine detection ambiguity, strict SQL mode strings, Option C allowlist/drift fail-closed checks, canonical `010` checksum, and `attachStrictSqlMode` connection lifecycle/destruction. |
| [`apps/api/src/db/dual-engine.mysql.test.ts`](../apps/api/src/db/dual-engine.mysql.test.ts) | **New.** Opt-in live dual-engine regression suite targeting disposable `def11j_<engine>_<hex>` databases (migrations `001`–`027` only; `028` excluded).                                                                                                                                      |
| [`apps/api/package.json`](../apps/api/package.json)                                         | Registered `src/db/dual-engine.mysql.test.ts` in the `test` script (skips cleanly unless `MYSQL_DUAL_TEST_ADMIN_URL` / `MARIADB_DUAL_TEST_ADMIN_URL` is set).                                                                                                                                |

**Unchanged by rule:** `database/mysql/migrations/*` (`git diff --stat database/mysql/migrations/` returned empty), `.env` files, TLS enforcement, business logic, WAC calculations, sync contracts, and Web/Desktop runtime independence.

---

## 2. Engine Detection & Exact Option C Adapter Behavior

### Engine Detection (`SELECT VERSION() AS version`)

- Classifies strictly from `SELECT VERSION()` output — **never** from hostname, port, or configuration.
- Returns `'mariadb'` only for versioned strings containing `MariaDB` (e.g., `11.4.9-MariaDB`, `12.3.4-MariaDB-log`, `5.5.5-10.11.6-MariaDB`) with no conflicting engine markers.
- Returns `'mysql'` only for Oracle MySQL-formatted versions (`5.x`, `8.x`, `9.x`, optional `-log` / `-commercial` / `-enterprise` / `-debug` / `-gpl` / Ubuntu / Debian suffixes) with no conflicting engine markers.
- Throws `MysqlEngineDetectionError` (fail-closed) on non-string, empty, bare ambiguous versions (e.g., `11.4.9`, `12.3.4`), conflicting markers (`8.4.7-MariaDB-MySQL`), or unsupported forks (`Percona`, `TiDB`, `8.0.35-27`, `8.4.7-custom-fork`).

### Allowlisted Transformation (`MARIADB_010_ADAPTER_ID = 'mariadb-010-drop-check-to-constraint'`)

- **Only** executes when `engine === 'mariadb'` AND `file === '010_sync_materialization_states.sql'`.
- Verifies the **first** `ALTER TABLE sync_inbox` statement is at statement index `0`, strips leading `--`/`/* */` comments solely to inspect the statement body, and requires **exact** equality:
  - Expected: `ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status`
  - Executed on MariaDB only: `ALTER TABLE sync_inbox DROP CONSTRAINT chk_sync_inbox_status`
- Preserves leading comments and leaves every other statement untouched.
- **Fail-closed:** Any drift in statement text or position throws **before** inserting into `schema_migration_attempts` or running DDL.
- **MySQL 8.4:** Returns `adapterId: null` and executes the verbatim original statement.
- **Non-`010` files:** Never rewritten on either engine.
- **Logging:** Emits non-sensitive diagnostic line only:
  - `[migrate] engine=mariadb version=<version> adapter=mariadb-010-drop-check-to-constraint file=010_sync_materialization_states.sql statement=1`

---

## 3. Session Strict SQL Mode & Initialization Ordering

- **MariaDB:** `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`
- **Oracle MySQL 8.4:** `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` (omits obsolete `NO_AUTO_CREATE_USER`).
- **Global SQL mode:** Never modified (verified `@@GLOBAL.sql_mode` unchanged before and after tests on both engines).

### Ordering Guarantee (`attachStrictSqlMode` in `mysql.ts`)

1. Wraps `corePool.getConnection` once per pool (guarded by `WeakSet`), covering `pool.query()`, `pool.execute()`, `pool.getConnection()`, and transaction connections identically.
2. On a newly created physical connection (or every borrow when `resetOnRelease: true`), executes `SELECT VERSION() AS version` → `detectMysqlEngine()` → `SET SESSION sql_mode = ?` **before** returning the connection to the caller.
3. If detection is ambiguous or either query fails, calls `conn.destroy()` (releasing the pool slot cleanly) and rejects the caller before any application query executes.
4. Marks initialized connections in a `WeakSet` so reused pooled connections skip duplicate round trips while retaining strict `@@SESSION.sql_mode`.
5. `migrateMysql` additionally calls `ensureStrictSqlMode(connection, engine)` right after `pool.getConnection()` and before `INSERT INTO schema_migration_attempts`, guaranteeing strict mode even if handed a raw `mysql.createPool(...)`.

---

## 4. Migration Checksum Proof

- **`010_sync_materialization_states.sql` canonical SHA-256** (disk file untouched, recorded identically on working MySQL `8.4.7`, disposable MySQL `8.4.7`, and disposable MariaDB `11.4.9`):
  - `b372c0457b40bf22b0cec1b041b7ecc99441f687f2e6d9c3af1a50a3fe542dd4`
- **`pnpm.cmd --filter @restaurant/api db:mysql:status` (working `restaurant_erp`, read-only):**
  - **27/27** migrations (`001`–`027`) healthy, checksums verified, `MySQL connection is healthy`.
  - Migration `028_discount_presets.sql` remains **unapplied**.
- **Working DB post-test read-only safety check:**
  - `leftoverDef11jDbs: 0` on both `mysql-3306` and `mariadb-3307`.
  - Working DB unchanged: `migrationCount: 27`, `maxVersion: "027"`, `orderCount: 19`, `orderTotalMinor: "3203000"`.

---

## 5. Dual-Engine & Workspace Verification Results

### Live Dual-Engine Regression Suite (`src/db/dual-engine.mysql.test.ts`)

| Engine                                      | Result                                  | Duration | Disposable DBs Leftover |
| ------------------------------------------- | --------------------------------------- | -------- | ----------------------- |
| Oracle MySQL `8.4.7` (`127.0.0.1:3306`)     | **PASS (`1/1`, `0 fail`, `0 skipped`)** | `14.01s` | `0`                     |
| MariaDB `11.4.9-MariaDB` (`127.0.0.1:3307`) | **PASS (`1/1`, `0 fail`, `0 skipped`)** | `6.75s`  | `0`                     |

Both engines passed all assertions against fresh disposable databases migrated `001`–`027` (`028` excluded):

- Migration `001`–`027` execution + idempotent re-run + all `27/27` canonical SHA-256 checksums.
- Option C adapter emitted exactly 1 log on MariaDB and 0 on MySQL; unmodified `ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status` confirmed to fail with `ER_PARSE_ERROR` (`1064`) on MariaDB.
- Strict `@@SESSION.sql_mode` verified across `pool.query`, `pool.execute`, `getMysqlPool()`, newly acquired connection, reused connection (identical `threadId`), transaction connection, and raw migration runner pool; `@@GLOBAL.sql_mode` unchanged.
- Strict rejections: invalid date `'not-a-date'`, oversized `organizations.code` (`200` chars > `191`), out-of-range decimal (`99999999999999999999.999999`), negative `inventory_balances.quantity` `CHECK`.
- Triggers: `prevent_stock_movement_delete` (`001`) and `prevent_stock_movement_update` (`025`) present and block `DELETE` / `UPDATE`.
- Migration `019` FK: `fk_orders_pos_device` present, `device_id = NULL` web order accepted, nonexistent `device_id` rejected with `ER_NO_REFERENCED_ROW_2`.
- JSON: `JSON_UNQUOTE(JSON_EXTRACT(...))` + `NULLIF(..., 'null')` matches MySQL `8.4`; invalid JSON rejected.
- `GET_LOCK` / `RELEASE_LOCK`: mutual exclusion across two connections (`1` / `0` / `1` / `1` / `1`).
- WAC & inventory invariants via `checkoutWebPos`: concurrent idempotent checkout, single `stock_movements` / `customer_invoices` row, exact `9.000000` balance & `90000` value, `INSUFFICIENT_STOCK` rollback.
- Sync materialization: out-of-order `customer.update` → `pending_application`, `customer.create` → both `applied`, duplicate `acceptEvent` → `duplicate: true`, concurrent `inventory.adjustment` → both `applied` with 1 movement (`11.000000`, `110000`), conflicting adjustment → `conflict` with 0 movements written.

### Workspace Validation Commands

| Check                                                                        | Exact Result                                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dual-engine.mysql.test.ts` (live MySQL `8.4.7` + MariaDB `11.4.9`)          | **2 pass, 0 fail, 0 skipped** (`exit 0`)                                                                                                                                                    |
| `pnpm.cmd --filter @restaurant/api test` (default env)                       | **131 total: 127 pass, 0 fail, 4 skipped** (`dual-engine` MySQL & MariaDB, `materialize.mysql.test.ts`, `web-checkout.mysql.test.ts` opt-in skips; `exit 0`)                                |
| Targeted re-run after TS7006 fix (`mysql-migrate.test.ts` + `mysql.test.ts`) | **18 pass, 0 fail, 0 skipped** (`exit 0`)                                                                                                                                                   |
| `pnpm.cmd test:env-safety`                                                   | **7 pass, 0 fail** (`exit 0`)                                                                                                                                                               |
| `pnpm.cmd --filter @restaurant/api db:mysql:status`                          | **27/27 checksums verified healthy** (`exit 0`)                                                                                                                                             |
| `pnpm.cmd typecheck`                                                         | Packages, `apps/web`, `apps/desktop` passed; initial `apps/api` hit `TS7006` on `CallbackConnection.query` overloads → fixed in `mysql.ts`; `apps/api typecheck` re-run **PASS (`exit 0`)** |
| `pnpm.cmd build`                                                             | Packages & `apps/web` passed initially; after `mysql.ts` overload fix, `apps/api build` & `apps/desktop build` re-run **PASS (`exit 0`)**                                                   |
| `pnpm.cmd lint` (+ targeted `eslint apps/api/src/db/mysql.ts`)               | **PASS (`exit 0`)**                                                                                                                                                                         |
| `pnpm.cmd format:check`                                                      | **PASS (`All matched files use Prettier code style!`, `exit 0`)**                                                                                                                           |

---

## 6. Remaining MariaDB `12.3.4-MariaDB-log` Risks & Readiness Score

- **Still unverified until Hostinger SSH / Support / disposable staging test:**
  1. `@@log_bin` & `@@log_bin_trust_function_creators` on Hostinger `12.3.4-MariaDB-log` (`CREATE TRIGGER` fails with `ERROR 1419` if `log_bin=1` and `trust_creators=0` without `SUPER`).
  2. Verified TLS (`rejectUnauthorized: true`) on Hostinger's database endpoint or availability of a CA bundle (`MYSQL_SSL=false` remains forbidden in production).
  3. Any behavioral delta between probed MariaDB `11.4.9` and Hostinger `12.3.4-MariaDB-log`.
  4. Non-DB Hostinger checks: `node -v >= 22.13.0`, Linux `argon2` load, `next start` under `120` `NPROC` / `3,072 MB` RAM, SMTP `465` send test & expiring email trial.
  5. Manual/hardware checks: native Tauri GUI, live AppData sync, physical `58mm`/`80mm` printer output.
- **Readiness score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`) — Option C closes the local implementation gap cleanly, while Hostinger `12.3.4-MariaDB-log` staging blockers remain open.
- **Note:** During the first `apps/api` test run, the new `attachStrictSqlMode` overload fix only changed TypeScript interface annotations (zero runtime behavior change); `mysql-migrate.test.ts` + `mysql.test.ts` (`18/18`), `apps/api` typecheck/build, `apps/desktop` build, and `eslint` on `mysql.ts` all passed after that edit.

**Stopped after local implementation and regression testing — no Hostinger deployment performed.**
