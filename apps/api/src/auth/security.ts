import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';

export class AuthenticationConfigurationError extends Error {}

const jwtSecret = () => {
  const secret = process.env.AUTH_ACCESS_SECRET;
  if (!secret || secret.length < 32)
    throw new AuthenticationConfigurationError('AUTH_ACCESS_SECRET must be at least 32 characters');
  return secret;
};
export const opaqueToken = () => randomBytes(48).toString('base64url');
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export const hashPassword = (password: string) =>
  argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
export const verifyPassword = (hash: string, password: string) => argon2.verify(hash, password);
export const dummyPasswordHash =
  '$argon2id$v=19$m=19456,t=2,p=1$Pp+e1Vv6hO5kLVtQUB3Tqw$0ZSn2NACbpMkEWrxK11RrQzKMDjyeWvR3p7gyfCNbUc';
export const secretHash = (value: string) =>
  createHmac('sha256', jwtSecret()).update(value).digest('hex');
export function sanitizeAuditDetail(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeAuditDetail);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !/(password|token|secret|authorization|cookie)/i.test(key))
        .map(([key, entry]) => [key, sanitizeAuditDetail(entry)]),
    );
  return value;
}

export interface AccessClaims {
  sub: string;
  org: string;
  sid: string;
  branch: string | null;
  device: string | null;
  exp: number;
}
export function signAccessToken(claims: Omit<AccessClaims, 'exp'>, now = Date.now()) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({ ...claims, exp: Math.floor(now / 1000) + 900 }),
  ).toString('base64url');
  const data = `${header}.${body}`;
  return `${data}.${createHmac('sha256', jwtSecret()).update(data).digest('base64url')}`;
}
export function verifyAccessToken(token: string, now = Date.now()): AccessClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts as [string, string, string];
  const expected = createHmac('sha256', jwtSecret()).update(`${header}.${body}`).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
    const parsedHeader = JSON.parse(Buffer.from(header, 'base64url').toString()) as {
      alg?: string;
    };
    if (parsedHeader.alg !== 'HS256') return null;
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as AccessClaims;
    if (!claims.sub || !claims.org || !claims.sid || claims.exp <= Math.floor(now / 1000))
      return null;
    return claims;
  } catch {
    return null;
  }
}
export const uuid = () => randomUUID();
export function refreshDisposition(input: {
  exists: boolean;
  revoked: boolean;
  expired: boolean;
  active: boolean;
}) {
  if (!input.exists) return 'invalid' as const;
  if (input.revoked || input.expired || !input.active) return 'revoke-family' as const;
  return 'rotate' as const;
}
