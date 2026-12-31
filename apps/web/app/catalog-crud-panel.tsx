'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatMinor, parseMinorUnits, workspaceRequest } from './workspace-data';

type VariantRow = {
  id: string;
  code: string;
  name: string;
  priceMinor: string;
  isActive: boolean;
};
type ProductRow = {
  id: string;
  code: string;
  name: string;
  categoryName: string;
  isActive: boolean;
  kitchenPrintEnabled?: boolean;
  variants: VariantRow[];
};
type IngredientRow = {
  id: string;
  code: string;
  name: string;
  unitName: string;
  description: string;
  minimumStock: string;
  reorderLevel: string;
  isActive: boolean;
};

function minorToInput(minor: string): string {
  const n = BigInt(minor);
  return `${(n / 100n).toString()}.${(n % 100n).toString().padStart(2, '0')}`;
}

export function ProductsManagerPanel({
  access,
  currency,
  onChanged,
}: {
  access: string[];
  currency: string;
  onChanged?: () => void;
}) {
  const canEdit =
    access.includes('products.create') ||
    access.includes('recipes.update') ||
    access.includes('roles.manage');
  const canCreate = access.includes('products.create') || access.includes('roles.manage');

  const [products, setProducts] = useState<ProductRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingProduct, setEditingProduct] = useState<ProductRow | null>(null);
  const [variantModal, setVariantModal] = useState<{
    productId: string;
    productName: string;
    variant: VariantRow | null;
  } | null>(null);

  const load = useCallback(async () => {
    setError('');
    const data = await workspaceRequest('management/products');
    setProducts((data.products ?? []) as ProductRow[]);
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void load()
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load products.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load]);

  async function saveProduct(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editingProduct || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/products/${editingProduct.id}`, 'PATCH', {
        name: String(form.get('name') ?? '').trim(),
        categoryName: String(form.get('categoryName') ?? '').trim(),
        kitchenPrintEnabled: form.get('kitchenPrintEnabled') === 'on',
      });
      setNotice('Product updated.');
      setEditingProduct(null);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update product.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleProduct(p: ProductRow) {
    if (busy) return;
    if (!window.confirm(`${p.isActive ? 'Deactivate' : 'Activate'} product "${p.name}"?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/products/${p.id}`, 'PATCH', { isActive: !p.isActive });
      setNotice(`Product "${p.name}" ${p.isActive ? 'deactivated' : 'activated'}.`);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update product.');
    } finally {
      setBusy(false);
    }
  }

  async function saveVariant(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!variantModal || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const name = String(form.get('name') ?? '').trim();
      const priceMinor = parseMinorUnits(String(form.get('price') ?? '0'));
      if (variantModal.variant) {
        await workspaceRequest(`management/variants/${variantModal.variant.id}`, 'PATCH', {
          name,
          priceMinor,
        });
        setNotice('Variant updated. Historical invoices remain unchanged.');
      } else {
        await workspaceRequest(`management/products/${variantModal.productId}/variants`, 'POST', {
          name,
          code: String(form.get('code') ?? '')
            .trim()
            .toUpperCase(),
          priceMinor,
        });
        setNotice('Variant added.');
      }
      setVariantModal(null);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save variant.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleVariant(v: VariantRow) {
    if (busy) return;
    if (!window.confirm(`${v.isActive ? 'Deactivate' : 'Activate'} variant "${v.name}"?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/variants/${v.id}`, 'PATCH', { isActive: !v.isActive });
      setNotice(`Variant "${v.name}" ${v.isActive ? 'deactivated' : 'activated'}.`);
      await load();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update variant.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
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
      {loading ? (
        <p role="status">Loading products…</p>
      ) : !products.length ? (
        <p className="empty-state">No products found.</p>
      ) : (
        products.map((p) => (
          <div className="ops-card" key={p.id}>
            <div className="ops-card-head">
              <div>
                <strong>{p.name}</strong>{' '}
                <span className="ops-meta">
                  ({p.code} · {p.categoryName || 'Uncategorized'})
                </span>{' '}
                <span className={p.isActive ? 'status-pill ok' : 'status-pill'}>
                  {p.isActive ? 'active' : 'inactive'}
                </span>
                {p.kitchenPrintEnabled && (
                  <>
                    {' '}
                    <span className="status-pill ok">kitchen print</span>
                  </>
                )}
              </div>
              {canEdit && (
                <div className="form-actions">
                  {canCreate && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        setVariantModal({ productId: p.id, productName: p.name, variant: null })
                      }
                    >
                      + Add variant
                    </button>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => setEditingProduct(p)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => void toggleProduct(p)}
                  >
                    {p.isActive ? 'Deactivate' : 'Activate'}
                  </button>
                </div>
              )}
            </div>
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>Variant</th>
                    <th>Code</th>
                    <th className="num-cell">Price</th>
                    <th>Status</th>
                    {canEdit && <th>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {p.variants.map((v) => (
                    <tr key={v.id}>
                      <td>{v.name}</td>
                      <td>{v.code}</td>
                      <td className="num-cell">{formatMinor(v.priceMinor, currency)}</td>
                      <td>
                        <span className={v.isActive ? 'status-pill ok' : 'status-pill'}>
                          {v.isActive ? 'active' : 'inactive'}
                        </span>
                      </td>
                      {canEdit && (
                        <td>
                          <div className="form-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                setVariantModal({
                                  productId: p.id,
                                  productName: p.name,
                                  variant: v,
                                })
                              }
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => void toggleVariant(v)}
                            >
                              {v.isActive ? 'Deactivate' : 'Activate'}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}

      {editingProduct && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ${editingProduct.name}`}
            onSubmit={(e) => void saveProduct(e)}
          >
            <h2>Edit product</h2>
            <label>
              Name
              <input name="name" required maxLength={191} defaultValue={editingProduct.name} />
            </label>
            <label>
              Category
              <input
                name="categoryName"
                maxLength={191}
                defaultValue={editingProduct.categoryName}
              />
            </label>
            <label className="form-checkbox">
              <input
                name="kitchenPrintEnabled"
                type="checkbox"
                defaultChecked={Boolean(editingProduct.kitchenPrintEnabled)}
              />
              <span>Send to kitchen print</span>
            </label>
            <div className="form-actions">
              <button disabled={busy}>Save product</button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setEditingProduct(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {variantModal && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={variantModal.variant ? 'Edit variant' : 'Add variant'}
            onSubmit={(e) => void saveVariant(e)}
          >
            <h2>
              {variantModal.variant ? 'Edit variant' : `Add variant to ${variantModal.productName}`}
            </h2>
            <label>
              Variant name
              <input
                name="name"
                required
                maxLength={191}
                defaultValue={variantModal.variant?.name ?? ''}
              />
            </label>
            {!variantModal.variant && (
              <label>
                Code
                <input name="code" required pattern="[A-Za-z0-9_\-]{1,40}" />
              </label>
            )}
            <label>
              Sale price ({currency})
              <input
                name="price"
                inputMode="decimal"
                required
                defaultValue={
                  variantModal.variant ? minorToInput(variantModal.variant.priceMinor) : ''
                }
              />
            </label>
            <div className="form-actions">
              <button disabled={busy}>
                {variantModal.variant ? 'Save variant' : 'Add variant'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setVariantModal(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export function IngredientsEditor({ onSaved }: { onSaved: () => void }) {
  const [items, setItems] = useState<IngredientRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<IngredientRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setError('');
    const data = await workspaceRequest('management/ingredients');
    setItems((data.ingredients ?? []) as IngredientRow[]);
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void load()
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load ingredients.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load]);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editing || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/ingredients/${editing.id}`, 'PATCH', {
        name: String(form.get('name') ?? '').trim(),
        description: String(form.get('description') ?? '').trim(),
        minimumStock: String(form.get('minimumStock') ?? '0').trim() || '0',
        reorderLevel: String(form.get('reorderLevel') ?? '0').trim() || '0',
      });
      setNotice('Ingredient updated.');
      setEditing(null);
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update ingredient.');
    } finally {
      setBusy(false);
    }
  }

  async function toggle(item: IngredientRow) {
    if (busy) return;
    if (!window.confirm(`${item.isActive ? 'Deactivate' : 'Activate'} ingredient "${item.name}"?`))
      return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`management/ingredients/${item.id}`, 'PATCH', {
        isActive: !item.isActive,
      });
      setNotice(`Ingredient "${item.name}" ${item.isActive ? 'deactivated' : 'activated'}.`);
      await load();
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update ingredient.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ marginTop: 18 }}>
      <h3>Manage ingredients</h3>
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
      {loading ? (
        <p role="status">Loading ingredients…</p>
      ) : !items.length ? (
        <p className="empty-state">No ingredients found.</p>
      ) : (
        <div className="area-table">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Code</th>
                <th>Unit</th>
                <th className="num-cell">Min stock</th>
                <th className="num-cell">Reorder</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{item.code}</td>
                  <td>{item.unitName}</td>
                  <td className="num-cell">{item.minimumStock}</td>
                  <td className="num-cell">{item.reorderLevel}</td>
                  <td>
                    <span className={item.isActive ? 'status-pill ok' : 'status-pill'}>
                      {item.isActive ? 'active' : 'inactive'}
                    </span>
                  </td>
                  <td>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => setEditing(item)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => void toggle(item)}
                      >
                        {item.isActive ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Edit ingredient ${editing.name}`}
            onSubmit={(e) => void save(e)}
          >
            <h2>Edit ingredient</h2>
            <label>
              Name
              <input name="name" required maxLength={191} defaultValue={editing.name} />
            </label>
            <label>
              Description
              <input name="description" maxLength={500} defaultValue={editing.description} />
            </label>
            <label>
              Minimum stock
              <input name="minimumStock" inputMode="decimal" defaultValue={editing.minimumStock} />
            </label>
            <label>
              Reorder level
              <input name="reorderLevel" inputMode="decimal" defaultValue={editing.reorderLevel} />
            </label>
            <div className="form-actions">
              <button disabled={busy}>Save ingredient</button>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => setEditing(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
