import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from '../db/mysql.js';

const ORGANIZATION_CODE = 'imr';
const BRANCH_CODE = 'MAIN';
const BRANCH_NAME = 'Main Branch';
const DEVICE_CODE = 'POS-MAIN-01';
const DEVICE_NAME = 'POS - Main Branch';

interface OwnerRow extends RowDataPacket {
  id: string;
  organization_id: string;
  password_hash: string;
  status: string;
}

interface IdRow extends RowDataPacket {
  id: string;
  status?: string;
}

export interface PosBootstrapResult {
  organizationCode: string;
  branchId: string;
  branchCode: string;
  deviceId: string;
  createdBranch: boolean;
  createdLocation: boolean;
  createdDevice: boolean;
}

/**
 * One-time local administrative bootstrap for the initial branch POS. The supplied
 * password is verified against an active IMR Owner who explicitly has devices.manage.
 * Branch, branch stock location, device and audit records are committed together.
 */
export async function bootstrapMainPos(
  identifier: string,
  password: string,
  verifyPassword: (hash: string, password: string) => Promise<boolean>,
  pool: Pool = getMysqlPool(),
): Promise<PosBootstrapResult> {
  const connection: PoolConnection = await pool.getConnection();
  let inTransaction = false;
  let stage = 'starting transaction';
  try {
    await connection.beginTransaction();
    inTransaction = true;

    stage = 'checking organization imr';
    const [organizations] = await connection.query<IdRow[]>(
      'SELECT id,status FROM organizations WHERE code=? FOR UPDATE',
      [ORGANIZATION_CODE],
    );
    const organization = organizations[0];
    if (!organization || organization.status !== 'active')
      throw new Error('Active organization imr was not found.');

    stage = 'authenticating the active Owner and devices.manage permission';
    const [owners] = await connection.query<OwnerRow[]>(
      `SELECT u.id,u.organization_id,u.password_hash,u.status
       FROM users u JOIN user_roles ur ON ur.organization_id=u.organization_id AND ur.user_id=u.id
       JOIN roles r ON r.organization_id=ur.organization_id AND r.id=ur.role_id
       JOIN role_permissions rp ON rp.role_id=r.id
       JOIN permissions p ON p.id=rp.permission_id AND p.code='devices.manage'
       WHERE u.organization_id=? AND (LOWER(u.username)=? OR LOWER(u.email)=?)
         AND LOWER(r.name)='owner' GROUP BY u.id LIMIT 2 FOR UPDATE`,
      [organization.id, identifier.trim().toLowerCase(), identifier.trim().toLowerCase()],
    );
    const owner = owners.length === 1 ? owners[0] : undefined;
    if (
      !owner ||
      owner.status !== 'active' ||
      !(await verifyPassword(String(owner.password_hash), password))
    )
      throw new Error('Owner authentication failed or the account lacks devices.manage.');
    const at = new Date();

    stage = 'creating or checking branch MAIN';
    const [branches] = await connection.query<IdRow[]>(
      'SELECT id,status FROM branches WHERE organization_id=? AND code=? FOR UPDATE',
      [organization.id, BRANCH_CODE],
    );
    let branchId: string;
    let createdBranch = false;
    if (branches[0]) {
      if (branches[0].status !== 'active')
        throw new Error('Branch MAIN exists but is inactive; it was left unchanged.');
      branchId = String(branches[0].id);
    } else {
      branchId = randomUUID();
      await connection.query(
        'INSERT INTO branches(id,organization_id,code,name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [branchId, organization.id, BRANCH_CODE, BRANCH_NAME, 'active', at, at],
      );
      createdBranch = true;
      await writeAudit(
        connection,
        String(organization.id),
        String(owner.id),
        'branches.created',
        'branch',
        branchId,
        { code: BRANCH_CODE, name: BRANCH_NAME },
        at,
      );
    }

    stage = 'creating or checking the branch stock location';
    const [locations] = await connection.query<IdRow[]>(
      "SELECT id,status FROM stock_locations WHERE organization_id=? AND branch_id=? AND location_type='branch' FOR UPDATE",
      [organization.id, branchId],
    );
    let createdLocation = false;
    if (!locations.length) {
      const locationId = randomUUID();
      await connection.query(
        "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?,?,?,?,?,'branch','active',?,?)",
        [locationId, organization.id, branchId, 'MAIN-STOCK', 'Main Branch Stock', at, at],
      );
      createdLocation = true;
    } else if (!locations.some((location) => location.status === 'active')) {
      throw new Error(
        'Branch MAIN has stock locations, but none is active; they were left unchanged.',
      );
    }

    stage = 'registering or checking the branch POS device';
    const [existingDevices] = await connection.query<IdRow[]>(
      "SELECT id,status FROM devices WHERE organization_id=? AND branch_id=? AND device_type='pos' FOR UPDATE",
      [organization.id, branchId],
    );
    let deviceId: string;
    let createdDevice = false;
    if (existingDevices[0]) {
      if (existingDevices[0].status !== 'active')
        throw new Error(
          'A POS device is already registered for MAIN but is inactive; it was left unchanged.',
        );
      deviceId = String(existingDevices[0].id);
    } else {
      deviceId = randomUUID();
      await connection.query(
        "INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?,?,?,?,?,'pos','active',?,?)",
        [deviceId, organization.id, branchId, DEVICE_CODE, DEVICE_NAME, at, at],
      );
      createdDevice = true;
      await writeAudit(
        connection,
        String(organization.id),
        String(owner.id),
        'devices.created',
        'device',
        deviceId,
        { branchId, deviceCode: DEVICE_CODE, setup: 'initial_pos' },
        at,
      );
    }

    stage = 'committing the setup transaction';
    await connection.commit();
    inTransaction = false;
    return {
      organizationCode: ORGANIZATION_CODE,
      branchId,
      branchCode: BRANCH_CODE,
      deviceId,
      createdBranch,
      createdLocation,
      createdDevice,
    };
  } catch (error) {
    if (inTransaction) await connection.rollback();
    const detail =
      error instanceof Error
        ? error.message.trim() || `${error.name || 'Error'} without a message`
        : typeof error === 'string' && error.trim()
          ? error
          : `unknown failure (${typeof error})`;
    throw new Error(`Failed while ${stage}: ${detail}`, { cause: error });
  } finally {
    connection.release();
  }
}

async function writeAudit(
  connection: PoolConnection,
  organizationId: string,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  detail: object,
  at: Date,
) {
  await connection.query(
    'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      randomUUID(),
      organizationId,
      actorId,
      action,
      entityType,
      entityId,
      JSON.stringify(detail),
      at,
      at,
      at,
    ],
  );
}

/**
 * Update only VITE_POS_DEVICE_ID inside a .env.local file, retaining all other
 * local Vite settings and refusing to touch .env or symlinked targets.
 */
export async function writeDesktopDeviceId(envPath: string, deviceId: string): Promise<void> {
  if (path.basename(envPath) !== '.env.local') {
    throw new Error(
      `Refusing to modify ${path.basename(envPath)}; only .env.local may be updated automatically.`,
    );
  }
  if (/[\r\n\0]/.test(deviceId) || !deviceId.trim()) {
    throw new Error('Refusing to write an empty or multiline VITE_POS_DEVICE_ID value.');
  }
  await mkdir(path.dirname(envPath), { recursive: true });
  let contents = '';
  let exists = false;
  try {
    const stats = await lstat(envPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error('Refusing to modify a symlink or non-regular .env.local file.');
    }
    exists = true;
    contents = await readFile(envPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const eol = contents.includes('\r\n') ? '\r\n' : '\n';
  const lines = contents ? contents.split(/\r?\n/) : [];
  let replaced = false;
  const updated = lines.flatMap((line) => {
    if (/^\s*VITE_POS_DEVICE_ID\s*=/.test(line)) {
      if (replaced) return [];
      replaced = true;
      return [`VITE_POS_DEVICE_ID=${deviceId}`];
    }
    return [line];
  });
  if (!replaced) updated.push(`VITE_POS_DEVICE_ID=${deviceId}`);
  while (updated.length && updated.at(-1) === '') updated.pop();
  const nextContents = `${updated.join(eol)}${eol}`;
  if (exists && nextContents === contents) return;
  const temporaryPath = `${envPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, nextContents, { encoding: 'utf8', flag: 'wx' });
    await rename(temporaryPath, envPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}
