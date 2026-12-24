import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

export async function openSqliteDatabase(
  filename = process.env.SQLITE_DATABASE_PATH ?? './data/restaurant.db',
) {
  const absolute = path.resolve(filename);
  await mkdir(path.dirname(absolute), { recursive: true });
  const SQL: SqlJsStatic = await initSqlJs({
    locateFile: (file) => require.resolve(`sql.js/dist/${file}`),
  });
  let db: Database;
  try {
    db = new SQL.Database(await readFile(absolute));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    db = new SQL.Database();
  }
  db.run('PRAGMA foreign_keys = ON');
  db.run('PRAGMA journal_mode = WAL');
  return {
    db,
    filename: absolute,
    async flush() {
      await writeFile(absolute, Buffer.from(db.export()));
    },
    close() {
      db.close();
    },
  };
}

export function sqliteAll<T extends object>(
  db: Database,
  sql: string,
  params: SqlValue[] = [],
): T[] {
  const statement = db.prepare(sql);
  try {
    statement.bind(params);
    const rows: T[] = [];
    while (statement.step()) rows.push(statement.getAsObject() as T);
    return rows;
  } finally {
    statement.free();
  }
}

export function sqliteGet<T extends object>(
  db: Database,
  sql: string,
  params: SqlValue[] = [],
): T | undefined {
  return sqliteAll<T>(db, sql, params)[0];
}

export function sqliteRun(db: Database, sql: string, params: SqlValue[] = []): number {
  db.run(sql, params);
  return db.getRowsModified();
}

export function sqliteTransaction<T>(db: Database, callback: () => T): T {
  db.run('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.run('COMMIT');
    return result;
  } catch (error) {
    db.run('ROLLBACK');
    throw error;
  }
}
