import React from 'react';
import type { OfflineGrant } from '../auth';
import { loadOrderList, type PosOrderSummary, type PosTable } from './repository';

export type ManagementPageName =
  'branches' | 'users' | 'recipes' | 'orders' | 'reports' | 'expenses';
export { NavigationIcon } from '../../../../packages/ui/src/NavigationIcon';

export function orderTitle(
  name: string | null | undefined,
  table: string | null | undefined,
  fallback: string,
) {
  return [name?.trim(), table ? `Table ${table}` : null].filter(Boolean).join(' · ') || fallback;
}
const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
async function request<T>(
  token: string | null,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  if (!token || !navigator.onLine) throw new Error('Connect to the ERP to manage these settings.');
  const response = await fetch(`${apiUrl}/api/${path}`, {
    method,
    credentials: 'omit',
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as T;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? 'The request could not be completed.');
  return result as T;
}
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : 'The request could not be completed.';
function displayAmount(minor: number) {
  const value = BigInt(minor);
  return `PKR ${(value / 100n).toLocaleString()}.${String(value % 100n).padStart(2, '0')}`;
}
function PageFrame({
  title,
  children,
  action,
}: {
  title: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <main className="management-page">
      <div className="management-inner">
        <header className="management-header">
          <h1>{title}</h1>
          <div className="management-actions">{action}</div>
        </header>
        {children}
      </div>
    </main>
  );
}
export function OrdersPage({
  grant,
  token,
  tables,
  refreshKey = 0,
  onOpen,
}: {
  grant: OfflineGrant;
  token: string | null;
  tables: PosTable[];
  refreshKey?: number;
  onOpen: (order: PosOrderSummary) => void;
}) {
  const [filter, setFilter] = React.useState<'all' | 'draft' | 'paid'>('all');
  const [search, setSearch] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [page, setPage] = React.useState(1);
  const [syncVersion, setSyncVersion] = React.useState(0);
  const [result, setResult] = React.useState<{ orders: PosOrderSummary[]; total: number }>({
    orders: [],
    total: 0,
  });
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const hasLoadedRef = React.useRef(false);
  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(search.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  React.useEffect(() => {
    const onSyncApplied = () => setSyncVersion((current) => current + 1);
    window.addEventListener('desktop-sync-applied', onSyncApplied);
    return () => window.removeEventListener('desktop-sync-applied', onSyncApplied);
  }, []);
  React.useEffect(() => {
    let live = true;
    if (!hasLoadedRef.current) setLoading(true);
    setError('');
    void loadOrderList(grant, token, filter, query, page)
      .then((data) => {
        if (live) {
          setResult(data);
          hasLoadedRef.current = true;
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [grant, token, filter, query, page, refreshKey, syncVersion]);
  return (
    <PageFrame title="Orders">
      <div className="management-toolbar">
        <input
          aria-label="Search orders"
          placeholder="Search customer, table or order ID"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="management-filters">
          {(['all', 'draft', 'paid'] as const).map((f) => (
            <button
              key={f}
              className={filter === f ? 'selected' : ''}
              onClick={() => {
                setFilter(f);
                setPage(1);
              }}
            >
              {f[0]!.toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p role="alert" className="error-banner">
          {error}
        </p>
      )}
      {loading ? (
        <p className="management-empty">Loading orders…</p>
      ) : !result.orders.length ? (
        <p className="management-empty">No matching orders.</p>
      ) : (
        <div className="management-list">
          {result.orders.map((order) => {
            const table = tables.find((t) => t.id === order.dining_table_id)?.code;
            return (
              <button
                className="management-row order-list-row"
                key={order.id}
                onClick={() => onOpen(order)}
              >
                <span>
                  <strong>
                    {orderTitle(
                      order.customer_name_snapshot,
                      table,
                      order.order_type.replace('_', ' '),
                    )}
                  </strong>
                  <small>
                    {order.order_number} · {new Date(order.updated_at).toLocaleString()}
                  </small>
                </span>
                <span className="order-state">
                  {order.status === 'draft'
                    ? 'Draft'
                    : order.status === 'completed'
                      ? 'Completed'
                      : order.status === 'voided'
                        ? 'Voided'
                        : 'Paid'}
                </span>
                <strong>{displayAmount(order.total_minor)}</strong>
              </button>
            );
          })}
        </div>
      )}
      <div className="management-pagination">
        <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
          Previous
        </button>
        <span>
          Page {page} · {result.total} orders
        </span>
        <button disabled={page * 30 >= result.total} onClick={() => setPage((p) => p + 1)}>
          Next
        </button>
      </div>
    </PageFrame>
  );
}

type Branch = { id: string; code: string; name: string; timezone: string; status: string };
type User = {
  id: string;
  username: string;
  email: string;
  name: string;
  status: string;
  roles: string[];
  branchIds: string[];
};
type Role = { id: string; name: string; permissions?: string | null };
type Permission = { code: string; description: string };
const manualPermissionCodes = new Set([
  'pos.order.create',
  'pos.order.finalize',
  'pos.order.complete',
  'pos.order.void',
  'pos.discount.apply',
  'customers.create',
  'customers.update',
  'inventory.view',
  'inventory.cost.view',
  'inventory.adjust',
  'stock.adjust',
  'stock.wastage.create',
  'stock.count.create',
  'stock.count.finalize',
  'ingredients.view',
  'ingredients.create',
  'ingredients.update',
  'ingredients.delete',
  'recipes.view',
  'recipes.create',
  'recipes.update',
  'products.create',
  'suppliers.view',
  'suppliers.create',
  'suppliers.update',
  'purchases.view',
  'purchases.create',
  'purchases.approve',
  'purchases.receive',
  'purchases.payment.create',
  'purchases.return.create',
  'transfers.view',
  'transfers.create',
  'transfers.submit',
  'transfers.approve',
  'transfers.dispatch',
  'transfers.receive',
  'transfers.cancel',
  'transfers.discrepancy.view',
  'transfers.discrepancy.resolve',
  'printing.kitchen',
  'printing.kitchen.reprint',
  'printing.invoice',
  'printing.invoice.reprint',
  'printing.settings',
  'printing.history.view',
  'reports.view',
  'reports.export',
  'expenses.view',
  'expenses.create',
]);

function UserEditor({
  user,
  roles,
  branches,
  permissions,
  permissionCodes,
  setPermissionCodes,
  permissionSearch,
  setPermissionSearch,
  canManagePermissions,
  canManageRoles,
  isOwner,
}: {
  user: User | null;
  roles: Role[];
  branches: Branch[];
  permissions: Permission[];
  permissionCodes: string[];
  setPermissionCodes: React.Dispatch<React.SetStateAction<string[]>>;
  permissionSearch: string;
  setPermissionSearch: (value: string) => void;
  canManagePermissions: boolean;
  canManageRoles: boolean;
  isOwner: boolean;
}) {
  const [selectedRole, setSelectedRole] = React.useState(
    () =>
      roles.find(
        (r) => user?.roles.includes(r.name) && ['owner', 'cashier'].includes(r.name.toLowerCase()),
      )?.id ??
      roles.find((r) => r.name.toLowerCase() === 'cashier')?.id ??
      '',
  );
  const role = roles.find((r) => r.id === selectedRole);
  const ownerRole = role?.name.toLowerCase() === 'owner';
  const inherited = new Set((role?.permissions ?? '').split(',').filter(Boolean));
  const visiblePermissions = permissions.filter(
    (p) => manualPermissionCodes.has(p.code) && (ownerRole || !p.code.startsWith('reports.')),
  );
  const groups = new Map<string, Permission[]>();
  for (const permission of visiblePermissions) {
    const group = permission.code.split('.')[0] || 'other';
    groups.set(group, [...(groups.get(group) ?? []), permission]);
  }
  const query = permissionSearch.trim().toLowerCase();
  return (
    <div className="user-editor">
      <div className="user-editor-card user-editor-primary">
        <section className="user-editor-section">
          <div className="user-section-heading">
            <span className="user-section-number">01</span>
            <div>
              <h3>Account details</h3>
              <p>Identify this team member and set their sign-in details.</p>
            </div>
          </div>
          <div className="user-fields">
            <label>
              Full name
              <input
                name="name"
                required
                maxLength={191}
                defaultValue={user?.name ?? ''}
                placeholder="e.g. Ali Khan"
              />
            </label>
            <label>
              Email address
              <input
                name="email"
                type="email"
                required
                defaultValue={user?.email ?? ''}
                placeholder="name@example.com"
              />
            </label>
            <label>
              {user ? 'New password (optional)' : 'Password'}
              <input
                name="password"
                type="password"
                minLength={12}
                required={!user}
                autoComplete="new-password"
                placeholder="At least 12 characters"
              />
            </label>
            <label>
              Status
              <select name="status" defaultValue={user?.status ?? 'active'}>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </label>
          </div>
        </section>
        {((canManageRoles && roles.length > 0) || branches.length > 0) && (
          <section className="user-editor-section">
            <div className="user-section-heading">
              <span className="user-section-number">02</span>
              <div>
                <h3>Access scope</h3>
                <p>Choose roles and the branches this user can access.</p>
              </div>
            </div>
            <div className="user-scope-grid">
              {canManageRoles && roles.length > 0 && (
                <fieldset className="user-choice-group">
                  <legend>Roles</legend>
                  {roles
                    .filter(
                      (r) =>
                        ['owner', 'cashier'].includes(r.name.toLowerCase()) &&
                        (isOwner || r.name.toLowerCase() !== 'owner'),
                    )
                    .map((r) => (
                      <label className="user-choice" key={r.id}>
                        <input
                          type="radio"
                          name="roleIds"
                          value={r.id}
                          checked={selectedRole === r.id}
                          onChange={() => {
                            setSelectedRole(r.id);
                            setPermissionCodes((current) =>
                              current.filter(
                                (code) =>
                                  !code.startsWith('reports.') &&
                                  !code.startsWith('users.') &&
                                  !code.startsWith('branches.') &&
                                  !code.startsWith('roles.') &&
                                  !code.startsWith('permissions.') &&
                                  !code.startsWith('devices.') &&
                                  code !== 'purchases.reports.view',
                              ),
                            );
                          }}
                        />
                        <span>{r.name}</span>
                      </label>
                    ))}
                </fieldset>
              )}
              {branches.length > 0 && (
                <fieldset className="user-choice-group">
                  <legend>Branches</legend>
                  {branches
                    .filter((b) => b.status === 'active')
                    .map((b) => (
                      <label className="user-choice" key={b.id}>
                        <input
                          type="checkbox"
                          name="branchIds"
                          value={b.id}
                          defaultChecked={user?.branchIds.includes(b.id)}
                        />
                        <span>{b.name}</span>
                        <small>{b.code}</small>
                      </label>
                    ))}
                </fieldset>
              )}
            </div>
          </section>
        )}
      </div>
      {canManagePermissions && (
        <section className="user-editor-card user-editor-section user-editor-secondary">
          <div className="user-section-heading">
            <span className="user-section-number">03</span>
            <div>
              <h3>Individual permissions</h3>
              <p>Role access is selected automatically. Choose additional actions for cashiers.</p>
            </div>
            <span className="user-selected-count">
              {
                visiblePermissions.filter(
                  (p) => ownerRole || inherited.has(p.code) || permissionCodes.includes(p.code),
                ).length
              }{' '}
              selected
            </span>
          </div>
          <input
            className="user-permission-search"
            aria-label="Search permissions"
            placeholder="Search permissions…"
            value={permissionSearch}
            onChange={(e) => setPermissionSearch(e.target.value)}
          />
          <div className="user-permission-groups">
            {[...groups].map(([group, entries]) => {
              const visible = entries.filter((p) =>
                `${p.code} ${p.description}`.toLowerCase().includes(query),
              );
              if (!visible.length) return null;
              const selected = entries.filter(
                (p) => ownerRole || inherited.has(p.code) || permissionCodes.includes(p.code),
              ).length;
              const adjustable = entries.filter((p) => !inherited.has(p.code));
              const allAdjustableSelected = adjustable.every((p) =>
                permissionCodes.includes(p.code),
              );
              return (
                <div className="user-permission-group" key={`${group}-${query}`}>
                  <div className="user-permission-heading">
                    <span>{group.replace(/[_-]/g, ' ')}</span>
                    <small>
                      {selected} / {entries.length}
                    </small>
                  </div>
                  <div className="user-permission-options">
                    {!ownerRole && adjustable.length > 0 && (
                      <button
                        type="button"
                        className="user-group-action"
                        onClick={() =>
                          setPermissionCodes((current) =>
                            allAdjustableSelected
                              ? current.filter((code) => !adjustable.some((p) => p.code === code))
                              : [...new Set([...current, ...adjustable.map((p) => p.code)])],
                          )
                        }
                      >
                        {allAdjustableSelected ? 'Clear group' : 'Select group'}
                      </button>
                    )}
                    {visible.map((p) => (
                      <label className="user-choice" key={p.code} title={p.description}>
                        <input
                          type="checkbox"
                          checked={
                            ownerRole || inherited.has(p.code) || permissionCodes.includes(p.code)
                          }
                          disabled={ownerRole || inherited.has(p.code)}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setPermissionCodes((current) => {
                              if (checked)
                                return [
                                  ...new Set([
                                    ...current,
                                    p.code,
                                    ...(p.code === 'expenses.create' ? ['expenses.view'] : []),
                                  ]),
                                ];
                              return current.filter(
                                (code) =>
                                  code !== p.code &&
                                  !(p.code === 'expenses.view' && code === 'expenses.create'),
                              );
                            });
                          }}
                        />
                        <span>{p.description}</span>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
            {query &&
              !visiblePermissions.some((p) =>
                `${p.code} ${p.description}`.toLowerCase().includes(query),
              ) && <p className="user-no-results">No matching permissions.</p>}
          </div>
        </section>
      )}
    </div>
  );
}
type Recipe = {
  id: string;
  product_variant_id: string;
  product_name: string;
  variant_name: string;
  version: number;
  status: string;
  effective_at: string;
  items: { ingredient_id: string; name: string; quantity: string; unit_name: string }[];
};
type RecipeOptions = {
  recipes: Recipe[];
  variants: { id: string; name: string; product_name: string; code?: string; is_new?: number }[];
  ingredients: { id: string; name: string; unit_name: string }[];
  categories: { id: string; name: string }[];
};
function SearchSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
}) {
  const id = React.useId();
  const selected = options.find((option) => option.id === value)?.label ?? '';
  const [text, setText] = React.useState(selected);
  React.useEffect(() => {
    if (selected) setText(selected);
  }, [selected]);
  return (
    <label>
      {label}
      <input
        required
        list={id}
        value={text}
        placeholder={`Search ${label.toLowerCase()}…`}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          onChange(options.find((option) => option.label === next)?.id ?? '');
        }}
        onBlur={() => {
          if (!value) setText('');
        }}
      />
      <datalist id={id}>
        {options.map((option) => (
          <option key={option.id} value={option.label} />
        ))}
      </datalist>
    </label>
  );
}
function priceToMinor(value: string) {
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value))
    throw new Error('Enter a valid price with up to two decimal places.');
  const [whole, fraction = ''] = value.split('.');
  return (BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}
export function ManagementPage({
  page,
  grant,
  token,
}: {
  page: 'branches' | 'users' | 'recipes';
  grant: OfflineGrant;
  token: string | null;
}) {
  const [branches, setBranches] = React.useState<Branch[]>([]);
  const [users, setUsers] = React.useState<User[]>([]);
  const [roles, setRoles] = React.useState<Role[]>([]);
  const [permissions, setPermissions] = React.useState<Permission[]>([]);
  const [permissionCodes, setPermissionCodes] = React.useState<string[]>([]);
  const [permissionSearch, setPermissionSearch] = React.useState('');
  const [productForm, setProductForm] = React.useState(false);
  const [variantId, setVariantId] = React.useState('');
  const [recipeData, setRecipeData] = React.useState<RecipeOptions>({
    recipes: [],
    variants: [],
    ingredients: [],
    categories: [],
  });
  const [form, setForm] = React.useState(false);
  const [editing, setEditing] = React.useState<Branch | User | null>(null);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [search, setSearch] = React.useState('');
  const [lines, setLines] = React.useState([{ ingredientId: '', quantity: '' }]);
  const [recipeTemplate, setRecipeTemplate] = React.useState<Recipe | null>(null);
  const canCreate =
    page === 'branches'
      ? grant.roles.some((r) => r.toLowerCase() === 'owner') &&
        grant.permissions.includes('branches.assign')
      : grant.permissions.includes(page === 'users' ? 'users.create' : 'recipes.create');
  const canManagePermissions =
    grant.roles.some((role) => role.toLowerCase() === 'owner') &&
    grant.permissions.includes('roles.manage') &&
    grant.permissions.includes('permissions.view');
  const load = React.useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      if (page === 'branches')
        setBranches((await request<{ branches: Branch[] }>(token, 'management/branches')).branches);
      if (page === 'users') {
        setUsers((await request<{ users: User[] }>(token, 'users')).users);
        if (canManagePermissions)
          setPermissions(
            (await request<{ permissions: Permission[] }>(token, 'permissions')).permissions,
          );
        if (grant.permissions.includes('roles.view'))
          setRoles((await request<{ roles: Role[] }>(token, 'roles')).roles);
        if (grant.permissions.includes('branches.assign'))
          setBranches(
            (await request<{ branches: Branch[] }>(token, 'management/branches')).branches,
          );
      }
      if (page === 'recipes')
        setRecipeData(await request<RecipeOptions>(token, 'management/recipes'));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, [page, token, grant.permissions, canManagePermissions]);
  React.useEffect(() => {
    void load();
  }, [load]);
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    if (page === 'users') {
      const role = roles.find((r) => r.id === data.get('roleIds'));
      if (!role) {
        setError('Select Owner or Cashier before saving.');
        return;
      }
      if (role.name.toLowerCase() === 'cashier' && !data.getAll('branchIds').length) {
        setError('Assign the cashier to at least one branch before saving.');
        return;
      }
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (page === 'branches') {
        const body = {
          name: data.get('name'),
          code: data.get('code'),
          timezone: data.get('timezone'),
          status: data.get('status'),
        };
        await request(
          token,
          `management/branches${editing ? '/' + editing.id : ''}`,
          editing ? 'PATCH' : 'POST',
          body,
        );
      } else if (page === 'users') {
        const body = {
          name: data.get('name'),
          email: data.get('email'),
          status: data.get('status'),
          ...(data.get('password') ? { password: data.get('password') } : {}),
        };
        let id = editing?.id;
        if (id) await request(token, `users/${id}`, 'PATCH', body);
        else
          id = (
            await request<{ user: User }>(token, 'users', 'POST', {
              ...body,
              branchIds: data.getAll('branchIds'),
              roleIds: data.getAll('roleIds'),
              ...(canManagePermissions ? { permissionCodes } : {}),
            })
          ).user.id;
        if (editing && grant.permissions.includes('roles.manage') && roles.length)
          await request(token, `users/${id}/roles`, 'PUT', { roleIds: data.getAll('roleIds') });
        if (editing && canManagePermissions)
          await request(token, `users/${id}/permissions`, 'PUT', { permissionCodes });
        const selectedBranches = data.getAll('branchIds').map(String).sort();
        if (
          editing &&
          grant.permissions.includes('branches.assign') &&
          branches.length &&
          selectedBranches.join(',') !== [...(editing as User).branchIds].sort().join(',')
        )
          await request(token, `users/${id}/branches`, 'PUT', {
            branchIds: selectedBranches,
          });
      } else {
        if (!variantId) throw new Error('Select a product variant from the suggestions.');
        await request(token, 'management/recipes', 'POST', {
          variantId,
          items: lines,
        });
      }
      setForm(false);
      setEditing(null);
      setRecipeTemplate(null);
      setVariantId('');
      setLines([{ ingredientId: '', quantity: '' }]);
      setNotice('Saved successfully.');
      await load();
    } catch (err) {
      setError(
        errorText(err) +
          (page === 'users'
            ? ' Check the user list before retrying; account creation and assignments are separate.'
            : ''),
      );
    } finally {
      setBusy(false);
    }
  }
  async function saveProduct(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const result = await request<{ variantId: string }>(token, 'management/products', 'POST', {
        name: fields.get('name'),
        code: fields.get('code'),
        variantName: fields.get('variantName'),
        priceMinor: priceToMinor(String(fields.get('price'))),
        categoryName: String(fields.get('category') ?? '').trim(),
        kitchenPrintEnabled: fields.get('kitchenPrintEnabled') === 'on',
      });
      setVariantId(result.variantId);
      setProductForm(false);
      setForm(true);
      setNotice('Menu product created. Add its recipe ingredients below.');
      try {
        setRecipeData(await request<RecipeOptions>(token, 'management/recipes'));
      } catch {
        setError(
          'Product created, but the product list could not be refreshed. Reopen Recipes before continuing.',
        );
      }
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function editExistingUser(user: User) {
    setBusy(true);
    setError('');
    try {
      const direct = canManagePermissions
        ? (await request<{ permissionCodes: string[] }>(token, `users/${user.id}/permissions`))
            .permissionCodes
        : [];
      setPermissionCodes(direct);
      setPermissionSearch('');
      setEditing(user);
      setForm(true);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function removeUser(user: User) {
    if (!window.confirm(`Remove access for ${user.name}? Their account history will be retained.`))
      return;
    setBusy(true);
    setError('');
    try {
      await request(token, `users/${user.id}`, 'DELETE');
      setNotice('User access removed.');
      await load();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function toggleRecipe(recipe: Recipe) {
    setBusy(true);
    setError('');
    try {
      await request(token, `management/recipes/${recipe.id}`, 'PATCH', {
        status: recipe.status === 'active' ? 'inactive' : 'active',
      });
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const title = page === 'branches' ? 'Branches' : page === 'users' ? 'Users' : 'Recipes';
  const editBranch = editing && page === 'branches' ? (editing as Branch) : null;
  const editUser = editing && page === 'users' ? (editing as User) : null;
  const matches = (value: string) => value.toLowerCase().includes(search.toLowerCase().trim());
  return (
    <PageFrame
      title={title}
      action={
        canCreate && !form && !productForm ? (
          <button
            className="management-primary"
            onClick={() => {
              setEditing(null);
              setRecipeTemplate(null);
              setVariantId('');
              setPermissionCodes([]);
              setPermissionSearch('');
              setLines([{ ingredientId: '', quantity: '' }]);
              setForm(true);
              setError('');
            }}
          >
            + Add {page === 'branches' ? 'branch' : page === 'users' ? 'user' : 'recipe'}
          </button>
        ) : null
      }
    >
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      {notice && <p className="management-notice">{notice}</p>}
      {page === 'recipes' &&
        !form &&
        !productForm &&
        grant.permissions.includes('products.create') && (
          <div className="management-toolbar">
            <button
              type="button"
              onClick={() => {
                setProductForm(true);
                setNotice('');
                setError('');
              }}
            >
              + Add menu product
            </button>
          </div>
        )}
      {productForm ? (
        <form className="management-form" onSubmit={(event) => void saveProduct(event)}>
          <h2>Add menu product</h2>
          <label>
            Product name
            <input name="name" required maxLength={191} />
          </label>
          <label>
            Product code
            <input name="code" required maxLength={40} pattern="[A-Za-z0-9_-]+" />
          </label>
          <label>
            Variant name
            <input name="variantName" required maxLength={191} defaultValue="Regular" />
          </label>
          <label>
            Sale price (PKR)
            <input name="price" required inputMode="decimal" placeholder="0.00" />
          </label>
          <label>
            Category (optional)
            <input
              name="category"
              list="product-categories"
              maxLength={191}
              placeholder="Choose or enter a category"
            />
            <datalist id="product-categories">
              {recipeData.categories?.map((category) => (
                <option key={category.id} value={category.name} />
              ))}
            </datalist>
          </label>
          <label className="form-checkbox">
            <input name="kitchenPrintEnabled" type="checkbox" />
            <span>Send to kitchen print</span>
          </label>
          <div className="management-form-actions">
            <button type="button" onClick={() => setProductForm(false)} disabled={busy}>
              Cancel
            </button>
            <button className="management-primary" disabled={busy}>
              Create product
            </button>
          </div>
        </form>
      ) : form ? (
        <form
          className={page === 'users' ? 'management-form user-management-form' : 'management-form'}
          onSubmit={(e) => void submit(e)}
        >
          <h2>
            {editing ? 'Edit' : 'Add'}{' '}
            {page === 'recipes'
              ? recipeTemplate
                ? 'recipe version'
                : 'recipe'
              : page === 'branches'
                ? 'branch'
                : 'user'}
          </h2>
          {page === 'branches' && (
            <label>
              Name
              <input name="name" required maxLength={191} defaultValue={editing?.name ?? ''} />
            </label>
          )}
          {page === 'branches' && (
            <>
              <label>
                Code
                <input
                  name="code"
                  required
                  pattern="[A-Za-z0-9_-]+"
                  maxLength={40}
                  disabled={!!editing}
                  defaultValue={editBranch?.code ?? ''}
                />
              </label>
              <label>
                Timezone
                <input
                  name="timezone"
                  required
                  defaultValue={editBranch?.timezone ?? 'Asia/Karachi'}
                />
              </label>
            </>
          )}
          {page === 'branches' && (
            <label>
              Status
              <select name="status" defaultValue={editing?.status ?? 'active'}>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>
            </label>
          )}
          {page === 'users' && (
            <UserEditor
              user={editUser}
              roles={roles}
              branches={branches}
              permissions={permissions}
              permissionCodes={permissionCodes}
              setPermissionCodes={setPermissionCodes}
              permissionSearch={permissionSearch}
              setPermissionSearch={setPermissionSearch}
              canManagePermissions={canManagePermissions}
              canManageRoles={grant.permissions.includes('roles.manage')}
              isOwner={grant.roles.some((r) => r.toLowerCase() === 'owner')}
            />
          )}
          {page === 'recipes' && (
            <>
              <SearchSelect
                label="Product variant"
                value={variantId}
                options={recipeData.variants.map((v) => ({
                  id: v.id,
                  label: `${v.product_name} · ${v.name}${v.code ? ` (${v.code})` : ''}${v.is_new ? ' · New' : ''}`,
                }))}
                onChange={setVariantId}
              />
              {grant.permissions.includes('products.create') && (
                <button
                  type="button"
                  onClick={() => {
                    setProductForm(true);
                    setError('');
                  }}
                >
                  + Add menu product
                </button>
              )}
              {lines.map((line, i) => (
                <div className="management-recipe-line" key={i}>
                  <SearchSelect
                    label="Ingredient"
                    value={line.ingredientId}
                    options={recipeData.ingredients.map((g) => ({
                      id: g.id,
                      label: `${g.name} · ${g.unit_name}`,
                    }))}
                    onChange={(ingredientId) =>
                      setLines((ls) => ls.map((l, n) => (n === i ? { ...l, ingredientId } : l)))
                    }
                  />
                  <input
                    aria-label="Quantity"
                    required
                    inputMode="decimal"
                    placeholder="Qty in base unit"
                    value={line.quantity}
                    onChange={(e) =>
                      setLines((ls) =>
                        ls.map((l, n) => (n === i ? { ...l, quantity: e.target.value } : l)),
                      )
                    }
                  />
                  <button
                    type="button"
                    disabled={lines.length === 1}
                    onClick={() => setLines((ls) => ls.filter((_, n) => n !== i))}
                  >
                    Remove
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setLines((ls) => [...ls, { ingredientId: '', quantity: '' }])}
              >
                + Ingredient
              </button>
            </>
          )}
          <div className="management-form-actions">
            <button
              type="button"
              onClick={() => {
                setForm(false);
                setEditing(null);
              }}
            >
              Cancel
            </button>
            <button className="management-primary" disabled={busy}>
              {busy ? 'Saving…' : page === 'users' ? 'Save user' : 'Save'}
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="management-toolbar">
            <input
              placeholder={`Search ${title.toLowerCase()}`}
              aria-label={`Search ${title.toLowerCase()}`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          {busy && <p className="management-empty">Loading…</p>}
          <div className="management-list">
            {page === 'branches' &&
              branches
                .filter((b) => matches(b.name + ' ' + b.code))
                .map((b) => (
                  <div className="management-row" key={b.id}>
                    <span>
                      <strong>{b.name}</strong>
                      <small>
                        {b.code} · {b.timezone}
                      </small>
                    </span>
                    <span className="order-state">{b.status}</span>
                    {canCreate && (
                      <button
                        onClick={() => {
                          setEditing(b);
                          setForm(true);
                        }}
                      >
                        Edit
                      </button>
                    )}
                  </div>
                ))}
            {page === 'users' &&
              users
                .filter((u) => matches(u.name + ' ' + u.username + ' ' + u.email))
                .map((u) => (
                  <div className="management-row" key={u.id}>
                    <span>
                      <strong>{u.name}</strong>
                      <small>
                        {u.username} · {u.roles.join(', ') || 'No role'}
                      </small>
                    </span>
                    <span className="order-state">{u.status}</span>
                    {grant.permissions.includes('users.update') &&
                      (!u.roles.some((r) => r.toLowerCase() === 'owner') ||
                        grant.roles.some((r) => r.toLowerCase() === 'owner')) && (
                        <button onClick={() => void editExistingUser(u)}>Edit</button>
                      )}
                    {grant.roles.some((r) => r.toLowerCase() === 'owner') &&
                      grant.permissions.includes('users.delete') &&
                      u.status === 'active' && (
                        <button
                          type="button"
                          disabled={busy || u.id === grant.userId}
                          onClick={() => void removeUser(u)}
                        >
                          Remove
                        </button>
                      )}
                  </div>
                ))}
            {page === 'recipes' &&
              recipeData.recipes
                .filter((r) => matches(r.product_name + ' ' + r.variant_name))
                .map((r) => (
                  <div className="management-row" key={r.id}>
                    <span>
                      <strong>
                        {r.product_name} · {r.variant_name}
                      </strong>
                      <small>
                        v{r.version} ·{' '}
                        {r.items.map((i) => `${i.name} ${i.quantity} ${i.unit_name}`).join(' / ')}
                      </small>
                    </span>
                    <span className="order-state">{r.status}</span>
                    {canCreate && (
                      <button
                        onClick={() => {
                          setRecipeTemplate(r);
                          setVariantId(r.product_variant_id);
                          setLines(
                            r.items.map((i) => ({
                              ingredientId: i.ingredient_id,
                              quantity: String(i.quantity),
                            })),
                          );
                          setForm(true);
                        }}
                      >
                        New version
                      </button>
                    )}
                    {grant.permissions.includes('recipes.update') && (
                      <button disabled={busy} onClick={() => void toggleRecipe(r)}>
                        {r.status === 'active' ? 'Deactivate' : 'Activate'}
                      </button>
                    )}
                  </div>
                ))}
          </div>
          {!busy &&
            !error &&
            ((page === 'branches' &&
              !branches.filter((b) => matches(b.name + ' ' + b.code)).length) ||
              (page === 'users' &&
                !users.filter((u) => matches(u.name + ' ' + u.username + ' ' + u.email)).length) ||
              (page === 'recipes' &&
                !recipeData.recipes.filter((r) => matches(r.product_name + ' ' + r.variant_name))
                  .length)) && <p className="management-empty">No matching records.</p>}
        </>
      )}
    </PageFrame>
  );
}
