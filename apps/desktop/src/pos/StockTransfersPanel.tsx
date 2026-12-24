import React from 'react';
import type { OfflineGrant } from '../auth';
import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import {
  approveStockTransfer,
  cancelStockTransfer,
  createStockTransfer,
  dispatchStockTransfer,
  displayQuantity,
  loadStockTransfers,
  receiveStockTransferLocal,
  resolveTransferDiscrepancy,
  submitStockTransfer,
} from './transfer-repository';

type Data = Awaited<ReturnType<typeof loadStockTransfers>>;
export function StockTransfersPanel({ grant }: { grant: OfflineGrant }) {
  const [data, setData] = React.useState<Data | null>(null);
  const [tab, setTab] = React.useState<
    'dashboard' | 'create' | 'receiving' | 'discrepancies' | 'transit'
  >('dashboard');
  const [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState(''),
    [notice, setNotice] = React.useState('');
  const [sourceId, setSourceId] = React.useState(''),
    [destinationId, setDestinationId] = React.useState(''),
    [selectedTransfer, setSelectedTransfer] = React.useState(''),
    [notes, setNotes] = React.useState('');
  const [lines, setLines] = React.useState([{ ingredientId: '', quantity: '' }]);
  const [receipt, setReceipt] = React.useState<
    Record<
      string,
      { usable: string; damaged: string; missing: string; notes: string; reason: string }
    >
  >({});
  const reload = React.useCallback(async () => {
    try {
      setError('');
      const result = await loadStockTransfers(grant);
      setData(result);
      if (!sourceId) setSourceId(result.locations[0]?.id ?? '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Transfer data unavailable.');
    }
  }, [grant, sourceId]);
  React.useEffect(() => {
    void reload();
  }, []);
  async function run(fn: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setNotice(message);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Transfer operation failed.');
    } finally {
      setBusy(false);
    }
  }
  if (!grant.permissions.includes('transfers.view'))
    return (
      <section className="inventory-panel">
        You do not have permission to view stock transfers.
      </section>
    );
  const selected = data?.transfers.find((t) => t.id === selectedTransfer);
  const transferItems = data?.items.filter((i) => i.stock_transfer_id === selectedTransfer) ?? [];
  const counts = (status: string) => data?.transfers.filter((x) => x.status === status).length ?? 0;
  const openDiscrepancies = data?.discrepancies.filter((x) => x.status === 'open') ?? [];
  const sourceStock =
    data?.stock.filter((x) => x.location_id === sourceId && Number(x.quantity_scaled) > 0) ?? [];
  const stockLine = (ingredientId: string) =>
    data?.stock.find((x) => x.location_id === sourceId && x.ingredient_id === ingredientId);
  const outstanding = (item: Record<string, unknown>) =>
    Math.max(0, Number(item.shipped_quantity_scaled) - Number(item.accounted_quantity_scaled));
  return (
    <div className="transfer-module">
      <header className="purchase-heading">
        <div>
          <span className="eyebrow">INVENTORY · LOCAL SQLITE</span>
          <h2>Stock transfers</h2>
          <p>
            In transit: {data?.pending ?? 0} local changes pending sync. A disconnected destination
            device cannot see a transfer until it is synchronized or provisioned.
          </p>
        </div>
      </header>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="notice-banner">{notice}</div>}
      {!data ? (
        <div className="inventory-empty">
          {error ? 'Transfer data could not be loaded.' : 'Loading local transfer records…'}
        </div>
      ) : (
        <>
          <nav className="purchase-tabs">
            {(['dashboard', 'create', 'receiving', 'discrepancies', 'transit'] as const).map(
              (x) => (
                <button key={x} className={tab === x ? 'selected' : ''} onClick={() => setTab(x)}>
                  {x === 'dashboard'
                    ? 'Overview'
                    : x === 'transit'
                      ? 'In transit'
                      : x[0]!.toUpperCase() + x.slice(1)}
                </button>
              ),
            )}
          </nav>
          {tab === 'dashboard' && (
            <>
              <div className="inventory-metrics purchase-metrics">
                {[
                  ['Draft', counts('draft')],
                  ['Submitted', counts('submitted')],
                  ['Approved', counts('approved')],
                  ['In transit', counts('in_transit')],
                  ['Partial', counts('partially_received')],
                  ['Discrepancies', openDiscrepancies.length],
                  ['Received', counts('received')],
                ].map(([label, n]) => (
                  <article key={String(label)}>
                    <small>{label}</small>
                    <strong>{n}</strong>
                  </article>
                ))}
              </div>
              <TransfersTable data={data} grant={grant} run={run} />
            </>
          )}
          {tab === 'create' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>New stock transfer</h2>
                  <p>
                    Save a draft, then submit it for approval. Source WAC is captured when
                    dispatched.
                  </p>
                </div>
              </div>
              <div className="purchase-form-grid">
                <label>
                  Source location
                  <select value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                    {data.locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name} · {l.location_type}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Destination location
                  <select value={destinationId} onChange={(e) => setDestinationId(e.target.value)}>
                    <option value="">Choose destination</option>
                    {data.locations
                      .filter((l) => l.id !== sourceId)
                      .map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.name} · {l.location_type}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="span-two">
                  Notes
                  <input value={notes} onChange={(e) => setNotes(e.target.value)} />
                </label>
              </div>
              <div className="transfer-lines">
                <div className="transfer-line transfer-line-head">
                  <span>Ingredient</span>
                  <span>Available</span>
                  <span>Transfer quantity</span>
                  <span>Base unit</span>
                  <span>Source WAC</span>
                  <span>Estimated value</span>
                  <span />
                </div>
                {lines.map((line, index) => {
                  const s = stockLine(line.ingredientId);
                  let estimatedValue = '';
                  try {
                    if (s && line.quantity) {
                      const value =
                        (parseScaledDecimal(line.quantity) * BigInt(Number(s.average_cost_scaled)) +
                          500_000_000_000n) /
                        1_000_000_000_000n;
                      estimatedValue = money(value);
                    }
                  } catch {
                    estimatedValue = '';
                  }
                  return (
                    <div className="transfer-line" key={index}>
                      <select
                        value={line.ingredientId}
                        onChange={(e) =>
                          setLines((a) =>
                            a.map((x, i) =>
                              i === index ? { ...x, ingredientId: e.target.value } : x,
                            ),
                          )
                        }
                      >
                        <option value="">Select ingredient</option>
                        {sourceStock.map((x) => (
                          <option key={String(x.ingredient_id)} value={String(x.ingredient_id)}>
                            {String(x.ingredient_name)}
                          </option>
                        ))}
                      </select>
                      <span>{s ? displayQuantity(s.quantity_scaled) : '—'}</span>
                      <input
                        inputMode="decimal"
                        value={line.quantity}
                        onChange={(e) =>
                          setLines((a) =>
                            a.map((x, i) => (i === index ? { ...x, quantity: e.target.value } : x)),
                          )
                        }
                      />
                      <span>{String(s?.unit_name ?? '')}</span>
                      <span>
                        {s
                          ? `${money(roundHalfUp(BigInt(Number(s.average_cost_scaled)), 1_000_000n))} / ${String(s.unit_name)}`
                          : ''}
                      </span>
                      <span>{estimatedValue}</span>
                      <button
                        onClick={() => setLines((a) => a.filter((_, i) => i !== index))}
                        disabled={lines.length === 1}
                      >
                        Remove
                      </button>
                    </div>
                  );
                })}
                <button onClick={() => setLines((a) => [...a, { ingredientId: '', quantity: '' }])}>
                  + Add ingredient
                </button>
              </div>
              <button
                className="button-primary"
                disabled={busy || !grant.permissions.includes('transfers.create')}
                onClick={() =>
                  void run(
                    () =>
                      createStockTransfer(grant, { sourceId, destinationId, notes, items: lines }),
                    'Transfer draft saved locally.',
                  )
                }
              >
                Save draft
              </button>
            </section>
          )}
          {tab === 'receiving' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Receive a transfer</h2>
                  <p>
                    Record good, damaged, and missing amounts separately. Only usable quantity
                    enters branch stock.
                  </p>
                </div>
              </div>
              <label>
                Transfer
                <select
                  value={selectedTransfer}
                  onChange={(e) => {
                    setSelectedTransfer(e.target.value);
                    setReceipt({});
                  }}
                >
                  <option value="">Choose an arriving transfer</option>
                  {data.transfers
                    .filter(
                      (t) =>
                        ['in_transit', 'partially_received', 'discrepancy_review'].includes(
                          String(t.status),
                        ) && data.locations.some((l) => l.id === t.destination_location_id),
                    )
                    .map((t) => (
                      <option key={String(t.id)} value={String(t.id)}>
                        {String(t.transfer_number)} · {String(t.source_name)} →{' '}
                        {String(t.destination_name)}
                      </option>
                    ))}
                </select>
              </label>
              {selected && (
                <>
                  <p>
                    Dispatched {String(selected.shipped_at ?? '')} from{' '}
                    {String(selected.source_name)} · {String(selected.status)}
                  </p>
                  <div className="transfer-lines">
                    <div className="transfer-receipt-line transfer-line-head">
                      <span>Ingredient</span>
                      <span>Outstanding</span>
                      <span>Usable</span>
                      <span>Damaged</span>
                      <span>Missing</span>
                      <span>Reason / notes</span>
                    </div>
                    {transferItems
                      .filter((i) => outstanding(i) > 0)
                      .map((item) => {
                        const row = receipt[String(item.id)] ?? {
                          usable: '',
                          damaged: '',
                          missing: '',
                          notes: '',
                          reason: '',
                        };
                        return (
                          <div className="transfer-receipt-line" key={String(item.id)}>
                            <span>
                              {String(item.ingredient_name)} · {String(item.unit_name)}
                            </span>
                            <span>{displayQuantity(outstanding(item))}</span>
                            {(['usable', 'damaged', 'missing'] as const).map((k) => (
                              <input
                                key={k}
                                aria-label={`${k} quantity`}
                                inputMode="decimal"
                                placeholder="0"
                                value={row[k]}
                                onChange={(e) =>
                                  setReceipt((a) => ({
                                    ...a,
                                    [String(item.id)]: { ...row, [k]: e.target.value },
                                  }))
                                }
                              />
                            ))}
                            <input
                              placeholder="Reason / notes"
                              value={row.notes}
                              onChange={(e) =>
                                setReceipt((a) => ({
                                  ...a,
                                  [String(item.id)]: {
                                    ...row,
                                    notes: e.target.value,
                                    reason: e.target.value,
                                  },
                                }))
                              }
                            />
                          </div>
                        );
                      })}
                  </div>
                  <button
                    className="button-primary"
                    disabled={busy || !grant.permissions.includes('transfers.receive')}
                    onClick={() =>
                      void run(
                        () =>
                          receiveStockTransferLocal(
                            grant,
                            selectedTransfer,
                            transferItems
                              .filter((i) => outstanding(i) > 0)
                              .map((i) => ({
                                transferItemId: String(i.id),
                                ...(receipt[String(i.id)] ?? {
                                  usable: '',
                                  damaged: '',
                                  missing: '',
                                  notes: '',
                                  reason: '',
                                }),
                              })),
                          ),
                        'Receipt posted. Usable stock, transit stock, discrepancies and sync event were recorded atomically.',
                      )
                    }
                  >
                    Confirm receipt
                  </button>
                </>
              )}
            </section>
          )}
          {tab === 'discrepancies' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Discrepancy review</h2>
                  <p>
                    Discrepancy closure records a resolution; use a separately authorized stock
                    adjustment for any physical correction.
                  </p>
                </div>
              </div>
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th>Transfer</th>
                    <th>Ingredient</th>
                    <th>Type</th>
                    <th>Quantity</th>
                    <th>Estimated value</th>
                    <th>Reported</th>
                    <th>Resolution</th>
                  </tr>
                </thead>
                <tbody>
                  {data.discrepancies.map((d) => (
                    <tr key={String(d.id)}>
                      <td>{String(d.transfer_number)}</td>
                      <td>{String(d.ingredient_name)}</td>
                      <td>{String(d.discrepancy_type)}</td>
                      <td>{displayQuantity(d.quantity_scaled)}</td>
                      <td>{money(BigInt(Number(d.estimated_cost_minor)))}</td>
                      <td>{String(d.reported_at)}</td>
                      <td>
                        {d.status === 'open' &&
                        grant.permissions.includes('transfers.discrepancy.resolve') ? (
                          <button
                            disabled={busy}
                            onClick={() => {
                              const text = window.prompt('Resolution notes (required)');
                              if (text)
                                void run(
                                  () => resolveTransferDiscrepancy(grant, String(d.id), text),
                                  'Discrepancy resolution recorded.',
                                );
                            }}
                          >
                            Resolve
                          </button>
                        ) : (
                          String(d.resolution_notes ?? d.status)
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {tab === 'transit' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>In-transit stock</h2>
                  <p>
                    Transit is not available at the destination until usable quantity is received.
                  </p>
                </div>
              </div>
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th>Transfer</th>
                    <th>Source</th>
                    <th>Destination</th>
                    <th>Ingredient</th>
                    <th>Dispatched</th>
                    <th>Accounted</th>
                    <th>Outstanding</th>
                    <th>Source cost</th>
                  </tr>
                </thead>
                <tbody>
                  {data.transfers
                    .filter((t) =>
                      ['in_transit', 'partially_received', 'discrepancy_review'].includes(
                        String(t.status),
                      ),
                    )
                    .flatMap((t) =>
                      data.items
                        .filter((i) => i.stock_transfer_id === t.id)
                        .map((i) => (
                          <tr key={String(i.id)}>
                            <td>{String(t.transfer_number)}</td>
                            <td>{String(t.source_name)}</td>
                            <td>{String(t.destination_name)}</td>
                            <td>{String(i.ingredient_name)}</td>
                            <td>
                              {displayQuantity(i.shipped_quantity_scaled)} {String(i.unit_name)}
                            </td>
                            <td>{displayQuantity(i.accounted_quantity_scaled)}</td>
                            <td>
                              {displayQuantity(
                                Math.max(
                                  0,
                                  Number(i.shipped_quantity_scaled) -
                                    Number(i.accounted_quantity_scaled),
                                ),
                              )}
                            </td>
                            <td>
                              {money(roundHalfUp(BigInt(Number(i.source_cost_scaled)), 1_000_000n))}{' '}
                              / {String(i.unit_name)}
                            </td>
                          </tr>
                        )),
                    )}
                </tbody>
              </table>
            </section>
          )}
          {tab === 'dashboard' && (
            <div className="transfer-hidden-actions">
              <span>Use the transfer list to approve, dispatch, cancel, or open a receipt.</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
function TransfersTable({
  data,
  grant,
  run,
}: {
  data: Data;
  grant: OfflineGrant;
  run: (fn: () => Promise<unknown>, message: string) => Promise<void>;
}) {
  return (
    <section className="inventory-panel">
      <div className="inventory-panel-heading">
        <div>
          <h2>Transfer history</h2>
          <p>History is retained; dispatched transfers cannot be cancelled.</p>
        </div>
      </div>
      <table className="inventory-table">
        <thead>
          <tr>
            <th>Transfer</th>
            <th>Source</th>
            <th>Destination</th>
            <th>Created</th>
            <th>Dispatched</th>
            <th>Status</th>
            <th>Open issues</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {data.transfers.map((t) => (
            <tr key={String(t.id)}>
              <td>{String(t.transfer_number)}</td>
              <td>{String(t.source_name)}</td>
              <td>{String(t.destination_name)}</td>
              <td>{new Date(String(t.created_at)).toLocaleString()}</td>
              <td>{t.shipped_at ? new Date(String(t.shipped_at)).toLocaleString() : '—'}</td>
              <td>{String(t.status)}</td>
              <td>{String(t.open_discrepancies)}</td>
              <td>
                {t.status === 'draft' && grant.permissions.includes('transfers.submit') && (
                  <button
                    onClick={() =>
                      void run(
                        () => submitStockTransfer(grant, String(t.id)),
                        'Transfer submitted for approval.',
                      )
                    }
                  >
                    Submit
                  </button>
                )}
                {t.status === 'submitted' && grant.permissions.includes('transfers.approve') && (
                  <button
                    onClick={() =>
                      void run(
                        () => approveStockTransfer(grant, String(t.id)),
                        'Transfer approved.',
                      )
                    }
                  >
                    Approve
                  </button>
                )}
                {t.status === 'approved' && grant.permissions.includes('transfers.dispatch') && (
                  <button
                    onClick={() => {
                      if (window.confirm('Dispatch this transfer and deduct the source stock?'))
                        void run(
                          () => dispatchStockTransfer(grant, String(t.id)),
                          'Transfer dispatched into transit.',
                        );
                    }}
                  >
                    Dispatch
                  </button>
                )}
                {['draft', 'submitted', 'approved'].includes(String(t.status)) &&
                  grant.permissions.includes('transfers.cancel') && (
                    <button
                      onClick={() => {
                        if (window.confirm('Cancel this undispatched transfer?'))
                          void run(
                            () => cancelStockTransfer(grant, String(t.id)),
                            'Transfer cancelled.',
                          );
                      }}
                    >
                      Cancel
                    </button>
                  )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
function money(minor: bigint) {
  return `PKR ${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
}
