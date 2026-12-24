# Offline synchronization architecture

## Phase 9B.2 status

Cloud materialization and limited native inbound reducers are implemented. See the
[implementation report](sync-phase-9b2-report.md) for coverage, verification and
remaining blockers. Full bidirectional synchronization is incomplete. The earlier
phase notes below describe the architecture at the time they were written.

## Transport and processing boundary

Local business commands write SQLite documents, ledger entries, audit records, and `sync_outbox` in their existing transaction. Migration `011_sync_engine.sql` adds durable event identity, ordering, retry, and dependency metadata. Migration `012_sync_processing_state.sql` adds local cloud-processing state and inbound/provisioning metadata. Outbox rows are retained.

The desktop uploads batches of at most 20 through the authenticated Express API. `synced_at` and the legacy `sync_status=acknowledged` mean only that the API durably received the event. `cloud_status` independently records `pending_upload`, `received`, `validated`, `pending_application`, `applied`, `rejected`, `conflict`, `retryable_failure`, or `permanently_failed`. The client does not rerun checkout, costing, purchasing, transfer, or invoice operations.

The API derives organization, branch, device, and user from the session and active device. It validates scope claims, permissions, event version/type, payload size, sensitive fields, idempotency, and device sequence. MySQL migration `010_sync_materialization_states.sql` records the processing lifecycle and immutable state history. Request-driven processing applies supported events transactionally after ingestion.

## Event inventory and materialization readiness

See [Sync event producer audit and materialization contracts](sync-event-contracts.md)
for the migration-by-migration event inventory, aggregate identities, canonical
table mapping, and producer gaps.

The current SQLite producer coverage matrix is maintained in [sync-event-contracts.md](sync-event-contracts.md). Migrations 014–020 produce v2 committed-result payloads for sales/voids/invoices, supported purchasing, transfers, inventory operations, persisted printing operations, and supported customer/ingredient/recipe/unit-conversion/draft-order operations. Earlier v1 outbox rows remain unchanged and transport-compatible.

Payloads are not uniformly replayable canonical records. A v2 validated contract is local producer evidence, not proof of cloud application. Older and remaining summary events are not upgraded in place: doing so would change their immutable hashes and fabricate details that were never stored. A canonical materializer must not infer missing values from current master data or rerun local business logic. No cloud materializer is included in this phase.

## API endpoints

- `POST /api/sync/events`: authenticated batch upload; the acknowledgment distinguishes `received` from `applied`.
- `GET /api/sync/status`: last received sequence, last upload acknowledgment time, pending materialization count, applied count, conflict count, failed count, and `materializationAvailable`.
- `GET /api/sync/errors`: server-side errors with associated processing state where available.
- `GET /api/sync/changes?after=<cloud-sequence>&limit=<1..100>`: branch-scoped feed, restricted to events marked `applied`.
- `POST /api/sync/provisioning/snapshot`: consistent branch snapshot excluding password hashes and session secrets.

The applied-only feed is consumed by native desktop reducers for a subset of master data. Unsupported changes stop the cursor. See the Phase 9B.2 report for the remaining transfer and financial projection work.

## Ordering, retry, and dependencies

SQLite assigns each event a monotonically increasing per-device sequence inside the source operation. The cloud currently enforces contiguous device sequence acceptance. This provides transport ordering but can block later events behind a permanently invalid earlier event. It is not a substitute for aggregate dependency validation or dependency-aware processing. There is no safe repair UI yet; do not delete an event or reset sequence state to bypass a missing parent.

Network failures use exponential backoff. Failed outbox rows and cloud inbox rows are retained. Event UUID, idempotency key, device sequence, and payload hash prevent repeated uploads from creating duplicate inbox records. The API records received, validated, and pending-application transitions in `sync_event_state_history`.

## Inventory, transfers, and accounting safety

Cloud materialization replicates committed source results, including recorded quantities, costs and movement references. It must not call checkout, stock deduction, WAC recalculation, or invoice issuance a second time. Unique event and movement references guard idempotency. Coverage and limitations are listed in the Phase 9B.2 report.

New sale finalization, invoice issuance, void, purchase receipt, transfer lifecycle, inventory adjustment/wastage/count finalization, supported supplier/PO/payment/return operations, persisted printing operations, and supported core master-data/draft-order operations are emitted as v2 from committed SQLite rows by migrations 014–020. Producer-level coverage and legacy handling are recorded in [sync-event-contracts.md](sync-event-contracts.md).

Transfer events are visible to a destination only after cloud application. The `/changes` query now filters on `status='applied'`; an uploaded dispatch cannot authorize destination receipt. Since no cloud materializer or desktop reducer is active, cross-branch transfer replication and receipt remain unavailable. Disconnected devices do not share transfers automatically.

## Conflict and authority policy

Financial and inventory events are immutable. Master-data updates compare recorded timestamps and conflicting changes are stored in `sync_conflicts`. A controlled resolution and compensating-event workflow remains outstanding.

## Provisioning and inbound installation

The authenticated snapshot endpoint reads a repeatable-read MySQL view scoped to the current organization, branch, and registered device. It excludes password hashes and session material, emits schema/version/cursor/row-count metadata, and stores the canonical snapshot in 256 KiB SHA-256-checked chunks with a 30-minute expiry. MySQL migration `013_provisioning_chunks.sql` adds the bounded chunk store. Collections are capped at 5,000 rows and total snapshot size at 64 MiB; an oversized collection is rejected without returning a partial snapshot.

The desktop downloads each chunk in sequence, checks its metadata and digest, rejects duplicate/missing/mixed-version chunks, reassembles the canonical JSON, and verifies the final snapshot digest and scope. API, desktop, and native Rust use locale-independent key ordering for canonical JSON. It closes the SQL plugin database before invoking `install_provisioning_snapshot` in the native Tauri layer. Rust copies the current database through SQLite's online backup API to a separate staging file, applies master/opening data in one SQLite transaction with foreign keys enabled, verifies `foreign_key_check`, `integrity_check`, and installed provisioning state, then writes a durable swap marker and renames the active database to a backup before activating the staged file. The backup is retained until the activated file passes integrity, foreign-key, and provisioning-state verification. The native command and startup recovery target the Tauri SQL plugin's AppConfig database directory.

At application startup, the native setup hook checks the swap marker before the frontend opens SQLite. It completes a verified candidate activation or restores the retained backup. WAL content is included by SQLite backup; the source is checkpointed and switched out of WAL only after staging succeeds, and sidecar files are removed only after connections are closed. The installer merges/upserts configuration without deleting operational records, retains outbox, inbox, cursor, encrypted offline authorization, and local business rows, and does not overwrite existing inventory balances. If local pending or unapplied outbox events exist, existing local master records are preserved while missing provisioning rows can be added. Fresh mode rejects databases containing operational records. Replacement mode rejects events owned by another device and refuses organization/branch changes; same-device pending events remain in the copied database.

Native provisioning and recovery tests have been run in the Phase 9B.2 environment. See the [implementation report](sync-phase-9b2-report.md) for the tested scope and remaining verification limits.

## Phase 9B.1 — Event Contract Completion Audit

The comprehensive producer matrix, API validation findings, domain authority
decisions, and provisioning audit are maintained in
[sync-event-contracts.md](sync-event-contracts.md). Phase 9B.2 is blocked until
remaining v1 master-data and order lifecycle producers have committed-result
contracts, provisioning is natively verified and safely installable, and cloud dependency
and recovery processing are implemented and verified. Contract validation and
durable inbox receipt alone are not materialization readiness.

## Operational limitations

This is not complete bidirectional ERP synchronization. Desktop financial and transfer reducers, cloud-origin change publication, controlled conflict recovery and two-device verification remain outstanding. The [implementation report](sync-phase-9b2-report.md) identifies the tested scope.

## Deployment and troubleshooting

After backup and verification on copies, apply the additive MySQL migrations through `023_order_sync_scope.sql` and registered SQLite migrations through `023_committed_inventory_results.sql`. Configure `MYSQL_*`, `AUTH_ACCESS_SECRET`, HTTPS, CORS, `VITE_API_URL`, and `VITE_POS_DEVICE_ID`. Confirm registered device scope and `sync.upload`, `sync.pull`, and `sync.provision` permissions. Review `/api/sync/status` and `/api/sync/errors`; a `received` or `pending_application` state is not proof that canonical cloud data exists.

# Transfer producer implementation note

SQLite migration `016_transfer_event_producers_v2.sql` adds a movement operation reference and v2 outbox materialization triggers. They run in the existing transaction after lifecycle triggers have written movements, status and audit records and before request rows are deleted. Only new transfer events are upgraded; historical v1 events remain unchanged. Event identity and idempotency key are the durable outbox UUID, retained across transport retries.

Dispatch depends on approval. Receipt depends on dispatch; subsequent partial receipts depend on the previous receipt event. Resolution depends on the receipt for its discrepancy. Movement references are scoped to the dispatch operation or receipt ID, avoiding accidental inclusion of other receipt movements at the same timestamp. The receipt payload distinguishes accepted usable stock from damaged/missing quantities, and destination WAC is copied from the persisted location cost row. Discrepancy resolution records no correction movement because the existing resolution operation creates none.

Cancellation remains allowed only before dispatch and records no stock movements. The desktop has no supported post-dispatch reversal/correction lifecycle, so none is emitted. Discrepancy reporting is part of the receipt event, not a separate event. Offline destination devices still cannot receive a transfer until it has actually been synchronized or provisioned locally. These changes implement local producers only; cloud materialization remains separate.

# Inventory event producer transaction

Migration `017_inventory_event_producers_v2.sql` snapshots operation pre-state in a SQLite `BEFORE INSERT` trigger, then the existing inventory operation transaction commits the stock document, balance/WAC update, movement and audit before inserting a version 2 outbox row. The operation request and pre-state snapshot are removed only after the event insert succeeds. Adjustment and wastage outbox failure therefore rolls back the full write.

Count finalization checks unchanged system balances, posts per-ingredient adjustment operations for nonzero variances, finalizes the count, writes its audit and emits one full count result event. Nested operation events, movements and the count event share the finalize statement transaction. Count-generated adjustments carry a local count reference so count events join only their own committed movements. If final outbox insertion fails, all nested movements and status changes roll back.

Count creation and line entry are draft-only local work in the current repository; they have no outbox producers. The v2 finalized event is emitted only on successful finalization. Migration 017 is SQLite-only because the added snapshot and source-count linkage columns are local producer metadata; this phase does not add cloud materializer schema.

# Purchasing producer transaction

SQLite migration `018_purchasing_event_producers_v2.sql` builds v2 supplier, purchase-order creation/approval, supplier-payment, and supplier-return payloads from the rows committed by the existing write triggers. The common outbox enrichment trigger is recreated after the committed-result trigger definitions so it executes first and retains transfer payload shaping without replacing these payloads. Outbox insert failure rolls the enclosing supplier/purchasing operation back.

Return pre-state snapshots exist only for the duration of the write request. Return payloads include source invoice-line cost and actual stock movement cost, while inventory value reduction reflects persisted before/after values from the existing return costing operation. The producer verifies source cost identity; it does not recalculate current WAC or source invoice data. Existing supplier payments can be linked to one invoice or left unapplied; no split allocation table exists. Purchase-order draft editing, submission and cancellation are not supported by the current UI/repository and have no event producers. Migration 018 changes SQLite only; no canonical MySQL schema or cloud materializer is introduced.

### Phase 9B.2 inventory inbound projection

The native reducer accepts branch-scoped adjustment, wastage and finalized-count
snapshots. It checks the local quantity, WAC and inventory value against the
recorded before-state, then writes the committed movement and result in the same
transaction as the inbox receipt and cursor. Count finalization links previously
applied adjustment movements without changing stock again. Migration 024 avoids
generating a second adjustment audit while preserving the original audit ID.
Cross-branch transfer and other transactional reducers remain unimplemented.
