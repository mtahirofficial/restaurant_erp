'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatMinor, workspaceRequest, type WorkspaceRow } from './workspace-data';

function newOpId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function transferStatusPill(status: string) {
  if (status === 'received') return 'status-pill ok';
  if (status === 'discrepancy_review' || status === 'cancelled') return 'status-pill danger';
  if (['in_transit', 'partially_received', 'approved', 'submitted'].includes(status))
    return 'status-pill warn';
  return 'status-pill';
}

export function TransfersPanel({ access, currency }: { access: string[]; currency: string }) {
  const [transfers, setTransfers] = useState<WorkspaceRow[]>([]);
  const [locations, setLocations] = useState<WorkspaceRow[]>([]);
  const [ingredients, setIngredients] = useState<WorkspaceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncStale, setSyncStale] = useState(false);

  const createOpRef = useRef(newOpId());
  const receiptOpRef = useRef(newOpId());

  const [form, setForm] = useState({
    sourceLocationId: '',
    destinationLocationId: '',
    ingredientId: '',
    quantity: '',
    notes: '',
  });
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [recvMap, setRecvMap] = useState<
    Record<string, { usable: string; damaged: string; missing: string; reason: string }>
  >({});

  const canCreate = access.includes('transfers.create');
  const canSubmit = access.includes('transfers.submit');
  const canApprove = access.includes('transfers.approve');
  const canDispatch = access.includes('transfers.dispatch');
  const canReceive = access.includes('transfers.receive');
  const canCancel = access.includes('transfers.cancel');
  const canResolve = access.includes('transfers.discrepancy.resolve');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [trfRes, locRes] = await Promise.all([
        workspaceRequest('management/transfers'),
        access.includes('inventory.view')
          ? workspaceRequest('management/inventory/locations')
          : Promise.resolve({ locations: [] }),
      ]);
      setTransfers((trfRes.transfers ?? []) as WorkspaceRow[]);
      setLocations((locRes.locations ?? []) as WorkspaceRow[]);
      if (access.includes('inventory.view')) {
        const invRes = await workspaceRequest('management/workspace/inventory').catch(() => null);
        const seen = new Map<string, WorkspaceRow>();
        for (const r of (invRes?.rows ?? []) as WorkspaceRow[]) {
          const id = String(r.id ?? '');
          if (id && !seen.has(id)) seen.set(id, { id, name: r.name, unit: r.unit });
        }
        setIngredients(
          [...seen.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))),
        );
      }
      setSyncStale(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load stock transfers.');
    } finally {
      setLoading(false);
    }
  }, [access]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onSynced = () => {
      if (form.quantity || receivingId) setSyncStale(true);
      else void loadAll();
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [form.quantity, loadAll, receivingId]);

  async function createTransfer(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (form.sourceLocationId === form.destinationLocationId) {
      setError('Source and destination locations must be different.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/transfers', 'POST', {
        transferId: createOpRef.current,
        sourceLocationId: form.sourceLocationId,
        destinationLocationId: form.destinationLocationId,
        ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
        lines: [{ ingredientId: form.ingredientId, quantity: form.quantity.trim() }],
      });
      createOpRef.current = newOpId();
      setForm((f) => ({ ...f, quantity: '', notes: '' }));
      setNotice(
        res.alreadyCreated
          ? 'Transfer was already created.'
          : `Created draft transfer ${String(res.transferNumber)}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create transfer.');
    } finally {
      setBusy(false);
    }
  }

  async function transition(
    trf: WorkspaceRow,
    action: 'submit' | 'approve' | 'dispatch' | 'cancel',
  ) {
    if (busy) return;
    let body: unknown = undefined;
    if (action === 'cancel') {
      const reason = window.prompt(
        `Reason for cancelling transfer ${String(trf.transfer_number)}:`,
        'Cancelled before dispatch',
      );
      if (reason === null) return;
      body = { reason };
    } else if (
      !window.confirm(
        action === 'dispatch'
          ? `Dispatch ${String(trf.transfer_number)}? Stock moves from source to in-transit immediately.`
          : `${action.toUpperCase()} transfer ${String(trf.transfer_number)}?`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest(
        `management/transfers/${encodeURIComponent(String(trf.id))}/${action}`,
        'POST',
        body,
      );
      setNotice(
        `Transfer ${String(trf.transfer_number)} is now ${String(res.status).replace(/_/g, ' ')}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not ${action} transfer.`);
    } finally {
      setBusy(false);
    }
  }

  async function submitReceive(trf: WorkspaceRow) {
    if (busy) return;
    const items = (trf.items ?? []) as WorkspaceRow[];
    const lines = items
      .map((item) => {
        const entry = recvMap[String(item.id)] ?? {
          usable: '0',
          damaged: '0',
          missing: '0',
          reason: '',
        };
        const u = Number(entry.usable || 0);
        const d = Number(entry.damaged || 0);
        const m = Number(entry.missing || 0);
        if (u + d + m <= 0) return null;
        return {
          transferItemId: String(item.id),
          usableQuantity: entry.usable.trim() || '0',
          damagedQuantity: entry.damaged.trim() || '0',
          missingQuantity: entry.missing.trim() || '0',
          ...(entry.reason.trim() ? { discrepancyReason: entry.reason.trim() } : {}),
        };
      })
      .filter((x) => x !== null);
    if (!lines.length) {
      setError('Enter a usable, damaged, or missing quantity for at least one line.');
      return;
    }
    if (
      !window.confirm(
        `Record receipt for ${String(trf.transfer_number)}? Only usable stock enters destination inventory.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest(
        `management/transfers/${encodeURIComponent(String(trf.id))}/receive`,
        'POST',
        { receiptId: receiptOpRef.current, lines },
      );
      receiptOpRef.current = newOpId();
      setReceivingId(null);
      setRecvMap({});
      setNotice(
        `Receipt ${String(res.receiptNumber)} recorded · Status: ${String(res.status).replace(/_/g, ' ')}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not receive transfer.');
    } finally {
      setBusy(false);
    }
  }

  async function resolveDiscrepancy(trf: WorkspaceRow, disc: WorkspaceRow) {
    if (busy) return;
    const notes = window.prompt(
      `Resolution notes for ${String(disc.discrepancy_type)} (${String(disc.quantity)}):`,
    );
    if (!notes || !notes.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest(
        `management/transfers/${encodeURIComponent(String(trf.id))}/discrepancies/${encodeURIComponent(String(disc.id))}/resolve`,
        'POST',
        { resolutionNotes: notes.trim() },
      );
      setNotice(
        `Discrepancy resolved · Transfer status: ${String(res.status).replace(/_/g, ' ')}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not resolve discrepancy.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="dashboard">
      <header>
        <h1>Stock transfers</h1>
        <button type="button" className="secondary" onClick={() => void loadAll()}>
          Refresh
        </button>
      </header>
      <section>
        {syncStale && (
          <p className="sync-notice" role="status">
            New transfer updates are available. Unsaved entries are preserved.{' '}
            <button type="button" className="secondary" onClick={() => void loadAll()}>
              Reload
            </button>
          </p>
        )}
        {notice && (
          <p className="form-success" role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}

        {canCreate && (
          <form className="area-form" onSubmit={(e) => void createTransfer(e)}>
            <strong className="form-wide">Create transfer</strong>
            <label>
              Source location
              <select
                required
                value={form.sourceLocationId}
                onChange={(e) => setForm({ ...form, sourceLocationId: e.target.value })}
              >
                <option value="" disabled>
                  Select source
                </option>
                {locations.map((loc) => (
                  <option key={String(loc.id)} value={String(loc.id)}>
                    {String(loc.name)} ({String(loc.location_type)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Destination location
              <select
                required
                value={form.destinationLocationId}
                onChange={(e) => setForm({ ...form, destinationLocationId: e.target.value })}
              >
                <option value="" disabled>
                  Select destination
                </option>
                {locations.map((loc) => (
                  <option key={String(loc.id)} value={String(loc.id)}>
                    {String(loc.name)} ({String(loc.location_type)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Ingredient
              <select
                required
                value={form.ingredientId}
                onChange={(e) => setForm({ ...form, ingredientId: e.target.value })}
              >
                <option value="" disabled>
                  Select ingredient
                </option>
                {ingredients.map((i) => (
                  <option key={String(i.id)} value={String(i.id)}>
                    {String(i.name)} ({String(i.unit ?? '')})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Quantity
              <input
                required
                inputMode="decimal"
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })}
              />
            </label>
            <label className="form-wide">
              Notes
              <input
                maxLength={2000}
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </label>
            <div className="form-actions form-wide">
              <button disabled={busy}>{busy ? 'Saving…' : 'Create draft transfer'}</button>
            </div>
          </form>
        )}

        {loading ? (
          <p>Loading stock transfers…</p>
        ) : !transfers.length ? (
          <p className="empty-state">No stock transfers found for your authorized locations.</p>
        ) : (
          transfers.map((trf) => {
            const tid = String(trf.id);
            const st = String(trf.status);
            const items = (trf.items ?? []) as WorkspaceRow[];
            const discs = (trf.discrepancies ?? []) as WorkspaceRow[];
            const isReceiving = receivingId === tid;
            return (
              <div className="ops-card" key={tid}>
                <div className="ops-card-head">
                  <div>
                    <strong>{String(trf.transfer_number)}</strong>{' '}
                    <span className={transferStatusPill(st)}>{st.replace(/_/g, ' ')}</span>
                    <div className="ops-meta">
                      {String(trf.source_name)} → {String(trf.destination_name)} ·{' '}
                      {new Date(String(trf.created_at)).toLocaleString()}
                    </div>
                  </div>
                  <div className="form-actions">
                    {st === 'draft' && canSubmit && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void transition(trf, 'submit')}
                      >
                        Submit
                      </button>
                    )}
                    {st === 'submitted' && canApprove && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void transition(trf, 'approve')}
                      >
                        Approve
                      </button>
                    )}
                    {st === 'approved' && canDispatch && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void transition(trf, 'dispatch')}
                      >
                        Dispatch
                      </button>
                    )}
                    {['in_transit', 'partially_received', 'discrepancy_review'].includes(st) &&
                      canReceive && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => {
                            if (isReceiving) {
                              setReceivingId(null);
                            } else {
                              const next: Record<
                                string,
                                { usable: string; damaged: string; missing: string; reason: string }
                              > = {};
                              for (const item of items) {
                                const rem = Math.max(
                                  0,
                                  Number(item.shipped_quantity ?? 0) -
                                    Number(item.accounted_quantity ?? 0),
                                );
                                next[String(item.id)] = {
                                  usable: String(rem),
                                  damaged: '0',
                                  missing: '0',
                                  reason: '',
                                };
                              }
                              setRecvMap(next);
                              setReceivingId(tid);
                            }
                          }}
                        >
                          {isReceiving ? 'Close receipt' : 'Receive'}
                        </button>
                      )}
                    {['draft', 'submitted', 'approved'].includes(st) && canCancel && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => void transition(trf, 'cancel')}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </div>

                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Ingredient</th>
                        <th className="num-cell">Shipped</th>
                        <th className="num-cell">Accounted</th>
                        {isReceiving && (
                          <>
                            <th>Usable</th>
                            <th>Damaged</th>
                            <th>Missing</th>
                            <th>Discrepancy reason</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => {
                        const iid = String(item.id);
                        const entry = recvMap[iid] ?? {
                          usable: '0',
                          damaged: '0',
                          missing: '0',
                          reason: '',
                        };
                        return (
                          <tr key={iid}>
                            <td>{String(item.ingredient_name)}</td>
                            <td className="num-cell">{String(item.shipped_quantity)}</td>
                            <td className="num-cell">{String(item.accounted_quantity ?? 0)}</td>
                            {isReceiving && (
                              <>
                                <td>
                                  <input
                                    aria-label={`Usable ${String(item.ingredient_name)}`}
                                    inputMode="decimal"
                                    style={{ maxWidth: 80 }}
                                    value={entry.usable}
                                    onChange={(e) =>
                                      setRecvMap({
                                        ...recvMap,
                                        [iid]: { ...entry, usable: e.target.value },
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    aria-label={`Damaged ${String(item.ingredient_name)}`}
                                    inputMode="decimal"
                                    style={{ maxWidth: 80 }}
                                    value={entry.damaged}
                                    onChange={(e) =>
                                      setRecvMap({
                                        ...recvMap,
                                        [iid]: { ...entry, damaged: e.target.value },
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    aria-label={`Missing ${String(item.ingredient_name)}`}
                                    inputMode="decimal"
                                    style={{ maxWidth: 80 }}
                                    value={entry.missing}
                                    onChange={(e) =>
                                      setRecvMap({
                                        ...recvMap,
                                        [iid]: { ...entry, missing: e.target.value },
                                      })
                                    }
                                  />
                                </td>
                                <td>
                                  <input
                                    aria-label={`Discrepancy reason ${String(item.ingredient_name)}`}
                                    style={{ maxWidth: 160 }}
                                    value={entry.reason}
                                    onChange={(e) =>
                                      setRecvMap({
                                        ...recvMap,
                                        [iid]: { ...entry, reason: e.target.value },
                                      })
                                    }
                                  />
                                </td>
                              </>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {isReceiving && (
                  <div className="form-actions" style={{ marginTop: 10 }}>
                    <button type="button" disabled={busy} onClick={() => void submitReceive(trf)}>
                      {busy ? 'Receiving…' : 'Confirm receipt'}
                    </button>
                  </div>
                )}

                {discs.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <strong style={{ fontSize: 12 }}>Discrepancies</strong>
                    <div className="area-table">
                      <table>
                        <thead>
                          <tr>
                            <th>Type</th>
                            <th className="num-cell">Qty</th>
                            <th className="num-cell">Est. cost</th>
                            <th>Status</th>
                            <th>Resolution</th>
                            {canResolve && <th>Action</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {discs.map((d) => (
                            <tr key={String(d.id)}>
                              <td>{String(d.discrepancy_type)}</td>
                              <td className="num-cell">{String(d.quantity)}</td>
                              <td className="num-cell">
                                {formatMinor(d.estimated_cost_minor, currency)}
                              </td>
                              <td>
                                <span
                                  className={
                                    d.status === 'resolved'
                                      ? 'status-pill ok'
                                      : 'status-pill danger'
                                  }
                                >
                                  {String(d.status)}
                                </span>
                              </td>
                              <td>{String(d.resolution_notes ?? '—')}</td>
                              {canResolve && (
                                <td>
                                  {d.status === 'open' ? (
                                    <button
                                      type="button"
                                      className="secondary"
                                      disabled={busy}
                                      onClick={() => void resolveDiscrepancy(trf, d)}
                                    >
                                      Resolve
                                    </button>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </main>
  );
}
