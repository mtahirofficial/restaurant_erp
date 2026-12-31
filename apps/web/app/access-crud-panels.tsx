'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { workspaceRequest, type WorkspaceRow } from './workspace-data';

type PermissionRow = { id?: string; code: string; description: string };

export function UserAccessModal({
  user,
  roles,
  branches,
  onClose,
  onSaved,
}: {
  user: WorkspaceRow;
  roles: WorkspaceRow[];
  branches: WorkspaceRow[];
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const userId = String(user.id);
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [branchIds, setBranchIds] = useState<string[]>([]);
  const [directPerms, setDirectPerms] = useState<string[]>([]);
  const [allPerms, setAllPerms] = useState<PermissionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    void Promise.all([
      workspaceRequest(`users/${encodeURIComponent(userId)}`),
      workspaceRequest(`users/${encodeURIComponent(userId)}/branches`),
      workspaceRequest(`users/${encodeURIComponent(userId)}/permissions`),
      workspaceRequest('permissions'),
    ])
      .then(([uRes, bRes, pRes, allRes]) => {
        if (!live) return;
        const userRoleNames = Array.isArray(uRes.user?.roles) ? (uRes.user.roles as string[]) : [];
        setRoleIds(
          roles.filter((r) => userRoleNames.includes(String(r.name))).map((r) => String(r.id)),
        );
        setBranchIds(
          Array.isArray(bRes.branches)
            ? (bRes.branches as WorkspaceRow[]).map((b) => String(b.id))
            : [],
        );
        setDirectPerms(
          Array.isArray(pRes.permissionCodes)
            ? (pRes.permissionCodes as string[])
            : Array.isArray(pRes.directPermissions)
              ? (pRes.directPermissions as string[])
              : [],
        );
        setAllPerms(
          Array.isArray(allRes.permissions) ? (allRes.permissions as PermissionRow[]) : [],
        );
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load user access.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [roles, userId]);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await workspaceRequest(`users/${encodeURIComponent(userId)}/roles`, 'PUT', { roleIds });
      await workspaceRequest(`users/${encodeURIComponent(userId)}/branches`, 'PUT', { branchIds });
      await workspaceRequest(`users/${encodeURIComponent(userId)}/permissions`, 'PUT', {
        permissionCodes: directPerms,
      });
      onSaved(`Updated roles, branches, and permissions for ${String(user.name)}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save user access.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form
        className="modal-card"
        style={{ width: 'min(100%, 620px)', maxHeight: '90vh', overflowY: 'auto' }}
        role="dialog"
        aria-modal="true"
        aria-label={`Manage access for ${String(user.name)}`}
        onSubmit={(e) => void save(e)}
      >
        <h2>Manage access · {String(user.name)}</h2>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <p role="status">Loading access…</p>
        ) : (
          <>
            <fieldset>
              <legend>Roles</legend>
              {roles.map((r) => {
                const rid = String(r.id);
                return (
                  <label key={rid}>
                    <input
                      type="checkbox"
                      checked={roleIds.includes(rid)}
                      onChange={(e) =>
                        setRoleIds((cur) =>
                          e.target.checked ? [...cur, rid] : cur.filter((x) => x !== rid),
                        )
                      }
                    />{' '}
                    {String(r.name)}
                  </label>
                );
              })}
            </fieldset>
            <fieldset>
              <legend>Branches</legend>
              {branches.map((b) => {
                const bid = String(b.id);
                return (
                  <label key={bid}>
                    <input
                      type="checkbox"
                      checked={branchIds.includes(bid)}
                      onChange={(e) =>
                        setBranchIds((cur) =>
                          e.target.checked ? [...cur, bid] : cur.filter((x) => x !== bid),
                        )
                      }
                    />{' '}
                    {String(b.name)}
                  </label>
                );
              })}
            </fieldset>
            <fieldset>
              <legend>Direct permissions (supplements roles)</legend>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                  gap: 4,
                }}
              >
                {allPerms.map((p) => (
                  <label key={p.code} title={p.description}>
                    <input
                      type="checkbox"
                      checked={directPerms.includes(p.code)}
                      onChange={(e) =>
                        setDirectPerms((cur) =>
                          e.target.checked ? [...cur, p.code] : cur.filter((x) => x !== p.code),
                        )
                      }
                    />{' '}
                    {p.code}
                  </label>
                ))}
              </div>
            </fieldset>
          </>
        )}
        <div className="form-actions">
          <button disabled={loading || busy}>{busy ? 'Saving…' : 'Save access'}</button>
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

export function RolesManagerPanel({
  canManage,
  onChanged,
}: {
  canManage: boolean;
  onChanged: () => void;
}) {
  const [roles, setRoles] = useState<WorkspaceRow[]>([]);
  const [allPerms, setAllPerms] = useState<PermissionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState<WorkspaceRow | 'new' | null>(null);
  const [selectedPerms, setSelectedPerms] = useState<string[]>([]);

  const load = useCallback(async () => {
    setError('');
    const [rRes, pRes] = await Promise.all([
      workspaceRequest('roles'),
      canManage ? workspaceRequest('permissions') : Promise.resolve({ permissions: [] }),
    ]);
    setRoles((rRes.roles ?? []) as WorkspaceRow[]);
    setAllPerms((pRes.permissions ?? []) as PermissionRow[]);
  }, [canManage]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void load()
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load roles.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load]);

  function openEdit(role: WorkspaceRow) {
    setEditing(role);
    const raw = role.permissions;
    setSelectedPerms(
      Array.isArray(raw)
        ? (raw as string[])
        : typeof raw === 'string'
          ? raw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
    );
    setError('');
    setNotice('');
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editing || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const payload = {
        name: String(form.get('name') ?? '').trim(),
        description: String(form.get('description') ?? '').trim(),
        permissionCodes: selectedPerms,
      };
      if (editing === 'new') {
        await workspaceRequest('roles', 'POST', payload);
        setNotice('Role created.');
      } else {
        await workspaceRequest(`roles/${encodeURIComponent(String(editing.id))}`, 'PATCH', payload);
        setNotice('Role updated.');
      }
      setEditing(null);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save role.');
    } finally {
      setBusy(false);
    }
  }

  async function removeRole(role: WorkspaceRow) {
    if (busy) return;
    if (!window.confirm(`Delete role "${String(role.name)}"?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`roles/${encodeURIComponent(String(role.id))}`, 'DELETE');
      setNotice(`Deleted role "${String(role.name)}".`);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete role.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      {canManage && (
        <p className="caption">
          Only two roles exist: <strong>Owner</strong> and <strong>Cashier</strong>. Owner-only
          permissions (<code>branches.assign</code>, <code>devices.manage</code>,{' '}
          <code>roles.manage</code>, <code>users.delete</code>) remain reserved for Owners.
        </p>
      )}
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
        <p role="status">Loading roles…</p>
      ) : !roles.length ? (
        <p className="empty-state">No roles found.</p>
      ) : (
        <div className="area-table">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Description</th>
                <th>Permissions</th>
                {canManage && <th>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={String(r.id)}>
                  <td>{String(r.name)}</td>
                  <td>{String(r.description ?? '—')}</td>
                  <td>
                    {Array.isArray(r.permissions)
                      ? (r.permissions as string[]).join(', ')
                      : typeof r.permissions === 'string' && r.permissions
                        ? r.permissions.split(',').join(', ')
                        : '—'}
                  </td>
                  {canManage && (
                    <td>
                      <div className="form-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => openEdit(r)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="danger-button"
                          disabled={
                            busy || ['owner', 'cashier'].includes(String(r.name).toLowerCase())
                          }
                          onClick={() => void removeRole(r)}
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

      {editing && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            style={{ width: 'min(100%, 620px)', maxHeight: '90vh', overflowY: 'auto' }}
            role="dialog"
            aria-modal="true"
            aria-label={editing === 'new' ? 'Create role' : `Edit role ${String(editing.name)}`}
            onSubmit={(e) => void save(e)}
          >
            <h2>{editing === 'new' ? 'Create role' : `Edit role · ${String(editing.name)}`}</h2>
            <label>
              Name
              <input
                name="name"
                required
                maxLength={191}
                defaultValue={editing === 'new' ? '' : String(editing.name ?? '')}
              />
            </label>
            <label>
              Description
              <input
                name="description"
                maxLength={500}
                defaultValue={editing === 'new' ? '' : String(editing.description ?? '')}
              />
            </label>
            <fieldset>
              <legend>Permissions</legend>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                  gap: 4,
                }}
              >
                {allPerms.map((p) => (
                  <label key={p.code} title={p.description}>
                    <input
                      type="checkbox"
                      checked={selectedPerms.includes(p.code)}
                      onChange={(e) =>
                        setSelectedPerms((cur) =>
                          e.target.checked ? [...cur, p.code] : cur.filter((x) => x !== p.code),
                        )
                      }
                    />{' '}
                    {p.code}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="form-actions">
              <button disabled={busy}>{busy ? 'Saving…' : 'Save role'}</button>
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
