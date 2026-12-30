import React from 'react';
import {
  formatScaledDecimal,
  matchesInventoryUnit,
  parseScaledDecimal,
  STANDARD_INVENTORY_UNITS,
} from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';
import { initializeLocalDatabase } from '../database';
import { getPairedDeviceId } from '../device-config';
import { createRecordId } from './runtime-id';
import { PurchasingPanel } from './PurchasingPanel';
import { StockTransfersPanel } from './StockTransfersPanel';
import {
  createCount,
  createStockIngredient,
  finalizeCount,
  formatQuantity,
  loadInventory,
  recordInventoryOperation,
  saveCountLine,
  saveIngredient,
  saveUnitConversion,
  setIngredientActive,
} from './inventory-repository';

type Data = Awaited<ReturnType<typeof loadInventory>>;
interface RecipeRow {
  id: string;
  version: number;
  status: string;
  effective_at: string;
  variant_name: string;
  product_name: string;
  cost_minor: number;
  selling_price_minor: number;
  gross_profit_minor: number;
}
interface ProductRow {
  id: string;
  name: string;
  product: string;
}
interface RecipeIngredientRow {
  id: string;
  name: string;
  base_unit_id: string;
  unit_name: string;
}
export function InventoryApp({
  grant,
  accessToken,
}: {
  grant: OfflineGrant;
  accessToken: string | null;
}) {
  const [data, setData] = React.useState<Data | null>(null),
    [error, setError] = React.useState(''),
    [notice, setNotice] = React.useState(''),
    [busy, setBusy] = React.useState(false);
  const [locationId, setLocationId] = React.useState(''),
    [query, setQuery] = React.useState(''),
    [tab, setTab] = React.useState<
      'stock' | 'ingredients' | 'recipes' | 'counts' | 'ledger' | 'purchasing' | 'transfers'
    >('stock');
  const [ingredientOpen, setIngredientOpen] = React.useState(false),
    [operation, setOperation] = React.useState<'adjustment' | 'wastage' | null>(null),
    [countId, setCountId] = React.useState('');
  const [form, setForm] = React.useState<{
    id?: string;
    code: string;
    name: string;
    description: string;
    unitId: string;
    purchaseUnitId: string;
    conversionFactor: string;
    minimum: string;
    reorder: string;
  }>({
    code: '',
    name: '',
    description: '',
    unitId: '',
    purchaseUnitId: '',
    conversionFactor: '',
    minimum: '',
    reorder: '',
  });
  const [op, setOp] = React.useState({
    ingredientId: '',
    quantity: '',
    unitCost: '',
    direction: 'increase' as 'increase' | 'decrease',
    reason: 'correction',
    notes: '',
  });
  const reload = React.useCallback(
    async (location?: string) => {
      try {
        setError('');
        const next = await loadInventory(grant, location || locationId || undefined, accessToken);
        setData(next);
        setLocationId(next.locationId);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Inventory could not be loaded.');
      }
    },
    [accessToken, grant, locationId],
  );
  React.useEffect(() => {
    void reload();
  }, []);
  React.useEffect(() => {
    const onSynced = () => {
      if (ingredientOpen || operation) return;
      void reload();
    };
    window.addEventListener('desktop-sync-applied', onSynced);
    return () => window.removeEventListener('desktop-sync-applied', onSynced);
  }, [ingredientOpen, operation, reload]);
  React.useEffect(() => {
    if (data?.dataSource !== 'cloud') return;
    const timer = window.setInterval(() => {
      if (navigator.onLine) void reload();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [data?.dataSource, reload]);
  async function act(fn: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setNotice(message);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Inventory operation failed.');
    } finally {
      setBusy(false);
    }
  }
  const rows =
    data?.ingredients.filter((x) =>
      `${x.name} ${x.code}`.toLowerCase().includes(query.toLowerCase()),
    ) ?? [];
  const cloudMode = data?.dataSource === 'cloud';
  const stockRows = data?.ingredients ?? [];
  const stockValue = stockRows.reduce((a, x) => a + BigInt(x.inventory_value_minor), 0n);
  const low = stockRows.filter((x) => x.is_active && x.quantity_scaled <= x.reorder_level_scaled),
    out = stockRows.filter((x) => x.is_active && x.quantity_scaled === 0);
  const money = (value: bigint) => {
    const neg = value < 0n ? '-' : '';
    value = value < 0n ? -value : value;
    return `PKR ${neg}${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
  };
  if (ingredientOpen) {
    return (
      <div className="inventory-app">
        <header className="inventory-header">
          <div>
            <span className="eyebrow">INVENTORY</span>
            <h1>Ingredient details</h1>
          </div>
        </header>
        <section className="inventory-panel inventory-entry-page">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                if (form.purchaseUnitId && form.purchaseUnitId !== form.unitId) {
                  if (!form.conversionFactor)
                    throw new Error('Enter the purchase unit conversion into the base unit.');
                  await saveUnitConversion(
                    grant,
                    form.purchaseUnitId,
                    form.unitId,
                    form.conversionFactor,
                  );
                }
                await saveIngredient(grant, { ...form });
              }, 'Ingredient saved locally.');
              setIngredientOpen(false);
            }}
          >
            <h2>{form.id ? 'Edit ingredient' : 'New ingredient'}</h2>
            <label>
              SKU/code
              <input
                required
                value={form.code}
                onChange={(e) => setForm({ ...form, code: e.target.value })}
              />
            </label>
            <label>
              Name
              <input
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label>
              Description
              <input
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </label>
            <label>
              Base unit
              <select
                required
                value={form.unitId}
                onChange={(e) => setForm({ ...form, unitId: e.target.value })}
              >
                {data?.units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} ({u.code})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Purchase unit (optional)
              <select
                value={form.purchaseUnitId}
                onChange={(e) => setForm({ ...form, purchaseUnitId: e.target.value })}
              >
                <option value="">Same as base</option>
                {data?.units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
            {form.purchaseUnitId && form.purchaseUnitId !== form.unitId && (
              <label>
                Purchase unit to base unit factor
                <input
                  required
                  inputMode="decimal"
                  placeholder="Example: 1000 for kg → g"
                  value={form.conversionFactor}
                  onChange={(e) => setForm({ ...form, conversionFactor: e.target.value })}
                />
              </label>
            )}
            <div className="inventory-two-fields">
              <label>
                Minimum stock
                <input
                  inputMode="decimal"
                  value={form.minimum}
                  onChange={(e) => setForm({ ...form, minimum: e.target.value })}
                />
              </label>
              <label>
                Reorder level
                <input
                  inputMode="decimal"
                  value={form.reorder}
                  onChange={(e) => setForm({ ...form, reorder: e.target.value })}
                />
              </label>
            </div>
            <div className="inventory-actions">
              <button type="button" onClick={() => setIngredientOpen(false)}>
                Cancel
              </button>
              <button className="button-primary" disabled={busy}>
                Save ingredient
              </button>
            </div>
          </form>
        </section>
      </div>
    );
  }
  if (operation === 'adjustment' && data) {
    return (
      <StockAdjustmentPage
        data={data}
        grant={grant}
        accessToken={accessToken}
        locationId={locationId}
        initial={op}
        onBack={() => setOperation(null)}
        onSaved={async () => {
          setOperation(null);
          setNotice('Stock adjustment saved.');
          await reload();
        }}
      />
    );
  }
  return (
    <div className="inventory-app">
      <header className="inventory-header">
        <div>
          <h1>Inventory management</h1>
        </div>
        <div className="inventory-header-actions">
          {data && (
            <label>
              <select
                aria-label="Stock location"
                value={locationId}
                onChange={(e) => {
                  setLocationId(e.target.value);
                  void reload(e.target.value);
                }}
              >
                {data.locations.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name} · {x.location_type}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </header>
      {error && (
        <div className="inventory-alert error-banner" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="inventory-alert notice-banner">{notice}</div>}
      {!data ? (
        <div className="inventory-empty">
          {error ? 'Inventory data is unavailable for this session.' : 'Loading stock balances…'}
        </div>
      ) : (
        <>
          {tab !== 'stock' && tab !== 'ingredients' && tab !== 'ledger' && (
            <div className="inventory-filterbar">
              {
                <label className="inventory-search">
                  Search
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Ingredient or SKU"
                  />
                </label>
              }
              <button onClick={() => void reload()}>Refresh</button>
            </div>
          )}
          <nav className="inventory-tabs">
            {(cloudMode
              ? (['stock', 'ingredients', 'ledger'] as const)
              : ([
                  'stock',
                  'ingredients',
                  'recipes',
                  'counts',
                  'ledger',
                  ...(grant.permissions.includes('purchases.view') ? ['purchasing' as const] : []),
                  ...(grant.permissions.includes('transfers.view') ? ['transfers' as const] : []),
                ] as const)
            ).map((x) => (
              <button
                key={x}
                className={tab === x ? 'selected' : ''}
                onClick={() => {
                  setTab(x);
                  setQuery('');
                }}
              >
                {x === 'purchasing'
                  ? 'Purchasing'
                  : x === 'stock'
                    ? 'Stock overview'
                    : x === 'ledger'
                      ? 'Movement ledger'
                      : x === 'transfers'
                        ? 'Transfers'
                        : x[0]!.toUpperCase() + x.slice(1)}
              </button>
            ))}
          </nav>
          <div className="inventory-metrics">
            <article>
              <small>Ingredients</small>
              <strong>{data.ingredients.length}</strong>
            </article>
            <article>
              <small>Stock value</small>
              <strong>
                {grant.permissions.includes('inventory.cost.view')
                  ? money(stockValue)
                  : 'Restricted'}
              </strong>
            </article>
            <article>
              <small>Low stock</small>
              <strong>{low.length}</strong>
            </article>
            <article>
              <small>Out of stock</small>
              <strong>{out.length}</strong>
            </article>
          </div>
          {tab === 'stock' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Stock overview</h2>
                </div>
                <div className="inventory-heading-actions">
                  <label className="inventory-table-search">
                    <span className="sr-only">Search inventory</span>
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search ingredient or SKU"
                    />
                  </label>
                  <button className="button button-secondary" onClick={() => void reload()}>
                    Refresh
                  </button>
                  {grant.permissions.includes('stock.adjust') && (
                    <button
                      className="button button-primary"
                      disabled={busy}
                      onClick={() => {
                        setOperation('adjustment');
                        setOp({
                          ingredientId: '',
                          quantity: '',
                          unitCost: '',
                          direction: 'increase',
                          reason: 'other',
                          notes: '',
                        });
                      }}
                    >
                      + Add stock
                    </button>
                  )}
                </div>
              </div>
              <InventoryTable
                rows={rows}
                canCost={grant.permissions.includes('inventory.cost.view')}
                money={money}
              />
            </section>
          )}
          {tab === 'ingredients' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Ingredients</h2>
                </div>
                <div className="inventory-heading-actions">
                  <label className="inventory-table-search">
                    <span className="sr-only">Search ingredients</span>
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search ingredient or SKU"
                    />
                  </label>
                  <button className="button button-secondary" onClick={() => void reload()}>
                    Refresh
                  </button>
                  {!cloudMode && grant.permissions.includes('ingredients.create') && (
                    <button
                      className="button button-primary"
                      onClick={() => {
                        setForm({
                          code: '',
                          name: '',
                          description: '',
                          unitId: data.units[0]?.id ?? '',
                          purchaseUnitId: '',
                          conversionFactor: '',
                          minimum: '',
                          reorder: '',
                        });
                        setIngredientOpen(true);
                      }}
                    >
                      + Add ingredient
                    </button>
                  )}
                </div>
              </div>
              <InventoryTable
                rows={rows}
                mode="ingredients"
                units={data.units}
                canCost={grant.permissions.includes('inventory.cost.view')}
                money={money}
                onEdit={
                  !cloudMode && grant.permissions.includes('ingredients.update')
                    ? (row) => {
                        setForm({
                          id: row.id,
                          code: row.code,
                          name: row.name,
                          description: row.description ?? '',
                          unitId: row.base_unit_id,
                          purchaseUnitId: row.purchase_unit_id ?? '',
                          conversionFactor: '',
                          minimum: formatQuantity(row.minimum_stock_scaled),
                          reorder: formatQuantity(row.reorder_level_scaled),
                        });
                        setIngredientOpen(true);
                      }
                    : undefined
                }
                onDeactivate={
                  !cloudMode && grant.permissions.includes('ingredients.delete')
                    ? (row) =>
                        void act(
                          () => setIngredientActive(grant, row.id, row.is_active === 0),
                          row.is_active ? 'Ingredient deactivated.' : 'Ingredient reactivated.',
                        )
                    : undefined
                }
              />
            </section>
          )}
          {!cloudMode && tab === 'recipes' && <RecipePanel grant={grant} locationId={locationId} />}
          {!cloudMode && tab === 'purchasing' && <PurchasingPanel grant={grant} />}
          {!cloudMode && tab === 'transfers' && <StockTransfersPanel grant={grant} />}
          {tab === 'ledger' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <h2>Stock movement ledger</h2>
                <div className="inventory-heading-actions">
                  <label className="inventory-table-search">
                    <span className="sr-only">Search stock movements</span>
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search movements"
                    />
                  </label>
                  <button className="button button-secondary" onClick={() => void reload()}>
                    Refresh
                  </button>
                </div>
              </div>
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Ingredient</th>
                    <th>Movement</th>
                    <th>Quantity</th>
                    <th>Unit cost</th>
                    <th>Reference</th>
                  </tr>
                </thead>
                <tbody>
                  {data.movements
                    .filter((m: Record<string, unknown>) =>
                      [
                        m.ingredient_name,
                        m.source_type,
                        m.source_id,
                        data.ingredients.find((item) => item.id === m.ingredient_id)?.code,
                      ].some((value) =>
                        String(value ?? '')
                          .toLowerCase()
                          .includes(query.trim().toLowerCase()),
                      ),
                    )
                    .map((m: Record<string, unknown>) => (
                      <tr key={String(m.id)}>
                        <td>{new Date(String(m.occurred_at)).toLocaleString()}</td>
                        <td>{String(m.ingredient_name)}</td>
                        <td>{String(m.source_type)}</td>
                        <td>{formatQuantity(Number(m.quantity_delta_scaled))}</td>
                        <td>
                          {grant.permissions.includes('inventory.cost.view')
                            ? `PKR ${formatScaledDecimal(BigInt(Number(m.unit_cost_scaled)), 100_000_000n)}`
                            : 'Restricted'}
                        </td>
                        <td>{String(m.source_id).slice(0, 12)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </section>
          )}
          {tab === 'counts' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Physical stock counts</h2>
                  <p>
                    Count session captures a point-in-time system balance; finalization rejects
                    concurrent changes.
                  </p>
                </div>
                {grant.permissions.includes('stock.count.create') && (
                  <button
                    className="button button-primary"
                    disabled={busy || !!countId}
                    onClick={() =>
                      void act(async () => {
                        setCountId(await createCount(grant, locationId));
                      }, 'Count session created. Enter physical quantities below.')
                    }
                  >
                    Start count
                  </button>
                )}
              </div>
              {countId && (
                <CountEditor
                  grant={grant}
                  data={data}
                  countId={countId}
                  busy={busy}
                  run={act}
                  onFinalized={() => setCountId('')}
                />
              )}
            </section>
          )}
          {!cloudMode && tab !== 'recipes' && tab !== 'counts' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Stock operations</h2>
                  <p>Each operation is committed with balance, WAC, ledger and outbox updates.</p>
                </div>
                <div className="inventory-actions">
                  {grant.permissions.includes('stock.adjust') && (
                    <button
                      onClick={() => {
                        setOperation('adjustment');
                        setOp({
                          ...op,
                          ingredientId: rows.find((row) => row.is_active === 1)?.id ?? '',
                          reason: 'correction',
                        });
                      }}
                    >
                      Adjustment
                    </button>
                  )}
                  {grant.permissions.includes('stock.wastage.create') && (
                    <button
                      onClick={() => {
                        setOperation('wastage');
                        setOp({ ...op, ingredientId: rows[0]?.id ?? '', reason: 'expired' });
                      }}
                    >
                      Record wastage
                    </button>
                  )}
                </div>
              </div>
              <div className="inventory-recent">
                <div>
                  <h3>Recent purchases</h3>
                  {data.purchases.length ? (
                    data.purchases.map((x: Record<string, unknown>) => (
                      <p key={String(x.id)}>
                        {String(x.invoice_number)} · {String(x.status)}
                      </p>
                    ))
                  ) : (
                    <p>No local purchase receipts.</p>
                  )}
                </div>
                <div>
                  <h3>Recent wastage</h3>
                  {data.wastage.length ? (
                    data.wastage.map((x: Record<string, unknown>) => (
                      <p key={String(x.id)}>
                        {String(x.reason)} · {new Date(String(x.created_at)).toLocaleDateString()}
                      </p>
                    ))
                  ) : (
                    <p>No wastage records.</p>
                  )}
                </div>
                <div>
                  <h3>Recent adjustments</h3>
                  {data.adjustments.length ? (
                    data.adjustments.map((x: Record<string, unknown>) => (
                      <p key={String(x.id)}>
                        {String(x.reason)} · {String(x.adjustment_number)}
                      </p>
                    ))
                  ) : (
                    <p>No adjustments.</p>
                  )}
                </div>
              </div>
            </section>
          )}
        </>
      )}
      {operation && (
        <div className="inventory-modal">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(
                () =>
                  recordInventoryOperation(
                    grant,
                    { ...op, locationId, type: operation },
                    accessToken,
                  ),
                operation === 'adjustment'
                  ? 'Adjustment posted to the stock ledger.'
                  : 'Wastage recorded using current WAC.',
              );
              setOperation(null);
            }}
          >
            <h2>
              {operation === 'adjustment'
                ? op.direction === 'increase'
                  ? 'Add stock'
                  : 'Stock adjustment'
                : 'Record wastage'}
            </h2>
            <label>
              Ingredient
              <select
                required
                value={op.ingredientId}
                onChange={(e) => setOp({ ...op, ingredientId: e.target.value })}
              >
                {rows
                  .filter((x) => x.is_active === 1)
                  .map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name} · {x.code}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {operation === 'adjustment' && op.direction === 'increase'
                ? 'Quantity to add'
                : operation === 'adjustment'
                  ? 'Quantity to remove'
                  : 'Quantity'}
              {` (${rows.find((row) => row.id === op.ingredientId)?.unit_code ?? 'base unit'})`}
              <input
                required
                inputMode="decimal"
                value={op.quantity}
                onChange={(e) => setOp({ ...op, quantity: e.target.value })}
              />
            </label>
            {operation === 'adjustment' && (
              <>
                <label>
                  Direction
                  <select
                    value={op.direction}
                    onChange={(e) =>
                      setOp({ ...op, direction: e.target.value as 'increase' | 'decrease' })
                    }
                  >
                    <option value="increase">Increase</option>
                    <option value="decrease">Decrease</option>
                  </select>
                </label>
                {op.direction === 'increase' && (
                  <label>
                    Incoming unit cost (PKR per base unit)
                    <input
                      required
                      inputMode="decimal"
                      value={op.unitCost}
                      onChange={(e) => setOp({ ...op, unitCost: e.target.value })}
                    />
                  </label>
                )}
              </>
            )}
            <label>
              Reason
              <select value={op.reason} onChange={(e) => setOp({ ...op, reason: e.target.value })}>
                {(operation === 'wastage'
                  ? ['expired', 'damaged', 'spoiled', 'preparation_loss', 'other']
                  : ['correction', 'opening_balance', 'other']
                ).map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label>
              Notes
              <textarea
                value={op.notes}
                onChange={(e) => setOp({ ...op, notes: e.target.value })}
              />
            </label>
            <div className="inventory-actions">
              <button type="button" onClick={() => setOperation(null)}>
                Cancel
              </button>
              <button className="button-primary" disabled={busy}>
                Post operation
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
function StockAdjustmentPage({
  data,
  grant,
  accessToken,
  locationId,
  initial,
  onBack,
  onSaved,
}: {
  data: Data;
  grant: OfflineGrant;
  accessToken: string | null;
  locationId: string;
  initial: {
    ingredientId: string;
    quantity: string;
    unitCost: string;
    direction: 'increase' | 'decrease';
    reason: string;
    notes: string;
  };
  onBack: () => void;
  onSaved: () => Promise<void>;
}) {
  const initialIngredient = data.ingredients.find((item) => item.id === initial.ingredientId);
  const [search, setSearch] = React.useState(
    initialIngredient ? `${initialIngredient.name} · ${initialIngredient.code}` : '',
  );
  const [selectedId, setSelectedId] = React.useState(initialIngredient?.id ?? '');
  const [unitId, setUnitId] = React.useState('');
  const [sku, setSku] = React.useState('');
  const [quantity, setQuantity] = React.useState(initial.quantity);
  const [cost, setCost] = React.useState(initial.unitCost);
  const [direction, setDirection] = React.useState(initial.direction);
  const [reason, setReason] = React.useState(initial.reason.toLowerCase());
  const [notes, setNotes] = React.useState(initial.notes);
  const [error, setError] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [created, setCreated] = React.useState<{ id: string; name: string; unitId: string } | null>(
    null,
  );
  const active = data.ingredients.filter((item) => item.is_active === 1);
  const selected = active.find((item) => item.id === selectedId);
  const existing = !!selectedId;
  const baseUnit = data.units.find(
    (unit) => unit.id === (selected?.base_unit_id ?? created?.unitId ?? unitId),
  );
  const standardUnit = STANDARD_INVENTORY_UNITS.find((unit) => `standard:${unit.code}` === unitId);
  const canCreate = grant.permissions.includes('ingredients.create');

  function changeSearch(value: string) {
    setSearch(value);
    const match = active.find((item) => `${item.name} · ${item.code}` === value);
    const nameMatches = active.filter(
      (item) => item.name.toLowerCase() === value.trim().toLowerCase(),
    );
    setSelectedId(match?.id ?? (nameMatches.length === 1 ? nameMatches[0]!.id : ''));
    setCreated(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');
    setSaving(true);
    try {
      let ingredientId = selectedId;
      if (!ingredientId) {
        if (!canCreate || !search.trim() || !unitId || direction !== 'increase')
          throw new Error(
            'Select an existing ingredient or enter a name and base unit to create one.',
          );
        const code = sku.trim() || `ING-${createRecordId().slice(0, 8).toUpperCase()}`;
        const result = await createStockIngredient(
          grant,
          {
            name: search.trim(),
            code,
            unitId: unitId.startsWith('standard:') ? '' : unitId,
            ...(unitId.startsWith('standard:') ? { standardUnit: unitId.slice(9) } : {}),
          },
          accessToken,
        );
        ingredientId = result.id;
        setCreated({ id: ingredientId, name: search.trim(), unitId: result.unitId });
        setSelectedId(ingredientId);
      }
      await recordInventoryOperation(
        grant,
        {
          locationId,
          ingredientId,
          quantity,
          unitCost: cost,
          direction,
          reason,
          notes,
          type: 'adjustment',
        },
        accessToken,
      );
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Stock could not be saved.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="inventory-app">
      <header className="inventory-header">
        <div>
          <span className="eyebrow">INVENTORY</span>
          <h1>{direction === 'increase' ? 'Add stock' : 'Stock adjustment'}</h1>
          <p>
            {data.locations.find((location) => location.id === locationId)?.name ??
              'Stock location'}
          </p>
        </div>
      </header>
      <section className="inventory-panel inventory-entry-page">
        <form onSubmit={(event) => void submit(event)}>
          {error && (
            <div role="alert" className="inventory-alert error-banner">
              {error}
            </div>
          )}
          <label>
            Ingredient
            <input
              required
              list="stock-ingredient-options"
              value={search}
              disabled={!!created}
              placeholder="Type an ingredient name or SKU"
              onChange={(event) => changeSearch(event.target.value)}
            />
            <datalist id="stock-ingredient-options">
              {active.map((item) => (
                <option key={item.id} value={`${item.name} · ${item.code}`} />
              ))}
            </datalist>
            <small>
              {existing
                ? 'Existing ingredient selected.'
                : canCreate
                  ? 'Choose a suggestion or enter a new ingredient name.'
                  : 'Choose an existing ingredient.'}
            </small>
          </label>
          {!existing && search.trim() && canCreate && direction === 'increase' && (
            <div className="inventory-new-ingredient">
              <h3>New ingredient</h3>
              <label>
                Base unit
                <select required value={unitId} onChange={(event) => setUnitId(event.target.value)}>
                  <option value="">Select unit</option>
                  {data.units.map((unit) => (
                    <option key={unit.id} value={unit.id}>
                      {unit.name} ({unit.code})
                    </option>
                  ))}
                  {navigator.onLine &&
                    accessToken &&
                    STANDARD_INVENTORY_UNITS.filter(
                      (standard) =>
                        !data.units.some((unit) => matchesInventoryUnit(unit, standard)),
                    ).map((standard) => (
                      <option key={standard.code} value={`standard:${standard.code}`}>
                        {standard.name} ({standard.code})
                      </option>
                    ))}
                </select>
              </label>
              <label>
                SKU (optional)
                <input
                  value={sku}
                  onChange={(event) => setSku(event.target.value)}
                  placeholder="Generated if left blank"
                  maxLength={64}
                />
              </label>
            </div>
          )}
          {existing && (
            <label>
              Base unit
              <input
                readOnly
                value={
                  baseUnit ? `${baseUnit.name} (${baseUnit.code})` : 'Selected ingredient unit'
                }
              />
            </label>
          )}
          <label>
            Direction
            <select
              value={direction}
              onChange={(event) => setDirection(event.target.value as 'increase' | 'decrease')}
            >
              <option value="increase">Increase</option>
              <option value="decrease">Decrease</option>
            </select>
          </label>
          <label>
            {direction === 'increase' ? 'Quantity to add' : 'Quantity to remove'}
            {baseUnit ? ` (${baseUnit.code})` : standardUnit ? ` (${standardUnit.code})` : ''}
            <input
              required
              inputMode="decimal"
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
          </label>
          {direction === 'increase' && (
            <label>
              Incoming unit cost (PKR per base unit)
              <input
                required
                inputMode="decimal"
                placeholder="e.g. 250.00"
                value={cost}
                onChange={(event) => setCost(event.target.value)}
              />
            </label>
          )}
          <label>
            Reason
            <select value={reason} onChange={(event) => setReason(event.target.value)}>
              <option value="correction">Correction</option>
              <option value="opening_balance">Opening balance</option>
              <option value="other">Other</option>
            </select>
            <small>
              {(
                {
                  correction: 'Correct a recorded stock quantity after identifying an error.',
                  opening_balance: 'Record stock already on hand when starting inventory tracking.',
                  other: 'Use for another reason. Describe it in Notes.',
                } as Record<string, string>
              )[reason] ?? 'Choose why this stock quantity is changing.'}
            </small>
          </label>
          <label>
            Notes
            <textarea value={notes} onChange={(event) => setNotes(event.target.value)} />
          </label>
          <div className="inventory-actions">
            <button type="button" disabled={saving} onClick={onBack}>
              Cancel
            </button>
            <button className="button-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save stock'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function InventoryTable({
  rows,
  mode = 'stock',
  units = [],
  canCost,
  money,
  onEdit,
  onDeactivate,
}: {
  rows: Data['ingredients'];
  mode?: 'stock' | 'ingredients';
  units?: Data['units'];
  canCost: boolean;
  money: (v: bigint) => string;
  onEdit?: ((row: Data['ingredients'][number]) => void) | undefined;
  onDeactivate?: ((row: Data['ingredients'][number]) => void) | undefined;
}) {
  return (
    <section className="inventory-table-section">
      {mode === 'ingredients' ? (
        <div className="inventory-table-wrap">
          <table className="inventory-table">
            <thead>
              <tr>
                <th>Ingredient</th>
                <th>
                  <abbr className="inventory-abbreviation" title="Stock Keeping Unit">
                    SKU
                  </abbr>
                </th>
                <th>Description</th>
                <th>Base unit</th>
                <th>Purchase unit</th>
                <th>Minimum / reorder</th>
                <th>Status</th>
                {(onEdit || onDeactivate) && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>
                    <strong>{row.name}</strong>
                  </td>
                  <td>{row.code}</td>
                  <td>{row.description || '—'}</td>
                  <td>
                    {row.unit_name} ({row.unit_code})
                  </td>
                  <td>
                    {units.find((unit) => unit.id === row.purchase_unit_id)?.name ?? row.unit_name}
                  </td>
                  <td>
                    {formatQuantity(row.minimum_stock_scaled)} /{' '}
                    {formatQuantity(row.reorder_level_scaled)}
                  </td>
                  <td>
                    <span className={`inventory-status ${row.is_active ? 'healthy' : 'out'}`}>
                      {row.is_active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  {(onEdit || onDeactivate) && (
                    <td>
                      <div className="inventory-actions">
                        {onEdit && <button onClick={() => onEdit(row)}>Edit</button>}
                        {onDeactivate && (
                          <button onClick={() => onDeactivate(row)}>
                            {row.is_active ? 'Deactivate' : 'Reactivate'}
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <p className="inventory-empty">No ingredients match this search.</p>}
        </div>
      ) : (
        <div className="inventory-table-wrap">
          <table className="inventory-table">
            <thead>
              <tr>
                <th>Ingredient</th>
                <th>
                  <abbr className="inventory-abbreviation" title="Stock Keeping Unit">
                    SKU
                  </abbr>
                </th>
                <th>On hand</th>
                <th>Unit</th>
                <th>
                  <abbr className="inventory-abbreviation" title="Weighted Average Cost">
                    WAC
                  </abbr>
                </th>
                <th>Stock value</th>
                <th>Minimum / reorder</th>
                <th>Status</th>
                {(onEdit || onDeactivate) && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((x) => (
                <tr key={x.id}>
                  <td>
                    <strong>{x.name}</strong>
                  </td>
                  <td>{x.code}</td>
                  <td>{formatQuantity(x.quantity_scaled)}</td>
                  <td>{x.unit_code}</td>
                  <td>
                    {canCost
                      ? `PKR ${formatScaledDecimal(BigInt(x.average_cost_scaled), 100_000_000n)}`
                      : 'Restricted'}
                  </td>
                  <td>{canCost ? money(BigInt(x.inventory_value_minor)) : 'Restricted'}</td>
                  <td>
                    {formatQuantity(x.minimum_stock_scaled)} /{' '}
                    {formatQuantity(x.reorder_level_scaled)}
                  </td>
                  <td>
                    <span
                      className={`inventory-status ${!x.is_active || x.quantity_scaled === 0 ? 'out' : x.quantity_scaled <= x.reorder_level_scaled ? 'low' : 'healthy'}`}
                    >
                      {!x.is_active
                        ? 'Inactive'
                        : x.quantity_scaled === 0
                          ? 'Out of stock'
                          : x.quantity_scaled <= x.reorder_level_scaled
                            ? 'Low stock'
                            : 'In stock'}
                    </span>
                  </td>
                  {(onEdit || onDeactivate) && (
                    <td>
                      <div className="inventory-actions">
                        {onEdit && <button onClick={() => onEdit(x)}>Edit</button>}
                        {onDeactivate && (
                          <button onClick={() => onDeactivate(x)}>
                            {x.is_active ? 'Deactivate' : 'Reactivate'}
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="inventory-empty">No ingredients match this search.</p>
          )}
        </div>
      )}
      <details className="inventory-column-guide">
        <summary>Column guide — what these values mean</summary>
        <div className="inventory-column-guide-grid">
          {mode === 'ingredients' ? (
            <>
              <div>
                <strong>SKU</strong>
                <span>The unique code for this ingredient.</span>
              </div>
              <div>
                <strong>Base unit</strong>
                <span>The unit used to track stock and recipes.</span>
              </div>
              <div>
                <strong>Purchase unit</strong>
                <span>The unit normally used when buying this ingredient.</span>
              </div>
              <div>
                <strong>Minimum / reorder</strong>
                <span>Safety stock and the level at which replenishment is needed.</span>
              </div>
              <div>
                <strong>Status</strong>
                <span>Whether the ingredient is active for use.</span>
              </div>
            </>
          ) : (
            <>
              <div>
                <strong>Ingredient</strong>
                <span>The ingredient tracked in this stock location.</span>
              </div>
              <div>
                <strong>SKU</strong>
                <span>
                  The ingredient’s unique stock code, used to identify it in records and search.
                </span>
              </div>
              <div>
                <strong>On hand</strong>
                <span>
                  The current recorded quantity at the selected location, in its base unit.
                </span>
              </div>
              <div>
                <strong>Unit</strong>
                <span>
                  The base unit used for stock balances and recipe consumption, such as kg or piece.
                </span>
              </div>
              <div>
                <strong>WAC</strong>
                <span>
                  Weighted average cost per base unit. Inventory costing updates it as stock is
                  received; it is not the selling price.
                </span>
              </div>
              <div>
                <strong>Stock value</strong>
                <span>
                  The recorded total cost value of this ingredient’s stock at the selected location.
                </span>
              </div>
              <div>
                <strong>Minimum / reorder</strong>
                <span>
                  Minimum safety quantity first, then reorder threshold. Both use the base unit;
                  low-stock status starts at the reorder level.
                </span>
              </div>
              <div>
                <strong>Status</strong>
                <span>
                  Inactive if disabled, Out of stock at zero, Low stock at or below reorder level,
                  otherwise In stock.
                </span>
              </div>
              {(onEdit || onDeactivate) && (
                <div>
                  <strong>Actions</strong>
                  <span>
                    Edit ingredient details or deactivate/reactivate it, subject to your
                    permissions.
                  </span>
                </div>
              )}
            </>
          )}
        </div>
        {mode === 'stock' && !canCost && (
          <p className="inventory-column-guide-note">
            WAC and stock value are hidden because this account does not have cost-view permission.
          </p>
        )}
      </details>
    </section>
  );
}

function CountEditor({
  grant,
  data,
  countId,
  busy,
  run,
  onFinalized,
}: {
  grant: OfflineGrant;
  data: Data;
  countId: string;
  busy: boolean;
  run: (fn: () => Promise<unknown>, message: string) => Promise<void>;
  onFinalized: () => void;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  return (
    <div className="count-editor">
      <table className="inventory-table">
        <thead>
          <tr>
            <th>Ingredient</th>
            <th>System quantity</th>
            <th>Physical quantity</th>
          </tr>
        </thead>
        <tbody>
          {data.ingredients.map((i) => (
            <tr key={i.id}>
              <td>{i.name}</td>
              <td>
                {formatQuantity(i.quantity_scaled)} {i.unit_code}
              </td>
              <td>
                <input
                  aria-label={`Count ${i.name}`}
                  inputMode="decimal"
                  value={values[i.id] ?? ''}
                  onChange={(e) => setValues({ ...values, [i.id]: e.target.value })}
                />
                <button
                  disabled={busy || !values[i.id]}
                  onClick={() =>
                    void run(
                      () => saveCountLine(grant, countId, i.id, values[i.id]!),
                      `${i.name} count saved.`,
                    )
                  }
                >
                  Save
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button
        className="button-primary"
        disabled={busy || Object.keys(values).length < data.ingredients.length}
        onClick={() =>
          void run(
            () => finalizeCount(grant, countId),
            'Count finalized; stock differences were posted as adjustments.',
          ).then(onFinalized)
        }
      >
        Review and finalize count
      </button>
    </div>
  );
}

function RecipePanel({ grant, locationId }: { grant: OfflineGrant; locationId: string }) {
  const [recipes, setRecipes] = React.useState<RecipeRow[]>([]),
    [products, setProducts] = React.useState<ProductRow[]>([]),
    [ingredients, setIngredients] = React.useState<RecipeIngredientRow[]>([]),
    [error, setError] = React.useState('');
  React.useEffect(() => {
    void (async () => {
      if (!grant.permissions.includes('recipes.view')) {
        setError('Recipe viewing is not permitted.');
        return;
      }
      try {
        const db = await initializeLocalDatabase();
        const recipeRows = await db.select<RecipeRow[]>(
          `SELECT r.id,r.version,r.status,r.effective_at,v.name variant_name,p.name product_name,v.price_minor selling_price_minor,0 cost_minor,0 gross_profit_minor FROM recipes r JOIN product_variants v ON v.organization_id=r.organization_id AND v.id=r.product_variant_id JOIN products p ON p.organization_id=v.organization_id AND p.id=v.product_id WHERE r.organization_id=? ORDER BY p.name,v.name,r.version DESC`,
          [grant.organizationId],
        );
        const recipeItems = await db.select<
          { recipe_id: string; quantity_scaled: number; average_cost_scaled: number | null }[]
        >(
          `SELECT ri.recipe_id,ri.quantity_scaled,c.average_cost_scaled FROM recipe_items ri LEFT JOIN inventory_costs c ON c.organization_id=ri.organization_id AND c.location_id=? AND c.ingredient_id=ri.ingredient_id WHERE ri.organization_id=?`,
          [locationId, grant.organizationId],
        );
        const recipeCosts = new Map<string, bigint>();
        for (const item of recipeItems) {
          const value = BigInt(item.quantity_scaled) * BigInt(item.average_cost_scaled ?? 0);
          recipeCosts.set(
            item.recipe_id,
            (recipeCosts.get(item.recipe_id) ?? 0n) +
              (value + 500_000_000_000n) / 1_000_000_000_000n,
          );
        }
        setRecipes(
          recipeRows.map((r) => ({
            ...r,
            cost_minor: Number(recipeCosts.get(r.id) ?? 0n),
            gross_profit_minor: r.selling_price_minor - Number(recipeCosts.get(r.id) ?? 0n),
          })),
        );
        setProducts(
          await db.select<ProductRow[]>(
            `SELECT v.id,v.name variant,p.name product FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.organization_id=? AND v.is_active=1 ORDER BY p.name,v.name`,
            [grant.organizationId],
          ),
        );
        setIngredients(
          await db.select<RecipeIngredientRow[]>(
            `SELECT ingredients.id,ingredients.name,ingredients.base_unit_id,units.name unit_name FROM ingredients JOIN units ON units.organization_id=ingredients.organization_id AND units.id=ingredients.base_unit_id WHERE ingredients.organization_id=? AND ingredients.is_active=1 ORDER BY ingredients.name`,
            [grant.organizationId],
          ),
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Recipes unavailable.');
      }
    })();
  }, [grant, locationId]);
  const [variant, setVariant] = React.useState(''),
    [items, setItems] = React.useState([{ ingredientId: '', quantity: '' }]),
    [saving, setSaving] = React.useState(false);
  async function createVersion() {
    if (
      !grant.permissions.includes('recipes.create') &&
      !grant.permissions.includes('recipes.update')
    ) {
      setError('Recipe editing is not permitted.');
      return;
    }
    if (
      !variant ||
      !items.length ||
      items.some((x) => !x.ingredientId || !x.quantity) ||
      new Set(items.map((x) => x.ingredientId)).size !== items.length
    ) {
      setError('Select a product variant and add valid, nonduplicate ingredients.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const db = await initializeLocalDatabase();
      const rid = createRecordId(),
        at = new Date().toISOString();
      const parsed = items.map((x) => ({
        ingredientId: x.ingredientId,
        quantity: parseScaledDecimal(x.quantity),
      }));
      if (parsed.some((x) => x.quantity <= 0n || x.quantity > BigInt(Number.MAX_SAFE_INTEGER)))
        throw new Error('Enter valid positive ingredient amounts.');
      await db.execute(
        `INSERT INTO recipe_version_write_requests(id,payload_json,created_at) VALUES(?,?,?)`,
        [
          createRecordId(),
          JSON.stringify({
            recipeId: rid,
            organizationId: grant.organizationId,
            deviceId: getPairedDeviceId(),
            actorUserId: grant.userId,
            outboxId: createRecordId(),
            variantId: variant,
            items: parsed.map((item) => ({
              id: createRecordId(),
              ingredientId: item.ingredientId,
              quantityScaled: Number(item.quantity),
            })),
          }),
          at,
        ],
      );
      const saved = await db.select<{ version: number }[]>(
        `SELECT version FROM recipes WHERE id=?`,
        [rid],
      );
      if (!saved.length) throw new Error('The recipe version was not saved.');
      let cost = 0n;
      for (const item of parsed) {
        const c = await db.select<{ average_cost_scaled: number }[]>(
          `SELECT average_cost_scaled FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?`,
          [grant.organizationId, locationId, item.ingredientId],
        );
        const productCost = item.quantity * BigInt(c[0]?.average_cost_scaled ?? 0);
        cost += (productCost + 500_000_000_000n) / 1_000_000_000_000n;
      }
      const prices = await db.select<{ price_minor: number }[]>(
        `SELECT price_minor FROM product_variants WHERE organization_id=? AND id=?`,
        [grant.organizationId, variant],
      );
      const sellingPrice = prices[0]?.price_minor ?? 0,
        costMinor = Number(cost),
        v = saved[0]!.version;
      setRecipes((current) => [
        {
          id: rid,
          version: v,
          status: 'active',
          effective_at: at,
          variant_name: products.find((p) => p.id === variant)?.name ?? '',
          product_name: products.find((p) => p.id === variant)?.product ?? '',
          selling_price_minor: sellingPrice,
          cost_minor: costMinor,
          gross_profit_minor: sellingPrice - costMinor,
        },
        ...current,
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Recipe version could not be created.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="inventory-panel">
      <div className="inventory-panel-heading">
        <div>
          <h2>Recipe versions</h2>
          <p>Recipe edits create a new version; POS order snapshots remain historical.</p>
        </div>
      </div>
      {error && (
        <p role="alert" className="error-banner">
          {error}
        </p>
      )}
      <div className="recipe-create">
        <select value={variant} onChange={(e) => setVariant(e.target.value)}>
          <option value="">Product variant</option>
          {products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.product} · {p.name}
            </option>
          ))}
        </select>
        <div className="recipe-lines">
          {items.map((item, index) => (
            <div className="recipe-line" key={index}>
              <select
                value={item.ingredientId}
                onChange={(e) =>
                  setItems((current) =>
                    current.map((x, i) =>
                      i === index ? { ...x, ingredientId: e.target.value } : x,
                    ),
                  )
                }
              >
                <option value="">Ingredient</option>
                {ingredients.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} · {i.unit_name}
                  </option>
                ))}
              </select>
              <input
                placeholder="Qty per 1 product"
                inputMode="decimal"
                value={item.quantity}
                onChange={(e) =>
                  setItems((current) =>
                    current.map((x, i) => (i === index ? { ...x, quantity: e.target.value } : x)),
                  )
                }
              />
              <button
                type="button"
                disabled={items.length === 1}
                onClick={() => setItems((current) => current.filter((_, i) => i !== index))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setItems((current) => [...current, { ingredientId: '', quantity: '' }])}
        >
          + Add ingredient
        </button>
        <button disabled={saving} onClick={() => void createVersion()}>
          Create recipe version
        </button>
      </div>
      <div className="inventory-table-wrap">
        <table className="inventory-table">
          <thead>
            <tr>
              <th>Product</th>
              <th>Variant</th>
              <th>Version</th>
              <th>Status</th>
              <th>Estimated ingredient cost</th>
              <th>Selling price</th>
              <th>Gross profit</th>
              <th>Effective from</th>
            </tr>
          </thead>
          <tbody>
            {recipes.map((r) => (
              <tr key={r.id}>
                <td>{r.product_name}</td>
                <td>{r.variant_name}</td>
                <td>v{r.version}</td>
                <td>{r.status}</td>
                <td>
                  {grant.permissions.includes('inventory.cost.view')
                    ? `PKR ${BigInt(r.cost_minor) / 100n}.${String(BigInt(r.cost_minor) % 100n).padStart(2, '0')}`
                    : 'Restricted'}
                </td>
                <td>
                  PKR {BigInt(r.selling_price_minor) / 100n}.
                  {String(BigInt(r.selling_price_minor) % 100n).padStart(2, '0')}
                </td>
                <td>
                  {grant.permissions.includes('inventory.cost.view')
                    ? `PKR ${BigInt(r.gross_profit_minor) / 100n}.${String(BigInt(r.gross_profit_minor) % 100n).padStart(2, '0')}`
                    : 'Restricted'}
                </td>
                <td>{new Date(r.effective_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!recipes.length && <p className="inventory-empty">No recipes configured.</p>}
      </div>
    </section>
  );
}
