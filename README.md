# Restaurant ERP Monorepo

For current synchronization coverage, deployment steps and remaining blockers,
see [Phase 9B.2 implementation report](docs/sync-phase-9b2-report.md).

Foundation for a multi-branch restaurant POS and administration system. This repository contains independently buildable desktop, web, and API applications plus shared TypeScript packages, database schemas and migration tooling. POS screens and the broader ordering workflows are not implemented yet.

## Requirements

- Node.js 20.19 or newer (Node 22 LTS recommended)
- pnpm 9 or newer (workspace package currently pins pnpm 11.25.0)
- Rust toolchain and platform build prerequisites for Tauri desktop development
- MySQL 8 for later API-backed cloud persistence (the API health endpoint currently runs without a database)

## Install

From the repository root:

```sh
corepack enable
pnpm install
```

Copy `apps/api/.env.example` to `apps/api/.env` and configure MySQL before applying cloud migrations. Copy `apps/web/.env.example` to `apps/web/.env.local` to set the API URL. The desktop app opens its app-local SQLite database and applies embedded migrations on launch. See [docs/migration-guide.md](docs/migration-guide.md) for database commands.

## Run applications

Run each app from the monorepo root:

```sh
pnpm dev:desktop
pnpm dev:web
pnpm dev:api
```

The desktop command runs the Tauri shell and its Vite React frontend. `pnpm --filter @restaurant/desktop dev:web` runs only the frontend in a browser. The web dashboard runs at `http://localhost:3000`, and the API runs at `http://localhost:4000` (`/health`). Each app can also be run from its directory with `pnpm dev`.

## Checks and builds

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm build
```

Build and development commands can also be targeted with `pnpm --filter @restaurant/<desktop|web|api> <script>`.

## Workspace map

| Path                             | Purpose                                                                  |
| -------------------------------- | ------------------------------------------------------------------------ |
| `apps/desktop`                   | Tauri v2 + React + TypeScript POS shell with local SQLite initialization |
| `apps/web`                       | Independent Next.js + React + TypeScript admin dashboard                 |
| `apps/api`                       | Express + TypeScript API, the sole cloud MySQL access boundary           |
| `packages/types`                 | Shared TypeScript domain types                                           |
| `packages/validation`            | Shared framework-neutral validation helpers                              |
| `packages/business-logic`        | Shared business logic                                                    |
| `packages/ui`                    | Shared UI package entry point                                            |
| `database/mysql/migrations`      | Cloud MySQL migrations                                                   |
| `database/sqlite/migrations`     | Local POS SQLite migrations                                              |
| `docs/architecture.md`           | Architecture boundaries                                                  |
| `docs/database-architecture.md`  | Database ownership, transaction and sync boundaries                      |
| `docs/database-relationships.md` | Entity relationships and indexes                                         |
| `docs/inventory-costing.md`      | Inventory ledger and weighted-average cost rules                         |
| `docs/database-precision.md`     | Currency, quantity and cost storage/rounding                             |
| `docs/migration-guide.md`        | Migration commands and recovery guidance                                 |

TypeScript aliases are configured in `tsconfig.base.json` using the `@restaurant/*` names. Workspace packages use `workspace:*` dependencies where directly consumed.

## Data boundaries

The POS operates on its local SQLite store independently and never connects to cloud MySQL. Cloud access is available only through the Express API. Migration directories are separate so local and cloud schemas can evolve independently.

## Database setup

Set `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`, and optional `MYSQL_PORT` in `apps/api/.env`, then run the API database connection check and apply the MySQL migration. The desktop database is local and does not need MySQL credentials or an internet connection.

## Remaining setup

Install Rust and the platform-specific Tauri prerequisites before running the native desktop shell. Offline synchronization setup and current limits are documented in [docs/sync-architecture.md](docs/sync-architecture.md).

## Authentication setup

Configure `AUTH_ACCESS_SECRET`, MySQL, SMTP, CORS origins, and an RSA offline-grant key pair in `apps/api/.env`. Keep the RSA private key only on the API host. Configure its matching public key and a registered device UUID in `apps/desktop/.env` (copy `apps/desktop/.env.example`). Then:

```sh
pnpm --filter @restaurant/api db:mysql:migrate
pnpm --filter @restaurant/api auth:create-owner
```

The owner command prompts for organization and account details and hides password input. The organization must already exist. The web sign-in page is `/login`; the desktop caches an encrypted, signed, device-bound authorization grant for up to 24 hours after successful online sign-in. See [docs/authentication-authorization.md](docs/authentication-authorization.md) for routes and offline limitations.

## Desktop POS

The desktop now includes local order entry for dine-in, takeaway and delivery, draft persistence, customer operations, split payments, inventory-checked finalization, order completion and full-refund voids. It uses SQLite request triggers to commit each logical operation, inventory changes, snapshots and outbox events atomically. Sync marks events complete only after API acknowledgment.

Kitchen item and customer invoice printing use the local WebView print dialog. Migration 019 records v2 events for persisted print jobs, attempts, failures, reprints and saved printer configuration. A submitted status means handoff to the OS print flow, not confirmed paper output. See [printing and invoices](docs/printing-invoices.md) for the event and hardware limitations.

The API provides authenticated event upload, status, error, change-feed and bounded branch provisioning snapshot/chunk endpoints. A desktop provisioning client and native Rust staging/activation implementation are present. The native command uses SQLite transactions and a recoverable backup/swap marker, and preserves local outbox and operational rows. However, the Rust/Cargo tests and the live MySQL chunk API could not be verified in this environment, so Stage 1 remains blocked pending those checks. Cloud business-table materialization and inbound cloud-change reducers are not implemented: event acknowledgment means its immutable envelope was stored in the cloud log, not that a MySQL sale or inventory record was materialized. Product image and modifier configuration sources are also not present yet. Read [docs/sync-architecture.md](docs/sync-architecture.md), [docs/migration-guide.md](docs/migration-guide.md), and [docs/desktop-pos.md](docs/desktop-pos.md) for boundaries and setup.

## Desktop inventory

The desktop Inventory screen provides branch-local stock overview, ingredient create/edit/deactivation, recipe version creation, movement history, stock adjustments, wastage and physical counts. Run the local database migrations with the Tauri app; SQLite migration 007 installs the inventory schema extensions and atomic operation triggers. MySQL migration 005 adds matching organization-level fields and inventory permissions. Details, precision, and current workflow limits are in [docs/inventory-costing.md](docs/inventory-costing.md).

## Desktop suppliers and purchasing

The Inventory workspace now includes local supplier and purchasing workflows: supplier records, purchase orders and approval, direct/partial receipts, invoice-linked payments, and invoice-linked stock returns. Confirmed receipts update SQLite stock balances, WAC, immutable movement history, audit history, and pending outbox events atomically. The desktop uses permission-scoped stock locations and does not connect to MySQL. Cloud purchase synchronization is not implemented because corresponding API endpoints are not available. See [docs/purchasing.md](docs/purchasing.md) for precision, landed-cost allocation, and known scope limits.

## Stock transfers

Inventory now includes a Stock transfers section for offline transfer submission, approval, dispatch, transit reporting, partial destination receiving, discrepancy review/resolution, and cancellation before dispatch. Dispatch snapshots source cost and atomically moves stock into the transfer's transit location. At receipt, only usable quantities become destination stock; damaged and missing quantities become auditable discrepancies. See [docs/stock-transfers.md](docs/stock-transfers.md) for location security and offline device implications. Transfer events remain pending until a cloud synchronization API acknowledges them.

## Synchronization

SQLite migration 011 extends the existing outbox with retry, acknowledgment, scope and idempotency metadata. MySQL migration 009 adds the durable event inbox/log, device sync state, conflicts, and sync permissions. Apply both through the documented migration commands. The transport and provisioning snapshot are implemented; cloud event materializers and inbound local reducers remain outstanding. See [docs/sync-architecture.md](docs/sync-architecture.md).

The Phase 9B.1 producer audit records which events are contract-valid/tested and which locally supported operations remain outside v2. Provisioning now transfers snapshots in integrity-checked chunks and stages installation natively; native recovery verification and live MySQL verification are still required before the Stage 1 gate passes. Do not start later synchronization stages until those checks pass. See [the completion audit](docs/sync-event-contracts.md#phase-9b1--event-contract-completion-audit).

SQLite migration 020 upgrades supported customer, ingredient, recipe-version, unit-conversion, draft-order, and order-completion writes to v2 committed snapshots. It is included in the Tauri migration chain; do not apply it to the working database without explicit authorization. Producer and remaining-work status are recorded in [the event audit](docs/sync-event-contracts.md#phase-9b17a--core-sqlite-v2-producer-completion).

## Printing

Kitchen and invoice print jobs join the same outbox and remain independent local workflows. Their cloud history is not materialized yet. See [docs/printing-invoices.md](docs/printing-invoices.md).
