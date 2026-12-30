'use client';
import React from 'react';
import type { ProfitReport } from '@restaurant/types';
import './profit-report.css';

export type ReportQuery = { from: string; to: string; branch: string; timeZone: string };
function dayKey(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function initialRange() {
  const end = new Date(),
    start = new Date(end);
  start.setDate(start.getDate() - 29);
  return { from: dayKey(start), to: dayKey(end), branch: 'all' };
}
function queryFor(range: Omit<ReportQuery, 'timeZone'>): ReportQuery {
  const from = new Date(range.from + 'T00:00:00');
  const to = new Date(range.to + 'T00:00:00');
  to.setDate(to.getDate() + 1);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from)
    throw new Error('Choose a valid start and end date.');
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    branch: range.branch,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
function amount(value: string | null, currency: string) {
  if (value === null) return 'Unavailable';
  const n = BigInt(value),
    abs = n < 0n ? -n : n;
  return `${currency} ${n < 0n ? '−' : ''}${(abs / 100n).toLocaleString()}.${String(abs % 100n).padStart(2, '0')}`;
}
const printStyles = `
@page { size: A4 landscape; margin: 12mm; }
* { box-sizing:border-box; } body { font: 11px Arial,sans-serif; color:#111; }
h1 { font-size:22px; margin:0 0 6px; } h2 { font-size:15px; margin:18px 0 8px; }
p { margin:5px 0; } .report-controls,.report-actions,.report-error { display:none!important; }
.report-stats { display:flex; gap:18px; margin:12px 0; } .report-stat strong,.report-stat span { display:block; }
table { border-collapse:collapse; width:100%; } th,td { padding:5px 7px; border-bottom:1px solid #bbb; text-align:left; }
thead { display:table-header-group; } tr { break-inside:avoid; } .report-note { font-size:10px; }
`;
function exportPdf(element: HTMLElement, title: string) {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
  frame.title = 'Print report to PDF';
  document.body.appendChild(frame);
  const doc = frame.contentDocument,
    win = frame.contentWindow;
  if (!doc || !win) {
    frame.remove();
    throw new Error('Print window is unavailable.');
  }
  try {
    doc.open();
    doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
    doc.close();
    doc.title = title;
    const style = doc.createElement('style');
    style.textContent = printStyles;
    doc.head.appendChild(style);
    doc.body.appendChild(doc.importNode(element, true));
    const cleanup = () => frame.remove();
    win.addEventListener('afterprint', cleanup, { once: true });
    window.setTimeout(cleanup, 120000);
    win.focus();
    win.print();
  } catch (error) {
    frame.remove();
    throw error;
  }
}
export function ProfitReportView({
  load,
  onBack,
}: {
  load: (query: ReportQuery) => Promise<ProfitReport>;
  onBack?: () => void;
}) {
  const [draft, setDraft] = React.useState(initialRange);
  const [range, setRange] = React.useState(draft);
  const [report, setReport] = React.useState<ProfitReport | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const content = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    void Promise.resolve()
      .then(() => load(queryFor(range)))
      .then((data) => {
        if (live) setReport(data);
      })
      .catch((e: unknown) => {
        if (live) {
          setReport(null);
          setError(e instanceof Error ? e.message : 'Report could not be loaded.');
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load, range]);
  function apply(e: React.FormEvent) {
    e.preventDefault();
    try {
      queryFor(draft);
      setRange({ ...draft });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid period.');
    }
  }
  const money = (n: string | null) => amount(n, report?.currency ?? 'PKR');
  return (
    <main className="profit-report-page">
      <div className="profit-report-shell">
        <header className="report-actions">
          {onBack && <button onClick={onBack}>← Back</button>}
          <h1>Profit report</h1>
          <button
            disabled={!report || loading}
            onClick={() => {
              try {
                if (content.current)
                  exportPdf(content.current, `Profit-report-${range.from}-${range.to}`);
              } catch (e) {
                setError(e instanceof Error ? e.message : 'PDF export could not be opened.');
              }
            }}
            title="Choose Save as PDF in the print dialog"
          >
            Export PDF
          </button>
        </header>
        <form className="report-controls" onSubmit={apply}>
          <label>
            From
            <input
              type="date"
              required
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            />
          </label>
          <label>
            To
            <input
              type="date"
              required
              value={draft.to}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
            />
          </label>
          <label>
            Branch
            <select
              value={draft.branch}
              onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
            >
              <option value="all">All authorized branches</option>
              {report?.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={loading}>Apply</button>
        </form>
        {error && (
          <p className="report-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <p role="status">Loading report…</p>
        ) : (
          report && (
            <div ref={content} className="report-content">
              <h1>Profit report</h1>
              <p>
                {range.from} – {range.to} ·{' '}
                {range.branch === 'all'
                  ? 'All authorized branches'
                  : report.branches.find((b) => b.id === range.branch)?.name}
              </p>
              {report.totals.costCompleteness !== 'complete' && (
                <p className="report-error" role="status">
                  Cost data is {report.totals.costCompleteness}: {report.totals.uncostedItems}{' '}
                  item(s) ({money(report.totals.uncostedSalesMinor)} net product sales) are missing
                  recipe cost snapshots. Verified total profit is unavailable; partial figures cover
                  costed items and delivery fees only.
                </p>
              )}
              <div className="report-stats">
                {[
                  ['Orders', String(report.totals.orders)],
                  ['Units sold', report.totals.quantity],
                  ['Product sales (net)', money(report.totals.netProductSalesMinor)],
                  ['Delivery fees', money(report.totals.deliveryFeesMinor)],
                  ['Total revenue (ex-tax)', money(report.totals.salesMinor)],
                  [
                    report.totals.costCompleteness === 'complete'
                      ? 'Cost of goods'
                      : 'Known cost (partial)',
                    money(
                      report.totals.costCompleteness === 'complete'
                        ? report.totals.costMinor
                        : report.totals.knownCostMinor,
                    ),
                  ],
                  [
                    report.totals.costCompleteness === 'complete'
                      ? 'Gross profit'
                      : 'Partial profit (excl. uncosted)',
                    money(
                      report.totals.costCompleteness === 'complete'
                        ? report.totals.profitMinor
                        : report.totals.partialProfitMinor,
                    ),
                  ],
                  ['Recorded expenses', money(report.totals.recordedExpensesMinor)],
                  [
                    report.totals.costCompleteness === 'complete'
                      ? 'After expenses (estimate)'
                      : 'Partial after expenses',
                    money(
                      report.totals.costCompleteness === 'complete'
                        ? report.totals.estimatedAfterExpensesMinor
                        : report.totals.partialAfterExpensesMinor,
                    ),
                  ],
                ].map(([label, value]) => (
                  <div className="report-stat" key={label}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                  </div>
                ))}
              </div>
              <h2>Product performance</h2>
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Sold</th>
                      <th>List price / unit</th>
                      <th>Sale / unit</th>
                      <th>Cost / unit</th>
                      <th>Net sales</th>
                      <th>Cost</th>
                      <th>Gross profit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.products.map((p) => (
                      <tr key={p.variantId}>
                        <td>
                          {p.name}
                          {p.variant ? ` · ${p.variant}` : ''}
                        </td>
                        <td>{p.quantity}</td>
                        <td>{money(p.averageListPriceMinor)}</td>
                        <td>{money(p.averageSaleMinor)}</td>
                        <td>{money(p.averageCostMinor)}</td>
                        <td>{money(p.salesMinor)}</td>
                        <td>
                          {p.costCompleteness === 'complete'
                            ? money(p.costMinor)
                            : `${money(p.knownCostMinor)} (${p.uncostedItems} uncosted)`}
                        </td>
                        <td>
                          {p.costCompleteness === 'complete'
                            ? money(p.profitMinor)
                            : money(p.costedGrossProfitMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!report.products.length && <p>No finalized sales in this period.</p>}
              <h2>Branch performance</h2>
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Branch</th>
                      <th>Orders</th>
                      <th>Product sales</th>
                      <th>Delivery fees</th>
                      <th>Total revenue</th>
                      <th>Cost</th>
                      <th>Gross profit</th>
                      <th>Expenses</th>
                      <th>After expenses</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.branchTotals.map((b) => (
                      <tr key={b.branchId}>
                        <td>{b.branchName}</td>
                        <td>{b.orders}</td>
                        <td>{money(b.netProductSalesMinor)}</td>
                        <td>{money(b.deliveryFeesMinor)}</td>
                        <td>{money(b.salesMinor)}</td>
                        <td>
                          {b.costCompleteness === 'complete'
                            ? money(b.costMinor)
                            : `${money(b.knownCostMinor)} (${b.uncostedItems} uncosted)`}
                        </td>
                        <td>
                          {b.costCompleteness === 'complete'
                            ? money(b.profitMinor)
                            : money(b.partialProfitMinor)}
                        </td>
                        <td>{money(b.recordedExpensesMinor)}</td>
                        <td>
                          {b.costCompleteness === 'complete'
                            ? money(b.estimatedAfterExpensesMinor)
                            : money(b.partialAfterExpensesMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h2>Daily progress</h2>
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Day</th>
                      <th>Orders</th>
                      <th>Product sales</th>
                      <th>Delivery fees</th>
                      <th>Total revenue</th>
                      <th>Cost</th>
                      <th>Gross profit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.dailyTotals.map((day) => (
                      <tr key={day.day}>
                        <td>{day.day}</td>
                        <td>{day.orders}</td>
                        <td>{money(day.netProductSalesMinor)}</td>
                        <td>{money(day.deliveryFeesMinor)}</td>
                        <td>{money(day.salesMinor)}</td>
                        <td>
                          {day.costCompleteness === 'complete'
                            ? money(day.costMinor)
                            : `${money(day.knownCostMinor)} (${day.uncostedItems} uncosted)`}
                        </td>
                        <td>
                          {day.costCompleteness === 'complete'
                            ? money(day.profitMinor)
                            : money(day.partialProfitMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!report.dailyTotals.length && <p>No sales recorded in this period.</p>}
              <p className="report-note">
                Cloud finalized sales only. Total revenue includes delivery fees (counted once per
                delivery order) and excludes tax. Product rows exclude delivery fees. Unit prices
                are period averages; sale price includes discounts. Costs use recorded checkout
                ingredient snapshots. When any item lacks a cost snapshot, verified total profit is
                unavailable and partial figures cover costed items and delivery fees only.
                After-expense figures use recorded expenses and are estimates.
              </p>
            </div>
          )
        )}
      </div>
    </main>
  );
}
