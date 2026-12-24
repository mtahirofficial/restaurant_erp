import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { migrateMysql } from './migrate.js';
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

test('partial migration detection blocks unsafe replay and preserves existing schema objects', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-partial-'));
  await writeFile(
    path.join(directory, '001_core.sql'),
    'CREATE TABLE accounts(id INT); CREATE TRIGGER tr AFTER INSERT ON accounts FOR EACH ROW SET @x=1;',
  );
  let connectionRequested = false;
  const pool = {
    query: async (sql: string) => {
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
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith('SELECT version, name, checksum')) return [[], []];
      if (sql.startsWith('SELECT checksum,status,last_error'))
        return [attempt ? [{ ...attempt, last_error: 'trigger rejected' }] : [], []];
      if (sql.includes('information_schema.')) return [[], []];
      return [[], []];
    },
    getConnection: async () => {
      const connection = {
        query: async (sql: string, params?: unknown[]) => {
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
    await assert.rejects(migrateMysql(pool, directory), /automatic retry is blocked/);
    assert.equal(statements.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
