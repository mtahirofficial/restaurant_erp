# Purchasing module

Purchasing operations run in the desktop application's local SQLite database. The Express API remains the only cloud database boundary; the current API has no purchase/supplier sync routes, so local outbox events remain pending until a later server contract is implemented. The application does not claim that a local operation has synchronized.

## Operational model

Suppliers are organization scoped. Purchase orders point to one destination stock location and never affect inventory. A user needs `purchases.warehouse` to use warehouse locations; otherwise purchasing is limited to the user's assigned branch location. An approved order can have multiple receipt invoices. A receipt posts only its received quantities, and the database rejects quantities exceeding the order's remaining quantity. Direct purchases use the same receipt workflow without an order.

Receipt confirmation is represented by one SQLite write request. Database triggers validate and persist the invoice, item snapshots, stock balance and WAC updates, immutable stock movements, PO received quantities, audit record, and outbox event as one SQLite statement transaction. Failed validation rolls all side effects back. Receipt UUIDs/events are generated before submission and unique invoice IDs prevent replay.

Supplier payments are immutable append-only invoice payments. Payment amount is integer paisa and cannot exceed invoice total less prior payments and supplier credit. Advances are not modeled. Supplier returns are linked to an original invoice/item, require sufficient stock, use original unit cost where available, and post stock and credit separately in one atomic write.

## Precision and landed costs

Quantity uses six decimal places in base units (`1_000_000` scaled units). Unit costs use the existing scaled integer precision; invoice payable amounts use integer PKR paisa. The UI and repository parse decimal strings into integers/BigInt and do not use floating point for purchase arithmetic.

Landed cost is allocated proportionally to each line's net amount after line discounts and the invoice-level discount. Tax and additional charges are included in incoming inventory value in this operational model. Per-line allocations use integer half-up rounding and the final line receives the residual paisa so allocated value totals exactly equal the invoice inventory cost. This policy is deterministic; the current schema does not distinguish recoverable tax from capitalized tax.

WAC is recalculated by the SQLite receipt trigger from existing quantity/value and the received line's landed value. Empty stock takes the received unit cost. The existing inventory ledger and balance schema remain authoritative; purchasing does not maintain a second inventory implementation.

## Future cloud sync contract

Cloud sync should accept ordered, idempotent outbox events keyed by event UUID and scoped by organization, branch/location, device and actor. Required event handlers include supplier upsert, PO create/approval, purchase receipt, supplier payment, and supplier return/credit. The API must validate organization/location permissions, deduplicate event UUIDs, commit stock ledger/balance/WAC and purchasing rows in a single MySQL transaction, then acknowledge each event with its server result/cursor. Conflicts must remain visible and must not be marked synced until acknowledged. No such endpoints currently exist.

## Current scope limits

This desktop phase supports supplier create/edit/activation, purchase order creation and approval, direct and PO receipts, partial receipts, invoice-linked payments, and invoice-linked returns. Draft PO editing, advance payments/opening balances, multi-line return entry in the screen, full date-filtered purchasing report pages, and cloud synchronization are not provided by the existing application/schema/API. Supplier balances shown are operational invoice totals minus recorded payments and credits, not general-ledger balances.
