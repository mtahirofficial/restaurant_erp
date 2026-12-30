'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatMinor, workspaceRequest, type WorkspaceRow } from './workspace-data';

export type BackofficeReportId =
  | 'sales-summary'
  | 'sales-by-order-type'
  | 'payment-methods'
  | 'product-sales'
  | 'inventory-valuation'
  | 'stock-movements'
  | 'purchasing'
  | 'expenses'
  | 'branch-comparison';

function dayKey(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function initialRange() {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - 29);
  return { from: dayKey(start), to: dayKey(end), branch: 'all' };
}

function buildParams(range: { from: string; to: string; branch: string }, includeDates: boolean) {
  const params = new URLSearchParams({ branch: range.branch });
  if (includeDates) {
    const from = new Date(`${range.from}T00:00:00`);
    const to = new Date(`${range.to}T00:00:00`);
    to.setDate(to.getDate() + 1);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || to <= from) {
      throw new Error('Choose a valid start and end date.');
    }
    params.set('from', from.toISOString());
    params.set('to', to.toISOString());
    params.set('timeZone', Intl.DateTimeFormat().resolvedOptions().timeZone);
  }
  return params.toString();
}

const REPORT_TITLES: Record<BackofficeReportId, string> = {
  'sales-summary': 'Sales summary',
  'sales-by-order-type': 'Sales by order type',
  'payment-methods': 'Payment methods',
  'product-sales': 'Product sales',
  'inventory-valuation': 'Inventory valuation',
  'stock-movements': 'Stock movements',
  purchasing: 'Purchasing summary',
  expenses: 'Expenses summary',
  'branch-comparison': 'Branch comparison',
};

export function BackofficeReportsPanel({ reportId }: { reportId: BackofficeReportId }) {
  const [draft, setDraft] = useState(initialRange);
  const [range, setRange] = useState(draft);
  const [data, setData] = useState<WorkspaceRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [syncVersion, setSyncVersion] = useState(0);
  const needsDates = reportId !== 'inventory-valuation';

  useEffect(() => {
    const onSynced = () => setSyncVersion((n) => n + 1);
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, []);

  const load = useCallback(async () => {
    void syncVersion;
    setLoading(true);
    setError('');
    try {
      const qs = buildParams(range, needsDates);
      const result = await workspaceRequest(`reports/${reportId}?${qs}`);
      setData(result as WorkspaceRow);
    } catch (cause) {
      setData(null);
      setError(cause instanceof Error ? cause.message : 'Report could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [needsDates, range, reportId, syncVersion]);

  useEffect(() => {
    void load();
  }, [load]);

  function apply(e: FormEvent) {
    e.preventDefault();
    try {
      buildParams(draft, needsDates);
      setRange({ ...draft });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Invalid period.');
    }
  }

  const currency = String(data?.currency ?? 'PKR');
  const branches = (data?.branches ?? []) as WorkspaceRow[];
  const money = (v: unknown) =>
    v === null || v === undefined ? 'Unavailable' : formatMinor(v, currency);

  return (
    <main className="profit-report-page">
      <div className="profit-report-shell">
        <header className="report-actions">
          <h1>{REPORT_TITLES[reportId]}</h1>
          <button
            type="button"
            className="secondary"
            disabled={loading}
            onClick={() => void load()}
          >
            Refresh
          </button>
        </header>

        <form className="report-controls" onSubmit={apply}>
          {needsDates && (
            <>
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
            </>
          )}
          <label>
            Branch
            <select
              value={draft.branch}
              onChange={(e) => setDraft({ ...draft, branch: e.target.value })}
            >
              <option value="all">All authorized branches</option>
              {branches.map((b) => (
                <option key={String(b.id)} value={String(b.id)}>
                  {String(b.name)}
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
        ) : !data ? null : (
          <div className="report-content">
            {reportId === 'sales-summary' && (
              <div className="report-stats">
                {[
                  ['Active orders', String(data.orders ?? 0)],
                  ['Gross sales', money(data.grossSalesMinor)],
                  ['Discounts', money(data.discountMinor)],
                  ['Net product sales', money(data.netProductSalesMinor)],
                  ['Delivery fees', money(data.deliveryFeesMinor)],
                  ['Total revenue (ex-tax)', money(data.totalRevenueMinor)],
                  ['Tax', money(data.taxMinor)],
                  ['Collected total', money(data.totalCollectedMinor)],
                  ['Voided orders', String(data.voidedOrders ?? 0)],
                  ['Voided total', money(data.voidedTotalMinor)],
                  ['Refunded', money(data.refundedMinor)],
                ].map(([label, val]) => (
                  <div className="report-stat" key={label}>
                    <span>{label}</span>
                    <strong>{val}</strong>
                  </div>
                ))}
              </div>
            )}

            {reportId === 'sales-by-order-type' && (
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Order type</th>
                      <th className="num-cell">Orders</th>
                      <th className="num-cell">Gross sales</th>
                      <th className="num-cell">Discounts</th>
                      <th className="num-cell">Net products</th>
                      <th className="num-cell">Delivery fees</th>
                      <th className="num-cell">Revenue</th>
                      <th className="num-cell">Tax</th>
                      <th className="num-cell">Collected</th>
                    </tr>
                  </thead>
                  <tbody>
                    {((data.rows ?? []) as WorkspaceRow[]).map((r) => (
                      <tr key={String(r.orderType)}>
                        <td>{String(r.orderType).replace(/_/g, ' ')}</td>
                        <td className="num-cell">{String(r.orders)}</td>
                        <td className="num-cell">{money(r.grossSalesMinor)}</td>
                        <td className="num-cell">{money(r.discountMinor)}</td>
                        <td className="num-cell">{money(r.netProductSalesMinor)}</td>
                        <td className="num-cell">{money(r.deliveryFeesMinor)}</td>
                        <td className="num-cell">{money(r.totalRevenueMinor)}</td>
                        <td className="num-cell">{money(r.taxMinor)}</td>
                        <td className="num-cell">{money(r.totalCollectedMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!((data.rows ?? []) as WorkspaceRow[]).length && (
                  <p className="empty-state">No sales in this period.</p>
                )}
              </div>
            )}

            {reportId === 'payment-methods' && (
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Method</th>
                      <th className="num-cell">Payments</th>
                      <th className="num-cell">Gross paid</th>
                      <th className="num-cell">Tendered</th>
                      <th className="num-cell">Change</th>
                      <th className="num-cell">Refunds</th>
                      <th className="num-cell">Refunded</th>
                      <th className="num-cell">Net collected</th>
                    </tr>
                  </thead>
                  <tbody>
                    {((data.rows ?? []) as WorkspaceRow[]).map((r) => (
                      <tr key={String(r.method)}>
                        <td>{String(r.method).replace(/_/g, ' ')}</td>
                        <td className="num-cell">{String(r.paymentCount)}</td>
                        <td className="num-cell">{money(r.grossPaidMinor)}</td>
                        <td className="num-cell">{money(r.tenderedMinor)}</td>
                        <td className="num-cell">{money(r.changeMinor)}</td>
                        <td className="num-cell">{String(r.refundCount)}</td>
                        <td className="num-cell">{money(r.refundedMinor)}</td>
                        <td className="num-cell">{money(r.netCollectedMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!((data.rows ?? []) as WorkspaceRow[]).length && (
                  <p className="empty-state">No payments recorded in this period.</p>
                )}
              </div>
            )}

            {reportId === 'product-sales' && (
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th className="num-cell">Qty</th>
                      <th className="num-cell">Net sales</th>
                      <th className="num-cell">Cost</th>
                      <th className="num-cell">Gross profit</th>
                      <th>Costing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {((data.products ?? []) as WorkspaceRow[]).map((p) => (
                      <tr key={String(p.variantId)}>
                        <td>
                          {String(p.name)}
                          {p.variant ? ` · ${String(p.variant)}` : ''}
                        </td>
                        <td className="num-cell">{String(p.quantity)}</td>
                        <td className="num-cell">{money(p.salesMinor)}</td>
                        <td className="num-cell">
                          {p.costCompleteness === 'complete'
                            ? money(p.costMinor)
                            : `${money(p.knownCostMinor)} (${String(p.uncostedItems)} uncosted)`}
                        </td>
                        <td className="num-cell">
                          {p.costCompleteness === 'complete'
                            ? money(p.profitMinor)
                            : `${money(p.costedGrossProfitMinor)} (partial)`}
                        </td>
                        <td>
                          <span
                            className={
                              p.costCompleteness === 'complete'
                                ? 'status-pill ok'
                                : 'status-pill warn'
                            }
                          >
                            {String(p.costCompleteness)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!((data.products ?? []) as WorkspaceRow[]).length && (
                  <p className="empty-state">No product sales in this period.</p>
                )}
              </div>
            )}

            {reportId === 'inventory-valuation' && (
              <>
                {data.costCompleteness !== 'complete' && (
                  <p className="report-error" role="status">
                    Cost data is {String(data.costCompleteness)}: {String(data.missingCostRows)}{' '}
                    row(s) lack inventory cost records. Total verified valuation is unavailable.
                  </p>
                )}
                <div className="report-stats">
                  <div className="report-stat">
                    <span>Total verified value</span>
                    <strong>{money(data.totalValueMinor)}</strong>
                  </div>
                  <div className="report-stat">
                    <span>Known value</span>
                    <strong>{money(data.knownValueMinor ?? data.totalValueMinor)}</strong>
                  </div>
                  <div className="report-stat">
                    <span>Completeness</span>
                    <strong>{String(data.costCompleteness)}</strong>
                  </div>
                </div>
                <div className="report-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Location</th>
                        <th>Ingredient</th>
                        <th className="num-cell">Quantity</th>
                        <th>Unit</th>
                        <th className="num-cell">WAC</th>
                        <th className="num-cell">Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((data.rows ?? []) as WorkspaceRow[]).map((r) => (
                        <tr key={`${String(r.locationId)}-${String(r.ingredientId)}`}>
                          <td>
                            {String(r.locationName)} ({String(r.locationType)})
                          </td>
                          <td>{String(r.ingredientName)}</td>
                          <td className="num-cell">{String(r.quantity)}</td>
                          <td>{String(r.unitCode)}</td>
                          <td className="num-cell">
                            {r.averageCostPaisa === null ? 'Missing' : String(r.averageCostPaisa)}
                          </td>
                          <td className="num-cell">{money(r.inventoryValueMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {!((data.rows ?? []) as WorkspaceRow[]).length && (
                    <p className="empty-state">No inventory balances recorded.</p>
                  )}
                </div>
              </>
            )}

            {reportId === 'stock-movements' && (
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Location</th>
                      <th>Ingredient</th>
                      <th>Type</th>
                      <th className="num-cell">Delta</th>
                      <th className="num-cell">Unit cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {((data.rows ?? []) as WorkspaceRow[]).map((r) => (
                      <tr key={String(r.id)}>
                        <td>{new Date(String(r.occurredAt)).toLocaleString()}</td>
                        <td>{String(r.locationName)}</td>
                        <td>{String(r.ingredientName)}</td>
                        <td>{String(r.sourceType).replace(/_/g, ' ')}</td>
                        <td className="num-cell">
                          {String(r.quantityDelta)} {String(r.unitCode)}
                        </td>
                        <td className="num-cell">{String(r.unitCostPaisa)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!((data.rows ?? []) as WorkspaceRow[]).length && (
                  <p className="empty-state">No stock movements in this period.</p>
                )}
              </div>
            )}

            {reportId === 'purchasing' && (
              <div className="report-stats">
                {[
                  ['Invoices', String(data.invoiceCount ?? 0)],
                  ['Invoices total', money(data.invoicesTotalMinor)],
                  ['Discounts', money(data.discountsMinor)],
                  ['Tax', money(data.taxMinor)],
                  ['Freight / charges', money(data.chargesMinor)],
                  ['Allocated landed cost', money(data.landedCostMinor)],
                  ['Payments', money(data.paymentsMinor)],
                  ['Returns', money(data.returnsMinor)],
                  ['Net payable', money(data.netPayableMinor)],
                ].map(([label, val]) => (
                  <div className="report-stat" key={label}>
                    <span>{label}</span>
                    <strong>{val}</strong>
                  </div>
                ))}
              </div>
            )}

            {reportId === 'expenses' && (
              <>
                <div className="report-stats">
                  <div className="report-stat">
                    <span>Total operating expenses</span>
                    <strong>{money(data.totalMinor)}</strong>
                  </div>
                </div>
                <h2>By category</h2>
                <div className="report-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Category</th>
                        <th className="num-cell">Entries</th>
                        <th className="num-cell">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((data.byCategory ?? []) as WorkspaceRow[]).map((c) => (
                        <tr key={String(c.category)}>
                          <td>{String(c.category)}</td>
                          <td className="num-cell">{String(c.count)}</td>
                          <td className="num-cell">{money(c.amountMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <h2>By branch</h2>
                <div className="report-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Branch</th>
                        <th className="num-cell">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {((data.byBranch ?? []) as WorkspaceRow[]).map((b) => (
                        <tr key={String(b.branchId)}>
                          <td>{String(b.branchName)}</td>
                          <td className="num-cell">{money(b.amountMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            {reportId === 'branch-comparison' && (
              <div className="report-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Branch</th>
                      <th className="num-cell">Orders</th>
                      <th className="num-cell">Revenue</th>
                      <th className="num-cell">Profit</th>
                      <th>Costing</th>
                      <th className="num-cell">Expenses</th>
                      <th className="num-cell">Wastage</th>
                      <th className="num-cell">Inventory value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {((data.rows ?? []) as WorkspaceRow[]).map((b) => (
                      <tr key={String(b.branchId)}>
                        <td>{String(b.branchName)}</td>
                        <td className="num-cell">{String(b.orders)}</td>
                        <td className="num-cell">{money(b.salesMinor)}</td>
                        <td className="num-cell">
                          {b.costCompleteness === 'complete'
                            ? money(b.profitMinor)
                            : `${money(b.partialProfitMinor)} (partial)`}
                        </td>
                        <td>
                          <span
                            className={
                              b.costCompleteness === 'complete'
                                ? 'status-pill ok'
                                : 'status-pill warn'
                            }
                          >
                            {String(b.costCompleteness)}
                          </span>
                        </td>
                        <td className="num-cell">{money(b.recordedExpensesMinor)}</td>
                        <td className="num-cell">{money(b.wastageCostMinor)}</td>
                        <td className="num-cell">
                          {b.inventoryValueMinor === null
                            ? `${money(b.inventoryKnownValueMinor)} (incomplete)`
                            : money(b.inventoryValueMinor)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {!((data.rows ?? []) as WorkspaceRow[]).length && (
                  <p className="empty-state">No branches available in this scope.</p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
