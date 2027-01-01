'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useUrlTab } from './use-url-tab';
import {
  buildLoginUrl,
  currentReturnPath,
  isAuthStatusError,
  type AuthFailureReason,
} from './auth-redirect';
import { printHtml, printerTestHtml } from './browser-print';
import { csrfToken, workspaceRequest } from './workspace-data';

type Branch = { id: string; name: string };
type Printer = {
  id: string;
  branch_id: string;
  name: string;
  address: string;
  printer_role: string;
  paper_width_mm: number;
  is_default: number;
  status: string;
};
type History = {
  id: string;
  print_type: string;
  document_reference: string;
  branch: string;
  status: string;
  created_at: string;
};

export function PrintingSettings() {
  const router = useRouter();
  const [permissions, setPermissions] = useState<string[] | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [printers, setPrinters] = useState<Printer[]>([]);
  const [history, setHistory] = useState<History[]>([]);
  const [editing, setEditing] = useState<Printer | null>(null);
  const [branch, setBranch] = useState('');
  const [width, setWidth] = useState<58 | 80>(80);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [authFailure, setAuthFailure] = useState<AuthFailureReason | null>(null);
  const [notice, setNotice] = useState('');
  const canEdit = permissions?.includes('printing.settings') ?? false;
  const canHistory = permissions?.includes('printing.history.view') ?? false;
  const allowedTabs: Array<'settings' | 'history'> =
    permissions === null
      ? ['settings', 'history']
      : [
          ...(canEdit ? (['settings'] as const) : []),
          ...(canHistory ? (['history'] as const) : []),
        ];
  const [tab, setTab] = useUrlTab<'settings' | 'history'>(
    'tab',
    allowedTabs,
    allowedTabs[0] ?? 'history',
  );

  useEffect(() => {
    let live = true;
    setError('');
    setAuthFailure(null);
    void (async () => {
      const profile = await workspaceRequest('auth/me');
      const access: string[] = profile.user.permissions;
      const settings = access.includes('printing.settings');
      const logs = access.includes('printing.history.view');
      if (!settings && !logs) throw new Error('Printing access is required.');
      const [config, records] = await Promise.all([
        settings
          ? workspaceRequest('management/printing-settings')
          : Promise.resolve({ branches: [], printers: [] }),
        logs ? workspaceRequest('management/workspace/printing') : Promise.resolve({ rows: [] }),
      ]);
      if (!live) return;
      setPermissions(access);
      setBranches(config.branches);
      setPrinters(config.printers);
      setHistory(records.rows);
      setBranch((current) => current || String(config.branches[0]?.id ?? ''));
    })().catch((cause: unknown) => {
      if (!live) return;
      if (isAuthStatusError(cause)) {
        const reason: AuthFailureReason = csrfToken() ? 'expired' : 'required';
        setPermissions(null);
        setAuthFailure(reason);
        setError(
          reason === 'expired'
            ? 'Your session has expired. Please sign in again.'
            : 'Authentication required',
        );
        if (reason === 'expired') {
          router.replace(buildLoginUrl(currentReturnPath(), reason));
        }
        return;
      }
      setError(cause instanceof Error ? cause.message : 'Could not load printing settings.');
      setPermissions(null);
    });
    return () => {
      live = false;
    };
  }, [revision, router]);

  function edit(printer: Printer | null) {
    setEditing(printer);
    if (printer) setBranch(printer.branch_id);
    setWidth(printer?.paper_width_mm === 58 ? 58 : 80);
    setError('');
    setNotice('');
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(
        'management/printing-settings' + (editing ? '/' + encodeURIComponent(editing.id) : ''),
        editing ? 'PATCH' : 'POST',
        {
          branchId: branch,
          name: form.get('name'),
          printerName: form.get('printerName'),
          role: form.get('role'),
          paperWidthMm: width,
          isDefault: form.get('default') === 'on',
          enabled: form.get('enabled') === 'on',
        },
      );
      setEditing(null);
      setWidth(80);
      element.reset();
      setNotice('Printer settings saved.');
      setRevision((n) => n + 1);
    } catch (cause) {
      if (isAuthStatusError(cause)) {
        const reason: AuthFailureReason = csrfToken() ? 'expired' : 'required';
        setPermissions(null);
        setAuthFailure(reason);
        setError(
          reason === 'expired'
            ? 'Your session has expired. Please sign in again.'
            : 'Authentication required',
        );
        router.replace(buildLoginUrl(currentReturnPath(), reason));
        return;
      }
      setError(cause instanceof Error ? cause.message : 'Could not save printer settings.');
    } finally {
      setBusy(false);
    }
  }
  function testPrint() {
    try {
      printHtml(printerTestHtml(width), 'Printer test');
      setNotice('Print dialog opened. Select the printer and paper size there.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open the print dialog.');
    }
  }
  if (permissions === null && (authFailure || error)) {
    return (
      <main className="web-pos-loading">
        <p role="alert">{error}</p>
        <button
          type="button"
          onClick={() => {
            if (authFailure) {
              router.replace(buildLoginUrl(currentReturnPath(), authFailure));
              return;
            }
            setRevision((n) => n + 1);
          }}
        >
          Try again
        </button>
      </main>
    );
  }
  return (
    <main className="dashboard printing-settings-page">
      <header>
        <h1>Printing</h1>
        <button className="secondary" onClick={() => setRevision((n) => n + 1)}>
          Refresh
        </button>
      </header>
      <section>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="web-pos-notice" role="status">
            {notice}
          </p>
        )}
        {permissions === null ? (
          <p role="status">Loading printing settings…</p>
        ) : (
          <>
            <div className="area-toolbar" role="tablist" aria-label="Printing sections">
              {canEdit && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'settings'}
                  className={tab === 'settings' ? '' : 'secondary'}
                  onClick={() => setTab('settings')}
                >
                  Printer settings
                </button>
              )}
              {canHistory && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'history'}
                  className={tab === 'history' ? '' : 'secondary'}
                  onClick={() => setTab('history')}
                >
                  Print history
                </button>
              )}
            </div>
            {tab === 'settings' && canEdit && (
              <>
                <h2>{editing ? 'Edit printer' : 'Add printer'}</h2>
                <form
                  key={editing?.id ?? 'new'}
                  className="area-form"
                  onSubmit={(event) => void save(event)}
                >
                  <label>
                    Branch
                    <select
                      value={branch}
                      required
                      disabled={Boolean(editing)}
                      onChange={(e) => setBranch(e.target.value)}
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
                  <label>
                    Label
                    <input
                      name="name"
                      required
                      maxLength={191}
                      defaultValue={editing?.name ?? ''}
                      placeholder="e.g. Front counter"
                    />
                  </label>
                  <label>
                    System printer name
                    <input
                      name="printerName"
                      required
                      maxLength={191}
                      defaultValue={editing?.address ?? ''}
                      placeholder="Name shown in Windows"
                    />
                  </label>
                  <label>
                    Use for
                    <select name="role" defaultValue={editing?.printer_role ?? 'invoice'}>
                      <option value="invoice">Invoice</option>
                      <option value="kitchen">Kitchen</option>
                      <option value="both">Both</option>
                    </select>
                  </label>
                  <label>
                    Paper width
                    <select
                      value={width}
                      onChange={(e) => setWidth(Number(e.target.value) as 58 | 80)}
                    >
                      <option value={58}>58 mm</option>
                      <option value={80}>80 mm</option>
                    </select>
                  </label>
                  <fieldset className="form-wide">
                    <legend>Options</legend>
                    <label>
                      <input
                        type="checkbox"
                        name="default"
                        defaultChecked={Boolean(editing?.is_default)}
                      />{' '}
                      Default for this use
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        name="enabled"
                        defaultChecked={editing?.status !== 'inactive'}
                      />{' '}
                      Enabled
                    </label>
                  </fieldset>
                  <div className="form-actions form-wide">
                    <button disabled={busy || !branch}>{busy ? 'Saving…' : 'Save printer'}</button>
                    <button type="button" className="secondary" onClick={testPrint}>
                      Test print
                    </button>
                    {editing && (
                      <button type="button" className="secondary" onClick={() => edit(null)}>
                        Cancel edit
                      </button>
                    )}
                  </div>
                </form>
                <p className="web-pos-help">
                  The browser opens the system print dialog. Choose the matching printer and paper
                  size there. Browser printing cannot select a Windows printer automatically.
                </p>
                <h2>Configured printers</h2>
                {printers.length ? (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Printer</th>
                          <th>Branch</th>
                          <th>Use</th>
                          <th>Paper</th>
                          <th>Status</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {printers.map((p) => (
                          <tr key={p.id}>
                            <td>
                              {p.name}
                              {p.is_default ? ' · Default' : ''}
                              <br />
                              <small>{p.address}</small>
                            </td>
                            <td>{branches.find((b) => b.id === p.branch_id)?.name ?? '—'}</td>
                            <td>{p.printer_role}</td>
                            <td>{p.paper_width_mm} mm</td>
                            <td>{p.status}</td>
                            <td>
                              <button className="secondary" onClick={() => edit(p)}>
                                Edit
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="empty-state">No browser printers configured yet.</p>
                )}
              </>
            )}
            {tab === 'history' && canHistory && (
              <>
                <h2>Print history</h2>
                {history.length ? (
                  <div className="area-table">
                    <table>
                      <thead>
                        <tr>
                          <th>Type</th>
                          <th>Document</th>
                          <th>Branch</th>
                          <th>Status</th>
                          <th>Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {history.map((h) => (
                          <tr key={h.id}>
                            <td>{h.print_type}</td>
                            <td>{h.document_reference}</td>
                            <td>{h.branch}</td>
                            <td>{h.status}</td>
                            <td>{new Date(h.created_at).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="empty-state">No print history found.</p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </main>
  );
}
