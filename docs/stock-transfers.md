# Stock transfers

## Lifecycle and stock accounting

SQLite 009 extends the existing transfer tables and keeps the existing dedicated transit stock location model. A submitted transfer is inventory-neutral. Approval is explicit. Dispatch is one trigger-backed SQLite transaction that revalidates the full source quantity, snapshots source WAC on each line, deducts source balances/cost value, adds transit balances, writes paired ledger movements, changes state, records audit history, and queues an ordered outbox event. A second dispatch is rejected by the state transition.

A receipt can include only some lines and quantities. For each transfer item, `received_quantity_scaled` stores physically received quantity (usable plus damaged), `damaged_quantity_scaled` records the unusable part, and `missing_quantity_scaled` records missing quantity that is accounted for. The system treats these receipt quantities as settlement against dispatched quantity; an unaccounted remainder stays in transit and permits a later receipt. Missing and damaged units leave the transit projection, but only usable units enter destination inventory. The difference is recorded as a discrepancy with estimated cost, reason/notes, actor, and report time. This keeps unusable/missing stock out of destination on-hand while preserving transfer value for review.

Destination WAC uses the cost captured at dispatch. Each receipt moves only accepted usable units into the destination cost pool. The transfer status remains partial when outstanding units remain, becomes discrepancy review if any open discrepancy exists, and becomes received once fully accounted and all discrepancies are resolved. Discrepancy resolution is append-audited and does not itself mutate inventory; any physical correction must use the existing authorized inventory adjustment workflow. Dispatched transfers cannot be cancelled; only undispatched records can be cancelled.

## Authorization and offline scope

Granular `transfers.*` permissions are seeded for Owner and checked in the local write triggers. Source/destination locations must belong to the same organization, be active, and be accessible through the current device branch, assigned branch access, or the warehouse permission. Branch-to-branch and branch-to-warehouse movements have separate permissions. Receipt authorization is evaluated against destination access; dispatch rechecks source stock at commit time.

A transfer is created in the SQLite database of the active POS. Another branch/device that is offline cannot see or receive it unless it already has the transfer/outbox data provisioned. Transfers and resolutions remain marked pending until a future API sync endpoint acknowledges them; no cloud endpoint is currently available. The migration prepares the MySQL schema and permission codes but does not implement cloud transfer HTTP handlers or MySQL transaction processing.

## Concurrency and precision

Each state-changing write uses a single SQLite INSERT whose triggers validate and update all related tables atomically. SQLite serializes writers, so competing dispatch or receipt requests see the committed state and revalidate quantity/state. UUIDs serve as transfer, transit-location, line, receipt, and event identifiers. Quantities use the existing 10^6 scaled base-unit convention, costs use micro-paisa per base unit, and payable/estimated values use integer PKR paisa. Existing weighted-average precision conventions are used for transfer cost movements. Historical movement and receipt records are retained.

Evidence references have a database field but no attachment storage or upload UI. The MySQL migration provides additive schema and constraints only; live MySQL execution was not available in this workspace.
