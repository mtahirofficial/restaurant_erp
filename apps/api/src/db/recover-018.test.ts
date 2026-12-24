import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import initSqlJs from 'sql.js';
import { openSqliteDatabase } from './sqlite.js';
import { migrateSqlite, sqliteStatus } from './migrate.js';
import { recover018, type RecoveryPolicy } from './recover-018.js';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const root = path.resolve(process.cwd(), '..', '..');
const migrationPath = path.join(
  root,
  'database/sqlite/migrations/018_purchasing_event_producers_v2.sql',
);
const migrationSql = await readFile(migrationPath, 'utf8');
const migrationHash = sha(migrationSql);
const migrationsDirectory = fileURLToPath(
  new URL('../../../../database/sqlite/migrations/', import.meta.url),
);
let tempRoot: string;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'restaurant-recovery-018-'));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

async function fixture(label: string) {
  const target = path.join(tempRoot, `${label}.db`);
  const backup = path.join(tempRoot, `${label}.bak`);
  const SQL = await initSqlJs();
  const fixtureDb = new SQL.Database();
  migrateSqlite(fixtureDb, migrationsDirectory);
  fixtureDb.run("UPDATE schema_migrations SET checksum='stored-018-checksum' WHERE version='018'");
  for (const name of [
    'supplier_payment_created_result_v2',
    'supplier_return_finalized_result_v2',
    'validate_supplier_return_v2_scope',
  ]) {
    fixtureDb.run(`DROP TRIGGER ${name}`);
    fixtureDb.run(`CREATE TRIGGER ${name} AFTER INSERT ON sync_outbox BEGIN SELECT 1; END`);
  }
  await writeFile(target, Buffer.from(fixtureDb.export()));
  fixtureDb.close();
  const inspect = new DatabaseSync(target, { readOnly: true });
  const oldHashes = Object.fromEntries(
    (
      inspect.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as {
        name: string;
        sql: string;
      }[]
    ).map(({ name, sql }) => [name, sha(sql.trim())]),
  );
  const oldPaymentSql = (
    inspect
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='supplier_payment_created_result_v2'",
      )
      .get() as { sql: string }
  ).sql;
  inspect.close();
  await copyFile(target, backup);
  const bytes = await readFile(target);
  const policy: RecoveryPolicy = {
    targetPath: target,
    backupPath: backup,
    targetSha256: sha(bytes),
    backupSha256: sha(await readFile(backup)),
    storedChecksum: 'stored-018-checksum',
    migrationSha256: migrationHash,
    triggerSha256: {
      supplier_payment_created_result_v2: oldHashes.supplier_payment_created_result_v2!,
      supplier_return_finalized_result_v2: oldHashes.supplier_return_finalized_result_v2!,
      validate_supplier_return_v2_scope: oldHashes.validate_supplier_return_v2_scope!,
    },
  };
  return { target, backup, policy, originalHash: sha(bytes), oldPaymentSql };
}

test('dry run verifies and leaves database bytes unchanged', async () => {
  const f = await fixture('dry-run');
  await recover018(f.target, f.backup, 'dry-run', f.policy);
  assert.equal(sha(await readFile(f.target)), f.originalHash);
});

test('apply preserves migration history and records an auditable recovery accepted by status', async () => {
  const f = await fixture('apply');
  await recover018(f.target, f.backup, 'apply', f.policy);
  const native = new DatabaseSync(f.target, { readOnly: true });
  try {
    assert.equal(
      native.prepare("SELECT checksum FROM schema_migrations WHERE version='018'").get()?.checksum,
      f.policy.storedChecksum,
    );
    assert.equal(
      native
        .prepare(
          "SELECT count(*) AS n FROM migration_recovery_history WHERE migration_version='018'",
        )
        .get()?.n,
      1,
    );
  } finally {
    native.close();
  }
  const opened = await openSqliteDatabase(f.target);
  try {
    assert.ok(
      sqliteStatus(opened.db, path.join(root, 'database/sqlite/migrations'), f.target).some(
        (r) => r.version === '018',
      ),
    );
  } finally {
    opened.close();
  }
});

test('rejects mismatched backup and leaves target unchanged', async () => {
  const f = await fixture('bad-backup');
  await writeFile(f.backup, 'not the reviewed backup');
  await assert.rejects(recover018(f.target, f.backup, 'apply', f.policy), /Backup checksum/);
  assert.equal(sha(await readFile(f.target)), f.originalHash);
});

test('recovery transaction rolls back when metadata table is incompatible', async () => {
  const f = await fixture('rollback');
  const db = new DatabaseSync(f.target);
  db.exec('CREATE TABLE migration_recovery_history(migration_version TEXT)');
  db.close();
  await copyFile(f.target, f.backup);
  const bytes = await readFile(f.target);
  const policy = { ...f.policy, targetSha256: sha(bytes), backupSha256: sha(bytes) };
  await assert.rejects(
    recover018(f.target, f.backup, 'apply', policy),
    /already exists|no such column|has no column/,
  );
  const check = new DatabaseSync(f.target, { readOnly: true });
  try {
    assert.equal(
      check
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='supplier_payment_created_result_v2'",
        )
        .get()?.sql,
      f.oldPaymentSql,
    );
    assert.equal(
      check
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
        )
        .get()?.n,
      1,
    );
  } finally {
    check.close();
  }
});
