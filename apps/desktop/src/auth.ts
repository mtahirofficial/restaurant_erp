import { initializeLocalDatabase } from './database';
import { getPairedDeviceId } from './device-config';
import {
  decryptOfflineAuthorizationCache,
  validateOfflineAuthorizationGrant,
} from '@restaurant/business-logic';
import type { OfflineAuthorizationGrant } from '@restaurant/types';

export type OfflineGrant = OfflineAuthorizationGrant;
export type CachedAuth = {
  grant: OfflineGrant;
  csrfToken: string;
  organizationCode: string;
  identifier: string;
  accessToken: string | null;
};
type CachePayload = Omit<CachedAuth, 'grant' | 'accessToken'> & { signedGrant: string };
const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
const publicKey = import.meta.env.VITE_AUTH_OFFLINE_PUBLIC_KEY ?? '';
const fromBase64Url = (value: string) =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

export async function verifyOfflineGrant(compact: string): Promise<OfflineGrant> {
  const deviceId = getPairedDeviceId();
  if (!publicKey || !deviceId)
    throw new Error('Offline authentication is not configured for this POS device.');
  const [payloadPart, signaturePart] = compact.split('.');
  if (!payloadPart || !signaturePart) throw new Error('Cached offline authorization is invalid.');
  const payload = fromBase64Url(payloadPart);
  const spki = fromBase64Url(
    publicKey.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, ''),
  );
  const key = await crypto.subtle.importKey(
    'spki',
    spki,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    fromBase64Url(signaturePart),
    payload,
  );
  if (!valid) throw new Error('Cached offline authorization signature is invalid.');
  const grant = JSON.parse(new TextDecoder().decode(payload)) as OfflineGrant;
  return validateOfflineAuthorizationGrant(grant, deviceId);
}

export class ApiUnavailableError extends Error {
  constructor() {
    super('The authentication API is unavailable.');
    this.name = 'ApiUnavailableError';
  }
}

export async function requestDevicePairing(input: {
  deviceId: string;
  organizationCode: string;
  deviceName: string;
}): Promise<{ status: 'pending' | 'approved'; deviceId: string; requestToken?: string }> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/devices/pairing-requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: input.deviceId.trim().toLowerCase(),
        organizationCode: input.organizationCode.trim(),
        deviceName: input.deviceName.trim() || 'POS Terminal',
      }),
    });
  } catch {
    throw new ApiUnavailableError();
  }
  const body = (await response.json().catch(() => null)) as {
    status?: 'pending' | 'approved';
    deviceId?: string;
    requestToken?: string;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.status || !body.deviceId) {
    throw new Error(body?.error?.message ?? 'Could not submit pairing request.');
  }
  return {
    status: body.status,
    deviceId: body.deviceId,
    ...(body.requestToken ? { requestToken: body.requestToken } : {}),
  };
}

export async function checkDevicePairingStatus(input: {
  deviceId: string;
  requestToken: string;
}): Promise<{ status: 'pending' | 'approved' | 'rejected'; rejectionReason?: string | null }> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/devices/pairing-requests/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceId: input.deviceId.trim().toLowerCase(),
        requestToken: input.requestToken,
      }),
    });
  } catch {
    throw new ApiUnavailableError();
  }
  const body = (await response.json().catch(() => null)) as {
    status?: 'pending' | 'approved' | 'rejected';
    rejectionReason?: string | null;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.status) {
    throw new Error(body?.error?.message ?? 'Could not check approval status.');
  }
  return { status: body.status, rejectionReason: body.rejectionReason ?? null };
}

export async function signIn(input: { email: string; password: string }) {
  const deviceId = getPairedDeviceId();
  if (!deviceId)
    throw new Error('Pair this POS device with a registered Device ID before signing in.');
  const email = input.email.trim();
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-pos-client': 'tauri' },
      body: JSON.stringify({ email, password: input.password, deviceId }),
    });
  } catch {
    throw new ApiUnavailableError();
  }
  if (!response.ok)
    throw new Error((await response.json().catch(() => null))?.error?.message ?? 'Sign in failed.');
  const data = await response.json();
  if (
    typeof data.offlineGrant !== 'string' ||
    typeof data.session?.csrfToken !== 'string' ||
    typeof data.session?.accessToken !== 'string'
  )
    throw new Error('The API did not provide the desktop session credentials.');
  // The API is authoritative while online. Verify the signed grant matches this paired device
  // and derive organization, branch, role and permissions strictly from the verified grant.
  const grant = await verifyOfflineGrant(data.offlineGrant);
  return {
    grant,
    csrfToken: data.session.csrfToken,
    organizationCode: grant.organizationCode,
    identifier: email,
    accessToken: data.session.accessToken,
  };
}

export async function restoreOfflineGrant(input: {
  email: string;
  password: string;
  organizationCode?: string;
}): Promise<CachedAuth | null> {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return null;
  const email = input.email.trim();
  const database = await initializeLocalDatabase();
  const rows = await database.select<{ ciphertext: string; salt: string; iv: string }[]>(
    'SELECT ciphertext,salt,iv FROM offline_auth_cache WHERE device_id=?',
    [deviceId],
  );
  if (!rows.length) return null;
  const payload = await decryptOfflineAuthorizationCache<CachePayload>(rows[0]!, input.password);
  if (payload.identifier.toLowerCase() !== email.toLowerCase())
    throw new Error('These credentials do not match the previously cached POS account.');
  const grant = await verifyOfflineGrant(payload.signedGrant);
  if (
    input.organizationCode &&
    grant.organizationCode.toLowerCase() !== input.organizationCode.toLowerCase()
  )
    throw new Error('The offline grant belongs to a different organization.');
  if (
    email.toLowerCase() !== grant.username.toLowerCase() &&
    email.toLowerCase() !== grant.email.toLowerCase()
  )
    throw new Error('These credentials do not match the user in the cached authorization.');
  return {
    grant,
    csrfToken: payload.csrfToken,
    organizationCode: grant.organizationCode,
    identifier: email,
    accessToken: null,
  };
}

export async function clearCachedGrant() {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return;
  const database = await initializeLocalDatabase();
  await database.execute('DELETE FROM offline_auth_cache WHERE device_id=?', [deviceId]);
}

export async function refreshGrantWhenOnline(cached: CachedAuth): Promise<CachedAuth | null> {
  if (!navigator.onLine) return cached;
  let accessToken = cached.accessToken;
  let csrfToken = cached.csrfToken;
  try {
    if (accessToken && accessTokenExpiresSoon(accessToken)) {
      const renewed = await refreshDesktopSession(cached);
      if (!renewed) return null;
      accessToken = renewed.accessToken;
      csrfToken = renewed.csrfToken;
    }
    let me = accessToken
      ? await fetch(`${apiUrl}/api/auth/me`, {
          headers: { authorization: `Bearer ${accessToken}` },
        })
      : new Response(null, { status: 401 });
    if (me.status === 401) {
      const renewed = await refreshDesktopSession({ ...cached, csrfToken });
      if (!renewed) return null;
      accessToken = renewed.accessToken;
      csrfToken = renewed.csrfToken;
      if (!accessToken) return null;
      me = await fetch(`${apiUrl}/api/auth/me`, {
        credentials: 'include',
        headers: { authorization: `Bearer ${accessToken}` },
      });
    }
    if (me.status === 401 || me.status === 403) return null;
    if (!me.ok) return { ...cached, accessToken, csrfToken };
    const grantResponse = await fetch(`${apiUrl}/api/auth/offline-grant`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'x-csrf-token': csrfToken,
        authorization: `Bearer ${accessToken}`,
      },
    });
    if (grantResponse.status === 401 || grantResponse.status === 403) return null;
    if (!grantResponse.ok) return { ...cached, accessToken, csrfToken };
    const data = await grantResponse.json();
    const grant = await verifyOfflineGrant(data.offlineGrant);
    if (grant.organizationCode.toLowerCase() !== cached.organizationCode.toLowerCase()) return null;
    return { ...cached, grant, csrfToken, accessToken };
  } catch {
    return { ...cached, accessToken, csrfToken };
  }
}

function accessTokenExpiresSoon(token: string) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const claims = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/'))) as {
      exp?: number;
    };
    return typeof claims.exp === 'number' && claims.exp * 1000 - Date.now() < 6 * 60_000;
  } catch {
    return false;
  }
}

let renewal: { csrf: string; promise: Promise<CachedAuth | null> } | null = null;
let recentRenewal: { csrf: string; session: CachedAuth; until: number } | null = null;

function refreshDesktopSession(cached: CachedAuth): Promise<CachedAuth | null> {
  if (recentRenewal?.csrf === cached.csrfToken && recentRenewal.until > Date.now())
    return Promise.resolve(recentRenewal.session);
  if (renewal?.csrf === cached.csrfToken) return renewal.promise;
  const promise = (async () => {
    const response = await fetch(`${apiUrl}/api/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'x-csrf-token': cached.csrfToken, 'x-pos-client': 'tauri' },
    });
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw new Error('The session could not be refreshed.');
    const data = (await response.json()) as {
      session?: { accessToken?: string; csrfToken?: string };
    };
    if (!data.session?.accessToken || !data.session.csrfToken) return null;
    const session = {
      ...cached,
      accessToken: data.session.accessToken,
      csrfToken: data.session.csrfToken,
    };
    recentRenewal = { csrf: cached.csrfToken, session, until: Date.now() + 30_000 };
    return session;
  })();
  renewal = { csrf: cached.csrfToken, promise };
  void promise
    .finally(() => {
      if (renewal?.promise === promise) renewal = null;
    })
    .catch(() => undefined);
  return promise;
}

/** Renew expired desktop API sessions once, including concurrent requests. */
export function installDesktopSessionRefresh(
  current: () => CachedAuth | null,
  update: (session: CachedAuth | null) => void,
) {
  const originalFetch = window.fetch.bind(window);
  const origin = new URL(apiUrl, window.location.href).origin;
  const knownTokens = new Set<string>();
  const initialToken = current()?.accessToken;
  if (initialToken) knownTokens.add(initialToken);
  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const session = current();
    if (
      !session?.accessToken ||
      url.origin !== origin ||
      !url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/api/auth/')
    )
      return originalFetch(input, init);
    const request = new Request(input, init);
    knownTokens.add(session.accessToken);
    const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '');
    if (bearer && bearer !== session.accessToken && knownTokens.has(bearer))
      request.headers.set('authorization', `Bearer ${session.accessToken}`);
    else if (bearer !== session.accessToken) return originalFetch(request);
    const retry = request.clone();
    const response = await originalFetch(request);
    if (response.status !== 401) return response;
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: { code?: string } } | null;
    if (!['INVALID_SESSION', 'SESSION_REVOKED'].includes(body?.error?.code ?? '')) return response;
    let latest = current();
    if (!latest || latest.grant.userId !== session.grant.userId) return response;
    if (latest.accessToken === session.accessToken) {
      const renewed = await refreshDesktopSession(latest);
      if (!renewed) {
        if (current()?.accessToken === session.accessToken) update(null);
        return response;
      }
      latest = renewed;
      if (current()?.accessToken !== session.accessToken) return response;
      if (renewed.accessToken) knownTokens.add(renewed.accessToken);
      update(renewed);
    }
    if (!latest.accessToken) return response;
    retry.headers.set('authorization', `Bearer ${latest.accessToken}`);
    return originalFetch(retry);
  };
  window.fetch = wrapped;
  return () => {
    if (window.fetch === wrapped) window.fetch = originalFetch;
  };
}

export async function signOut(cached: CachedAuth) {
  try {
    await fetch(`${apiUrl}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'x-csrf-token': cached.csrfToken,
        ...(cached.accessToken ? { authorization: `Bearer ${cached.accessToken}` } : {}),
      },
    });
  } finally {
    if (!cached.accessToken) await clearCachedGrant();
  }
}
