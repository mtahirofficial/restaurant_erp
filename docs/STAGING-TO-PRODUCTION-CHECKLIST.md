# Staging-to-Production Checklist

Execute in strict order. Check off each item only after verifying real evidence.

## A. Git & Staging Acceptance (Completed 2026-12-31)
- [x] Linear branch history verified (`main` → `antigravity` → `staging/hostinger-unified`).
- [x] Phase 2 code committed (`832fb4a` + `b099036`) including prebuilt `apps/web/.next` (`FpBD0zsst-_i2c_a6dWGg`).
- [x] Pre-030 staging MariaDB backup captured (`/home/u285439240/staging/backups/pre_030_20261231T105602Z.sql`, mode `0600`).
- [x] Migration `030_device_pairing_and_two_roles.sql` applied on staging MariaDB `12.3.4-MariaDB-log` (`30/30` applied, `0` dirty).
- [x] Only `Owner` (`72` perms) and `Cashier` (`68` perms) roles exist on staging (`Manager` removed, former Managers migrated cleanly to `Cashier` with existing passwords and branches intact).
- [x] Owner-only boundary verified (`devices.manage`, `roles.manage`, `users.delete`, `branches.assign` return `403` for Cashier).
- [x] Full device approval pairing lifecycle verified live (pending blocked `401 DEVICE_INVALID`, cross-org approve blocked `404`, 2nd POS in branch approved `200`, approved login issued signed `offlineGrant`, deactivation blocked `401 DEVICE_INVALID`).
- [x] Existing paired device `POS-ALPHA-STG` continues working without re-pairing.
- [x] Key ERP endpoints (`pos`, `inventory`, `suppliers`, `tax-rates`, `sync/web/changes`) return `200`.
- [x] `staging/hostinger-unified` fast-forwarded into `main` and pushed to `origin/main`.
- [x] Real local Desktop AppData SQLite DB untouched (`1,921,024` bytes, `2026-12-29T07:40:40.7369090Z`).

## B. Production Environment Provisioning (User / Approval Required)
- [ ] Create a **new** production MariaDB database & user in Hostinger hPanel (with `TRIGGER` privilege).
- [ ] Create `$HOME/prod/shared`, `$HOME/prod/secrets`, `$HOME/prod/backups` (`chmod 700`).
- [ ] Generate a fresh **production-only** 3072-bit RSA key pair (`offline-private.pem`, `offline-public.pem`).
- [ ] Create `$HOME/prod/shared/api.env` (`chmod 600`) using fresh secrets, `MYSQL_SSL=true`, `MYSQL_SSL_SERVERNAME=<DB_TLS_SNI>`, and `CORS_ORIGIN=https://<PROD_DOMAIN>,http://tauri.localhost,tauri://localhost`.
- [ ] Create a **separate** production Node.js `22.x` Web App in hPanel → Deploy from Git → branch **`main`**, root `./`, build `pnpm run build:hostinger`, start `node server.mjs`.
- [ ] Map `<PROD_DOMAIN>` and enable HTTPS/SSL.
- [ ] Symlink `$HOME/prod/shared/api.env` → `$APP_ROOT/apps/api/.env` and touch `$APP_ROOT/tmp/restart.txt`.

## C. Production Database Migration & Bootstrap
- [ ] Confirm clean database (or take & verify `mysqldump` backup first).
- [ ] From `$APP_ROOT/apps/api`, run `node dist/apps/api/src/db/cli.js mysql migrate`.
- [ ] Run `node dist/apps/api/src/db/cli.js mysql status` and confirm all `001`–`030` applied with `0` failed attempts.
- [ ] Insert production organization row (`<RESTAURANT_NAME>`, `<ORG_CODE>`) and run `node dist/apps/api/src/auth/create-owner.js`.
- [ ] Verify `/health` and `/health/database` both return HTTP `200`.
- [ ] Sign in at `https://<PROD_DOMAIN>/login`, create first branch, verify **Settings → POS Devices** displays your pairing code, verify **Roles** shows only `Owner` and `Cashier`.
- [ ] Configure optional 5-minute Hostinger cron job for `dist/apps/api/src/sync/cron-sweep.js`.

## D. Production Desktop Installer & Live Smoke Check
- [ ] Build production Windows installer (`com.restaurant.erp.pos`, `0.1.0`) against `https://<PROD_DOMAIN>` and `prod-offline-public.pem` (per `docs/DESKTOP-PRODUCTION-RELEASE-GUIDE.md`).
- [ ] Confirm bundle check passes (zero staging URLs, zero localhost URLs, zero private keys, zero `.env.local` values).
- [ ] Save `SHA256SUMS.txt` alongside `.exe`, `.msi`, and portable `.exe`.
- [ ] Install on a clean Windows account/VM (never over the existing dev/real AppData profile).
- [ ] Submit pairing request from Desktop → Approve in Web **Settings → POS Devices** → Sign in with email/password → Verify catalog, sale, print preview, offline queue, and reconnect sync.
