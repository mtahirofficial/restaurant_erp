'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useUrlTab } from './use-url-tab';
import {
  formatMinor,
  parseMinorUnits,
  workspaceRequest,
  type WorkspaceRow,
} from './workspace-data';

type PurchaseTab = 'suppliers' | 'orders' | 'receive' | 'payments' | 'returns';
const PURCHASE_TABS: readonly PurchaseTab[] = [
  'receive',
  'orders',
  'payments',
  'returns',
  'suppliers',
];

function newOpId() {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusPill(status: string) {
  if (['received', 'active', 'finalized', 'approved'].includes(status)) return 'status-pill ok';
  if (['partially_received', 'draft'].includes(status)) return 'status-pill warn';
  if (status === 'inactive') return 'status-pill danger';
  return 'status-pill';
}

export function PurchasingOpsPanel({ access, currency }: { access: string[]; currency: string }) {
  const [tab, setTab] = useUrlTab<PurchaseTab>('tab', PURCHASE_TABS, 'receive');
  const [suppliers, setSuppliers] = useState<WorkspaceRow[]>([]);
  const [locations, setLocations] = useState<WorkspaceRow[]>([]);
  const [ingredients, setIngredients] = useState<WorkspaceRow[]>([]);
  const [units, setUnits] = useState<WorkspaceRow[]>([]);
  const [pos, setPos] = useState<WorkspaceRow[]>([]);
  const [invoices, setInvoices] = useState<WorkspaceRow[]>([]);
  const [payments, setPayments] = useState<WorkspaceRow[]>([]);
  const [returns, setReturns] = useState<WorkspaceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [syncStale, setSyncStale] = useState(false);

  const poOpRef = useRef(newOpId());
  const recOpRef = useRef(newOpId());
  const payOpRef = useRef(newOpId());
  const retOpRef = useRef(newOpId());

  // Supplier create/edit
  const [editingSup, setEditingSup] = useState<WorkspaceRow | null>(null);
  const [supForm, setSupForm] = useState({
    name: '',
    code: '',
    phone: '',
    email: '',
    category: '',
    contactPerson: '',
    paymentTermsDays: '0',
    status: 'active',
  });

  // PO create
  const [poForm, setPoForm] = useState({
    supplierId: '',
    locationId: '',
    expectedAt: '',
    notes: '',
    ingredientId: '',
    purchaseQuantity: '',
    purchaseUnitId: '',
    unitCost: '',
  });

  // Receive form
  const [recForm, setRecForm] = useState({
    supplierId: '',
    purchaseOrderId: '',
    locationId: '',
    invoiceNumber: '',
    discount: '0',
    tax: '0',
    charges: '0',
    ingredientId: '',
    purchaseQuantity: '',
    purchaseUnitId: '',
    unitPrice: '',
    lineDiscount: '0',
  });

  // Payment form
  const [payForm, setPayForm] = useState({
    purchaseInvoiceId: '',
    amount: '',
    method: 'bank_transfer',
    reference: '',
    notes: '',
  });

  // Return form
  const [retForm, setRetForm] = useState({
    purchaseInvoiceId: '',
    purchaseInvoiceItemId: '',
    returnedQuantity: '',
    reason: 'damaged',
    notes: '',
  });

  const canSupCreate = access.includes('suppliers.create');
  const canSupUpdate = access.includes('suppliers.update');
  const canPoCreate = access.includes('purchases.create');
  const canPoApprove = access.includes('purchases.approve');
  const canReceive = access.includes('purchases.receive');
  const canPay = access.includes('purchases.payment.create');
  const canReturn = access.includes('purchases.return.create');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [supRes, poRes, purRes, payRes, retRes, locRes, unitRes] = await Promise.all([
        access.includes('suppliers.view')
          ? workspaceRequest('management/suppliers')
          : Promise.resolve({ suppliers: [] }),
        workspaceRequest('management/purchase-orders'),
        workspaceRequest('management/purchases'),
        workspaceRequest('management/supplier-payments'),
        workspaceRequest('management/supplier-returns'),
        access.includes('inventory.view')
          ? workspaceRequest('management/inventory/locations')
          : Promise.resolve({ locations: [] }),
        access.includes('inventory.view') || access.includes('ingredients.view')
          ? workspaceRequest('management/units')
          : Promise.resolve({ units: [] }),
      ]);
      setSuppliers((supRes.suppliers ?? []) as WorkspaceRow[]);
      setPos((poRes.purchaseOrders ?? []) as WorkspaceRow[]);
      setInvoices((purRes.purchases ?? []) as WorkspaceRow[]);
      setPayments((payRes.payments ?? []) as WorkspaceRow[]);
      setReturns((retRes.returns ?? []) as WorkspaceRow[]);
      const locs = (locRes.locations ?? []) as WorkspaceRow[];
      setLocations(locs);
      setUnits((unitRes.units ?? []) as WorkspaceRow[]);
      if (locs.length === 1) {
        const only = String(locs[0]!.id);
        setPoForm((f) => (f.locationId ? f : { ...f, locationId: only }));
        setRecForm((f) => (f.locationId ? f : { ...f, locationId: only }));
      }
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
      setError(cause instanceof Error ? cause.message : 'Could not load purchasing data.');
    } finally {
      setLoading(false);
    }
  }, [access]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onSynced = () => {
      const dirty = Boolean(
        supForm.name ||
        poForm.purchaseQuantity ||
        recForm.invoiceNumber ||
        payForm.amount ||
        retForm.returnedQuantity,
      );
      if (dirty) setSyncStale(true);
      else void loadAll();
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [
    loadAll,
    payForm.amount,
    poForm.purchaseQuantity,
    recForm.invoiceNumber,
    retForm.returnedQuantity,
    supForm.name,
  ]);

  function invoicePaidAndReturned(invoiceId: string) {
    const paid = payments
      .filter((p) => String(p.purchase_invoice_id) === invoiceId)
      .reduce((s, p) => s + BigInt(String(p.amount_minor ?? 0)), 0n);
    const returned = returns
      .filter((r) => String(r.purchase_invoice_id) === invoiceId)
      .reduce((s, r) => s + BigInt(String(r.credit_minor ?? 0)), 0n);
    return { paid, returned };
  }

  async function saveSupplier(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (editingSup) {
        await workspaceRequest(
          `management/suppliers/${encodeURIComponent(String(editingSup.id))}`,
          'PATCH',
          {
            name: supForm.name.trim(),
            phone: supForm.phone.trim() || null,
            email: supForm.email.trim() || null,
            category: supForm.category.trim() || null,
            contactPerson: supForm.contactPerson.trim() || null,
            paymentTermsDays: Number(supForm.paymentTermsDays || 0),
            status: supForm.status,
          },
        );
        setNotice(`Supplier "${supForm.name.trim()}" updated.`);
      } else {
        await workspaceRequest('management/suppliers', 'POST', {
          name: supForm.name.trim(),
          code: supForm.code.trim(),
          phone: supForm.phone.trim() || null,
          email: supForm.email.trim() || null,
        });
        setNotice(`Supplier "${supForm.name.trim()}" created.`);
      }
      setEditingSup(null);
      setSupForm({
        name: '',
        code: '',
        phone: '',
        email: '',
        category: '',
        contactPerson: '',
        paymentTermsDays: '0',
        status: 'active',
      });
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save supplier.');
    } finally {
      setBusy(false);
    }
  }

  async function createPo(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const unitCostMinor = parseMinorUnits(poForm.unitCost.trim() || '0');
      const res = await workspaceRequest('management/purchase-orders', 'POST', {
        purchaseOrderId: poOpRef.current,
        supplierId: poForm.supplierId,
        locationId: poForm.locationId,
        ...(poForm.expectedAt
          ? { expectedAt: new Date(`${poForm.expectedAt}T12:00:00Z`).toISOString() }
          : {}),
        ...(poForm.notes.trim() ? { notes: poForm.notes.trim() } : {}),
        lines: [
          {
            ingredientId: poForm.ingredientId,
            purchaseQuantity: poForm.purchaseQuantity.trim(),
            ...(poForm.purchaseUnitId ? { purchaseUnitId: poForm.purchaseUnitId } : {}),
            unitCostPaisa: unitCostMinor,
          },
        ],
      });
      poOpRef.current = newOpId();
      setPoForm((f) => ({ ...f, purchaseQuantity: '', unitCost: '', notes: '' }));
      setNotice(
        res.alreadyCreated
          ? 'Purchase order was already created.'
          : `Created draft PO ${String(res.orderNumber)}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create purchase order.');
    } finally {
      setBusy(false);
    }
  }

  async function approvePo(po: WorkspaceRow) {
    if (busy) return;
    if (!window.confirm(`Approve purchase order ${String(po.order_number)}?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest(
        `management/purchase-orders/${encodeURIComponent(String(po.id))}/approve`,
        'POST',
      );
      setNotice(
        res.alreadyApproved
          ? 'Purchase order was already approved.'
          : `PO ${String(po.order_number)} approved.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not approve purchase order.');
    } finally {
      setBusy(false);
    }
  }

  async function receivePurchase(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (
      !window.confirm(
        `Receive invoice ${recForm.invoiceNumber.trim()} into stock? This posts inventory movements and updates WAC.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/purchases/receive', 'POST', {
        receiptId: recOpRef.current,
        supplierId: recForm.supplierId,
        ...(recForm.purchaseOrderId ? { purchaseOrderId: recForm.purchaseOrderId } : {}),
        locationId: recForm.locationId,
        invoiceNumber: recForm.invoiceNumber.trim(),
        discountMinor: parseMinorUnits(recForm.discount.trim() || '0'),
        taxMinor: parseMinorUnits(recForm.tax.trim() || '0'),
        additionalChargesMinor: parseMinorUnits(recForm.charges.trim() || '0'),
        lines: [
          {
            ingredientId: recForm.ingredientId,
            purchaseQuantity: recForm.purchaseQuantity.trim(),
            ...(recForm.purchaseUnitId ? { purchaseUnitId: recForm.purchaseUnitId } : {}),
            purchaseUnitPriceMinor: parseMinorUnits(recForm.unitPrice.trim()),
            lineDiscountMinor: parseMinorUnits(recForm.lineDiscount.trim() || '0'),
          },
        ],
      });
      recOpRef.current = newOpId();
      setRecForm((f) => ({
        ...f,
        invoiceNumber: '',
        purchaseQuantity: '',
        unitPrice: '',
        lineDiscount: '0',
        discount: '0',
        tax: '0',
        charges: '0',
      }));
      setNotice(
        res.alreadyReceived
          ? 'Invoice was already received (duplicate prevented).'
          : `Received ${String(res.invoiceNumber)} · Total ${formatMinor(res.totalMinor, currency)}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not receive purchase.');
    } finally {
      setBusy(false);
    }
  }

  async function recordPayment(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (
      !window.confirm(
        `Record supplier payment of ${currency} ${payForm.amount.trim()} against the selected invoice?`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/supplier-payments', 'POST', {
        paymentId: payOpRef.current,
        purchaseInvoiceId: payForm.purchaseInvoiceId,
        amountMinor: parseMinorUnits(payForm.amount.trim()),
        method: payForm.method,
        ...(payForm.reference.trim() ? { reference: payForm.reference.trim() } : {}),
        ...(payForm.notes.trim() ? { notes: payForm.notes.trim() } : {}),
      });
      payOpRef.current = newOpId();
      setPayForm((f) => ({ ...f, amount: '', reference: '', notes: '' }));
      setNotice(
        res.alreadyRecorded
          ? 'Payment was already recorded.'
          : `Payment recorded · Outstanding: ${formatMinor(res.outstandingAfterMinor, currency)}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not record payment.');
    } finally {
      setBusy(false);
    }
  }

  async function submitReturn(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (
      !window.confirm(
        `Finalize supplier return of ${retForm.returnedQuantity.trim()} unit(s)? This deducts stock at historical purchase cost.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await workspaceRequest('management/supplier-returns', 'POST', {
        returnId: retOpRef.current,
        purchaseInvoiceId: retForm.purchaseInvoiceId,
        reason: retForm.reason.trim(),
        ...(retForm.notes.trim() ? { notes: retForm.notes.trim() } : {}),
        lines: [
          {
            purchaseInvoiceItemId: retForm.purchaseInvoiceItemId,
            returnedQuantity: retForm.returnedQuantity.trim(),
          },
        ],
      });
      retOpRef.current = newOpId();
      setRetForm((f) => ({ ...f, returnedQuantity: '', notes: '' }));
      setNotice(
        res.alreadyReturned
          ? 'Return was already finalized.'
          : `Return ${String(res.returnNumber)} finalized · Credit ${formatMinor(res.creditMinor, currency)}.`,
      );
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not finalize supplier return.');
    } finally {
      setBusy(false);
    }
  }

  const selectedRetInvoice = invoices.find((i) => String(i.id) === retForm.purchaseInvoiceId);
  const selectedRetItems = (selectedRetInvoice?.items ?? []) as WorkspaceRow[];
  const activePos = pos.filter((p) =>
    ['approved', 'partially_received'].includes(String(p.status)),
  );

  return (
    <div>
      <div className="subtab-bar" role="tablist" aria-label="Purchasing sections">
        {(
          [
            ['receive', 'Receive & invoices'],
            ['orders', 'Purchase orders'],
            ['payments', 'Payments'],
            ['returns', 'Returns'],
            ['suppliers', 'Suppliers'],
          ] as Array<[PurchaseTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            className="subtab"
            aria-selected={tab === id}
            onClick={() => {
              setTab(id);
              setError('');
              setNotice('');
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {syncStale && (
        <p className="sync-notice" role="status">
          New purchasing updates are available. Unsaved form entries are preserved.{' '}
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

      {loading ? (
        <p>Loading purchasing data…</p>
      ) : (
        <>
          {tab === 'suppliers' && (
            <div>
              <div className="ops-section-head">
                <h2>Suppliers</h2>
                <button type="button" className="secondary" onClick={() => void loadAll()}>
                  Refresh
                </button>
              </div>
              {(canSupCreate || (editingSup && canSupUpdate)) && (
                <form className="area-form" onSubmit={(e) => void saveSupplier(e)}>
                  <strong className="form-wide">
                    {editingSup ? `Edit ${String(editingSup.name)}` : 'Add supplier'}
                  </strong>
                  <label>
                    Name
                    <input
                      required
                      maxLength={191}
                      value={supForm.name}
                      onChange={(e) => setSupForm({ ...supForm, name: e.target.value })}
                    />
                  </label>
                  {!editingSup && (
                    <label>
                      Code
                      <input
                        required
                        pattern="[A-Za-z0-9_\-]{1,40}"
                        value={supForm.code}
                        onChange={(e) => setSupForm({ ...supForm, code: e.target.value })}
                      />
                    </label>
                  )}
                  <label>
                    Phone
                    <input
                      maxLength={191}
                      value={supForm.phone}
                      onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })}
                    />
                  </label>
                  <label>
                    Email
                    <input
                      type="email"
                      maxLength={191}
                      value={supForm.email}
                      onChange={(e) => setSupForm({ ...supForm, email: e.target.value })}
                    />
                  </label>
                  {editingSup && (
                    <>
                      <label>
                        Contact person
                        <input
                          maxLength={191}
                          value={supForm.contactPerson}
                          onChange={(e) =>
                            setSupForm({ ...supForm, contactPerson: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        Category
                        <input
                          maxLength={191}
                          value={supForm.category}
                          onChange={(e) => setSupForm({ ...supForm, category: e.target.value })}
                        />
                      </label>
                      <label>
                        Payment terms (days)
                        <input
                          type="number"
                          min={0}
                          value={supForm.paymentTermsDays}
                          onChange={(e) =>
                            setSupForm({ ...supForm, paymentTermsDays: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        Status
                        <select
                          value={supForm.status}
                          onChange={(e) => setSupForm({ ...supForm, status: e.target.value })}
                        >
                          <option value="active">Active</option>
                          <option value="inactive">Inactive</option>
                        </select>
                      </label>
                    </>
                  )}
                  <div className="form-actions form-wide">
                    <button disabled={busy}>
                      {busy ? 'Saving…' : editingSup ? 'Update supplier' : 'Save supplier'}
                    </button>
                    {editingSup && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setEditingSup(null);
                          setSupForm({
                            name: '',
                            code: '',
                            phone: '',
                            email: '',
                            category: '',
                            contactPerson: '',
                            paymentTermsDays: '0',
                            status: 'active',
                          });
                        }}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </form>
              )}
              {!suppliers.length ? (
                <p className="empty-state">No suppliers found.</p>
              ) : (
                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Code</th>
                        <th>Contact</th>
                        <th>Terms</th>
                        <th>Status</th>
                        {canSupUpdate && <th>Action</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {suppliers.map((s) => (
                        <tr key={String(s.id)}>
                          <td>{String(s.name)}</td>
                          <td>{String(s.code)}</td>
                          <td>{String(s.phone ?? s.email ?? '—')}</td>
                          <td>{String(s.payment_terms_days ?? 0)} d</td>
                          <td>
                            <span className={statusPill(String(s.status))}>{String(s.status)}</span>
                          </td>
                          {canSupUpdate && (
                            <td>
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => {
                                  setEditingSup(s);
                                  setSupForm({
                                    name: String(s.name ?? ''),
                                    code: String(s.code ?? ''),
                                    phone: String(s.phone ?? ''),
                                    email: String(s.email ?? ''),
                                    category: String(s.category ?? ''),
                                    contactPerson: String(s.contact_person ?? ''),
                                    paymentTermsDays: String(s.payment_terms_days ?? 0),
                                    status: String(s.status ?? 'active'),
                                  });
                                }}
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
            </div>
          )}

          {tab === 'orders' && (
            <div>
              <div className="ops-section-head">
                <h2>Purchase orders</h2>
                <button type="button" className="secondary" onClick={() => void loadAll()}>
                  Refresh
                </button>
              </div>
              {canPoCreate && (
                <form className="area-form" onSubmit={(e) => void createPo(e)}>
                  <label>
                    Supplier
                    <select
                      required
                      value={poForm.supplierId}
                      onChange={(e) => setPoForm({ ...poForm, supplierId: e.target.value })}
                    >
                      <option value="" disabled>
                        Select supplier
                      </option>
                      {suppliers
                        .filter((s) => s.status === 'active')
                        .map((s) => (
                          <option key={String(s.id)} value={String(s.id)}>
                            {String(s.name)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    Destination
                    <select
                      required
                      value={poForm.locationId}
                      onChange={(e) => setPoForm({ ...poForm, locationId: e.target.value })}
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
                      value={poForm.ingredientId}
                      onChange={(e) => setPoForm({ ...poForm, ingredientId: e.target.value })}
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
                    Purchase quantity
                    <input
                      required
                      inputMode="decimal"
                      placeholder="10"
                      value={poForm.purchaseQuantity}
                      onChange={(e) => setPoForm({ ...poForm, purchaseQuantity: e.target.value })}
                    />
                  </label>
                  <label>
                    Purchase unit (optional)
                    <select
                      value={poForm.purchaseUnitId}
                      onChange={(e) => setPoForm({ ...poForm, purchaseUnitId: e.target.value })}
                    >
                      <option value="">Ingredient base unit</option>
                      {units.map((u) => (
                        <option key={String(u.id)} value={String(u.id)}>
                          {String(u.name)} ({String(u.code)})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Est. unit cost ({currency})
                    <input
                      required
                      inputMode="decimal"
                      placeholder="0.00"
                      value={poForm.unitCost}
                      onChange={(e) => setPoForm({ ...poForm, unitCost: e.target.value })}
                    />
                  </label>
                  <label>
                    Expected date
                    <input
                      type="date"
                      value={poForm.expectedAt}
                      onChange={(e) => setPoForm({ ...poForm, expectedAt: e.target.value })}
                    />
                  </label>
                  <label className="form-wide">
                    Notes
                    <input
                      maxLength={2000}
                      value={poForm.notes}
                      onChange={(e) => setPoForm({ ...poForm, notes: e.target.value })}
                    />
                  </label>
                  <div className="form-actions form-wide">
                    <button disabled={busy}>{busy ? 'Saving…' : 'Create draft PO'}</button>
                  </div>
                </form>
              )}
              {!pos.length ? (
                <p className="empty-state">No purchase orders created yet.</p>
              ) : (
                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>PO #</th>
                        <th>Supplier</th>
                        <th>Destination</th>
                        <th>Lines (recv / ord)</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pos.map((po) => {
                        const items = (po.items ?? []) as WorkspaceRow[];
                        return (
                          <tr key={String(po.id)}>
                            <td>{String(po.order_number)}</td>
                            <td>{String(po.supplier_name)}</td>
                            <td>{String(po.location_name)}</td>
                            <td>
                              {items
                                .map(
                                  (i) =>
                                    `${String(i.ingredient_name)}: ${String(i.received_quantity)}/${String(i.quantity)}`,
                                )
                                .join(', ')}
                            </td>
                            <td>
                              <span className={statusPill(String(po.status))}>
                                {String(po.status).replace(/_/g, ' ')}
                              </span>
                            </td>
                            <td>
                              {String(po.status) === 'draft' && canPoApprove ? (
                                <button
                                  type="button"
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() => void approvePo(po)}
                                >
                                  Approve
                                </button>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'receive' && (
            <div>
              <div className="ops-section-head">
                <h2>Receive stock & purchase invoices</h2>
                <button type="button" className="secondary" onClick={() => void loadAll()}>
                  Refresh
                </button>
              </div>
              {canReceive && (
                <form className="area-form" onSubmit={(e) => void receivePurchase(e)}>
                  <label>
                    Link PO (optional)
                    <select
                      value={recForm.purchaseOrderId}
                      onChange={(e) => {
                        const pid = e.target.value;
                        const found = activePos.find((p) => String(p.id) === pid);
                        if (found) {
                          const first = ((found.items ?? []) as WorkspaceRow[])[0];
                          setRecForm((f) => ({
                            ...f,
                            purchaseOrderId: pid,
                            supplierId: String(found.supplier_id),
                            locationId: String(found.destination_location_id),
                            ingredientId: first ? String(first.ingredient_id) : f.ingredientId,
                          }));
                        } else {
                          setRecForm((f) => ({ ...f, purchaseOrderId: '' }));
                        }
                      }}
                    >
                      <option value="">Direct purchase (no PO)</option>
                      {activePos.map((p) => (
                        <option key={String(p.id)} value={String(p.id)}>
                          {String(p.order_number)} · {String(p.supplier_name)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Supplier
                    <select
                      required
                      value={recForm.supplierId}
                      onChange={(e) => setRecForm({ ...recForm, supplierId: e.target.value })}
                    >
                      <option value="" disabled>
                        Select supplier
                      </option>
                      {suppliers
                        .filter((s) => s.status === 'active')
                        .map((s) => (
                          <option key={String(s.id)} value={String(s.id)}>
                            {String(s.name)}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    Location
                    <select
                      required
                      value={recForm.locationId}
                      onChange={(e) => setRecForm({ ...recForm, locationId: e.target.value })}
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
                    Invoice number
                    <input
                      required
                      maxLength={128}
                      value={recForm.invoiceNumber}
                      onChange={(e) => setRecForm({ ...recForm, invoiceNumber: e.target.value })}
                    />
                  </label>
                  <label>
                    Ingredient
                    <select
                      required
                      value={recForm.ingredientId}
                      onChange={(e) => setRecForm({ ...recForm, ingredientId: e.target.value })}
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
                      value={recForm.purchaseQuantity}
                      onChange={(e) => setRecForm({ ...recForm, purchaseQuantity: e.target.value })}
                    />
                  </label>
                  <label>
                    Purchase unit (optional)
                    <select
                      value={recForm.purchaseUnitId}
                      onChange={(e) => setRecForm({ ...recForm, purchaseUnitId: e.target.value })}
                    >
                      <option value="">Ingredient base unit</option>
                      {units.map((u) => (
                        <option key={String(u.id)} value={String(u.id)}>
                          {String(u.name)} ({String(u.code)})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Unit price ({currency})
                    <input
                      required
                      inputMode="decimal"
                      placeholder="0.00"
                      value={recForm.unitPrice}
                      onChange={(e) => setRecForm({ ...recForm, unitPrice: e.target.value })}
                    />
                  </label>
                  <label>
                    Line discount ({currency})
                    <input
                      inputMode="decimal"
                      value={recForm.lineDiscount}
                      onChange={(e) => setRecForm({ ...recForm, lineDiscount: e.target.value })}
                    />
                  </label>
                  <label>
                    Invoice discount ({currency})
                    <input
                      inputMode="decimal"
                      value={recForm.discount}
                      onChange={(e) => setRecForm({ ...recForm, discount: e.target.value })}
                    />
                  </label>
                  <label>
                    Tax ({currency})
                    <input
                      inputMode="decimal"
                      value={recForm.tax}
                      onChange={(e) => setRecForm({ ...recForm, tax: e.target.value })}
                    />
                  </label>
                  <label>
                    Freight / charges ({currency})
                    <input
                      inputMode="decimal"
                      value={recForm.charges}
                      onChange={(e) => setRecForm({ ...recForm, charges: e.target.value })}
                    />
                  </label>
                  <div className="form-actions form-wide">
                    <button disabled={busy}>{busy ? 'Receiving…' : 'Receive purchase'}</button>
                  </div>
                </form>
              )}
              {!invoices.length ? (
                <p className="empty-state">No purchase invoices recorded yet.</p>
              ) : (
                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Invoice #</th>
                        <th>Supplier</th>
                        <th>Location</th>
                        <th className="num-cell">Total</th>
                        <th className="num-cell">Paid</th>
                        <th className="num-cell">Returned</th>
                        <th className="num-cell">Outstanding</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {invoices.map((inv) => {
                        const total = BigInt(String(inv.total_minor ?? 0));
                        const { paid, returned } = invoicePaidAndReturned(String(inv.id));
                        const outstanding = total - paid - returned;
                        return (
                          <tr key={String(inv.id)}>
                            <td>{String(inv.invoice_number)}</td>
                            <td>{String(inv.supplier_name)}</td>
                            <td>{String(inv.location_name)}</td>
                            <td className="num-cell">{formatMinor(total.toString(), currency)}</td>
                            <td className="num-cell">{formatMinor(paid.toString(), currency)}</td>
                            <td className="num-cell">
                              {formatMinor(returned.toString(), currency)}
                            </td>
                            <td className="num-cell">
                              {formatMinor(outstanding.toString(), currency)}
                            </td>
                            <td>
                              <span className={statusPill(String(inv.status))}>
                                {String(inv.status)}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'payments' && (
            <div>
              <div className="ops-section-head">
                <h2>Supplier payments</h2>
                <button type="button" className="secondary" onClick={() => void loadAll()}>
                  Refresh
                </button>
              </div>
              {canPay && (
                <form className="area-form" onSubmit={(e) => void recordPayment(e)}>
                  <label>
                    Purchase invoice
                    <select
                      required
                      value={payForm.purchaseInvoiceId}
                      onChange={(e) =>
                        setPayForm({ ...payForm, purchaseInvoiceId: e.target.value })
                      }
                    >
                      <option value="" disabled>
                        Select invoice
                      </option>
                      {invoices.map((inv) => {
                        const { paid, returned } = invoicePaidAndReturned(String(inv.id));
                        const out = BigInt(String(inv.total_minor ?? 0)) - paid - returned;
                        if (out <= 0n) return null;
                        return (
                          <option key={String(inv.id)} value={String(inv.id)}>
                            {String(inv.invoice_number)} · {String(inv.supplier_name)} (Due{' '}
                            {formatMinor(out.toString(), currency)})
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label>
                    Amount ({currency})
                    <input
                      required
                      inputMode="decimal"
                      placeholder="0.00"
                      value={payForm.amount}
                      onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
                    />
                  </label>
                  <label>
                    Method
                    <select
                      value={payForm.method}
                      onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}
                    >
                      <option value="bank_transfer">Bank transfer</option>
                      <option value="cash">Cash</option>
                      <option value="card">Card</option>
                      <option value="other">Other</option>
                    </select>
                  </label>
                  <label>
                    Reference
                    <input
                      maxLength={191}
                      value={payForm.reference}
                      onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })}
                    />
                  </label>
                  <label className="form-wide">
                    Notes
                    <input
                      maxLength={2000}
                      value={payForm.notes}
                      onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })}
                    />
                  </label>
                  <div className="form-actions form-wide">
                    <button disabled={busy}>{busy ? 'Saving…' : 'Record payment'}</button>
                  </div>
                </form>
              )}
              {!payments.length ? (
                <p className="empty-state">No supplier payments recorded yet.</p>
              ) : (
                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Invoice #</th>
                        <th>Supplier</th>
                        <th>Method</th>
                        <th>Reference</th>
                        <th className="num-cell">Amount</th>
                        <th>Paid at</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((p) => (
                        <tr key={String(p.id)}>
                          <td>{String(p.invoice_number)}</td>
                          <td>{String(p.supplier_name)}</td>
                          <td>{String(p.method).replace(/_/g, ' ')}</td>
                          <td>{String(p.reference ?? '—')}</td>
                          <td className="num-cell">{formatMinor(p.amount_minor, currency)}</td>
                          <td>{new Date(String(p.paid_at)).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'returns' && (
            <div>
              <div className="ops-section-head">
                <h2>Supplier returns</h2>
                <button type="button" className="secondary" onClick={() => void loadAll()}>
                  Refresh
                </button>
              </div>
              {canReturn && (
                <form className="area-form" onSubmit={(e) => void submitReturn(e)}>
                  <label>
                    Purchase invoice
                    <select
                      required
                      value={retForm.purchaseInvoiceId}
                      onChange={(e) =>
                        setRetForm({
                          ...retForm,
                          purchaseInvoiceId: e.target.value,
                          purchaseInvoiceItemId: '',
                        })
                      }
                    >
                      <option value="" disabled>
                        Select invoice
                      </option>
                      {invoices.map((inv) => (
                        <option key={String(inv.id)} value={String(inv.id)}>
                          {String(inv.invoice_number)} · {String(inv.supplier_name)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Invoice item
                    <select
                      required
                      value={retForm.purchaseInvoiceItemId}
                      onChange={(e) =>
                        setRetForm({ ...retForm, purchaseInvoiceItemId: e.target.value })
                      }
                    >
                      <option value="" disabled>
                        Select line item
                      </option>
                      {selectedRetItems.map((it) => (
                        <option key={String(it.id)} value={String(it.id)}>
                          {String(it.ingredient_name)} (Recv: {String(it.quantity)})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Return quantity (base unit)
                    <input
                      required
                      inputMode="decimal"
                      value={retForm.returnedQuantity}
                      onChange={(e) => setRetForm({ ...retForm, returnedQuantity: e.target.value })}
                    />
                  </label>
                  <label>
                    Reason
                    <input
                      required
                      maxLength={191}
                      value={retForm.reason}
                      onChange={(e) => setRetForm({ ...retForm, reason: e.target.value })}
                    />
                  </label>
                  <label className="form-wide">
                    Notes
                    <input
                      maxLength={2000}
                      value={retForm.notes}
                      onChange={(e) => setRetForm({ ...retForm, notes: e.target.value })}
                    />
                  </label>
                  <div className="form-actions form-wide">
                    <button disabled={busy}>{busy ? 'Finalizing…' : 'Finalize return'}</button>
                  </div>
                </form>
              )}
              {!returns.length ? (
                <p className="empty-state">No supplier returns recorded yet.</p>
              ) : (
                <div className="area-table">
                  <table>
                    <thead>
                      <tr>
                        <th>Return #</th>
                        <th>Supplier</th>
                        <th>Location</th>
                        <th>Reason</th>
                        <th className="num-cell">Credit</th>
                        <th>Status</th>
                        <th>Date</th>
                      </tr>
                    </thead>
                    <tbody>
                      {returns.map((r) => (
                        <tr key={String(r.id)}>
                          <td>{String(r.return_number)}</td>
                          <td>{String(r.supplier_name)}</td>
                          <td>{String(r.location_name)}</td>
                          <td>{String(r.reason ?? '—')}</td>
                          <td className="num-cell">{formatMinor(r.credit_minor, currency)}</td>
                          <td>
                            <span className={statusPill(String(r.status))}>{String(r.status)}</span>
                          </td>
                          <td>{new Date(String(r.returned_at)).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
