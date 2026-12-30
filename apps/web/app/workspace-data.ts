import { resolveApiBaseUrl } from './api-base';

export type WorkspaceRow = Record<string, unknown>;

export class WorkspaceRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

let memoryCsrfToken = '';

export function setCsrfToken(token: unknown) {
  memoryCsrfToken = typeof token === 'string' ? token : '';
}

export function csrfToken() {
  if (memoryCsrfToken) return memoryCsrfToken;
  if (typeof document === 'undefined') return '';
  return decodeURIComponent(
    document.cookie
      .split('; ')
      .find((value) => value.startsWith('csrf_token='))
      ?.split('=')
      .slice(1)
      .join('=') ?? '',
  );
}

let refreshInFlight: Promise<boolean> | null = null;
type SessionResult =
  | { status: 'authenticated'; user: WorkspaceRow }
  | { status: 'unauthenticated'; reason: 'required' | 'expired' };
let sessionInFlight: Promise<SessionResult> | null = null;
let sessionSettled: { at: number; result: SessionResult } | null = null;
const SESSION_COALESCE_MS = 1_500;

/** Clears the short-lived session check coalescing cache on login, logout, or explicit refresh. */
export function clearSessionCache(clearCsrf = false) {
  sessionInFlight = null;
  sessionSettled = null;
  if (clearCsrf) memoryCsrfToken = '';
}

/**
 * Coalesces concurrent /api/auth/me checks (e.g. WorkspaceShell + page mount + StrictMode)
 * so unauthenticated navigation produces at most one 401 call instead of cascading failures.
 */
export async function fetchCurrentSession(options?: { force?: boolean }): Promise<SessionResult> {
  if (!options?.force && sessionSettled && Date.now() - sessionSettled.at < SESSION_COALESCE_MS) {
    return sessionSettled.result;
  }
  if (!options?.force && sessionInFlight) return sessionInFlight;

  const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
  const promise = (async (): Promise<SessionResult> => {
    const hadSession = Boolean(csrfToken());
    let response = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
    if (response.status === 401 && hadSession) {
      const refreshed = await tryRefreshSession();
      if (refreshed) {
        response = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
      }
    }
    if (response.status === 401 || response.status === 403) {
      memoryCsrfToken = '';
      const result: SessionResult = {
        status: 'unauthenticated',
        reason: hadSession ? 'expired' : 'required',
      };
      sessionSettled = { at: Date.now(), result };
      return result;
    }
    if (!response.ok) {
      throw new WorkspaceRequestError('Could not verify your session.', response.status);
    }
    const data = await response.json().catch(() => ({}));
    if (!data?.user) {
      memoryCsrfToken = '';
      const result: SessionResult = {
        status: 'unauthenticated',
        reason: hadSession ? 'expired' : 'required',
      };
      sessionSettled = { at: Date.now(), result };
      return result;
    }
    if (typeof data.csrfToken === 'string' && data.csrfToken) {
      memoryCsrfToken = data.csrfToken;
    }
    const result: SessionResult = { status: 'authenticated', user: data.user as WorkspaceRow };
    sessionSettled = { at: Date.now(), result };
    return result;
  })().finally(() => {
    if (sessionInFlight === promise) sessionInFlight = null;
  });
  sessionInFlight = promise;
  return promise;
}

/** Attempts a single deduplicated session refresh using the CSRF cookie. */
export async function tryRefreshSession(): Promise<boolean> {
  const token = csrfToken();
  if (!token) return false;
  if (!refreshInFlight) {
    const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
    refreshInFlight = fetch(`${api}/api/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'x-csrf-token': token },
    })
      .then(async (response) => {
        if (!response.ok) return false;
        const data = await response.json().catch(() => ({}));
        if (typeof data?.session?.csrfToken === 'string' && data.session.csrfToken) {
          memoryCsrfToken = data.session.csrfToken;
        }
        return true;
      })
      .catch(() => false)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

export async function workspaceRequest(
  path: string,
  method = 'GET',
  body?: unknown,
  allowRefresh = true,
) {
  const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
  const response = await fetch(`${api}/api/${path}`, {
    method,
    credentials: 'include',
    headers: {
      ...(method !== 'GET' ? { 'x-csrf-token': csrfToken() } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 401 && allowRefresh && csrfToken()) {
    const refreshed = await tryRefreshSession();
    if (refreshed) return workspaceRequest(path, method, body, false);
  }
  if (response.status === 204) return {};
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new WorkspaceRequestError(
      result.error?.message ?? 'Request failed.',
      response.status,
      result.error?.code,
    );
  return result;
}

export function parseMinorUnits(value: string) {
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value))
    throw new Error('Enter a valid amount with up to two decimal places.');
  const [whole = '0', fraction = ''] = value.split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}

export function formatMinor(value: unknown, currency: string) {
  const amount = BigInt(String(value ?? 0));
  const absolute = amount < 0n ? -amount : amount;
  return `${currency} ${amount < 0n ? '−' : ''}${(absolute / 100n).toLocaleString()}.${String(absolute % 100n).padStart(2, '0')}`;
}
