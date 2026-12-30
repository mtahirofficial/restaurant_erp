import mysql, { type Pool } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { detectMysqlEngine, strictSqlModeForEngine, type MysqlEngine } from './mysql-engine.js';

let pool: Pool | undefined;

const LOCAL_MYSQL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class MysqlConfigurationError extends Error {}

export function resolveMysqlSslConfig(
  env: NodeJS.ProcessEnv = process.env,
): { ca?: string; servername?: string; rejectUnauthorized: true } | undefined {
  const caPath = env.MYSQL_SSL_CA_PATH?.trim();
  const rawServername = env.MYSQL_SSL_SERVERNAME?.trim();
  const rawSsl = env.MYSQL_SSL?.trim().toLowerCase();
  if (rawSsl !== undefined && rawSsl !== '' && rawSsl !== 'true' && rawSsl !== 'false') {
    throw new MysqlConfigurationError('MYSQL_SSL must be "true" or "false".');
  }
  if (rawServername && !/^[a-z0-9.-]+$/i.test(rawServername)) {
    throw new MysqlConfigurationError('MYSQL_SSL_SERVERNAME must be a valid DNS hostname.');
  }

  const host = (env.MYSQL_HOST ?? '').trim().toLowerCase();
  const isLocalHost = LOCAL_MYSQL_HOSTS.has(host);
  const isProduction = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const servernameOption = rawServername ? { servername: rawServername } : {};

  if (caPath) {
    if (rawSsl === 'false') {
      throw new MysqlConfigurationError(
        'MYSQL_SSL=false cannot be combined with MYSQL_SSL_CA_PATH.',
      );
    }
    return {
      ca: readFileSync(path.resolve(caPath), 'utf8'),
      ...servernameOption,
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
    if (rawServername) {
      throw new MysqlConfigurationError(
        'MYSQL_SSL=false cannot be combined with MYSQL_SSL_SERVERNAME.',
      );
    }
    return undefined;
  }

  if (rawSsl === 'true' || isProduction || !isLocalHost || rawServername) {
    return { ...servernameOption, rejectUnauthorized: true };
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

interface CallbackConnection {
  query(sql: string, callback: (err: Error | null, rows?: unknown) => void): void;
  query(
    sql: string,
    values: unknown[],
    callback: (err: Error | null, rows?: unknown) => void,
  ): void;
  destroy: () => void;
}

interface CallbackPool {
  config?: { resetOnRelease?: boolean };
  getConnection: (cb: (err: Error | null, connection?: CallbackConnection) => void) => void;
}

const initializedPools = new WeakSet<object>();

/**
 * Ensures every newly opened physical connection runs SELECT VERSION() and
 * applies the engine-appropriate strict SESSION sql_mode before any caller
 * query, transaction, or migration statement can execute on that connection.
 */
export function attachStrictSqlMode(promisePool: Pool): Pool {
  const corePool = (promisePool as unknown as { pool?: CallbackPool }).pool;
  if (!corePool || typeof corePool.getConnection !== 'function') {
    throw new MysqlConfigurationError(
      'Unable to attach strict SQL mode initializer: unexpected mysql2 pool instance.',
    );
  }
  if (initializedPools.has(corePool)) return promisePool;
  initializedPools.add(corePool);

  const initializedConnections = new WeakSet<object>();
  const resetOnRelease = Boolean(corePool.config?.resetOnRelease);
  const originalGetConnection = corePool.getConnection.bind(corePool);

  corePool.getConnection = (cb) => {
    originalGetConnection((err, conn) => {
      if (err || !conn) {
        cb(err, conn);
        return;
      }
      if (!resetOnRelease && initializedConnections.has(conn)) {
        cb(null, conn);
        return;
      }
      conn.query('SELECT VERSION() AS version', (versionErr, rows) => {
        if (versionErr) {
          conn.destroy();
          cb(versionErr);
          return;
        }
        let engine: MysqlEngine;
        try {
          const rawVersion = Array.isArray(rows)
            ? (rows[0] as { version?: unknown } | undefined)?.version
            : undefined;
          engine = detectMysqlEngine(rawVersion);
        } catch (detectErr) {
          conn.destroy();
          cb(detectErr instanceof Error ? detectErr : new Error(String(detectErr)));
          return;
        }
        const sqlMode = strictSqlModeForEngine(engine);
        conn.query('SET SESSION sql_mode = ?', [sqlMode], (modeErr) => {
          if (modeErr) {
            conn.destroy();
            cb(modeErr);
            return;
          }
          if (!resetOnRelease) initializedConnections.add(conn);
          cb(null, conn);
        });
      });
    });
  };

  return promisePool;
}

export function createMysqlPool(options: mysql.PoolOptions): Pool {
  return attachStrictSqlMode(mysql.createPool(options));
}

export function getMysqlPool(): Pool {
  if (pool) return pool;
  pool = createMysqlPool(buildMysqlPoolOptions(process.env));
  return pool;
}

export async function closeMysqlPool(): Promise<void> {
  if (!pool) return;
  const active = pool;
  pool = undefined;
  await active.end();
}
