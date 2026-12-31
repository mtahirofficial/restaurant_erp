import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import initSqlJs from 'sql.js';
import {
  decryptOfflineAuthorizationCache,
  encryptOfflineAuthorizationCache,
  validateOfflineAuthorizationGrant,
} from '@restaurant/business-logic';
import { migrateSqlite } from '../db/migrate.js';
import { hasPermission, isBranchAuthorized, isSessionAuthorized } from './middleware.js';
import { createOfflineGrant } from './offline-grant.js';
import { cashierRestrictedPermission, OWNER_ONLY_PERMISSIONS } from './permissions.js';
import { loginThrottleDetails, resolveLoginLookupMode } from './routes.js';
import {
  hashPassword,
  refreshDisposition,
  signAccessToken,
  sanitizeAuditDetail,
  verifyAccessToken,
  verifyPassword,
} from './security.js';

test('Argon2id stores a one-way password hash and verifies only the matching password', async () => {
  const encoded = await hashPassword('a long secure password');
  assert.match(encoded, /^\$argon2id\$/);
  assert.notEqual(encoded, 'a long secure password');
  assert.equal(await verifyPassword(encoded, 'a long secure password'), true);
  assert.equal(await verifyPassword(encoded, 'wrong password'), false);
});

test('access sessions expire and reject altered signatures', () => {
  process.env.AUTH_ACCESS_SECRET = 'test-secret-that-is-at-least-32-characters-long';
  const now = 1_800_000_000_000;
  const token = signAccessToken(
    { sub: 'u1', org: 'o1', sid: 's1', branch: 'b1', device: 'd1' },
    now,
  );
  assert.equal(verifyAccessToken(token, now)?.sub, 'u1');
  assert.equal(verifyAccessToken(token, now + 901_000), null);
  assert.equal(verifyAccessToken(`${token.slice(0, -1)}x`, now), null);
});

test('refresh rotation distinguishes valid, expired and reused sessions', () => {
  assert.equal(
    refreshDisposition({ exists: true, revoked: false, expired: false, active: true }),
    'rotate',
  );
  assert.equal(
    refreshDisposition({ exists: true, revoked: true, expired: false, active: true }),
    'revoke-family',
  );
  assert.equal(
    refreshDisposition({ exists: true, revoked: false, expired: true, active: true }),
    'revoke-family',
  );
  assert.equal(
    refreshDisposition({ exists: true, revoked: false, expired: false, active: false }),
    'revoke-family',
  );
  assert.equal(
    refreshDisposition({ exists: false, revoked: false, expired: false, active: false }),
    'invalid',
  );
});

test('authorization denies missing permissions, inactive users, revoked and expired sessions', () => {
  assert.equal(hasPermission(['users.view', 'reports.view'], 'users.view'), true);
  assert.equal(hasPermission(['users.view'], 'users.delete'), false);
  assert.equal(
    isSessionAuthorized({ status: 'active', revoked: false, expiresAt: 2_000, now: 1_000 }),
    true,
  );
  assert.equal(
    isSessionAuthorized({ status: 'inactive', revoked: false, expiresAt: 2_000, now: 1_000 }),
    false,
  );
  assert.equal(
    isSessionAuthorized({ status: 'active', revoked: true, expiresAt: 2_000, now: 1_000 }),
    false,
  );
  assert.equal(
    isSessionAuthorized({ status: 'active', revoked: false, expiresAt: 1_000, now: 1_000 }),
    false,
  );
});

test('audit details remove secret-bearing fields before persistence', () => {
  assert.deepEqual(
    sanitizeAuditDetail({
      action: 'login',
      password: 'do-not-write',
      nested: { refreshToken: 'secret', reason: 'failure' },
    }),
    { action: 'login', nested: { reason: 'failure' } },
  );
});

test('offline authorization cache is encrypted and requires the account password', async () => {
  const payload = { signedGrant: 'signed', csrfToken: 'csrf-secret', organizationCode: 'ORG' };
  const encrypted = await encryptOfflineAuthorizationCache(payload, 'a sufficiently long password');
  assert.equal('csrf-secret'.includes(encrypted.ciphertext), false);
  assert.deepEqual(
    await decryptOfflineAuthorizationCache<typeof payload>(
      encrypted,
      'a sufficiently long password',
    ),
    payload,
  );
  await assert.rejects(decryptOfflineAuthorizationCache(encrypted, 'a different password'));
});

test('branch checks enforce organization, owner, assignment and cashier session scope', () => {
  const base = {
    organizationMatches: true,
    branchActive: true,
    isOwner: false,
    isCashier: false,
    sessionBranch: null,
    userAssigned: false,
    targetBranch: 'b1',
  };
  assert.equal(isBranchAuthorized({ ...base, isOwner: true }), true);
  assert.equal(isBranchAuthorized({ ...base, userAssigned: true }), true);
  assert.equal(
    isBranchAuthorized({ ...base, isCashier: true, sessionBranch: 'b1', userAssigned: true }),
    true,
  );
  assert.equal(
    isBranchAuthorized({ ...base, isCashier: true, sessionBranch: 'b2', userAssigned: true }),
    false,
  );
  assert.equal(isBranchAuthorized({ ...base, organizationMatches: false, isOwner: true }), false);
  assert.equal(isBranchAuthorized({ ...base, branchActive: false, isOwner: true }), false);
});

test('offline grants are signed, time-limited and bound to the configured device identity', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const previous = process.env.AUTH_OFFLINE_PRIVATE_KEY;
  process.env.AUTH_OFFLINE_PRIVATE_KEY = keys.privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  try {
    const at = Date.now();
    const compact = createOfflineGrant(
      {
        organizationId: 'org-a',
        organizationCode: 'ORG',
        userId: 'user-a',
        deviceId: 'device-a',
        username: 'operator',
        branchId: 'branch-a',
        name: 'Operator',
        email: 'operator@example.test',
        roles: ['Cashier'],
        permissions: ['pos.access'],
        branches: [{ id: 'branch-a', name: 'Main' }],
      },
      at,
    );
    const [payloadPart, signaturePart] = compact.split('.');
    assert.ok(payloadPart && signaturePart);
    const payload = Buffer.from(payloadPart, 'base64url');
    assert.equal(
      verify('sha256', payload, keys.publicKey, Buffer.from(signaturePart, 'base64url')),
      true,
    );
    const grant = JSON.parse(payload.toString()) as {
      deviceId: string;
      expiresAt: number;
      permissions: string[];
    };
    assert.equal(grant.deviceId, 'device-a');
    assert.equal(grant.expiresAt, at + 24 * 60 * 60_000);
    assert.deepEqual(grant.permissions, ['pos.access']);
    assert.equal(
      validateOfflineAuthorizationGrant(grant as never, 'device-a', at + 60_000).userId,
      'user-a',
    );
    assert.throws(
      () => validateOfflineAuthorizationGrant(grant as never, 'device-b', at + 60_000),
      /bound to another device/,
    );
    assert.throws(
      () => validateOfflineAuthorizationGrant(grant as never, 'device-a', at + 24 * 60 * 60_000),
      /expired/,
    );
    assert.equal(
      verify(
        'sha256',
        Buffer.from(`${payloadPart} `),
        keys.publicKey,
        Buffer.from(signaturePart, 'base64url'),
      ),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.AUTH_OFFLINE_PRIVATE_KEY;
    else process.env.AUTH_OFFLINE_PRIVATE_KEY = previous;
  }
});

test('SQLite auth migration creates offline session tables and unique login names', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const migrations = new URL('../../../../database/sqlite/migrations/', import.meta.url).pathname;
  migrateSqlite(db, decodeURIComponent(migrations.replace(/^\//, '')));
  const columns = db.exec("PRAGMA table_info('users')")[0]?.values ?? [];
  assert.ok(columns.some((column) => column[1] === 'username'));
  assert.equal(db.exec("SELECT name FROM sqlite_master WHERE name='offline_auth_cache'").length, 1);
  const at = new Date().toISOString();
  const orgA = '10000000-0000-4000-8000-000000000001';
  const orgB = '10000000-0000-4000-8000-000000000002';
  const userA = '20000000-0000-4000-8000-000000000001';
  const branchB = '30000000-0000-4000-8000-000000000001';
  db.run('INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)', [
    orgA,
    'Org A',
    'A',
    at,
    at,
  ]);
  db.run('INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)', [
    orgB,
    'Org B',
    'B',
    at,
    at,
  ]);
  db.run(
    'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    [branchB, orgB, 'B1', 'Branch B', at, at],
  );
  db.run(
    'INSERT INTO users(id,organization_id,email,display_name,username,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [userA, orgA, 'one@example.test', 'One', 'operator', 'active', at, at],
  );
  assert.throws(() =>
    db.run(
      'INSERT INTO users(id,organization_id,email,display_name,username,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        '20000000-0000-4000-8000-000000000002',
        orgA,
        'two@example.test',
        'Two',
        'operator',
        'active',
        at,
        at,
      ],
    ),
  );
  assert.throws(() =>
    db.run(
      'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      ['40000000-0000-4000-8000-000000000001', orgA, userA, branchB, at, at],
    ),
  );
  db.close();
});

test('login throttle helper reports remaining wait accurately without locking expired attempts', () => {
  const now = new Date('2026-12-26T11:10:00.000Z');
  assert.deepEqual(loginThrottleDetails(null, now), { throttled: false });
  assert.deepEqual(loginThrottleDetails('2026-12-26T11:10:00.000Z', now), { throttled: false });
  assert.deepEqual(loginThrottleDetails('2026-12-26T11:05:00.000Z', now), { throttled: false });
  assert.deepEqual(loginThrottleDetails('2026-12-26T11:10:45.000Z', now), {
    throttled: true,
    retryAfterSeconds: 45,
    message: 'Too many failed sign-in attempts. Please wait 1 minute and try again.',
  });
  assert.deepEqual(loginThrottleDetails('2026-12-26T11:16:36.000Z', now), {
    throttled: true,
    retryAfterSeconds: 396,
    message: 'Too many failed sign-in attempts. Please wait 7 minutes and try again.',
  });
});

test('login lookup mode resolves org from email for web and paired desktop sign-in', () => {
  assert.equal(resolveLoginLookupMode({}), 'email');
  assert.equal(
    resolveLoginLookupMode({ deviceId: '89bca3cd-aa2f-46b1-b059-083323ccef1e' }),
    'email',
  );
  assert.equal(
    resolveLoginLookupMode({
      deviceId: '89bca3cd-aa2f-46b1-b059-083323ccef1e',
      organizationCode: '   ',
    }),
    'email',
  );
  assert.equal(
    resolveLoginLookupMode({
      deviceId: '89bca3cd-aa2f-46b1-b059-083323ccef1e',
      organizationCode: 'ALPHA',
    }),
    'legacy_desktop',
  );
});

test('two-role policy restricts only the four Owner-only permissions from Cashier', () => {
  assert.deepEqual([...OWNER_ONLY_PERMISSIONS].sort(), [
    'branches.assign',
    'devices.manage',
    'roles.manage',
    'users.delete',
  ]);
  for (const code of OWNER_ONLY_PERMISSIONS) {
    assert.equal(cashierRestrictedPermission(code), true, code);
  }
  for (const code of [
    'reports.view',
    'reports.export',
    'users.view',
    'users.create',
    'users.update',
    'roles.view',
    'permissions.view',
    'purchases.reports.view',
    'pos.access',
    'inventory.view',
  ]) {
    assert.equal(cashierRestrictedPermission(code), false, code);
  }
});
