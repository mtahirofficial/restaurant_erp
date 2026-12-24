import type { OfflineAuthorizationGrant } from '@restaurant/types';

export interface EncryptedOfflineCache {
  ciphertext: string;
  salt: string;
  iv: string;
}

const encodeBase64Url = (bytes: Uint8Array) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
};
const decodeBase64Url = (value: string) => {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
};

async function deriveOfflineCacheKey(password: string, salt: Uint8Array, usage: KeyUsage[]) {
  if (password.length < 12 || password.length > 1024)
    throw new Error('Password is invalid for offline access');
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt.buffer as ArrayBuffer, iterations: 600_000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

/** Encrypt authorization data at rest; the account password is never persisted. */
export async function encryptOfflineAuthorizationCache(
  value: unknown,
  password: string,
): Promise<EncryptedOfflineCache> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveOfflineCacheKey(password, salt, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return {
    ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
    salt: encodeBase64Url(salt),
    iv: encodeBase64Url(iv),
  };
}

export async function decryptOfflineAuthorizationCache<T>(
  encrypted: EncryptedOfflineCache,
  password: string,
): Promise<T> {
  const salt = decodeBase64Url(encrypted.salt);
  const iv = decodeBase64Url(encrypted.iv);
  if (salt.length !== 16 || iv.length !== 12) throw new Error('Offline cache metadata is invalid');
  const key = await deriveOfflineCacheKey(password, salt, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    decodeBase64Url(encrypted.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

/** Reject an expired, malformed, overlong, or different-device offline grant. */
export function validateOfflineAuthorizationGrant(
  grant: OfflineAuthorizationGrant,
  expectedDeviceId: string,
  now = Date.now(),
) {
  if (
    grant.version !== 1 ||
    !grant.organizationId ||
    !grant.userId ||
    !grant.deviceId ||
    grant.deviceId !== expectedDeviceId ||
    !Array.isArray(grant.roles) ||
    !Array.isArray(grant.permissions) ||
    !Array.isArray(grant.branches) ||
    !Number.isSafeInteger(grant.issuedAt) ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.issuedAt > now + 60_000 ||
    grant.expiresAt <= now ||
    grant.expiresAt - grant.issuedAt > 24 * 60 * 60_000
  )
    throw new Error('Offline authorization is invalid, expired, or bound to another device');
  return grant;
}
