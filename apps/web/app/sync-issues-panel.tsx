'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useUrlTab } from './use-url-tab';
import {
  buildLoginUrl,
  currentReturnPath,
  isAuthStatusError,
  type AuthFailureReason,
} from './auth-redirect';
import { csrfToken, workspaceRequest } from './workspace-data';

type SyncIssueRow = {
  eventId: string;
  eventType: string;
  aggregateType: string | null;
  aggregateId: string | null;
  branchId: string | null;
  branchName: string | null;
  deviceId: string | null;
  processingState: string | null;
  failureCode: string | null;
  failureClass: string | null;
  errorCode: string | null;
  message: string | null;
  retryCount: number;
  attemptCount: number;
  occurredAt: string | null;
  updatedAt: string | null;
  resolvedAt: string | null;
};

type SyncSummary = {
  pending: number;
  conflict: number;
  retryableFailure: number;
  permanentlyFailed: number;
  unresolvedErrors: number;
};

type FilterMode = 'unresolved' | 'issues' | 'all';

function statusClass(state: string | null, resolvedAt: string | null): string {
  if (resolvedAt) return 'status-pill ok';
  if (state === 'conflict' || state === 'permanently_failed' || state === 'rejected')
    return 'status-pill danger';
  if (state === 'retryable_failure' || state === 'pending_application') return 'status-pill warn';
  if (state === 'applied') return 'status-pill ok';
  return 'status-pill';
}

function formatState(state: string | null, resolvedAt: string | null): string {
  if (resolvedAt) return 'Resolved';
  switch (state) {
    case 'pending_application':
      return 'Pending';
    case 'retryable_failure':
      return 'Retryable';
    case 'permanently_failed':
      return 'Failed';
    case 'conflict':
      return 'Conflict';
    case 'rejected':
      return 'Rejected';
    case 'applied':
      return 'Applied';
    default:
      return state || 'Unknown';
  }
}

export function SyncIssuesPanel() {
  const router = useRouter();
  const [rows, setRows] = useState<SyncIssueRow[]>([]);
  const [summary, setSummary] = useState<SyncSummary>({
    pending: 0,
    conflict: 0,
    retryableFailure: 0,
    permanentlyFailed: 0,
    unresolvedErrors: 0,
  });
  const [canManage, setCanManage] = useState(false);
  const [filter, setFilter] = useUrlTab<FilterMode>(
    'tab',
    ['unresolved', 'issues', 'all'] as const,
    'unresolved',
  );
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [authFailure, setAuthFailure] = useState<AuthFailureReason | null>(null);
  const [resolving, setResolving] = useState<SyncIssueRow | null>(null);
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [revision, setRevision] = useState(0);

  const load = useCallback(async () => {
    setError('');
    setAuthFailure(null);
    const params = new URLSearchParams();
    if (filter === 'all') params.set('includeResolved', 'true');
    const data = await workspaceRequest(`sync/web/conflicts?${params.toString()}`);
    setRows(Array.isArray(data.issues) ? (data.issues as SyncIssueRow[]) : []);
    if (data.summary && typeof data.summary === 'object') {
      const s = data.summary as Partial<SyncSummary>;
      setSummary({
        pending: Number(s.pending ?? 0),
        conflict: Number(s.conflict ?? 0),
        retryableFailure: Number(s.retryableFailure ?? 0),
        permanentlyFailed: Number(s.permanentlyFailed ?? 0),
        unresolvedErrors: Number(s.unresolvedErrors ?? 0),
      });
    }
    setCanManage(Boolean(data.canManage));
  }, [filter]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void load()
      .catch((cause: unknown) => {
        if (!live) return;
        if (isAuthStatusError(cause)) {
          const reason: AuthFailureReason = csrfToken() ? 'expired' : 'required';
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
        setError(cause instanceof Error ? cause.message : 'Could not load sync issues.');
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [load, revision, router]);

  useEffect(() => {
    const onSynced = () => {
      if (resolving) return;
      setRevision((n) => n + 1);
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [resolving]);

  async function retryEvent(row: SyncIssueRow) {
    if (busyId) return;
    setBusyId(row.eventId);
    setError('');
    setNotice('');
    try {
      const result = await workspaceRequest(
        `sync/web/events/${encodeURIComponent(row.eventId)}/retry`,
        'POST',
        {},
      );
      setNotice(`Event ${row.eventType} retried (status: ${String(result.status)}).`);
      setRevision((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not retry sync event.');
    } finally {
      setBusyId(null);
    }
  }

  async function submitResolution(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!resolving || busyId) return;
    const notes = resolutionNotes.trim();
    if (notes.length < 5) {
      setError('Enter at least 5 characters explaining how this sync issue was resolved.');
      return;
    }
    setBusyId(resolving.eventId);
    setError('');
    setNotice('');
    try {
      await workspaceRequest(
        `sync/web/events/${encodeURIComponent(resolving.eventId)}/resolve`,
        'POST',
        { resolutionNotes: notes },
      );
      const label = resolving.eventType;
      setResolving(null);
      setResolutionNotes('');
      setNotice(`Marked ${label} error as resolved. Original event history was preserved.`);
      setRevision((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not resolve sync issue.');
    } finally {
      setBusyId(null);
    }
  }

  const visible = rows.filter((row) => {
    if (filter === 'issues') {
      if (
        row.resolvedAt ||
        !['conflict', 'retryable_failure', 'permanently_failed', 'rejected'].includes(
          String(row.processingState),
        )
      ) {
        return false;
      }
    } else if (filter === 'unresolved') {
      if (row.resolvedAt) return false;
    }
    if (!search.trim()) return true;
    const needle = search.trim().toLowerCase();
    return [
      row.eventType,
      row.eventId,
      row.branchName ?? '',
      row.errorCode ?? '',
      row.failureCode ?? '',
      row.message ?? '',
    ].some((value) => value.toLowerCase().includes(needle));
  });

  if (authFailure && !rows.length) {
    return (
      <main className="web-pos-loading">
        <p role="alert">{error}</p>
        <button
          type="button"
          onClick={() => router.replace(buildLoginUrl(currentReturnPath(), authFailure))}
        >
          Try again
        </button>
      </main>
    );
  }

  return (
    <main className="dashboard">
      <header>
        <div>
          <h1>Sync issues</h1>
          <p className="caption">
            Review pending, conflicted, or failed device events across your authorized branches.
            Resolving logs an audit note and preserves original event history.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={loading || Boolean(busyId)}
          onClick={() => setRevision((n) => n + 1)}
        >
          Refresh
        </button>
      </header>

      <section>
        <div className="sync-summary-grid" aria-label="Sync summary">
          <div className="ops-card">
            <span className="ops-meta">Pending apply</span>
            <div>
              <strong>{summary.pending}</strong>
            </div>
          </div>
          <div className="ops-card">
            <span className="ops-meta">Conflicts</span>
            <div>
              <strong>{summary.conflict}</strong>
            </div>
          </div>
          <div className="ops-card">
            <span className="ops-meta">Retryable failures</span>
            <div>
              <strong>{summary.retryableFailure}</strong>
            </div>
          </div>
          <div className="ops-card">
            <span className="ops-meta">Permanent failures</span>
            <div>
              <strong>{summary.permanentlyFailed}</strong>
            </div>
          </div>
          <div className="ops-card">
            <span className="ops-meta">Unresolved errors</span>
            <div>
              <strong>{summary.unresolvedErrors}</strong>
            </div>
          </div>
        </div>

        <div className="subtab-bar" role="tablist" aria-label="Sync issue filter">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'unresolved'}
            className={filter === 'unresolved' ? 'subtab active' : 'subtab'}
            onClick={() => setFilter('unresolved')}
          >
            Unresolved
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'issues'}
            className={filter === 'issues' ? 'subtab active' : 'subtab'}
            onClick={() => setFilter('issues')}
          >
            Conflicts &amp; failures
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={filter === 'all' ? 'subtab active' : 'subtab'}
            onClick={() => setFilter('all')}
          >
            All (incl. resolved)
          </button>
        </div>

        <div className="area-toolbar">
          <input
            type="search"
            aria-label="Search sync issues"
            placeholder="Search event, code, branch, or message…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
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

        {loading ? (
          <p role="status">Loading sync issues…</p>
        ) : !visible.length ? (
          <p className="empty-state">No sync conflicts or failed events.</p>
        ) : (
          <div className="area-table">
            <table>
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Event</th>
                  <th>Branch</th>
                  <th>Code / Message</th>
                  <th>Attempts</th>
                  <th>Updated</th>
                  {canManage && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const canRetry =
                    !row.resolvedAt &&
                    (row.processingState === 'pending_application' ||
                      row.processingState === 'retryable_failure');
                  const canResolve =
                    !row.resolvedAt &&
                    ['conflict', 'retryable_failure', 'permanently_failed', 'rejected'].includes(
                      String(row.processingState),
                    );
                  return (
                    <tr key={row.eventId}>
                      <td>
                        <span className={statusClass(row.processingState, row.resolvedAt)}>
                          {formatState(row.processingState, row.resolvedAt)}
                        </span>
                      </td>
                      <td>
                        <strong>{row.eventType}</strong>
                        <div className="ops-meta">{row.eventId.slice(0, 8)}…</div>
                      </td>
                      <td>{row.branchName ?? '—'}</td>
                      <td>
                        <strong>{row.errorCode || row.failureCode || '—'}</strong>
                        <div className="ops-meta">{row.message || 'No error detail'}</div>
                      </td>
                      <td className="num-cell">{Math.max(row.attemptCount, row.retryCount)}</td>
                      <td>{row.updatedAt ? new Date(row.updatedAt).toLocaleString() : '—'}</td>
                      {canManage && (
                        <td>
                          <div className="form-actions">
                            {canRetry && (
                              <button
                                type="button"
                                className="secondary"
                                disabled={busyId === row.eventId}
                                onClick={() => void retryEvent(row)}
                              >
                                {busyId === row.eventId ? 'Retrying…' : 'Retry'}
                              </button>
                            )}
                            {canResolve && (
                              <button
                                type="button"
                                className="secondary"
                                disabled={busyId === row.eventId}
                                onClick={() => {
                                  setResolving(row);
                                  setResolutionNotes('');
                                  setError('');
                                }}
                              >
                                Resolve
                              </button>
                            )}
                            {!canRetry && !canResolve && <span className="ops-meta">—</span>}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {resolving && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={`Resolve ${resolving.eventType}`}
            onSubmit={(event) => void submitResolution(event)}
          >
            <h2>Resolve sync issue</h2>
            <p className="ops-meta">
              Event <strong>{resolving.eventType}</strong> ({resolving.eventId.slice(0, 8)}…) ·
              Status: <strong>{formatState(resolving.processingState, null)}</strong>. This marks
              the error resolved with an audit log entry and never deletes original event history.
            </p>
            <label>
              Resolution notes
              <textarea
                required
                minLength={5}
                maxLength={500}
                value={resolutionNotes}
                onChange={(e) => setResolutionNotes(e.target.value)}
                placeholder="Explain how the discrepancy was reviewed or corrected…"
              />
            </label>
            <div className="form-actions">
              <button type="submit" disabled={Boolean(busyId)}>
                {busyId === resolving.eventId ? 'Saving…' : 'Mark resolved'}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={Boolean(busyId)}
                onClick={() => {
                  setResolving(null);
                  setResolutionNotes('');
                }}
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
