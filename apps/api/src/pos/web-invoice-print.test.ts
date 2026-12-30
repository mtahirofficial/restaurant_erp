import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import {
  listWebInvoicePrintHistory,
  mapWebInvoicePrintError,
  recordWebInvoicePrintAttempt,
  requestWebInvoicePrint,
  WebInvoicePrintError,
  type WebInvoicePrintScope,
} from './web-invoice-print.js';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const org = id(1),
  branch = id(2),
  otherBranch = id(3),
  user = id(4),
  orderId = id(10),
  invoiceId = id(20);

function fixture(options: { nullableAttemptDevice?: boolean; withSyncTables?: boolean } = {}) {
  const nullableAttemptDevice = options.nullableAttemptDevice ?? true;
  const withSyncTables = options.withSyncTables ?? true;
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE branches(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,status TEXT);
    CREATE TABLE orders(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,order_number TEXT,status TEXT);
    CREATE TABLE customer_invoices(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,order_id TEXT,
      invoice_number TEXT,invoice_snapshot TEXT);
    CREATE TABLE printer_devices(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,device_id TEXT,
      name TEXT,connection_type TEXT,status TEXT,printer_role TEXT,paper_width_mm INTEGER,is_default INTEGER);
    CREATE TABLE invoice_print_jobs(id TEXT PRIMARY KEY,organization_id TEXT,invoice_id TEXT,
      printer_device_id TEXT NULL,printer_snapshot TEXT,status TEXT,attempts INTEGER DEFAULT 0,
      created_at TEXT,updated_at TEXT,idempotency_key TEXT,parent_job_id TEXT,created_by TEXT,
      device_id TEXT,invoice_number_snapshot TEXT,payload_snapshot TEXT,last_attempt_at TEXT,
      submitted_at TEXT,error_details TEXT);
    CREATE TABLE invoice_print_attempts(id TEXT PRIMARY KEY,organization_id TEXT,invoice_print_job_id TEXT,
      attempted_at TEXT,succeeded INTEGER,error_message TEXT,status TEXT,attempted_by TEXT,
      device_id TEXT ${nullableAttemptDevice ? 'NULL' : 'NOT NULL'},attempt_number INTEGER,
      reprint_reason TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE audit_logs(id TEXT PRIMARY KEY,organization_id TEXT,actor_user_id TEXT,action TEXT,
      entity_type TEXT,entity_id TEXT,detail TEXT,occurred_at TEXT,created_at TEXT,updated_at TEXT);
  `);
  if (withSyncTables) {
    db.exec(`
      CREATE TABLE sync_change_feed_lock(id INTEGER PRIMARY KEY);
      INSERT INTO sync_change_feed_lock VALUES(1);
      CREATE TABLE sync_events(id TEXT PRIMARY KEY,organization_id TEXT,device_id TEXT,event_type TEXT,
        payload TEXT,occurred_at TEXT,created_at TEXT,updated_at TEXT,branch_id TEXT,aggregate_type TEXT,
        aggregate_id TEXT,sequence_no INTEGER,payload_version INTEGER,idempotency_key TEXT,payload_hash TEXT,
        actor_user_id TEXT,materialization_status TEXT,materialized_at TEXT);
      CREATE TABLE sync_applied_changes(organization_id TEXT,event_id TEXT,PRIMARY KEY(organization_id,event_id));
    `);
  }
  db.prepare('INSERT INTO branches VALUES(?,?,?,?)').run(branch, org, 'Main Branch', 'active');
  db.prepare('INSERT INTO branches VALUES(?,?,?,?)').run(
    otherBranch,
    org,
    'Second Branch',
    'active',
  );
  db.prepare('INSERT INTO orders VALUES(?,?,?,?,?)').run(
    orderId,
    org,
    branch,
    'MAIN-001',
    'completed',
  );
  const snapshot = JSON.stringify({
    invoiceNumber: 'INV-0001',
    orderNumber: 'MAIN-001',
    restaurantName: 'Royal Kitchen',
    branchName: 'Main Branch',
    totalMinor: 120000,
    address: 'should-be-stripped-in-sync-payload',
    nested: { printerName: 'must-strip', token: 'must-strip' },
  });
  db.prepare('INSERT INTO customer_invoices VALUES(?,?,?,?,?,?)').run(
    invoiceId,
    org,
    branch,
    orderId,
    'INV-0001',
    snapshot,
  );

  const normalizeSql = (sql: string) =>
    sql.replaceAll(
      "IF(?='submitted',?,submitted_at)",
      "CASE WHEN ?='submitted' THEN ? ELSE submitted_at END",
    );

  const query = async (rawSql: string, args: unknown[] = []) => {
    const sql = normalizeSql(rawSql);
    if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
      if (/TABLE_NAME='invoice_print_jobs'/i.test(sql)) {
        return [
          [
            { COLUMN_NAME: 'printer_device_id', IS_NULLABLE: 'YES' },
            { COLUMN_NAME: 'printer_snapshot', IS_NULLABLE: 'YES' },
          ],
        ];
      }
      if (/TABLE_NAME='invoice_print_attempts'/i.test(sql)) {
        return [[{ IS_NULLABLE: nullableAttemptDevice ? 'YES' : 'NO' }]];
      }
      if (/TABLE_NAME='sync_events'/i.test(sql)) {
        return [[{ IS_NULLABLE: withSyncTables ? 'YES' : 'NO' }]];
      }
      return [[]];
    }
    if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) {
      return [
        withSyncTables
          ? [{ TABLE_NAME: 'sync_applied_changes' }, { TABLE_NAME: 'sync_change_feed_lock' }]
          : [],
      ];
    }
    if (/^SELECT id FROM sync_change_feed_lock/i.test(sql.trim())) {
      return [[{ id: 1 }]];
    }
    const sqliteSql = sql.replace(/\s+FOR UPDATE\b/gi, '');
    const bound = args.map((v) => (v instanceof Date ? v.toISOString() : v));
    if (/^\s*SELECT/i.test(sqliteSql)) {
      return [db.prepare(sqliteSql).all(...(bound as never[]))];
    }
    if (/^\s*INSERT IGNORE/i.test(sqliteSql)) {
      const converted = sqliteSql.replace(/INSERT IGNORE/i, 'INSERT OR IGNORE');
      const info = db.prepare(converted).run(...(bound as never[]));
      return [{ affectedRows: info.changes }];
    }
    const info = db.prepare(sqliteSql).run(...(bound as never[]));
    return [{ affectedRows: info.changes }];
  };

  const conn = {
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
    query,
  };
  const pool = {
    getConnection: async () => conn,
    query,
  } as unknown as Pool;
  return { db, pool };
}

const fullScope: WebInvoicePrintScope = {
  organizationId: org,
  branchId: branch,
  userId: user,
  permissions: ['printing.invoice', 'printing.invoice.reprint', 'printing.history.view'],
};

test('web invoice print records job, attempts, sanitized v2 sync events, and leaves invoice immutable', async () => {
  const { db, pool } = fixture();
  const idem = id(50);
  const first = await requestWebInvoicePrint(pool, fullScope, {
    invoiceId,
    idempotencyKey: idem,
    paperWidthMm: 80,
  });
  assert.equal(first.historyRecorded, true);
  assert.equal(first.isReprint, false);
  assert.equal(first.duplicate, false);
  assert.ok(first.jobId);

  // Duplicate retry returns same job ID without creating a second job or requiring reprint reason.
  const dup = await requestWebInvoicePrint(pool, fullScope, {
    invoiceId,
    idempotencyKey: idem,
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.jobId, first.jobId);

  // Failed attempt followed by submitted retry.
  const failed = await recordWebInvoicePrintAttempt(pool, fullScope, {
    jobId: first.jobId,
    status: 'failed',
    error: 'Popup blocked',
  });
  assert.equal(failed.attemptNumber, 1);
  assert.equal(failed.attemptRecorded, true);

  const submitted = await recordWebInvoicePrintAttempt(pool, fullScope, {
    jobId: first.jobId,
    status: 'submitted',
  });
  assert.equal(submitted.attemptNumber, 2);
  assert.equal(submitted.status, 'submitted');

  // Reprint without reason fails with 409, then succeeds with reason and parent job link.
  await assert.rejects(
    () => requestWebInvoicePrint(pool, fullScope, { invoiceId }),
    (err: unknown) =>
      err instanceof WebInvoicePrintError &&
      err.status === 409 &&
      err.code === 'INVOICE_REPRINT_CONFIRM_REQUIRED',
  );
  const reprint = await requestWebInvoicePrint(pool, fullScope, {
    invoiceId,
    reprintReason: 'Customer requested copy',
  });
  assert.equal(reprint.isReprint, true);
  assert.notEqual(reprint.jobId, first.jobId);

  const history = await listWebInvoicePrintHistory(pool, fullScope, invoiceId);
  assert.equal(history.jobs.length, 2);
  const origJob = history.jobs.find((j) => j.id === first.jobId)!;
  assert.equal(origJob.attempts.length, 2);
  assert.equal(origJob.attempts[0]!.status, 'submitted');
  assert.equal(origJob.attempts[1]!.errorMessage, 'Popup blocked');

  const events = db
    .prepare('SELECT event_type, payload FROM sync_events ORDER BY rowid')
    .all() as Array<{ event_type: string; payload: string }>;
  assert.deepEqual(
    events.map((e) => e.event_type),
    [
      'printer.configured',
      'printing.invoice.queued',
      'printing.invoice.failed',
      'printing.invoice.submitted',
      'printing.invoice.queued',
    ],
  );
  // Forbidden keys must be stripped before sync payload validation.
  for (const ev of events) {
    assert.ok(!ev.payload.includes('should-be-stripped-in-sync-payload'));
    assert.ok(!ev.payload.includes('must-strip'));
  }
  const invoiceRows = db.prepare('SELECT COUNT(*) cnt FROM customer_invoices').get() as {
    cnt: number;
  };
  assert.equal(invoiceRows.cnt, 1);
});

test('web invoice print enforces branch isolation and reprint permission', async () => {
  const { pool } = fixture();
  await assert.rejects(
    () => requestWebInvoicePrint(pool, { ...fullScope, branchId: otherBranch }, { invoiceId }),
    (err: unknown) =>
      err instanceof WebInvoicePrintError && err.status === 404 && err.code === 'INVOICE_NOT_FOUND',
  );
  await requestWebInvoicePrint(pool, fullScope, { invoiceId });
  await assert.rejects(
    () =>
      requestWebInvoicePrint(
        pool,
        { ...fullScope, permissions: ['printing.invoice'] },
        { invoiceId, reprintReason: 'Duplicate request' },
      ),
    (err: unknown) =>
      err instanceof WebInvoicePrintError && err.status === 403 && err.code === 'REPRINT_DENIED',
  );
});

test('web invoice print degrades safely when invoice_print_attempts.device_id is NOT NULL (pre-027)', async () => {
  const { db, pool } = fixture({ nullableAttemptDevice: false });
  const job = await requestWebInvoicePrint(pool, fullScope, { invoiceId });
  assert.equal(job.historyRecorded, true);
  assert.match(job.warning ?? '', /migration 027/i);
  const attempt = await recordWebInvoicePrintAttempt(pool, fullScope, {
    jobId: job.jobId,
    status: 'submitted',
  });
  assert.equal(attempt.attemptRecorded, false);
  assert.equal(attempt.status, 'submitted');
  const attemptCount = db.prepare('SELECT COUNT(*) cnt FROM invoice_print_attempts').get() as {
    cnt: number;
  };
  assert.equal(attemptCount.cnt, 0);
  const jobRow = db
    .prepare('SELECT status, attempts FROM invoice_print_jobs WHERE id=?')
    .get(job.jobId) as { status: string; attempts: number };
  assert.equal(jobRow.status, 'submitted');
  assert.equal(jobRow.attempts, 1);
});

test('mapWebInvoicePrintError maps driver codes cleanly without leaking SQL details', () => {
  const dup = mapWebInvoicePrintError({ code: 'ER_DUP_ENTRY', sqlMessage: 'secret' });
  assert.equal(dup.status, 409);
  assert.ok(!dup.message.includes('secret'));
  const schema = mapWebInvoicePrintError({ code: 'ER_NO_SUCH_TABLE' });
  assert.equal(schema.status, 503);
});
