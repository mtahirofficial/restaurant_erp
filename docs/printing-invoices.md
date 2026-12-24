# Kitchen printing and customer invoices

## Desktop printing

The desktop POS uses the WebView's standard `window.print()` system dialog. No printer-specific Tauri plugin or printer discovery library was installed in the existing application, so the POS does not claim native printer discovery, automatic printer selection, or confirmation that paper physically emerged. A successful call is recorded as **submitted**; the operating system or printer can still cancel, disconnect, run out of paper, or fail after submission.

In **Printing**, configure the installed OS printer name, local role (kitchen, invoice, or both), 58/80 mm layout width, and default preference. The setting scopes to organization, branch, and this POS device and is local. The OS print dialog remains authoritative for printer selection. Test tickets use the same standard dialog. For unattended receipt-printer output, a reviewed native Tauri printing adapter is a future integration requirement.

## Kitchen items

Each cart line has its own kitchen action. The action first persists the draft and then creates one local print job containing a snapshot of only that line, including its quantity, variant, notes, modifiers, order type, and table when present. It does not finalize the order, collect payment, or deduct inventory. Reprints require the reprint permission, an explicit duplicate warning, and a reason; the new job links to its parent. Jobs and attempts are retained locally, audited, and added to the sync outbox. A failed submission is retained and can be retried by explicitly creating a reprint job.

The system dialog only confirms submission to the WebView/OS print flow. It cannot provide proof of physical delivery. An interrupted dialog may leave an ambiguous outcome; staff must inspect the printer before retrying to avoid duplicates.

Migration `019_printing_event_producers_v2.sql` adds local outbox v2 events for persisted job requests and attempts. Kitchen requests identify one order item; invoice requests reference an already-issued invoice and its immutable print snapshot. Attempt outcomes distinguish `submitted_to_os`, failure, or cancellation and always set `physicalOutputConfirmed` to false. Reprints create new jobs with the existing permission, reason, parent-job reference, and immutable attempt history. Pending-job guards prevent duplicate concurrent requests for the same device and item/invoice.

Saved printer configuration emits a redacted `printer.configured` v2 event containing the persisted label, role, paper width, default/enabled status, and audit reference. The OS printer name/address remains local. Test tickets are transient calls and do not create a persisted job or sync event. These are local event producers only; cloud materialization and inbound print-history application are not implemented. Printer-unavailable status cannot be inferred using the installed WebView API; current UI errors are recorded as OS submission failures.

## Customer invoices

Paid checkout issues one immutable invoice in the SQLite finalization trigger. The branch sequence increments inside the same SQLite write transaction and uses `INV-{branch code}-{six digit sequence}`. The invoice row references the finalized order and snapshots the payable total. The print layout reads stored order item price/tax/discount snapshots, payment entries, and the issued invoice number; it does not consult current catalog prices. Reprints create separate print jobs with a reason and do not invoke checkout or inventory/payment logic.

The current cloud migration provides compatible schema and permissions only. Cloud invoice issuance, print history sync endpoints, and conflict reconciliation are not implemented. The desktop remains functional offline and keeps local print events pending until a future API acknowledges them. A transfer or invoice on another disconnected device is not implicitly visible here.

## Troubleshooting and limitations

- If the print window is blocked, allow popups for the POS and retry.
- Select the intended installed printer in the OS dialog. A saved default is a local preference and cannot force the dialog's selection.
- Check the OS queue and physical printer before retrying an ambiguous submission.
- The 58/80 mm CSS page sizing is a layout hint; drivers may scale or clip differently.
- No physical printer or live MySQL instance was available for hardware/cloud migration verification.
- Invoice sequence behavior is implemented in SQLite. The MySQL sequence table is groundwork; a transaction-safe cloud invoice issuance service is required before cloud checkout.
