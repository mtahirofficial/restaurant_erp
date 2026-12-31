# Final Git Branch & Merge Guide

Generated: 2026-12-31

## 1. Branches Discovered

| Branch | Tracking Remote | Commit Before Consolidation | Status |
| --- | --- | --- | --- |
| `main` | `origin/main` | `6f521a6` (`initial setup`) | Fast-forwarded to final consolidated commit |
| `antigravity` | `origin/antigravity` | `285ee4e` (`tests passed phase 9`) | Preserved (already an ancestor of staging & `main`) |
| `staging/hostinger-unified` | `origin/staging/hostinger-unified` | `d0ac2fd` (`DEF-11T`) → `b099036` | Preserved (matches `main`) |

Working tree at Phase 1 start: clean (no uncommitted or untracked changes).

## 2. Commit Map (Where Each Feature Lives)

History is completely linear — zero diverging branches and zero merge conflicts:

```text
6f521a6  initial setup                           [previous main]
285ee4e  tests passed phase 9                    [antigravity — preserved]
43a0943  unified Express + Next.js server.mjs
4bb9a95  strict MYSQL_SSL_SERVERNAME loopback TLS
ad0a2c0  MariaDB 12+ migration 019 FK adapter
bddb046  DEF-11P email-only login + global unique email (migration 029)
b9e9b09  DEF-11Q split refresh rate limiter + ignore staging-private/
3e81bbd  DEF-11Q same-origin API base fix on /areas/[area]
ca837d2  DEF-11S provisioning chunk fields + auto-provision Desktop POS
d010715  DEF-11T Desktop email/password login + device pairing foundation
d0ac2fd  DEF-11T prevent Device ID leaking into Email input after pairing
832fb4a  Owner POS Device approval pairing + two-role (Owner/Cashier) consolidation (migration 030)
b099036  Include generated apps/web/.next chunks for BUILD_ID FpBD0zsst-_i2c_a6dWGg
```

## 3. Consolidation Performed

1. **Antigravity → Staging:** `antigravity` (`285ee4e`) was already an ancestor of `staging/hostinger-unified`, so every commit from Phase 9 and earlier is already present with full history preserved.
2. **Phase 2 work committed on `staging/hostinger-unified`:** `832fb4a` + `b099036` (deployed and verified live on Hostinger staging with migration `030` applied).
3. **Staging → `main`:** Fast-forwarded `main` to `staging/hostinger-unified` (`b099036`) and pushed to `origin/main` so `main` is the single complete source branch for production releases.
4. **Docs commit:** This handover commit updates `docs/` on `main` and is fast-forwarded to `staging/hostinger-unified` so both branches stay aligned.

> **Branch retention:** Neither `antigravity` nor `staging/hostinger-unified` has been deleted.

## 4. Which Branch to Use

- **Production Hostinger Web App:** `main`
- **Staging Hostinger Web App:** `staging/hostinger-unified`
- **No secrets or backups in Git:** `.env`, `apps/api/.env`, `apps/desktop/.env.local`, `/backups/`, `/*.sql`, and `staging-private/` remain gitignored.
