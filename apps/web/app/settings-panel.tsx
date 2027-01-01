'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { PosDevicesPanel } from './pos-devices-panel';
import { useUrlTab } from './use-url-tab';
import { formatMinor, parseMinorUnits, workspaceRequest } from './workspace-data';

type Tab = 'taxes' | 'discounts' | 'tables' | 'modifiers' | 'customers' | 'devices';

type TaxRateRow = { id: string; name: string; rateBasisPoints: number };
type DiscountRow = {
  id: string;
  code: string;
  name: string;
  discountType: 'fixed' | 'percent';
  value: string;
  maxDiscountMinor: string | null;
  isActive: boolean;
};
type TableRow = {
  id: string;
  branchId: string;
  branchName: string;
  tableCode: string;
  capacity: number;
  status: string;
  occupied: boolean;
};
type ModifierOptionRow = {
  id: string;
  groupId: string;
  name: string;
  priceDeltaMinor: string;
  sortOrder: number;
  status: string;
};
type ModifierGroupRow = {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number | null;
  isRequired: boolean;
  sortOrder: number;
  status: string;
  options: ModifierOptionRow[];
};
type ModProductRow = {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  assignedGroupIds: string[];
};
type CustomerRow = {
  id: string;
  code: string;
  name: string;
  phone: string;
  email: string;
};
type BranchOption = { id: string; name: string };

function minorToInput(minor: string | null | undefined): string {
  if (!minor) return '';
  const n = BigInt(minor);
  return `${(n / 100n).toString()}.${(n % 100n).toString().padStart(2, '0')}`;
}

function bpsToPercentInput(bps: number): string {
  return (bps / 100).toString();
}

function parsePercentToBps(raw: string): number {
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    throw new Error('Enter a percentage between 0 and 100.');
  }
  const bps = Math.round(num * 100);
  if (Math.abs(bps - num * 100) > 1e-6) {
    throw new Error('Use at most 2 decimal places for percentage.');
  }
  return bps;
}

export function SettingsPanel({ access, currency }: { access: string[]; currency: string }) {
  const canTaxManage = access.includes('roles.manage');
  const canTablesView =
    access.includes('branches.assign') ||
    access.includes('roles.manage') ||
    access.includes('pos.access');
  const canTablesManage = access.includes('branches.assign') || access.includes('roles.manage');
  const canModView =
    access.includes('products.create') ||
    access.includes('recipes.view') ||
    access.includes('recipes.update') ||
    access.includes('roles.manage') ||
    access.includes('pos.access');
  const canModManage = access.includes('products.create') || access.includes('roles.manage');
  const canCustView =
    access.includes('customers.create') ||
    access.includes('customers.update') ||
    access.includes('pos.access') ||
    access.includes('roles.manage');
  const canCustCreate = access.includes('customers.create');
  const canCustUpdate = access.includes('customers.update');
  const canDevicesManage = access.includes('devices.manage');

  const tabs: Array<{ id: Tab; label: string }> = [];
  if (canTaxManage || access.includes('pos.access') || access.includes('reports.view')) {
    tabs.push({ id: 'taxes', label: 'Tax rates' });
  }
  if (canTaxManage || access.includes('pos.access') || access.includes('pos.discount.apply')) {
    tabs.push({ id: 'discounts', label: 'Discounts' });
  }
  if (canTablesView) tabs.push({ id: 'tables', label: 'Dining tables' });
  if (canModView) tabs.push({ id: 'modifiers', label: 'Modifiers' });
  if (canCustView) tabs.push({ id: 'customers', label: 'Customers' });
  if (canDevicesManage) tabs.push({ id: 'devices', label: 'POS Devices' });

  const allowedTabIds = tabs.map((t) => t.id);
  const [tab, setTab] = useUrlTab<Tab>('tab', allowedTabIds, tabs[0]?.id ?? 'taxes');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [taxes, setTaxes] = useState<TaxRateRow[]>([]);
  const [discountsAvailable, setDiscountsAvailable] = useState(true);
  const [discounts, setDiscounts] = useState<DiscountRow[]>([]);
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [tables, setTables] = useState<TableRow[]>([]);
  const [modGroups, setModGroups] = useState<ModifierGroupRow[]>([]);
  const [modProducts, setModProducts] = useState<ModProductRow[]>([]);
  const [customers, setCustomers] = useState<CustomerRow[]>([]);

  const [editingTax, setEditingTax] = useState<TaxRateRow | null>(null);
  const [editingDiscount, setEditingDiscount] = useState<DiscountRow | null>(null);
  const [discountType, setDiscountType] = useState<'fixed' | 'percent'>('percent');
  const [editingTable, setEditingTable] = useState<TableRow | null>(null);
  const [editingGroup, setEditingGroup] = useState<ModifierGroupRow | null>(null);
  const [editingOption, setEditingOption] = useState<{
    groupId: string;
    option: ModifierOptionRow | null;
  } | null>(null);
  const [assignProduct, setAssignProduct] = useState<ModProductRow | null>(null);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [editingCustomer, setEditingCustomer] = useState<CustomerRow | null>(null);
  const [custSearch, setCustSearch] = useState('');
  const [syncNotice, setSyncNotice] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setError('');
    setNotice('');
    setEditingTax(null);
    setEditingDiscount(null);
    setEditingTable(null);
    setEditingGroup(null);
    setEditingOption(null);
    setAssignProduct(null);
    setEditingCustomer(null);
  }, [tab]);

  const load = useCallback(async () => {
    setError('');
    if (tab === 'devices') return;
    if (tab === 'taxes') {
      const data = await workspaceRequest('management/tax-rates');
      setTaxes((data.taxRates ?? []) as TaxRateRow[]);
    } else if (tab === 'discounts') {
      const data = await workspaceRequest('management/discounts');
      setDiscountsAvailable(Boolean(data.available));
      setDiscounts((data.discounts ?? []) as DiscountRow[]);
    } else if (tab === 'tables') {
      const data = await workspaceRequest('management/tables');
      setBranches((data.branches ?? []) as BranchOption[]);
      setTables((data.tables ?? []) as TableRow[]);
    } else if (tab === 'modifiers') {
      const data = await workspaceRequest('management/modifiers');
      setModGroups((data.groups ?? []) as ModifierGroupRow[]);
      setModProducts((data.products ?? []) as ModProductRow[]);
    } else if (tab === 'customers') {
      const q = custSearch.trim() ? `?q=${encodeURIComponent(custSearch.trim())}` : '';
      const data = await workspaceRequest(`management/customers${q}`);
      setCustomers((data.customers ?? []) as CustomerRow[]);
    }
  }, [custSearch, tab]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setNotice('');
    setSyncNotice('');
    void load()
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load settings.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load, refresh]);

  const hasDirtyForm = Boolean(
    editingTax ||
    editingDiscount ||
    editingTable ||
    editingGroup ||
    editingOption ||
    assignProduct ||
    editingCustomer,
  );
  useEffect(() => {
    const onSynced = () => {
      if (hasDirtyForm) {
        setSyncNotice('New updates are available. Save or cancel your edit to refresh.');
        return;
      }
      setRefresh((n) => n + 1);
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [hasDirtyForm]);

  async function saveTax(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const formEl = e.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const rateBasisPoints = parsePercentToBps(String(form.get('percent') ?? ''));
      await workspaceRequest(
        editingTax ? `management/tax-rates/${editingTax.id}` : 'management/tax-rates',
        editingTax ? 'PATCH' : 'POST',
        { name, rateBasisPoints },
      );
      setNotice(
        editingTax
          ? 'Tax rate updated. Historical invoices remain unchanged.'
          : 'Tax rate created.',
      );
      setEditingTax(null);
      formEl.reset();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save tax rate.');
    } finally {
      setBusy(false);
    }
  }

  async function deleteTax(row: TaxRateRow) {
    if (busy) return;
    if (
      !window.confirm(
        `Delete tax rate "${row.name}"? Past orders and invoices keep their saved tax snapshot.`,
      )
    )
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/tax-rates/${row.id}`, 'DELETE');
      setNotice(`Deleted tax rate "${row.name}".`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete tax rate.');
    } finally {
      setBusy(false);
    }
  }

  async function saveDiscount(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const formEl = e.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const code = String(form.get('code') ?? '')
        .trim()
        .toUpperCase();
      const type = (form.get('discountType') === 'fixed' ? 'fixed' : 'percent') as
        'fixed' | 'percent';
      const rawVal = String(form.get('value') ?? '').trim();
      const value =
        type === 'percent' ? String(parsePercentToBps(rawVal)) : parseMinorUnits(rawVal);
      const rawMax = String(form.get('maxDiscount') ?? '').trim();
      const maxDiscountMinor = rawMax ? parseMinorUnits(rawMax) : null;
      await workspaceRequest(
        editingDiscount ? `management/discounts/${editingDiscount.id}` : 'management/discounts',
        editingDiscount ? 'PATCH' : 'POST',
        editingDiscount
          ? { name, discountType: type, value, maxDiscountMinor }
          : { name, code, discountType: type, value, maxDiscountMinor },
      );
      setNotice(editingDiscount ? 'Discount preset updated.' : 'Discount preset created.');
      setEditingDiscount(null);
      formEl.reset();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save discount preset.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleDiscount(row: DiscountRow) {
    if (busy) return;
    if (!window.confirm(`${row.isActive ? 'Deactivate' : 'Activate'} discount "${row.name}"?`))
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/discounts/${row.id}`, 'PATCH', {
        isActive: !row.isActive,
      });
      setNotice(`Discount "${row.name}" ${row.isActive ? 'deactivated' : 'activated'}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update discount.');
    } finally {
      setBusy(false);
    }
  }

  async function saveTable(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const formEl = e.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const tableCode = String(form.get('tableCode') ?? '')
        .trim()
        .toUpperCase();
      const capacity = Number(form.get('capacity') ?? 0);
      await workspaceRequest(
        editingTable ? `management/tables/${editingTable.id}` : 'management/tables',
        editingTable ? 'PATCH' : 'POST',
        editingTable
          ? { tableCode, capacity }
          : { branchId: String(form.get('branchId') ?? ''), tableCode, capacity },
      );
      setNotice(editingTable ? 'Dining table updated.' : 'Dining table created.');
      setEditingTable(null);
      formEl.reset();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save dining table.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleTable(row: TableRow) {
    if (busy) return;
    const nextStatus = row.status === 'active' ? 'inactive' : 'active';
    if (!window.confirm(`Set table ${row.tableCode} to ${nextStatus}?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/tables/${row.id}`, 'PATCH', { status: nextStatus });
      setNotice(`Table ${row.tableCode} set to ${nextStatus}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update table.');
    } finally {
      setBusy(false);
    }
  }

  async function saveGroup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const formEl = e.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const isRequired = form.get('isRequired') === 'on';
      const minSelect = Number(form.get('minSelect') ?? 0);
      const maxRaw = String(form.get('maxSelect') ?? '').trim();
      const maxSelect = maxRaw === '' ? null : Number(maxRaw);
      const sortOrder = Number(form.get('sortOrder') ?? 0);
      await workspaceRequest(
        editingGroup
          ? `management/modifier-groups/${editingGroup.id}`
          : 'management/modifier-groups',
        editingGroup ? 'PATCH' : 'POST',
        { name, isRequired, minSelect, maxSelect, sortOrder },
      );
      setNotice(editingGroup ? 'Modifier group updated.' : 'Modifier group created.');
      setEditingGroup(null);
      formEl.reset();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save modifier group.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleGroup(group: ModifierGroupRow) {
    if (busy) return;
    const nextStatus = group.status === 'active' ? 'inactive' : 'active';
    if (!window.confirm(`Set modifier group "${group.name}" to ${nextStatus}?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/modifier-groups/${group.id}`, 'PATCH', {
        status: nextStatus,
      });
      setNotice(`Modifier group "${group.name}" set to ${nextStatus}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update modifier group.');
    } finally {
      setBusy(false);
    }
  }

  async function saveOption(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editingOption || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const priceDeltaMinor = parseMinorUnits(String(form.get('price') ?? '0') || '0');
      const sortOrder = Number(form.get('sortOrder') ?? 0);
      await workspaceRequest(
        editingOption.option
          ? `management/modifiers/${editingOption.option.id}`
          : `management/modifier-groups/${editingOption.groupId}/options`,
        editingOption.option ? 'PATCH' : 'POST',
        { name, priceDeltaMinor, sortOrder },
      );
      setNotice(editingOption.option ? 'Modifier option updated.' : 'Modifier option added.');
      setEditingOption(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save modifier option.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleOption(opt: ModifierOptionRow) {
    if (busy) return;
    const nextStatus = opt.status === 'active' ? 'inactive' : 'active';
    if (!window.confirm(`Set option "${opt.name}" to ${nextStatus}?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/modifiers/${opt.id}`, 'PATCH', { status: nextStatus });
      setNotice(`Option "${opt.name}" set to ${nextStatus}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update option.');
    } finally {
      setBusy(false);
    }
  }

  async function saveAssignments(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!assignProduct || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/products/${assignProduct.id}/modifier-groups`, 'PUT', {
        groupIds: selectedGroupIds,
      });
      setNotice(`Updated modifier groups for "${assignProduct.name}".`);
      setAssignProduct(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save modifier assignments.');
    } finally {
      setBusy(false);
    }
  }

  async function saveCustomer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    const formEl = e.currentTarget;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const phone = String(form.get('phone') ?? '').trim();
      const email = String(form.get('email') ?? '').trim();
      if (editingCustomer) {
        await workspaceRequest(`management/customers/${editingCustomer.id}`, 'PATCH', {
          name,
          phone,
          email,
        });
        setNotice(`Customer "${name}" updated.`);
      } else {
        await workspaceRequest('pos/web/customers', 'POST', { name, phone });
        setNotice(`Customer "${name}" created.`);
      }
      setEditingCustomer(null);
      formEl.reset();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save customer.');
    } finally {
      setBusy(false);
    }
  }

  if (!tabs.length) {
    return (
      <main className="dashboard">
        <section>
          <p role="alert" className="form-error">
            Access denied.
          </p>
        </section>
      </main>
    );
  }

  return (
    <main className="dashboard">
      <header>
        <div>
          <h1>Settings</h1>
          <p className="caption">
            Configure tax rates, discount presets, dining tables, product modifiers, and customers.
            Existing finalized orders and invoices always retain their historical snapshots.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={loading || busy}
          onClick={() => setRefresh((n) => n + 1)}
        >
          Refresh
        </button>
      </header>

      <section>
        <div className="subtab-bar" role="tablist" aria-label="Settings sections">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? 'subtab active' : 'subtab'}
              onClick={() => {
                setTab(t.id);
                setError('');
                setNotice('');
                setEditingTax(null);
                setEditingDiscount(null);
                setEditingTable(null);
                setEditingGroup(null);
                setEditingOption(null);
                setAssignProduct(null);
                setEditingCustomer(null);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="form-success" role="status">
            {notice}
          </p>
        )}
        {syncNotice && (
          <p className="sync-notice" role="status">
            {syncNotice}
          </p>
        )}

        {loading ? (
          <p role="status">Loading…</p>
        ) : (
          <>
            {tab === 'devices' && <PosDevicesPanel canManage={canDevicesManage} />}
            {tab === 'taxes' && (
              <>
                {canTaxManage && (
                  <form
                    key={editingTax?.id ?? 'new-tax'}
                    className="area-form"
                    onSubmit={(e) => void saveTax(e)}
                  >
                    <h2 className="form-wide">{editingTax ? 'Edit tax rate' : 'Add tax rate'}</h2>
                    <label>
                      Name
                      <input
                        name="name"
                        required
                        maxLength={191}
                        defaultValue={editingTax?.name ?? ''}
                        placeholder="e.g. GST 16%"
                      />
                    </label>
                    <label>
                      Rate (%)
                      <input
                        name="percent"
                        type="number"
                        step="0.01"
                        min="0"
                        max="100"
                        required
                        defaultValue={
                          editingTax ? bpsToPercentInput(editingTax.rateBasisPoints) : ''
                        }
                        placeholder="16"
                      />
                    </label>
                    <div className="form-actions form-wide">
                      <button disabled={busy}>
                        {editingTax ? 'Update tax rate' : 'Save tax rate'}
                      </button>
                      {editingTax && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditingTax(null)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </form>
                )}
                {!taxes.length ? (
                  <p className="empty-state">No tax rates configured.</p>
                ) : (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Name</th>
                          <th className="num-cell">Rate</th>
                          {canTaxManage && <th>Actions</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {taxes.map((r) => (
                          <tr key={r.id}>
                            <td>{r.name}</td>
                            <td className="num-cell">{(r.rateBasisPoints / 100).toFixed(2)}%</td>
                            {canTaxManage && (
                              <td>
                                <div className="form-actions">
                                  <button
                                    type="button"
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() => setEditingTax(r)}
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    className="danger-button"
                                    disabled={busy}
                                    onClick={() => void deleteTax(r)}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {tab === 'discounts' && (
              <>
                {!discountsAvailable ? (
                  <p className="sync-notice" role="status">
                    Discount presets require migration 028. Manual order discounts remain controlled
                    by the <code>pos.discount.apply</code> permission.
                  </p>
                ) : (
                  <>
                    {canTaxManage && (
                      <form
                        key={editingDiscount?.id ?? 'new-discount'}
                        className="area-form"
                        onSubmit={(e) => void saveDiscount(e)}
                      >
                        <h2 className="form-wide">
                          {editingDiscount ? 'Edit discount preset' : 'Add discount preset'}
                        </h2>
                        <label>
                          Name
                          <input
                            name="name"
                            required
                            maxLength={191}
                            defaultValue={editingDiscount?.name ?? ''}
                            placeholder="e.g. Staff 10%"
                          />
                        </label>
                        {!editingDiscount && (
                          <label>
                            Code
                            <input
                              name="code"
                              required
                              pattern="[A-Za-z0-9_\-]{1,40}"
                              placeholder="STAFF10"
                            />
                          </label>
                        )}
                        <label>
                          Type
                          <select
                            name="discountType"
                            value={discountType}
                            onChange={(e) =>
                              setDiscountType(e.target.value === 'fixed' ? 'fixed' : 'percent')
                            }
                          >
                            <option value="percent">Percentage (%)</option>
                            <option value="fixed">Fixed amount ({currency})</option>
                          </select>
                        </label>
                        <label>
                          {discountType === 'percent' ? 'Percent (%)' : `Amount (${currency})`}
                          <input
                            name="value"
                            inputMode="decimal"
                            required
                            defaultValue={
                              editingDiscount
                                ? editingDiscount.discountType === 'percent'
                                  ? bpsToPercentInput(Number(editingDiscount.value))
                                  : minorToInput(editingDiscount.value)
                                : ''
                            }
                          />
                        </label>
                        <label>
                          Max cap ({currency}, optional)
                          <input
                            name="maxDiscount"
                            inputMode="decimal"
                            defaultValue={minorToInput(editingDiscount?.maxDiscountMinor)}
                            placeholder="Optional"
                          />
                        </label>
                        <div className="form-actions form-wide">
                          <button disabled={busy}>
                            {editingDiscount ? 'Update discount' : 'Save discount'}
                          </button>
                          {editingDiscount && (
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => setEditingDiscount(null)}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </form>
                    )}
                    {!discounts.length ? (
                      <p className="empty-state">No discount presets configured.</p>
                    ) : (
                      <div className="area-table">
                        <table>
                          <thead>
                            <tr>
                              <th>Name</th>
                              <th>Code</th>
                              <th>Value</th>
                              <th>Cap</th>
                              <th>Status</th>
                              {canTaxManage && <th>Actions</th>}
                            </tr>
                          </thead>
                          <tbody>
                            {discounts.map((d) => (
                              <tr key={d.id}>
                                <td>{d.name}</td>
                                <td>{d.code}</td>
                                <td>
                                  {d.discountType === 'percent'
                                    ? `${(Number(d.value) / 100).toFixed(2)}%`
                                    : formatMinor(d.value, currency)}
                                </td>
                                <td>
                                  {d.maxDiscountMinor
                                    ? formatMinor(d.maxDiscountMinor, currency)
                                    : '—'}
                                </td>
                                <td>
                                  <span className={d.isActive ? 'status-pill ok' : 'status-pill'}>
                                    {d.isActive ? 'active' : 'inactive'}
                                  </span>
                                </td>
                                {canTaxManage && (
                                  <td>
                                    <div className="form-actions">
                                      <button
                                        type="button"
                                        className="secondary"
                                        disabled={busy}
                                        onClick={() => {
                                          setEditingDiscount(d);
                                          setDiscountType(d.discountType);
                                        }}
                                      >
                                        Edit
                                      </button>
                                      <button
                                        type="button"
                                        className="secondary"
                                        disabled={busy}
                                        onClick={() => void toggleDiscount(d)}
                                      >
                                        {d.isActive ? 'Deactivate' : 'Activate'}
                                      </button>
                                    </div>
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </>
            )}

            {tab === 'tables' && (
              <>
                {canTablesManage && (
                  <form
                    key={editingTable?.id ?? 'new-table'}
                    className="area-form"
                    onSubmit={(e) => void saveTable(e)}
                  >
                    <h2 className="form-wide">
                      {editingTable ? 'Edit dining table' : 'Add dining table'}
                    </h2>
                    {!editingTable && (
                      <label>
                        Branch
                        <select
                          name="branchId"
                          required
                          defaultValue={branches.length === 1 ? branches[0]?.id : ''}
                        >
                          <option value="" disabled>
                            Select branch
                          </option>
                          {branches.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label>
                      Table code
                      <input
                        name="tableCode"
                        required
                        pattern="[A-Za-z0-9_\-]{1,32}"
                        defaultValue={editingTable?.tableCode ?? ''}
                        placeholder="T09"
                      />
                    </label>
                    <label>
                      Capacity
                      <input
                        name="capacity"
                        type="number"
                        min={1}
                        max={999}
                        required
                        defaultValue={editingTable?.capacity ?? 4}
                      />
                    </label>
                    <div className="form-actions form-wide">
                      <button disabled={busy}>
                        {editingTable ? 'Update table' : 'Save table'}
                      </button>
                      {editingTable && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditingTable(null)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </form>
                )}
                {!tables.length ? (
                  <p className="empty-state">No dining tables configured.</p>
                ) : (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Branch</th>
                          <th>Code</th>
                          <th className="num-cell">Capacity</th>
                          <th>Status</th>
                          {canTablesManage && <th>Actions</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {tables.map((t) => (
                          <tr key={t.id}>
                            <td>{t.branchName}</td>
                            <td>{t.tableCode}</td>
                            <td className="num-cell">{t.capacity}</td>
                            <td>
                              <span
                                className={
                                  t.status !== 'active'
                                    ? 'status-pill'
                                    : t.occupied
                                      ? 'status-pill warn'
                                      : 'status-pill ok'
                                }
                              >
                                {t.status !== 'active'
                                  ? 'inactive'
                                  : t.occupied
                                    ? 'occupied'
                                    : 'active'}
                              </span>
                            </td>
                            {canTablesManage && (
                              <td>
                                <div className="form-actions">
                                  <button
                                    type="button"
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() => setEditingTable(t)}
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() => void toggleTable(t)}
                                  >
                                    {t.status === 'active' ? 'Deactivate' : 'Activate'}
                                  </button>
                                </div>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {tab === 'modifiers' && (
              <>
                {canModManage && (
                  <form
                    key={editingGroup?.id ?? 'new-group'}
                    className="area-form"
                    onSubmit={(e) => void saveGroup(e)}
                  >
                    <h2 className="form-wide">
                      {editingGroup ? 'Edit modifier group' : 'Add modifier group'}
                    </h2>
                    <label>
                      Group name
                      <input
                        name="name"
                        required
                        maxLength={191}
                        defaultValue={editingGroup?.name ?? ''}
                        placeholder="e.g. Spice level"
                      />
                    </label>
                    <label>
                      Min select
                      <input
                        name="minSelect"
                        type="number"
                        min={0}
                        max={100}
                        defaultValue={editingGroup?.minSelect ?? 0}
                      />
                    </label>
                    <label>
                      Max select (blank = unlimited)
                      <input
                        name="maxSelect"
                        type="number"
                        min={0}
                        max={100}
                        defaultValue={editingGroup?.maxSelect ?? ''}
                      />
                    </label>
                    <label>
                      Sort order
                      <input
                        name="sortOrder"
                        type="number"
                        min={0}
                        max={9999}
                        defaultValue={editingGroup?.sortOrder ?? 0}
                      />
                    </label>
                    <label className="check-field">
                      <input
                        name="isRequired"
                        type="checkbox"
                        defaultChecked={editingGroup?.isRequired ?? false}
                      />{' '}
                      Required selection
                    </label>
                    <div className="form-actions form-wide">
                      <button disabled={busy}>
                        {editingGroup ? 'Update group' : 'Save group'}
                      </button>
                      {editingGroup && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditingGroup(null)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </form>
                )}

                <h2>Modifier groups &amp; options</h2>
                {!modGroups.length ? (
                  <p className="empty-state">No modifier groups configured.</p>
                ) : (
                  modGroups.map((group) => (
                    <div className="ops-card" key={group.id}>
                      <div className="ops-card-head">
                        <div>
                          <strong>{group.name}</strong>{' '}
                          <span
                            className={group.status === 'active' ? 'status-pill ok' : 'status-pill'}
                          >
                            {group.status}
                          </span>
                          <div className="ops-meta">
                            {group.isRequired ? 'Required' : 'Optional'} · Min {group.minSelect} ·
                            Max {group.maxSelect ?? 'Unlimited'}
                          </div>
                        </div>
                        {canModManage && (
                          <div className="form-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => setEditingOption({ groupId: group.id, option: null })}
                            >
                              + Add option
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => setEditingGroup(group)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => void toggleGroup(group)}
                            >
                              {group.status === 'active' ? 'Deactivate' : 'Activate'}
                            </button>
                          </div>
                        )}
                      </div>
                      {!group.options.length ? (
                        <p className="ops-meta">No options in this group yet.</p>
                      ) : (
                        <div className="area-table">
                          <table>
                            <thead>
                              <tr>
                                <th>Option</th>
                                <th className="num-cell">Price delta</th>
                                <th>Status</th>
                                {canModManage && <th>Actions</th>}
                              </tr>
                            </thead>
                            <tbody>
                              {group.options.map((opt) => (
                                <tr key={opt.id}>
                                  <td>{opt.name}</td>
                                  <td className="num-cell">
                                    {formatMinor(opt.priceDeltaMinor, currency)}
                                  </td>
                                  <td>
                                    <span
                                      className={
                                        opt.status === 'active' ? 'status-pill ok' : 'status-pill'
                                      }
                                    >
                                      {opt.status}
                                    </span>
                                  </td>
                                  {canModManage && (
                                    <td>
                                      <div className="form-actions">
                                        <button
                                          type="button"
                                          className="secondary"
                                          disabled={busy}
                                          onClick={() =>
                                            setEditingOption({ groupId: group.id, option: opt })
                                          }
                                        >
                                          Edit
                                        </button>
                                        <button
                                          type="button"
                                          className="secondary"
                                          disabled={busy}
                                          onClick={() => void toggleOption(opt)}
                                        >
                                          {opt.status === 'active' ? 'Deactivate' : 'Activate'}
                                        </button>
                                      </div>
                                    </td>
                                  )}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ))
                )}

                <h2>Product modifier assignments</h2>
                {!modProducts.length ? (
                  <p className="empty-state">No products found.</p>
                ) : (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Product</th>
                          <th>Assigned groups</th>
                          {canModManage && <th>Actions</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {modProducts.map((p) => (
                          <tr key={p.id}>
                            <td>
                              {p.name} <span className="ops-meta">({p.code})</span>
                            </td>
                            <td>
                              {p.assignedGroupIds.length
                                ? p.assignedGroupIds
                                    .map((gid) => modGroups.find((g) => g.id === gid)?.name ?? gid)
                                    .join(', ')
                                : 'None'}
                            </td>
                            {canModManage && (
                              <td>
                                <button
                                  type="button"
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() => {
                                    setAssignProduct(p);
                                    setSelectedGroupIds([...p.assignedGroupIds]);
                                  }}
                                >
                                  Assign groups
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {tab === 'customers' && (
              <>
                {(canCustCreate || (editingCustomer && canCustUpdate)) && (
                  <form
                    key={editingCustomer?.id ?? 'new-customer'}
                    className="area-form"
                    onSubmit={(e) => void saveCustomer(e)}
                  >
                    <h2 className="form-wide">
                      {editingCustomer ? 'Edit customer' : 'Add customer'}
                    </h2>
                    <label>
                      Name
                      <input
                        name="name"
                        required
                        maxLength={191}
                        defaultValue={editingCustomer?.name ?? ''}
                      />
                    </label>
                    <label>
                      Phone
                      <input
                        name="phone"
                        required={!editingCustomer}
                        maxLength={50}
                        defaultValue={editingCustomer?.phone ?? ''}
                      />
                    </label>
                    {editingCustomer && (
                      <label>
                        Email
                        <input
                          name="email"
                          type="email"
                          maxLength={191}
                          defaultValue={editingCustomer.email}
                        />
                      </label>
                    )}
                    <div className="form-actions form-wide">
                      <button disabled={busy}>
                        {editingCustomer ? 'Update customer' : 'Save customer'}
                      </button>
                      {editingCustomer && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditingCustomer(null)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </form>
                )}
                <div className="area-toolbar">
                  <input
                    type="search"
                    aria-label="Search customers"
                    placeholder="Search name, phone, or email"
                    value={custSearch}
                    onChange={(e) => setCustSearch(e.target.value)}
                  />
                </div>
                {!customers.length ? (
                  <p className="empty-state">No customers found.</p>
                ) : (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Code</th>
                          <th>Name</th>
                          <th>Phone</th>
                          <th>Email</th>
                          {canCustUpdate && <th>Actions</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {customers.map((c) => (
                          <tr key={c.id}>
                            <td>{c.code}</td>
                            <td>{c.name}</td>
                            <td>{c.phone || '—'}</td>
                            <td>{c.email || '—'}</td>
                            {canCustUpdate && (
                              <td>
                                <button
                                  type="button"
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() => setEditingCustomer(c)}
                                >
                                  Edit
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>

      {editingOption && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={editingOption.option ? 'Edit modifier option' : 'Add modifier option'}
            onSubmit={(e) => void saveOption(e)}
          >
            <h2>{editingOption.option ? 'Edit option' : 'Add modifier option'}</h2>
            <label>
              Option name
              <input
                name="name"
                required
                maxLength={191}
                defaultValue={editingOption.option?.name ?? ''}
              />
            </label>
            <label>
              Price delta ({currency})
              <input
                name="price"
                inputMode="decimal"
                defaultValue={
                  editingOption.option ? minorToInput(editingOption.option.priceDeltaMinor) : '0.00'
                }
              />
            </label>
            <label>
              Sort order
              <input
                name="sortOrder"
                type="number"
                min={0}
                max={9999}
                defaultValue={editingOption.option?.sortOrder ?? 0}
              />
            </label>
            <div className="form-actions">
              <button disabled={busy}>
                {editingOption.option ? 'Update option' : 'Save option'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setEditingOption(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {assignProduct && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Assign modifier groups to ${assignProduct.name}`}
            onSubmit={(e) => void saveAssignments(e)}
          >
            <h2>Assign modifier groups</h2>
            <p className="ops-meta">
              Product: <strong>{assignProduct.name}</strong>
            </p>
            {!modGroups.length ? (
              <p className="empty-state">Create a modifier group first.</p>
            ) : (
              <fieldset>
                <legend>Modifier groups</legend>
                {modGroups.map((g) => (
                  <label key={g.id}>
                    <input
                      type="checkbox"
                      checked={selectedGroupIds.includes(g.id)}
                      onChange={(e) =>
                        setSelectedGroupIds((cur) =>
                          e.target.checked ? [...cur, g.id] : cur.filter((id) => id !== g.id),
                        )
                      }
                    />{' '}
                    {g.name} ({g.status})
                  </label>
                ))}
              </fieldset>
            )}
            <div className="form-actions">
              <button disabled={busy}>Save assignments</button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setAssignProduct(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
