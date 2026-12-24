import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const MIGRATION = '018_purchasing_event_producers_v2.sql';
const TARGET_RELATIVE = path.join('apps', 'api', 'data', 'restaurant.db');
const BACKUP_RELATIVE = path.join(
  'apps',
  'api',
  'data',
  'backups',
  'restaurant.db.before-018-recovery-20261212.bak',
);
const APPROVED = {
  targetSha256: '129308E3D08DA8354E34BB1D8EF93903DB4B1E7F2767C1D3436ACD730B517135',
  backupSha256: '129308E3D08DA8354E34BB1D8EF93903DB4B1E7F2767C1D3436ACD730B517135',
  storedChecksum: '62a35414eb3bad5d44f726460c9b47390b6ed531717f4ed638e3dc31f6829a09',
  migrationSha256: 'D5CB632B15AEEF6774E52883C37136CA03589723ED35601DAA266251358157F8',
  triggerSha256: {
    supplier_payment_created_result_v2:
      '6bb50ca3981ce3982015c7e04029de639a302e34fbbba7adfb41b417f52b0a26',
    supplier_return_finalized_result_v2:
      'f25c575cbdfa23dff852ecd7ee9108cc92ec367b8edd1900c115f4ff37e74f79',
    validate_supplier_return_v2_scope:
      '876fd315c94f7cb857a01e7c7836f3723c7294068d4e44567d4e6252cd278317',
  },
} as const;

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const normalizedTrigger = (value: string) => value.trim().replace(/;\s*$/, '');
const normalize = (value: string) => value.toLowerCase();
const expectedTriggerNames = Object.keys(APPROVED.triggerSha256);
const projectRoot = () => path.resolve(process.cwd(), '..', '..');

function readTriggerDefinitions(sql: string): Map<string, string> {
  const definitions = new Map<string, string>();
  const starts = [...sql.matchAll(/CREATE\s+TRIGGER\s+([\w]+)/gi)];
  for (const start of starts) {
    const startIndex = start.index!;
    const beginIndex = sql.slice(startIndex).search(/\bBEGIN\b/i) + startIndex;
    if (beginIndex < startIndex) throw new Error(`Malformed trigger ${start[1]}`);
    const tokens = /\b(BEGIN|CASE|END)\b/gi;
    tokens.lastIndex = beginIndex;
    let depth = 0;
    let endIndex = -1;
    for (let token = tokens.exec(sql); token; token = tokens.exec(sql)) {
      const word = token[1]!.toUpperCase();
      if (word === 'BEGIN' || word === 'CASE') depth++;
      else if (--depth === 0) {
        endIndex = tokens.lastIndex;
        break;
      }
    }
    if (endIndex < 0) throw new Error(`Could not parse complete trigger ${start[1]}`);
    while (/\s/.test(sql[endIndex] ?? '')) endIndex++;
    if (sql[endIndex] !== ';') throw new Error(`Trigger ${start[1]} has no terminating semicolon`);
    definitions.set(start[1]!.toLowerCase(), sql.slice(startIndex, endIndex + 1).trim());
  }
  return definitions;
}

function scalar(db: DatabaseSync, sql: string): string | number | bigint | null {
  const row = db.prepare(sql).get() as Record<string, string | number | bigint | null> | undefined;
  return row ? (Object.values(row)[0] ?? null) : null;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?")
    .get(name) as { n: number };
  return row.n === 1;
}

function verifyDatabase(
  db: DatabaseSync,
  expectedStoredChecksum: string,
  allowedTriggerHashes: Record<string, string>,
) {
  if (scalar(db, 'PRAGMA integrity_check') !== 'ok')
    throw new Error('Database integrity_check failed');
  if ((db.prepare('PRAGMA foreign_key_check').all() as unknown[]).length) {
    throw new Error('Database foreign_key_check reported violations');
  }
  if (!tableExists(db, 'schema_migrations')) throw new Error('schema_migrations is missing');
  for (const table of ['supplier_write_snapshots', 'supplier_return_operation_snapshots']) {
    if (!tableExists(db, table))
      throw new Error(`Expected migration 018 table is missing: ${table}`);
  }
  const history = db.prepare("SELECT checksum FROM schema_migrations WHERE version='018'").get() as
    { checksum: string } | undefined;
  if (!history || history.checksum !== expectedStoredChecksum) {
    throw new Error('Migration 018 history does not match the reviewed checksum');
  }
  const triggers = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as {
    name: string;
    sql: string;
  }[];
  const byName = new Map(triggers.map((trigger) => [trigger.name, trigger.sql]));
  for (const [name, expected] of Object.entries(allowedTriggerHashes)) {
    const actual = byName.get(name);
    if (!actual) throw new Error(`Expected migration 018 trigger is missing: ${name}`);
    if (sha(normalizedTrigger(actual)) !== expected)
      throw new Error(`Unrecognized definition for trigger ${name}`);
  }
  for (const name of [
    'snapshot_supplier_write',
    'cleanup_supplier_write_snapshot',
    'snapshot_supplier_return_operation',
    'cleanup_supplier_return_snapshot',
    'supplier_saved_result_v2',
    'purchase_order_created_result_v2',
    'purchase_order_approved_result_v2',
  ]) {
    if (!byName.has(name)) throw new Error(`Expected migration 018 trigger is missing: ${name}`);
  }
}

function verifyUnchanged018Triggers(db: DatabaseSync, definitions: Map<string, string>) {
  const unchanged = [
    'snapshot_supplier_write',
    'cleanup_supplier_write_snapshot',
    'snapshot_supplier_return_operation',
    'cleanup_supplier_return_snapshot',
    'supplier_saved_result_v2',
    'purchase_order_created_result_v2',
    'purchase_order_approved_result_v2',
  ];
  for (const name of unchanged) {
    const expected = definitions.get(name);
    const actual = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
      .get(name) as { sql: string } | undefined;
    if (!expected || !actual || normalizedTrigger(actual.sql) !== normalizedTrigger(expected)) {
      throw new Error(`Migration 018 trigger differs from the reviewed source: ${name}`);
    }
  }
}

export interface RecoveryPolicy {
  targetPath: string;
  backupPath: string;
  targetSha256: string;
  backupSha256: string;
  storedChecksum: string;
  migrationSha256: string;
  triggerSha256: Record<string, string>;
}

export async function recover018(
  targetPath: string,
  backupPath: string,
  mode: 'dry-run' | 'apply',
  policy: RecoveryPolicy = {
    targetPath: path.resolve(projectRoot(), TARGET_RELATIVE),
    backupPath: path.resolve(projectRoot(), BACKUP_RELATIVE),
    ...APPROVED,
  },
): Promise<void> {
  const target = path.resolve(targetPath);
  const backup = path.resolve(backupPath);
  if (target !== path.resolve(policy.targetPath))
    throw new Error('Refusing unapproved database path');
  if (backup !== path.resolve(policy.backupPath))
    throw new Error('Refusing unapproved backup path');
  if (target === backup) throw new Error('Database and backup paths must differ');
  if (target.endsWith('-wal') || target.endsWith('-shm')) throw new Error('Invalid database path');
  const migrationPath = path.join(projectRoot(), 'database', 'sqlite', 'migrations', MIGRATION);
  const migration = readFileSync(migrationPath, 'utf8');
  if (normalize(sha(migration)) !== normalize(policy.migrationSha256)) {
    throw new Error('Migration file does not match the reviewed recovery fingerprint');
  }
  if (normalize(sha(readFileSync(backup))) !== normalize(policy.backupSha256)) {
    throw new Error('Backup checksum does not match the reviewed fingerprint');
  }
  if (normalize(sha(readFileSync(target))) !== normalize(policy.targetSha256)) {
    throw new Error('Database checksum does not match the reviewed fingerprint');
  }
  if (statSync(target).size === 0) throw new Error('Database file is empty');
  if (
    ['-wal', '-shm'].some((suffix) => {
      try {
        statSync(target + suffix);
        return true;
      } catch {
        return false;
      }
    })
  )
    throw new Error('SQLite WAL/SHM sidecar exists; refusing recovery');

  const backupDb = new DatabaseSync(backup, { readOnly: true });
  try {
    if (scalar(backupDb, 'PRAGMA integrity_check') !== 'ok')
      throw new Error('Backup integrity_check failed');
    if ((backupDb.prepare('PRAGMA foreign_key_check').all() as unknown[]).length) {
      throw new Error('Backup foreign_key_check reported violations');
    }
    verifyDatabase(backupDb, policy.storedChecksum, policy.triggerSha256);
  } finally {
    backupDb.close();
  }

  const definitions = readTriggerDefinitions(migration);
  const replacementSql = expectedTriggerNames.map((name) => {
    const definition = definitions.get(name);
    if (!definition) throw new Error(`Migration file is missing trigger ${name}`);
    return definition;
  });
  const db = new DatabaseSync(target, { timeout: 250 });
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE');
    if (normalize(sha(readFileSync(target))) !== normalize(policy.targetSha256)) {
      throw new Error('Database changed while acquiring the exclusive lock');
    }
    verifyDatabase(db, policy.storedChecksum, policy.triggerSha256);
    verifyUnchanged018Triggers(db, definitions);
    if (tableExists(db, 'migration_recovery_history')) {
      const existing = scalar(
        db,
        "SELECT count(*) FROM migration_recovery_history WHERE migration_version='018'",
      );
      if (existing)
        throw new Error('Migration 018 recovery record already exists; no changes made');
    }
    if (mode === 'dry-run') {
      db.exec('ROLLBACK');
      console.log(
        'Dry run passed: target, backup, migration history, and trigger fingerprints verified. No changes made.',
      );
      return;
    }
    db.exec(`CREATE TABLE IF NOT EXISTS migration_recovery_history (
      id TEXT PRIMARY KEY, migration_version TEXT NOT NULL UNIQUE,
      applied_checksum TEXT NOT NULL, current_file_checksum TEXT NOT NULL,
      database_path TEXT NOT NULL, database_sha256_before TEXT NOT NULL,
      backup_path TEXT NOT NULL, backup_sha256 TEXT NOT NULL,
      repaired_objects_json TEXT NOT NULL, recovered_at TEXT NOT NULL,
      recovery_tool TEXT NOT NULL
    )`);
    for (const name of expectedTriggerNames) db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
    for (const sql of replacementSql) db.exec(sql);
    verifyDatabase(
      db,
      policy.storedChecksum,
      Object.fromEntries(
        replacementSql.map((sql, index) => [
          expectedTriggerNames[index]!,
          sha(normalizedTrigger(sql)),
        ]),
      ),
    );
    verifyUnchanged018Triggers(db, definitions);
    const currentFileChecksum = sha(migration);
    const repairedTriggerRows = db
      .prepare(
        `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN (${expectedTriggerNames.map(() => '?').join(',')})`,
      )
      .all(...expectedTriggerNames) as { name: string; sql: string }[];
    const repairedTriggerHashes = Object.fromEntries(
      repairedTriggerRows.map((row) => [row.name, sha(normalizedTrigger(row.sql))]),
    );
    db.prepare(
      `INSERT INTO migration_recovery_history
      (id,migration_version,applied_checksum,current_file_checksum,database_path,database_sha256_before,
       backup_path,backup_sha256,repaired_objects_json,recovered_at,recovery_tool)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      '018',
      policy.storedChecksum,
      currentFileChecksum,
      target,
      policy.targetSha256,
      backup,
      policy.backupSha256,
      JSON.stringify(repairedTriggerHashes),
      new Date().toISOString(),
      'sqlite-018-controlled-recovery/1',
    );
    db.exec('COMMIT');
    console.log(
      'Recovery applied: only the three reviewed purchasing triggers were replaced; migration history checksum was preserved.',
    );
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already have rolled back */
    }
    throw error;
  } finally {
    db.close();
  }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/recover-018.ts')) {
  const args = process.argv.slice(2);
  const mode = args[0];
  const target = args[1];
  const backup = args[2];
  if ((mode !== '--dry-run' && mode !== '--apply') || !target || !backup) {
    console.error(
      'Usage: pnpm --filter @restaurant/api db:sqlite:recover:018 -- --dry-run <absolute-db-path> <absolute-backup-path>',
    );
    process.exitCode = 2;
  } else {
    recover018(target, backup, mode === '--apply' ? 'apply' : 'dry-run').catch((error: unknown) => {
      console.error('SQLite 018 recovery refused or failed:', error);
      process.exitCode = 1;
    });
  }
}
