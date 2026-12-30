import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { stripLeadingComments } from './mysql-sql.js';

export type MysqlEngine = 'mysql' | 'mariadb';

export const MYSQL_STRICT_SQL_MODE =
  'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

export const MARIADB_STRICT_SQL_MODE =
  'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION';

export const MARIADB_010_ADAPTER_ID = 'mariadb-010-drop-check-to-constraint';
export const MARIADB_019_ADAPTER_ID = 'mariadb-019-drop-orders-device-fk';
const MIGRATION_010_FILE = '010_sync_materialization_states.sql';
const MIGRATION_010_ORIGINAL_STATEMENT = 'ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status';
const MIGRATION_010_MARIADB_STATEMENT =
  'ALTER TABLE sync_inbox DROP CONSTRAINT chk_sync_inbox_status';
const MIGRATION_019_FILE = '019_web_pos_checkout.sql';
const MIGRATION_019_FK_CLAUSE = 'DROP FOREIGN KEY orders_ibfk_2,';

export class MysqlEngineDetectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MysqlEngineDetectionError';
  }
}

export interface DetectedMysqlEngine {
  engine: MysqlEngine;
  version: string;
}

/**
 * Classify database engine strictly from SELECT VERSION() output.
 * Never infers engine from hostname or configuration; fails closed on ambiguity.
 */
export function detectMysqlEngine(version: unknown): MysqlEngine {
  if (typeof version !== 'string') {
    throw new MysqlEngineDetectionError(
      'Unable to detect database engine: SELECT VERSION() returned a non-string value.',
    );
  }
  const normalized = version.trim();
  if (!normalized) {
    throw new MysqlEngineDetectionError(
      'Unable to detect database engine: SELECT VERSION() returned an empty value.',
    );
  }
  if (!/^\d+\.\d+\.\d+/.test(normalized)) {
    throw new MysqlEngineDetectionError(
      `Ambiguous or unrecognized database engine version: "${normalized}".`,
    );
  }
  const hasMariadb = normalized.toLowerCase().includes('mariadb');
  const hasConflictingEngine =
    /\b(?:percona|tidb|vitess|dolt|aurora|singlestore|memsql|clickhouse|doris|starrocks|cockroach|postgres|sqlite|mysql)\b/i.test(
      normalized,
    );
  if (hasMariadb) {
    if (hasConflictingEngine) {
      throw new MysqlEngineDetectionError(
        `Ambiguous database engine version (conflicting markers): "${normalized}".`,
      );
    }
    return 'mariadb';
  }
  if (hasConflictingEngine) {
    throw new MysqlEngineDetectionError(
      `Ambiguous or unsupported database engine version: "${normalized}".`,
    );
  }
  if (
    /^(?:5|8|9)\.\d+\.\d+(?:-(?:log|commercial|enterprise|debug|gpl|0ubuntu[0-9.]+|debian[0-9.]+))?$/i.test(
      normalized,
    )
  ) {
    return 'mysql';
  }
  throw new MysqlEngineDetectionError(
    `Ambiguous or unsupported database engine version: "${normalized}".`,
  );
}

export function strictSqlModeForEngine(engine: MysqlEngine): string {
  return engine === 'mariadb' ? MARIADB_STRICT_SQL_MODE : MYSQL_STRICT_SQL_MODE;
}

export async function queryMysqlEngine(
  queryable: Pick<Pool, 'query'> | Pick<PoolConnection, 'query'>,
): Promise<DetectedMysqlEngine> {
  const [rows] = await queryable.query<RowDataPacket[]>('SELECT VERSION() AS version');
  const rawVersion = Array.isArray(rows) ? rows[0]?.version : undefined;
  const engine = detectMysqlEngine(rawVersion);
  return { engine, version: String(rawVersion).trim() };
}

export async function ensureStrictSqlMode(
  connection: Pick<PoolConnection, 'query'>,
  engine: MysqlEngine,
): Promise<string> {
  const sqlMode = strictSqlModeForEngine(engine);
  await connection.query('SET SESSION sql_mode = ?', [sqlMode]);
  return sqlMode;
}

export interface MigrationAdaptationResult {
  statements: string[];
  adapterId: string | null;
  adaptedStatementIndex: number | null;
}

export interface MigrationAdaptationOptions {
  ordersDeviceFkName?: string | null;
}

/**
 * Option C allowlisted MariaDB compatibility adapter.
 * Handles only:
 *  - 010_sync_materialization_states.sql stmt 1 (DROP CHECK -> DROP CONSTRAINT)
 *  - 019_web_pos_checkout.sql stmt 1 (orders device FK name when MariaDB 12+ omits *_ibfk_2)
 * Fails closed on any drift.
 */
export function adaptMysqlMigrationStatements(
  file: string,
  statements: string[],
  engine: MysqlEngine,
  version: string,
  log: (message: string) => void = (message) => console.warn(message),
  options: MigrationAdaptationOptions = {},
): MigrationAdaptationResult {
  if (engine === 'mariadb' && file === MIGRATION_019_FILE) {
    const fkName = options.ordersDeviceFkName?.trim();
    if (!fkName || fkName === 'orders_ibfk_2') {
      return { statements, adapterId: null, adaptedStatementIndex: null };
    }
    if (!/^[A-Za-z0-9_$]+$/.test(fkName)) {
      throw new Error(
        `MariaDB adapter ${MARIADB_019_ADAPTER_ID} failed closed for ${file}: unsafe FK constraint name.`,
      );
    }
    if (statements.length < 1 || !statements[0]!.includes(MIGRATION_019_FK_CLAUSE)) {
      throw new Error(
        `MariaDB adapter ${MARIADB_019_ADAPTER_ID} failed closed for ${file}: ` +
          'statement 1 does not match the exact allowlisted DROP FOREIGN KEY clause.',
      );
    }
    const adapted = [...statements];
    adapted[0] = statements[0]!.replace(MIGRATION_019_FK_CLAUSE, `DROP FOREIGN KEY \`${fkName}\`,`);
    log(
      `[migrate] engine=${engine} version=${version} adapter=${MARIADB_019_ADAPTER_ID} ` +
        `file=${file} statement=1 fk=${fkName}`,
    );
    return {
      statements: adapted,
      adapterId: MARIADB_019_ADAPTER_ID,
      adaptedStatementIndex: 1,
    };
  }

  if (engine !== 'mariadb' || file !== MIGRATION_010_FILE) {
    return { statements, adapterId: null, adaptedStatementIndex: null };
  }

  const targetIndex = statements.findIndex((statement) =>
    /^ALTER\s+TABLE\s+sync_inbox\b/i.test(stripLeadingComments(statement)),
  );
  if (targetIndex !== 0) {
    throw new Error(
      `MariaDB adapter ${MARIADB_010_ADAPTER_ID} failed closed for ${file}: ` +
        `expected first ALTER TABLE sync_inbox statement at index 0, found ${targetIndex}.`,
    );
  }

  const original = statements[targetIndex]!;
  const body = stripLeadingComments(original);
  const leadingPrefix = original.slice(0, original.length - body.length);
  if (body.trim() !== MIGRATION_010_ORIGINAL_STATEMENT) {
    throw new Error(
      `MariaDB adapter ${MARIADB_010_ADAPTER_ID} failed closed for ${file}: ` +
        'statement 1 does not match the exact allowlisted DROP CHECK clause.',
    );
  }

  const adapted = [...statements];
  adapted[targetIndex] = `${leadingPrefix}${MIGRATION_010_MARIADB_STATEMENT}`;
  log(
    `[migrate] engine=${engine} version=${version} adapter=${MARIADB_010_ADAPTER_ID} ` +
      `file=${file} statement=${targetIndex + 1}`,
  );
  return {
    statements: adapted,
    adapterId: MARIADB_010_ADAPTER_ID,
    adaptedStatementIndex: targetIndex + 1,
  };
}
