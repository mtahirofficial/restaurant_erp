import React from 'react';
import type { OfflineGrant } from '../auth';
import { buildKitchenTicketHtml } from '@restaurant/business-logic';
import { loadPrinting, savePrinter, type Printer } from './printing-repository';
import { openPrintWindow, submitPrintDocument } from './print-window';

function printStatusLabel(status: unknown): string {
  if (status === 'submitted') return 'Submitted to OS dialog';
  if (status === 'failed') return 'Submission failed';
  if (status === 'pending') return 'Requested';
  if (status === 'cancelled') return 'Cancelled';
  return String(status ?? 'Not requested');
}

export function PrintingApp({
  grant,
  onPrintInvoice,
  onPrintKitchen,
  cloudInvoices,
}: {
  grant: OfflineGrant;
  onPrintInvoice: (invoiceId: string) => Promise<void>;
  onPrintKitchen: (orderId: string, itemId: string) => Promise<void>;
  cloudInvoices?:
    { id: string; invoice_number: string; order_number: string; issued_at: string }[] | undefined;
}) {
  const [data, setData] = React.useState<Awaited<ReturnType<typeof loadPrinting>> | null>(null);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [editing, setEditing] = React.useState<Printer | null>(null);
  const [formKey, setFormKey] = React.useState(0);
  const [width, setWidth] = React.useState<58 | 80>(80);
  const [historyTab, setHistoryTab] = React.useState<'kitchen' | 'invoices'>('kitchen');

  async function reload() {
    setError('');
    try {
      setData(await loadPrinting(grant));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Printing settings failed to load.');
    }
  }
  React.useEffect(() => {
    void reload();
  }, []);

  function editPrinter(printer: Printer | null) {
    setEditing(printer);
    setWidth(printer?.paper_width_mm ?? 80);
    setFormKey((key) => key + 1);
    setError('');
    setNotice('');
  }
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await savePrinter(grant, {
        ...(editing ? { id: editing.id } : {}),
        name: String(form.get('name')),
        osPrinterName: String(form.get('osPrinterName')),
        printerRole: String(form.get('role')) as Printer['printer_role'],
        paperWidthMm: width,
        isDefault: form.get('default') === 'on',
        enabled: form.get('enabled') === 'on',
      });
      editPrinter(null);
      setNotice('Printer settings saved.');
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Printer setting could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  async function testPrint() {
    setError('');
    setNotice('');
    if (!data?.context) {
      setError('Branch information is unavailable for the test ticket.');
      return;
    }
    let target: ReturnType<typeof openPrintWindow> | null = null;
    setBusy(true);
    try {
      target = openPrintWindow(width);
      await submitPrintDocument(
        target,
        buildKitchenTicketHtml({
          restaurantName: data.context.restaurant_name,
          branchName: data.context.branch_name,
          branchAddress: data.context.address,
          branchPhone: data.context.phone,
          orderNumber: 'PRINTER TEST',
          orderType: 'test',
          productName: 'Printer test ticket',
          variantName: '',
          quantity: 1,
          modifiers: [],
          ticketReference: crypto.randomUUID(),
          printedAt: new Date().toISOString(),
          paperWidthMm: width,
        }),
        'Kitchen-Printer-Test',
        width,
      );
      setNotice('Test sent to the system print dialog. Physical output is unconfirmed.');
    } catch (cause) {
      target?.close();
      setError(cause instanceof Error ? cause.message : 'Test print failed.');
    } finally {
      setBusy(false);
    }
  }
  async function printHistoryAction(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      await reload();
      setNotice('Print action completed. Check the system print dialog for output.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Print action failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="inventory-app printing-app">
      <header className="inventory-header">
        <h1>Printing</h1>
      </header>
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="success-note" role="status">
          {notice}
        </p>
      )}
      <div className="printing-layout">
        {grant.permissions.includes('printing.settings') && (
          <section className="inventory-card">
            <div className="printing-section-heading">
              <h2>Printers</h2>
              {editing && (
                <button className="button button-secondary" onClick={() => editPrinter(null)}>
                  New printer
                </button>
              )}
            </div>
            <form key={formKey} className="printer-form" onSubmit={(event) => void save(event)}>
              <label>
                Label
                <input name="name" required defaultValue={editing?.name ?? ''} />
              </label>
              <label>
                Windows printer name
                <input
                  name="osPrinterName"
                  required
                  defaultValue={editing?.os_printer_name ?? ''}
                />
              </label>
              <label>
                Use for
                <select name="role" defaultValue={editing?.printer_role ?? 'kitchen'}>
                  <option value="kitchen">Kitchen</option>
                  <option value="invoice">Invoice</option>
                  <option value="both">Both</option>
                </select>
              </label>
              <label>
                Paper width
                <select
                  name="width"
                  value={width}
                  onChange={(event) => setWidth(Number(event.target.value) as 58 | 80)}
                >
                  <option value="58">58 mm</option>
                  <option value="80">80 mm</option>
                </select>
              </label>
              <label className="check-field">
                <input
                  name="default"
                  type="checkbox"
                  defaultChecked={Boolean(editing?.is_default)}
                />{' '}
                Default
              </label>
              <label className="check-field">
                <input
                  name="enabled"
                  type="checkbox"
                  defaultChecked={editing?.status !== 'inactive'}
                />{' '}
                Enabled
              </label>
              <div className="printer-actions">
                <button className="button button-primary" disabled={busy}>
                  Save printer
                </button>
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={busy || !data}
                  onClick={() => void testPrint()}
                >
                  Test print
                </button>
              </div>
            </form>
            <div className="printing-list">
              {data?.printers.map((printer) => (
                <button
                  key={printer.id}
                  className={`printing-row ${editing?.id === printer.id ? 'selected' : ''}`}
                  onClick={() => editPrinter(printer)}
                >
                  <strong>{printer.name}</strong>
                  <span>
                    {printer.os_printer_name} · {printer.printer_role} · {printer.paper_width_mm} mm
                    {printer.is_default ? ' · Default' : ''} · {printer.status}
                  </span>
                </button>
              ))}
              {data && !data.printers.length && (
                <p className="printing-empty">No printers saved.</p>
              )}
            </div>
          </section>
        )}
        {grant.permissions.includes('printing.history.view') && (
          <section className="inventory-card">
            <div className="printing-section-heading">
              <h2>Print history</h2>
              <button
                className="button button-secondary"
                disabled={busy}
                onClick={() => void reload()}
              >
                Refresh
              </button>
            </div>
            <div className="printing-tabs" role="tablist" aria-label="Print history">
              <button
                role="tab"
                aria-selected={historyTab === 'kitchen'}
                onClick={() => setHistoryTab('kitchen')}
              >
                Kitchen
              </button>
              <button
                role="tab"
                aria-selected={historyTab === 'invoices'}
                onClick={() => setHistoryTab('invoices')}
              >
                Invoices
              </button>
            </div>
            {historyTab === 'kitchen' ? (
              <div className="printing-list">
                {data?.kitchenJobs.map((job) => (
                  <div className="printing-row" key={String(job.id)}>
                    <strong>
                      {String(job.product_name ?? 'Kitchen item')} × {String(job.quantity ?? '')} ·{' '}
                      {String(job.order_number ?? '')}
                    </strong>
                    <span>
                      {printStatusLabel(job.status)} · {String(job.created_at)}
                      {job.error_details ? ` · ${String(job.error_details)}` : ''}
                      {job.reprint_reason ? ` · ${String(job.reprint_reason)}` : ''}
                    </span>
                    {grant.permissions.includes('printing.kitchen') &&
                      String(job.status) === 'failed' &&
                      Boolean(job.order_id) &&
                      Boolean(job.order_item_id) && (
                        <button
                          className="button button-secondary"
                          disabled={busy}
                          onClick={() =>
                            void printHistoryAction(() =>
                              onPrintKitchen(String(job.order_id), String(job.order_item_id)),
                            )
                          }
                        >
                          Retry item
                        </button>
                      )}
                  </div>
                ))}
                {data && !data.kitchenJobs.length && (
                  <p className="printing-empty">No kitchen print history.</p>
                )}
              </div>
            ) : (
              <div className="printing-list">
                {cloudInvoices && (
                  <p className="printing-empty">
                    Cloud print submissions are not recorded in local history.
                  </p>
                )}
                {(cloudInvoices ?? data?.invoices ?? []).map((invoice) => (
                  <div className="printing-row" key={String(invoice.id)}>
                    <strong>
                      {String(invoice.invoice_number)} · {String(invoice.order_number)}
                    </strong>
                    <span>
                      {String(invoice.issued_at)}
                      {!cloudInvoices &&
                        ` · ${printStatusLabel('print_status' in invoice ? invoice.print_status : null)}`}
                    </span>
                    {grant.permissions.includes('printing.invoice') && (
                      <button
                        className="button button-secondary"
                        disabled={busy}
                        onClick={() =>
                          void printHistoryAction(() => onPrintInvoice(String(invoice.id)))
                        }
                      >
                        Print / reprint
                      </button>
                    )}
                  </div>
                ))}
                {data?.invoiceJobs.map((job) => (
                  <div className="printing-row" key={String(job.id)}>
                    <strong>{String(job.invoice_number ?? 'Invoice')}</strong>
                    <span>
                      {printStatusLabel(job.status)} · {String(job.created_at)}
                      {job.error_details ? ` · ${String(job.error_details)}` : ''}
                      {job.reprint_reason ? ` · ${String(job.reprint_reason)}` : ''}
                    </span>
                  </div>
                ))}
                {data && !(cloudInvoices ?? data.invoices).length && !data.invoiceJobs.length && (
                  <p className="printing-empty">No invoice history.</p>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
