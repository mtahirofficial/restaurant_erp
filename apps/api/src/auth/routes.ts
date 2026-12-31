import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { getMysqlPool, MysqlConfigurationError } from '../db/mysql.js';
import {
  assertBranchAccess,
  assertStockLocationAccess,
  authenticate,
  requirePermission,
  sendError,
} from './middleware.js';
import { createOfflineGrant } from './offline-grant.js';
import { cashierRestrictedPermission, loadUserAccess } from './permissions.js';
import {
  AuthenticationConfigurationError,
  hashPassword,
  dummyPasswordHash,
  opaqueToken,
  refreshDisposition,
  signAccessToken,
  secretHash,
  sanitizeAuditDetail,
  tokenHash,
  uuid,
  verifyPassword,
} from './security.js';

export const authRouter = Router();
const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) =>
    response.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many authentication requests; try again later',
      },
    }),
});
const refreshLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 60,
  keyGenerator: (request) => {
    const token = request.cookies?.refresh_token;
    return typeof token === 'string' && token.length > 0
      ? `refresh:tok:${tokenHash(token)}`
      : `refresh:ip:${ipKeyGenerator(request.ip ?? '127.0.0.1')}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) =>
    response.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many session refresh requests; try again later',
      },
    }),
});
const now = () => new Date();
const pathId = (request: Request): string => request.params.id as string;
const validEmail = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 191;
const validUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
const pairingRequestLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) =>
    response.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many pairing requests; try again later',
      },
    }),
});
const pairingStatusLimiter = rateLimit({
  windowMs: 5 * 60_000,
  limit: 180,
  keyGenerator: (request) => {
    const deviceId =
      typeof request.body?.deviceId === 'string' ? request.body.deviceId.trim().slice(0, 64) : '';
    return `pair-status:${ipKeyGenerator(request.ip ?? '127.0.0.1')}:${deviceId}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) =>
    response.status(429).json({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many status checks; try again shortly',
      },
    }),
});
const safeTokenEquals = (storedHash: string, candidateToken: string) => {
  const actual = tokenHash(candidateToken);
  return (
    Buffer.byteLength(storedHash) === Buffer.byteLength(actual) &&
    timingSafeEqual(Buffer.from(storedHash), Buffer.from(actual))
  );
};
const setSessionCookies = (response: Response, access: string, refresh: string, csrf: string) => {
  response.cookie('access_token', access, {
    httpOnly: true,
    sameSite: 'none',
    secure: true,
    path: '/',
    maxAge: 15 * 60_000,
  });
  response.cookie('refresh_token', refresh, {
    httpOnly: true,
    sameSite: 'none',
    secure: true,
    path: '/api/auth',
    maxAge: 30 * 86400_000,
  });
  response.cookie('csrf_token', csrf, {
    httpOnly: false,
    secure: true,
    sameSite: 'none',
    path: '/',
  });
};
const clearSessionCookies = (response: Response) => {
  for (const name of ['access_token', 'refresh_token', 'csrf_token'])
    response.clearCookie(name, {
      path: name === 'refresh_token' ? '/api/auth' : '/',
      secure: true,
      sameSite: 'none',
    });
};
const csrfValid = (request: Request) => {
  const cookie = request.cookies?.csrf_token,
    header = request.get('x-csrf-token');
  if (
    typeof cookie === 'string' &&
    typeof header === 'string' &&
    Buffer.byteLength(cookie) === Buffer.byteLength(header)
  )
    return timingSafeEqual(Buffer.from(cookie), Buffer.from(header));
  return false;
};
export function csrfGuard(request: Request, response: Response, next: () => void) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next();
  if ((request.cookies?.access_token || request.cookies?.refresh_token) && !csrfValid(request))
    return sendError(response, 403, 'CSRF_INVALID', 'CSRF token is invalid');
  return next();
}
export async function audit(
  orgId: string,
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string,
  detail: object = {},
) {
  const at = now();
  await getMysqlPool().query(
    'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      uuid(),
      orgId,
      actorId,
      action,
      entityType,
      entityId,
      JSON.stringify(sanitizeAuditDetail(detail)),
      at,
      at,
      at,
    ],
  );
}
async function issueSession(
  response: Response,
  input: {
    id: string;
    org: string;
    user: string;
    branch: string | null;
    family?: string;
    device: string | null;
  },
) {
  const refresh = opaqueToken(),
    csrf = opaqueToken();
  const id = uuid(),
    at = now(),
    expires = new Date(at.getTime() + 30 * 86400_000);
  await getMysqlPool().query(
    'INSERT INTO auth_sessions(id,organization_id,user_id,branch_id,device_id,token_family_id,refresh_token_hash,expires_at,last_used_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    [
      id,
      input.org,
      input.user,
      input.branch,
      input.device,
      input.family ?? uuid(),
      tokenHash(refresh),
      expires,
      at,
      at,
      at,
    ],
  );
  const accessToken = signAccessToken({
    sub: input.user,
    org: input.org,
    sid: id,
    branch: input.branch,
    device: input.device,
  });
  setSessionCookies(response, accessToken, refresh, csrf);
  return { sessionId: id, csrfToken: csrf, accessToken };
}
const normalizeLogin = (value: string) => value.trim().toLowerCase();

export function loginThrottleDetails(
  lockedUntil: string | Date | null | undefined,
  at: Date = now(),
): { throttled: false } | { throttled: true; retryAfterSeconds: number; message: string } {
  if (!lockedUntil) return { throttled: false };
  const remainingMs = new Date(lockedUntil).getTime() - at.getTime();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return { throttled: false };
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const retryAfterMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return {
    throttled: true,
    retryAfterSeconds,
    message: `Too many failed sign-in attempts. Please wait ${retryAfterMinutes} minute${retryAfterMinutes === 1 ? '' : 's'} and try again.`,
  };
}

export function resolveLoginLookupMode(input: {
  deviceId?: unknown;
  organizationCode?: unknown;
}): 'legacy_desktop' | 'email' {
  const hasDeviceId = typeof input.deviceId === 'string' && input.deviceId.trim().length > 0;
  const hasOrganizationCode =
    typeof input.organizationCode === 'string' && input.organizationCode.trim().length > 0;
  return hasDeviceId && hasOrganizationCode ? 'legacy_desktop' : 'email';
}

authRouter.post('/login', limiter, async (request, response, next) => {
  try {
    const { email, identifier, password, organizationCode, branchId, branchCode, deviceId } =
      request.body ?? {};
    const rawLogin = typeof email === 'string' && email.trim() ? email : identifier;
    const lookupMode = resolveLoginLookupMode({ deviceId, organizationCode });
    if (
      typeof rawLogin !== 'string' ||
      !rawLogin.trim() ||
      rawLogin.trim().length > 191 ||
      typeof password !== 'string' ||
      password.length > 1024 ||
      (organizationCode !== undefined &&
        (typeof organizationCode !== 'string' || organizationCode.length > 191)) ||
      (deviceId !== undefined &&
        deviceId !== null &&
        (typeof deviceId !== 'string' || deviceId.trim().length > 191)) ||
      (branchCode !== undefined &&
        (typeof branchCode !== 'string' || branchCode.trim().length > 191))
    )
      return sendError(response, 400, 'VALIDATION_ERROR', 'Email and password are required');
    const normalized = normalizeLogin(rawLogin),
      address = request.ip ?? 'unknown',
      at = now();
    const key = secretHash(normalized),
      ipKey = secretHash(address);
    const [lockedRows] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT locked_until FROM auth_login_attempts WHERE identifier_hash=? AND address_hash=?',
      [key, ipKey],
    );
    const throttle = loginThrottleDetails(lockedRows[0]?.locked_until, at);
    if (throttle.throttled) {
      response.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return sendError(response, 429, 'LOGIN_THROTTLED', throttle.message);
    }
    // Web and paired Desktop email/password login resolve organization strictly from the database
    // by unique email and ignore any client-supplied organization/role/permissions.
    // Legacy Desktop login (organizationCode + identifier + deviceId) remains supported.
    const [rows] =
      lookupMode === 'legacy_desktop'
        ? await getMysqlPool().query<RowDataPacket[]>(
            `SELECT u.id,u.organization_id,u.username,u.password_hash,u.status,u.failed_login_attempts,u.locked_until,o.code organization_code
             FROM users u JOIN organizations o ON o.id=u.organization_id
             WHERE o.code=? AND (LOWER(u.email)=? OR LOWER(u.username)=?) LIMIT 2`,
            [organizationCode.trim(), normalized, normalized],
          )
        : await getMysqlPool().query<RowDataPacket[]>(
            `SELECT u.id,u.organization_id,u.username,u.password_hash,u.status,u.failed_login_attempts,u.locked_until,o.code organization_code
             FROM users u JOIN organizations o ON o.id=u.organization_id
             WHERE LOWER(TRIM(u.email))=? LIMIT 2`,
            [normalized],
          );
    const user = rows.length === 1 ? rows[0] : undefined;
    const goodPassword = await verifyPassword(
      user?.password_hash ? String(user.password_hash) : dummyPasswordHash,
      password,
    );
    if (
      !user ||
      user.status !== 'active' ||
      (user.locked_until && new Date(user.locked_until).getTime() > at.getTime()) ||
      !goodPassword
    ) {
      await getMysqlPool().query(
        `INSERT INTO auth_login_attempts(id,identifier_hash,address_hash,failed_count,window_started_at,locked_until,updated_at)
        VALUES(?,?,?,1,?,NULL,?) ON DUPLICATE KEY UPDATE
          failed_count=IF(window_started_at < DATE_SUB(VALUES(updated_at),INTERVAL 15 MINUTE),1,failed_count+1),
          locked_until=IF(window_started_at < DATE_SUB(VALUES(updated_at),INTERVAL 15 MINUTE),NULL,IF(failed_count>=5,DATE_ADD(VALUES(updated_at),INTERVAL 15 MINUTE),locked_until)),
          window_started_at=IF(window_started_at < DATE_SUB(VALUES(updated_at),INTERVAL 15 MINUTE),VALUES(window_started_at),window_started_at),
          updated_at=VALUES(updated_at)`,
        [uuid(), key, ipKey, at, at],
      );
      if (user) {
        await getMysqlPool().query(
          'UPDATE users SET failed_login_attempts=failed_login_attempts+1,locked_until=IF(failed_login_attempts+1>=8,DATE_ADD(?,INTERVAL 15 MINUTE),locked_until),updated_at=? WHERE organization_id=? AND id=?',
          [at, at, user.organization_id, user.id],
        );
        await audit(
          String(user.organization_id),
          String(user.id),
          'auth.login.failed',
          'user',
          String(user.id),
        );
      }
      if (user && goodPassword && user.status !== 'active') {
        return sendError(
          response,
          401,
          'ACCOUNT_INACTIVE',
          'This account is inactive. Contact your administrator.',
        );
      }
      return sendError(
        response,
        401,
        'INVALID_CREDENTIALS',
        'Invalid credentials or inactive account',
      );
    }
    let branch: string | null =
      typeof branchId === 'string' && branchId.trim() ? branchId.trim() : null;
    const requestedBranchCode =
      typeof branchCode === 'string' && branchCode.trim() ? branchCode.trim() : null;
    if (requestedBranchCode) {
      const [branchRows] = await getMysqlPool().query<RowDataPacket[]>(
        "SELECT id FROM branches WHERE organization_id=? AND code=? AND status='active'",
        [user.organization_id, requestedBranchCode],
      );
      if (!branchRows[0])
        return sendError(
          response,
          403,
          'BRANCH_DENIED',
          'Branch code is not active in this organization',
        );
      const resolvedBranch = String(branchRows[0].id);
      if (branch && branch !== resolvedBranch)
        return sendError(response, 403, 'BRANCH_DENIED', 'Branch ID and code do not match');
      branch = resolvedBranch;
    }
    const device: string | null =
      typeof deviceId === 'string' && deviceId.trim().length > 0 ? deviceId.trim() : null;
    if (device) {
      const [deviceRows] = await getMysqlPool().query<RowDataPacket[]>(
        "SELECT branch_id FROM devices WHERE organization_id=? AND id=? AND status='active'",
        [user.organization_id, device],
      );
      if (!deviceRows[0])
        return sendError(
          response,
          401,
          'DEVICE_INVALID',
          'This device is not authorized for your organization or is inactive.',
        );
      if (branch && branch !== deviceRows[0].branch_id)
        return sendError(response, 403, 'BRANCH_DENIED', 'Device is registered to another branch');
      branch = String(deviceRows[0].branch_id);
      await getMysqlPool().query('UPDATE devices SET last_seen_at=?,updated_at=? WHERE id=?', [
        at,
        at,
        device,
      ]);
    }
    const [roleRows] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT r.name FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.organization_id=? AND ur.user_id=?',
      [user.organization_id, user.id],
    );
    const isOwner = roleRows.some((row) => String(row.name).toLowerCase() === 'owner');
    const isCashier = roleRows.some((row) => String(row.name).toLowerCase() === 'cashier');
    if (!branch && !isOwner) {
      const [assignedBranches] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT b.id FROM user_branch_access uba
         JOIN branches b ON b.organization_id=uba.organization_id AND b.id=uba.branch_id
         WHERE uba.organization_id=? AND uba.user_id=? AND b.status='active'
         ORDER BY b.created_at, b.code LIMIT 2`,
        [user.organization_id, user.id],
      );
      if (assignedBranches.length === 1) {
        branch = String(assignedBranches[0]!.id);
      } else if (isCashier && assignedBranches.length === 0) {
        return sendError(
          response,
          403,
          'BRANCH_DENIED',
          'User is not assigned to an active branch',
        );
      } else if (isCashier) {
        return sendError(
          response,
          400,
          'BRANCH_REQUIRED',
          'Cashier sign-in requires a branch or registered POS device',
        );
      }
    }
    if (branch) {
      const [validBranch] = await getMysqlPool().query<RowDataPacket[]>(
        "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active'",
        [user.organization_id, branch],
      );
      if (!validBranch.length)
        return sendError(
          response,
          403,
          'BRANCH_DENIED',
          'Branch does not belong to this organization',
        );
    }
    if (branch && !isOwner) {
      const [branchRows] = await getMysqlPool().query<RowDataPacket[]>(
        'SELECT 1 FROM user_branch_access WHERE organization_id=? AND user_id=? AND branch_id=?',
        [user.organization_id, user.id, branch],
      );
      if (!branchRows.length)
        return sendError(response, 403, 'BRANCH_DENIED', 'User is not assigned to this branch');
    }
    if (
      device &&
      !process.env.AUTH_OFFLINE_PRIVATE_KEY &&
      !process.env.AUTH_OFFLINE_PRIVATE_KEY_PATH
    )
      return sendError(
        response,
        503,
        'OFFLINE_AUTH_UNAVAILABLE',
        'POS offline authentication is not configured',
      );
    const profile = await currentUser(String(user.organization_id), String(user.id), branch);
    const offlineGrant =
      device && profile
        ? createOfflineGrant({
            organizationId: String(user.organization_id),
            organizationCode: String(user.organization_code),
            userId: String(user.id),
            deviceId: device,
            username: String(user.username),
            branchId: branch,
            name: profile.name,
            email: profile.email,
            roles: profile.roles,
            permissions: profile.permissions,
            branches: branch ? profile.branches.filter((item) => item.id === branch) : [],
          })
        : undefined;
    const sess = await issueSession(response, {
      id: String(user.id),
      org: String(user.organization_id),
      user: String(user.id),
      branch,
      device,
    });
    await getMysqlPool().query(
      'UPDATE users SET failed_login_attempts=0,locked_until=NULL,updated_at=? WHERE organization_id=? AND id=?',
      [at, user.organization_id, user.id],
    );
    await getMysqlPool().query(
      'DELETE FROM auth_login_attempts WHERE identifier_hash=? AND address_hash=?',
      [key, ipKey],
    );
    await audit(
      String(user.organization_id),
      String(user.id),
      'auth.login.succeeded',
      'auth_session',
      sess.sessionId,
      { deviceId: device, branchId: branch },
    );
    response.json({
      user: profile,
      session: {
        id: sess.sessionId,
        csrfToken: sess.csrfToken,
        ...(request.get('x-pos-client') === 'tauri' ? { accessToken: sess.accessToken } : {}),
      },
      ...(offlineGrant ? { offlineGrant } : {}),
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (error instanceof AuthenticationConfigurationError) {
      console.error('Login authentication configuration is missing or invalid');
      return sendError(
        response,
        503,
        'AUTH_CONFIGURATION_UNAVAILABLE',
        'Sign-in is unavailable. Ask the administrator to check the API authentication configuration.',
      );
    }
    if (
      error instanceof MysqlConfigurationError ||
      (code &&
        [
          'ECONNREFUSED',
          'ENOTFOUND',
          'EAI_AGAIN',
          'ETIMEDOUT',
          'PROTOCOL_CONNECTION_LOST',
          'ER_ACCESS_DENIED_ERROR',
          'ER_BAD_DB_ERROR',
          'HANDSHAKE_SSL_ERROR',
        ].includes(code))
    ) {
      console.error('Login database unavailable', code ?? 'MYSQL_CONFIGURATION_MISSING');
      return sendError(
        response,
        503,
        'AUTH_DATABASE_UNAVAILABLE',
        'Sign-in database is unavailable. Ask the administrator to check the API MySQL configuration.',
      );
    }
    return next(error);
  }
});

async function currentUser(org: string, user: string, sessionBranch?: string | null) {
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT u.id,u.organization_id,o.code organization_code,u.username,u.email,u.display_name,u.status,u.created_at,u.updated_at
    FROM users u
    JOIN organizations o ON o.id=u.organization_id
    WHERE u.organization_id=? AND u.id=?`,
    [org, user],
  );
  const row = rows[0];
  if (!row) return null;
  const access = await loadUserAccess(getMysqlPool(), org, user);
  const isOwner = access.roles.some((role) => role.toLowerCase() === 'owner');
  const [branchRows] = isOwner
    ? await getMysqlPool().query<RowDataPacket[]>(
        "SELECT id,name FROM branches WHERE organization_id=? AND status='active' ORDER BY name",
        [org],
      )
    : await getMysqlPool().query<RowDataPacket[]>(
        "SELECT b.id,b.name FROM branches b JOIN user_branch_access a ON a.branch_id=b.id AND a.organization_id=b.organization_id WHERE a.organization_id=? AND a.user_id=? AND b.status='active'",
        [org, user],
      );
  const branches = branchRows.map((branch) => ({
    id: String(branch.id),
    name: String(branch.name),
  }));
  const roles = access.roles;
  const visibleBranches =
    !isOwner && roles.some((role) => role.toLowerCase() === 'cashier')
      ? branches.filter((branch) => branch.id === sessionBranch)
      : branches;
  return {
    id: row.id,
    organizationId: row.organization_id,
    organizationCode: row.organization_code,
    username: row.username,
    email: row.email,
    name: row.display_name,
    status: row.status,
    roles,
    permissions: access.permissions,
    branches: visibleBranches,
  };
}
authRouter.get('/me', authenticate, async (request, response, next) => {
  try {
    const csrfCookie = request.cookies?.csrf_token;
    response.json({
      user: await currentUser(request.auth!.org, request.auth!.sub, request.auth!.branch),
      branchId: request.auth!.branch,
      ...(typeof csrfCookie === 'string' && csrfCookie ? { csrfToken: csrfCookie } : {}),
    });
  } catch (error) {
    return next(error);
  }
});
authRouter.get('/sessions', authenticate, async (request, response, next) => {
  try {
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT s.id,s.branch_id,s.device_id,d.name device_name,s.created_at,s.last_used_at,s.expires_at
    FROM auth_sessions s LEFT JOIN devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
    WHERE s.organization_id=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>? ORDER BY s.created_at DESC`,
      [request.auth!.org, request.auth!.sub, now()],
    );
    response.json({
      sessions: rows.map((row) => ({ ...row, current: row.id === request.auth!.sid })),
    });
  } catch (error) {
    return next(error);
  }
});
authRouter.delete('/sessions/:id', csrfGuard, authenticate, async (request, response, next) => {
  try {
    const sessionId = String(request.params.id),
      at = now();
    const [result] = await getMysqlPool().query(
      'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND id=? AND revoked_at IS NULL',
      [at, at, request.auth!.org, request.auth!.sub, sessionId],
    );
    if (!(result as { affectedRows: number }).affectedRows)
      return sendError(response, 404, 'NOT_FOUND', 'Active session not found');
    await audit(
      request.auth!.org,
      request.auth!.sub,
      'auth.session.revoked',
      'auth_session',
      sessionId,
    );
    if (sessionId === request.auth!.sid) clearSessionCookies(response);
    response.status(204).end();
  } catch (error) {
    return next(error);
  }
});
authRouter.post('/offline-grant', csrfGuard, authenticate, async (request, response, next) => {
  try {
    if (!request.auth!.device)
      return sendError(
        response,
        400,
        'DEVICE_REQUIRED',
        'Offline grants require a registered POS device session',
      );
    const profile = await currentUser(request.auth!.org, request.auth!.sub, request.auth!.branch);
    if (!profile) return sendError(response, 401, 'ACCOUNT_INACTIVE', 'Account is unavailable');
    response.json({
      offlineGrant: createOfflineGrant({
        organizationId: request.auth!.org,
        organizationCode: profile.organizationCode,
        userId: request.auth!.sub,
        deviceId: request.auth!.device,
        username: profile.username,
        branchId: request.auth!.branch,
        name: profile.name,
        email: profile.email,
        roles: profile.roles,
        permissions: profile.permissions,
        branches: request.auth!.branch
          ? profile.branches.filter((item) => item.id === request.auth!.branch)
          : [],
      }),
    });
  } catch (error) {
    return next(error);
  }
});
authRouter.post('/refresh', refreshLimiter, csrfGuard, async (request, response, next) => {
  try {
    const desktopClient = request.get('x-pos-client') === 'tauri';
    const token = request.cookies?.refresh_token;
    if (typeof token !== 'string')
      return sendError(response, 401, 'REFRESH_INVALID', 'Refresh session is invalid');
    const pool = getMysqlPool(),
      hash = tokenHash(token),
      at = now();
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT s.*,u.status,d.status AS device_status FROM auth_sessions s JOIN users u ON u.organization_id=s.organization_id AND u.id=s.user_id LEFT JOIN devices d ON d.organization_id=s.organization_id AND d.id=s.device_id WHERE s.refresh_token_hash=? FOR UPDATE',
        [hash],
      );
      const session = rows[0];
      const disposition = refreshDisposition({
        exists: Boolean(session),
        revoked: Boolean(session?.revoked_at),
        expired: Boolean(session && new Date(session.expires_at).getTime() <= at.getTime()),
        active:
          session?.status === 'active' &&
          (!session.device_id || session.device_status === 'active'),
      });
      if (disposition !== 'rotate') {
        if (session)
          await connection.query(
            'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE token_family_id=? AND revoked_at IS NULL',
            [at, at, session.token_family_id],
          );
        await connection.commit();
        clearSessionCookies(response);
        return sendError(
          response,
          401,
          'REFRESH_REUSE',
          'Session expired or refresh token reused; sign in again',
        );
      }
      if (!session) throw new Error('Refresh session disappeared during rotation');
      const nextRefresh = opaqueToken(),
        nextId = uuid();
      await connection.query('UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE id=?', [
        at,
        at,
        session.id,
      ]);
      await connection.query(
        'INSERT INTO auth_sessions(id,organization_id,user_id,branch_id,device_id,token_family_id,refresh_token_hash,expires_at,last_used_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          nextId,
          session.organization_id,
          session.user_id,
          session.branch_id,
          session.device_id,
          session.token_family_id,
          tokenHash(nextRefresh),
          new Date(at.getTime() + 30 * 86400_000),
          at,
          at,
          at,
        ],
      );
      await connection.commit();
      const csrf = opaqueToken();
      const accessToken = signAccessToken({
        sub: String(session.user_id),
        org: String(session.organization_id),
        sid: nextId,
        branch: session.branch_id ? String(session.branch_id) : null,
        device: session.device_id ? String(session.device_id) : null,
      });
      setSessionCookies(response, accessToken, nextRefresh, csrf);
      response.json({
        session: {
          id: nextId,
          csrfToken: csrf,
          ...(desktopClient ? { accessToken } : {}),
        },
      });
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  } catch (error) {
    return next(error);
  }
});
authRouter.post('/logout', csrfGuard, authenticate, async (request, response, next) => {
  try {
    const at = now();
    await getMysqlPool().query(
      'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE id=? AND organization_id=?',
      [at, at, request.auth!.sid, request.auth!.org],
    );
    await audit(
      request.auth!.org,
      request.auth!.sub,
      'auth.logout',
      'auth_session',
      request.auth!.sid,
    );
    clearSessionCookies(response);
    response.status(204).end();
  } catch (error) {
    return next(error);
  }
});
authRouter.post('/change-password', csrfGuard, authenticate, async (request, response, next) => {
  try {
    const { currentPassword, newPassword } = request.body ?? {};
    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      newPassword.length < 12 ||
      newPassword.length > 1024
    )
      return sendError(
        response,
        400,
        'VALIDATION_ERROR',
        'Current password and a new password of at least 12 characters are required',
      );
    const connection = await getMysqlPool().getConnection();
    const at = now();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT password_hash FROM users WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
        [request.auth!.org, request.auth!.sub],
      );
      if (
        !rows[0]?.password_hash ||
        !(await verifyPassword(String(rows[0].password_hash), currentPassword))
      ) {
        await connection.rollback();
        return sendError(
          response,
          400,
          'CURRENT_PASSWORD_INVALID',
          'Current password is incorrect',
        );
      }
      await connection.query(
        'UPDATE users SET password_hash=?,password_changed_at=?,updated_at=? WHERE organization_id=? AND id=?',
        [await hashPassword(newPassword), at, at, request.auth!.org, request.auth!.sub],
      );
      await connection.query(
        'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND revoked_at IS NULL',
        [at, at, request.auth!.org, request.auth!.sub],
      );
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          uuid(),
          request.auth!.org,
          request.auth!.sub,
          'auth.password.changed',
          'user',
          request.auth!.sub,
          '{}',
          at,
          at,
          at,
        ],
      );
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    clearSessionCookies(response);
    response.status(204).end();
  } catch (error) {
    return next(error);
  }
});

authRouter.post('/forgot-password', limiter, async (request, response, next) => {
  try {
    const { email, organizationCode } = request.body ?? {};
    if (!validEmail(email) || typeof organizationCode !== 'string')
      return sendError(
        response,
        400,
        'VALIDATION_ERROR',
        'Valid email and organization code are required',
      );
    if (!['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'].every((key) => process.env[key]))
      return sendError(
        response,
        503,
        'PASSWORD_RESET_UNAVAILABLE',
        'Password reset email is not configured',
      );
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      "SELECT u.id,u.organization_id FROM users u JOIN organizations o ON o.id=u.organization_id WHERE o.code=? AND LOWER(u.email)=LOWER(?) AND u.status='active'",
      [organizationCode, email],
    );
    if (rows[0]) {
      const secret = opaqueToken(),
        at = now(),
        expires = new Date(at.getTime() + 30 * 60_000),
        tokenId = uuid();
      await getMysqlPool().query(
        'UPDATE password_reset_tokens SET consumed_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND consumed_at IS NULL',
        [at, at, rows[0].organization_id, rows[0].id],
      );
      await getMysqlPool().query(
        'INSERT INTO password_reset_tokens(id,organization_id,user_id,token_hash,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [tokenId, rows[0].organization_id, rows[0].id, tokenHash(secret), expires, at, at],
      );
      {
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: Number(process.env.SMTP_PORT ?? 587),
          secure: process.env.SMTP_SECURE === 'true',
          auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
        });
        await transporter.sendMail({
          from: process.env.SMTP_FROM,
          to: email,
          subject: 'Restaurant ERP password reset',
          text: `Use this one-time reset token within 30 minutes: ${secret}`,
        });
      }
    }
    response.json({
      message: 'If an active account matches, password reset instructions will be sent.',
    });
  } catch (error) {
    return next(error);
  }
});
authRouter.post('/reset-password', limiter, async (request, response, next) => {
  try {
    const { token, newPassword } = request.body ?? {};
    if (
      typeof token !== 'string' ||
      typeof newPassword !== 'string' ||
      newPassword.length < 12 ||
      newPassword.length > 1024
    )
      return sendError(
        response,
        400,
        'VALIDATION_ERROR',
        'A valid reset token and password of at least 12 characters are required',
      );
    const pool = getMysqlPool(),
      connection = await pool.getConnection(),
      at = now();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM password_reset_tokens WHERE token_hash=? FOR UPDATE',
        [tokenHash(token)],
      );
      const entry = rows[0];
      if (!entry || entry.consumed_at || new Date(entry.expires_at).getTime() <= at.getTime()) {
        await connection.rollback();
        return sendError(response, 400, 'RESET_TOKEN_INVALID', 'Reset token is invalid or expired');
      }
      await connection.query(
        'UPDATE password_reset_tokens SET consumed_at=?,updated_at=? WHERE id=?',
        [at, at, entry.id],
      );
      await connection.query(
        'UPDATE users SET password_hash=?,password_changed_at=?,failed_login_attempts=0,locked_until=NULL,updated_at=? WHERE organization_id=? AND id=?',
        [await hashPassword(newPassword), at, at, entry.organization_id, entry.user_id],
      );
      await connection.query(
        'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND revoked_at IS NULL',
        [at, at, entry.organization_id, entry.user_id],
      );
      await connection.commit();
      await audit(
        String(entry.organization_id),
        String(entry.user_id),
        'auth.password.reset',
        'user',
        String(entry.user_id),
      );
      clearSessionCookies(response);
      response.status(204).end();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  } catch (error) {
    return next(error);
  }
});

export const usersRouter = Router();
usersRouter.use(authenticate, csrfGuard);
const canManageDirectPermissions = (auth: NonNullable<Request['auth']>) =>
  auth.roles.some((role) => role.toLowerCase() === 'owner') &&
  auth.permissions.includes('roles.manage');
const validPermissionCodes = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= 200 &&
  value.every((code) => typeof code === 'string' && code.length <= 191);
async function replaceDirectPermissions(
  connection: PoolConnection,
  org: string,
  user: string,
  codes: string[],
) {
  const ids: string[] = [];
  for (const code of new Set(codes)) {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM permissions WHERE code=?',
      [code],
    );
    if (!rows[0]) throw new Error('INVALID_PERMISSION');
    ids.push(String(rows[0].id));
  }
  await connection.query('DELETE FROM user_permissions WHERE organization_id=? AND user_id=?', [
    org,
    user,
  ]);
  const at = now();
  for (const id of ids)
    await connection.query(
      'INSERT INTO user_permissions(id,organization_id,user_id,permission_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [uuid(), org, user, id, at, at],
    );
}
usersRouter.get('/', requirePermission('users.view'), async (req, res, next) => {
  try {
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT u.id,u.username,u.email,u.display_name,u.status,u.created_at,u.updated_at,
       GROUP_CONCAT(DISTINCT r.name) roles,
       GROUP_CONCAT(DISTINCT a.branch_id) branch_ids
       FROM users u LEFT JOIN user_roles ur ON ur.organization_id=u.organization_id AND ur.user_id=u.id
       LEFT JOIN roles r ON r.organization_id=ur.organization_id AND r.id=ur.role_id
       LEFT JOIN user_branch_access a ON a.organization_id=u.organization_id AND a.user_id=u.id
       WHERE u.organization_id=? GROUP BY u.id ORDER BY u.display_name`,
      [req.auth!.org],
    );
    res.json({
      users: rows.map((row) => ({
        id: row.id,
        username: row.username,
        email: row.email,
        name: row.display_name,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        roles: String(row.roles ?? '')
          .split(',')
          .filter(Boolean),
        branchIds: String(row.branch_ids ?? '')
          .split(',')
          .filter(Boolean),
      })),
    });
  } catch (e) {
    return next(e);
  }
});
usersRouter.post('/', requirePermission('users.create'), async (req, res, next) => {
  try {
    const {
      username,
      email,
      name,
      password,
      status = 'active',
      branchIds = [],
      roleIds = [],
      permissionCodes,
    } = req.body ?? {};
    if (
      (username !== undefined &&
        (typeof username !== 'string' || !username.trim() || username.length > 191)) ||
      !validEmail(email) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 191 ||
      typeof password !== 'string' ||
      password.length < 12 ||
      password.length > 1024 ||
      !Array.isArray(branchIds) ||
      !Array.isArray(roleIds) ||
      roleIds.length !== 1 ||
      roleIds.some((role: unknown) => typeof role !== 'string') ||
      (permissionCodes !== undefined && !validPermissionCodes(permissionCodes)) ||
      !['active', 'inactive'].includes(status)
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid user fields');
    if (roleIds.length && !req.auth!.permissions.includes('roles.manage'))
      return sendError(res, 403, 'FORBIDDEN', 'Role assignment is not permitted');
    if (permissionCodes?.length && !canManageDirectPermissions(req.auth!))
      return sendError(res, 403, 'FORBIDDEN', 'Only an owner can assign individual permissions');
    const id = uuid(),
      at = now(),
      pool = getMysqlPool(),
      connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(
        'INSERT INTO users(id,organization_id,username,email,display_name,password_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          id,
          req.auth!.org,
          username?.trim().toLowerCase() ??
            `${String(email).split('@')[0]!.toLowerCase().slice(0, 150)}-${id.slice(0, 8)}`,
          email.toLowerCase(),
          name.trim(),
          await hashPassword(password),
          status,
          at,
          at,
        ],
      );
      for (const branch of new Set(branchIds)) {
        if (typeof branch !== 'string' || !(await assertBranchAccess(req.auth!, branch)))
          throw new Error('BRANCH_DENIED');
        await connection.query(
          'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
          [uuid(), req.auth!.org, id, branch, at, at],
        );
      }
      for (const roleId of new Set<string>(roleIds)) {
        const [roles] = await connection.query<RowDataPacket[]>(
          'SELECT name FROM roles WHERE organization_id=? AND id=?',
          [req.auth!.org, roleId],
        );
        if (
          !roles.length ||
          !['owner', 'cashier'].includes(String(roles[0]!.name).toLowerCase()) ||
          (String(roles[0]!.name).toLowerCase() === 'owner' &&
            !req.auth!.roles.some((role) => role.toLowerCase() === 'owner'))
        ) {
          await connection.rollback();
          return sendError(res, 403, 'ROLE_DENIED', 'Role is unavailable or cannot be assigned');
        }
        if (
          String(roles[0]!.name).toLowerCase() === 'cashier' &&
          permissionCodes?.some(cashierRestrictedPermission)
        ) {
          await connection.rollback();
          return sendError(res, 403, 'FORBIDDEN', 'Cashiers cannot access management or reports');
        }
        await connection.query(
          'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
          [uuid(), req.auth!.org, id, roleId, at, at],
        );
      }
      if (permissionCodes?.length)
        await replaceDirectPermissions(connection, req.auth!.org, id, permissionCodes);
      await connection.commit();
      await audit(req.auth!.org, req.auth!.sub, 'users.created', 'user', id);
      res.status(201).json({ user: await currentUser(req.auth!.org, id) });
    } catch (e) {
      await connection.rollback();
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY')
        return sendError(
          res,
          409,
          'USER_EXISTS',
          'A user with this email or username already exists',
        );
      if ((e as Error).message === 'BRANCH_DENIED')
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied');
      if ((e as Error).message === 'INVALID_PERMISSION')
        return sendError(res, 400, 'INVALID_PERMISSION', 'Unknown permission');
      throw e;
    } finally {
      connection.release();
    }
  } catch (e) {
    return next(e);
  }
});
usersRouter.get('/:id', requirePermission('users.view'), async (req, res, next) => {
  try {
    const user = await currentUser(req.auth!.org, pathId(req));
    if (!user) return sendError(res, 404, 'NOT_FOUND', 'User not found');
    res.json({ user });
  } catch (e) {
    return next(e);
  }
});
usersRouter.patch('/:id', requirePermission('users.update'), async (req, res, next) => {
  try {
    const { name, username, email, status, password } = req.body ?? {};
    if (
      (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 191)) ||
      (username !== undefined &&
        (typeof username !== 'string' || !username.trim() || username.length > 191)) ||
      (email !== undefined && !validEmail(email)) ||
      (status !== undefined && !['active', 'inactive'].includes(status)) ||
      (password !== undefined &&
        (typeof password !== 'string' || password.length < 12 || password.length > 1024))
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid user fields');
    const at = now();
    const [result] = await getMysqlPool().query(
      'UPDATE users SET display_name=COALESCE(?,display_name),username=COALESCE(?,username),email=COALESCE(?,email),status=COALESCE(?,status),password_hash=COALESCE(?,password_hash),password_changed_at=IF(? IS NULL,password_changed_at,?),updated_at=? WHERE organization_id=? AND id=?',
      [
        name ?? null,
        username?.trim().toLowerCase() ?? null,
        email?.toLowerCase() ?? null,
        status ?? null,
        password ? await hashPassword(password) : null,
        password ? at : null,
        at,
        at,
        req.auth!.org,
        pathId(req),
      ],
    );
    if ((result as { affectedRows: number }).affectedRows === 0)
      return sendError(res, 404, 'NOT_FOUND', 'User not found');
    if (status === 'inactive' || password !== undefined)
      await getMysqlPool().query(
        'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND revoked_at IS NULL',
        [at, at, req.auth!.org, pathId(req)],
      );
    const action =
      status === 'inactive'
        ? 'users.deactivated'
        : status === 'active'
          ? 'users.activated'
          : 'users.updated';
    await audit(req.auth!.org, req.auth!.sub, action, 'user', pathId(req), {
      fields: Object.keys(req.body ?? {}).filter((k) => k !== 'password'),
    });
    if (password !== undefined)
      await audit(req.auth!.org, req.auth!.sub, 'users.password.changed', 'user', pathId(req));
    res.json({ user: await currentUser(req.auth!.org, pathId(req)) });
  } catch (e) {
    if ((e as { code?: string }).code === 'ER_DUP_ENTRY')
      return sendError(
        res,
        409,
        'USER_EXISTS',
        'A user with this email or username already exists',
      );
    return next(e);
  }
});
usersRouter.delete('/:id', requirePermission('users.delete'), async (req, res, next) => {
  if (
    !req.auth!.roles.some((role) => role.toLowerCase() === 'owner') ||
    pathId(req) === req.auth!.sub
  )
    return sendError(res, 403, 'FORBIDDEN', 'Only an owner can remove another user');
  try {
    const at = now();
    const [result] = await getMysqlPool().query(
      "UPDATE users SET status='inactive',updated_at=? WHERE organization_id=? AND id=?",
      [at, req.auth!.org, pathId(req)],
    );
    if (!(result as { affectedRows: number }).affectedRows)
      return sendError(res, 404, 'NOT_FOUND', 'User not found');
    await getMysqlPool().query(
      'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND user_id=? AND revoked_at IS NULL',
      [at, at, req.auth!.org, pathId(req)],
    );
    await audit(req.auth!.org, req.auth!.sub, 'users.deactivated', 'user', pathId(req));
    res.status(204).end();
  } catch (e) {
    return next(e);
  }
});
usersRouter.get('/:id/permissions', requirePermission('roles.manage'), async (req, res, next) => {
  if (!canManageDirectPermissions(req.auth!))
    return sendError(res, 403, 'FORBIDDEN', 'Only an owner can manage individual permissions');
  try {
    const [users] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT id FROM users WHERE organization_id=? AND id=?',
      [req.auth!.org, pathId(req)],
    );
    if (!users.length) return sendError(res, 404, 'NOT_FOUND', 'User not found');
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT p.code FROM user_permissions up JOIN permissions p ON p.id=up.permission_id WHERE up.organization_id=? AND up.user_id=?',
      [req.auth!.org, pathId(req)],
    );
    return res.json({ permissionCodes: rows.map((row) => String(row.code)) });
  } catch (error) {
    return next(error);
  }
});
usersRouter.put('/:id/permissions', requirePermission('roles.manage'), async (req, res, next) => {
  if (!canManageDirectPermissions(req.auth!))
    return sendError(res, 403, 'FORBIDDEN', 'Only an owner can manage individual permissions');
  const codes: unknown = req.body?.permissionCodes;
  if (!validPermissionCodes(codes))
    return sendError(res, 400, 'INVALID_PERMISSION', 'Provide a list of permission codes');
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [users] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM users WHERE organization_id=? AND id=? FOR UPDATE',
      [req.auth!.org, pathId(req)],
    );
    if (!users.length) {
      await connection.rollback();
      return sendError(res, 404, 'NOT_FOUND', 'User not found');
    }
    const [cashierRoles] = await connection.query<RowDataPacket[]>(
      `SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id AND r.organization_id=ur.organization_id
       WHERE ur.organization_id=? AND ur.user_id=? AND LOWER(r.name)='cashier' LIMIT 1`,
      [req.auth!.org, pathId(req)],
    );
    if (cashierRoles.length && codes.some(cashierRestrictedPermission)) {
      await connection.rollback();
      return sendError(res, 403, 'FORBIDDEN', 'Cashiers cannot access management or reports');
    }
    await replaceDirectPermissions(connection, req.auth!.org, pathId(req), codes);
    await connection.commit();
    await audit(req.auth!.org, req.auth!.sub, 'users.permissions.changed', 'user', pathId(req), {
      permissionCodes: [...new Set(codes)],
    });
    return res.json({ permissionCodes: [...new Set(codes)] });
  } catch (error) {
    await connection.rollback();
    if ((error as Error).message === 'INVALID_PERMISSION')
      return sendError(res, 400, 'INVALID_PERMISSION', 'Unknown permission');
    return next(error);
  } finally {
    connection.release();
  }
});
usersRouter.get('/:id/branches', requirePermission('users.view'), async (req, res, next) => {
  try {
    const isOwner = req.auth!.roles.some((role) => role.toLowerCase() === 'owner');
    if (
      !isOwner &&
      req.auth!.roles.some((role) => role.toLowerCase() === 'cashier') &&
      !req.auth!.branch
    )
      return res.json({ branches: [] });
    const [rows] = isOwner
      ? await getMysqlPool().query<RowDataPacket[]>(
          "SELECT b.id,b.name,b.code FROM branches b JOIN user_branch_access a ON a.branch_id=b.id AND a.organization_id=b.organization_id WHERE a.organization_id=? AND a.user_id=? AND b.status='active' ORDER BY b.name",
          [req.auth!.org, pathId(req)],
        )
      : await getMysqlPool().query<RowDataPacket[]>(
          `SELECT DISTINCT b.id,b.name,b.code FROM branches b
           JOIN user_branch_access target ON target.organization_id=b.organization_id AND target.branch_id=b.id
           JOIN user_branch_access actor ON actor.organization_id=b.organization_id AND actor.branch_id=b.id
           WHERE b.organization_id=? AND target.user_id=? AND actor.user_id=? AND b.status='active'
           ${req.auth!.roles.some((role) => role.toLowerCase() === 'cashier') ? 'AND b.id=?' : ''} ORDER BY b.name`,
          req.auth!.roles.some((role) => role.toLowerCase() === 'cashier')
            ? [req.auth!.org, pathId(req), req.auth!.sub, req.auth!.branch]
            : [req.auth!.org, pathId(req), req.auth!.sub],
        );
    res.json({ branches: rows });
  } catch (e) {
    return next(e);
  }
});
usersRouter.put('/:id/roles', requirePermission('roles.manage'), async (req, res, next) => {
  try {
    const { roleIds } = req.body ?? {};
    if (
      !Array.isArray(roleIds) ||
      roleIds.length !== 1 ||
      roleIds.some((id: unknown) => typeof id !== 'string')
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'roleIds must be a list of IDs');
    const connection = await getMysqlPool().getConnection(),
      at = now();
    try {
      await connection.beginTransaction();
      const [users] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, pathId(req)],
      );
      if (!users.length) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'User not found');
      }
      await connection.query('DELETE FROM user_roles WHERE organization_id=? AND user_id=?', [
        req.auth!.org,
        pathId(req),
      ]);
      for (const roleId of new Set<string>(roleIds)) {
        const [roles] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM roles WHERE organization_id=? AND id=? AND LOWER(name) IN ('owner','cashier')",
          [req.auth!.org, roleId],
        );
        if (!roles.length) {
          await connection.rollback();
          return sendError(res, 400, 'ROLE_INVALID', 'Role does not belong to this organization');
        }
        const [ownerRole] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM roles WHERE organization_id=? AND id=? AND LOWER(name)='owner'",
          [req.auth!.org, roleId],
        );
        if (ownerRole.length && !req.auth!.roles.some((role) => role.toLowerCase() === 'owner')) {
          await connection.rollback();
          return sendError(
            res,
            403,
            'ROLE_ESCALATION_DENIED',
            'Only an existing Owner can assign the Owner role',
          );
        }
        await connection.query(
          'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
          [uuid(), req.auth!.org, pathId(req), roleId, at, at],
        );
      }
      await connection.commit();
      await audit(req.auth!.org, req.auth!.sub, 'users.roles.changed', 'user', pathId(req), {
        roleCount: new Set(roleIds).size,
      });
      res.json({ roles: roleIds });
    } catch (e) {
      await connection.rollback();
      throw e;
    } finally {
      connection.release();
    }
  } catch (e) {
    return next(e);
  }
});
usersRouter.put('/:id/branches', requirePermission('branches.assign'), async (req, res, next) => {
  try {
    const { branchIds } = req.body ?? {};
    if (!Array.isArray(branchIds) || branchIds.some((id: unknown) => typeof id !== 'string'))
      return sendError(res, 400, 'VALIDATION_ERROR', 'branchIds must be a list of IDs');
    const pool = getMysqlPool(),
      connection = await pool.getConnection(),
      at = now();
    try {
      await connection.beginTransaction();
      const [users] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM users WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, pathId(req)],
      );
      if (!users.length) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'User not found');
      }
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT branch_id FROM user_branch_access WHERE organization_id=? AND user_id=?',
        [req.auth!.org, pathId(req)],
      );
      for (const assignment of existing) {
        if (!(await assertBranchAccess(req.auth!, String(assignment.branch_id)))) {
          await connection.rollback();
          return sendError(
            res,
            403,
            'BRANCH_DENIED',
            'Cannot change assignments outside your branch access',
          );
        }
      }
      await connection.query(
        'DELETE FROM user_branch_access WHERE organization_id=? AND user_id=?',
        [req.auth!.org, pathId(req)],
      );
      for (const branch of new Set<string>(branchIds)) {
        if (!(await assertBranchAccess(req.auth!, branch))) {
          await connection.rollback();
          return sendError(
            res,
            403,
            'BRANCH_DENIED',
            'Branch access denied or branch does not belong to this organization',
          );
        }
        await connection.query(
          'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
          [uuid(), req.auth!.org, pathId(req), branch, at, at],
        );
      }
      await connection.commit();
      await audit(req.auth!.org, req.auth!.sub, 'users.branches.changed', 'user', pathId(req), {
        branchCount: new Set(branchIds).size,
      });
      res.json({ branches: branchIds });
    } catch (e) {
      await connection.rollback();
      throw e;
    } finally {
      connection.release();
    }
  } catch (e) {
    return next(e);
  }
});

usersRouter.get('/:id/stock-locations', requirePermission('users.view'), async (req, res, next) => {
  try {
    const [locations] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT l.id,l.code,l.name,l.location_type FROM stock_locations l
       WHERE l.organization_id=? AND l.status='active' AND (
         EXISTS(SELECT 1 FROM user_stock_location_access a WHERE a.organization_id=l.organization_id AND a.user_id=? AND a.stock_location_id=l.id)
         OR EXISTS(SELECT 1 FROM user_branch_access b WHERE b.organization_id=l.organization_id AND b.user_id=? AND b.branch_id=l.branch_id)
       ) ORDER BY l.name`,
      [req.auth!.org, pathId(req), pathId(req)],
    );
    const visible = [];
    for (const location of locations)
      if (await assertStockLocationAccess(req.auth!, String(location.id))) visible.push(location);
    res.json({ stockLocations: visible });
  } catch (e) {
    return next(e);
  }
});
usersRouter.put(
  '/:id/stock-locations',
  requirePermission('inventory.locations.assign'),
  async (req, res, next) => {
    try {
      const { stockLocationIds } = req.body ?? {};
      if (
        !Array.isArray(stockLocationIds) ||
        stockLocationIds.some((id: unknown) => typeof id !== 'string')
      )
        return sendError(res, 400, 'VALIDATION_ERROR', 'stockLocationIds must be a list of IDs');
      const connection = await getMysqlPool().getConnection(),
        at = now();
      try {
        await connection.beginTransaction();
        const [users] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM users WHERE organization_id=? AND id=? FOR UPDATE',
          [req.auth!.org, pathId(req)],
        );
        if (!users.length) {
          await connection.rollback();
          return sendError(res, 404, 'NOT_FOUND', 'User not found');
        }
        const [existing] = await connection.query<RowDataPacket[]>(
          'SELECT stock_location_id FROM user_stock_location_access WHERE organization_id=? AND user_id=?',
          [req.auth!.org, pathId(req)],
        );
        for (const row of existing)
          if (!(await assertStockLocationAccess(req.auth!, String(row.stock_location_id)))) {
            await connection.rollback();
            return sendError(
              res,
              403,
              'STOCK_LOCATION_DENIED',
              'Cannot change assignments outside your stock location access',
            );
          }
        await connection.query(
          'DELETE FROM user_stock_location_access WHERE organization_id=? AND user_id=?',
          [req.auth!.org, pathId(req)],
        );
        for (const locationId of new Set<string>(stockLocationIds)) {
          const [locations] = await connection.query<RowDataPacket[]>(
            "SELECT id FROM stock_locations WHERE organization_id=? AND id=? AND branch_id IS NULL AND status='active'",
            [req.auth!.org, locationId],
          );
          if (!locations.length || !(await assertStockLocationAccess(req.auth!, locationId))) {
            await connection.rollback();
            return sendError(
              res,
              403,
              'STOCK_LOCATION_DENIED',
              'Central stock location access denied or location does not belong to this organization',
            );
          }
          await connection.query(
            'INSERT INTO user_stock_location_access(id,organization_id,user_id,stock_location_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
            [uuid(), req.auth!.org, pathId(req), locationId, at, at],
          );
        }
        await connection.commit();
        await audit(
          req.auth!.org,
          req.auth!.sub,
          'users.stock_locations.changed',
          'user',
          pathId(req),
          { stockLocationCount: new Set(stockLocationIds).size },
        );
        res.json({ stockLocationIds });
      } catch (e) {
        await connection.rollback();
        throw e;
      } finally {
        connection.release();
      }
    } catch (e) {
      return next(e);
    }
  },
);

export const rolesRouter = Router();
rolesRouter.use(authenticate, csrfGuard);
rolesRouter.get('/', requirePermission('roles.view'), async (req, res, next) => {
  try {
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT r.id,r.name,r.description,p.code FROM roles r LEFT JOIN role_permissions rp ON rp.role_id=r.id LEFT JOIN permissions p ON p.id=rp.permission_id WHERE r.organization_id=? ORDER BY r.name,p.code',
      [req.auth!.org],
    );
    const roles = new Map<
      string,
      { id: string; name: string; description: unknown; permissions: string[] }
    >();
    for (const row of rows) {
      const role: { id: string; name: string; description: unknown; permissions: string[] } =
        roles.get(String(row.id)) ?? {
          id: String(row.id),
          name: String(row.name),
          description: row.description,
          permissions: [],
        };
      if (row.code) role.permissions.push(String(row.code));
      roles.set(role.id, role);
    }
    res.json({
      roles: [...roles.values()].map((role) => ({
        ...role,
        permissions: role.permissions.join(','),
      })),
    });
  } catch (e) {
    return next(e);
  }
});
rolesRouter.post('/', requirePermission('roles.manage'), async (req, res, next) => {
  try {
    const { name, description = null, permissionCodes = [] } = req.body ?? {};
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 191 ||
      !Array.isArray(permissionCodes)
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid role fields');
    if (name.trim().toLowerCase() !== 'cashier')
      return sendError(res, 400, 'ROLE_RESERVED', 'Only Owner and Cashier roles are supported');
    const id = uuid(),
      at = now(),
      connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(
        'INSERT INTO roles(id,organization_id,name,description,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [id, req.auth!.org, name.trim(), description, at, at],
      );
      for (const code of new Set(permissionCodes)) {
        if (typeof code !== 'string') throw new Error('INVALID_PERMISSION');
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM permissions WHERE code=?',
          [code],
        );
        if (!rows[0]) throw new Error('INVALID_PERMISSION');
        await connection.query(
          'INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at) VALUES(?,?,?,?,?)',
          [uuid(), id, rows[0].id, at, at],
        );
      }
      await connection.commit();
      await audit(req.auth!.org, req.auth!.sub, 'roles.created', 'role', id, {
        permissionCount: new Set(permissionCodes).size,
      });
      res.status(201).json({ id, name });
    } catch (e) {
      await connection.rollback();
      if ((e as Error).message === 'INVALID_PERMISSION')
        return sendError(res, 400, 'INVALID_PERMISSION', 'Permission code is unknown');
      throw e;
    } finally {
      connection.release();
    }
  } catch (e) {
    return next(e);
  }
});
rolesRouter.patch('/:id', requirePermission('roles.manage'), async (req, res, next) => {
  try {
    const { name, description, permissionCodes } = req.body ?? {};
    if (
      (name !== undefined && (typeof name !== 'string' || !name.trim())) ||
      (permissionCodes !== undefined && !Array.isArray(permissionCodes))
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid role fields');
    if (name !== undefined && !['owner', 'cashier'].includes(name.trim().toLowerCase()))
      return sendError(res, 400, 'ROLE_RESERVED', 'Only Owner and Cashier roles are supported');
    if (
      name?.trim().toLowerCase() === 'owner' &&
      !req.auth!.roles.some((role) => role.toLowerCase() === 'owner')
    )
      return sendError(
        res,
        403,
        'ROLE_RESERVED',
        'Only an existing Owner can rename a role to Owner',
      );
    const connection = await getMysqlPool().getConnection(),
      at = now();
    try {
      await connection.beginTransaction();
      const [roles] = await connection.query<RowDataPacket[]>(
        'SELECT id,name FROM roles WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, pathId(req)],
      );
      if (!roles.length) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Role not found');
      }
      if (
        String(roles[0]!.name).toLowerCase() === 'owner' &&
        !req.auth!.roles.some((role) => role.toLowerCase() === 'owner')
      ) {
        await connection.rollback();
        return sendError(
          res,
          403,
          'ROLE_RESERVED',
          'Only an existing Owner can modify the Owner role',
        );
      }
      if (
        String(roles[0]!.name).toLowerCase() === 'cashier' &&
        Array.isArray(permissionCodes) &&
        permissionCodes.some(
          (code) => typeof code === 'string' && cashierRestrictedPermission(code),
        )
      ) {
        await connection.rollback();
        return sendError(
          res,
          403,
          'FORBIDDEN',
          'Owner-only permissions cannot be granted to the Cashier role',
        );
      }
      await connection.query(
        'UPDATE roles SET name=COALESCE(?,name),description=COALESCE(?,description),updated_at=? WHERE organization_id=? AND id=?',
        [name ?? null, description ?? null, at, req.auth!.org, pathId(req)],
      );
      if (permissionCodes !== undefined) {
        await connection.query('DELETE FROM role_permissions WHERE role_id=?', [pathId(req)]);
        for (const code of new Set<string>(permissionCodes)) {
          const [p] = await connection.query<RowDataPacket[]>(
            'SELECT id FROM permissions WHERE code=?',
            [code],
          );
          if (!p[0]) throw new Error('INVALID_PERMISSION');
          await connection.query(
            'INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at) VALUES(?,?,?,?,?)',
            [uuid(), pathId(req), p[0].id, at, at],
          );
        }
      }
      await connection.commit();
      await audit(
        req.auth!.org,
        req.auth!.sub,
        permissionCodes === undefined ? 'roles.updated' : 'roles.permissions.changed',
        'role',
        pathId(req),
        {
          permissionCount: Array.isArray(permissionCodes)
            ? new Set(permissionCodes).size
            : undefined,
        },
      );
      res.json({ id: pathId(req), name });
    } catch (e) {
      await connection.rollback();
      if ((e as Error).message === 'INVALID_PERMISSION')
        return sendError(res, 400, 'INVALID_PERMISSION', 'Permission code is unknown');
      throw e;
    } finally {
      connection.release();
    }
  } catch (e) {
    return next(e);
  }
});
rolesRouter.delete('/:id', requirePermission('roles.manage'), async (req, res, next) => {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [roles] = await connection.query<RowDataPacket[]>(
      'SELECT id,name FROM roles WHERE organization_id=? AND id=? FOR UPDATE',
      [req.auth!.org, pathId(req)],
    );
    if (!roles.length) {
      await connection.rollback();
      return sendError(res, 404, 'NOT_FOUND', 'Role not found');
    }
    if (['owner', 'cashier'].includes(String(roles[0]!.name).toLowerCase())) {
      await connection.rollback();
      return sendError(res, 403, 'ROLE_RESERVED', 'The Owner and Cashier roles cannot be deleted');
    }
    const [assigned] = await connection.query<RowDataPacket[]>(
      'SELECT 1 FROM user_roles WHERE organization_id=? AND role_id=? LIMIT 1',
      [req.auth!.org, pathId(req)],
    );
    if (assigned.length) {
      await connection.rollback();
      return sendError(res, 409, 'ROLE_IN_USE', 'Remove this role from users before deleting it');
    }
    await connection.query('DELETE FROM role_permissions WHERE role_id=?', [pathId(req)]);
    const [r] = await connection.query('DELETE FROM roles WHERE organization_id=? AND id=?', [
      req.auth!.org,
      pathId(req),
    ]);
    await connection.commit();
    if (!(r as { affectedRows: number }).affectedRows)
      return sendError(res, 404, 'NOT_FOUND', 'Role not found or assigned');
    await audit(req.auth!.org, req.auth!.sub, 'roles.deleted', 'role', pathId(req));
    res.status(204).end();
  } catch (e) {
    await connection.rollback();
    return next(e);
  } finally {
    connection.release();
  }
});
export const permissionsRouter = Router();
permissionsRouter.use(authenticate);
permissionsRouter.get('/', requirePermission('permissions.view'), async (_req, res, next) => {
  try {
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT code,description FROM permissions ORDER BY code',
    );
    res.json({ permissions: rows });
  } catch (e) {
    return next(e);
  }
});

export const devicesRouter = Router();

// Public rate-limited pairing endpoints (never expose organization data to pending devices).
devicesRouter.post('/pairing-requests', pairingRequestLimiter, async (req, res, next) => {
  try {
    const { deviceId, organizationCode, deviceName } = req.body ?? {};
    if (
      !validUuid(deviceId) ||
      typeof organizationCode !== 'string' ||
      !organizationCode.trim() ||
      organizationCode.trim().length > 191 ||
      (deviceName !== undefined &&
        (typeof deviceName !== 'string' || deviceName.trim().length > 191))
    )
      return sendError(
        res,
        400,
        'VALIDATION_ERROR',
        'A valid device ID and restaurant pairing code are required',
      );
    const normalizedDeviceId = deviceId.trim().toLowerCase();
    const normalizedCode = organizationCode.trim();
    const label =
      typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'POS Terminal';
    const [orgs] = await getMysqlPool().query<RowDataPacket[]>(
      "SELECT id FROM organizations WHERE LOWER(code)=LOWER(?) AND status='active' LIMIT 1",
      [normalizedCode],
    );
    if (!orgs[0])
      return sendError(
        res,
        400,
        'PAIRING_CODE_INVALID',
        'Restaurant pairing code was not found or is inactive.',
      );
    const orgId = String(orgs[0].id);
    const [existingDevice] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT status FROM devices WHERE organization_id=? AND id=? LIMIT 1',
      [orgId, normalizedDeviceId],
    );
    if (existingDevice[0]?.status === 'active') {
      return res.json({ status: 'approved', deviceId: normalizedDeviceId });
    }
    const [otherOrgDevice] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT 1 FROM devices WHERE id=? AND organization_id<>? LIMIT 1',
      [normalizedDeviceId, orgId],
    );
    if (otherOrgDevice.length) {
      return sendError(
        res,
        409,
        'DEVICE_CONFLICT',
        'This device is already registered to another restaurant.',
      );
    }
    const requestToken = opaqueToken();
    const tokenDigest = tokenHash(requestToken);
    const at = now();
    const deviceCode = `POS-${normalizedDeviceId.slice(0, 8).toUpperCase()}`;
    const [existingReq] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT id,status FROM device_pairing_requests WHERE organization_id=? AND device_id=? LIMIT 1',
      [orgId, normalizedDeviceId],
    );
    if (existingReq[0]) {
      await getMysqlPool().query(
        `UPDATE device_pairing_requests
         SET device_name=?,device_code=?,request_token_hash=?,status='pending',
             branch_id=NULL,reviewed_by=NULL,reviewed_at=NULL,rejection_reason=NULL,updated_at=?
         WHERE id=? AND organization_id=?`,
        [label, deviceCode, tokenDigest, at, existingReq[0].id, orgId],
      );
      return res.json({
        status: 'pending',
        deviceId: normalizedDeviceId,
        requestToken,
      });
    }
    await getMysqlPool().query(
      `INSERT INTO device_pairing_requests
       (id,organization_id,device_id,device_code,device_name,device_type,request_token_hash,status,created_at,updated_at)
       VALUES(?,?,?,?,?,'pos',?,'pending',?,?)`,
      [uuid(), orgId, normalizedDeviceId, deviceCode, label, tokenDigest, at, at],
    );
    return res.status(201).json({
      status: 'pending',
      deviceId: normalizedDeviceId,
      requestToken,
    });
  } catch (e) {
    return next(e);
  }
});

devicesRouter.post('/pairing-requests/status', pairingStatusLimiter, async (req, res, next) => {
  try {
    const { deviceId, requestToken } = req.body ?? {};
    if (!validUuid(deviceId) || typeof requestToken !== 'string' || !requestToken.trim())
      return sendError(res, 400, 'VALIDATION_ERROR', 'Device ID and pairing token are required');
    const normalizedDeviceId = deviceId.trim().toLowerCase();
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT r.organization_id,r.status,r.request_token_hash,r.rejection_reason,d.status AS device_status
       FROM device_pairing_requests r
       LEFT JOIN devices d ON d.organization_id=r.organization_id AND d.id=r.device_id
       WHERE r.device_id=? ORDER BY r.updated_at DESC LIMIT 1`,
      [normalizedDeviceId],
    );
    const row = rows[0];
    if (!row || !safeTokenEquals(String(row.request_token_hash), requestToken.trim()))
      return sendError(res, 404, 'PAIRING_NOT_FOUND', 'Pairing request was not found');
    const effectiveStatus =
      row.status === 'approved' && row.device_status === 'inactive'
        ? 'rejected'
        : String(row.status);
    return res.json({
      status: effectiveStatus,
      deviceId: normalizedDeviceId,
      ...(effectiveStatus === 'rejected'
        ? {
            rejectionReason:
              row.status === 'approved'
                ? 'This device has been deactivated by the owner.'
                : (row.rejection_reason ?? null),
          }
        : {}),
    });
  } catch (e) {
    return next(e);
  }
});

devicesRouter.use(authenticate, csrfGuard, requirePermission('devices.manage'));
devicesRouter.get('/', async (req, res, next) => {
  try {
    const isOwner = req.auth!.roles.some((role) => role.toLowerCase() === 'owner');
    const cashier = req.auth!.roles.some((role) => role.toLowerCase() === 'cashier');
    if (!isOwner && cashier && !req.auth!.branch)
      return res.json({ organizationCode: '', devices: [], pairingRequests: [], branches: [] });
    const [[orgRows], [branchRows], [pairingRows], [deviceRows]] = await Promise.all([
      getMysqlPool().query<RowDataPacket[]>('SELECT code FROM organizations WHERE id=? LIMIT 1', [
        req.auth!.org,
      ]),
      getMysqlPool().query<RowDataPacket[]>(
        "SELECT id,name,code FROM branches WHERE organization_id=? AND status='active' ORDER BY name",
        [req.auth!.org],
      ),
      getMysqlPool().query<RowDataPacket[]>(
        `SELECT r.id,r.device_id,r.device_code,r.device_name,r.device_type,r.status,r.branch_id,
                b.name AS branch_name,r.rejection_reason,r.reviewed_at,r.created_at,r.updated_at
         FROM device_pairing_requests r
         LEFT JOIN branches b ON b.organization_id=r.organization_id AND b.id=r.branch_id
         WHERE r.organization_id=?
         ORDER BY FIELD(r.status,'pending','rejected','approved'), r.created_at DESC LIMIT 200`,
        [req.auth!.org],
      ),
      isOwner
        ? getMysqlPool().query<RowDataPacket[]>(
            `SELECT d.id,d.branch_id,b.name AS branch_name,d.device_code,d.name,d.device_type,
                    d.last_seen_at,d.status,d.created_at,d.updated_at
             FROM devices d
             JOIN branches b ON b.organization_id=d.organization_id AND b.id=d.branch_id
             WHERE d.organization_id=? ORDER BY d.name`,
            [req.auth!.org],
          )
        : getMysqlPool().query<RowDataPacket[]>(
            `SELECT DISTINCT d.id,d.branch_id,b.name AS branch_name,d.device_code,d.name,d.device_type,
                    d.last_seen_at,d.status,d.created_at,d.updated_at
             FROM devices d
             JOIN branches b ON b.organization_id=d.organization_id AND b.id=d.branch_id
             JOIN user_branch_access a ON a.organization_id=d.organization_id AND a.branch_id=d.branch_id
             WHERE d.organization_id=? AND a.user_id=? ${cashier ? 'AND d.branch_id=?' : ''} ORDER BY d.name`,
            cashier
              ? [req.auth!.org, req.auth!.sub, req.auth!.branch]
              : [req.auth!.org, req.auth!.sub],
          ),
    ]);
    res.json({
      organizationCode: String(orgRows[0]?.code ?? ''),
      devices: deviceRows,
      pairingRequests: pairingRows,
      branches: branchRows,
    });
  } catch (e) {
    return next(e);
  }
});
devicesRouter.post('/pairing-requests/:id/approve', async (req, res, next) => {
  const connection = await getMysqlPool().getConnection();
  try {
    const { branchId, name } = req.body ?? {};
    if (
      typeof branchId !== 'string' ||
      !branchId.trim() ||
      (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 191))
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'A valid branch is required to approve');
    if (!(await assertBranchAccess(req.auth!, branchId.trim())))
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied');
    await connection.beginTransaction();
    const [reqRows] = await connection.query<RowDataPacket[]>(
      'SELECT id,device_id,device_code,device_name,device_type,status FROM device_pairing_requests WHERE organization_id=? AND id=? FOR UPDATE',
      [req.auth!.org, pathId(req)],
    );
    const pairReq = reqRows[0];
    if (!pairReq) {
      await connection.rollback();
      return sendError(res, 404, 'NOT_FOUND', 'Pairing request not found');
    }
    if (pairReq.status !== 'pending') {
      await connection.rollback();
      return sendError(res, 409, 'CONFLICT', 'Only pending requests can be approved');
    }
    const [branches] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' LIMIT 1",
      [req.auth!.org, branchId.trim()],
    );
    if (!branches[0]) {
      await connection.rollback();
      return sendError(res, 400, 'BRANCH_INVALID', 'Selected branch is not active');
    }
    const finalName =
      typeof name === 'string' && name.trim() ? name.trim() : String(pairReq.device_name);
    const deviceId = String(pairReq.device_id);
    let deviceCode = String(pairReq.device_code);
    const at = now();
    const [existingDevice] = await connection.query<RowDataPacket[]>(
      'SELECT id,organization_id FROM devices WHERE id=? LIMIT 1 FOR UPDATE',
      [deviceId],
    );
    if (existingDevice[0]) {
      if (String(existingDevice[0].organization_id) !== req.auth!.org) {
        await connection.rollback();
        return sendError(res, 409, 'DEVICE_CONFLICT', 'Device belongs to another organization');
      }
      await connection.query(
        "UPDATE devices SET branch_id=?,name=?,status='active',updated_at=? WHERE organization_id=? AND id=?",
        [branchId.trim(), finalName, at, req.auth!.org, deviceId],
      );
    } else {
      const [codeRows] = await connection.query<RowDataPacket[]>(
        'SELECT 1 FROM devices WHERE organization_id=? AND device_code=? LIMIT 1',
        [req.auth!.org, deviceCode],
      );
      if (codeRows.length) deviceCode = `${deviceCode}-${uuid().slice(0, 4).toUpperCase()}`;
      await connection.query(
        "INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',?,?)",
        [
          deviceId,
          req.auth!.org,
          branchId.trim(),
          deviceCode,
          finalName,
          String(pairReq.device_type || 'pos'),
          at,
          at,
        ],
      );
    }
    await connection.query(
      "UPDATE device_pairing_requests SET status='approved',branch_id=?,device_name=?,device_code=?,approved_device_id=?,reviewed_by=?,reviewed_at=?,rejection_reason=NULL,updated_at=? WHERE organization_id=? AND id=?",
      [
        branchId.trim(),
        finalName,
        deviceCode,
        deviceId,
        req.auth!.sub,
        at,
        at,
        req.auth!.org,
        pathId(req),
      ],
    );
    await connection.commit();
    await audit(req.auth!.org, req.auth!.sub, 'devices.pairing.approved', 'device', deviceId, {
      branchId: branchId.trim(),
      requestId: pathId(req),
    });
    res.json({
      id: deviceId,
      branchId: branchId.trim(),
      name: finalName,
      deviceCode,
      status: 'active',
    });
  } catch (e) {
    await connection.rollback();
    return next(e);
  } finally {
    connection.release();
  }
});
devicesRouter.post('/pairing-requests/:id/reject', async (req, res, next) => {
  try {
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 500)
        : null;
    const at = now();
    const [result] = await getMysqlPool().query(
      "UPDATE device_pairing_requests SET status='rejected',rejection_reason=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE organization_id=? AND id=? AND status='pending'",
      [reason, req.auth!.sub, at, at, req.auth!.org, pathId(req)],
    );
    if (!(result as { affectedRows: number }).affectedRows)
      return sendError(res, 404, 'NOT_FOUND', 'Pending pairing request not found');
    await audit(
      req.auth!.org,
      req.auth!.sub,
      'devices.pairing.rejected',
      'device_pairing_request',
      pathId(req),
      {
        reason,
      },
    );
    res.json({ id: pathId(req), status: 'rejected', rejectionReason: reason });
  } catch (e) {
    return next(e);
  }
});
devicesRouter.post('/', async (req, res, next) => {
  try {
    const { branchId, deviceCode, name, deviceType = 'pos' } = req.body ?? {};
    if (
      typeof branchId !== 'string' ||
      typeof deviceCode !== 'string' ||
      !deviceCode.trim() ||
      deviceCode.length > 191 ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 191 ||
      typeof deviceType !== 'string' ||
      deviceType.length > 64
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid device fields');
    if (!(await assertBranchAccess(req.auth!, branchId)))
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied');
    const at = now(),
      id = uuid();
    await getMysqlPool().query(
      "INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',?,?)",
      [id, req.auth!.org, branchId, deviceCode.trim(), name.trim(), deviceType, at, at],
    );
    await audit(req.auth!.org, req.auth!.sub, 'devices.created', 'device', id, { branchId });
    res.status(201).json({ id, branchId, deviceCode, name, deviceType, status: 'active' });
  } catch (e) {
    return next(e);
  }
});
devicesRouter.patch('/:id', async (req, res, next) => {
  try {
    const { name, status, branchId } = req.body ?? {};
    if (
      (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 191)) ||
      (status !== undefined && !['active', 'inactive'].includes(status)) ||
      (branchId !== undefined && (typeof branchId !== 'string' || !branchId.trim()))
    )
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid device fields');
    const at = now();
    const [devices] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT branch_id FROM devices WHERE organization_id=? AND id=?',
      [req.auth!.org, pathId(req)],
    );
    if (!devices[0]) return sendError(res, 404, 'NOT_FOUND', 'Device not found');
    const previousBranch = String(devices[0].branch_id);
    if (!(await assertBranchAccess(req.auth!, previousBranch)))
      return sendError(res, 403, 'BRANCH_DENIED', 'Device branch access denied');
    const nextBranch = typeof branchId === 'string' && branchId.trim() ? branchId.trim() : null;
    if (nextBranch) {
      if (!(await assertBranchAccess(req.auth!, nextBranch)))
        return sendError(res, 403, 'BRANCH_DENIED', 'Target branch access denied');
      const [validBranch] = await getMysqlPool().query<RowDataPacket[]>(
        "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' LIMIT 1",
        [req.auth!.org, nextBranch],
      );
      if (!validBranch[0])
        return sendError(res, 400, 'BRANCH_INVALID', 'Target branch is not active');
    }
    const [result] = await getMysqlPool().query(
      'UPDATE devices SET name=COALESCE(?,name),status=COALESCE(?,status),branch_id=COALESCE(?,branch_id),updated_at=? WHERE organization_id=? AND id=?',
      [name?.trim() ?? null, status ?? null, nextBranch, at, req.auth!.org, pathId(req)],
    );
    if (!(result as { affectedRows: number }).affectedRows)
      return sendError(res, 404, 'NOT_FOUND', 'Device not found');
    if (status === 'inactive' || (nextBranch && nextBranch !== previousBranch))
      await getMysqlPool().query(
        'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND device_id=? AND revoked_at IS NULL',
        [at, at, req.auth!.org, pathId(req)],
      );
    await audit(req.auth!.org, req.auth!.sub, 'devices.updated', 'device', pathId(req), {
      status,
      branchId: nextBranch ?? undefined,
    });
    res.json({ id: pathId(req), name, status, branchId: nextBranch ?? previousBranch });
  } catch (e) {
    return next(e);
  }
});
devicesRouter.delete('/:id', async (req, res, next) => {
  try {
    const at = now();
    const [devices] = await getMysqlPool().query<RowDataPacket[]>(
      'SELECT branch_id FROM devices WHERE organization_id=? AND id=?',
      [req.auth!.org, pathId(req)],
    );
    if (!devices[0]) return sendError(res, 404, 'NOT_FOUND', 'Device not found');
    if (!(await assertBranchAccess(req.auth!, String(devices[0].branch_id))))
      return sendError(res, 403, 'BRANCH_DENIED', 'Device branch access denied');
    const [result] = await getMysqlPool().query(
      "UPDATE devices SET status='inactive',updated_at=? WHERE organization_id=? AND id=?",
      [at, req.auth!.org, pathId(req)],
    );
    if (!(result as { affectedRows: number }).affectedRows)
      return sendError(res, 404, 'NOT_FOUND', 'Device not found');
    await getMysqlPool().query(
      'UPDATE auth_sessions SET revoked_at=?,updated_at=? WHERE organization_id=? AND device_id=? AND revoked_at IS NULL',
      [at, at, req.auth!.org, pathId(req)],
    );
    await audit(req.auth!.org, req.auth!.sub, 'devices.deactivated', 'device', pathId(req));
    res.status(204).end();
  } catch (e) {
    return next(e);
  }
});
