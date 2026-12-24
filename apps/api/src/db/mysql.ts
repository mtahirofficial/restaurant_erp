import mysql, { type Pool } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import path from 'node:path';

let pool: Pool | undefined;

export class MysqlConfigurationError extends Error {}

export function getMysqlPool(): Pool {
  if (pool) return pool;
  const required = ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER'] as const;
  const missing: string[] = required.filter((key) => !process.env[key]);
  if (process.env.MYSQL_PASSWORD === undefined) missing.push('MYSQL_PASSWORD');
  if (missing.length)
    throw new MysqlConfigurationError(`Missing MySQL configuration: ${missing.join(', ')}`);
  const connectionLimit = Number(process.env.MYSQL_CONNECTION_LIMIT ?? 10);
  if (!Number.isInteger(connectionLimit) || connectionLimit < 1 || connectionLimit > 100) {
    throw new Error('MYSQL_CONNECTION_LIMIT must be an integer between 1 and 100');
  }
  const ssl = process.env.MYSQL_SSL_CA_PATH
    ? {
        ca: readFileSync(path.resolve(process.env.MYSQL_SSL_CA_PATH), 'utf8'),
        rejectUnauthorized: true,
      }
    : process.env.MYSQL_SSL === 'true'
      ? { rejectUnauthorized: true }
      : undefined;
  pool = mysql.createPool({
    host: process.env.MYSQL_HOST!,
    port: Number(process.env.MYSQL_PORT ?? 3306),
    database: process.env.MYSQL_DATABASE!,
    user: process.env.MYSQL_USER!,
    password: process.env.MYSQL_PASSWORD!,
    connectionLimit,
    waitForConnections: true,
    queueLimit: 0,
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: 'Z',
    ...(ssl ? { ssl } : {}),
  });
  return pool;
}

export async function closeMysqlPool(): Promise<void> {
  if (!pool) return;
  const active = pool;
  pool = undefined;
  await active.end();
}
