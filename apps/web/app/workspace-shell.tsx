'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { NavigationIcon } from '../../../packages/ui/src/NavigationIcon';
import {
  clampWebSyncPollMs,
  extractNewCompletedEvents,
  formatRemoteCompletionToast,
  nextWebSyncCursor,
  sanitizeWebSyncError,
  shouldPollWebSync,
  type WebSyncChangeResponse,
  type WebSyncStatus,
} from './cloud-sync';
import { resolveApiBaseUrl } from './api-base';
import {
  clearSessionCache,
  csrfToken,
  fetchCurrentSession,
  workspaceRequest,
} from './workspace-data';
import { visibleDestinations } from './workspace-navigation';

const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
const webSyncPollMs = clampWebSyncPollMs(process.env.NEXT_PUBLIC_SYNC_POLL_MS);
type WebSyncErrorRow = {
  eventId: string;
  errorCode: string;
  message: string;
  retryCount: number;
  processingState: string | null;
  eventType: string | null;
  createdAt: string;
};
type Profile = {
  id: string;
  name: string;
  organizationCode?: string;
  roles: string[];
  permissions: string[];
  branches: { id: string; name: string }[];
};
type SyncToast = { id: string; message: string };

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const workspace = path === '/dashboard' || path === '/reports' || path.startsWith('/areas/');
  const isPosPage = path === '/areas/pos';
  const isDashboardArea = workspace && !isPosPage;
  const [profile, setProfile] = useState<Profile | null>(null);
  const [restaurantName, setRestaurantName] = useState('');
  const [clock, setClock] = useState<Date | null>(null);
  const [error, setError] = useState('');
  const [toasts, setToasts] = useState<SyncToast[]>([]);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncErrors, setSyncErrors] = useState<WebSyncErrorRow[]>([]);
  const [sync, setSync] = useState<WebSyncStatus>({
    online: true,
    syncing: false,
    cursor: 0,
    latestCursor: 0,
    pendingChanges: 0,
    pendingMaterialization: 0,
    conflictCount: 0,
    failedEventCount: 0,
    lastSyncAt: null,
    error: null,
  });
  const cursorRef = useRef<number | null>(null);
  const currentUserIdRef = useRef<string | null>(null);
  const seenCompletionsRef = useRef<Set<string>>(new Set());
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const syncInFlightRef = useRef(false);
  const authStoppedRef = useRef(false);
  const backoffRef = useRef(0);
  const lastAttemptRef = useRef(0);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (id: string, message: string) => {
      setToasts((current) =>
        current.some((item) => item.id === id) ? current : [...current.slice(-3), { id, message }],
      );
      const existing = toastTimersRef.current.get(id);
      if (existing !== undefined) window.clearTimeout(existing);
      const timer = window.setTimeout(() => dismissToast(id), 8_000);
      toastTimersRef.current.set(id, timer);
    },
    [dismissToast],
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const runWebSync = useCallback(
    async (options?: { manual?: boolean }) => {
      if (!workspace || syncInFlightRef.current) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSync((current) => ({ ...current, online: false, syncing: false }));
        return;
      }
      if (!options?.manual && authStoppedRef.current) return;
      if (
        !options?.manual &&
        backoffRef.current > 0 &&
        Date.now() - lastAttemptRef.current < backoffRef.current
      ) {
        return;
      }
      syncInFlightRef.current = true;
      lastAttemptRef.current = Date.now();
      setSync((current) => ({ ...current, online: true, syncing: true, error: null }));
      try {
        const after = cursorRef.current ?? 0;
        const result = (await workspaceRequest(
          `sync/web/changes?after=${encodeURIComponent(String(after))}&limit=50`,
        )) as WebSyncChangeResponse;
        authStoppedRef.current = false;
        backoffRef.current = 0;
        const isSeed = cursorRef.current === null;
        if (isSeed) {
          cursorRef.current = Number(result.latestCursor ?? 0);
          setSync((current) => ({
            ...current,
            online: true,
            syncing: false,
            cursor: cursorRef.current ?? 0,
            latestCursor: Number(result.latestCursor ?? 0),
            pendingChanges: 0,
            lastSyncAt: result.serverTime ?? new Date().toISOString(),
            error: null,
          }));
          if (options?.manual) {
            window.dispatchEvent(
              new CustomEvent('workspace-sync-updated', {
                detail: { cursor: cursorRef.current ?? 0, domains: ['all'], manual: true },
              }),
            );
          }
        } else {
          const next = nextWebSyncCursor(after, result);
          cursorRef.current = next.cursor;
          setSync((current) => ({
            ...current,
            online: true,
            syncing: false,
            cursor: next.cursor,
            latestCursor: Number(result.latestCursor ?? next.cursor),
            pendingChanges: next.pendingChanges,
            lastSyncAt: result.serverTime ?? new Date().toISOString(),
            error: null,
          }));
          if (next.changed) {
            const completed = extractNewCompletedEvents(result.events, seenCompletionsRef.current);
            for (const item of completed) {
              const message = formatRemoteCompletionToast({
                actorUserId: item.actorUserId,
                actorName: item.actorName,
                currentUserId: currentUserIdRef.current,
                orderNumber: item.orderNumber,
              });
              if (message) pushToast(item.eventId, message);
            }
          }
          if (next.changed || options?.manual) {
            window.dispatchEvent(
              new CustomEvent('workspace-sync-updated', {
                detail: {
                  cursor: next.cursor,
                  domains: options?.manual ? ['all'] : (result.domains ?? []),
                  events: next.changed ? (result.events ?? []) : [],
                  manual: Boolean(options?.manual),
                },
              }),
            );
          }
        }
        if (options?.manual || syncOpen) {
          const status = await workspaceRequest('sync/web/status').catch(() => null);
          if (status) {
            setSync((current) => ({
              ...current,
              pendingMaterialization: Number(status.pendingMaterializationCount ?? 0),
              conflictCount: Number(status.conflictCount ?? 0),
              failedEventCount: Number(status.failedEventCount ?? 0),
            }));
            setSyncErrors(Array.isArray(status.recentErrors) ? status.recentErrors : []);
          }
        }
      } catch (cause) {
        const status =
          cause && typeof cause === 'object' && 'status' in cause ? Number(cause.status) : 0;
        if (status === 401) {
          authStoppedRef.current = true;
          setSync((current) => ({ ...current, syncing: false, error: 'Session expired.' }));
        } else {
          backoffRef.current = Math.min(
            60_000,
            backoffRef.current ? backoffRef.current * 2 : 5_000,
          );
          setSync((current) => ({
            ...current,
            online: typeof navigator === 'undefined' ? true : navigator.onLine,
            syncing: false,
            error: sanitizeWebSyncError(
              cause instanceof Error ? cause.message : 'Could not check cloud updates.',
            ),
          }));
        }
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [pushToast, syncOpen, workspace],
  );

  useEffect(() => {
    if (!workspace) {
      setProfile(null);
      currentUserIdRef.current = null;
      setRestaurantName('');
      cursorRef.current = null;
      return;
    }
    let live = true;
    let timer = 0;
    let syncTimer = 0;
    let initialized = false;
    authStoppedRef.current = true;
    const onSessionReady = () => {
      if (!live) return;
      if (currentUserIdRef.current) return;
      void initializeWorkspace(true);
    };
    const onVisible = () => {
      if (!authStoppedRef.current && document.visibilityState === 'visible' && navigator.onLine) {
        void runWebSync();
      }
    };
    const onOnline = () => {
      if (authStoppedRef.current) return;
      backoffRef.current = 0;
      void runWebSync({ manual: true });
    };
    const onOffline = () => {
      setSync((current) => ({ ...current, online: false, syncing: false }));
    };
    const startPolling = () => {
      if (syncTimer) return;
      syncTimer = window.setInterval(() => {
        if (
          shouldPollWebSync({
            workspaceActive: workspace,
            online: navigator.onLine,
            visible: document.visibilityState === 'visible',
            inFlight: syncInFlightRef.current,
            authStopped: authStoppedRef.current,
          })
        ) {
          void runWebSync();
        }
      }, webSyncPollMs);
    };
    const initializeWorkspace = async (force = false) => {
      try {
        const session = await fetchCurrentSession({ force });
        if (!live) return;
        if (session.status !== 'authenticated') {
          authStoppedRef.current = true;
          currentUserIdRef.current = null;
          setProfile(null);
          return;
        }
        const user = session.user as Profile;
        currentUserIdRef.current = user.id ?? null;
        setProfile(user);
        authStoppedRef.current = false;
        if (!initialized) {
          initialized = true;
          void fetch(`${api}/api/management/branding`, { credentials: 'include' })
            .then(async (response) => {
              if (!response.ok) return;
              const result = await response.json();
              if (live && result.restaurantName) setRestaurantName(String(result.restaurantName));
            })
            .catch(() => {});
          startPolling();
        }
        void runWebSync();
      } catch {
        if (!live) return;
        authStoppedRef.current = true;
      }
    };
    void initializeWorkspace(false);
    window.addEventListener('workspace-session-ready', onSessionReady);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    const update = () => setClock(new Date());
    update();
    timer = window.setInterval(update, 15000);
    return () => {
      live = false;
      window.removeEventListener('workspace-session-ready', onSessionReady);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (syncTimer) window.clearInterval(syncTimer);
      window.clearInterval(timer);
    };
  }, [runWebSync, workspace]);

  async function logout() {
    setError('');
    try {
      const response = await fetch(`${api}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-csrf-token': csrfToken() },
      });
      if (!response.ok) throw new Error('Could not sign out. Please retry.');
      clearSessionCache(true);
      currentUserIdRef.current = null;
      authStoppedRef.current = true;
      setProfile(null);
      router.replace('/login');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not sign out.');
    }
  }

  if (!workspace) return <>{children}</>;
  const links = profile ? visibleDestinations(profile.permissions) : [];
  const branch =
    profile?.branches.length === 1
      ? profile.branches[0]?.name
      : profile?.branches.length
        ? `${profile.branches.length} branches`
        : 'Administration';

  return (
    <div className="web-workspace">
      <header className="web-topbar">
        <Link
          className="web-brand"
          href={profile?.permissions.includes('pos.access') ? '/areas/pos' : '/dashboard'}
          title="Workspace home"
        >
          <span className="web-brand-logo">
            <NavigationIcon name="logo" />
          </span>
          <strong>
            {restaurantName || profile?.organizationCode?.toUpperCase() || 'Restaurant ERP'}
          </strong>
        </Link>
        {profile && <span className="web-branch">{branch}</span>}
        <div className="web-spacer" />
        <Link
          href={
            isDashboardArea && profile?.permissions.includes('pos.access')
              ? '/areas/pos'
              : '/dashboard'
          }
          className="web-dashboard-button"
          aria-current={isDashboardArea ? 'page' : undefined}
        >
          <NavigationIcon
            name={
              isDashboardArea && profile?.permissions.includes('pos.access') ? 'pos' : 'settings'
            }
          />
          <span>
            {isDashboardArea && profile?.permissions.includes('pos.access') ? 'POS' : 'Dashboard'}
          </span>
        </Link>
        <div className="web-sync-control">
          <div className="web-sync-pill-shell">
            <button
              type="button"
              className="web-sync-pill"
              aria-expanded={syncOpen}
              aria-live="polite"
              title={sync.error || 'Cloud synchronization status'}
              onClick={() => {
                const next = !syncOpen;
                setSyncOpen(next);
                if (next && sync.online) {
                  void workspaceRequest('sync/web/status')
                    .then((status) => {
                      setSync((current) => ({
                        ...current,
                        pendingMaterialization: Number(status.pendingMaterializationCount ?? 0),
                        conflictCount: Number(status.conflictCount ?? 0),
                        failedEventCount: Number(status.failedEventCount ?? 0),
                      }));
                      setSyncErrors(Array.isArray(status.recentErrors) ? status.recentErrors : []);
                    })
                    .catch(() => undefined);
                }
              }}
            >
              <span
                className={
                  !sync.online
                    ? 'web-sync-dot offline'
                    : sync.error || sync.failedEventCount > 0 || sync.conflictCount > 0
                      ? 'web-sync-dot warn'
                      : 'web-sync-dot online'
                }
              />
              <span className="web-sync-label">
                {sync.syncing
                  ? 'Syncing…'
                  : !sync.online
                    ? 'Offline'
                    : sync.lastSyncAt
                      ? `Synced ${new Date(sync.lastSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                      : 'Ready'}
              </span>
              {sync.pendingChanges > 0 && (
                <small className="web-sync-badge">↓{sync.pendingChanges}</small>
              )}
              {sync.failedEventCount + sync.conflictCount > 0 && (
                <small className="web-sync-badge error">
                  !{sync.failedEventCount + sync.conflictCount}
                </small>
              )}
            </button>
            <button
              type="button"
              className="web-sync-refresh-icon"
              disabled={sync.syncing}
              title="Refresh sync"
              aria-label="Refresh sync"
              onClick={() => void runWebSync({ manual: true })}
            >
              <svg
                className={sync.syncing ? 'spin' : undefined}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
            </button>
          </div>
          {syncOpen && (
            <div className="web-sync-popover" role="region" aria-label="Cloud sync details">
              <div className="web-sync-popover-row">
                <strong>Cloud sync</strong>
                <button
                  type="button"
                  className="web-sync-close"
                  aria-label="Close sync details"
                  onClick={() => setSyncOpen(false)}
                >
                  ×
                </button>
              </div>
              {sync.error && <p className="web-sync-error">{sync.error}</p>}
              <dl className="web-sync-stats">
                <div>
                  <dt>Cloud cursor</dt>
                  <dd>{sync.cursor}</dd>
                </div>
                <div>
                  <dt>Pending updates</dt>
                  <dd>{sync.pendingChanges}</dd>
                </div>
                <div>
                  <dt>Pending cloud apply</dt>
                  <dd>{sync.pendingMaterialization}</dd>
                </div>
                <div>
                  <dt>Errors / conflicts</dt>
                  <dd>{sync.failedEventCount + sync.conflictCount}</dd>
                </div>
              </dl>
              {syncErrors.length > 0 && (
                <ul className="web-sync-error-list">
                  {syncErrors.slice(0, 5).map((item) => (
                    <li key={item.eventId + item.errorCode}>
                      <strong>{item.errorCode}</strong>: {item.message}
                    </li>
                  ))}
                </ul>
              )}
              <div className="form-actions">
                <button
                  type="button"
                  disabled={sync.syncing || !sync.online}
                  onClick={() => void runWebSync({ manual: true })}
                >
                  {sync.syncing ? 'Syncing…' : 'Retry sync'}
                </button>
                {profile?.permissions.some((perm) =>
                  ['sync.upload', 'sync.pull', 'roles.manage'].includes(perm),
                ) && (
                  <Link
                    href="/areas/sync"
                    className="area-action-link"
                    onClick={() => setSyncOpen(false)}
                  >
                    Manage sync issues
                  </Link>
                )}
              </div>
            </div>
          )}
        </div>
        {clock && (
          <div className="web-clock">
            <strong>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>
            <small>
              {clock.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}
            </small>
          </div>
        )}
        {profile && (
          <>
            <div className="web-user">
              <strong>{profile.name}</strong>
              <small>{profile.roles.join(', ')}</small>
            </div>
            <button
              className="web-icon-button"
              title="Sign out"
              aria-label="Sign out"
              onClick={() => void logout()}
            >
              <NavigationIcon name="logout" />
            </button>
          </>
        )}
      </header>
      {error && (
        <p className="web-alert" role="alert">
          {error}
        </p>
      )}
      {isDashboardArea ? (
        <div className="web-dashboard-layout">
          <aside className="web-dashboard-sidebar" aria-label="Dashboard menu">
            <Link
              href="/dashboard"
              className="web-sidebar-link"
              aria-current={path === '/dashboard' ? 'page' : undefined}
            >
              <NavigationIcon name="logo" />
              <span>Overview</span>
            </Link>
            {links
              .filter((link) => link.href !== '/areas/pos')
              .map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="web-sidebar-link"
                  aria-current={path === link.href ? 'page' : undefined}
                >
                  <NavigationIcon name={link.icon} />
                  <span>{link.label}</span>
                </Link>
              ))}
          </aside>
          <div className="web-dashboard-main">{children}</div>
        </div>
      ) : (
        <div className="web-content">{children}</div>
      )}
      {toasts.length > 0 && (
        <div className="web-toast-stack" aria-live="polite" aria-atomic="false">
          {toasts.map((toast) => (
            <div className="web-toast" role="status" key={toast.id}>
              <span>{toast.message}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
