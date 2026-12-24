# Database migration guide

Migrations are ordered by the numeric filename prefix and checksum-tracked. Never edit an applied migration: add the next numbered migration instead. `schema_migrations` records version, filename, checksum and application time. Status detects a changed or missing applied file.

### Migration immutability and checksum recovery

An applied migration file is immutable. Before applying it to any persistent database, commit and preserve the exact migration file. A checksum mismatch means the database history and available migration source do not agree; status and migration execution must stop. Do not update the stored checksum, delete or recreate history, reset the database, or rerun the migration to get past the check. First take and verify a byte-for-byte backup. Restore the exact original migration from version control or a verified release artifact only when its contents and checksum are confirmed. If the original cannot be recovered, treat the database as inconsistent and stop automatic migration. A reviewed forward repair may be prepared only after its effects are established against the actual schema and a verified backup; never use a new migration to conceal an unknown earlier change.

#### Reviewed SQLite migration 018 recovery

The `018_purchasing_event_producers_v2.sql` source available in this checkout does not match the checksum recorded by the reviewed local database. Git history is unavailable in this checkout, so the original migration source could not be restored. Inspection established that the two snapshot tables and migration 018 trigger set exist, while exactly three purchasing trigger definitions differ from the approved current migration. The approved repair replaces only `supplier_payment_created_result_v2`, `supplier_return_finalized_result_v2`, and `validate_supplier_return_v2_scope`; it leaves `schema_migrations` untouched and writes a separate audit record in the same SQLite transaction.

This exception is tightly bound to the reviewed database path, database SHA-256, backup SHA-256, applied checksum, migration file checksum, and the observed prior definitions of all three triggers. It refuses sidecar WAL/SHM files, integrity or foreign-key violations, unexpected trigger definitions, changed fingerprints, and repeat application. The utility uses Node's native SQLite exclusive transaction; run it on a maintenance copy with all applications stopped. Node 22.13+ is required for `node:sqlite` (the workspace's package engine remains unchanged).

The verified backup is `apps/api/data/backups/restaurant.db.before-018-recovery-20261212.bak`. To inspect the exact recovery plan without changing the database:

```powershell
pnpm --filter @restaurant/api db:sqlite:recover:018 -- --dry-run "E:\restaurant\apps\api\data\restaurant.db" "E:\restaurant\apps\api\data\backups\restaurant.db.before-018-recovery-20261212.bak"
```

Applying uses the same arguments with `--apply`. The command does not alter the original database in this development task; its `--apply` behavior is exercised only on isolated temporary SQLite fixtures. After a successful approved recovery, normal SQLite status accepts the checksum mismatch only when the separate recovery audit record matches the exact database path, the unchanged applied checksum, the current migration file checksum, and the repaired trigger definitions. All other checksum mismatches remain fatal. Keep the backup and recovery audit row. Do not use this utility for any other database.

## MySQL

Configure the API environment, validate with `pnpm --filter @restaurant/api db:mysql:check`, inspect with `pnpm --filter @restaurant/api db:mysql:status`, then explicitly apply using `pnpm --filter @restaurant/api db:mysql:migrate`. The runner parses SQL with awareness of quotes, comments, `DELIMITER`, and compound trigger bodies, then sends each complete statement separately through mysql2. It records an in-progress/failed attempt because MySQL 8 DDL auto-commits; retries of incomplete migrations stop for manual inspection instead of blindly replaying. An unapplied migration whose CREATE objects already exist is also blocked.

The configured local MySQL database had a partial migration 001: all 64 expected tables and 22 named indexes and the declared columns were present, but `prevent_stock_movement_delete` was missing and history had no rows. After verifying that exact state, recovery created only the missing trigger from the unchanged migration file and inserted its original SHA-256 checksum. `db:mysql:status` then verified migration 001 against the file. No tables were dropped or recreated; migrations 002–013 were not applied by this recovery. Do not use this recorded recovery as a template for any database without repeating the full schema inspection.

MySQL migration `013_provisioning_chunks.sql` adds an expiring, device-scoped snapshot manifest and ordered 256 KiB chunk table. It is required by the paginated provisioning API. Apply it only to a dedicated or approved MySQL database after reviewing the migration status; expired snapshots are cleaned opportunistically when a new snapshot is requested. This migration has not been applied to a live server in this task.

Inventory migration `005_inventory_management.sql` is additive and adds ingredient reorder/purchase-unit metadata, purchase unit snapshots, recipe status, indexes, and inventory permissions.

## SQLite CLI

Set `SQLITE_DATABASE_PATH`, then run `pnpm --filter @restaurant/api db:sqlite:check`, `db:sqlite:status`, and `db:sqlite:migrate` from the workspace root. The CLI uses SQLite WASM for portable migration administration and writes the exported SQLite database file after the action. Migration DDL and history insertion are transactional. Tauri applies the same versioned SQL through the native SQL plugin on opening `sqlite:restaurant.db`; its plugin maintains its own migration history.

SQLite migration `007_inventory_management.sql` extends the local ingredient, recipe, unit-conversion and purchase snapshot schema, adds inventory permissions, and installs atomic local operations for adjustments, wastage, recipe-version writes and count finalization.

## Rollback and safety

No automatic down migrations run. SQLite migration execution rolls back failed DDL/history as a transaction. MySQL DDL often cannot be rolled back, so recovery is a reviewed forward migration or manual schema repair. Back up production data before applying changes. Commands never drop tables or automatically reverse a migration.

### Native provisioning verification (Stage 1 gate)

The desktop provisioning installer uses a native Rust command because the installed Tauri SQL plugin does not expose a JS transaction API. It closes the plugin database, stages through SQLite's backup API, writes data in a native transaction, and activates through a backup/swap marker. The plugin resolves `sqlite:restaurant.db` below Tauri's AppConfig directory; native provisioning and startup recovery use the same directory. On a machine with Rust/Cargo installed, run from the workspace root:

```powershell
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml -- --check
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm --filter @restaurant/desktop build
```

The Rust tests create disposable databases and apply migrations 001–020 only in those temporary files. Do not point these tests or provisioning activation at the working database. Before calling Stage 1 verified, also apply MySQL migration 013 to a dedicated MySQL test database and exercise the authenticated snapshot/chunk endpoints end to end. The current environment has no Rust/Cargo toolchain or MySQL test credentials, so those checks remain outstanding.

Purchasing migration `006_purchasing.sql` adds organization-scoped supplier metadata, PO/receipt/payment/return fields and purchasing permission codes. SQLite migration `008_purchasing.sql` adds the matching local fields and indexes plus trigger-backed atomic supplier, PO, receipt, payment and return operations. Apply the MySQL migration through the API migration runner; apply SQLite through the documented CLI or Tauri migration chain. No destructive migration is performed automatically.

SQLite migration `009_stock_transfers.sql` adds the offline transfer lifecycle requests, expanded receipt quantities, discrepancy records, audit/outbox triggers, and granular transfer permissions. Tauri registers it as version 9. MySQL migration `007_stock_transfers.sql` adds matching transfer actor, timing, idempotency, receipt discrepancy, and permission schema. Cloud transfer endpoints and transaction handlers remain to be implemented before online synchronization is available.

SQLite migration `019_printing_event_producers_v2.sql` adds nullable print error classifications, duplicate-pending guards, and v2 producers for saved printer configuration, kitchen/invoice print jobs, and attempts. It leaves existing print jobs, attempts and v1 outbox events unchanged. Tauri registers version 19. No MySQL schema change is required because cloud sync persists versioned JSON envelopes. Verify the migration on a disposable database first. Apply through `pnpm --filter @restaurant/api db:sqlite:migrate` only when authorized; Tauri applies its registered migration at desktop startup.

SQLite migration `020_core_event_producers_v2.sql` adds nullable ingredient actor/device provenance and upgrades new customer, ingredient, complete recipe-version, unit-conversion, draft-order and order-completion events to v2. Recipe version rows, all items, audit and outbox event are one SQLite statement transaction. It does not change historical outbox records or migrations 001–019. Tauri registers version 20. Test fresh initialization and producer rollback on a disposable database before applying. No MySQL schema change is included.

SQLite migration `021_unprovisioned_device_auth_cache.sql` rebuilds only `offline_auth_cache` without its foreign key to the locally provisioned `devices` table. This lets a first online POS sign-in save its verified, encrypted device-bound grant before the branch snapshot is installed. Existing encrypted cache rows and all other local data are copied unchanged; no MySQL migration is required. Tauri registers version 21. The migration is additive and applies on desktop startup; verify it on a disposable database before rollout.

### Phase 9B.1.7 event/provisioning audit

This audit adds no schema change and no migration. Migrations `001`–`019`
remain immutable. The current locally mutable customer, ingredient, recipe,
unit-conversion, draft-order and order-completion events still have v1 or
summary producers; see [the complete event matrix](sync-event-contracts.md).
Do not backfill or relabel those historical outbox rows. A future producer
upgrade must use a new additive migration after reviewing the actual event
transaction and adding real SQLite integration tests. The existing snapshot
endpoint is read-only and has no safe desktop installer; do not use it to
replace local data.

SQLite migration `010_printing_invoices.sql` adds local printer configuration, per-item kitchen print snapshots, immutable print-attempt history, invoice sequences, and invoice issuance on paid order finalization. Tauri registers it as version 10. MySQL migration `008_printing_invoices.sql` adds matching cloud schema and permissions; it does not implement cloud invoice issuance or print synchronization endpoints. See [printing and invoices](printing-invoices.md) for operation and hardware constraints.

SQLite migration `011_sync_engine.sql` backfills branch and idempotency metadata and adds retry, error and acknowledgment state to the existing outbox without deleting events. Tauri registers it as version 11. MySQL migration `009_sync_engine.sql` extends the existing event inbox/log and adds device state, conflict storage, idempotency indexes, and sync permissions. MySQL event acceptance is transactionally durable; business-table materializers are still required before cloud event-log acknowledgment can be treated as ERP replication. See [sync architecture](sync-architecture.md).

## Menu creation and individual user permissions

Apply MySQL migration `015_user_permissions_and_menu_creation.sql` using the normal migration runner before using individual grants or menu product creation. Existing role grants remain in place. Individual permissions add to role permissions and can be edited by an Owner with `roles.manage` and `permissions.view`. Sign out and sign in again on the POS to refresh its signed permission snapshot after changes.

```powershell
npx pnpm --filter @restaurant/api db:mysql:migrate
npx pnpm --filter @restaurant/api db:mysql:check
```

## Phase 9B.2 migrations

The additive MySQL migrations 020–023 and SQLite migrations 022–023 support
canonical application and inbound status. Back up persistent databases before
deployment and verify them on copies. Applied migrations are immutable. See
[the implementation report](sync-phase-9b2-report.md) for deployment order and
remaining limitations.

### SQLite 024 — inbound inventory projection

Migration 024 adds a transaction-scoped projection marker and updates the
adjustment audit trigger to preserve the source audit ID during inbound
projection. Normal local adjustments retain their existing audit behavior.
Tauri registers version 24. The marker is removed in the same transaction, and
an interrupted transaction rolls back. No historical migrations or events are
rewritten. Test against a copy before deploying.
