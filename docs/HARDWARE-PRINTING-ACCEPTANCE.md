# Hardware Thermal Printing Acceptance Procedure

**Project:** `E:\restaurant`  
**Scope:** Desktop POS (Tauri + WebView) & Web POS (Browser)  
**Status:** Software pipeline audited & headless-verified. **Physical paper output is NOT yet verified** — requires physical 58mm and 80mm thermal printers.

## 1. Current Printing Architecture (Code Audit Summary)

| Layer                     | Implementation                                                                             | Notes                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop print transport   | `apps/desktop/src/pos/print-window.ts`                                                     | Hidden `<iframe>` inside Tauri WebView calling `window.print()` (OS system print dialog). **No direct raw USB/Serial/TCP ESC/POS driver exists.**                                                                             |
| Paper width handling      | `openPrintWindow(paperWidthMm)` / `submitPrintDocument(..., paperWidthMm)`                 | **Fixed in DEF-11C:** iframe width now tracks `58mm` or `80mm` dynamically (previously hardcoded to `80mm`), allowing `@media(max-width:65mm)` rules in `packages/business-logic/src/printing.ts` to activate for 58mm rolls. |
| Ticket & invoice HTML     | `packages/business-logic/src/printing.ts`                                                  | `buildKitchenTicketHtml()` and `buildCustomerInvoiceHtml()` emit `@page { size: {58\|80}mm auto; margin: 0 }`, escape untrusted text, preserve historical money snapshots, and include modifiers.                             |
| Desktop invoice modifiers | `apps/desktop/src/pos/printing-repository.ts`                                              | **Fixed in DEF-11C:** `createInvoicePrintJob()` now loads `order_item_modifiers` for line-level modifier parity with Web invoices.                                                                                            |
| Desktop PDF helper        | `apps/desktop/src/pos/ticket-pdf.ts`                                                       | Generates vector PDF streams sized to `164.4pt` (58mm) or `226.8pt` (80mm). Not used by the default OS dialog flow.                                                                                                           |
| Web POS printing          | Browser `window.print()` + Cloud `POST /api/pos/invoices/:id/print` & kitchen print routes | Independent of Desktop POS; persists `kitchen_print_jobs` / `kitchen_print_attempts` and `invoice_print_jobs` / `invoice_print_attempts` (nullable `device_id` via MySQL `027`).                                              |
| Sync projection           | `apps/desktop/src-tauri/src/inbound.rs`                                                    | Inbound `printer.configured`, `printing.kitchen.*`, and `printing.invoice.*` events update history tables only — **never trigger physical printing**.                                                                         |
| Completion disclaimer     | `submitPrint()`                                                                            | Records `status: 'submitted'`, `physicalOutputConfirmed: false`. The app cannot detect out-of-paper, jammed cutter, or user cancellation inside the OS print dialog.                                                          |

### Known Software Limitations to Keep in Mind During Hardware Testing

- OS dialog printing requires the Windows printer driver (or silent/kiosk print policy) to match the configured roll width (`58mm` or `80mm`) with zero margins and 100% scaling.
- `print-window.ts` cleans up the hidden `<iframe>` on `afterprint` or after a 60-second fallback timer.
- `PrintingApp.tsx` test-print submits the document with the currently selected width (`58` or `80`), without writing a `kitchen_print_jobs` row.
- When no printer is configured locally, Desktop falls back to opening the Windows print dialog without writing to local print history (explicitly surfaced in the UI notice).
- Web POS browser print defaults to `paperWidthMm: 80` via `cloudInvoicePrintSnapshot`. Verify browser print-preview scaling manually when targeting a 58mm roll.

## 2. Test Prerequisites

1. **58mm thermal receipt printer** installed in Windows with exact roll paper driver, margins = `0`, scaling = `100%`.
2. **80mm thermal receipt printer** installed in Windows with exact roll paper driver, margins = `0`, scaling = `100%`.
3. Test branch configured with:
   - Actual restaurant/business name, branch address, phone, and invoice footer.
   - At least one menu product with modifiers and a recipe with opening stock.
   - Two accounts: `Owner` (has `printing.*` permissions) and `Cashier` (test reprint permission gating if restricted).
4. Record Windows printer queue names verbatim before entering them in **Desktop POS → Printing → Printers**.

## 3. Acceptance Checklist (Execute on Physical Hardware)

Mark each case **PASS** / **FAIL** and attach a photo of the physical paper strip and the OS print-dialog screenshot.

### A. 58mm Thermal Printer

| ID     | Test Case                                                 | Steps                                                                                                                                         | Expected Result                                                                                                                                                                                                                         | Status             |
| ------ | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| P-58-1 | Printer setup & test ticket                               | In Desktop **Printing**, add printer with Windows queue name, role `Kitchen`, width `58 mm`, Default + Enabled. Click **Test print**.         | OS dialog opens; `PRINTER TEST` prints cleanly within 58mm printable width with no horizontal clipping or extra blank trailing feed.                                                                                                    | _Pending hardware_ |
| P-58-2 | Single-item kitchen ticket (long name + modifiers + note) | Create order with a long product name, 2 modifiers, and a kitchen note. Click kitchen print icon on that item.                                | Ticket fits 58mm width; `@media(max-width:65mm)` sizing is legible; shows restaurant name, order number, order type, table (or `—`), qty × product, variant, `+ modifier`, and note. **No prices, customer phone, or address printed.** | _Pending hardware_ |
| P-58-3 | Customer invoice (58mm)                                   | Configure printer role `Both` or separate `Invoice` printer at `58 mm`. Finalize a taxed + discounted order with modifiers and split payment. | Receipt fits 58mm; shows invoice number, order number, date/time, modifiers with price deltas, subtotal, discount, tax, delivery fee (if delivery), total, payment method(s), tendered/change, cashier name, footer, address/phone.     | _Pending hardware_ |

### B. 80mm Thermal Printer

| ID     | Test Case                                        | Steps                                                                                                              | Expected Result                                                                                                                                                              | Status             |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| P-80-1 | Printer setup & test ticket                      | Add printer with role `Both`, width `80 mm`, Default + Enabled. Click **Test print**.                              | Crisp 80mm alignment; centered header, dashed rules span full roll width; cutter stops cleanly below footer.                                                                 | _Pending hardware_ |
| P-80-2 | Multi-line item kitchen ticket                   | Print an order with 3 distinct items one item at a time.                                                           | Produces **3 separate kitchen tickets** — exactly 1 item per ticket — each with its own `kitchen_print_jobs` entry and reference.                                            | _Pending hardware_ |
| P-80-3 | Delivery kitchen ticket without customer details | Create an unsaved Delivery order (no recipient/phone/address) and click kitchen print.                             | Kitchen ticket prints **without requesting** customer name, phone, or delivery address. Checkout remains blocked until delivery details are entered.                         | _Pending hardware_ |
| P-80-4 | Customer invoice (80mm)                          | Complete checkout on Dine-in, Takeaway, and Delivery orders (including modifiers, discount, tax, and cash change). | All amounts match POS totals and `customer_invoices.invoice_snapshot` to the paisa; Arabic/Unicode or special characters (`&`, `<`, `'`) render cleanly without broken HTML. | _Pending hardware_ |

### C. Reprint Reason, Duplicate Protection & Print History

| ID    | Test Case                               | Steps                                                                                                                         | Expected Result                                                                                                                                                                                                                                                                   | Status             |
| ----- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| P-H-1 | Kitchen reprint confirmation & reason   | Click kitchen print again on an already-submitted item. First click **Cancel**, then repeat and enter reason `Dropped plate`. | Cancelling creates no new job. Confirming without a reason is blocked. Entering `Dropped plate` prints a second ticket and creates a child `kitchen_print_jobs` row (`parent_job_id` set) with attempt `reprint_reason = 'Dropped plate'` visible in **Print history → Kitchen**. | _Pending hardware_ |
| P-H-2 | Invoice reprint confirmation & reason   | Open a completed order and click **Print invoice**. First cancel; then repeat with reason `Customer lost receipt`.            | Invoice number stays **identical** (no new invoice or duplicate checkout/payment). Child `invoice_print_jobs` row records `reprint_reason = 'Customer lost receipt'` in **Print history → Invoices**.                                                                             | _Pending hardware_ |
| P-H-3 | Cross-platform history (no ghost print) | Print an invoice/kitchen item on Web POS, then sync Desktop POS (and vice versa).                                             | Print job and attempt history appear in the receiving client's history; **zero physical tickets print automatically** from inbound sync.                                                                                                                                          | _Pending hardware_ |
| P-H-4 | Restaurant name check                   | Inspect both kitchen ticket and customer invoice headers.                                                                     | Prints actual configured business name from organization/branch settings (never literal `"restaurant"`).                                                                                                                                                                          | _Pending hardware_ |

### D. Printer Unavailable, Disconnected & Retry Scenarios

| ID    | Test Case                               | Steps                                                                                                                          | Expected Result                                                                                                                                                                                                | Status             |
| ----- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| P-E-1 | No printer configured                   | Remove/disable all local printers on Desktop and click kitchen print / print invoice.                                          | Opens Windows print dialog as fallback with explicit notice that print history was not recorded (no crash or blocked checkout).                                                                                | _Pending hardware_ |
| P-E-2 | Disconnected / powered-off printer      | Power off USB/network thermal printer and submit kitchen ticket & invoice.                                                     | Verify Windows spooler behavior and record whether Desktop/Web reports `submitted` (OS accepted into spooler) vs `failed`. Note clearly that spooler acceptance cannot prove paper output.                     | _Pending hardware_ |
| P-E-3 | Simulated OS submission failure & retry | Trigger a failed attempt (e.g., cancelled/errored print target or API failure), then open **Print history → Kitchen**.         | Job displays `Submission failed` with sanitized error details (no tokens/secrets). Clicking **Retry item** prompts reprint/retry safely and logs a new attempt without duplicating orders or stock deductions. | _Pending hardware_ |
| P-E-4 | Reconnect recovery                      | Reconnect printer after `P-E-2`, print a fresh ticket, and confirm queued spool jobs do not silently duplicate prepared items. | Operators confirm duplicate-prep warning workflow; kitchen staff receive only authorized copies.                                                                                                               | _Pending hardware_ |

## 4. Sign-Off Record

| Role         | Name | Date | Printer Model(s) & Driver | Result | Notes |
| ------------ | ---- | ---- | ------------------------- | ------ | ----- |
| Store Tester |      |      | 58mm:                     |        |       |
| Store Tester |      |      | 80mm:                     |        |       |
| Engineer     |      |      |                           |        |       |
