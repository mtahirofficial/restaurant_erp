import 'dotenv/config';
import path from 'node:path';
import { closeMysqlPool, getMysqlPool } from './mysql.js';
import { migrateMysql, migrateSqlite, mysqlStatus, sqliteStatus } from './migrate.js';
import { openSqliteDatabase } from './sqlite.js';

const [engine, action] = process.argv.slice(2);
const root = path.resolve(process.cwd(), '../..');
const migrations = path.join(
  root,
  'database',
  engine === 'mysql' ? 'mysql' : 'sqlite',
  'migrations',
);

try {
  if (
    !['mysql', 'sqlite'].includes(engine ?? '') ||
    !['migrate', 'status', 'check'].includes(action ?? '')
  ) {
    throw new Error('Usage: pnpm db:<mysql|sqlite>:<migrate|status|check>');
  }
  if (engine === 'mysql') {
    const pool = getMysqlPool();
    try {
      await pool.query('SELECT 1');
      if (action === 'migrate') await migrateMysql(pool, migrations);
      if (action === 'status') {
        try {
          console.table(await mysqlStatus(pool, migrations));
        } catch (error) {
          if ((error as { code?: string }).code !== 'ER_NO_SUCH_TABLE') throw error;
          console.log('No MySQL migrations have been applied');
        }
      }
      console.log('MySQL connection is healthy');
    } finally {
      await closeMysqlPool();
    }
  } else {
    const sqlite = await openSqliteDatabase();
    try {
      sqlite.db.exec('SELECT 1');
      if (action === 'migrate') migrateSqlite(sqlite.db, migrations, sqlite.filename);
      if (action === 'status') console.table(sqliteStatus(sqlite.db, migrations, sqlite.filename));
      console.log('SQLite connection is healthy');
    } finally {
      await sqlite.flush();
      sqlite.close();
    }
  }
} catch (error) {
  console.error(`Database ${action ?? 'command'} failed:`, error);
  process.exitCode = 1;
} finally {
  await closeMysqlPool();
}
