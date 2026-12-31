'use client';

import { useCallback, useEffect, useState } from 'react';
import { workspaceRequest } from './workspace-data';

type BranchRow = { id: string; name: string; code: string };
type DeviceRow = {
  id: string;
  branch_id: string;
  branch_name: string;
  device_code: string;
  name: string;
  device_type: string;
  last_seen_at: string | null;
  status: 'active' | 'inactive';
  created_at: string;
  updated_at: string;
};
type PairingRequestRow = {
  id: string;
  device_id: string;
  device_code: string;
  device_name: string;
  device_type: string;
  status: 'pending' | 'approved' | 'rejected';
  branch_id: string | null;
  branch_name: string | null;
  rejection_reason: string | null;
  reviewed_at: string | null;
  created_at: string;
};

function formatDateTime(value: string | null | undefined): string {
  if (!value) return 'Never';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString();
}

export function PosDevicesPanel({ canManage }: { canManage: boolean }) {
  const [organizationCode, setOrganizationCode] = useState('');
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [requests, setRequests] = useState<PairingRequestRow[]>([]);
  const [branches, setBranches] = useState<BranchRow[]>([]);
  const [branchChoices, setBranchChoices] = useState<Record<string, string>>({});
  const [nameChoices, setNameChoices] = useState<Record<string, string>>({});
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setError('');
    const data = await workspaceRequest('devices');
    const nextBranches = (data.branches ?? []) as BranchRow[];
    const nextRequests = (data.pairingRequests ?? []) as PairingRequestRow[];
    setOrganizationCode(String(data.organizationCode ?? ''));
    setDevices((data.devices ?? []) as DeviceRow[]);
    setRequests(nextRequests);
    setBranches(nextBranches);
    setBranchChoices((cur) => {
      const next = { ...cur };
      for (const req of nextRequests) {
        if (!next[req.id] && nextBranches[0]?.id) next[req.id] = nextBranches[0].id;
      }
      return next;
    });
    setNameChoices((cur) => {
      const next = { ...cur };
      for (const req of nextRequests) {
        if (next[req.id] === undefined) next[req.id] = req.device_name;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void load()
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Could not load POS devices.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load]);

  if (!canManage) {
    return (
      <p role="alert" className="form-error">
        Only the Owner can manage POS devices.
      </p>
    );
  }

  const pendingRequests = requests.filter((r) => r.status === 'pending');

  async function copyCode() {
    if (!organizationCode) return;
    try {
      await navigator.clipboard.writeText(organizationCode);
      setNotice(`Copied pairing code "${organizationCode}".`);
    } catch {
      setNotice(`Pairing code: ${organizationCode}`);
    }
  }

  async function approveRequest(req: PairingRequestRow) {
    const branchId = branchChoices[req.id] || branches[0]?.id;
    if (!branchId) {
      setError('Create an active branch before approving a POS device.');
      return;
    }
    setBusyId(req.id);
    setError('');
    setNotice('');
    try {
      const name = (nameChoices[req.id] ?? req.device_name).trim() || req.device_name;
      await workspaceRequest(
        `devices/pairing-requests/${encodeURIComponent(req.id)}/approve`,
        'POST',
        {
          branchId,
          name,
        },
      );
      setNotice(`Approved "${name}". Staff can now sign in on that POS terminal.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not approve pairing request.');
    } finally {
      setBusyId(null);
    }
  }

  async function rejectRequest(req: PairingRequestRow) {
    if (!window.confirm(`Reject pairing request from "${req.device_name}"?`)) return;
    setBusyId(req.id);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(
        `devices/pairing-requests/${encodeURIComponent(req.id)}/reject`,
        'POST',
        {
          reason: rejectReasons[req.id]?.trim() || undefined,
        },
      );
      setNotice(`Rejected pairing request "${req.device_name}".`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not reject pairing request.');
    } finally {
      setBusyId(null);
    }
  }

  async function updateDevice(
    device: DeviceRow,
    patch: { status?: 'active' | 'inactive'; branchId?: string; name?: string },
  ) {
    if (
      patch.status === 'inactive' &&
      !window.confirm(
        `Deactivate "${device.name}"? Any active POS sessions on this device will be revoked.`,
      )
    )
      return;
    if (
      patch.branchId &&
      patch.branchId !== device.branch_id &&
      !window.confirm(
        `Move "${device.name}" to another branch? Active sessions on this device will be revoked.`,
      )
    )
      return;
    setBusyId(device.id);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(`devices/${encodeURIComponent(device.id)}`, 'PATCH', patch);
      setNotice(
        patch.status
          ? `Device "${device.name}" set to ${patch.status}.`
          : patch.branchId
            ? `Updated branch for "${device.name}".`
            : `Updated "${device.name}".`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update POS device.');
    } finally {
      setBusyId(null);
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

      <div
        className="area-form"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}
      >
        <div>
          <h2 style={{ margin: 0 }}>Restaurant Pairing Code</h2>
          <p className="caption" style={{ margin: '4px 0 0' }}>
            Enter this code once on a new Desktop POS terminal to submit a pairing request. Pending
            devices cannot access any restaurant data until you approve them below.
          </p>
        </div>
        <div className="form-actions" style={{ alignItems: 'center', flexShrink: 0 }}>
          <code style={{ fontSize: 16, fontWeight: 700, padding: '6px 12px' }}>
            {organizationCode || '—'}
          </code>
          <button
            type="button"
            className="secondary"
            disabled={!organizationCode}
            onClick={() => void copyCode()}
          >
            Copy
          </button>
          <button
            type="button"
            className="secondary"
            disabled={loading || busyId !== null}
            onClick={() => void load()}
          >
            Refresh
          </button>
        </div>
      </div>

      {loading ? (
        <p role="status">Loading POS devices…</p>
      ) : (
        <>
          <h2 style={{ marginTop: 24 }}>Pending Approval Requests ({pendingRequests.length})</h2>
          {!pendingRequests.length ? (
            <p className="empty-state">No pending device pairing requests.</p>
          ) : (
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>Terminal</th>
                    <th>Device Name</th>
                    <th>Requested</th>
                    <th>Assign Branch</th>
                    <th>Reject Reason</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingRequests.map((req) => (
                    <tr key={req.id}>
                      <td title={req.device_id}>
                        <code>{req.device_code}</code>
                      </td>
                      <td>
                        <input
                          aria-label={`Device name for ${req.device_code}`}
                          value={nameChoices[req.id] ?? req.device_name}
                          maxLength={191}
                          onChange={(e) =>
                            setNameChoices((cur) => ({ ...cur, [req.id]: e.target.value }))
                          }
                        />
                      </td>
                      <td>{formatDateTime(req.created_at)}</td>
                      <td>
                        <select
                          aria-label={`Branch for ${req.device_code}`}
                          value={branchChoices[req.id] ?? branches[0]?.id ?? ''}
                          onChange={(e) =>
                            setBranchChoices((cur) => ({ ...cur, [req.id]: e.target.value }))
                          }
                        >
                          {branches.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          aria-label={`Reject reason for ${req.device_code}`}
                          placeholder="Optional"
                          maxLength={500}
                          value={rejectReasons[req.id] ?? ''}
                          onChange={(e) =>
                            setRejectReasons((cur) => ({ ...cur, [req.id]: e.target.value }))
                          }
                        />
                      </td>
                      <td>
                        <div className="form-actions">
                          <button
                            type="button"
                            disabled={busyId !== null}
                            onClick={() => void approveRequest(req)}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="danger-button"
                            disabled={busyId !== null}
                            onClick={() => void rejectRequest(req)}
                          >
                            Reject
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h2 style={{ marginTop: 28 }}>Registered POS Devices ({devices.length})</h2>
          {!devices.length ? (
            <p className="empty-state">No POS devices registered yet.</p>
          ) : (
            <div className="area-table">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Code</th>
                    <th>Branch</th>
                    <th>Status</th>
                    <th>Last Activity</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.map((d) => (
                    <tr key={d.id}>
                      <td title={d.id}>{d.name}</td>
                      <td>
                        <code>{d.device_code}</code>
                      </td>
                      <td>
                        <select
                          aria-label={`Assigned branch for ${d.name}`}
                          value={d.branch_id}
                          disabled={busyId !== null}
                          onChange={(e) => void updateDevice(d, { branchId: e.target.value })}
                        >
                          {branches.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>{d.status === 'active' ? 'Active' : 'Inactive'}</td>
                      <td>{formatDateTime(d.last_seen_at)}</td>
                      <td>
                        <button
                          type="button"
                          className={d.status === 'active' ? 'danger-button' : 'secondary'}
                          disabled={busyId !== null}
                          onClick={() =>
                            void updateDevice(d, {
                              status: d.status === 'active' ? 'inactive' : 'active',
                            })
                          }
                        >
                          {d.status === 'active' ? 'Deactivate' : 'Activate'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
