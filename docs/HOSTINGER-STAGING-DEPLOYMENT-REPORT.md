# Hostinger Staging Deployment Report (DEF-11L + DEF-11M)

**Project:** `E:\restaurant`  
**Date:** 2026-12-30  
**Status:** **PARTIAL — BLOCKED ON USER DB PASSWORD + GITHUB NODE.JS WEB APP BINDING (TLSv1.3, Linux runtime, API-only `tsconfig.build.json`, and cross-origin CSRF fix verified locally).**  
**Safety:** Zero changes to production sites, existing databases, local `restaurant_erp`, Desktop AppData SQLite, local `.env` files, TLS verification rules, ACLs, or Git history. Zero secrets, credentials, SSH IPs, usernames, or private keys appear in this report.

---

## 1. Staging Architecture & Runtime Results (Actually Executed on Hostinger)

All staging files were placed **outside every public webroot** under `~/staging/`:

- Release directory: `~/staging/releases/def11l` (`0.44 MB` secret-free source tarball, `204` entries — verified zero `.env*`, `secrets/`, `*.pem`, `*.key`, `*.db`, `*.sqlite`, `backups/`).
- Private env/config: `~/staging/shared/api.env` (`chmod 600`, placeholder `MYSQL_PASSWORD` pending user DB creation) and `~/staging/shared/web.env.production` (`chmod 600`).
- Staging RSA-3072 private key: `~/staging/secrets/offline-private.pem` (`chmod 600`, generated exclusively for staging).
- Logs: `~/staging/logs/`.

| Step                                    | Executed Verification                                                                                                                                                                                                                                            | Result                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| SSH Activation & Key Auth               | Enabled via hPanel `Advanced → SSH Access` (`port 65002`); uploaded temporary `ed25519` staging public key; verified host key fingerprint via pinned `known_hosts` (`StrictHostKeyChecking=yes`).                                                                | **PASS**                                                                           |
| Host Runtime                            | CloudLinux `5.14.0-687.66.2.el9_8.x86_64`; **`/opt/alt/alt-nodejs22/root/bin/node` = `v22.24.0`** (exceeds `>= 22.13.0`; `v24.24.0` also present); `/usr/bin/mysql`, `mysqldump`, `openssl`, `tar`, `gzip` present.                                              | **PASS**                                                                           |
| Linux `pnpm` Install                    | `pnpm@11.25.0 install --frozen-lockfile --filter @restaurant/api... --filter @restaurant/web... --filter @restaurant/ui...` (`17.5s` initial install; `999ms` UI filter pass).                                                                                   | **PASS**                                                                           |
| Linux `apps/api` Build                  | Required uploading `apps/desktop/src/pos/ticket-pdf.ts` (imported by `apps/api/src/db/database.test.ts` during `tsc`). Compiled cleanly: `dist/apps/api/src/index.js` (`2,185` B), `cron-sweep.js` (`1,393` B), `db/cli.js` (`2,067` B).                         | **PASS**                                                                           |
| Native Linux `argon2`                   | `argon2@0.45.2` hash + verify round-trip inside Node `v22.24.0` on CloudLinux `el9`: **`ARGON2_OK true`**.                                                                                                                                                       | **PASS**                                                                           |
| Linux `next build` (on-server)          | Failed under CloudLinux `NPROC=120`: Next.js `16.5.1` spawned `11` workers → `uv_thread_create` assertion + `tokio` `os error 11 (SIGABRT)`. Testing `experimental: { cpus: 1, workerThreads: false }` stalled at `Running TypeScript ...` (`>180s`, cancelled). | **BLOCKED ON SHARED HOST** _(workaround: pre-build `.next` off-server and upload)_ |
| Pre-built `.next` Upload & `next start` | Built `apps/web/.next` locally (`~4s`), excluded `.next/cache` and `.next/dev` (`2.04 MB` gzipped), uploaded to staging, started `next start` v16.5.1: **`Ready in 223ms`**.                                                                                     | **PASS**                                                                           |
| Production `apps/api` Startup           | Started `dist/apps/api/src/index.js` with `NODE_ENV=production`, `AUTH_TRUST_PROXY=true`, `MYSQL_SSL=true`, `AUTH_OFFLINE_PRIVATE_KEY_PATH`, `CORS_ORIGIN=https://...`, `SYNC_CRON_SECRET`: **`Restaurant ERP API listening on http://localhost:4198`**.         | **PASS** _(config accepted; zero errors)_                                          |
| Loopback HTTP Probes (`4198` / `4199`)  | Both `curl` and Node `net.createConnection` received **`ECONNREFUSED`** on arbitrary user ports `4198`/`4199` (CloudLinux/CageFS blocks direct arbitrary loopback ports; HTTP(S) traffic must go through Hostinger's managed Web App proxy).                     | **REQUIRES MANAGED WEB APP**                                                       |

---

## 2. TLS Gate Result (PASS — Zero Weakening)

Tested directly from Hostinger SSH via Node `v22.24.0` sending the MySQL `SSLRequest` packet to port `3306` **without exposing any credentials**:

| Target                                          | `supportsSsl`                 | `rejectUnauthorized: true` Result                         | Protocol / Cipher                      | Certificate Summary                                                                                                     |
| ----------------------------------------------- | ----------------------------- | --------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `127.0.0.1:3306` (IP)                           | `true` (`12.3.4-MariaDB-log`) | **FAIL** (`ERR_TLS_CERT_ALTNAME_INVALID`)                 | TLSv1.3 / `TLS_AES_256_GCM_SHA384`     | `CN=*.hstgr.io`, SAN `DNS:*.hstgr.io, DNS:hstgr.io` (valid `Dec 11 2026`–`Mar 11 2027`, issuer **Let's Encrypt `YE1`**) |
| `127.0.0.1:3306` + SNI `<db-host>.hstgr.io`     | `true`                        | **PASS (`authorized: true`)**                             | TLSv1.3 / `TLS_AES_256_GCM_SHA384`     | Same Let's Encrypt `*.hstgr.io` cert                                                                                    |
| **`<db-host>.hstgr.io:3306` (direct hostname)** | **`true`**                    | **PASS (`authorized: true`, `authorizationError: null`)** | **TLSv1.3 / `TLS_AES_256_GCM_SHA384`** | **Trusted by Node.js default CA store — no custom CA bundle needed!**                                                   |

- **`apps/api/src/db/mysql.ts` stays completely untouched** (`rejectUnauthorized: true`, `MYSQL_SSL=true`, `MYSQL_SSL=false` forbidden in production).
- **Required staging & production setting:** Set `MYSQL_HOST=<db-host>.hstgr.io` (NOT `127.0.0.1`) so TLS hostname verification passes natively.

---

## 3. Live Dual-Process RAM, CPU & `NPROC` / Thread Footprint

Measured on Hostinger CloudLinux `el9` while **both** `apps/api` and `apps/web` (`next start` v16.5.1) ran simultaneously (with `UV_THREADPOOL_SIZE=2 TOKIO_WORKER_THREADS=2 RAYON_NUM_THREADS=2`):

| Metric                   | `apps/api`          | `apps/web` (`next start`) | Combined + Account Baseline | Hostinger Plan Limit                          |
| ------------------------ | ------------------- | ------------------------- | --------------------------- | --------------------------------------------- |
| RSS Memory               | **`87.7–100.9 MB`** | **`122.5–137.3 MB`**      | **`210.2–238.2 MB`**        | `3,072 MB` (**`~7–8%`** — plenty of headroom) |
| OS Processes (`ps` rows) | `1`                 | `1`                       | `10–11`                     | —                                             |
| **Threads (`NLWP`)**     | **`7`**             | **`73`!!**                | **`88–89`**                 | **`120` `NPROC`** (**`~74%` consumed!**)      |

**Major operational finding:** Next.js `16.5.1` holds **`73` worker threads (`NLWP=73`)** even when `TOKIO_WORKER_THREADS=2`, `RAYON_NUM_THREADS=2`, and `UV_THREADPOOL_SIZE=2` are set. While **RAM** (`210 MB / 3,072 MB`) is tiny, **`NPROC` thread headroom (`89 / 120`) is tight** when running alongside another Node.js Web App, builds, or cron jobs. Pre-building `.next` off-server is **mandatory** on Hostinger Business shared hosting (and consider hosting Next.js on a separate platform or VPS if concurrent traffic/apps push past `120` threads).

---

## 4. Hostinger Managed Node.js Web App Finding

Inspection of `Websites → Web Apps → + Add website → I have a site`:

- **`Upload your website files`** is a PHP/HTML backup migration uploader only (ZIP/TAR/SQL) — it provides **no** Node.js runtime, framework, or entrypoint fields.
- **`Deploy from Git`** is the **only** hPanel UI flow that provisions a managed Node.js `Web app` (`Deployments`, `Environment variables`, `Runtime logs`, reverse proxy/HTTPS) — it requires connecting **GitHub or GitLab** (`Set up manually` still lands on `Select your Git provider`).
- During wizard inspection, clicking `Continue with temporary domain` created **two empty free `PHP/HTML` temporary sites** (zero files uploaded, zero DNS or live-site impact; safe to delete or repurpose):
  - Temporary slot 1 (intended for API)
  - Temporary slot 2 (intended for Web)
    _(Exact generated preview hostnames are provided in the user reply.)_

---

## 5. DEF-11M Continuation — Shared Architecture Verification & Local Fixes (2026-12-30)

### Verified Current Hostinger State

- **Mandatory architecture preserved:** `Web App → HTTPS API App → Shared staging MariaDB` (zero DB credentials on Web app; Desktop remains independent; no second DB created; no assignment changed).
- **Staging database (`<staging-db>`):** Exists (`Hostinger MySQL · 1 MB`), assigned to the API staging domain only, `External connections: Off`, host `<db-host>.hstgr.io:3306`, **`20/20` privileges checked** (including `TRIGGER`, `CREATE`, `ALTER`, `DROP`, `INDEX`, `REFERENCES`, `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `EXECUTE`, `EVENT`, `LOCK TABLES`). **DB password is NOT yet entered** in `~/staging/shared/api.env` (`MYSQL_PASSWORD=PLACEHOLDER`).
- **Both staging URLs (`HTTP 200`, `x-powered-by: PHP/8.3.38`, no `hbuilds/` directory yet):**
  - API slot: `worldly-rosybrown-horse-98.hostingersite.com` (`PHP/HTML`, no Git repo connected).
  - Web slot: `earthy-aquamarine-cassowary-60.hostingersite.com` (`PHP/HTML`, no Git repo connected).
  - Neither appears under `Websites → Web Apps` yet (only the pre-existing unrelated Node.js app is listed there).
- **Remote Git repository:** `origin` points to `github.com/mtahirofficial/restaurant_erp` (local branch `antigravity` has `117` uncommitted/untracked entries, including DEF-11J Option C adapter and the fixes below).

### Local Production-Hardening Fixes Implemented & Verified

1. **API-only production TypeScript config:** Added [`apps/api/tsconfig.build.json`](../apps/api/tsconfig.build.json) (excludes `src/**/*.test.ts`) and `"build:prod": "tsc -p tsconfig.build.json"` in [`apps/api/package.json`](../apps/api/package.json), removing the unintended `tsc` build dependency on `apps/desktop/src/pos/ticket-pdf.ts`.
2. **Cross-origin CSRF fix (zero security weakening):** Previously `apps/web` read `csrf_token` only from `document.cookie`, which cannot read cookies set on a separate API origin (such as two `*.hostingersite.com` preview hosts or separate subdomains without a shared `Domain`). Updated:
   - [`apps/api/src/auth/routes.ts`](../apps/api/src/auth/routes.ts): `GET /api/auth/me` now returns `csrfToken` from the validated session cookie alongside `POST /api/auth/login` and `POST /api/auth/refresh` (still gated by strict `CORS_ORIGIN` allowlist + `authenticate`). `csrfGuard` `timingSafeEqual(cookie, header)` check is unchanged.
   - [`apps/web/app/workspace-data.ts`](../apps/web/app/workspace-data.ts), [`apps/web/app/workspace-shell.tsx`](../apps/web/app/workspace-shell.tsx), [`apps/web/app/login/page.tsx`](../apps/web/app/login/page.tsx): store `csrfToken` in memory from `/login`, `/refresh`, and `/me` (falling back to `document.cookie` for same-origin reloads), clear it on logout/`401`/`403`, and remove the duplicate `document.cookie` reader from `workspace-shell.tsx`.
   - Added unit regression test in [`apps/web/tests/workspace-data.test.mjs`](../apps/web/tests/workspace-data.test.mjs).
   - **Local verification:** `build:prod` **PASS**, `api typecheck` **PASS**, `web typecheck` **PASS**, `eslint` (5 touched files) **PASS**, `@restaurant/web test` **`16/16` PASS**, extra Web tests incl. new cross-origin CSRF test **`12/12` PASS**, `apps/api` `auth.test.ts` **`10/10` PASS**.
3. **PSL cookie caveat (`*.hostingersite.com`):** `hostingersite.com` is on the Public Suffix List, so browsers enforcing strict third-party cookie blocking (Safari ITP, Chrome Incognito) can still reject cross-site `SameSite=None` `access_token` cookies between two separate `*.hostingersite.com` preview hosts. Normal Chrome accepts `SameSite=None; Secure`; real same-site subdomains (`staging-api.<domain>` + `staging-app.<domain>`) eliminate this permanently.

### Repeatable Monorepo Build / Start Configuration (When Git Provider Is Connected)

- **API Web App (`worldly-rosybrown-horse-98.hostingersite.com`):**
  - Install: `pnpm install --frozen-lockfile --filter @restaurant/api...`
  - Build: `pnpm --filter @restaurant/types --filter @restaurant/validation --filter @restaurant/business-logic build && pnpm --filter @restaurant/api build:prod`
  - Start: `cd apps/api && node dist/apps/api/src/index.js`
  - Env (set in hPanel or `~/staging/shared/api.env`, `chmod 600`): `NODE_ENV=production`, `MYSQL_HOST=<db-host>.hstgr.io`, `MYSQL_PORT=3306`, `MYSQL_DATABASE=<staging-db>`, `MYSQL_USER=<staging-db-user>`, `MYSQL_PASSWORD=<set-directly-on-hostinger>`, `MYSQL_SSL=true`, `MYSQL_CONNECTION_LIMIT=5`, `AUTH_TRUST_PROXY=true`, `CORS_ORIGIN=https://earthy-aquamarine-cassowary-60.hostingersite.com,http://tauri.localhost,tauri://localhost`, `AUTH_ACCESS_SECRET`, `SYNC_CRON_SECRET`, `AUTH_OFFLINE_PRIVATE_KEY_PATH`.
- **Web App (`earthy-aquamarine-cassowary-60.hostingersite.com`):**
  - **Zero `MYSQL_*` variables.**
  - Build env: `NEXT_PUBLIC_API_URL=https://worldly-rosybrown-horse-98.hostingersite.com`, `NEXT_PUBLIC_SYNC_POLL_MS=8000`.
  - Build off-server (avoids `NPROC=120` `uv_thread_create` crash on Hostinger), exclude `.next/cache` and `.next/dev` (`~2 MB` gzipped), deploy artifact + `node ./node_modules/next/dist/bin/next start`.

### Remaining Exact User Actions (Stop Conditions — Not Bypassed)

1. **Enter the `<staging-db-user>` password directly on Hostinger** in `/home/<user>/staging/shared/api.env` (replace `PLACEHOLDER` on `MYSQL_PASSWORD=...` via hPanel File Manager or SSH `nano`; **never paste it in chat**). Once set, I will immediately verify strict TLSv1.3 `mysql2` login, run migrations `001`–`028` on `<staging-db>` only, verify `001`/`025` triggers + DEF-11J adapter + strict `sql_mode`, and execute DB/API smoke tests + bounded cron sweep.
2. **Authorize committing & pushing the staging branch to GitHub (`origin`) AND connect GitHub in Hostinger hPanel** so `worldly-rosybrown-horse-98.hostingersite.com` and `earthy-aquamarine-cassowary-60.hostingersite.com` can be converted from `PHP/HTML` to managed Node.js `Web app` slots (`Deploy from Git`).
3. _(Optional)_ Provide a **staging test recipient email** for SMTP port `465` verification.

---

## 6. Verdicts & Readiness Score

- **Hostinger MariaDB TLSv1.3 Gate:** **PASS** (`<db-host>.hstgr.io:3306`, Let's Encrypt `YE1`, `authorized: true` with `rejectUnauthorized: true`).
- **Hostinger Node `v22.24.0` + Linux `argon2` + API Build:** **PASS**.
- **On-Hostinger `next build`:** **BLOCKED** (`NPROC=120` exhausted; pre-build `.next` off-server).
- **Live DB / HTTPS Staging Completion:** **PENDING** (awaiting user DB password entry & Git provider connection).
- **Production Launch:** **`NO-GO`**.
- **Readiness Score:** Unchanged at **`80.6%`** (`26 PASS`, `6 PARTIAL`, `0 FAIL`, `4 BLOCKED`, `0 NOT IMPLEMENTED` = `2,900 / 3,600`) until live staging DB migrations, HTTPS URLs, cron, SMTP, and real-device acceptance complete.

_(Also note: local `apps/web/.next` was rebuilt with the staging `NEXT_PUBLIC_API_URL` override to generate the `2.04 MB` staging bundle; local `.env` files and local DBs remain untouched. Rebuild `apps/web` locally before running local production `next start`.)_
