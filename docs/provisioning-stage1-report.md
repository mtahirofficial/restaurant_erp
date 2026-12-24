# Phase 9B.1.7B — Provisioning Implementation Report

## Status

Stage 1 implementation is present, but the Stage 1 verification gate is **not passed**. This environment has no Rust/Cargo toolchain and no configured dedicated MySQL test database. Do not start Phase 9B.1.7C or Phase 9B.2 until native tests/build and MySQL endpoint tests pass.

## Snapshot transport

- `POST /api/sync/provisioning/snapshot` reads a repeatable-read, branch/device-authorized snapshot and persists its serialized contents as ordered 256 KiB chunks.
- The snapshot envelope includes a stable UUID, version timestamp, schema version, organization/branch/device IDs, applied-event cursor, row count, and canonical SHA-256 digest.
- Chunks have independent SHA-256 hashes. MySQL migration `013_provisioning_chunks.sql` stores chunk data and 30-minute expiry metadata. A new snapshot request removes expired snapshot records.
- Each collection is capped at 5,000 rows and the complete object at 64 MiB. The endpoint fails without returning partial data when a limit is exceeded. The desktop checks each chunk, scope, order, expiry, total bytes, final hash, and snapshot identity.
- Snapshot data excludes password hashes, sessions, reset tokens, and credential-bearing printer addresses. It includes only branch scoped authorization/configuration and operational records returned by the API query.

## Native install and activation

The desktop closes the SQL plugin connection before invoking Rust. Rust verifies the complete snapshot and local scope, creates a staging copy using SQLite's online backup API, enables foreign keys, applies records under one transaction, checks foreign keys and SQLite integrity, and writes a provisioning receipt/cursor. The active file is the Tauri SQL plugin's AppConfig database (`sqlite:restaurant.db`). Existing local records are merged without deleting business history.

Activation uses fixed staging, backup, active, and marker paths in the database directory. The marker is flushed before the old file moves. The old database is retained as backup until the candidate passes integrity, foreign-key, and provisioning-state checks. Startup recovery runs in Tauri setup before the frontend lazily opens SQLite. It completes a verified candidate or restores the backup. Source WAL content is captured through SQLite backup; the old database is checkpointed and sidecars removed only after staging validation and connection closure.

Outbox, cursor, encrypted offline authorization, and existing local operational data remain in the copied database. In replacement mode, pending or unapplied events owned by another device block installation; same-device pending events are preserved and existing local records are not overwritten. Fresh mode rejects databases containing business records. Cross-organization, cross-branch, and mismatched-device snapshots are rejected. A repeated identical snapshot returns `already_installed`.

## Files changed

- API snapshot integrity/chunk functions and routes.
- New MySQL migration `013_provisioning_chunks.sql`.
- Desktop chunk downloader and Tauri SQL connection lifecycle.
- POS setup error view for authorized provisioning.
- Native Tauri provisioning command, SQLite staging/activation/recovery, and Rust tests.
- API tests for snapshot envelope and chunk integrity.
- `docs/sync-architecture.md`, `docs/migration-guide.md`, and `README.md`.

No SQLite migration was added and migrations 001–020 were not modified. The working database was not opened or changed by this work.

## Tests and verification

- API/SQLite suite, including snapshot integrity/chunk tests and canonical-order regression: **60 passed, 0 failed**.
- API TypeScript check: **passed**.
- Desktop TypeScript check: **passed**.
- Workspace ESLint: **passed**.
- Workspace Prettier check: **passed**.
- Individual package builds for types, validation, business logic, API, desktop, and web: **passed**. Root recursive build/typecheck scripts were attempted but blocked because nested Corepack could not create its temporary directory under AppData.
- Rust tests, `cargo check`, native Tauri build, and native recovery scenarios: **not run** (Cargo/Rust are unavailable).
- Live MySQL migration/application and authenticated HTTP chunk flow: **not run** (no dedicated MySQL test credentials).
- Actual desktop SQL-plugin close/reopen and two-device test: **not run**.

## Commands required to close the gate

Run from the repository root on a Rust-enabled machine:

```powershell
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml -- --check
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --filter @restaurant/desktop build
```

Then apply MySQL migration 013 only to a dedicated test database and exercise snapshot creation, every chunk, expiry, chunk corruption, and device/branch denial over authenticated HTTP. Stage 1 remains blocked until native tests/build, SQL-plugin handoff, and those API checks pass.
