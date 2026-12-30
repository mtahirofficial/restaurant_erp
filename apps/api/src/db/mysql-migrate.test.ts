import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { migrateMysql } from './migrate.js';
import { attachStrictSqlMode } from './mysql.js';
import {
  adaptMysqlMigrationStatements,
  detectMysqlEngine,
  MARIADB_010_ADAPTER_ID,
  MARIADB_STRICT_SQL_MODE,
  MYSQL_STRICT_SQL_MODE,
  MysqlEngineDetectionError,
  strictSqlModeForEngine,
} from './mysql-engine.js';
import { mysqlCreatedObject, splitMysqlStatements } from './mysql-sql.js';

test('MySQL parser keeps quoted semicolons, comments and complete trigger bodies', () => {
  const sql = `-- leading ; comment
CREATE TRIGGER prevent_delete BEFORE DELETE ON stock_movements FOR EACH ROW
BEGIN
  IF OLD.id = 'semi;colon' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'immutable; do not delete';
  END IF;
  SET @note = "still; quoted";
END;
/* between statements ; */
CREATE TABLE t (id INT, value VARCHAR(30) DEFAULT 'a;''b');`;
  const statements = splitMysqlStatements(sql);
  assert.equal(statements.length, 2);
  assert.match(statements[0]!, /MESSAGE_TEXT = 'immutable; do not delete'/);
  assert.match(statements[0]!, /END IF;[\s\S]*END$/);
  assert.match(statements[1]!, /DEFAULT 'a;''b'/);
  assert.deepEqual(mysqlCreatedObject(statements[0]!), {
    kind: 'trigger',
    name: 'prevent_delete',
  });
});

test('MySQL parser honors DELIMITER directives and ignores delimiter text in comments and literals', () => {
  const sql = `DELIMITER $$
CREATE TRIGGER tr AFTER INSERT ON t BEGIN
  INSERT INTO log_table(value) VALUES ('value;$$');
  /* ; $$ */
  SET @value = 1;
END$$
DELIMITER ;
-- ; $$
SELECT 'one;two';`;
  const statements = splitMysqlStatements(sql);
  assert.equal(statements.length, 2);
  assert.match(statements[0]!, /VALUES \('value;\$\$'\);[\s\S]*END$/);
  assert.match(statements[1]!, /SELECT 'one;two'/);
});

test('actual core migration parses its immutable delete-protection trigger as one statement', async () => {
  const migration = await import('node:fs/promises').then(({ readFile }) =>
    readFile(path.resolve(process.cwd(), '../../database/mysql/migrations/001_core.sql'), 'utf8'),
  );
  const statements = splitMysqlStatements(migration);
  const trigger = statements.at(-1)!;
  assert.match(trigger, /CREATE TRIGGER prevent_stock_movement_delete/);
  assert.match(
    trigger,
    /MESSAGE_TEXT='Stock movements are immutable; post a reversal or adjustment'/,
  );
  assert.equal(mysqlCreatedObject(trigger)?.kind, 'trigger');
  assert.equal(mysqlCreatedObject(trigger)?.name, 'prevent_stock_movement_delete');
});

test('migration 025 parses its immutable update-protection trigger as one statement', async () => {
  const migration = await import('node:fs/promises').then(({ readFile }) =>
    readFile(
      path.resolve(
        process.cwd(),
        '../../database/mysql/migrations/025_stock_movements_immutable.sql',
      ),
      'utf8',
    ),
  );
  const statements = splitMysqlStatements(migration);
  assert.equal(statements.length, 1);
  assert.match(statements[0]!, /CREATE TRIGGER prevent_stock_movement_update/);
  assert.match(statements[0]!, /BEFORE UPDATE ON stock_movements/);
  assert.equal(mysqlCreatedObject(statements[0]!)?.kind, 'trigger');
  assert.equal(mysqlCreatedObject(statements[0]!)?.name, 'prevent_stock_movement_update');
});

test('partial migration detection blocks unsafe replay and preserves existing schema objects', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-partial-'));
  await writeFile(
    path.join(directory, '001_core.sql'),
    'CREATE TABLE accounts(id INT); CREATE TRIGGER tr AFTER INSERT ON accounts FOR EACH ROW SET @x=1;',
  );
  let connectionRequested = false;
  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT VERSION() AS version') return [[{ version: '8.4.7' }], []];
      if (sql.startsWith('SELECT version, name, checksum')) return [[], []];
      if (sql.includes('information_schema.tables')) return [[{ object_name: 'accounts' }], []];
      if (sql.includes('information_schema.triggers')) return [[], []];
      if (sql.includes('information_schema.statistics')) return [[], []];
      return [[], []];
    },
    getConnection: async () => {
      connectionRequested = true;
      throw new Error('must not execute a migration with preexisting objects');
    },
  } as unknown as Pool;
  try {
    await assert.rejects(migrateMysql(pool, directory), /automatic replay is blocked/);
    assert.equal(connectionRequested, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed MySQL DDL is durably marked and a later run refuses automatic replay', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-failed-'));
  await writeFile(
    path.join(directory, '001_core.sql'),
    'CREATE TABLE accounts(id INT); CREATE TRIGGER tr AFTER INSERT ON accounts FOR EACH ROW SET @x=1;',
  );
  let attempt: { checksum: string; status: string } | undefined;
  const statements: string[] = [];
  const sessionModes: string[] = [];
  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT VERSION() AS version') return [[{ version: '8.4.7' }], []];
      if (sql.startsWith('SELECT version, name, checksum')) return [[], []];
      if (sql.startsWith('SELECT checksum,status,last_error'))
        return [attempt ? [{ ...attempt, last_error: 'trigger rejected' }] : [], []];
      if (sql.includes('information_schema.')) return [[], []];
      return [[], []];
    },
    getConnection: async () => {
      const connection = {
        query: async (sql: string, params?: unknown[]) => {
          if (sql === 'SET SESSION sql_mode = ?') {
            sessionModes.push(String(params?.[0]));
            assert.equal(statements.length, 0);
            return [[], []];
          }
          if (sql.startsWith('INSERT INTO schema_migration_attempts')) {
            attempt = { checksum: String(params?.[2]), status: 'running' };
            return [[], []];
          }
          if (sql.startsWith('UPDATE schema_migration_attempts')) {
            if (attempt) attempt.status = 'failed';
            return [[], []];
          }
          if (sql.startsWith('INSERT INTO schema_migrations')) return [[], []];
          if (sql.startsWith('DELETE FROM schema_migration_attempts')) {
            attempt = undefined;
            return [[], []];
          }
          statements.push(sql);
          if (sql.startsWith('CREATE TRIGGER')) throw new Error('simulated trigger DDL failure');
          return [[], []];
        },
        release: () => undefined,
      };
      return connection as unknown as PoolConnection;
    },
  } as unknown as Pool;

  try {
    await assert.rejects(migrateMysql(pool, directory), /automatic retry will be blocked/);
    assert.equal(attempt?.status, 'failed');
    assert.equal(statements.length, 2);
    assert.deepEqual(sessionModes, [MYSQL_STRICT_SQL_MODE]);
    await assert.rejects(migrateMysql(pool, directory), /automatic retry is blocked/);
    assert.equal(statements.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('engine detection identifies MySQL and MariaDB strictly and fails closed on ambiguity', () => {
  for (const version of [
    '8.4.7',
    '8.0.40-log',
    '8.4.7-commercial',
    '8.0.36-0ubuntu0.22.04.1',
    '5.7.44-log',
    '9.0.1',
  ]) {
    assert.equal(detectMysqlEngine(version), 'mysql');
  }
  for (const version of [
    '11.4.9-MariaDB',
    '12.3.4-MariaDB-log',
    '10.11.6-MariaDB-0ubuntu0.23.10.2',
    '5.5.5-10.11.6-MariaDB',
  ]) {
    assert.equal(detectMysqlEngine(version), 'mariadb');
  }
  for (const invalid of [
    undefined,
    null,
    123,
    '',
    '   ',
    'unknown',
    'MariaDB',
    '11.4.9',
    '12.3.4',
    '8.4.7-MariaDB-MySQL',
    '8.0.35-27',
    '8.0.35-percona',
    '8.0.11-TiDB-v7.5.0',
    '8.4.7-custom-fork',
  ]) {
    assert.throws(() => detectMysqlEngine(invalid), MysqlEngineDetectionError);
  }
  assert.equal(strictSqlModeForEngine('mysql'), MYSQL_STRICT_SQL_MODE);
  assert.equal(strictSqlModeForEngine('mariadb'), MARIADB_STRICT_SQL_MODE);
  assert.equal(MYSQL_STRICT_SQL_MODE.includes('NO_AUTO_CREATE_USER'), false);
  assert.equal(MARIADB_STRICT_SQL_MODE.includes('NO_AUTO_CREATE_USER'), true);
});

test('Option C adapter rewrites only migration 010 statement 1 on MariaDB and fails closed on drift', async () => {
  const migrationPath = path.resolve(
    process.cwd(),
    '../../database/mysql/migrations/010_sync_materialization_states.sql',
  );
  const originalSql = await readFile(migrationPath, 'utf8');
  const statements = splitMysqlStatements(originalSql);
  const logs: string[] = [];

  // Oracle MySQL executes verbatim original statements.
  const mysqlResult = adaptMysqlMigrationStatements(
    '010_sync_materialization_states.sql',
    statements,
    'mysql',
    '8.4.7',
    (msg) => logs.push(msg),
  );
  assert.equal(mysqlResult.adapterId, null);
  assert.equal(mysqlResult.adaptedStatementIndex, null);
  assert.deepEqual(mysqlResult.statements, statements);
  assert.equal(logs.length, 0);

  // MariaDB adapts only statement 1 and leaves comments + all other statements untouched.
  const mariadbResult = adaptMysqlMigrationStatements(
    '010_sync_materialization_states.sql',
    statements,
    'mariadb',
    '12.3.4-MariaDB-log',
    (msg) => logs.push(msg),
  );
  assert.equal(mariadbResult.adapterId, MARIADB_010_ADAPTER_ID);
  assert.equal(mariadbResult.adaptedStatementIndex, 1);
  assert.match(
    mariadbResult.statements[0]!,
    /^-- Split durable transport receipt[\s\S]*ALTER TABLE sync_inbox DROP CONSTRAINT chk_sync_inbox_status$/,
  );
  assert.deepEqual(mariadbResult.statements.slice(1), statements.slice(1));
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /engine=mariadb.*adapter=mariadb-010-drop-check-to-constraint/);

  // Non-010 files are never rewritten on MariaDB.
  const other = ['ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status'];
  const otherResult = adaptMysqlMigrationStatements(
    '099_other.sql',
    other,
    'mariadb',
    '12.3.4-MariaDB-log',
    (msg) => logs.push(msg),
  );
  assert.equal(otherResult.adapterId, null);
  assert.deepEqual(otherResult.statements, other);

  // Unexpected statement text or position fails closed.
  assert.throws(
    () =>
      adaptMysqlMigrationStatements(
        '010_sync_materialization_states.sql',
        ['ALTER TABLE sync_inbox DROP CHECK other_check'],
        'mariadb',
        '12.3.4-MariaDB-log',
      ),
    /failed closed/,
  );
  assert.throws(
    () =>
      adaptMysqlMigrationStatements(
        '010_sync_materialization_states.sql',
        ['SELECT 1', statements[0]!],
        'mariadb',
        '12.3.4-MariaDB-log',
      ),
    /index 0/,
  );
});

test('migrateMysql fails safely on ambiguous version and on drifted 010 before recording attempts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-ambig-'));
  await writeFile(
    path.join(dir, '010_sync_materialization_states.sql'),
    'ALTER TABLE sync_inbox DROP CHECK unexpected_name;',
  );
  let attemptWrites = 0;
  let ddlWrites = 0;
  const ambiguousPool = {
    query: async (sql: string) => {
      if (sql === 'SELECT VERSION() AS version') return [[{ version: '11.4.9' }], []];
      ddlWrites += 1;
      return [[], []];
    },
    getConnection: async () => {
      throw new Error('must not acquire connection on ambiguous engine');
    },
  } as unknown as Pool;
  const mariadbDriftPool = {
    query: async (sql: string) => {
      if (sql === 'SELECT VERSION() AS version') return [[{ version: '12.3.4-MariaDB-log' }], []];
      if (sql.startsWith('SELECT version, name, checksum')) return [[], []];
      if (sql.startsWith('SELECT checksum,status,last_error')) return [[], []];
      if (sql.includes('information_schema.')) return [[], []];
      return [[], []];
    },
    getConnection: async () => {
      attemptWrites += 1;
      throw new Error('must not record attempt when adapter fails closed');
    },
  } as unknown as Pool;
  try {
    await assert.rejects(migrateMysql(ambiguousPool, dir), MysqlEngineDetectionError);
    assert.equal(ddlWrites, 0);
    await assert.rejects(migrateMysql(mariadbDriftPool, dir), /failed closed/);
    assert.equal(attemptWrites, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('migrateMysql on MariaDB applies strict sql_mode before DDL and stores canonical 010 checksum', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-010-'));
  const migrationPath = path.resolve(
    process.cwd(),
    '../../database/mysql/migrations/010_sync_materialization_states.sql',
  );
  const originalSql = await readFile(migrationPath, 'utf8');
  const expectedChecksum = createHash('sha256').update(originalSql).digest('hex');
  await writeFile(path.join(dir, '010_sync_materialization_states.sql'), originalSql, 'utf8');
  const executionOrder: string[] = [];
  let recordedChecksum = '';
  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT VERSION() AS version') return [[{ version: '12.3.4-MariaDB-log' }], []];
      if (sql.startsWith('SELECT version, name, checksum')) return [[], []];
      if (sql.startsWith('SELECT checksum,status,last_error')) return [[], []];
      if (sql.includes('information_schema.')) return [[], []];
      return [[], []];
    },
    getConnection: async () => {
      const connection = {
        query: async (sql: string, params?: unknown[]) => {
          if (sql === 'SET SESSION sql_mode = ?') {
            executionOrder.push(`mode:${String(params?.[0])}`);
          } else if (sql.startsWith('INSERT INTO schema_migration_attempts')) {
            executionOrder.push('attempt');
          } else if (sql.startsWith('INSERT INTO schema_migrations')) {
            executionOrder.push('history');
            recordedChecksum = String(params?.[2]);
          } else if (sql.startsWith('DELETE FROM schema_migration_attempts')) {
            executionOrder.push('clear');
          } else if (executionOrder.filter((x) => x.startsWith('stmt:')).length === 0) {
            executionOrder.push(`stmt:${sql}`);
          } else {
            executionOrder.push('stmt:other');
          }
          return [[], []];
        },
        release: () => undefined,
      };
      return connection as unknown as PoolConnection;
    },
  } as unknown as Pool;
  try {
    await migrateMysql(pool, dir);
    assert.equal(executionOrder[0], `mode:${MARIADB_STRICT_SQL_MODE}`);
    assert.equal(executionOrder[1], 'attempt');
    assert.match(
      executionOrder[2]!,
      /ALTER TABLE sync_inbox DROP CONSTRAINT chk_sync_inbox_status$/,
    );
    assert.equal(recordedChecksum, expectedChecksum);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('attachStrictSqlMode initializes new connections once, reuses them, and destroys on ambiguous engine', async () => {
  const queries: Array<{ sql: string; params?: unknown }> = [];
  let destroyed = 0;
  let version = '12.3.4-MariaDB-log';
  const fakeConn = {
    query: (
      sql: string,
      valuesOrCb?: unknown,
      cb?: (err: Error | null, rows?: unknown) => void,
    ) => {
      const done = typeof valuesOrCb === 'function' ? valuesOrCb : cb!;
      const params = typeof valuesOrCb === 'function' ? undefined : valuesOrCb;
      queries.push({ sql, params });
      if (sql === 'SELECT VERSION() AS version') done(null, [{ version }]);
      else done(null, []);
    },
    destroy: () => {
      destroyed += 1;
    },
  };
  const fakePool = {
    pool: {
      config: { resetOnRelease: false },
      getConnection: (cb: (err: Error | null, conn?: unknown) => void) => cb(null, fakeConn),
    },
  } as unknown as Pool;

  attachStrictSqlMode(fakePool);
  const corePool = (
    fakePool as unknown as {
      pool: { getConnection: (cb: (e: Error | null, c?: unknown) => void) => void };
    }
  ).pool;
  // First acquire initializes engine detection + strict sql_mode.
  await new Promise<void>((resolve, reject) =>
    corePool.getConnection((err) => (err ? reject(err) : resolve())),
  );
  // Second acquire of same connection skips duplicate initialization.
  await new Promise<void>((resolve, reject) =>
    corePool.getConnection((err) => (err ? reject(err) : resolve())),
  );
  assert.deepEqual(queries, [
    { sql: 'SELECT VERSION() AS version', params: undefined },
    { sql: 'SET SESSION sql_mode = ?', params: [MARIADB_STRICT_SQL_MODE] },
  ]);

  // Ambiguous version destroys the fresh connection and fails closed.
  version = '11.4.9';
  const badConn = { ...fakeConn };
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const badPool = {
        pool: {
          config: { resetOnRelease: false },
          getConnection: (cb: (err: Error | null, conn?: unknown) => void) => cb(null, badConn),
        },
      } as unknown as Pool;
      attachStrictSqlMode(badPool);
      (
        badPool as unknown as {
          pool: { getConnection: (cb: (e: Error | null, c?: unknown) => void) => void };
        }
      ).pool.getConnection((err) => (err ? reject(err) : resolve()));
    }),
    MysqlEngineDetectionError,
  );
  assert.equal(destroyed, 1);
});

test('Option C adapter rewrites migration 019 orders device FK on MariaDB 12+ and leaves MySQL unchanged', () => {
  const original = [
    'ALTER TABLE orders\n  DROP FOREIGN KEY orders_ibfk_2,\n  MODIFY COLUMN device_id CHAR(36) NULL;',
  ];
  const mysqlOut = adaptMysqlMigrationStatements(
    '019_web_pos_checkout.sql',
    original,
    'mysql',
    '8.4.7',
    () => undefined,
    { ordersDeviceFkName: '2' },
  );
  assert.equal(mysqlOut.adapterId, null);
  assert.deepEqual(mysqlOut.statements, original);

  const logs: string[] = [];
  const mariaOut = adaptMysqlMigrationStatements(
    '019_web_pos_checkout.sql',
    original,
    'mariadb',
    '12.3.4-MariaDB-log',
    (msg) => logs.push(msg),
    { ordersDeviceFkName: '2' },
  );
  assert.equal(mariaOut.adapterId, 'mariadb-019-drop-orders-device-fk');
  assert.match(mariaOut.statements[0]!, /DROP FOREIGN KEY `2`,/);
  assert.equal(logs.length, 1);

  assert.throws(
    () =>
      adaptMysqlMigrationStatements(
        '019_web_pos_checkout.sql',
        original,
        'mariadb',
        '12.3.4-MariaDB-log',
        () => undefined,
        { ordersDeviceFkName: 'bad;drop' },
      ),
    /failed closed/,
  );
});
