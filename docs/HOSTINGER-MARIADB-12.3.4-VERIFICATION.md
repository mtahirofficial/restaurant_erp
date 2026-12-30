# Hostinger MariaDB 12.3.4 Runtime & Security Verification (DEF-11K)

**Project:** `E:\restaurant`  
**Date:** 2026-12-30  
**Mode:** Strictly read-only Hostinger inspection + local DEF-11J code review + documentation lookup. **Zero databases/tables/users/privileges/settings created or modified, zero migrations executed, zero SSH activation, zero deployments, zero `.env` / secret / TLS / ACL / Git changes.** Migration `028_discount_presets.sql` remains **unapplied**. All database names, usernames, emails, hostnames, IPs, and credentials are redacted.

---

## 1. Read-Only Hostinger MariaDB Query Results (Visually Confirmed)

Executed strictly read-only via the authenticated Hostinger hPanel → phpMyAdmin (`5.2.2`, top bar `Server: 127.0.0.1:3306`) session and visually confirmed across all five columns in `final_step_197.png`:

```sql
SELECT
  VERSION() AS version,
  @@version_comment AS version_comment,
  @@sql_mode AS global_sql_mode,
  @@log_bin AS log_bin,
  @@log_bin_trust_function_creators AS log_bin_trust_function_creators;
```

| Column                            | Exact Value                                      | Significance                                                                                                             |
| --------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `version`                         | **`12.3.4-MariaDB-log`**                         | Hostinger Business runs MariaDB `12.3.4` (NOT Oracle MySQL `8.4.7`).                                                     |
| `version_comment`                 | **`MariaDB Server`**                             | Official MariaDB server build.                                                                                           |
| `global_sql_mode`                 | **`NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`** | **Non-strict globally** — must NOT be changed globally on Hostinger; mitigated by DEF-11J per-session strict `sql_mode`. |
| `log_bin`                         | **`0`**                                          | **Binary logging is OFF.** Reverses the earlier DEF-11H/DEF-11I assumption that `-log` meant binary logging was active.  |
| `log_bin_trust_function_creators` | **`0`**                                          | Irrelevant while `log_bin = 0` (`ERROR 1419` only fires when binary logging is enabled).                                 |

### Analysis of `-log` Suffix & Trigger Risk

- Per MariaDB documentation, the `-log` suffix is appended whenever **any** of the general query log, slow query log, **or** binary log is enabled.
- Because `@@log_bin = 0` is directly confirmed, **`ERROR 1419` (`SUPER` privilege / `log_bin_trust_function_creators`) does NOT block `CREATE TRIGGER` under the current server configuration**, even though `@@log_bin_trust_function_creators = 0`.
- `TRIGGER` privilege is explicitly selectable under hPanel `Databases → Access → Change → Choose privileges → Advanced` (`DEF-11G`).
- **Residual watch item:** Confirm with actual `CREATE TRIGGER` execution on a disposable staging DB, and note that if Hostinger ever enables `log_bin = 1` in a future server change without raising `log_bin_trust_function_creators = 1`, creating **new** triggers would require Hostinger Support confirmation.

---

## 2. TLS Verification Investigation

| Check Item                                   | Status                      | Evidence / Analysis                                                                                                                                                |
| -------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TLS toggle / cipher indicator in hPanel      | **NOT VISIBLE**             | Hostinger hPanel `Databases` and `Database details` expose no SSL/TLS toggle, certificate info, or CA download.                                                    |
| TLS indicator in phpMyAdmin `5.2.2`          | **NOT VISIBLE**             | Hostinger's phpMyAdmin Home screen omits the standard `"Database server"` card (only `Server: 127.0.0.1:3306` appears in the top bar).                             |
| TLS support on `127.0.0.1:3306`              | **`REQUIRES STAGING TEST`** | Cannot be proven read-only without a live Node/`mysql2` handshake over SSH/staging. Loopback servers often omit TLS or present a hostname-mismatched certificate.  |
| Remote database TLS support (`<host>:3306`)  | **`REQUIRES STAGING TEST`** | Public Hostinger docs state remote connections require `Remote MySQL` allowlisting and the server **hostname** (not IP) to avoid certificate CN mismatch.          |
| Trusted CA certificate bundle availability   | **`REQUIRES STAGING TEST`** | No downloadable shared-hosting MariaDB CA bundle was found in hPanel or Hostinger support docs; check whether `<host>:3306` chains to `/etc/ssl/certs` on staging. |
| Certificate hostname verification (`mysql2`) | **MANDATORY (unchanged)**   | [`apps/api/src/db/mysql.ts`](../apps/api/src/db/mysql.ts) enforces `rejectUnauthorized: true` and forbids `MYSQL_SSL=false` in production — **zero weakening**.    |

**Fallback if Hostinger shared MariaDB lacks verifiable TLS:** Ask Hostinger Support for a CA bundle or valid TLS hostname. If unavailable, provision an external managed MySQL `8.4` database with documented CA TLS (which simultaneously aligns engine parity with local MySQL `8.4.7`, strict global `sql_mode`, and `TRIGGER` support) rather than weakening `mysql.ts`.

---

## 3. DEF-11J Implementation Review

Read-only review verified all four files:

| File                                                                                        | Verified Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Status   |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [`apps/api/src/db/mysql-engine.ts`](../apps/api/src/db/mysql-engine.ts)                     | `detectMysqlEngine` classifies strictly from `SELECT VERSION()` and throws `MysqlEngineDetectionError` on empty, non-string, bare ambiguous versions (`11.4.9`, `12.3.4`), conflicting markers, or forks. `adaptMysqlMigrationStatements` checks `engine !== 'mariadb' \|\| file !== '010_sync_materialization_states.sql'`, requires first `ALTER TABLE sync_inbox` at index `0`, requires exact body equality `ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status`, rewrites only to `DROP CONSTRAINT`, preserves leading comments, and logs non-sensitive adapter ID.                                                                                                    | **PASS** |
| [`apps/api/src/db/mysql.ts`](../apps/api/src/db/mysql.ts)                                   | `resolveMysqlSslConfig` unchanged (`rejectUnauthorized: true` mandatory in production and on remote hosts; `MYSQL_SSL=false` rejected in production; `MYSQL_SSL_CA_PATH` paired with `rejectUnauthorized: true`). `attachStrictSqlMode` runs `SELECT VERSION()` + `SET SESSION sql_mode = ?` on every new physical connection via `corePool.getConnection` (destroying on failure/ambiguity) before caller queries, transactions, or migrations; reused connections keep strict mode without extra round trips.                                                                                                                                                                  | **PASS** |
| [`apps/api/src/db/migrate.ts`](../apps/api/src/db/migrate.ts)                               | `queryMysqlEngine(pool)` runs first; `canonicalChecksum = checksum(sql)` hashes unmodified disk bytes; `adaptMysqlMigrationStatements` runs **before** `schema_migration_attempts` INSERT (fail-closed without dirty attempt records); `ensureStrictSqlMode(connection, engine)` runs immediately after `pool.getConnection()` and before attempt/DDL execution; canonical SHA-256 stored in `schema_migrations`. _(Minor observation: bootstrap `CREATE TABLE IF NOT EXISTS schema_migrations` / `schema_migration_attempts` run on `pool` directly — guaranteed strict when called via `getMysqlPool()` / `createMysqlPool()`, harmless fixed DDL if called with a raw pool.)_ | **PASS** |
| [`apps/api/src/db/dual-engine.mysql.test.ts`](../apps/api/src/db/dual-engine.mysql.test.ts) | Copies strictly `001`–`027` (`028` excluded), tests both Oracle MySQL `8.4.7` (`:3306`) and MariaDB `11.4.9` (`:3307`), validates canonical checksums, raw `DROP CHECK` `1064` error on MariaDB, adapter logging, strict mode across all 5 connection types, invalid coercions, triggers, `019` FK, JSON `NULLIF`, `GET_LOCK`, `checkoutWebPos` WAC/idempotency, and sync materialization. Drops only `def11j_<engine>_<hex>` DBs it created.                                                                                                                                                                                                                                    | **PASS** |

---

## 4. Hostinger Runtime Requirements Review

Evidence combined from DEF-11G (`HOSTINGER-ACCOUNT-VERIFICATION-REPORT.md`) and DEF-11K:

| Requirement                            | Evidence From hPanel (DEF-11G)                                                                                                                                                      | Status                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Node.js `22.x` / `24.x` (`>= 22.13.0`) | Plan supports `24.x, 22.x, 20.x, 18.x`; existing app on `22.x`. Exact patch not shown.                                                                                              | **`REQUIRES STAGING TEST`** (`node -v`)                                             |
| Linux `argon2` native loading          | `argon2@0.45.2` bundles `linux-x64` prebuild; host is CloudLinux `el9.x86_64`. Not yet loaded in Hostinger Node.                                                                    | **`REQUIRES STAGING TEST`**                                                         |
| Passenger numeric `PORT`               | Existing Express app sets numeric `PORT=5000`; no post-deploy custom start editor visible.                                                                                          | **`REQUIRES STAGING TEST`** (monorepo deploy)                                       |
| API + Next.js concurrent process usage | `50` sites allowed (`3` used), `Next.js` + `Express` + `pnpm` listed; actual combined footprint unmeasured.                                                                         | **`REQUIRES STAGING TEST`**                                                         |
| Cron absolute Node path                | hPanel hint shows `/opt/alt/alt-nodejs22/root/bin/node --env-file=...`; `*/5 * * * *` supported.                                                                                    | **VERIFIED** (path hint) / **`REQUIRES STAGING TEST`** (execution)                  |
| SMTP port `465`                        | Hostinger documents `smtp.hostinger.com:465` (`TLS/SSL`, `SMTP_SECURE=true`); active email plan is Free Trial (`Auto-renewal: Off`).                                                | **VERIFIED** (config) / **`REQUIRES STAGING TEST`** (live send + permanent mailbox) |
| Memory & `NPROC` limits                | `3,072 MB` RAM (peak `62 MB`), `120` Max Processes (`NPROC`, peak `3`), `2` CPU cores, `50 GB` disk (`1.39 GB` used), `600k` inodes (`57,377` used). Node HTTP timeout not visible. | **VERIFIED** (quotas) / **`REQUIRES STAGING TEST`** (under load)                    |

---

## 5. Final DEF-11K Verdicts

1. **MariaDB `12.3.4` compatibility:** **`GO (with isolated staging dry-run)`** — `12.3.4-MariaDB-log` confirmed; DEF-11J Option C adapter + session strict `sql_mode` implemented and proven `27/27` on local MariaDB `11.4.9`. Still needs `001`–`027` execution proof on actual `12.3.4-MariaDB-log` in a disposable staging DB.
2. **Trigger / binlog compatibility:** **`LOW RISK / CONDITIONAL GO (REQUIRES STAGING TEST)`** — **`@@log_bin = 0`** visually confirmed, so `ERROR 1419` does **not** apply under current server config even with `@@log_bin_trust_function_creators = 0`; `TRIGGER` privilege is selectable in hPanel. Confirm with actual `001` & `025` `CREATE TRIGGER` execution on a disposable staging DB.
3. **TLS compatibility:** **`REQUIRES STAGING TEST (UNRESOLVED BLOCKER)`** — Neither hPanel nor phpMyAdmin exposes TLS toggles, ciphers, or a CA bundle. Do **not** weaken `mysql.ts` (`rejectUnauthorized: true` remains mandatory; `MYSQL_SSL=false` forbidden in production).
4. **Isolated staging deployment authorization:** **`CONDITIONAL GO FOR ISOLATED STAGING ONLY`** (disposable test DB + test apps; **NO production data, NO changes to live websites**) — sufficient to authorize a controlled staging probe specifically to test:
   - `mysql2` TLS handshake (`rejectUnauthorized: true`) against `127.0.0.1:3306` and remote hostname (or request CA bundle from Hostinger Support).
   - `node -v >= 22.13.0`, `argon2` load, monorepo deploy/start entrypoints (`dist/apps/api/src/index.js` + `next start`), numeric `PORT`, `NPROC`/RAM footprint, cron execution, and SMTP `465`.
   - Disposable `001`–`027` migration dry-run including `001` & `025` triggers on `12.3.4-MariaDB-log`.
   - **Production launch remains `NO-GO`** until verified TLS succeeds (or an external managed TLS-capable MySQL `8.4` DB is used), staging passes, and native Tauri GUI / live AppData sync / physical `58mm`/`80mm` printer acceptance pass.

- **Readiness score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`) — `@@log_bin = 0` removes a major hypothetical risk, while TLS and actual `12.3.4` staging execution remain unverified.
- **Migration `028_discount_presets.sql`:** Remains **unapplied**.

**Stopped after read-only verification — waiting for explicit authorization before any SSH activation or staging deployment.**
