# Hostinger Business Deployment, Rollback & Manual Acceptance Package

**Project:** `E:\restaurant`  
**Target Hosting:** Hostinger Business shared hosting (**no VPS, no Redis, no WebSockets, no permanent workers**)  
**Status:** Pre-deployment package only. **No real secrets are included.** Verify Hostinger account-specific behavior on staging before serving live customers.

> **Git Safety Note (Resolved in DEF-11E):** `.gitignore` now ignores `/backups/` and `/*.sql` in addition to `.env*`, `*.pem`, `*.key`, `*.db`, `*.sqlite`, and `apps/api/data/`. Continue keeping backups and dumps outside Git.

---

## 1. Architecture & Shared-Hosting Constraints

| Component           | Entry / Output                                                                           | Runtime Requirements                                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Express API         | `apps/api/dist/apps/api/src/index.js` (`2,185` B; ignore stale `apps/api/dist/index.js`) | Node.js `>=22.13.0` (tested on `v24.14.1`), `cwd = apps/api`, native `argon2` addon (`linux-x64` prebuild bundled), outbound/local MySQL TLS, `dotenv` loads `.env` from `cwd`  |
| API Cron Sweeper    | `apps/api/dist/apps/api/src/sync/cron-sweep.js` (`1,393` B)                              | Scheduled CLI every 5 min (`cwd = apps/api`), uses MySQL `GET_LOCK` + optimistic claims, no `tsx` required; pass `--env-file=<path>` if hPanel stores `.env` outside `apps/api` |
| MySQL Migration CLI | `apps/api/dist/apps/api/src/db/cli.js` (`2,067` B)                                       | Must run with `cwd = apps/api` (`path.resolve(process.cwd(), '../..')` finds `database/mysql/migrations`)                                                                       |
| Next.js Web App     | `apps/web/.next` (`187.85 MB` incl. cache; `pnpm --filter @restaurant/web start`)        | Standard `next start` (not `output: 'standalone'`); `next.config.ts` aliases `../../packages/business-logic/src/*.ts` at build time                                             |
| Desktop POS (Tauri) | Native installer (`apps/desktop/src-tauri`)                                              | Completely independent of Web POS; uses local SQLite (`001→029`) + HTTPS Express API only                                                                                       |

**Key codebase notes verified during DEF-11D:**

- `apps/api/src/index.ts` & `http.ts` validate `PORT` as an integer `1..65535`. If Hostinger Passenger supplies a Unix socket string (`passenger` / path), startup validation will reject it — verify how your Hostinger Node.js app injects `PORT` before launch.
- `apps/api/dist/index.js` is a stale top-level artifact from an older `tsconfig`; always run **`apps/api/dist/apps/api/src/index.js`**.
- `apps/api/package.json` uses `"type": "module"`, and `apps/api/dist/` includes compiled `packages/{business-logic,types,validation}/src/*.js` under `dist/packages/`. Deploy with the workspace intact (`pnpm install --frozen-lockfile --prod`).
- Cookies (`access_token`, `refresh_token`, `csrf_token`) are hardcoded `secure: true; sameSite: 'none'`. Both Web and API **must** be served over HTTPS (e.g. `https://app.<domain>` and `https://api.<domain>`).
- `NODE_ENV=production` rejects `MYSQL_SSL=false` and requires verified TLS (`rejectUnauthorized: true`). Never bypass certificate verification.

---

## 2. Production Environment-Variable Checklist (Placeholders Only)

### A. API (`apps/api/.env` — never commit; `chmod 600`)

```dotenv
NODE_ENV=production
PORT=<HOSTINGER_ASSIGNED_NUMERIC_PORT>
CORS_ORIGIN=https://app.<your-domain>,http://tauri.localhost,tauri://localhost
AUTH_ACCESS_SECRET=<FRESH_RANDOM_SECRET_MIN_32_CHARS>
# Required (>=32 chars) only if using HTTPS cron instead of CLI cron:
SYNC_CRON_SECRET=<FRESH_RANDOM_SECRET_MIN_32_CHARS>
# Use EITHER a file outside public webroot (chmod 600) OR inline PEM env var:
AUTH_OFFLINE_PRIVATE_KEY_PATH=/home/<user>/secrets/offline-private.pem
# AUTH_OFFLINE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
# Maps "true" -> 1 proxy hop (or specify integer 1..3 matching Hostinger proxy chain):
AUTH_TRUST_PROXY=true

MYSQL_HOST=<HOSTINGER_MYSQL_HOST>
MYSQL_PORT=3306
MYSQL_DATABASE=<PROD_DB_NAME>
MYSQL_USER=<RUNTIME_LEAST_PRIVILEGE_DB_USER>
MYSQL_PASSWORD=<STRONG_DB_PASSWORD>
MYSQL_SSL=true
# Optional if Hostinger MySQL uses a custom CA chain:
# MYSQL_SSL_CA_PATH=/home/<user>/secrets/mysql-ca.pem
MYSQL_CONNECTION_LIMIT=5

SMTP_HOST=<SMTP_HOST>
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<SMTP_USER>
SMTP_PASSWORD=<SMTP_PASSWORD>
SMTP_FROM="Restaurant ERP <no-reply@<your-domain>>"
```

### B. Web Build-Time (`apps/web/.env.production` or build env — never commit)

```dotenv
NEXT_PUBLIC_API_URL=https://api.<your-domain>
NEXT_PUBLIC_SYNC_POLL_MS=8000
```

### C. Desktop Build-Time (`apps/desktop/.env.production` — never commit)

```dotenv
VITE_API_URL=https://api.<your-domain>
VITE_POS_DEVICE_ID=<REGISTERED_DEVICE_UUID_PER_TERMINAL>
VITE_AUTH_OFFLINE_PUBLIC_KEY=<MATCHING_RSA_3072_PUBLIC_KEY_PEM_OR_BASE64>
```

> Generate secrets securely (never reuse local dev values or `.env.example` placeholders):
> `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`  
> Generate a 3072-bit (or 4096-bit) RSA key pair outside the repo (`chmod 600 offline-private.pem`); only the **public** key goes into Desktop builds.

---

## 3. MySQL Least-Privilege Permissions & Migration Order

### Database Users

- **Migration / Admin user (one-time per release, not used by running API):**
  `SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER`
  _(Verify on Hostinger that `TRIGGER` is permitted for `025_stock_movements_immutable.sql` and earlier trigger migrations.)_
- **Runtime API & Cron user (`MYSQL_USER` in `apps/api/.env`):**
  `SELECT, INSERT, UPDATE, DELETE, EXECUTE`
  _(No `DROP`, `ALTER`, `CREATE`, or `TRIGGER` rights required at runtime. `GET_LOCK`/`RELEASE_LOCK` work with standard session privileges.)_

### Migration Order

- Currently `database/mysql/migrations/` contains **`001_core.sql` through `028_discount_presets.sql`** (`28` files).
- **Important:** `cli.js mysql migrate` executes **every** unapplied `.sql` file in `database/mysql/migrations/`.
  - Local working `restaurant_erp` is at **`027`** (`028_discount_presets.sql` requires explicit approval before applying to working `restaurant_erp`).
  - For a release pinned at `027`, deploy from a release tag/artifact excluding `028_discount_presets.sql`; once approved, `028_discount_presets.sql` is purely additive (`CREATE TABLE discount_presets`).
- **Desktop SQLite (`001→029`):** Migrations `028_void_completed_orders.sql` and `029_fix_recipe_effective_timestamp.sql` are compiled into the Tauri binary (`apps/desktop/src-tauri/src/lib.rs`) and apply automatically on next Desktop startup without manual CLI steps.

---

## 4. Build & Deployment Commands

Keep timestamped release directories outside `public_html` (e.g. `/home/<user>/releases/<release-id>`), with a symlink `/home/<user>/current` and shared secrets stored in `/home/<user>/secrets/` and `/home/<user>/shared/`.

```bash
# 1. On build host or Hostinger SSH (Node >= 22.13.0, pnpm 11.25.0):
corepack enable
pnpm install --frozen-lockfile

# 2. Verify env-safety, build, and typecheck before switching release:
pnpm run test:env-safety
pnpm run build
pnpm run typecheck

# 3. Link persistent env & secrets into release (do NOT overwrite existing .env files):
ln -sfn /home/<user>/shared/api.env apps/api/.env
ln -sfn /home/<user>/shared/web.env.production apps/web/.env.production
# Confirm RSA key exists and has mode 0600:
ls -l /home/<user>/secrets/offline-private.pem

# 4. Run pre-migration backup & restore test (Section 5 below), THEN migrate:
cd apps/api
node dist/apps/api/src/db/cli.js mysql status
# Run ONLY after backup verification (and using migration user env):
node dist/apps/api/src/db/cli.js mysql migrate
node dist/apps/api/src/db/cli.js mysql status
cd ../..

# 5. Switch current release symlink atomically and restart Hostinger Node app(s):
ln -sfn /home/<user>/releases/<release-id> /home/<user>/current
# Restart API and Web apps in Hostinger hPanel (or Passenger restart trigger):
mkdir -p /home/<user>/current/apps/api/tmp && touch /home/<user>/current/apps/api/tmp/restart.txt
mkdir -p /home/<user>/current/apps/web/tmp && touch /home/<user>/current/apps/web/tmp/restart.txt
```

> **Note:** Confirm in Hostinger hPanel whether your plan supports running **two** concurrent Node.js apps (`api` + `web`). If limited to one Node.js app, deploy Web separately (e.g., another Node-capable app/host) while keeping `NEXT_PUBLIC_API_URL=https://api.<your-domain>` and `CORS_ORIGIN=https://app.<your-domain>`.

---

## 5. Pre-Migration Backup, Integrity & Restore-Test Procedure

```bash
# Run BEFORE every migration release (never commit dumps to Git!):
STAMP=$(date -u +%Y%m%d_%H%M%S)
BACKUP_DIR=/home/<user>/backups
mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"

mysqldump \
  --single-transaction --routines --triggers --events --set-gtid-purged=OFF \
  -h "<HOSTINGER_MYSQL_HOST>" -P 3306 -u "<BACKUP_USER>" -p \
  "<PROD_DB_NAME>" > "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sql"

# Checksum & non-empty check:
sha256sum "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sql" > "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sha256"
ls -lh "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sql"
tail -n 5 "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sql"  # Should show "-- Dump completed"

# Restore-test into a disposable staging DB (NEVER overwrite prod DB during verification):
mysql -h "<HOSTINGER_MYSQL_HOST>" -u "<ADMIN_USER>" -p -e "CREATE DATABASE \`verify_restore_${STAMP}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
mysql -h "<HOSTINGER_MYSQL_HOST>" -u "<ADMIN_USER>" -p "verify_restore_${STAMP}" < "$BACKUP_DIR/prod_pre_migrate_${STAMP}.sql"
mysql -h "<HOSTINGER_MYSQL_HOST>" -u "<ADMIN_USER>" -p -e "SELECT COUNT(*) AS migrations FROM \`verify_restore_${STAMP}\`.schema_migrations; SELECT COUNT(*) AS orders FROM \`verify_restore_${STAMP}\`.orders;"
mysql -h "<HOSTINGER_MYSQL_HOST>" -u "<ADMIN_USER>" -p -e "DROP DATABASE \`verify_restore_${STAMP}\`;"
```

Verify desktop SQLite backups (if backing up a live terminal) with SQLite's online backup API (`.backup`) rather than copying an active `.db` with live WAL sidecars.

---

## 6. Rollback Procedures

### A. API / Web Application Rollback (No Schema Change or Additive Migration)

```bash
# 1. Switch symlink back to previous verified release:
ln -sfn /home/<user>/releases/<previous-release-id> /home/<user>/current

# 2. Restart API and Web in hPanel / Passenger:
touch /home/<user>/current/apps/api/tmp/restart.txt
touch /home/<user>/current/apps/web/tmp/restart.txt

# 3. Re-run health checks (Section 8).
```

_(Additive migrations like `027` nullable `device_id` and `028` `discount_presets` are backward-compatible with `N-1` application code.)_

### B. Database Migration Failure or Corrupt Upgrade Rollback

- MySQL DDL auto-commits; `migrateMysql` records `schema_migration_attempts` (`running`/`failed`) and **blocks unsafe automatic replay**.
- **Do NOT delete `schema_migration_attempts` or run `DROP TABLE` blindly.**
- Put API into maintenance mode (stop Node app in hPanel), verify checksum of the pre-migration backup (`sha256sum -c`), restore into a **fresh** database (`prod_restore_<stamp>`), verify row counts & triggers (`prevent_stock_movement_update`, `prevent_stock_movement_delete`), swap database credentials/name, switch symlink to `<previous-release-id>`, restart, and inspect logs before reopening traffic.

---

## 7. Cron Recovery Setup (Every 5 Minutes)

### Preferred: CLI Cron (no HTTP secret exposed)

```cron
*/5 * * * * cd /home/<user>/current/apps/api && /opt/alt/alt-nodejs22/root/bin/node dist/apps/api/src/sync/cron-sweep.js --limit=20 >> /home/<user>/logs/sync-cron.log 2>&1
```

Confirm the exact Node binary path shown in hPanel Cron Jobs (e.g. `alt-nodejs22` or `alt-nodejs24`). If hPanel stores env vars outside `apps/api/.env` (e.g. `hbuilds/config/.env`), pass `--env-file=<hpanel-env-path>` before `dist/apps/api/src/sync/cron-sweep.js`.

### Alternative: HTTPS Cron (requires `SYNC_CRON_SECRET` ≥ 32 chars)

Store the header in a `chmod 600` file so secrets never appear in process lists or cron URLs:

```bash
# /home/<user>/secrets/cron-header.txt (chmod 600):
# X-Sync-Cron-Secret: <SYNC_CRON_SECRET>
```

```cron
*/5 * * * * curl -fsS -X POST "https://api.<your-domain>/api/sync/cron/process" -H "Content-Type: application/json" -H "@/home/<user>/secrets/cron-header.txt" -d '{"limit":20}' >> /home/<user>/logs/sync-cron.log 2>&1
```

- Concurrency protection: MySQL `GET_LOCK('restaurant_erp_sync_cron_sweep', 0)` ensures overlapping runs exit cleanly (`{"status":"skipped","reason":"already_running"}`).
- Verify first run prints valid JSON with `"status":"ok"` and zero `"Sync cron sweep failed"` entries.

---

## 8. Post-Deployment Verification Commands

```bash
# 1. API & MySQL liveness (expect 200 JSON)
curl -fsS https://api.<your-domain>/health
curl -fsS https://api.<your-domain>/health/database

# 2. CORS strict rejection (expect HTTP 403 CORS_ORIGIN_DENIED, no ACAO header)
curl -i -sS -H "Origin: https://evil.example.com" https://api.<your-domain>/health

# 3. Cron endpoint protection (expect 401 when secret set, or 503 when unset)
curl -i -sS -X POST https://api.<your-domain>/api/sync/cron/process -H "Content-Type: application/json" -d '{"limit":5}'

# 4. Web portal & favicon (expect 200)
curl -I -sS https://app.<your-domain>/login
curl -I -sS https://app.<your-domain>/favicon.ico

# 5. Confirm cookies in browser DevTools after login:
#    access_token & refresh_token: HttpOnly=true, Secure=true, SameSite=None
#    csrf_token: HttpOnly=false, Secure=true, SameSite=None
#    Verify unauthenticated /dashboard redirects to /login?next=%2Fdashboard&reason=required
```

---

## 9. Manual Acceptance Checklists (Post-Isolated-Harness Real-Device Gates)

### Evidence Distinction

| Area                             | Already Passed (Isolated / Automated)                                         | Still Required (Real Device / Hardware)                    |
| -------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Desktop Void/Refund UI & `028`   | SQLite `40/40`, Edge CDP UI, Rust sync replay                                 | Native Tauri window click-through                          |
| Provisioned Multi-Device Sync    | 3-SQLite-DB + Express/MySQL harness (`11/11` v2, `0` drift)                   | Real provisioned AppData `restaurant.db` across 2 machines |
| Thermal Printing (`58mm`/`80mm`) | Dynamic iframe CSS width (`58mm`/`80mm`), `PrintingApp` Edge check, modifiers | Physical paper output on real thermal printers             |
| Hostinger Prod Env & Cron        | Config validators, TLS guard, cron `GET_LOCK` + starvation fix                | Actual Hostinger account, TLS chain, Passenger & cron run  |

### A. Native Tauri Desktop GUI Checklist

- [ ] Launch installed Desktop app (confirm startup migration applies SQLite `028` & `029` without error or data loss).
- [ ] Verify Show/Hide password eye icon toggles visibility without clearing input; sign in online with valid credentials.
- [ ] Complete Dine-in, Takeaway, and Delivery orders (confirm kitchen print on unsaved Delivery does **not** ask for customer address; checkout **does** require it).
- [ ] Open a completed order in **Orders**, click **Void / Refund**, verify submit stays disabled without a reason, enter reason, confirm void/refund succeeds, banner flips to `Voided & refunded · View only`, and `Orders` badge reads `Voided`.
- [ ] Sign in as a restricted Cashier without `pos.order.void` and confirm **Void / Refund** is hidden.
- [ ] Open Inventory, Purchasing, Transfers, Recipes, Printing, Expenses, and Reports screens; confirm clean layout and navigation back to POS.

### B. Live Provisioned Desktop Sync Checklist (Actual AppData)

- [ ] Back up existing AppData `restaurant.db` first using SQLite online backup.
- [ ] Register **Desktop A** and **Desktop B** in the target branch (note: `devices` enforces `UNIQUE(organization_id,branch_id,device_type)`, so use distinct `device_type` values if both share one branch).
- [ ] Provision both terminals via the real provisioning flow; verify `provisioning_state.install_status='installed'` and initial cursor set.
- [ ] Disconnect Desktop A from internet; create a customer, finalize & complete an order, and void a second completed order. Confirm Web POS still operates independently while Desktop A is offline.
- [ ] Reconnect Desktop A; verify automatic sync (or **Refresh Now**) uploads all events, cloud P&L and stock match exactly, Web POS shows the remote completion toast with the actual actor's name, and Desktop B receives the updates with zero duplicates or outbox echo.

### C. Physical Thermal Printer Checklist (58mm & 80mm)

Execute every case in [`HARDWARE-PRINTING-ACCEPTANCE.md`](./HARDWARE-PRINTING-ACCEPTANCE.md), attaching paper photos:

- [ ] **58mm (`P-58-1` to `P-58-3`):** Test print, long-name single-item kitchen ticket with modifiers/note, full customer invoice (modifiers, discount, tax, delivery fee, payment/change).
- [ ] **80mm (`P-80-1` to `P-80-4`):** Test print, separate single-item kitchen tickets, unsaved Delivery kitchen ticket without address, Dine-in/Takeaway/Delivery invoices matching paisa totals.
- [ ] **Reprint & history (`P-H-1` to `P-H-4`):** Cancel blocks print; blank reason blocked; valid reason creates child job with `reprint_reason`; invoice number unchanged; inbound sync prints zero ghost tickets; real restaurant name printed (never literal `"restaurant"`).

### D. Printer Disconnect / Unavailable / Retry Checklist

- [ ] With no printer configured, verify Desktop falls back to the Windows print dialog with the explicit unlogged-history notice (`P-E-1`).
- [ ] Power off / disconnect printer and submit both kitchen ticket and invoice; record OS spooler status (`submitted` vs `failed`) and note that physical output cannot be auto-confirmed (`P-E-2`).
- [ ] On a failed print job, open **Print history → Kitchen**, verify sanitized error details (no secrets/tokens), click **Retry item**, confirm new attempt is logged with zero duplicate orders or stock deductions (`P-E-3`).
- [ ] Reconnect printer and confirm operators are warned before duplicate kitchen preparation (`P-E-4`).
