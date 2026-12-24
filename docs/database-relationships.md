# Database relationships

## Organization and access

`organizations` owns `branches`, users, roles, units, products, suppliers, customers and configuration. Branches own stock locations, devices, tables, orders and branch settings. A stock location may omit `branch_id` for the central warehouse. User-to-branch access is explicit. A device is unique by organization, branch and device type (one initial POS device per branch).

Roles join permissions through `role_permissions`; users join roles through `user_roles`. Deleting referenced entities is restricted.

## Catalog and purchasing

Ingredients refer to a base unit. Unit conversions are directional and unique by unit pair. Product categories form a self-reference. Products have variants; each versioned recipe belongs to a variant and contains ingredient quantities. Purchase orders and invoices have a supplier and destination stock location, which allows warehouse and direct-branch purchasing. Invoices, supplier returns, and payments retain separate line/event records.

## Inventory and transfers

`inventory_balances` is the current quantity projection keyed by location and ingredient. `inventory_costs` stores the location-specific WAC and inventory value. `stock_movements` is the append-only audit ledger. Receipts, sales, waste, adjustments, and transfers reference source transactions by type and UUID. Reversal rows point to the movement they correct.

Transfers name source, destination and a dedicated transit location. The shipment transaction moves stock out of the source and into transit at source WAC. Each receipt has its own received lines, so partial receiving is represented without pretending the whole shipment arrived. The SQLite receipt transaction checks cumulative received quantity against shipped quantity and rejects over-receipts.

## Sales and printing

Orders are branch and device scoped, have a unique branch order number and device idempotency key, and contain immutable price/cost snapshots at finalization. Recipe snapshot rows preserve ingredient, quantity and cost for each order item. Payments, delivery details, customer invoices and status history are separate. Print jobs and attempts are retained for retry/audit.

## Synchronization and audit

The local outbox is ordered per device. The cloud inbox is unique per device/event. Cursors are per device/stream; errors are retained for inspection and retry. Audit logs identify actor, entity and event time.

## Important indexes

- Unique organization codes, branch codes, entity codes, user emails and product/ingredient identifiers.
- `stock_movements(location_id, ingredient_id, occurred_at)` for ledger history.
- `orders(branch_id, status, created_at)` for register/day views.
- `sync_outbox(device_id, synced_at, sequence_no)` for pending uploads.
- Destination/status and transfer/status indexes for purchasing and receiving queues.
- Audit entity/time index for historical lookups.

All business foreign keys restrict deletion. IDs shared between SQLite and MySQL are application-generated UUID v4 strings.
