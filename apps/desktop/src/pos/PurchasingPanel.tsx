import React from 'react';
import type { OfflineGrant } from '../auth';
import {
  loadPurchasing,
  paySupplier,
  receivePurchase,
  returnSupplierGoods,
  savePurchaseOrder,
  saveSupplier,
} from './purchasing-repository';

type Data = Awaited<ReturnType<typeof loadPurchasing>>;
type Line = {
  ingredientId: string;
  purchaseQuantity: string;
  conversionFactorScaled: number;
  purchaseUnitId: string | null;
  unitCost: string;
  unitPrice: string;
  lineDiscount: string;
};
const emptyLine = (): Line => ({
  ingredientId: '',
  purchaseQuantity: '',
  conversionFactorScaled: 1_000_000,
  purchaseUnitId: null,
  unitCost: '0',
  unitPrice: '',
  lineDiscount: '0',
});
export function PurchasingPanel({ grant }: { grant: OfflineGrant }) {
  const [data, setData] = React.useState<Data | null>(null),
    [tab, setTab] = React.useState<
      'dashboard' | 'suppliers' | 'orders' | 'receive' | 'payments' | 'returns' | 'create-order'
    >('dashboard'),
    [error, setError] = React.useState(''),
    [notice, setNotice] = React.useState(''),
    [busy, setBusy] = React.useState(false),
    [query, setQuery] = React.useState('');
  const [supplierForm, setSupplierForm] = React.useState({
    id: '',
    code: '',
    name: '',
    category: '',
    contact_person: '',
    phone: '',
    email: '',
    address: '',
    tax_registration: '',
    notes: '',
    payment_terms_days: 0,
  });
  const [supplierModal, setSupplierModal] = React.useState(false);
  const [supplierId, setSupplierId] = React.useState(''),
    [locationId, setLocationId] = React.useState(''),
    [purchaseOrderId, setPurchaseOrderId] = React.useState('');
  const [lines, setLines] = React.useState<Line[]>([emptyLine()]),
    [expectedAt, setExpectedAt] = React.useState(''),
    [invoiceNumber, setInvoiceNumber] = React.useState(''),
    [invoiceDate, setInvoiceDate] = React.useState(new Date().toISOString().slice(0, 10)),
    [invoiceDiscount, setInvoiceDiscount] = React.useState('0'),
    [tax, setTax] = React.useState('0'),
    [charges, setCharges] = React.useState('0'),
    [notes, setNotes] = React.useState('');
  const [payment, setPayment] = React.useState({
    invoiceId: '',
    amount: '',
    method: 'cash',
    reference: '',
    notes: '',
  });
  const [returnForm, setReturnForm] = React.useState({
    invoiceId: '',
    itemId: '',
    ingredientId: '',
    quantity: '',
    reason: 'damaged',
    notes: '',
  });
  const reload = React.useCallback(async () => {
    try {
      setError('');
      const d = await loadPurchasing(grant, locationId);
      setData(d);
      if (!locationId) setLocationId(d.locations[0]?.id ?? '');
      if (!supplierId) setSupplierId(d.suppliers[0]?.id ?? '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Purchasing data unavailable.');
    }
  }, [grant, locationId, supplierId]);
  React.useEffect(() => {
    void reload();
  }, []);
  async function run(fn: () => Promise<unknown>, msg: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setNotice(msg);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Purchase operation failed.');
    } finally {
      setBusy(false);
    }
  }
  const suppliers =
    data?.suppliers.filter((s) =>
      `${s.name} ${s.code} ${s.phone ?? ''}`.toLowerCase().includes(query.toLowerCase()),
    ) ?? [];
  const locationIngredients = data?.ingredients.filter((i) => i.id) ?? [];
  const subtotal = lines.reduce((sum, l) => {
    try {
      const qty = BigInt(l.purchaseQuantity.replace('.', ''));
      const places = (l.purchaseQuantity.split('.')[1] ?? '').length;
      const q = qty * 10n ** BigInt(6 - places);
      const money = BigInt(l.unitPrice || '0');
      const gross = (q * money + 500000n) / 1000000n;
      return sum + gross;
    } catch {
      return sum;
    }
  }, 0n);
  return (
    <div className="purchasing-module">
      <div className="purchase-heading">
        <div>
          <span className="eyebrow">PROCUREMENT · LOCAL SQLITE</span>
          <h2>Suppliers & purchasing</h2>
          <p>
            Receipts update the destination stock location and WAC only when confirmed.{' '}
            {data?.pending ?? 0} changes pending sync.
          </p>
        </div>
        <label>
          Destination
          <select
            value={locationId}
            onChange={(e) => {
              setLocationId(e.target.value);
              void loadPurchasing(grant, e.target.value)
                .then(setData)
                .catch((cause) =>
                  setError(cause instanceof Error ? cause.message : 'Purchasing data unavailable.'),
                );
            }}
          >
            {data?.locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name} · {l.location_type}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <div role="alert" className="error-banner">
          {error}
        </div>
      )}
      {notice && <div className="notice-banner">{notice}</div>}
      <nav className="purchase-tabs">
        {(['dashboard', 'suppliers', 'orders', 'receive', 'payments', 'returns'] as const).map(
          (x) => (
            <button key={x} className={tab === x ? 'selected' : ''} onClick={() => setTab(x)}>
              {x === 'dashboard'
                ? 'Overview'
                : x === 'receive'
                  ? 'Receiving'
                  : x[0]!.toUpperCase() + x.slice(1)}
            </button>
          ),
        )}
      </nav>
      {!data ? (
        <div className="inventory-empty">
          {error
            ? 'Purchasing information could not be loaded.'
            : 'Loading local supplier and purchasing records…'}
        </div>
      ) : (
        <>
          {tab === 'dashboard' && (
            <>
              <div className="inventory-metrics purchase-metrics">
                <article>
                  <small>Suppliers</small>
                  <strong>{data.suppliers.filter((s) => s.status === 'active').length}</strong>
                </article>
                <article>
                  <small>Open orders</small>
                  <strong>
                    {
                      data.orders.filter((x) =>
                        ['draft', 'approved', 'partially_received'].includes(String(x.status)),
                      ).length
                    }
                  </strong>
                </article>
                <article>
                  <small>Invoices</small>
                  <strong>{data.invoices.length}</strong>
                </article>
                <article>
                  <small>Unpaid total</small>
                  <strong>
                    {money(
                      data.invoices.reduce(
                        (a, x) =>
                          a +
                          BigInt(
                            Number(x.total_minor) -
                              Number(x.paid_minor) -
                              Number(x.credit_minor ?? 0),
                          ),
                        0n,
                      ),
                    )}
                  </strong>
                </article>
              </div>
              <PurchaseTable data={data} />
            </>
          )}
          {tab === 'suppliers' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Supplier directory</h2>
                  <p>Supplier records are scoped to this organization.</p>
                </div>
                <input
                  placeholder="Search supplier"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {grant.permissions.includes('suppliers.create') && (
                  <button
                    className="button-primary"
                    onClick={() => {
                      setSupplierForm({
                        id: '',
                        code: '',
                        name: '',
                        category: '',
                        contact_person: '',
                        phone: '',
                        email: '',
                        address: '',
                        tax_registration: '',
                        notes: '',
                        payment_terms_days: 0,
                      });
                      setSupplierModal(true);
                    }}
                  >
                    + New supplier
                  </button>
                )}
              </div>
              <table className="inventory-table">
                <thead>
                  <tr>
                    <th>Supplier</th>
                    <th>Category</th>
                    <th>Contact</th>
                    <th>Terms</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {suppliers.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <strong>{s.name}</strong>
                        <br />
                        <small>{s.code}</small>
                      </td>
                      <td>{s.category ?? '—'}</td>
                      <td>
                        {s.contact_person ?? '—'}
                        <br />
                        {s.phone ?? s.email ?? ''}
                      </td>
                      <td>{s.payment_terms_days} days</td>
                      <td>{s.status}</td>
                      <td>
                        {grant.permissions.includes('suppliers.update') && (
                          <button
                            onClick={() => {
                              setSupplierForm({
                                id: s.id,
                                code: s.code,
                                name: s.name,
                                category: s.category ?? '',
                                contact_person: s.contact_person ?? '',
                                phone: s.phone ?? '',
                                email: s.email ?? '',
                                address: s.address ?? '',
                                tax_registration: s.tax_registration ?? '',
                                notes: s.notes ?? '',
                                payment_terms_days: s.payment_terms_days,
                              });
                              setSupplierModal(true);
                            }}
                          >
                            View / edit
                          </button>
                        )}
                        {grant.permissions.includes('suppliers.update') && (
                          <button
                            disabled={busy}
                            onClick={() =>
                              void run(
                                () =>
                                  saveSupplier(grant, {
                                    ...s,
                                    status: s.status === 'active' ? 'inactive' : 'active',
                                  }),
                                `Supplier ${s.status === 'active' ? 'deactivated' : 'activated'}.`,
                              )
                            }
                          >
                            {s.status === 'active' ? 'Deactivate' : 'Activate'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          {tab === 'orders' && (
            <>
              <section className="inventory-panel">
                <div className="inventory-panel-heading">
                  <div>
                    <h2>Purchase orders</h2>
                    <p>
                      Orders do not affect on-hand stock. Approval is required before PO receipts.
                    </p>
                  </div>
                  {grant.permissions.includes('purchases.create') && (
                    <button className="button-primary" onClick={() => setTab('create-order')}>
                      New order
                    </button>
                  )}
                </div>
                <PurchaseOrderTable orders={data.orders} grant={grant} run={run} />
              </section>
            </>
          )}
          {tab === 'receive' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Confirm purchase receipt</h2>
                  <p>Direct purchases and approved order receipts use this receiving form.</p>
                </div>
              </div>
              <div className="purchase-form-grid">
                <label>
                  Supplier
                  <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                    {data.suppliers
                      .filter((s) => s.status === 'active')
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Approved order (optional)
                  <select
                    value={purchaseOrderId}
                    onChange={(e) => setPurchaseOrderId(e.target.value)}
                  >
                    <option value="">Direct branch/warehouse purchase</option>
                    {data.orders
                      .filter(
                        (x) =>
                          ['approved', 'partially_received'].includes(String(x.status)) &&
                          x.destination_location_id === locationId,
                      )
                      .map((x) => (
                        <option key={String(x.id)} value={String(x.id)}>
                          {String(x.order_number)} · {String(x.status)}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Supplier invoice number
                  <input
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    required
                  />
                </label>
                <label>
                  Invoice date
                  <input
                    type="date"
                    value={invoiceDate}
                    onChange={(e) => setInvoiceDate(e.target.value)}
                  />
                </label>
              </div>
              <div className="purchase-lines">
                <div className="purchase-line purchase-line-heading">
                  <span>Ingredient</span>
                  <span>Purchase qty</span>
                  <span>Unit price (PKR)</span>
                  <span>Line discount</span>
                  <span>Actions</span>
                </div>
                {lines.map((line, index) => (
                  <div className="purchase-line" key={index}>
                    <select
                      value={line.ingredientId}
                      onChange={(e) => {
                        const ingredient = data.ingredients.find((x) => x.id === e.target.value);
                        setLines((current) =>
                          current.map((x, i) =>
                            i === index
                              ? {
                                  ...x,
                                  ingredientId: e.target.value,
                                  purchaseUnitId:
                                    ingredient?.purchase_unit_id ??
                                    ingredient?.base_unit_id ??
                                    null,
                                  conversionFactorScaled:
                                    ingredient?.conversion_factor_scaled ?? 1_000_000,
                                }
                              : x,
                          ),
                        );
                      }}
                    >
                      <option value="">Select ingredient</option>
                      {locationIngredients.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name} · base {i.base_unit_name}
                        </option>
                      ))}
                    </select>
                    <input
                      inputMode="decimal"
                      placeholder="Quantity"
                      value={line.purchaseQuantity}
                      onChange={(e) =>
                        setLines((current) =>
                          current.map((x, i) =>
                            i === index ? { ...x, purchaseQuantity: e.target.value } : x,
                          ),
                        )
                      }
                    />
                    <input
                      inputMode="decimal"
                      placeholder="Price per unit"
                      value={line.unitPrice}
                      onChange={(e) =>
                        setLines((current) =>
                          current.map((x, i) =>
                            i === index ? { ...x, unitPrice: e.target.value } : x,
                          ),
                        )
                      }
                    />
                    <input
                      inputMode="decimal"
                      placeholder="Discount"
                      value={line.lineDiscount}
                      onChange={(e) =>
                        setLines((current) =>
                          current.map((x, i) =>
                            i === index ? { ...x, lineDiscount: e.target.value } : x,
                          ),
                        )
                      }
                    />
                    <button
                      onClick={() => setLines((current) => current.filter((_, i) => i !== index))}
                      disabled={lines.length === 1}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                <button onClick={() => setLines((current) => [...current, emptyLine()])}>
                  + Add line
                </button>
              </div>
              <div className="purchase-form-grid">
                <label>
                  Invoice discount
                  <input
                    inputMode="decimal"
                    value={invoiceDiscount}
                    onChange={(e) => setInvoiceDiscount(e.target.value)}
                  />
                </label>
                <label>
                  Tax
                  <input inputMode="decimal" value={tax} onChange={(e) => setTax(e.target.value)} />
                </label>
                <label>
                  Additional charges
                  <input
                    inputMode="decimal"
                    value={charges}
                    onChange={(e) => setCharges(e.target.value)}
                  />
                </label>
                <label>
                  Expected delivery (PO)
                  <input
                    type="date"
                    value={expectedAt}
                    onChange={(e) => setExpectedAt(e.target.value)}
                  />
                </label>
                <label className="span-two">
                  Notes
                  <input value={notes} onChange={(e) => setNotes(e.target.value)} />
                </label>
              </div>
              <div className="purchase-total">
                Line subtotal <strong>{money(subtotal)}</strong>
              </div>
              <button
                className="button-primary"
                disabled={busy || !grant.permissions.includes('purchases.receive')}
                onClick={() =>
                  void run(
                    () =>
                      receivePurchase(grant, {
                        supplierId,
                        locationId,
                        purchaseOrderId: purchaseOrderId || null,
                        invoiceNumber,
                        invoicedAt: invoiceDate,
                        invoiceDiscount,
                        tax,
                        charges,
                        items: lines.map((l) => ({
                          ingredientId: l.ingredientId,
                          purchaseQuantity: l.purchaseQuantity,
                          conversionFactorScaled: l.conversionFactorScaled,
                          purchaseUnitId: l.purchaseUnitId,
                          unitPrice: l.unitPrice,
                          lineDiscount: l.lineDiscount,
                        })),
                      }),
                    'Receipt confirmed: invoice, stock balance, WAC, movements and outbox committed together.',
                  )
                }
              >
                Confirm receipt
              </button>
            </section>
          )}
          {tab === 'payments' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Supplier payments</h2>
                  <p>Payments are append-only and cannot exceed an invoice balance.</p>
                </div>
              </div>
              <div className="purchase-form-grid">
                <label>
                  Invoice
                  <select
                    value={payment.invoiceId}
                    onChange={(e) => {
                      const inv = data.invoices.find((x) => x.id === e.target.value);
                      setPayment({ ...payment, invoiceId: e.target.value });
                      if (inv) setSupplierId(String(inv.supplier_id));
                    }}
                  >
                    <option value="">Choose an invoice</option>
                    {data.invoices.map((x) => (
                      <option key={String(x.id)} value={String(x.id)}>
                        {String(x.invoice_number)} · due{' '}
                        {money(
                          BigInt(
                            Number(x.total_minor) -
                              Number(x.paid_minor) -
                              Number(x.credit_minor ?? 0),
                          ),
                        )}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Amount
                  <input
                    inputMode="decimal"
                    value={payment.amount}
                    onChange={(e) => setPayment({ ...payment, amount: e.target.value })}
                  />
                </label>
                <label>
                  Method
                  <select
                    value={payment.method}
                    onChange={(e) => setPayment({ ...payment, method: e.target.value })}
                  >
                    <option>cash</option>
                    <option>bank_transfer</option>
                    <option>card</option>
                    <option>other</option>
                  </select>
                </label>
                <label>
                  Reference
                  <input
                    value={payment.reference}
                    onChange={(e) => setPayment({ ...payment, reference: e.target.value })}
                  />
                </label>
                <label>
                  Notes
                  <input
                    value={payment.notes}
                    onChange={(e) => setPayment({ ...payment, notes: e.target.value })}
                  />
                </label>
              </div>
              <button
                className="button-primary"
                disabled={busy || !grant.permissions.includes('purchases.payment.create')}
                onClick={() =>
                  void run(
                    () =>
                      paySupplier(grant, {
                        supplierId,
                        invoiceId: payment.invoiceId || null,
                        amount: payment.amount,
                        method: payment.method,
                        paidAt: new Date().toISOString(),
                        reference: payment.reference,
                        notes: payment.notes,
                      }),
                    'Supplier payment recorded locally.',
                  )
                }
              >
                Record payment
              </button>
              <PurchaseTable data={data} />
            </section>
          )}
          {tab === 'returns' && (
            <ReturnPanel
              data={data}
              grant={grant}
              run={run}
              returnForm={returnForm}
              setReturnForm={setReturnForm}
            />
          )}
          {tab === 'create-order' && (
            <section className="inventory-panel">
              <div className="inventory-panel-heading">
                <div>
                  <h2>Create purchase order</h2>
                  <p>
                    Choose branch or central warehouse destination. No inventory is received until
                    confirmed on the Receiving tab.
                  </p>
                </div>
                <button onClick={() => setTab('orders')}>Cancel</button>
              </div>
              <label>
                Supplier
                <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  {data.suppliers
                    .filter((s) => s.status === 'active')
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Expected delivery
                <input
                  type="date"
                  value={expectedAt}
                  onChange={(e) => setExpectedAt(e.target.value)}
                />
              </label>
              <div className="purchase-lines">
                {lines.map((l, i) => (
                  <div className="purchase-line" key={i}>
                    <select
                      value={l.ingredientId}
                      onChange={(e) => {
                        const it = data.ingredients.find((x) => x.id === e.target.value);
                        setLines((a) =>
                          a.map((x, j) =>
                            i === j
                              ? {
                                  ...x,
                                  ingredientId: e.target.value,
                                  purchaseUnitId: it?.purchase_unit_id ?? it?.base_unit_id ?? null,
                                  conversionFactorScaled: it?.conversion_factor_scaled ?? 1_000_000,
                                }
                              : x,
                          ),
                        );
                      }}
                    >
                      <option value="">Ingredient</option>
                      {data.ingredients.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                    <input
                      placeholder="Purchase quantity"
                      value={l.purchaseQuantity}
                      onChange={(e) =>
                        setLines((a) =>
                          a.map((x, j) =>
                            i === j ? { ...x, purchaseQuantity: e.target.value } : x,
                          ),
                        )
                      }
                    />
                    <input
                      placeholder="Unit price PKR"
                      value={l.unitCost}
                      onChange={(e) =>
                        setLines((a) =>
                          a.map((x, j) => (i === j ? { ...x, unitCost: e.target.value } : x)),
                        )
                      }
                    />
                    <button onClick={() => setLines((a) => [...a, emptyLine()])}>Add line</button>
                  </div>
                ))}
              </div>
              <button
                className="button-primary"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      savePurchaseOrder(grant, {
                        supplierId,
                        locationId,
                        expectedAt,
                        notes,
                        items: lines.map((l) => ({
                          ingredientId: l.ingredientId,
                          purchaseQuantity: l.purchaseQuantity,
                          conversionFactorScaled: l.conversionFactorScaled,
                          purchaseUnitId: l.purchaseUnitId,
                          unitCost: l.unitCost,
                        })),
                      }),
                    'Draft purchase order created.',
                  )
                }
              >
                Save draft order
              </button>
            </section>
          )}
        </>
      )}
      {supplierModal && (
        <div className="inventory-modal">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                () =>
                  saveSupplier(grant, {
                    ...supplierForm,
                    payment_terms_days: Number(supplierForm.payment_terms_days),
                  }),
                'Supplier saved locally.',
              );
              setSupplierModal(false);
            }}
          >
            <h2>{supplierForm.id ? 'Supplier details' : 'New supplier'}</h2>
            {(
              [
                'code',
                'name',
                'category',
                'contact_person',
                'phone',
                'email',
                'address',
                'tax_registration',
                'notes',
              ] as const
            ).map((k) => (
              <label key={k}>
                {k.replaceAll('_', ' ')}
                <input
                  value={supplierForm[k]}
                  onChange={(e) => setSupplierForm({ ...supplierForm, [k]: e.target.value })}
                />
              </label>
            ))}
            <label>
              Payment terms (days)
              <input
                type="number"
                min="0"
                value={supplierForm.payment_terms_days}
                onChange={(e) =>
                  setSupplierForm({ ...supplierForm, payment_terms_days: Number(e.target.value) })
                }
              />
            </label>
            <div className="inventory-actions">
              <button type="button" onClick={() => setSupplierModal(false)}>
                Close
              </button>
              <button className="button-primary">Save supplier</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
function money(n: bigint) {
  const sign = n < 0n ? '-' : '';
  if (n < 0n) n = -n;
  return `PKR ${sign}${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
}
function PurchaseOrderTable({
  orders,
  grant,
  run,
}: {
  orders: Record<string, unknown>[];
  grant: OfflineGrant;
  run: (fn: () => Promise<unknown>, msg: string) => Promise<void>;
}) {
  return (
    <table className="inventory-table">
      <thead>
        <tr>
          <th>Order</th>
          <th>Supplier</th>
          <th>Destination</th>
          <th>Expected</th>
          <th>Status</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        {orders.map((o) => (
          <tr key={String(o.id)}>
            <td>{String(o.order_number)}</td>
            <td>{String(o.supplier_name)}</td>
            <td>{String(o.location_name)}</td>
            <td>{o.expected_at ? String(o.expected_at) : '—'}</td>
            <td>{String(o.status)}</td>
            <td>
              {o.status === 'draft' && grant.permissions.includes('purchases.approve') ? (
                <button
                  onClick={() =>
                    void run(
                      () => approvePurchaseOrder(grant, String(o.id)),
                      'Purchase order approved.',
                    )
                  }
                >
                  Approve
                </button>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
import { approvePurchaseOrder } from './purchasing-repository';
function PurchaseTable({ data }: { data: Data }) {
  return (
    <section className="inventory-panel">
      <div className="inventory-panel-heading">
        <div>
          <h2>Recent purchase invoices</h2>
          <p>Operational balances calculated from locally recorded invoices and payments.</p>
        </div>
      </div>
      <table className="inventory-table">
        <thead>
          <tr>
            <th>Invoice</th>
            <th>Supplier</th>
            <th>Destination</th>
            <th>Date</th>
            <th>Total</th>
            <th>Paid</th>
            <th>Outstanding</th>
          </tr>
        </thead>
        <tbody>
          {data.invoices.map((x) => (
            <tr key={String(x.id)}>
              <td>{String(x.invoice_number)}</td>
              <td>{String(x.supplier_name)}</td>
              <td>{String(x.location_name)}</td>
              <td>{new Date(String(x.invoiced_at)).toLocaleDateString()}</td>
              <td>{money(BigInt(Number(x.total_minor)))}</td>
              <td>{money(BigInt(Number(x.paid_minor)))}</td>
              <td>
                {money(
                  BigInt(
                    Number(x.total_minor) - Number(x.paid_minor) - Number(x.credit_minor ?? 0),
                  ),
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Payment history</h3>
      {data.payments.map((p, i) => (
        <p key={String(p.id ?? i)}>
          {String(p.supplier_name)} · {String(p.invoice_number ?? 'Advance')} ·{' '}
          {money(BigInt(Number(p.amount_minor)))} · {String(p.method)}
        </p>
      ))}
    </section>
  );
}
function ReturnPanel({
  data,
  grant,
  run,
  returnForm,
  setReturnForm,
}: {
  data: Data;
  grant: OfflineGrant;
  run: (fn: () => Promise<unknown>, msg: string) => Promise<void>;
  returnForm: {
    invoiceId: string;
    itemId: string;
    ingredientId: string;
    quantity: string;
    reason: string;
    notes: string;
  };
  setReturnForm: React.Dispatch<
    React.SetStateAction<{
      invoiceId: string;
      itemId: string;
      ingredientId: string;
      quantity: string;
      reason: string;
      notes: string;
    }>
  >;
}) {
  return (
    <section className="inventory-panel">
      <div className="inventory-panel-heading">
        <div>
          <h2>Supplier returns</h2>
          <p>
            Returns require original invoice data and sufficient stock at that invoice's receiving
            location.
          </p>
        </div>
      </div>
      <label>
        Original invoice
        <select
          value={returnForm.invoiceId}
          onChange={(e) =>
            setReturnForm({
              ...returnForm,
              invoiceId: e.target.value,
              itemId: '',
              ingredientId: '',
            })
          }
        >
          <option value="">Choose invoice</option>
          {data.invoices.map((x) => (
            <option key={String(x.id)} value={String(x.id)}>
              {String(x.invoice_number)} · {String(x.supplier_name)}
            </option>
          ))}
        </select>
      </label>
      <ReturnItemPicker
        invoiceId={returnForm.invoiceId}
        organizationId={grant.organizationId}
        form={returnForm}
        setForm={setReturnForm}
      />
      <label>
        Quantity to return
        <input
          inputMode="decimal"
          value={returnForm.quantity}
          onChange={(e) => setReturnForm({ ...returnForm, quantity: e.target.value })}
        />
      </label>
      <label>
        Reason
        <select
          value={returnForm.reason}
          onChange={(e) => setReturnForm({ ...returnForm, reason: e.target.value })}
        >
          <option>damaged</option>
          <option>expired</option>
          <option>wrong_item</option>
          <option>quality_issue</option>
          <option>other</option>
        </select>
      </label>
      <label>
        Notes
        <input
          value={returnForm.notes}
          onChange={(e) => setReturnForm({ ...returnForm, notes: e.target.value })}
        />
      </label>
      <button
        className="button-primary"
        disabled={!grant.permissions.includes('purchases.return.create')}
        onClick={() => {
          const inv = data.invoices.find((x) => x.id === returnForm.invoiceId),
            supplier = data.suppliers.find((s) => s.name === inv?.supplier_name),
            location = data.locations.find((l) => l.name === inv?.location_name);
          if (!supplier || !location) {
            return;
          }
          void run(
            () =>
              returnSupplierGoods(grant, {
                supplierId: supplier.id,
                invoiceId: returnForm.invoiceId,
                locationId: location.id,
                reason: returnForm.reason,
                notes: returnForm.notes,
                items: [
                  {
                    invoiceItemId: returnForm.itemId,
                    ingredientId: returnForm.ingredientId,
                    quantity: returnForm.quantity,
                  },
                ],
              }),
            'Supplier return finalized; stock and supplier credit history saved.',
          );
        }}
      >
        Finalize return
      </button>
    </section>
  );
}
function ReturnItemPicker({
  invoiceId,
  organizationId,
  form,
  setForm,
}: {
  invoiceId: string;
  organizationId: string;
  form: {
    invoiceId: string;
    itemId: string;
    ingredientId: string;
    quantity: string;
    reason: string;
    notes: string;
  };
  setForm: React.Dispatch<
    React.SetStateAction<{
      invoiceId: string;
      itemId: string;
      ingredientId: string;
      quantity: string;
      reason: string;
      notes: string;
    }>
  >;
}) {
  const [rows, setRows] = React.useState<
    { id: string; ingredient_id: string; name: string; quantity_scaled: number }[]
  >([]);
  React.useEffect(() => {
    void (async () => {
      if (!invoiceId) return;
      const { initializeLocalDatabase } = await import('../database');
      const db = await initializeLocalDatabase();
      setRows(
        await db.select<typeof rows>(
          `SELECT pii.id,pii.ingredient_id,i.name,pii.quantity_scaled FROM purchase_invoice_items pii JOIN ingredients i ON i.id=pii.ingredient_id WHERE pii.organization_id=? AND pii.purchase_invoice_id=?`,
          [organizationId, invoiceId],
        ),
      );
    })();
  }, [invoiceId, organizationId]);
  return (
    <label>
      Invoice item
      <select
        value={form.itemId}
        onChange={(e) => {
          const r = rows.find((x) => x.id === e.target.value);
          setForm({ ...form, itemId: e.target.value, ingredientId: r?.ingredient_id ?? '' });
        }}
      >
        <option value="">Choose ingredient</option>
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} · received {r.quantity_scaled}
          </option>
        ))}
      </select>
    </label>
  );
}
