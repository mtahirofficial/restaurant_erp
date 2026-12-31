# Production Deployment Guide (Hostinger Business Shared Hosting)

Architecture: **Single managed Node.js 22 Web App** (`server.mjs`) hosting Next.js Web (`apps/web/.next`) + Express API (`/api/*`, `/health*`). Only Express connects to MariaDB. Desktop POS talks to HTTPS API only and remains completely independent of Web POS. No VPS, Redis, WebSockets, or extra permanent workers are required.

> **Safety:** Never reuse staging credentials, staging database (`u285439240_erpstg`), staging `.env` files, or staging URLs (`quaint-indigo-gull-08.hostingersite.com`). Replace every `<PLACEHOLDER>` with real production values stored outside Git and outside `public_html`.

---

## 1. Create a Separate Production MariaDB Database

1. Open **Hostinger hPanel → Databases → Management**.
2. Create a **new** production database (e.g., `<PROD_DB_NAME>`) and a dedicated database user (`<PROD_DB_USER>`) with a strong unique password (`<PROD_DB_PASSWORD>`).
3. Confirm the database user has privileges on `<PROD_DB_NAME>`: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `INDEX`, `REFERENCES`, `DROP`, `LOCK TABLES`, and **`TRIGGER`** (required by migrations `001` and `025`).
4. Note the MariaDB TLS hostname (`<DB_TLS_SNI>`, e.g., `srv2079.hstgr.io` — verify in hPanel for your database server).

---

## 2. Store Production Secrets Outside Git & Webroot

Via SSH on Hostinger:

```bash
mkdir -p "$HOME/prod/shared" "$HOME/prod/secrets" "$HOME/prod/backups"
chmod 700 "$HOME/prod" "$HOME/prod/shared" "$HOME/prod/secrets" "$HOME/prod/backups"
```

Generate a fresh **production-only** RSA key pair for Desktop offline authorization grants:

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$HOME/prod/secrets/offline-private.pem"
chmod 600 "$HOME/prod/secrets/offline-private.pem"
openssl pkey -in "$HOME/prod/secrets/offline-private.pem" -pubout -out "$HOME/prod/secrets/offline-public.pem"
chmod 644 "$HOME/prod/secrets/offline-public.pem"
```

Transfer **only** `offline-public.pem` to your local build machine for the production Desktop installer. **Never** copy or embed `offline-private.pem` in Git or in Desktop builds.

Create `$HOME/prod/shared/api.env` (`chmod 600`):

```dotenv
NODE_ENV=production
AUTH_TRUST_PROXY=1
CORS_ORIGIN=https://<PROD_DOMAIN>,http://tauri.localhost,tauri://localhost

# Database (loopback TCP + strict TLS certificate verification against Hostinger host cert)
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=<PROD_DB_NAME>
MYSQL_USER=<PROD_DB_USER>
MYSQL_PASSWORD=<PROD_DB_PASSWORD>
MYSQL_SSL=true
MYSQL_SSL_SERVERNAME=<DB_TLS_SNI>
MYSQL_CONNECTION_LIMIT=10

# Authentication & sync secrets (generate each with: openssl rand -hex 32)
AUTH_ACCESS_SECRET=<RANDOM_64_HEX>
SYNC_CRON_SECRET=<RANDOM_64_HEX>
AUTH_OFFLINE_PRIVATE_KEY_PATH=/home/<HOSTINGER_USER>/prod/secrets/offline-private.pem

# Optional SMTP for password reset emails
SMTP_HOST=<SMTP_HOST>
SMTP_PORT=465
SMTP_USER=<SMTP_USER>
SMTP_PASSWORD=<SMTP_PASSWORD>
SMTP_FROM=<NO_REPLY_EMAIL>
```

> **Strict TLS rule:** Never set `MYSQL_SSL=false` in production (the API rejects it at startup). `MYSQL_HOST=127.0.0.1` with `MYSQL_SSL=true` and `MYSQL_SSL_SERVERNAME=<DB_TLS_SNI>` uses loopback TCP while verifying the real Hostinger TLS certificate chain and hostname (`rejectUnauthorized: true`).

---

## 3. Create the Separate Production Node.js Web App in hPanel

1. Open **hPanel → Websites → Add Website / Web Apps → Deploy from Git**.
2. Connect repository `mtahirofficial/restaurant_erp` and select branch **`main`**.
3. Configure build & runtime settings:
   - **Node.js version:** `22.x` (minimum `22.13.0`)
   - **Root directory:** `./`
   - **Build command:** `pnpm run build:hostinger`
   - **Start command:** `node server.mjs`
4. Do **not** run `next build` on Hostinger. The prebuilt `apps/web/.next` (`NEXT_PUBLIC_API_URL=same-origin`) is already committed in `main`.
5. Map your production domain `<PROD_DOMAIN>` and activate HTTPS/SSL.
6. Set environment variable `NEXT_PUBLIC_API_URL=same-origin` and link the shared env file after each deploy:

```bash
export PATH="/opt/alt/alt-nodejs22/root/usr/bin:$PATH"
APP_ROOT=$(readlink -f ~/domains/<PROD_DOMAIN>/hbuilds/current)/nodejs
ln -sfn "$HOME/prod/shared/api.env" "$APP_ROOT/apps/api/.env"
mkdir -p "$APP_ROOT/tmp"
touch "$APP_ROOT/tmp/restart.txt"
```

---

## 4. Complete MySQL Migration List (`001`–`030`)

Verified directly from `database/mysql/migrations/`:

| # | File | Notes |
| --- | --- | --- |
| 001 | `001_core.sql` | Core tables + `prevent_stock_movement_delete` trigger |
| 002 | `002_authentication.sql` | Users auth columns, sessions, resets, login attempts, permissions |
| 003 | `003_pos_permissions.sql` | POS permissions |
| 004 | `004_pos_workflow_permissions.sql` | POS workflow permissions |
| 005 | `005_inventory_management.sql` | Inventory tables & columns |
| 006 | `006_purchasing.sql` | Purchasing & supplier tables |
| 007 | `007_stock_transfers.sql` | Transfer lifecycle tables |
| 008 | `008_printing_invoices.sql` | Printers, kitchen/invoice print jobs & attempts |
| 009 | `009_sync_engine.sql` | Sync outbox/inbox/materialization base tables |
| 010 | `010_sync_materialization_states.sql` | **MariaDB adapter** automatically translates `DROP CHECK` → `DROP CONSTRAINT` |
| 011 | `011_sync_event_contracts.sql` | Event contract columns |
| 012 | `012_committed_event_payloads.sql` | Committed payload snapshots |
| 013 | `013_provisioning_chunks.sql` | Paginated device provisioning snapshots |
| 014 | `014_cloud_pos_snapshots.sql` | Cloud POS snapshots |
| 015 | `015_user_permissions_and_menu_creation.sql` | Direct user permissions & menu permissions |
| 016 | `016_owner_cashier_roles.sql` | Seeds Owner & Cashier baseline roles |
| 017 | `017_operating_expense_categories.sql` | Operating expense categories |
| 018 | `018_expense_permissions.sql` | Expense permissions |
| 019 | `019_web_pos_checkout.sql` | **MariaDB adapter** resolves actual `orders.device_id` FK name on MariaDB 12+ |
| 020 | `020_sync_materialization_engine.sql` | Cloud materializer schema |
| 021 | `021_materialization_snapshots.sql` | Materialization snapshots |
| 022 | `022_commit_ordered_change_feed.sql` | Monotonic cloud change feed |
| 023 | `023_order_sync_scope.sql` | Order sync branch/org scoping |
| 024 | `024_web_origin_sync_events.sql` | Web-originated sync events |
| 025 | `025_stock_movements_immutable.sql` | Append-only `BEFORE UPDATE` immutability trigger on `stock_movements` |
| 026 | `026_product_modifiers.sql` | Modifier groups, options, product links |
| 027 | `027_web_invoice_print_attempts.sql` | Web invoice print history |
| 028 | `028_discount_presets.sql` | Discount presets |
| 029 | `029_global_unique_user_email.sql` | Global unique email index (`uq_users_email`) |
| 030 | `030_device_pairing_and_two_roles.sql` | `device_pairing_requests` table, drops single-POS-per-branch unique index `organization_id_2`, moves Manager permissions (minus 4 Owner-only) and Manager users to Cashier, **IRREVERSIBLY removes `Manager` role** |

> **Irreversible migrations:** MariaDB DDL auto-commits; automatic down migrations do not exist. In particular, **`030`** deletes the `Manager` role after transferring its permissions and users to `Cashier`, and **`029`** enforces globally unique user emails. Always take a verified backup before running migrations on an existing database.

### Back up before migrating (existing DB)

```bash
BK="$HOME/prod/backups/pre_migrate_$(date -u +%Y%m%dT%H%M%SZ).sql"
set -a && . "$HOME/prod/shared/api.env" && set +a
mysqldump --single-transaction --routines --triggers --no-tablespaces \
  -h "$MYSQL_HOST" -P "${MYSQL_PORT:-3306}" -u "$MYSQL_USER" --password="$MYSQL_PASSWORD" \
  "$MYSQL_DATABASE" > "$BK" && chmod 600 "$BK"
ls -la "$BK"
```

### Run migrations & verify status (from `apps/api`)

```bash
export PATH="/opt/alt/alt-nodejs22/root/usr/bin:$PATH"
APP_ROOT=$(readlink -f ~/domains/<PROD_DOMAIN>/hbuilds/current)/nodejs
cd "$APP_ROOT/apps/api"
node dist/apps/api/src/db/cli.js mysql migrate
node dist/apps/api/src/db/cli.js mysql status
```

Confirm all **30** migrations (`001`–`030`) are listed with SHA-256 checksums and no failed entries remain in `schema_migration_attempts`.

---

## 5. Create Initial Organization, First Owner Account & Branch

> **Important:** The built-in `bootstrap-cli.js` (`organization:bootstrap`) creates code `imr` / name `IMR`. For any custom restaurant code/name, insert the organization row via SQL first, then run `create-owner.js`.

```bash
# Option A: Use custom restaurant name & code (recommended)
set -a && . "$HOME/prod/shared/api.env" && set +a
mysql -h "$MYSQL_HOST" -P "${MYSQL_PORT:-3306}" -u "$MYSQL_USER" --password="$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e \
  "INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(UUID(),'<RESTAURANT_NAME>','<ORG_CODE>','PKR','active',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3));"

# Option B: Create the default 'imr' organization instead:
# cd "$APP_ROOT/apps/api" && node dist/apps/api/src/organizations/bootstrap-cli.js

# Create the first Owner account interactively (password >= 12 chars, hidden input):
cd "$APP_ROOT/apps/api"
node dist/apps/api/src/auth/create-owner.js
```

After creating the Owner:
1. Sign in at `https://<PROD_DOMAIN>/login` with your Owner email and password.
2. Create your first branch in **Branches**.
3. Open **Settings → POS Devices** to copy your **Restaurant Pairing Code** and approve Desktop POS terminals as they request access.
4. Create Cashier accounts in **Users** (only **Owner** and **Cashier** roles exist; `branches.assign`, `devices.manage`, `roles.manage`, and `users.delete` remain strictly Owner-only).

---

## 6. Health Checks & Optional Sync Cron Recovery

Verify after restart:

```bash
curl -sS -w " [%{http_code}]\n" "https://<PROD_DOMAIN>/health"
curl -sS -w " [%{http_code}]\n" "https://<PROD_DOMAIN>/health/database"
```

Expected: both return HTTP `200` (`{"status":"ok","service":"restaurant-erp-api"}` and `{"status":"ok","database":"mysql"}`).

Optional Hostinger Cron Job (every 5 minutes) for stuck sync inbox recovery:

```cron
*/5 * * * * cd /home/<HOSTINGER_USER>/domains/<PROD_DOMAIN>/hbuilds/current/nodejs/apps/api && /opt/alt/alt-nodejs22/root/usr/bin/node dist/apps/api/src/sync/cron-sweep.js >> /home/<HOSTINGER_USER>/prod/logs/sync-cron.log 2>&1
```

---

## 7. Rollback & Recovery Procedure

### App rollback (previous known-good release)
1. List previous releases:
   ```bash
   ls -lt ~/domains/<PROD_DOMAIN>/hbuilds/versions
   ```
2. Point `hbuilds/current` (or redeploy previous commit in hPanel → Web Apps) to the last working version UUID, ensure `apps/api/.env` symlink exists, and restart:
   ```bash
   touch ~/domains/<PROD_DOMAIN>/hbuilds/current/nodejs/tmp/restart.txt
   ```
3. Re-check `/health` and `/health/database`.

### Database recovery
- If a migration fails before completion, automatic retry is blocked by `schema_migration_attempts`. Inspect the error, restore `$HOME/prod/backups/pre_migrate_*.sql` into the database if required (or repair forward), and re-verify `mysql status`.
- Keep backups strictly outside Git and `public_html` (`chmod 600`).

### Common deploy gotcha
Every Hostinger Git auto-deploy creates a fresh `hbuilds/versions/<uuid>/nodejs` directory **without** the `apps/api/.env` symlink. Always re-link `$HOME/prod/shared/api.env` → `$APP_ROOT/apps/api/.env` and touch `tmp/restart.txt` after every new deployment!
