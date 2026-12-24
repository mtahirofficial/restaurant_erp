# Inventory and costing rules

## Weighted average cost

For each location and ingredient:

`new average = (existing quantity × existing unit cost + incoming quantity × incoming unit cost) / (existing quantity + incoming quantity)`

Purchases use the invoice receipt cost. A transfer carries the source location's current WAC through a dedicated empty transit location; the destination blends that source cost into its own WAC. The source is reduced at the same source cost. The stock ledger records quantity and cost on every movement.

Shared TypeScript costing uses `bigint` scaled integers and half-up integer division, never JavaScript floating-point arithmetic. SQLite stores six-decimal scaled integer quantities and micro-paisa unit costs. MySQL stores quantities and paisa-per-unit costs as `DECIMAL(20,6)` and converts decimal text at the business boundary.

## Stock movements

Stock movements are immutable. Corrections use a reversal movement or adjustment; they do not edit or delete the original. Both database migrations install a delete-blocking trigger. The ledger retains history; `inventory_balances` and `inventory_costs` are transactionally maintained projections.

## Sale finalization

SQLite and MySQL repository operations validate the order, branch-owned stock location, every required ingredient and recipe snapshot before deductions. They then update balances/costs, append negative movements and store recipe/ingredient/cost snapshots in one transaction. A shortage or write failure rolls back. The Tauri desktop checkout uses SQLite's single-statement request trigger boundary; the Express inventory services provide the cloud-side costing boundary.

## Transfers

The SQLite and MySQL transfer repositories ship all lines atomically from source to a dedicated transit location and record source WAC. Receipts can be partial; cumulative received quantity cannot exceed shipped quantity. Each partial receipt moves stock from transit to destination at the recorded source cost and updates destination WAC. Receipt value is allocated in paisa across partial receipts, with the final receipt taking the remaining rounded transfer value.

## Desktop inventory operations

SQLite migration `007_inventory_management.sql` adds ingredient descriptions and replenishment thresholds, purchase-unit metadata, conversion factors, recipe status, and original purchase quantity/unit snapshots. The desktop inventory screen reads balances and costs from `inventory_balances` and `inventory_costs`; it does not fabricate stock. Users need the corresponding offline permission grant. Location selection is limited to the session's assigned branch; an Owner grant may additionally inspect organization warehouse locations.

Adjustment and wastage writes use one SQLite request insert. Triggers validate organization/location/ingredient scope and available stock, then write the document and lines, update both balance projections, append a ledger movement and create an outbox event in the same statement transaction. Wastage uses the pre-operation location WAC. Negative adjustments are valued at current WAC; positive corrections require an incoming unit cost and blend that cost into WAC. Local costs use micro-paisa scaled integers.

Physical counts snapshot active ingredient quantities when a session starts. Finalization verifies each current balance still matches the snapshot, requires every count value, and inserts needed adjustments while changing the count state and adding an outbox event. Any validation or constraint error rolls the whole operation back; concurrent activity requires a recount.

Recipe editing creates a complete new immutable version through one request insert; item records and version metadata commit atomically. Finalized POS orders retain their recipe snapshots. Unit conversion factors use six-decimal scaled integers and require matching dimensions. Purchase invoice rows include fields for supplier-entered quantity, unit and conversion factor alongside normalized base-unit quantity.

## Current desktop scope boundaries

The local screens support ingredient CRUD/deactivation, recipe version creation, stock overview, ledger browsing, adjustments, wastage and counts. Purchase receiving, supplier returns, transfer administration and cloud inventory APIs are not included here. Recipe quantities are entered in each ingredient's base unit; conversion factors are stored but a purchasing workflow does not yet apply them. The legacy schema has no ingredient-category entity, so category/date filters and grouping are unavailable. Inventory outbox items remain pending until a sync endpoint acknowledges them.
