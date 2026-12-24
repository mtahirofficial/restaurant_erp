import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { OfflineAuthorizationGrant } from '@restaurant/types';

export type OfflineGrant = OfflineAuthorizationGrant;
export function createOfflineGrant(
  input: Omit<OfflineGrant, 'version' | 'issuedAt' | 'expiresAt'>,
  now = Date.now(),
) {
  const pem =
    process.env.AUTH_OFFLINE_PRIVATE_KEY ??
    (process.env.AUTH_OFFLINE_PRIVATE_KEY_PATH
      ? readFileSync(process.env.AUTH_OFFLINE_PRIVATE_KEY_PATH, 'utf8')
      : undefined);
  if (!pem) throw new Error('Offline authentication signing key is not configured');
  const grant: OfflineGrant = {
    ...input,
    version: 1,
    issuedAt: now,
    expiresAt: now + 24 * 60 * 60_000,
  };
  const privateKey = createPrivateKey(pem);
  if (
    privateKey.asymmetricKeyType !== 'rsa' ||
    (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 3072
  )
    throw new Error('Offline grant signing requires an RSA key of at least 3072 bits');
  const payload = Buffer.from(JSON.stringify(grant));
  const signature = sign('sha256', payload, privateKey);
  return `${payload.toString('base64url')}.${signature.toString('base64url')}`;
}
