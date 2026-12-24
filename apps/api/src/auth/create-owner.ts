import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { RowDataPacket } from 'mysql2';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { hashPassword, uuid } from './security.js';

async function hiddenPrompt(label: string) {
  if (!stdin.isTTY || !stdin.setRawMode)
    throw new Error('Run this one-time command in an interactive terminal.');
  stdout.write(label);
  return await new Promise<string>((resolve, reject) => {
    let value = '';
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) {
          cleanup();
          reject(new Error('Cancelled'));
          return;
        }
        if (byte === 13 || byte === 10) {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (byte === 8 || byte === 127) value = value.slice(0, -1);
        else if (byte >= 32 && byte <= 126) value += String.fromCharCode(byte);
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

try {
  const readline = createInterface({ input: stdin, output: stdout });
  const organizationCode = (await readline.question('Organization code: ')).trim();
  const username = (await readline.question('Username: ')).trim().toLowerCase();
  const email = (await readline.question('Email: ')).trim().toLowerCase();
  const displayName = (await readline.question('Display name: ')).trim();
  readline.close();
  const password = await hiddenPrompt('Password (minimum 12 characters): ');
  if (
    !organizationCode ||
    !username ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !displayName ||
    password.length < 12
  )
    throw new Error('Invalid values; password must have at least 12 characters.');
  const pool = getMysqlPool(),
    connection = await pool.getConnection(),
    at = new Date();
  try {
    await connection.beginTransaction();
    const [organizations] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM organizations WHERE code=? FOR UPDATE',
      [organizationCode],
    );
    if (!organizations[0]) throw new Error('Organization not found.');
    const org = String(organizations[0].id);
    const [existingOwners] = await connection.query<RowDataPacket[]>(
      "SELECT r.id FROM roles r WHERE r.organization_id=? AND LOWER(r.name)='owner' LIMIT 1 FOR UPDATE",
      [org],
    );
    if (existingOwners.length)
      throw new Error(
        'An Owner role is already assigned. Use the Admin API for normal account management.',
      );
    const userId = uuid(),
      roleId = uuid();
    await connection.query(
      "INSERT INTO users(id,organization_id,username,email,display_name,password_hash,status,password_changed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',?,?,?)",
      [userId, org, username, email, displayName, await hashPassword(password), at, at, at],
    );
    await connection.query(
      "INSERT INTO roles(id,organization_id,name,description,created_at,updated_at) VALUES(?,?,'Owner','Initial organization owner',?,?)",
      [roleId, org, at, at],
    );
    await connection.query(
      'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [uuid(), org, userId, roleId, at, at],
    );
    await connection.query(
      'INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at) SELECT UUID(),?,id,?,? FROM permissions',
      [roleId, at, at],
    );
    await connection.query(
      'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        uuid(),
        org,
        userId,
        'auth.bootstrap.completed',
        'user',
        userId,
        JSON.stringify({ roleId }),
        at,
        at,
        at,
      ],
    );
    await connection.commit();
    console.log(`Created initial owner account ${username} for organization ${organizationCode}.`);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
} catch (error) {
  console.error('Owner setup failed:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
} finally {
  await closeMysqlPool();
}
