# Architecture

- `apps/desktop` is the Tauri POS shell. Local persistence belongs in SQLite and is independent of network availability.
- `apps/web` is the standalone Next.js administration dashboard.
- `apps/api` is the Express boundary for cloud data. Only this service should connect to MySQL.
- `packages/*` contains framework-neutral shared code or UI primitives for use across applications.
- MySQL and SQLite migrations are maintained separately under `database/`.
- `apps/api/src/auth` is the central cloud authentication authority. Clients use API sessions and permission checks; offline POS uses a short-lived signed local authorization grant.

The desktop application must never use MySQL drivers or connect directly to the cloud database. It uses the API for online authorization and a short-lived signed authorization cache while offline. Synchronization of offline business operations is a separate future capability.
