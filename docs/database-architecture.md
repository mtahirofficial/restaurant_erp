# Database architecture

## Ownership

- MySQL 8/InnoDB is the cloud source of truth. `apps/api` owns its pool, credentials, migration runner and cloud-facing database repositories.
- Each POS installs one local SQLite database through Tauri SQL plugin. Its schema is embedded at compile time from `database/sqlite/migrations` and allows offline reads/writes.
- The desktop package has no MySQL driver or cloud credentials. The web app talks to the API.
- MySQL and SQLite migrations are separate artifacts. They represent the same business entities with engine-appropriate types and behavior.

MySQL credentials are read only from the API environment. The pool never logs credentials, limits concurrency, keeps decimal values as strings, and supports TLS validation (`MYSQL_SSL=true`, with an optional CA file). Set TLS off only for an explicitly local development server.

## Record identity and ownership

Every business record receives a UUID v4 in the application layer (`createRecordId`). The value is a 36-character string in both databases so records can be synchronized without translating IDs. Organization IDs scope tenant-owned data. Branches belong to one organization; stock locations optionally belong to a branch so central and in-transit locations can be represented. Branch-bearing writes use composite `(organization_id, branch_id)` references.

Foreign keys use `RESTRICT`, and historical records are retained. Status changes, reversals, adjustments and audit/sync events provide correction history. Stock movement deletion is rejected by an engine-specific trigger.

## Transaction boundaries

SQLite migrations execute in a transaction and are tracked by version, filename and SHA-256 checksum. The CLI SQLite adapter uses SQLite WASM to apply the same SQLite migration files and exports a valid SQLite file. Tauri uses its native SQL plugin and its own migration history. MySQL DDL implicitly commits; each migration is recorded only after all its statements succeed, so a failed migration can leave partial DDL and must be repaired before retrying.

The inventory repositories implement atomic SQLite and MySQL receipt and sale-consumption operations. Sale consumption locks/validates every ingredient first, then writes balances, movement rows and recipe snapshots in one transaction. SQLite uses an immediate transaction and conditional balance updates; MySQL locks balance rows in deterministic ingredient order with `SELECT ... FOR UPDATE`.

Draft orders do not touch stock. Finalization rejects non-draft orders, branch/location mismatches, shortages and partial deductions. The reusable database services are not yet wired into a POS screen or cloud order endpoint.

## Synchronization

SQLite outbox events have a per-device sequence and idempotency key. The API records inbox event IDs and cursors to make retries safe. A cloud acknowledgement must be persisted locally before outbox rows are marked synced. Synchronization transport and conflict resolution are outside this database foundation.
