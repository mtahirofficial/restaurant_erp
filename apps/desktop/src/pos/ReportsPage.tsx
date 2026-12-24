import React from 'react';

type Branch = { id: string; name: string };
type Expense = {
  id: string;
  branch_id: string;
  category: string;
  description: string;
  amount_minor: string;
  currency_code: string;
  incurred_at: string;
};
const api = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
const label = (value: string) => value.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
function today() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function minor(value: string) {
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value))
    throw new Error('Enter a valid amount with up to two decimal places.');
  const [whole, fraction = ''] = value.split('.');
  const result = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (result <= 0n) throw new Error('Amount must be greater than zero.');
  return result.toString();
}
async function expenseRequest<T>(token: string | null, method = 'GET', body?: unknown): Promise<T> {
  if (!token) throw new Error('Sign in online to manage expenses.');
  const response = await fetch(`${api}/api/expenses`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? 'Expense request failed.');
  return result as T;
}
export function ExpensesPanel({ token, canCreate }: { token: string | null; canCreate: boolean }) {
  const [data, setData] = React.useState<{
    branches: Branch[];
    expenses: Expense[];
    categories: string[];
  } | null>(null);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [adding, setAdding] = React.useState(false);
  const load = React.useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setData(await expenseRequest(token));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load expenses.');
    } finally {
      setBusy(false);
    }
  }, [token]);
  React.useEffect(() => {
    void load();
  }, [load]);
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await expenseRequest(token, 'POST', {
        branchId: fields.get('branch'),
        category: fields.get('category'),
        description: fields.get('description'),
        amountMinor: minor(String(fields.get('amount'))),
        incurredAt: new Date(`${fields.get('date')}T00:00:00`).toISOString(),
      });
      setAdding(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save expense.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="management-page">
      <div className="management-inner">
        <header className="management-header">
          <h1>Operating expenses</h1>
          <div className="management-actions">
            {canCreate && (
              <button
                className="management-primary"
                onClick={() => setAdding(true)}
                disabled={!canCreate || busy || !data?.branches.length}
              >
                + Add expense
              </button>
            )}
          </div>
        </header>
        <p>Record non-inventory operating costs. Inventory purchases stay in Purchasing.</p>
        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        {adding && (
          <form className="management-form" onSubmit={(e) => void save(e)}>
            <label>
              Branch
              <select name="branch" required>
                {data?.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Category
              <select name="category" required>
                {data?.categories.map((c) => (
                  <option key={c} value={c}>
                    {label(c)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Amount
              <input name="amount" required inputMode="decimal" placeholder="0.00" />
            </label>
            <label>
              Date
              <input name="date" type="date" required defaultValue={today()} />
            </label>
            <label>
              Description
              <input name="description" required maxLength={500} />
            </label>
            <div className="management-form-actions">
              <button type="button" onClick={() => setAdding(false)} disabled={busy}>
                Cancel
              </button>
              <button className="management-primary" disabled={busy}>
                {busy ? 'Saving…' : 'Save expense'}
              </button>
            </div>
          </form>
        )}
        {busy && <p role="status">Loading…</p>}
        <div className="management-list">
          {data?.expenses.map((x) => {
            const n = BigInt(x.amount_minor);
            return (
              <div className="management-row" key={x.id}>
                <span>
                  <strong>{x.description}</strong>
                  <small>
                    {label(x.category)} ·{' '}
                    {data.branches.find((b) => b.id === x.branch_id)?.name ?? 'Branch'} ·{' '}
                    {new Date(x.incurred_at).toLocaleDateString()}
                  </small>
                </span>
                <strong>
                  {x.currency_code} {(n / 100n).toLocaleString()}.
                  {String(n % 100n).padStart(2, '0')}
                </strong>
              </div>
            );
          })}
          {data && !data.expenses.length && (
            <p className="management-empty">No operating expenses recorded.</p>
          )}
        </div>
      </div>
    </main>
  );
}
