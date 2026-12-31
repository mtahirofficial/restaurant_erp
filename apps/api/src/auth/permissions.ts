import type { Pool, RowDataPacket } from 'mysql2/promise';

export const OWNER_ONLY_PERMISSIONS = [
  'branches.assign',
  'devices.manage',
  'roles.manage',
  'users.delete',
] as const;

const ownerOnlyPermissionSet = new Set<string>(OWNER_ONLY_PERMISSIONS);

export const cashierRestrictedPermission = (code: string) => ownerOnlyPermissionSet.has(code);

export async function loadUserAccess(pool: Pool, organizationId: string, userId: string) {
  const [[roles], [permissions]] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT r.name FROM user_roles ur JOIN roles r ON r.organization_id=ur.organization_id AND r.id=ur.role_id
       WHERE ur.organization_id=? AND ur.user_id=? ORDER BY r.name`,
      [organizationId, userId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT DISTINCT p.code FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id
       JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=? AND ur.user_id=?`,
      [organizationId, userId],
    ),
  ]);
  let direct: RowDataPacket[] = [];
  try {
    [direct] = await pool.query<RowDataPacket[]>(
      `SELECT p.code FROM user_permissions up JOIN permissions p ON p.id=up.permission_id
       WHERE up.organization_id=? AND up.user_id=?`,
      [organizationId, userId],
    );
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    // Until migration 015 is installed, existing role grants remain usable.
    if (failure.code !== 'ER_NO_SUCH_TABLE' || !failure.message?.includes('user_permissions'))
      throw error;
  }
  const names = roles.map((row) => String(row.name));
  const owner = names.some((name) => name.toLowerCase() === 'owner');
  const cashier = names.some((name) => name.toLowerCase() === 'cashier');
  const codes = owner
    ? (await pool.query<RowDataPacket[]>('SELECT code FROM permissions'))[0].map((row) =>
        String(row.code),
      )
    : [...new Set([...permissions, ...direct].map((row) => String(row.code)))];
  return {
    roles: names,
    permissions:
      cashier && !owner ? codes.filter((code) => !cashierRestrictedPermission(code)) : codes,
  };
}
