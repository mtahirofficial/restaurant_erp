import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from '../db/mysql.js';
import { uuid } from '../auth/security.js';

const ORGANIZATION_CODE = 'imr';
const ORGANIZATION_NAME = 'IMR';

interface OrganizationRow extends RowDataPacket {
  id: string;
  name: string;
  code: string;
  currency_code: string;
  status: string;
}

export interface OrganizationBootstrapResult {
  created: boolean;
  id: string;
  name: string;
  code: string;
  currencyCode: string;
  status: string;
}

/** Creates only the initial organization; it never creates users, roles, or branches. */
export async function bootstrapOrganization(
  pool: Pool = getMysqlPool(),
): Promise<OrganizationBootstrapResult> {
  const connection: PoolConnection = await pool.getConnection();
  let inTransaction = false;
  try {
    await connection.beginTransaction();
    inTransaction = true;
    const [existing] = await connection.query<OrganizationRow[]>(
      'SELECT id,name,code,currency_code,status FROM organizations WHERE code=? FOR UPDATE',
      [ORGANIZATION_CODE],
    );
    if (existing[0]) {
      await connection.commit();
      inTransaction = false;
      return result(existing[0], false);
    }

    const id = uuid();
    const now = new Date();
    try {
      await connection.query(
        'INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [id, ORGANIZATION_NAME, ORGANIZATION_CODE, 'PKR', 'active', now, now],
      );
    } catch (error) {
      await connection.rollback();
      inTransaction = false;
      const code = (error as { code?: string }).code;
      if (
        code === 'ER_DUP_ENTRY' ||
        code === 'ER_LOCK_DEADLOCK' ||
        code === 'ER_LOCK_WAIT_TIMEOUT'
      ) {
        const [winner] = await connection.query<OrganizationRow[]>(
          'SELECT id,name,code,currency_code,status FROM organizations WHERE code=?',
          [ORGANIZATION_CODE],
        );
        if (winner[0]) return result(winner[0], false);
      }
      throw error;
    }
    await connection.commit();
    inTransaction = false;
    return {
      created: true,
      id,
      name: ORGANIZATION_NAME,
      code: ORGANIZATION_CODE,
      currencyCode: 'PKR',
      status: 'active',
    };
  } catch (error) {
    if (inTransaction) await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function result(row: OrganizationRow, created: boolean): OrganizationBootstrapResult {
  return {
    created,
    id: String(row.id),
    name: String(row.name),
    code: String(row.code),
    currencyCode: String(row.currency_code),
    status: String(row.status),
  };
}
