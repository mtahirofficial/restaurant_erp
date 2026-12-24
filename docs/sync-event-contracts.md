# Sync event producer audit and materialization contracts

## Phase 9B.2 coverage

See the [implementation report](sync-phase-9b2-report.md) for the current cloud
and desktop coverage matrix, live test results and remaining blockers. The
producer audit below records earlier phases. A valid contract alone does not
prove that its event can be applied safely.

This document records the SQLite producers found in migrations `004` through
`010`, the event identity each producer uses, its current payload quality, and
the canonical MySQL records a later materializer would own. It is an audit of
the code in this repository, not a claim that cloud materializers exist.

## Contract versions

- Version 1 is the legacy payload format. It is accepted for transport and
  retained for compatibility, but it is **not** sufficient evidence to replay
  a canonical business transaction unless an event-specific adapter can prove
  every immutable value is present. Do not infer missing values from current
  master data.
- Version 2 schemas and runtime validation are declared in
  `packages/types/src/sync-events.ts` and
  `packages/validation/src/sync-events.ts`. A payload is materialization-ready
  only when it passes its event-specific v2 validator.
- Existing pending outbox rows are not rewritten in place. Their original
  payload and hash are historical data. A future producer upgrade must emit a
  new event contract/version for new operations; old rows need an explicit
  migration/repair policy before any materializer can consume them.
- SQLite migrations 014–019 upgrade the supported sale/invoice/void,
  purchasing, transfer, inventory-operation/count and persisted-printing
  producers. New customer, ingredient, recipe, unit-conversion, draft-order
  and order-completion writes still have v1/summary producers. See the Phase
  9B.1 audit matrix below for exact status.

## Producer inventory

| Event(s)                                                                 | Producer and aggregate                                                    | Current emitted payload                                                                                                                 | Canonical MySQL records                                                                                     | Dependency / readiness                                                                                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `order.draft.saved`                                                      | POS draft write trigger; order UUID                                       | Draft and line snapshots in the write request                                                                                           | `orders`, `order_items`, modifiers, status history                                                          | Mutable draft state; legacy payload. Must not deduct stock.                                                                          |
| `customer.create`, `customer.update`                                     | Customer write trigger; customer UUID                                     | Customer request snapshot                                                                                                               | `customers`                                                                                                 | Mutable, needs version/CAS semantics; current payload does not carry a verified base version.                                        |
| `order.finalized`                                                        | Checkout trigger plus migration 014; order UUID                           | Version 2 persisted order/item/SKU/payment/recipe/movement/invoice/delivery snapshots                                                   | `orders`, `order_items`, modifiers, recipe snapshots, payments, stock movements/balances, invoice, delivery | Complete committed snapshots; validator and SQLite producer test cover sale and outbox rollback.                                     |
| `order.completed`                                                        | Order lifecycle trigger; order UUID                                       | Status change summary                                                                                                                   | `orders`, status history                                                                                    | Legacy v1; requires richer audit/state data before materialization.                                                                  |
| `order.voided`                                                           | Lifecycle trigger plus migration 014; order UUID                          | Version 2 refunds, original/reversal movement references, invoice/order scope                                                           | `orders`, status history, refunds, stock movements/balances                                                 | Exact persisted reversals; lifecycle test covers void, but no dedicated v2 assertion yet.                                            |
| `ingredient.created`, `ingredient.updated`                               | Ingredient triggers; ingredient UUID                                      | Ingredient columns                                                                                                                      | `ingredients`                                                                                               | Mutable master data; needs version conflict detection.                                                                               |
| `recipe.version.created`, `recipe.item.created`                          | Recipe triggers; recipe UUID/item rows                                    | Version or line identifiers/columns                                                                                                     | `recipes`, `recipe_items`                                                                                   | Recipe version must precede dependents; snapshots must remain immutable.                                                             |
| `unit_conversion.updated`                                                | Conversion trigger; conversion UUID                                       | Conversion columns                                                                                                                      | `unit_conversions`                                                                                          | Mutable reference data; needs version conflict detection.                                                                            |
| `inventory.adjustment`, `inventory.wastage`                              | Inventory write triggers; adjustment/wastage UUID                         | Operation result payload                                                                                                                | `stock_adjustments` / `stock_wastage`, items, `stock_movements`, balances and costs                         | Must replicate committed movement IDs, quantities and costs exactly once.                                                            |
| `inventory_count.finalized`                                              | Count finalization trigger; count UUID                                    | Count snapshot / finalized state                                                                                                        | `inventory_counts`, count items, adjustment movements/balances                                              | Depends on captured system quantities and resulting movement IDs.                                                                    |
| `supplier.saved`                                                         | Supplier write trigger; supplier UUID                                     | Version 2 committed supplier fields, change type, actor/device and audit reference                                                      | `suppliers`, audit log                                                                                      | Complete operation snapshot; cloud still needs a master-data conflict/version policy.                                                |
| `purchase_order.created`                                                 | PO write trigger; order UUID                                              | Version 2 committed draft, destination, currency, actor/audit and line snapshots                                                        | `purchase_orders`, `purchase_order_items`, audit log                                                        | Draft only; no stock movement. Linked receipt depends on this event when created on this device.                                     |
| `purchase_order.approved`                                                | Approval trigger; approval request UUID / PO UUID                         | Version 2 committed status transition, approver, audit and create-event dependency                                                      | `purchase_orders`, approval/audit data                                                                      | Strict dependency on PO creation. No inventory movement.                                                                             |
| `purchase.received`                                                      | Receipt trigger plus migration 015; invoice UUID                          | Version 2 committed invoice, location, currency, lines, source inputs (nullable only when absent), landed costs and movement references | `purchase_invoices`, invoice items, movements, inventory balances/costs, PO received quantities             | Receipt producer test validates version, exact committed quantities/cost and movement ID.                                            |
| `supplier_payment.created`                                               | Supplier payment trigger; payment UUID                                    | Version 2 committed amount/method/invoice/currency, actor/audit and allocation when linked                                              | `supplier_payments`, audit log                                                                              | Immutable; linked invoice receipt dependency where available. Unlinked payments are unapplied advances.                              |
| `supplier_return.finalized`                                              | Return trigger; return UUID                                               | Version 2 source receipt line, historical cost inputs, committed movement and inventory before/after values                             | `supplier_returns`, return items, movements, supplier credit, audit log                                     | Immutable; depends on receipt event when available. Original receipt cost is retained.                                               |
| `transfer.created`                                                       | Transfer trigger; transfer UUID                                           | Transfer and line snapshot                                                                                                              | `stock_transfers`, items                                                                                    | No stock change at creation. Depends on both locations belonging to same organization.                                               |
| `transfer.submitted`, `transfer.approved`                                | Lifecycle triggers; transfer UUID                                         | Currently transfer ID only                                                                                                              | Transfer state/audit                                                                                        | Not sufficient for standalone state materialization; strict aggregate dependency on creation.                                        |
| `transfer.dispatched`                                                    | Dispatch trigger; transfer UUID                                           | Dispatch request identity                                                                                                               | Transfer items/state, source/transit movements and transit quantities                                       | Not materialization-ready until dispatch quantities, captured source WAC and movement references are included.                       |
| `transfer.receipt.created`                                               | Receipt trigger; transfer UUID                                            | Receipt request with usable/damaged/missing values                                                                                      | Receipt, receipt items, destination/transit movements, discrepancies, destination balances/costs            | Must depend on applied dispatch and previous receipts; include actual movement references and exact source cost.                     |
| `transfer.cancelled`, `transfer.discrepancy.resolved`                    | Transfer lifecycle triggers                                               | Transfer/discrepancy ID, optionally resolution notes                                                                                    | Transfer state, discrepancy resolution and audit                                                            | Dispatched transfers cannot be cancelled; resolution needs explicit audit and compensating stock/financial entries where applicable. |
| `invoice.issued`                                                         | Finalization trigger plus migration 014 checkout enrichment; invoice UUID | Version 2 immutable invoice, order/item/payment snapshots and finalized-order dependency                                                | `customer_invoices`, `orders`, items, payments                                                              | Strict dependency on finalized event; checkout producer test validates linked snapshot.                                              |
| `printer.configured`                                                     | Printer config trigger; request UUID                                      | Persisted redacted label, role, width, enabled/default state and audit                                                                  | `printer_devices`                                                                                           | Device-local OS printer name/address excluded; configuration event references the saved row.                                         |
| `printing.kitchen.queued`, `printing.kitchen.submitted/failed/cancelled` | Kitchen job/attempt triggers; job or attempt UUID                         | Item snapshot, printer snapshot, attempt result and audit                                                                               | Kitchen jobs and attempts                                                                                   | Job request depends on available order event; attempt depends on its job event.                                                      |
| `printing.invoice.queued`, `printing.invoice.submitted/failed/cancelled` | Invoice job/attempt triggers; job or attempt UUID                         | Invoice number and immutable print snapshot, printer snapshot, attempt result and audit                                                 | Invoice print jobs and attempts                                                                             | Request depends on invoice issuance; attempt depends on request and issuance; no second invoice issuance.                            |

The event type allowlist is `SYNC_EVENT_TYPES` in the shared types package.
The runtime validator rejects unknown event types and unsupported payload
versions. `materializationReady` is deliberately separate from transport
validity.

## Transaction and ordering guarantees

The business write request triggers insert the local business rows, immutable
movement ledger rows, audit row, and outbox event in the same SQLite
transaction. An abort in any trigger aborts the entire write. The per-device
sequence orders transport writes; it does not replace aggregate dependencies.
At minimum, order finalization precedes void/refund and invoice events, purchase
order creation precedes receipt, and transfer dispatch precedes every receipt.
Independent aggregates should not be blocked by unrelated failed aggregates.

The API stores and validates uploaded events, then applies supported snapshots
through request-driven processing. A received or validated event is not an
applied event. Cloud transactions must not rerun checkout, inventory deduction,
WAC, purchase receipt, transfer dispatch/receipt, or invoice issuance.

## Source purchase cost provenance

SQLite migration `013_sync_event_contracts.sql` adds nullable source purchase
price, line discount, and net-line minor-unit columns to purchase invoice items
and captures them from the receipt request while that request is still in the
same transaction. MySQL migration `011_sync_event_contracts.sql` adds matching
nullable columns. `NULL` means an older record's original source value is
unknown; it is not reconstructed from landed cost. This preserves a reliable
historical input for a future v2 receipt producer without changing old ledger
values.

## Earlier producer work before materialization

1. Give mutable master-data events explicit base/result versions and conflict
   behavior.
2. Add producer-level tests asserting every business commit has exactly one
   suitable event and that a rejected event write rolls back its transaction.
3. Only then add event-specific canonical materializers and integration tests
   against MySQL.

The Phase 9B.2 report records current materializer coverage. A passing validator
alone does not prove an event is ready for production replication.

## Version and test coverage matrix

| Producer family                                        | New writes                                                                  | Scope and identity                                                                 | Atomic source write                                                                                       | Producer-level evidence in API SQLite suite                                                                                                     | Coverage                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| POS finalization                                       | `order.finalized` v2; `invoice.issued` v2                                   | Org, branch, device, order; invoice uses invoice UUID and depends on order event   | Checkout request and nested order, inventory, invoice, and outbox triggers share one SQLite transaction   | Complete sale snapshot, exact recipe/movement costs, invoice linkage, runtime v2 validation, and rollback on outbox failure                     | Complete for these event payloads                          |
| POS void                                               | `order.voided` v2                                                           | Org, branch, device, original order; invoice, refund, and movement references      | Void request, refunds, stock reversals, audit, and outbox share one transaction                           | Full refund/reversal operation plus v2 payload validation                                                                                       | Payload covered; dedicated outbox failure assertion absent |
| Purchase receipt                                       | `purchase.received` v2                                                      | Org, device branch, invoice aggregate/receipt UUID, destination stock location     | Purchase trigger posts invoice, lines, balance/cost, movements, audit, and outbox atomically              | Receipt payload checks movement ID, unknown source values as null, quantity, landed value/cost, and v2 validation                               | Complete for receipt payload                               |
| Inventory adjustment, wastage, count                   | `inventory.adjustment`, `inventory.wastage`, `inventory_count.finalized` v2 | Org/branch/device/location, operation/count aggregate, ingredient and movement IDs | SQLite snapshots, movement, audit, state change and outbox share one transaction                          | Real SQLite trigger test validates v2 fields, WAC/value, count variances, movement links, and rollback                                          | Complete for supported committed inventory operations      |
| Transfer lifecycle                                     | v2 for all supported operations                                             | Org, transfer/receipt/discrepancy aggregate; source/destination locations          | Existing lifecycle triggers write ledger and event atomically; v2 enrichment runs in the same transaction | Real SQLite lifecycle assertions cover v2 validation, dispatch WAC/movements, per-receipt quantities, discrepancies, cancellation, and rollback | Complete for supported local transfer events               |
| Purchasing PO/payment/return                           | v2                                                                          | Org, PO/payment/return aggregate; supplier/location                                | Migration 018 committed-result triggers write business rows and outbox atomically                         | Real SQLite tests cover payload contracts and rollback                                                                                          | Contract-valid and producer-tested; no cloud materializer  |
| Printing                                               | v2 for jobs, attempts and saved printer configuration                       | Org/branch/device, job/item or immutable invoice and attempt                       | Migration 019 job/attempt/config triggers write snapshots, audit and outbox atomically                    | Real SQLite trigger tests cover item specificity, OS submission semantics, failures, reprints, invoices, configuration, rollback and validation | Complete for supported persisted print operations          |
| Customer/ingredient/recipe/conversion/draft/completion | v1 / summary                                                                | Aggregate-specific IDs; producer scope varies                                      | Existing direct writes/request triggers                                                                   | Existing behavior tests, but no event-family v2 committed-result suite                                                                          | Incomplete; Phase 9B.1 audit matrix lists each gap         |

The envelope retains the outbox UUID, aggregate ID, sequence, timestamp,
idempotency key, organization, branch, and device. Completed v2 payloads repeat
required scope and source transaction identities for event validation.
Quantities are scaled integers and money is PKR minor-unit integers. A nullable
source purchase price or discount means the schema did not record it at receipt
time.

## Printing v2 producers (Phase 9B.1.6)

SQLite migration `019_printing_event_producers_v2.sql` upgrades new persisted print operations only; it does not rewrite existing outbox events. Kitchen job requests emit `printing.kitchen.queued`; invoice job requests emit `printing.invoice.queued`; each persisted attempt emits the existing submitted, failed, or cancelled family. Saved printer configuration emits `printer.configured` v2 after its printer row is persisted. The migration adds nullable error classifications and pending-job guards without rewriting print history.

Each v2 print payload includes contract version, organization/branch/device/actor scope, event/idempotency/source transaction IDs, timestamp, print job and optional attempt UUID, operation, attempt number, prior job/attempt IDs, reason, persisted job/attempt statuses, `physicalOutputConfirmed: false`, redacted printer snapshot, order references, exact kitchen item or immutable invoice snapshot, sanitized failure code/details, audit reference, and dependency event IDs. Kitchen events bind to exactly one `orderItemId`. Invoice events preserve the existing invoice number and print-time historical snapshot. OS printer names and addresses remain local.

`submitted_to_os` means only that the WebView `window.print()` call returned and the local attempt was recorded as submitted; it never proves paper output. Retry/reprint creates a new job linked to its parent and uses the existing reprint permission and reason. A kitchen request depends on an available local order event, an attempt depends on its job request, and invoice requests depend on `invoice.issued`. No missing parent event is fabricated. The installed WebView print API cannot query printer availability; current UI failures are classified as OS submission failures, while `printer_unavailable` is accepted only when an integration can actually establish it.

Saved-printer configuration is synced because the existing application persists and emits it. The test-ticket button is transient and has no persisted print job/attempt, so it has no event producer. Tests exercise real SQLite migrations and triggers but do not verify physical printer output. Cloud materializers and inbound print-history application remain unimplemented.

# Stock transfer v2 producers (Phase 9B.1.3-R)

Transfer v2 payload schemas are being established for the lifecycle already present in SQLite: `transfer.created`, `transfer.submitted`, `transfer.approved`, `transfer.dispatched`, `transfer.receipt.created`, `transfer.cancelled`, and `transfer.discrepancy.resolved`. The shared validator now rejects incomplete v2 transfer envelopes and preserves the v1 compatibility rule: v1 is transportable but never materialization-ready.

| Event                           | Aggregate   | Required prerequisite                                  | Current committed-result producer status                                                               |
| ------------------------------- | ----------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `transfer.created`              | transfer    | none                                                   | v2 includes committed transfer and requested lines, actor, audit, and scope                            |
| `transfer.submitted`            | transfer    | created                                                | v2 includes committed status transition, actor, audit, and created-event dependency                    |
| `transfer.approved`             | transfer    | submitted                                              | v2 includes committed approval actor, audit, and submitted-event dependency                            |
| `transfer.dispatched`           | transfer    | approved                                               | v2 includes captured WAC, source quantities, transit result, and exact movement IDs                    |
| `transfer.receipt.created`      | transfer    | dispatch; preceding receipt for later partial receipts | v2 describes only its receipt rows, quantities, costs, movements, discrepancies, and resulting status  |
| `transfer.cancelled`            | transfer    | created/state event, before dispatch                   | v2 confirms the pre-dispatch cancellation transition; no stock movement is created                     |
| `transfer.discrepancy.resolved` | discrepancy | originating receipt                                    | v2 records resolution and audit; correction movement list is empty unless a separate correction exists |

The database currently creates receipt discrepancies inside `transfer.receipt.created`; it has no separate discrepancy-reported event. Resolution changes discrepancy status and audit history but creates no stock correction. There is no supported dispatched-transfer reversal operation. These operations are not fabricated by the v2 schema work.

# Inventory v2 producers (Phase 9B.1.4)

`inventory.adjustment` and `inventory.wastage` use the actual inventory operation ID as their aggregate, event, idempotency, and source transaction identity. Migration `017_inventory_event_producers_v2.sql` snapshots pre-operation quantity/WAC/value before the existing atomic operation trigger commits its movement, costing, audit and outbox. The event payload uses the committed movement cost and post-operation balance/cost rows; its inventory value change is the persisted before/after value difference.

`inventory_count.finalized` uses the stable count ID as event identity and includes every count line, the original expected quantity captured when the count began, the actual counted quantity and variance, current resulting balances/costs, and only the adjustment movements linked to that count. A local-only `inventory_count_id` on adjustment records keeps those links unambiguous. Count finalization still rejects incomplete counts and any system balance changed since count start. Its nested adjustment events and final count event commit in the same SQLite transaction.

Draft count creation and line edits currently have no sync event producer. They do not emit finalized events or create movements. No historical v1 event is rewritten; v1 remains transportable but not materialization-ready. The API SQLite suite exercises the real triggers, validates adjustment, wastage, and count payloads, and verifies outbox failure rolls each operation back. Cloud materialization is not implemented here.

Dispatch v2 captures dispatch-time WAC and committed quantity/value state. Receipt v2 distinguishes physical, usable, damaged, and missing quantities, and records destination costing results and only the movements from that receipt. Movement-operation references are tagged by additive SQLite migration `016_transfer_event_producers_v2.sql` while the request row is present. The outbox trigger builds and validates the event before the request trigger deletes that row. Existing v1 events are not rewritten.

The API SQLite integration test exercises the real trigger chain, checks each event version and validator result, and verifies outbox failure rolls back both dispatch and receipt. Discrepancy reporting remains embedded in the receipt event because no separate report operation exists. The application has no dispatched-transfer reversal workflow; no reversal event is invented. These local producer tests do not implement or verify cloud materializers.

# Purchasing v2 producers (Phase 9B.1.5)

Migration `018_purchasing_event_producers_v2.sql` upgrades the actual supplier, PO creation/approval, payment, and supplier-return triggers. Event payloads are formed from committed business rows within the same SQLite transaction and pass their shared v2 runtime contracts in the producer integration tests. Common outbox enrichment is re-registered before these event-result producers so it cannot overwrite committed-result payloads; existing transfer v2 shaping is retained.

`supplier.saved` includes committed supplier fields, whether the row was created or updated, actor/device scope and an audit reference. `purchase_order.created` includes persisted draft lines and currency but creates no stock movement. `purchase_order.approved` includes the actual draft-to-approved transition and depends on its create event. The application has no PO draft edit, submission, or cancellation operation, so no such producers are claimed.

`supplier_payment.created` captures the immutable payment record and exact minor-unit amount. A linked payment has a single-invoice allocation and receipt dependency; the schema has no split allocation table. Unlinked payments are represented as unapplied advances because the existing workflow permits them. Payment history remains immutable.

`supplier_return.finalized` preserves the persisted return line and movement cost derived from the original invoice line, plus nullable original purchase price/discount data, original receipt references, credit, audit and actual inventory quantity/value before and after. The event does not recompute supplier cost or inventory costing. A same-transaction snapshot records pre-return inventory quantities/value to describe the committed deduction. Historical source price/discount remain null if the receipt never stored them. The write boundary verifies return unit cost against the source invoice line while retaining existing returnable-quantity and available-stock checks.

Migration `018` is additive and does not rewrite v1 outbox rows. The API SQLite suite exercises supplier create/update, PO create/approval, payment, return, shared v2 validation, receipt dependencies, outbox failure rollback and duplicate return protection using real database triggers. Purchase receipt remains the existing v2 producer from migration `015`.

## Phase 9B.1 — Event Contract Completion Audit

This audit is based on migrations `001`–`019`, desktop repositories, the shared
event allowlist/validator, API sync routes, and the current provisioning route.
It does not claim canonical cloud application. “Contract-valid” means the
versioned envelope passes the shared v2 validator; “producer-tested” means an
actual SQLite producer path is covered; neither means materialization-ready.

| Domain / operation                                                                                  | Event type(s)                                                                                                                    | Version emitted by new local writes | Producer / migration                                                                    | Dependency                                                                                                           | Canonical target                                          | Audit classification and gap                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------: | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Draft order create/update                                                                           | `order.draft.saved`                                                                                                              |                                  v2 | `order_draft_write_requests`, migration 020                                             | Customer, product/variant, branch/location, preceding draft events                                                   | `orders`, `order_items`, delivery details, status history | Contract-valid; integration-tested snapshots and event transaction. Uses local order upsert and prior v2 draft references; cloud conflict/version policy remains undefined.                   |
| Customer create/update                                                                              | `customer.create`, `customer.update`                                                                                             |                                  v2 | `pos_customer_write_requests` plus result trigger, migration 020                        | Organization                                                                                                         | `customers`, audit                                        | Contract-valid and integration-tested. No activation/deactivation operation or active column exists. Master-data conflict/CAS policy remains required.                                        |
| Ingredient create/update/activate/deactivate                                                        | `ingredient.created`, `ingredient.updated`                                                                                       |                                  v2 | ingredient result triggers, migration 020                                               | Organization units                                                                                                   | `ingredients`, audit                                      | Contract-valid for repository writes carrying author/device; integration-tested. Existing direct writes without context intentionally emit no event and must be removed or gated.             |
| Recipe version creation                                                                             | `recipe.version.created`                                                                                                         |                                  v2 | complete version request trigger, migration 020                                         | Product variant, ingredient and unit records                                                                         | `recipes`, `recipe_items`, audit                          | Complete recipe/item snapshot is one event and transaction; integration-tested. Standalone item events are disabled. Recipe activation/deactivation is not exposed locally.                   |
| Unit conversion pair                                                                                | `unit_conversion.updated`                                                                                                        |                                  v2 | conversion request/result trigger, migration 020                                        | Both units                                                                                                           | `unit_conversions`, audit                                 | Contract-valid and integration-tested from persisted forward/reverse rows. Unit catalog creation/deactivation has no local workflow.                                                          |
| Supplier create/update/active status                                                                | `supplier.saved`                                                                                                                 |                                  v2 | supplier write request, migration 018                                                   | Organization                                                                                                         | `suppliers`, audit                                        | Contract-valid and producer-tested; mutable master data still lacks base-version/CAS conflict policy.                                                                                         |
| Purchase order creation/approval                                                                    | `purchase_order.created`, `purchase_order.approved`                                                                              |                                  v2 | PO and approval triggers, migration 018                                                 | Supplier, stock location, ingredients/units; creation before approval                                                | `purchase_orders`, items, approval/audit                  | Contract-valid and producer-tested. PO draft editing/submission/cancellation are not supported by current desktop operations.                                                                 |
| Purchase receipt/payment/return                                                                     | `purchase.received`, `supplier_payment.created`, `supplier_return.finalized`                                                     |                                  v2 | migrations 015/018                                                                      | Supplier/PO/receipt/location and earlier receipt for return/payment where linked                                     | Invoices, payments, returns, movements, balances/costs    | Contract-valid and producer-tested; no cloud materializers. Split payment allocations are not modeled.                                                                                        |
| Sales, completion, void/refund                                                                      | `order.finalized`, `order.completed`, `order.voided`                                                                             |                        v2 / v2 / v2 | migrations 014, 006, 020 lifecycle triggers                                             | Master data and inventory; finalization before completion/void                                                       | Orders, items, payments, invoices, refunds, movements     | Finalized/void existing tests plus completion v2 dependency test. Reopen, cancel and partial refund operations are not supported locally.                                                     |
| Invoice issuance                                                                                    | `invoice.issued`                                                                                                                 |                                  v2 | migration 014 enrichment of invoice trigger                                             | `order.finalized`                                                                                                    | `customer_invoices`                                       | Contract-valid and producer-tested; invoice numbering is local branch sequence and needs cloud uniqueness/reconciliation policy before multi-device materialization.                          |
| Adjustment, wastage, count finalization                                                             | `inventory.adjustment`, `inventory.wastage`, `inventory_count.finalized`                                                         |                                  v2 | migration 017                                                                           | Ingredients, units, stock location; count movements nested in finalization                                           | Adjustment/wastage/count, movements, balances/costs       | Contract-valid and producer-tested. Draft count sessions/lines are local-only and not synchronized.                                                                                           |
| Transfer lifecycle                                                                                  | `transfer.created`, `.submitted`, `.approved`, `.dispatched`, `.receipt.created`, `.cancelled`, `.discrepancy.resolved`          |                                  v2 | migration 016                                                                           | Locations in one organization; create→submit→approve→dispatch→receipt; previous receipt and discrepancy dependencies | Transfers, transit/destination movements, discrepancies   | Contract-valid and producer-tested for supported local operations; cloud branch delivery/materialization is absent. No standalone discrepancy-report or dispatched reversal operation exists. |
| Printer configuration, kitchen/invoice jobs and attempts                                            | `printer.configured`, `printing.kitchen.queued/submitted/failed/cancelled`, `printing.invoice.queued/submitted/failed/cancelled` |                                  v2 | migration 019                                                                           | Order or invoice issuance; job before attempt; parent attempt for retry/reprint                                      | Printer devices, jobs, attempts                           | Contract-valid and producer-tested for persisted operations. OS dialog submission is not physical output. Test ticket is transient and not synchronized.                                      |
| Organization, branches, locations, users, roles, permission assignments and device registration     | No local producer                                                                                                                |                                 N/A | No corresponding desktop write repository/operation found                               | Provisioning/admin authority                                                                                         | Organization/access tables                                | Cloud/API authoritative in current architecture. Do not invent desktop mutation events; API mutations would need their own server event/outbox design if they must feed branch caches.        |
| Product/category/variant, tax, discount, delivery, dining-table, expense and branch/system settings | No local producer                                                                                                                |                                 N/A | Desktop currently reads these from provisioned local records; no local write path found | Organization and branch                                                                                              | Corresponding catalog/configuration tables                | Treat as cloud-authoritative until a real authorized local editing workflow exists. Snapshot omissions below prevent complete replacement-device provisioning.                                |

### Event ordering and API contract audit

Outbox sequences are monotonic per device and uploads are ordered by sequence.
The API validates event type/version, payload contract, 64 KiB payload size,
credential-shaped keys, authenticated device/branch/org scope, permission,
referenced branch/location access, idempotency and contiguous device sequence.
Duplicate event IDs with a matching payload hash return the prior received
result. Dependency IDs are stored inside payloads for supported v2 contracts;
the API does **not** yet evaluate dependency existence or materialize canonical
records. Sequence gaps are retryable; invalid contracts/scope/permission are
permanent errors. Therefore “pending prerequisite” versus permanent business
validation failure is not yet a cloud processing distinction. The changes
feed filters to inbox rows marked `applied`, and since there is no materializer,
normal uploads do not become inbound changes.

API upload permissions are event-specific for the newly versioned core events:
customer create/update require their corresponding customer permissions, draft
orders require `pos.order.create`, recipe version creation requires
`recipes.create`, unit conversion changes require `ingredients.update`, and
ingredient create/update use the matching ingredient permissions.

The desktop sender currently uploads the next sequence batch. A permanent error
at the first sequence blocks subsequent local upload until an operator repair
path exists. This preserves order but can stall unrelated aggregates on that
device. A future worker must combine strict aggregate dependencies with a
recoverable device-sequence strategy rather than skipping required financial or
inventory parents.

### Provisioning audit

`POST /api/sync/provisioning/snapshot` uses a MySQL repeatable-read transaction
and derives organization, branch, and device from the authenticated registered
device. It builds a scope-bound envelope with schema version, sync cursor, row
count, canonical SHA-256 integrity, and stable snapshot ID. The JSON is stored
as 256 KiB chunks (MySQL migration `013_provisioning_chunks.sql`), each
independently hashed and expiring after 30 minutes. Collection and total-byte
limits fail closed rather than returning partial data. Password hashes, auth
sessions, reset tokens, and password-bearing printer addresses are excluded.
The query includes operational data selected for the current branch; it does
not include transaction history or unrelated branches.

The desktop client validates manifest/chunk scope, version/order, per-chunk
hashes, final byte count, and final snapshot digest before invoking the native
Tauri installer. Rust provisions a separate SQLite staging file using SQLite's
backup API, writes rows under one transaction with foreign keys enabled,
verifies integrity, and activates using a backup file and durable swap marker.
Startup recovery completes a verified activation or restores the old database.
The copied database retains outbox, auth cache, and local operational records;
pending or unapplied local events prevent cloud data from overwriting existing
rows. Fresh mode rejects operational databases. Replacement mode rejects
pending events owned by another device and cross-scope reuse.

The native implementation and Rust integration tests are present but have not
been compiled or executed because Cargo/Rust are unavailable here. MySQL
migration 013 and the HTTP chunk flow have not been exercised against live
MySQL. Provisioning is therefore implementation-present, native-unverified;
Stage 1 is not yet a passed gate.

### Phase 9B.2 readiness decision

Phase 9B.2 must not begin canonical production materialization. Critical
blockers include incomplete master-data conflict/version semantics, no API
dependency processor or dead-letter repair workflow, and no live
MySQL/native-Tauri/two-device end-to-end evidence. Provisioning code is present,
but its native verification gate remains open.
Previously completed v2 transaction producers are groundwork only. Resolve the
listed gaps and test them against disposable SQLite and MySQL installations
before declaring any event family materialization-ready.

## Phase 9B.1.7A — Core SQLite v2 producer completion

Additive SQLite migration `020_core_event_producers_v2.sql` upgrades new
customer create/update, ingredient create/update/deactivate, recipe-version,
unit-conversion, draft-order, and order-completion writes. Events are shaped
from the rows written by the same SQLite trigger statement; their outbox
insertion, audit record and business rows therefore roll back together on
failure. Recipe creation now emits one complete recipe-version snapshot after
all recipe-item rows are inserted; the legacy per-item event trigger is
disabled for newly created versions to avoid publishing partial siblings.
Historical v1 payloads remain untouched and transportable.

| Family           | Event(s) now emitted                          | Event payload                                                                                                          | Prerequisites                                                   | Producer tests                                                                        | Unsupported local operations                                                                                                                                          |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer         | `customer.create`, `customer.update` v2       | Entity identity, event/idempotency IDs, org/branch/device/actor, timestamp, audit ID, persisted customer snapshot      | Organization                                                    | SQLite test checks snapshot, actor, validator and rollback                            | No active flag, activation, or deactivation workflow                                                                                                                  |
| Ingredient       | `ingredient.created`, `ingredient.updated` v2 | Persisted ingredient code/name/unit/purchase-unit/description/stock thresholds/status, actor/device, scope and audit   | Units                                                           | SQLite test checks creation/deactivation snapshots and validator                      | Ingredient writes lacking registered device/actor context are not emitted; authorization routing for direct writes must remain constrained to the local command layer |
| Recipe           | `recipe.version.created` v2                   | Complete committed version, status/yield/effective date and every ingredient/base unit/quantity line in one event      | Variant and ingredient/unit records                             | SQLite test validates the complete two-line version and ensures no partial item event | No standalone recipe item mutation or activation/deactivation UI command                                                                                              |
| Unit conversion  | `unit_conversion.updated` v2                  | Both persisted conversion directions with stable IDs and exact scaled factors, actor/scope/audit                       | Both organization units                                         | SQLite test checks both rows and validator                                            | Unit catalog create/update/deactivation has no local repository/UI                                                                                                    |
| Draft order      | `order.draft.saved` v2                        | Persisted order, item and modifier snapshots with actor, operation, scope, timestamps and prior draft event references | Product/variant, branch stock location, optional customer/table | SQLite test checks actor, item snapshot, validator                                    | Reopen/cancel draft operations are not implemented                                                                                                                    |
| Order completion | `order.completed` v2                          | Status transition, actor, timestamp, order identity, audit ID and finalized-sale dependency                            | `order.finalized` event                                         | SQLite test checks dependency and validator                                           | Reopen and cancellation after completion are unsupported                                                                                                              |

Migration 020 does not alter migration history or rewrite old events. Customer
and ingredient payloads still require cloud conflict/version policy; event
transport ordering alone is not compare-and-set protection. Master-data API
materialization and inbound reducers remain outside this phase. The Stage 1
provisioning installer and chunk transport are implementation-present but
remain blocked on native compilation/recovery verification and live MySQL
endpoint verification, as described in the provisioning section above.

### Phase 9B.2 inbound inventory coverage

`inventory.adjustment`, `inventory.wastage` and
`inventory_count.finalized` have native SQLite reducers for branch-local
locations. They require matching local stock and cost before projection.
Count finalization requires its separately applied adjustment movements.
Real SQLite tests cover replay, rollback and stale balances. Transfer,
purchasing, sales, invoice and printing inbound projection remain pending.
