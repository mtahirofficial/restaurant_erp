'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useUrlTab } from './use-url-tab';
import {
  formatMinor,
  workspaceRequest,
  WorkspaceRequestError,
  type WorkspaceRow,
} from './workspace-data';

type InventoryTab = 'balances' | 'adjustments' | 'wastage' | 'counts' | 'conversions';
const INVENTORY_TABS: readonly InventoryTab[] = [
  'balances',
  'adjustments',
  'wastage',
  'counts',
  'conversions',
];

function newOpId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusClass(status: string) {
  if (status === 'finalized') return 'status-pill ok';
  if (status === 'in_progress') return 'status-pill warn';
  return 'status-pill';
}

export function InventoryOpsPanel({
  access,
  currency,
  balanceRows,
  units: initialUnits,
  children,
  onBalanceChanged,
}: {
  access: string[];
  currency: string;
  balanceRows: WorkspaceRow[];
  units: WorkspaceRow[];
  children: React.ReactNode;
  onBalanceChanged: () => void;
}) {
  const [tab, setTab] = useUrlTab<InventoryTab>('tab', INVENTORY_TABS, 'balances');
  const [locations, setLocations] = useState<WorkspaceRow[]>([]);
  const [ingredients, setIngredients] = useState<WorkspaceRow[]>([]);
  const [units, setUnits] = useState<WorkspaceRow[]>(initialUnits);
  const [adjustments, setAdjustments] = useState<WorkspaceRow[]>([]);
  const [wastage, setWastage] = useState<WorkspaceRow[]>([]);
  const [counts, setCounts] = useState<WorkspaceRow[]>([]);
  const [conversions, setConversions] = useState<WorkspaceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncStale, setSyncStale] = useState(false);

  // Stable operation IDs prevent duplicate writes on double-clicks/retries.
  const adjOpRef = useRef(newOpId());
  const wstOpRef = useRef(newOpId());
  const cntOpRef = useRef(newOpId());

  // Controlled form state (preserved across background sync updates).
  const [adjForm, setAdjForm] = useState({
    locationId: '',
    ingredientId: '',
    direction: 'increase' as 'increase' | 'decrease',
    quantity: '',
    unitCostPaisa: '',
    reason: 'correction',
    notes: '',
  });
  const [wstForm, setWstForm] = useState({
    locationId: '',
    ingredientId: '',
    quantity: '',
    reason: 'spoilage',
    notes: '',
  });
  const [cntLocation, setCntLocation] = useState('');
  const [activeCountId, setActiveCountId] = useState<string | null>(null);
  const [countedMap, setCountedMap] = useState<Record<string, string>>({});
  const [convForm, setConvForm] = useState({
    fromUnitId: '',
    toUnitId: '',
    factor: '',
  });

  const canAdjust = access.includes('stock.adjust');
  const canWaste = access.includes('stock.wastage.create');
  const canCountCreate = access.includes('stock.count.create');
  const canCountFinalize = access.includes('stock.count.finalize');
  const canEditConv = access.includes('ingredients.update');

  const loadRefs = useCallback(async () => {
    const [locRes, unitRes] = await Promise.all([
      workspaceRequest('management/inventory/locations'),
      workspaceRequest('management/units'),
    ]);
    const locs = (locRes.locations ?? []) as WorkspaceRow[];
    setLocations(locs);
    setUnits((unitRes.units ?? []) as WorkspaceRow[]);
    if (locs.length === 1) {
      const only = String(locs[0]!.id);
      setAdjForm((f) => (f.locationId ? f : { ...f, locationId: only }));
      setWstForm((f) => (f.locationId ? f : { ...f, locationId: only }));
      setCntLocation((v) => v || only);
    }
    // Derive unique ingredient list from balanceRows fallback or recipes/catalog
    const seen = new Map<string, WorkspaceRow>();
    for (const r of balanceRows) {
      const id = String(r.id ?? '');
      if (id && !seen.has(id)) {
        seen.set(id, { id, name: r.name, code: r.code, unit: r.unit });
      }
    }
    if (access.includes('recipes.view')) {
      const recRes = await workspaceRequest('management/recipes').catch(() => null);
      for (const ing of (recRes?.ingredients ?? []) as WorkspaceRow[]) {
        const id = String(ing.id ?? '');
        if (id && !seen.has(id)) {
          seen.set(id, { id, name: ing.name, code: '', unit: ing.unit_name });
        }
      }
    }
    setIngredients([...seen.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))));
  }, [access, balanceRows]);

  const loadTabData = useCallback(
    async (target: InventoryTab) => {
      if (target === 'balances') return;
      setLoading(true);
      setError('');
      try {
        if (locations.length === 0 || units.length === 0) {
          await loadRefs();
        }
        if (target === 'adjustments') {
          const res = await workspaceRequest('management/inventory/adjustments');
          setAdjustments((res.adjustments ?? []) as WorkspaceRow[]);
        } else if (target === 'wastage') {
          const res = await workspaceRequest('management/inventory/wastage');
          setWastage((res.wastage ?? []) as WorkspaceRow[]);
        } else if (target === 'counts') {
          const res = await workspaceRequest('management/inventory/counts');
          setCounts((res.counts ?? []) as WorkspaceRow[]);
        } else if (target === 'conversions') {
          const res = await workspaceRequest('management/unit-conversions');
          setConversions((res.conversions ?? []) as WorkspaceRow[]);
        }
        setSyncStale(false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Could not load inventory data.');
      } finally {
        setLoading(false);
      }
    },
    [loadRefs, locations.length, units.length],
  );

  useEffect(() => {
    void loadTabData(tab);
  }, [loadTabData, tab]);

  useEffect(() => {
    const onSynced = () => {
      if (tab === 'balances') return;
      const dirty =
        (tab === 'adjustments' && Boolean(adjForm.quantity || adjForm.notes)) ||
        (tab === 'wastage' && Boolean(wstForm.quantity || wstForm.notes)) ||
        (tab === 'counts' && Boolean(activeCountId)) ||
        (tab === 'conversions' && Boolean(convForm.factor));
      if (dirty) {
        setSyncStale(true);
      } else {
        void loadTabData(tab);
      }
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [
    activeCountId,
    adjForm.notes,
    adjForm.quantity,
    convForm.factor,
    loadTabData,
    tab,
    wstForm.notes,
    wstForm.quantity,
  ]);

  async function submitAdjustment(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!adjForm.locationId || !adjForm.ingredientId || !adjForm.quantity) {
      setError('Select a location, ingredient, and positive quantity.');
      return;
    }
    if (adjForm.direction === 'increase' && !adjForm.unitCostPaisa) {
      setError('Enter unit cost (in minor units / paisa per base unit) for stock increases.');
      return;
    }
    if (
      !window.confirm(
        `Confirm ${adjForm.direction} adjustment of ${adjForm.quantity} unit(s)? Stock movements are append-only.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/inventory/adjustments', 'POST', {
        operationId: adjOpRef.current,
        locationId: adjForm.locationId,
        ingredientId: adjForm.ingredientId,
        direction: adjForm.direction,
        quantity: adjForm.quantity.trim(),
        ...(adjForm.direction === 'increase'
          ? { unitCostPaisa: adjForm.unitCostPaisa.trim() }
          : {}),
        reason: adjForm.reason.trim(),
        notes: adjForm.notes.trim(),
      });
      adjOpRef.current = newOpId();
      setAdjForm((f) => ({ ...f, quantity: '', unitCostPaisa: '', notes: '' }));
      setNotice(
        res.alreadyApplied
          ? 'Adjustment was already recorded (duplicate prevented).'
          : `Adjustment saved (${String(res.quantityDelta)}).`,
      );
      await loadTabData('adjustments');
      onBalanceChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Adjustment failed.');
    } finally {
      setBusy(false);
    }
  }

  async function submitWastage(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (
      !window.confirm(
        `Confirm wastage deduction of ${wstForm.quantity} unit(s)? This reduces stock at current WAC.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/inventory/wastage', 'POST', {
        operationId: wstOpRef.current,
        locationId: wstForm.locationId,
        ingredientId: wstForm.ingredientId,
        quantity: wstForm.quantity.trim(),
        reason: wstForm.reason.trim(),
        notes: wstForm.notes.trim(),
      });
      wstOpRef.current = newOpId();
      setWstForm((f) => ({ ...f, quantity: '', notes: '' }));
      setNotice(
        res.alreadyApplied
          ? 'Wastage was already recorded (duplicate prevented).'
          : `Wastage saved (${String(res.quantity)}). Value: ${formatMinor(res.wastageValueMinor, currency)}.`,
      );
      await loadTabData('wastage');
      onBalanceChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Wastage failed.');
    } finally {
      setBusy(false);
    }
  }

  async function startCount(e: FormEvent) {
    e.preventDefault();
    if (busy || !cntLocation) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/inventory/counts', 'POST', {
        countId: cntOpRef.current,
        locationId: cntLocation,
      });
      cntOpRef.current = newOpId();
      setNotice(
        res.alreadyCreated
          ? 'Stock count was already started.'
          : `Started stock count ${String(res.countNumber)}.`,
      );
      await loadTabData('counts');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not start stock count.');
    } finally {
      setBusy(false);
    }
  }

  async function finalizeCount(count: WorkspaceRow) {
    if (busy) return;
    const items = (count.items ?? []) as WorkspaceRow[];
    const payload = items.map((item) => ({
      ingredientId: String(item.ingredient_id),
      countedQuantity: (countedMap[String(item.id)] ?? String(item.expected_quantity)).trim(),
    }));
    if (
      !window.confirm(
        `Finalize stock count ${String(count.count_number)}? Non-zero variances will post append-only stock adjustments.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest(
        `management/inventory/counts/${encodeURIComponent(String(count.id))}/finalize`,
        'POST',
        { items: payload },
      );
      setActiveCountId(null);
      setCountedMap({});
      setNotice(
        res.alreadyFinalized
          ? 'Stock count was already finalized.'
          : `Count ${String(res.countNumber)} finalized (${String(res.adjustmentsCreated)} adjustment(s) posted).`,
      );
      await loadTabData('counts');
      onBalanceChanged();
    } catch (cause) {
      if (cause instanceof WorkspaceRequestError && cause.code === 'INVENTORY_CHANGED') {
        await loadTabData('counts');
        setError(
          'Stock changed while this count was open. Data has been refreshed—review current stock and start a new count before retrying.',
        );
      } else {
        setError(cause instanceof Error ? cause.message : 'Could not finalize stock count.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitConversion(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/unit-conversions', 'POST', {
        fromUnitId: convForm.fromUnitId,
        toUnitId: convForm.toUnitId,
        factor: convForm.factor.trim(),
      });
      setConvForm((f) => ({ ...f, factor: '' }));
      setNotice(res.created ? 'Unit conversion created.' : 'Unit conversion updated.');
      await loadTabData('conversions');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save unit conversion.');
    } finally {
      setBusy(false);
    }
  }

  const tabs: Array<{ id: InventoryTab; label: string }> = [
    { id: 'balances', label: 'Stock balances' },
    { id: 'adjustments', label: 'Adjustments' },
    { id: 'wastage', label: 'Wastage' },
    { id: 'counts', label: 'Stock counts' },
    { id: 'conversions', label: 'Unit conversions' },
  ];

  return (
    <>
      <div className="subtab-bar" role="tablist" aria-label="Inventory sections">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="subtab"
            aria-selected={tab === t.id}
            onClick={() => {
              setTab(t.id);
              setError('');
              setNotice('');
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      {syncStale && tab !== 'balances' && (
        <p className="sync-notice" role="status">
          Cloud stock data updated in the background. Unsaved input is preserved.{' '}
          <button
            type="button"
            className="secondary"
            onClick={() => void loadTabData(tab)}
            disabled={loading}
          >
            Reload tab
          </button>
        </p>
      )}
      {notice && (
        <p className="form-success" role="status">
          {notice}
        </p>
      )}
      {error && tab !== 'balances' && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      {tab === 'balances' && children}

      {tab === 'adjustments' && (
        <div>
          <div className="ops-section-head">
            <h2>Stock adjustments</h2>
            <button
              type="button"
              className="secondary"
              onClick={() => void loadTabData('adjustments')}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
          {canAdjust ? (
            <form className="area-form" onSubmit={(e) => void submitAdjustment(e)}>
              <label>
                Location
                <select
                  required
                  value={adjForm.locationId}
                  onChange={(e) => setAdjForm({ ...adjForm, locationId: e.target.value })}
                >
                  <option value="" disabled>
                    Select location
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
                  value={adjForm.ingredientId}
                  onChange={(e) => setAdjForm({ ...adjForm, ingredientId: e.target.value })}
                >
                  <option value="" disabled>
                    Select ingredient
                  </option>
                  {ingredients.map((ing) => (
                    <option key={String(ing.id)} value={String(ing.id)}>
                      {String(ing.name)}
                      {ing.unit ? ` (${String(ing.unit)})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Direction
                <select
                  value={adjForm.direction}
                  onChange={(e) =>
                    setAdjForm({
                      ...adjForm,
                      direction: e.target.value as 'increase' | 'decrease',
                    })
                  }
                >
                  <option value="increase">Increase (+)</option>
                  <option value="decrease">Decrease (−)</option>
                </select>
              </label>
              <label>
                Quantity
                <input
                  required
                  inputMode="decimal"
                  placeholder="0.000"
                  value={adjForm.quantity}
                  onChange={(e) => setAdjForm({ ...adjForm, quantity: e.target.value })}
                />
              </label>
              {adjForm.direction === 'increase' && (
                <label>
                  Unit cost (paisa / minor)
                  <input
                    required
                    inputMode="decimal"
                    placeholder="e.g. 20000"
                    value={adjForm.unitCostPaisa}
                    onChange={(e) => setAdjForm({ ...adjForm, unitCostPaisa: e.target.value })}
                  />
                </label>
              )}
              <label>
                Reason
                <select
                  value={adjForm.reason}
                  onChange={(e) => setAdjForm({ ...adjForm, reason: e.target.value })}
                >
                  <option value="correction">Correction</option>
                  <option value="opening_balance">Opening balance</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <label className="form-wide">
                Notes
                <input
                  maxLength={2000}
                  value={adjForm.notes}
                  onChange={(e) => setAdjForm({ ...adjForm, notes: e.target.value })}
                />
              </label>
              <div className="form-actions form-wide">
                <button disabled={busy}>{busy ? 'Saving…' : 'Post adjustment'}</button>
              </div>
            </form>
          ) : (
            <p className="ops-meta">
              Posting adjustments requires the <code>stock.adjust</code> permission.
            </p>
          )}
          {loading ? (
            <p>Loading adjustments…</p>
          ) : !adjustments.length ? (
            <p className="empty-state">No stock adjustments recorded yet.</p>
          ) : (
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Location</th>
                    <th>Ingredient</th>
                    <th>Delta</th>
                    <th>Unit cost</th>
                    <th>Reason</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {adjustments.map((r) => (
                    <tr key={`${String(r.id)}-${String(r.ingredient_id ?? '')}`}>
                      <td>{String(r.adjustment_number)}</td>
                      <td>{String(r.location_name)}</td>
                      <td>{String(r.ingredient_name ?? '—')}</td>
                      <td className="num-cell">{String(r.quantity_delta ?? '—')}</td>
                      <td className="num-cell">{String(r.unit_cost_paisa ?? '—')}</td>
                      <td>{String(r.reason)}</td>
                      <td>{new Date(String(r.created_at)).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'wastage' && (
        <div>
          <div className="ops-section-head">
            <h2>Stock wastage</h2>
            <button
              type="button"
              className="secondary"
              onClick={() => void loadTabData('wastage')}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
          {canWaste ? (
            <form className="area-form" onSubmit={(e) => void submitWastage(e)}>
              <label>
                Location
                <select
                  required
                  value={wstForm.locationId}
                  onChange={(e) => setWstForm({ ...wstForm, locationId: e.target.value })}
                >
                  <option value="" disabled>
                    Select location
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
                  value={wstForm.ingredientId}
                  onChange={(e) => setWstForm({ ...wstForm, ingredientId: e.target.value })}
                >
                  <option value="" disabled>
                    Select ingredient
                  </option>
                  {ingredients.map((ing) => (
                    <option key={String(ing.id)} value={String(ing.id)}>
                      {String(ing.name)}
                      {ing.unit ? ` (${String(ing.unit)})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Quantity
                <input
                  required
                  inputMode="decimal"
                  placeholder="0.000"
                  value={wstForm.quantity}
                  onChange={(e) => setWstForm({ ...wstForm, quantity: e.target.value })}
                />
              </label>
              <label>
                Reason
                <input
                  required
                  maxLength={191}
                  value={wstForm.reason}
                  onChange={(e) => setWstForm({ ...wstForm, reason: e.target.value })}
                />
              </label>
              <label className="form-wide">
                Notes
                <input
                  maxLength={2000}
                  value={wstForm.notes}
                  onChange={(e) => setWstForm({ ...wstForm, notes: e.target.value })}
                />
              </label>
              <div className="form-actions form-wide">
                <button disabled={busy}>{busy ? 'Saving…' : 'Record wastage'}</button>
              </div>
            </form>
          ) : (
            <p className="ops-meta">
              Recording wastage requires the <code>stock.wastage.create</code> permission.
            </p>
          )}
          {loading ? (
            <p>Loading wastage…</p>
          ) : !wastage.length ? (
            <p className="empty-state">No wastage records found.</p>
          ) : (
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>Number</th>
                    <th>Location</th>
                    <th>Ingredient</th>
                    <th>Quantity</th>
                    <th>Unit cost</th>
                    <th>Reason</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {wastage.map((r) => (
                    <tr key={`${String(r.id)}-${String(r.ingredient_id ?? '')}`}>
                      <td>{String(r.wastage_number)}</td>
                      <td>{String(r.location_name)}</td>
                      <td>{String(r.ingredient_name ?? '—')}</td>
                      <td className="num-cell">{String(r.quantity ?? '—')}</td>
                      <td className="num-cell">{String(r.unit_cost_paisa ?? '—')}</td>
                      <td>{String(r.reason)}</td>
                      <td>{new Date(String(r.created_at)).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'counts' && (
        <div>
          <div className="ops-section-head">
            <h2>Physical stock counts</h2>
            <button
              type="button"
              className="secondary"
              onClick={() => void loadTabData('counts')}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
          {canCountCreate && (
            <form className="area-form" onSubmit={(e) => void startCount(e)}>
              <label>
                Location
                <select
                  required
                  value={cntLocation}
                  onChange={(e) => setCntLocation(e.target.value)}
                >
                  <option value="" disabled>
                    Select location
                  </option>
                  {locations.map((loc) => (
                    <option key={String(loc.id)} value={String(loc.id)}>
                      {String(loc.name)} ({String(loc.location_type)})
                    </option>
                  ))}
                </select>
              </label>
              <div className="form-actions">
                <button disabled={busy || !cntLocation}>
                  {busy ? 'Starting…' : 'Start stock count'}
                </button>
              </div>
            </form>
          )}
          {loading ? (
            <p>Loading stock counts…</p>
          ) : !counts.length ? (
            <p className="empty-state">No physical stock counts recorded yet.</p>
          ) : (
            counts.map((c) => {
              const cid = String(c.id);
              const items = (c.items ?? []) as WorkspaceRow[];
              const open = activeCountId === cid;
              const isDraft = String(c.status) === 'in_progress';
              return (
                <div className="ops-card" key={cid}>
                  <div className="ops-card-head">
                    <div>
                      <strong>{String(c.count_number)}</strong>{' '}
                      <span className={statusClass(String(c.status))}>
                        {String(c.status).replace(/_/g, ' ')}
                      </span>
                      <div className="ops-meta">
                        {String(c.location_name)} · Started{' '}
                        {new Date(String(c.started_at)).toLocaleString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        if (open) {
                          setActiveCountId(null);
                        } else {
                          const next: Record<string, string> = {};
                          for (const item of items) {
                            next[String(item.id)] = String(
                              item.counted_quantity ?? item.expected_quantity,
                            );
                          }
                          setCountedMap(next);
                          setActiveCountId(cid);
                        }
                      }}
                    >
                      {open ? 'Hide items' : isDraft && canCountFinalize ? 'Enter counts' : 'View'}
                    </button>
                  </div>
                  {open && (
                    <div className="area-table">
                      <table>
                        <thead>
                          <tr>
                            <th>Ingredient</th>
                            <th>Unit</th>
                            <th>Expected</th>
                            <th>Counted</th>
                            <th>Variance</th>
                          </tr>
                        </thead>
                        <tbody>
                          {items.map((item) => {
                            const iid = String(item.id);
                            const expected = Number(item.expected_quantity ?? 0);
                            const val =
                              countedMap[iid] ??
                              String(item.counted_quantity ?? item.expected_quantity);
                            const num = Number(val);
                            const diff = Number.isFinite(num) ? num - expected : NaN;
                            return (
                              <tr key={iid}>
                                <td>{String(item.ingredient_name)}</td>
                                <td>{String(item.unit_code)}</td>
                                <td className="num-cell">{String(item.expected_quantity)}</td>
                                <td>
                                  {isDraft && canCountFinalize ? (
                                    <input
                                      aria-label={`Counted quantity for ${String(item.ingredient_name)}`}
                                      inputMode="decimal"
                                      value={val}
                                      onChange={(e) =>
                                        setCountedMap({ ...countedMap, [iid]: e.target.value })
                                      }
                                      style={{ maxWidth: 120 }}
                                    />
                                  ) : (
                                    String(item.counted_quantity ?? '—')
                                  )}
                                </td>
                                <td className="num-cell">
                                  {Number.isFinite(diff) ? diff.toFixed(3) : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      {isDraft && canCountFinalize && (
                        <div className="form-actions" style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void finalizeCount(c)}
                          >
                            {busy ? 'Finalizing…' : 'Finalize count'}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'conversions' && (
        <div>
          <div className="ops-section-head">
            <h2>Unit conversions</h2>
            <button
              type="button"
              className="secondary"
              onClick={() => void loadTabData('conversions')}
              disabled={loading}
            >
              Refresh
            </button>
          </div>
          {canEditConv ? (
            <form className="area-form" onSubmit={(e) => void submitConversion(e)}>
              <label>
                From unit
                <select
                  required
                  value={convForm.fromUnitId}
                  onChange={(e) => setConvForm({ ...convForm, fromUnitId: e.target.value })}
                >
                  <option value="" disabled>
                    Select unit
                  </option>
                  {units.map((u) => (
                    <option key={String(u.id)} value={String(u.id)}>
                      {String(u.name)} ({String(u.code)} · {String(u.dimension)})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                To unit
                <select
                  required
                  value={convForm.toUnitId}
                  onChange={(e) => setConvForm({ ...convForm, toUnitId: e.target.value })}
                >
                  <option value="" disabled>
                    Select unit
                  </option>
                  {units.map((u) => (
                    <option key={String(u.id)} value={String(u.id)}>
                      {String(u.name)} ({String(u.code)} · {String(u.dimension)})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Factor (1 from = X to)
                <input
                  required
                  inputMode="decimal"
                  placeholder="e.g. 0.001"
                  value={convForm.factor}
                  onChange={(e) => setConvForm({ ...convForm, factor: e.target.value })}
                />
              </label>
              <div className="form-actions">
                <button disabled={busy}>{busy ? 'Saving…' : 'Save conversion'}</button>
              </div>
            </form>
          ) : (
            <p className="ops-meta">
              Editing conversions requires the <code>ingredients.update</code> permission.
            </p>
          )}
          {loading ? (
            <p>Loading unit conversions…</p>
          ) : !conversions.length ? (
            <p className="empty-state">No unit conversions configured yet.</p>
          ) : (
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>From</th>
                    <th>To</th>
                    <th>Dimension</th>
                    <th>Factor</th>
                    <th>Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {conversions.map((c) => (
                    <tr key={String(c.id)}>
                      <td>
                        {String(c.from_name)} ({String(c.from_code)})
                      </td>
                      <td>
                        {String(c.to_name)} ({String(c.to_code)})
                      </td>
                      <td>{String(c.dimension)}</td>
                      <td className="num-cell">{String(c.factor)}</td>
                      <td>{new Date(String(c.updated_at)).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </>
  );
}
