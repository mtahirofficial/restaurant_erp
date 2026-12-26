import mysql, { type Pool } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import path from 'node:path';

let pool: Pool | undefined;

const LOCAL_MYSQL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class MysqlConfigurationError extends Error {}

export function resolveMysqlSslConfig(
  env: NodeJS.ProcessEnv = process.env,
): { ca?: string; rejectUnauthorized: true } | undefined {
  const caPath = env.MYSQL_SSL_CA_PATH?.trim();
  const rawSsl = env.MYSQL_SSL?.trim().toLowerCase();
  if (rawSsl !== undefined && rawSsl !== '' && rawSsl !== 'true' && rawSsl !== 'false') {
    throw new MysqlConfigurationError('MYSQL_SSL must be "true" or "false".');
  }

  const host = (env.MYSQL_HOST ?? '').trim().toLowerCase();
  const isLocalHost = LOCAL_MYSQL_HOSTS.has(host);
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';

  if (caPath) {
    if (rawSsl === 'false') {
      throw new MysqlConfigurationError(
        'MYSQL_SSL=false cannot be combined with MYSQL_SSL_CA_PATH.',
      );
    }
    return {
      ca: readFileSync(path.resolve(caPath), 'utf8'),
      rejectUnauthorized: true,
    };
  }

  if (rawSsl === 'false') {
    if (isProduction) {
      throw new MysqlConfigurationError(
        'MYSQL_SSL=false is not allowed when NODE_ENV=production. Enable TLS verification or configure MYSQL_SSL_CA_PATH.',
      );
    }
    if (!isLocalHost) {
      throw new MysqlConfigurationError(
        'MYSQL_SSL=false is only allowed for local MySQL development hosts (localhost, 127.0.0.1, ::1).',
      );
    }
    return undefined;
  }

  if (rawSsl === 'true' || isProduction || !isLocalHost) {
    return { rejectUnauthorized: true };
  }

  // Unset MYSQL_SSL on an explicit local non-production host keeps local development/tests working
  // without weakening production or remote TLS verification.
  return undefined;
}

export function buildMysqlPoolOptions(env: NodeJS.ProcessEnv = process.env): mysql.PoolOptions {
  const required = ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER'] as const;
  const missing: string[] = required.filter((key) => !env[key]);
  if (env.MYSQL_PASSWORD === undefined) missing.push('MYSQL_PASSWORD');
  if (missing.length)
    throw new MysqlConfigurationError(`Missing MySQL configuration: ${missing.join(', ')}`);
  const connectionLimit = Number(env.MYSQL_CONNECTION_LIMIT ?? 10);
  if (!Number.isInteger(connectionLimit) || connectionLimit < 1 || connectionLimit > 100) {
    throw new Error('MYSQL_CONNECTION_LIMIT must be an integer between 1 and 100');
  }
  const ssl = resolveMysqlSslConfig(env);
  return {
    host: env.MYSQL_HOST!,
    port: Number(env.MYSQL_PORT ?? 3306),
    database: env.MYSQL_DATABASE!,
    user: env.MYSQL_USER!,
    password: env.MYSQL_PASSWORD!,
    connectionLimit,
    waitForConnections: true,
    queueLimit: 0,
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: 'Z',
    ...(ssl ? { ssl } : {}),
  };
}

export function getMysqlPool(): Pool {
  if (pool) return pool;
  pool = mysql.createPool(buildMysqlPoolOptions(process.env));
  return pool;
}

export async function closeMysqlPool(): Promise<void> {
  if (!pool) return;
  const active = pool;
  pool = undefined;
  await active.end();
}
