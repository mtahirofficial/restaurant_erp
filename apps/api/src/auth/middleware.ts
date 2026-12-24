import type { NextFunction, Request, Response } from 'express';
import type { RowDataPacket } from 'mysql2';
import { getMysqlPool } from '../db/mysql.js';
import { verifyAccessToken, type AccessClaims } from './security.js';
import { loadUserAccess } from './permissions.js';

declare global {
  // Express's public Request type is augmented with the authenticated principal.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AccessClaims & { permissions: string[]; roles: string[] };
    }
  }
}
export const authenticate = async (request: Request, response: Response, next: NextFunction) => {
  try {
    const token = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : request.cookies?.access_token;
    if (!token)
      return response
        .status(401)
        .json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    const claims = verifyAccessToken(token);
    if (!claims)
      return response
        .status(401)
        .json({ error: { code: 'INVALID_SESSION', message: 'Session is invalid or expired' } });
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT u.status,s.revoked_at,s.expires_at
       FROM auth_sessions s JOIN users u ON u.organization_id=s.organization_id AND u.id=s.user_id
       LEFT JOIN devices d ON d.organization_id=s.organization_id AND d.id=s.device_id
       WHERE s.id=? AND s.organization_id=? AND s.user_id=? AND (s.device_id IS NULL OR d.status='active') LIMIT 1`,
      [claims.sid, claims.org, claims.sub],
    );
    const session = rows[0];
    if (
      !session ||
      !isSessionAuthorized({
        status: String(session.status),
        revoked: Boolean(session.revoked_at),
        expiresAt: new Date(session.expires_at).getTime(),
      })
    )
      return response
        .status(401)
        .json({ error: { code: 'SESSION_REVOKED', message: 'Session is no longer active' } });
    const access = await loadUserAccess(getMysqlPool(), claims.org, claims.sub);
    request.auth = {
      ...claims,
      ...access,
    };
    return next();
  } catch (error) {
    return next(error);
  }
};
export const requirePermission =
  (permission: string) => (request: Request, response: Response, next: NextFunction) => {
    if (!request.auth)
      return response
        .status(401)
        .json({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } });
    if (!hasPermission(request.auth.permissions, permission))
      return response
        .status(403)
        .json({ error: { code: 'FORBIDDEN', message: 'Permission denied' } });
    return next();
  };
export const hasPermission = (permissions: readonly string[], required: string) =>
  permissions.includes(required);
export const isSessionAuthorized = (input: {
  status: string;
  revoked: boolean;
  expiresAt: number;
  now?: number;
}) => input.status === 'active' && !input.revoked && input.expiresAt > (input.now ?? Date.now());
export function isBranchAuthorized(input: {
  organizationMatches: boolean;
  branchActive: boolean;
  isOwner: boolean;
  isCashier: boolean;
  sessionBranch: string | null;
  userAssigned: boolean;
  targetBranch: string;
}) {
  if (!input.organizationMatches || !input.branchActive) return false;
  if (input.isOwner) return true;
  if (input.isCashier && input.sessionBranch !== input.targetBranch) return false;
  return input.userAssigned;
}
export async function assertBranchAccess(auth: NonNullable<Request['auth']>, branchId: string) {
  const [branches] = await getMysqlPool().query<RowDataPacket[]>(
    "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active'",
    [auth.org, branchId],
  );
  if (!branches.length) return false;
  const isOwner = auth.roles.some((role) => role.toLowerCase() === 'owner');
  const isCashier = auth.roles.some((role) => role.toLowerCase() === 'cashier');
  if (isOwner) return true;
  const [access] = await getMysqlPool().query<RowDataPacket[]>(
    'SELECT 1 FROM user_branch_access WHERE organization_id=? AND user_id=? AND branch_id=?',
    [auth.org, auth.sub, branchId],
  );
  return isBranchAuthorized({
    organizationMatches: true,
    branchActive: true,
    isOwner,
    isCashier,
    sessionBranch: auth.branch,
    userAssigned: access.length > 0,
    targetBranch: branchId,
  });
}
export async function assertStockLocationAccess(
  auth: NonNullable<Request['auth']>,
  locationId: string,
) {
  const [locations] = await getMysqlPool().query<RowDataPacket[]>(
    "SELECT branch_id FROM stock_locations WHERE organization_id=? AND id=? AND status='active'",
    [auth.org, locationId],
  );
  const location = locations[0];
  if (!location) return false;
  if (auth.roles.some((role) => role.toLowerCase() === 'owner')) return true;
  if (location.branch_id) return assertBranchAccess(auth, String(location.branch_id));
  const [access] = await getMysqlPool().query<RowDataPacket[]>(
    'SELECT 1 FROM user_stock_location_access WHERE organization_id=? AND user_id=? AND stock_location_id=?',
    [auth.org, auth.sub, locationId],
  );
  return access.length > 0;
}
export const sendError = (response: Response, status: number, code: string, message: string) =>
  response.status(status).json({ error: { code, message } });
