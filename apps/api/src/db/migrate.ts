import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Database } from 'sql.js';
import { sqliteAll, sqliteGet, sqliteRun, sqliteTransaction } from './sqlite.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  adaptMysqlMigrationStatements,
  ensureStrictSqlMode,
  queryMysqlEngine,
} from './mysql-engine.js';
import { mysqlCreatedObject, splitMysqlStatements, type MysqlCreatedObject } from './mysql-sql.js';

export interface MigrationRecord {
  version: string;
  name: string;
  checksum: string;
  appliedAt: string;
}

const checksum = (content: string) => createHash('sha256').update(content).digest('hex');
const migrationFiles = async (directory: string) =>
  (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();

export async function mysqlStatus(pool: Pool, directory: string): Promise<MigrationRecord[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  const records = rows as unknown as {
    version: string;
    name: string;
    checksum: string;
    applied_at: Date;
  }[];
  const files = await migrationFiles(directory);
  for (const row of records) {
    const file = files.find((entry) => entry.startsWith(`${row.version}_`));
    if (!file) throw new Error(`Applied MySQL migration ${row.version} is missing from disk`);
    const current = checksum(await readFile(path.join(directory, file), 'utf8'));
    if (current !== row.checksum)
      throw new Error(`Applied MySQL migration ${file} checksum changed`);
  }
  return records.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum,
    appliedAt: row.applied_at.toISOString(),
  }));
}

export async function migrateMysql(pool: Pool, directory: string): Promise<void> {
  const { engine, version } = await queryMysqlEngine(pool);
  console.info(`[migrate] engine=${engine} version=${version}`);
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(32) PRIMARY KEY, name VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL, applied_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migration_attempts (
    version VARCHAR(32) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL,
    status ENUM('running','failed') NOT NULL,
    statement_index INTEGER NULL,
    last_error TEXT NULL,
    started_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
  ) ENGINE=InnoDB`);
  const applied = await mysqlStatus(pool, directory);
  const completed = new Set(applied.map((entry) => entry.version));
  for (const file of await migrationFiles(directory)) {
    const versionPrefix = file.split('_')[0]!;
    if (completed.has(versionPrefix)) continue;
    const sql = await readFile(path.join(directory, file), 'utf8');
    const canonicalChecksum = checksum(sql);
    const rawStatements = splitMysqlStatements(sql);
    const [attempts] = await pool.query<RowDataPacket[]>(
      'SELECT checksum,status,last_error FROM schema_migration_attempts WHERE version=?',
      [versionPrefix],
    );
    if (attempts[0]) {
      const attempt = attempts[0];
      if (String(attempt.checksum) !== canonicalChecksum)
        throw new Error(
          `Failed MySQL migration ${file} differs from its recorded attempt; manual review required`,
        );
      throw new Error(
        `MySQL migration ${file} has an incomplete ${String(attempt.status)} attempt; ` +
          'automatic retry is blocked. Inspect the schema and repair forward before clearing the attempt record.',
      );
    }
    const preexisting = await findPreexistingMysqlObjects(pool, rawStatements);
    if (preexisting.length) {
      throw new Error(
        `MySQL migration ${file} is not recorded but already-created objects exist ` +
          `(${preexisting.join(', ')}); automatic replay is blocked for partial-migration safety.`,
      );
    }
    // Fail closed before recording a running attempt if an allowlisted adapter detects drift.
    let ordersDeviceFkName: string | null = null;
    if (engine === 'mariadb' && file === '019_web_pos_checkout.sql') {
      const [fkRows] = await pool.query<RowDataPacket[]>(
        `SELECT DISTINCT CONSTRAINT_NAME AS constraint_name
         FROM information_schema.key_column_usage
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'orders'
           AND REFERENCED_TABLE_NAME = 'devices'
           AND COLUMN_NAME = 'device_id'`,
      );
      if (fkRows.length !== 1) {
        throw new Error(
          `MariaDB adapter failed closed for ${file}: expected exactly 1 orders.device_id FK referencing devices, found ${fkRows.length}.`,
        );
      }
      ordersDeviceFkName = String(fkRows[0]!.constraint_name);
    }
    const { statements } = adaptMysqlMigrationStatements(
      file,
      rawStatements,
      engine,
      version,
      undefined,
      { ordersDeviceFkName },
    );
    const connection: PoolConnection = await pool.getConnection();
    let statementIndex = 0;
    try {
      await ensureStrictSqlMode(connection, engine);
      // MySQL DDL auto-commits. A durable attempt marker prevents an unsafe rerun
      // if any statement fails or the process is interrupted before history commit.
      await connection.query(
        "INSERT INTO schema_migration_attempts(version,name,checksum,status) VALUES(?,?,?,'running')",
        [versionPrefix, file, canonicalChecksum],
      );
      for (const statement of statements) {
        statementIndex += 1;
        await connection.query(statement);
      }
      await connection.query('INSERT INTO schema_migrations(version,name,checksum) VALUES(?,?,?)', [
        versionPrefix,
        file,
        canonicalChecksum,
      ]);
      await connection.query('DELETE FROM schema_migration_attempts WHERE version=?', [
        versionPrefix,
      ]);
    } catch (error) {
      try {
        await connection.query(
          "UPDATE schema_migration_attempts SET status='failed',statement_index=?,last_error=? WHERE version=?",
          [statementIndex || null, String(error).slice(0, 4000), versionPrefix],
        );
      } catch {
        // A durable 'running' marker is also a safe stop condition after a connection failure.
      }
      throw new Error(
        `MySQL migration ${file} failed at statement ${statementIndex || 'initialization'}; ` +
          'DDL may have partially applied and automatic retry will be blocked',
        { cause: error },
      );
    } finally {
      connection.release();
    }
  }
}

async function findPreexistingMysqlObjects(pool: Pool, statements: string[]): Promise<string[]> {
  const objects = statements
    .map(mysqlCreatedObject)
    .filter((object): object is MysqlCreatedObject => object !== null);
  const tables = [
    ...new Set(objects.filter((object) => object.kind === 'table').map((o) => o.name)),
  ];
  const triggers = [
    ...new Set(objects.filter((object) => object.kind === 'trigger').map((o) => o.name)),
  ];
  const indexes = objects.filter((object) => object.kind === 'index');
  const existing = new Set<string>();

  if (tables.length) {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT table_name AS object_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN (?)',
      [tables],
    );
    for (const row of rows) existing.add(`table:${String(row.object_name)}`);
  }
  if (triggers.length) {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT trigger_name AS object_name FROM information_schema.triggers WHERE trigger_schema=DATABASE() AND trigger_name IN (?)',
      [triggers],
    );
    for (const row of rows) existing.add(`trigger:${String(row.object_name)}`);
  }
  if (indexes.length) {
    const names = [...new Set(indexes.map((object) => object.name))];
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT table_name,index_name FROM information_schema.statistics WHERE table_schema=DATABASE() AND index_name IN (?)',
      [names],
    );
    for (const row of rows) existing.add(`index:${String(row.index_name)}`);
  }
  return objects
    .map((object) => `${object.kind}:${object.name}`)
    .filter((name) => existing.has(name));
}

export function sqliteStatus(
  db: Database,
  directory: string,
  databaseIdentity?: string,
): MigrationRecord[] {
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
  )`);
  const rows = sqliteAll<{ version: string; name: string; checksum: string; applied_at: string }>(
    db,
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  for (const row of rows) {
    const file = readdirSync(directory).find(
      (entry) => entry.startsWith(`${row.version}_`) && entry.endsWith('.sql'),
    );
    if (!file) throw new Error(`Applied SQLite migration ${row.version} is missing from disk`);
    const current = checksum(readFileSync(path.join(directory, file), 'utf8'));
    if (current !== row.checksum) {
      if (row.version !== '018' || !databaseIdentity) {
        throw new Error(`Applied SQLite migration ${file} checksum changed`);
      }
      const recovery = sqliteGet<{
        applied_checksum: string;
        current_file_checksum: string;
        database_path: string;
        repaired_objects_json: string;
      }>(
        db,
        `SELECT applied_checksum,current_file_checksum,database_path,repaired_objects_json
         FROM migration_recovery_history WHERE migration_version='018'`,
      );
      if (
        !recovery ||
        recovery.applied_checksum !== row.checksum ||
        recovery.current_file_checksum !== current ||
        path.resolve(recovery.database_path) !== path.resolve(databaseIdentity)
      ) {
        throw new Error(
          `Applied SQLite migration ${file} checksum changed without a valid recovery record`,
        );
      }
      const expected = JSON.parse(recovery.repaired_objects_json) as Record<string, string>;
      for (const [name, hash] of Object.entries(expected)) {
        const trigger = sqliteGet<{ sql: string }>(
          db,
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
          [name],
        );
        if (!trigger || checksum(trigger.sql.trim()) !== hash) {
          throw new Error(`Recovered SQLite migration trigger ${name} changed after recovery`);
        }
      }
    }
  }
  return rows.map(({ version, name, checksum: hash, applied_at }) => ({
    version,
    name,
    checksum: hash,
    appliedAt: applied_at,
  }));
}

export function migrateSqlite(db: Database, directory: string, databaseIdentity?: string): void {
  db.run('PRAGMA foreign_keys = ON');
  db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
  )`);
  const applied = new Set(
    sqliteStatus(db, directory, databaseIdentity).map((entry) => entry.version),
  );
  for (const file of readdirSync(directory)
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort()) {
    const version = file.split('_')[0]!;
    if (applied.has(version)) continue;
    const sql = readFileSync(path.join(directory, file), 'utf8');
    try {
      sqliteTransaction(db, () => {
        db.exec(sql);
        sqliteRun(
          db,
          'INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES(?,?,?,?)',
          [version, file, checksum(sql), new Date().toISOString()],
        );
      });
    } catch (error) {
      throw new Error(`SQLite migration ${file} failed; changes were rolled back`, {
        cause: error,
      });
    }
  }
}
