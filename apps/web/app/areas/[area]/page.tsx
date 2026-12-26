'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  BranchForm,
  ExpenseForm,
  IngredientForm,
  ProductForm,
  RecipeForm,
} from '../../workspace-forms';
import {
  csrfToken,
  formatMinor,
  tryRefreshSession,
  workspaceRequest as call,
} from '../../workspace-data';
import { buildLoginUrl, currentReturnPath, isAuthStatusError } from '../../auth-redirect';
import { PosMenu } from '../../pos-menu';
import { PrintingSettings } from '../../printing-settings';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
type Row = Record<string, unknown>;
const titles: Record<string, string> = {
  users: 'Users',
  roles: 'Roles',
  inventory: 'Inventory',
  purchases: 'Purchases',
  pos: 'POS orders',
  orders: 'Orders',
  branches: 'Branches',
  recipes: 'Recipes',
  expenses: 'Expenses',
  printing: 'Print history',
};
const permissions: Record<string, string> = {
  users: 'users.view',
  roles: 'roles.view',
  inventory: 'inventory.view',
  purchases: 'purchases.view',
  pos: 'pos.access',
  orders: 'pos.access',
  branches: 'branches.assign',
  recipes: 'recipes.view',
  expenses: 'expenses.view',
  printing: 'printing.history.view',
};
export default function AreaPage() {
  const { area } = useParams<{ area: string }>();
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true);
  const [access, setAccess] = useState<string[]>([]),
    [roles, setRoles] = useState<Row[]>([]),
    [branches, setBranches] = useState<Row[]>([]);
  const [adding, setAdding] = useState(false),
    [refresh, setRefresh] = useState(0),
    [busy, setBusy] = useState(false);
  const [suppliers, setSuppliers] = useState<Row[]>([]),
    [currency, setCurrency] = useState('PKR');
  const [units, setUnits] = useState<Row[]>([]),
    [variants, setVariants] = useState<Row[]>([]),
    [ingredients, setIngredients] = useState<Row[]>([]),
    [categories, setCategories] = useState<string[]>([]);
  const [editingBranch, setEditingBranch] = useState<Row | undefined>(),
    [editingUser, setEditingUser] = useState<Row | undefined>(),
    [productForm, setProductForm] = useState(false),
    [search, setSearch] = useState(''),
    [status, setStatus] = useState('all');
  useEffect(() => {
    setRows([]);
    setSearch('');
    setStatus('all');
  }, [area]);
  useEffect(() => {
    if (area === 'pos' || area === 'printing') return;
    let live = true;
    setLoading(true);
    setError('');
    setAdding(false);
    setProductForm(false);
    setEditingBranch(undefined);
    setEditingUser(undefined);
    void (async () => {
      const hadSession = Boolean(csrfToken());
      let me = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
      if (me.status === 401 && hadSession) {
        const refreshed = await tryRefreshSession();
        if (refreshed) me = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
      }
      if (me.status === 401) {
        router.replace(buildLoginUrl(currentReturnPath(), hadSession ? 'expired' : 'required'));
        return;
      }
      if (!me.ok) throw new Error('Could not verify your session.');
      const profile = await me.json();
      if (!permissions[area] || !profile.user.permissions.includes(permissions[area]))
        throw new Error('Access denied.');
      const path =
        area === 'users' || area === 'roles'
          ? area
          : area === 'expenses'
            ? 'expenses'
            : area === 'branches' || area === 'recipes'
              ? `management/${area}`
              : `management/workspace/${area === 'orders' ? 'pos' : area === 'pos' ? 'catalog' : area}`;
      const data = await call(path);
      if (!live) return;
      setAccess(profile.user.permissions);
      setRows(data[area] ?? data.rows ?? []);
      setSuppliers(data.suppliers ?? []);
      setUnits(data.units ?? []);
      setVariants(data.variants ?? []);
      setIngredients(data.ingredients ?? []);
      setCategories(data.categories ?? []);
      if (area === 'expenses') setBranches(data.branches ?? []);
      setCurrency(data.currency ?? 'PKR');
      if (
        area === 'users' &&
        profile.user.permissions.includes('roles.view') &&
        profile.user.permissions.includes('branches.assign')
      ) {
        const [r, b] = await Promise.all([call('roles'), call('management/branches')]);
        if (live) {
          setRoles(r.roles);
          setBranches(b.branches);
        }
      }
    })()
      .catch((e) => {
        if (!live) return;
        if (isAuthStatusError(e)) {
          router.replace(buildLoginUrl(currentReturnPath(), csrfToken() ? 'expired' : 'required'));
          return;
        }
        setError(e.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [area, refresh, router]);
  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await call('users', 'POST', {
        name: form.get('name'),
        email: form.get('email'),
        password: form.get('password'),
        roleIds: [form.get('role')],
        branchIds: form.getAll('branch'),
      });
      setAdding(false);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create user.');
    } finally {
      setBusy(false);
    }
  }
  async function createSupplier(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await call('management/suppliers', 'POST', Object.fromEntries(form));
      setAdding(false);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save supplier.');
    } finally {
      setBusy(false);
    }
  }
  async function removeUser(id: string, name: string) {
    if (!window.confirm(`Remove access for ${name}? Account history will be retained.`)) return;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${api}/api/users/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: { 'x-csrf-token': csrfToken() },
      });
      if (!response.ok)
        throw new Error((await response.json()).error?.message ?? 'Could not remove user.');
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove user.');
    } finally {
      setBusy(false);
    }
  }
  async function updateUser(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingUser) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await call(`users/${encodeURIComponent(String(editingUser.id))}`, 'PATCH', {
        name: form.get('name'),
        email: form.get('email'),
        status: form.get('status'),
      });
      setEditingUser(undefined);
      setAdding(false);
      setRefresh((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update user.');
    } finally {
      setBusy(false);
    }
  }
  const columns: Record<string, string[]> = {
    users: ['name', 'email', 'status', 'roles'],
    roles: ['name', 'description', 'permissions'],
    inventory: ['name', 'code', 'location', 'quantity', 'unit'],
    purchases: ['invoice_number', 'supplier', 'location', 'total_minor', 'status', 'invoiced_at'],
    pos: [
      'order_number',
      'branch',
      'order_type',
      'status',
      'payment_status',
      'total_minor',
      'created_at',
    ],
    orders: [
      'order_number',
      'branch',
      'order_type',
      'status',
      'payment_status',
      'total_minor',
      'created_at',
    ],
    branches: ['name', 'code', 'timezone', 'status'],
    recipes: ['product_name', 'variant_name', 'version', 'yield_quantity', 'status'],
    expenses: ['category', 'description', 'amount_minor', 'incurred_at'],
    printing: ['print_type', 'document_reference', 'branch', 'status', 'created_at'],
  };
  const filtered = rows.filter((row) => {
    if (status !== 'all' && area === 'orders') {
      const paid = String(row.payment_status).toLowerCase() === 'paid';
      if (status === 'paid' ? !paid : paid || String(row.status).toLowerCase() !== 'draft')
        return false;
    }
    return (
      !search.trim() ||
      (columns[area] ?? []).some((column) =>
        String(row[column] ?? '')
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
      )
    );
  });
  const saved = () => {
    setAdding(false);
    setProductForm(false);
    setEditingBranch(undefined);
    setEditingUser(undefined);
    setRefresh((n) => n + 1);
  };
  const cancel = () => {
    setAdding(false);
    setProductForm(false);
    setEditingBranch(undefined);
    setEditingUser(undefined);
  };
  async function toggleRecipe(row: Row) {
    const nextStatus = row.status === 'active' ? 'inactive' : 'active';
    if (!window.confirm(`Set this recipe to ${nextStatus}?`)) return;
    setBusy(true);
    setError('');
    try {
      await call(`management/recipes/${encodeURIComponent(String(row.id))}`, 'PATCH', {
        status: nextStatus,
      });
      setRefresh((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update recipe.');
    } finally {
      setBusy(false);
    }
  }
  if (area === 'pos') {
    return <PosMenu />;
  }
  if (area === 'printing') {
    return <PrintingSettings />;
  }
  return (
    <main className="dashboard">
      <header>
        <h1>{titles[area] ?? 'Area'}</h1>
        <button className="secondary" onClick={() => setRefresh((n) => n + 1)}>
          Refresh
        </button>
      </header>
      <section>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        {loading ? (
          <p>Loading…</p>
        ) : (
          <>
            <div className="area-toolbar">
              <input
                type="search"
                aria-label={`Search ${titles[area] ?? area}`}
                placeholder="Search…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {area === 'orders' && (
                <select
                  aria-label="Order status"
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                >
                  <option value="all">All</option>
                  <option value="draft">Draft</option>
                  <option value="paid">Paid</option>
                </select>
              )}
            </div>
            {area === 'inventory' && access.includes('ingredients.create') && (
              <button onClick={() => setAdding(!adding)}>
                {adding ? 'Cancel' : '+ Add ingredient'}
              </button>
            )}
            {area === 'branches' && access.includes('branches.assign') && (
              <button
                onClick={() => {
                  if (adding) cancel();
                  else {
                    setEditingBranch(undefined);
                    setAdding(true);
                  }
                }}
              >
                {adding && !editingBranch ? 'Cancel' : '+ Add branch'}
              </button>
            )}
            {area === 'recipes' && access.includes('recipes.create') && (
              <div className="form-actions">
                <button
                  onClick={() => {
                    const wasProduct = productForm;
                    setProductForm(false);
                    setAdding(wasProduct || !adding);
                  }}
                >
                  {adding && !productForm ? 'Cancel' : '+ Add recipe'}
                </button>
                {access.includes('products.create') && (
                  <button
                    className="secondary"
                    onClick={() => {
                      setProductForm(!productForm);
                      setAdding(!productForm);
                    }}
                  >
                    {productForm ? 'Cancel' : '+ Add product'}
                  </button>
                )}
              </div>
            )}
            {area === 'expenses' && access.includes('expenses.create') && (
              <button onClick={() => setAdding(!adding)}>
                {adding ? 'Cancel' : '+ Add expense'}
              </button>
            )}
            {adding && area === 'inventory' && (
              <IngredientForm units={units} onSaved={saved} onCancel={cancel} />
            )}
            {adding && area === 'branches' && (
              <BranchForm
                key={String(editingBranch?.id ?? 'new')}
                branch={editingBranch}
                onSaved={saved}
                onCancel={cancel}
              />
            )}
            {adding && area === 'expenses' && (
              <ExpenseForm
                branches={branches}
                categories={categories}
                onSaved={saved}
                onCancel={cancel}
              />
            )}
            {adding &&
              area === 'recipes' &&
              (productForm ? (
                <ProductForm onSaved={saved} onCancel={cancel} />
              ) : (
                <RecipeForm
                  variants={variants}
                  ingredients={ingredients}
                  onSaved={saved}
                  onCancel={cancel}
                />
              ))}
            {area === 'users' &&
              access.includes('users.create') &&
              access.includes('roles.manage') &&
              roles.length > 0 && (
                <button
                  onClick={() => {
                    if (adding) cancel();
                    else {
                      setEditingUser(undefined);
                      setAdding(true);
                    }
                  }}
                >
                  {adding && !editingUser ? 'Cancel' : '+ Add user'}
                </button>
              )}
            {area === 'purchases' && access.includes('suppliers.create') && (
              <button onClick={() => setAdding(!adding)}>
                {adding ? 'Cancel' : '+ Add supplier'}
              </button>
            )}
            {adding && area === 'users' && editingUser && (
              <form
                key={String(editingUser.id)}
                className="area-form"
                onSubmit={(e) => void updateUser(e)}
              >
                <h2 className="form-wide">Edit user</h2>
                <label>
                  Name
                  <input
                    name="name"
                    required
                    maxLength={191}
                    defaultValue={String(editingUser.name ?? '')}
                  />
                </label>
                <label>
                  Email
                  <input
                    name="email"
                    type="email"
                    required
                    maxLength={191}
                    defaultValue={String(editingUser.email ?? '')}
                  />
                </label>
                <label>
                  Status
                  <select name="status" defaultValue={String(editingUser.status)}>
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </label>
                <div className="form-actions">
                  <button disabled={busy}>Save changes</button>
                  <button type="button" className="secondary" onClick={cancel} disabled={busy}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {adding && area === 'users' && !editingUser && (
              <form className="area-form" onSubmit={(e) => void create(e)}>
                <label>
                  Name
                  <input name="name" required />
                </label>
                <label>
                  Email
                  <input name="email" type="email" required />
                </label>
                <label>
                  Password
                  <input
                    name="password"
                    type="password"
                    minLength={12}
                    required
                    autoComplete="new-password"
                  />
                </label>
                <label>
                  Role
                  <select name="role" required defaultValue="">
                    <option value="" disabled>
                      Select role
                    </option>
                    {roles.map((r) => (
                      <option key={String(r.id)} value={String(r.id)}>
                        {String(r.name)}
                      </option>
                    ))}
                  </select>
                </label>
                <fieldset>
                  <legend>Branches</legend>
                  {branches.map((b) => (
                    <label key={String(b.id)}>
                      <input type="checkbox" name="branch" value={String(b.id)} /> {String(b.name)}
                    </label>
                  ))}
                </fieldset>
                <button disabled={busy}>Save user</button>
              </form>
            )}
            {adding && area === 'purchases' && (
              <form className="area-form" onSubmit={(e) => void createSupplier(e)}>
                <label>
                  Supplier name
                  <input name="name" required maxLength={191} />
                </label>
                <label>
                  Code
                  <input name="code" required pattern="[A-Za-z0-9_-]{1,40}" />
                </label>
                <label>
                  Phone
                  <input name="phone" maxLength={191} />
                </label>
                <label>
                  Email
                  <input name="email" type="email" maxLength={191} />
                </label>
                <button disabled={busy}>Save supplier</button>
              </form>
            )}
            {area === 'purchases' && suppliers.length > 0 && (
              <p>Suppliers · {suppliers.map((s) => String(s.name)).join(', ')}</p>
            )}
            {area === 'pos' && (
              <p>
                Orders shown across your authorized branches. Checkout requires a registered POS
                device.
              </p>
            )}
            {!filtered.length ? (
              <p className="empty-state">No records found.</p>
            ) : (
              <div className="area-table">
                <table>
                  <thead>
                    <tr>
                      {(columns[area] ?? []).map((c) => (
                        <th key={c}>{c.replace(/_/g, ' ')}</th>
                      ))}
                      {((area === 'users' &&
                        (access.includes('users.delete') || access.includes('users.update'))) ||
                        area === 'orders' ||
                        area === 'branches' ||
                        (area === 'recipes' && access.includes('recipes.update'))) && (
                        <th>Actions</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((r, i) => (
                      <tr key={String(r.id ?? i)}>
                        {(columns[area] ?? []).map((c) => (
                          <td key={c}>
                            {Array.isArray(r[c])
                              ? (r[c] as unknown[]).join(', ')
                              : c.endsWith('_minor')
                                ? formatMinor(r[c], String(r.currency_code ?? currency))
                                : String(r[c] ?? '—')}
                          </td>
                        ))}
                        {area === 'users' &&
                          (access.includes('users.delete') || access.includes('users.update')) && (
                            <td>
                              <div className="form-actions">
                                {access.includes('users.update') && (
                                  <button
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() => {
                                      setEditingUser(r);
                                      setAdding(true);
                                      window.scrollTo({ top: 0, behavior: 'smooth' });
                                    }}
                                  >
                                    Edit
                                  </button>
                                )}
                                {access.includes('users.delete') && (
                                  <button
                                    className="secondary"
                                    disabled={busy || r.status !== 'active'}
                                    onClick={() => void removeUser(String(r.id), String(r.name))}
                                  >
                                    Remove
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        {area === 'branches' && (
                          <td>
                            <button
                              className="secondary"
                              onClick={() => {
                                setEditingBranch(r);
                                setAdding(true);
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }}
                            >
                              Edit
                            </button>
                          </td>
                        )}
                        {area === 'recipes' && access.includes('recipes.update') && (
                          <td>
                            <button
                              className="secondary"
                              disabled={busy}
                              onClick={() => void toggleRecipe(r)}
                            >
                              {r.status === 'active' ? 'Deactivate' : 'Activate'}
                            </button>
                          </td>
                        )}
                        {area === 'orders' && (
                          <td>
                            <Link
                              className="area-action-link"
                              href={
                                '/areas/pos?orderId=' +
                                encodeURIComponent(String(r.id)) +
                                '&branchId=' +
                                encodeURIComponent(String(r.branch_id))
                              }
                            >
                              Open in POS
                            </Link>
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
      </section>
    </main>
  );
}
