import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import {
  listWebKitchenPrintHistory,
  mapWebKitchenPrintError,
  recordWebKitchenPrintAttempt,
  requestWebKitchenPrint,
  resolveKitchenRestaurantName,
  WebKitchenPrintError,
  type WebKitchenPrintScope,
} from './web-kitchen-print.js';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const org = id(1),
  branch = id(2),
  otherBranch = id(3),
  user = id(4),
  orderId = id(10),
  item1 = id(11),
  item2 = id(12),
  tableId = id(13),
  modId = id(14);

function fixture(
  options: {
    nullablePrinterDevice?: boolean;
    withBranchPrinter?: boolean;
    withSyncTables?: boolean;
    organizationName?: string;
    systemBusinessName?: string | null;
    branchBusinessName?: string | null;
  } = {},
) {
  const nullablePrinterDevice = options.nullablePrinterDevice ?? true;
  const withSyncTables = options.withSyncTables ?? false;
  const organizationName = options.organizationName ?? 'IBRAHIM AND MUAAZ';
  const systemBusinessName =
    options.systemBusinessName === undefined ? 'Test Kitchen' : options.systemBusinessName;
  const branchBusinessName =
    options.branchBusinessName === undefined ? null : options.branchBusinessName;
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE organizations(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE branches(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,status TEXT);
    CREATE TABLE branch_settings(organization_id TEXT,branch_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE system_settings(organization_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE dining_tables(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,table_code TEXT,status TEXT);
    CREATE TABLE orders(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,device_id TEXT,order_number TEXT,
      order_type TEXT,status TEXT,dining_table_id TEXT);
    CREATE TABLE order_items(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,product_name_snapshot TEXT,
      variant_name_snapshot TEXT,quantity INTEGER,notes TEXT);
    CREATE TABLE order_item_modifiers(id TEXT PRIMARY KEY,organization_id TEXT,order_item_id TEXT,name_snapshot TEXT,created_at TEXT);
    CREATE TABLE printer_devices(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,device_id TEXT,
      name TEXT,connection_type TEXT,status TEXT,printer_role TEXT,paper_width_mm INTEGER,is_default INTEGER);
    CREATE TABLE kitchen_print_jobs(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,order_id TEXT,
      printer_device_id TEXT ${nullablePrinterDevice ? 'NULL' : 'NOT NULL'},printer_snapshot TEXT,status TEXT,payload TEXT,
      created_at TEXT,updated_at TEXT,order_item_id TEXT,idempotency_key TEXT,parent_job_id TEXT,created_by TEXT,
      device_id TEXT,attempt_count INTEGER DEFAULT 0,last_attempt_at TEXT,submitted_at TEXT,error_details TEXT);
    CREATE TABLE kitchen_print_attempts(id TEXT PRIMARY KEY,organization_id TEXT,kitchen_print_job_id TEXT,
      attempted_at TEXT,succeeded INTEGER,error_message TEXT,created_at TEXT,updated_at TEXT,attempt_number INTEGER,
      status TEXT,reprint_reason TEXT,attempted_by TEXT,device_id TEXT);
    CREATE TABLE audit_logs(id TEXT PRIMARY KEY,organization_id TEXT,actor_user_id TEXT,action TEXT,entity_type TEXT,
      entity_id TEXT,detail TEXT,occurred_at TEXT,created_at TEXT,updated_at TEXT);
  `);
  if (withSyncTables) {
    db.exec(`
      CREATE TABLE sync_change_feed_lock(id INTEGER PRIMARY KEY);
      INSERT INTO sync_change_feed_lock VALUES(1);
      CREATE TABLE sync_events(id TEXT PRIMARY KEY,organization_id TEXT,device_id TEXT,event_type TEXT,payload TEXT,
        occurred_at TEXT,created_at TEXT,updated_at TEXT,branch_id TEXT,aggregate_type TEXT,aggregate_id TEXT,
        sequence_no INTEGER,payload_version INTEGER,idempotency_key TEXT,payload_hash TEXT,actor_user_id TEXT,
        materialization_status TEXT,materialized_at TEXT);
      CREATE TABLE sync_applied_changes(organization_id TEXT,event_id TEXT,PRIMARY KEY(organization_id,event_id));
    `);
  }
  db.prepare('INSERT INTO organizations VALUES(?,?)').run(org, organizationName);
  db.prepare('INSERT INTO branches VALUES(?,?,?,?)').run(branch, org, 'Main Branch', 'active');
  db.prepare('INSERT INTO branches VALUES(?,?,?,?)').run(
    otherBranch,
    org,
    'Second Branch',
    'active',
  );
  if (systemBusinessName !== null) {
    db.prepare('INSERT INTO system_settings VALUES(?,?,?)').run(
      org,
      'business_name',
      systemBusinessName,
    );
  }
  if (branchBusinessName !== null) {
    db.prepare('INSERT INTO branch_settings VALUES(?,?,?,?)').run(
      org,
      branch,
      'business_name',
      branchBusinessName,
    );
  }
  db.prepare('INSERT INTO dining_tables VALUES(?,?,?,?,?)').run(
    tableId,
    org,
    branch,
    'T04',
    'active',
  );
  // Web-origin order (device_id is NULL) — no Desktop POS device registered or involved.
  db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(
    orderId,
    org,
    branch,
    null,
    'WEB-001',
    'dine_in',
    'draft',
    tableId,
  );
  db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?)').run(
    item1,
    org,
    orderId,
    'Zinger Burger',
    'Spicy',
    2,
    'No mayo',
  );
  db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?)').run(
    item2,
    org,
    orderId,
    'Fries',
    'Large',
    1,
    null,
  );
  db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?)').run(
    modId,
    org,
    item1,
    'Extra cheese',
    '2026-01-01T10:00:00.000Z',
  );
  if (options.withBranchPrinter) {
    db.prepare('INSERT INTO printer_devices VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      id(90),
      org,
      branch,
      null,
      'Web Kitchen',
      'os_dialog',
      'active',
      'kitchen',
      58,
      1,
    );
  }

  const runSql = (sql: string, args: unknown[] = []) => {
    if (/INFORMATION_SCHEMA\.TABLES/i.test(sql)) {
      return [
        withSyncTables
          ? [{ TABLE_NAME: 'sync_applied_changes' }, { TABLE_NAME: 'sync_change_feed_lock' }]
          : [],
        [],
      ];
    }
    if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
      if (/TABLE_NAME='sync_events'/i.test(sql)) {
        return [withSyncTables ? [{ IS_NULLABLE: 'YES' }] : [], []];
      }
      return [
        [
          {
            COLUMN_NAME: 'printer_device_id',
            IS_NULLABLE: nullablePrinterDevice ? 'YES' : 'NO',
          },
          {
            COLUMN_NAME: 'printer_snapshot',
            IS_NULLABLE: 'YES',
          },
        ],
        [],
      ];
    }
    const statement = sql
      .replace(/\s+FOR UPDATE\s*$/i, '')
      .replace(/^\s*INSERT\s+IGNORE\s+INTO\b/i, 'INSERT OR IGNORE INTO')
      .replace(
        /IF\(\?='submitted',\?,submitted_at\)/i,
        "CASE WHEN ?='submitted' THEN ? ELSE submitted_at END",
      );
    const values = args.map((value) =>
      value instanceof Date ? value.toISOString() : value,
    ) as Array<string | number | bigint | null | Uint8Array>;
    const prepared = db.prepare(statement);
    return /^\s*SELECT\b/i.test(statement)
      ? [prepared.all(...values), []]
      : [prepared.run(...values), []];
  };
  const connection = {
    async beginTransaction() {
      db.exec('BEGIN IMMEDIATE');
    },
    async commit() {
      db.exec('COMMIT');
    },
    async rollback() {
      db.exec('ROLLBACK');
    },
    release() {},
    async query(sql: string, args: unknown[] = []) {
      return runSql(sql, args);
    },
  };
  const pool = {
    async getConnection() {
      return connection;
    },
    async query(sql: string, args: unknown[] = []) {
      return runSql(sql, args);
    },
  } as unknown as Pool;
  return { db, pool };
}

const printerScope: WebKitchenPrintScope = {
  organizationId: org,
  branchId: branch,
  userId: user,
  permissions: ['printing.kitchen', 'printing.kitchen.reprint'],
};

const count = (db: DatabaseSync, table: string) =>
  Number(db.prepare('SELECT COUNT(*) n FROM ' + table).get()!.n);

test('web kitchen printing works independently without a Desktop device and records item history, modifiers, retries and reprints', async () => {
  const { db, pool } = fixture({ nullablePrinterDevice: true });
  try {
    const key = id(20);
    const first = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: key,
      paperWidthMm: 80,
    });
    assert.equal(first.historyRecorded, true);
    assert.equal(first.isReprint, false);
    assert.equal(first.ticket.productName, 'Zinger Burger');
    assert.equal(first.ticket.quantity, 2);
    assert.equal(first.ticket.notes, 'No mayo');
    assert.equal(first.ticket.tableCode, 'T04');
    assert.deepEqual(first.ticket.modifiers, [{ name: 'Extra cheese' }]);
    assert.equal(count(db, 'kitchen_print_jobs'), 1);

    // Idempotent retry returns the same job without duplicating rows.
    const retry = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: key,
      paperWidthMm: 80,
    });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.jobId, first.jobId);
    assert.equal(count(db, 'kitchen_print_jobs'), 1);

    // Record failed browser print submission, then successful attempt on the same job.
    const failed = await recordWebKitchenPrintAttempt(pool, printerScope, {
      jobId: first.jobId,
      status: 'failed',
      error: 'Browser print dialog blocked',
    });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attemptNumber, 1);
    assert.equal(failed.physicalOutputConfirmed, false);

    const submitted = await recordWebKitchenPrintAttempt(pool, printerScope, {
      jobId: first.jobId,
      status: 'submitted',
    });
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.attemptNumber, 2);

    // Item 2 stays independent and does not require reprint reason on its first print.
    const secondItemJob = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item2,
      idempotencyKey: id(21),
    });
    assert.equal(secondItemJob.isReprint, false);

    // Reprinting item 1 requires printing.kitchen.reprint AND a non-empty reason.
    await assert.rejects(
      requestWebKitchenPrint(
        pool,
        { ...printerScope, permissions: ['printing.kitchen'] },
        { orderId, itemId: item1, idempotencyKey: id(22), reprintReason: 'Lost ticket' },
      ),
      (err: unknown) => err instanceof WebKitchenPrintError && err.code === 'REPRINT_DENIED',
    );
    await assert.rejects(
      requestWebKitchenPrint(pool, printerScope, {
        orderId,
        itemId: item1,
        idempotencyKey: id(22),
      }),
      (err: unknown) =>
        err instanceof WebKitchenPrintError && err.code === 'KITCHEN_REPRINT_CONFIRM_REQUIRED',
    );
    const reprint = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(22),
      reprintReason: 'Ticket fell in water',
    });
    assert.equal(reprint.isReprint, true);
    const jobRow = db
      .prepare(
        'SELECT parent_job_id, device_id, printer_device_id FROM kitchen_print_jobs WHERE id=?',
      )
      .get(reprint.jobId)!;
    assert.equal(jobRow.parent_job_id, first.jobId);
    assert.equal(jobRow.device_id, null);
    assert.equal(jobRow.printer_device_id, null);

    const history = await listWebKitchenPrintHistory(pool, printerScope, orderId);
    assert.equal(history.jobs.length, 3);
    const item1First = history.jobs.find((job) => job.id === first.jobId)!;
    assert.equal(item1First.attempts.length, 2);
    assert.equal(item1First.attempts[0]?.status, 'submitted');
    assert.equal(item1First.attempts[1]?.errorMessage, 'Browser print dialog blocked');
    const item1Reprint = history.jobs.find((job) => job.id === reprint.jobId)!;
    assert.equal(item1Reprint.reprint_reason, 'Ticket fell in water');
  } finally {
    db.close();
  }
});

test('unauthorized users and cross-branch requests cannot print kitchen tickets', async () => {
  const { db, pool } = fixture();
  try {
    await assert.rejects(
      requestWebKitchenPrint(
        pool,
        { ...printerScope, permissions: ['pos.order.create'] },
        { orderId, itemId: item1 },
      ),
      (err: unknown) => err instanceof WebKitchenPrintError && err.code === 'FORBIDDEN',
    );
    await assert.rejects(
      requestWebKitchenPrint(
        pool,
        { ...printerScope, branchId: otherBranch },
        { orderId, itemId: item1 },
      ),
      (err: unknown) => err instanceof WebKitchenPrintError && err.code === 'ORDER_ITEM_NOT_FOUND',
    );
    assert.equal(count(db, 'kitchen_print_jobs'), 0);
  } finally {
    db.close();
  }
});

test('pre-020 schema without a branch printer returns ticket with explicit warning and no fake printer device', async () => {
  const { db, pool } = fixture({ nullablePrinterDevice: false, withBranchPrinter: false });
  try {
    const result = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(30),
    });
    assert.equal(result.historyRecorded, false);
    assert.equal(result.jobId, null);
    assert.match(result.warning ?? '', /pre-020/);
    assert.equal(result.ticket.productName, 'Zinger Burger');
    assert.equal(count(db, 'printer_devices'), 0);
    assert.equal(count(db, 'kitchen_print_jobs'), 0);
    assert.equal(count(db, 'audit_logs'), 1);
  } finally {
    db.close();
  }
});

test('incomplete Delivery and Takeaway orders support Web kitchen print, retry and reprint with zero side effects', async () => {
  const { db, pool } = fixture({ nullablePrinterDevice: true });
  try {
    db.exec(`
      CREATE TABLE inventory_balances(id TEXT PRIMARY KEY, quantity TEXT);
      CREATE TABLE order_payments(id TEXT PRIMARY KEY, order_id TEXT);
      CREATE TABLE customer_invoices(id TEXT PRIMARY KEY, order_id TEXT);
      CREATE TABLE delivery_details(id TEXT PRIMARY KEY, order_id TEXT);
    `);
    db.prepare('INSERT INTO inventory_balances VALUES(?,?)').run('bal-1', '10.000000');

    const deliveryOrderId = id(50);
    const deliveryItemId = id(51);
    const takeawayOrderId = id(52);
    const takeawayItemId = id(53);
    db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(
      deliveryOrderId,
      org,
      branch,
      null,
      'WEB-DEL-1',
      'delivery',
      'draft',
      null,
    );
    db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?)').run(
      deliveryItemId,
      org,
      deliveryOrderId,
      'Chicken Karahi',
      'Full',
      3,
      'Extra ginger',
    );
    db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?)').run(
      id(54),
      org,
      deliveryItemId,
      'Less oil',
      '2026-01-01T10:00:00.000Z',
    );
    db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(
      takeawayOrderId,
      org,
      branch,
      null,
      'WEB-TK-1',
      'takeaway',
      'draft',
      null,
    );
    db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?)').run(
      takeawayItemId,
      org,
      takeawayOrderId,
      'Naan',
      'Roghni',
      4,
      'Well done',
    );

    // 1. Initial print on incomplete Delivery order succeeds with no Desktop device.
    const first = await requestWebKitchenPrint(pool, printerScope, {
      orderId: deliveryOrderId,
      itemId: deliveryItemId,
      idempotencyKey: id(55),
      paperWidthMm: 80,
    });
    assert.equal(first.ticket.orderType, 'delivery');
    assert.equal(first.ticket.quantity, 3);
    assert.equal(first.ticket.notes, 'Extra ginger');
    assert.deepEqual(first.ticket.modifiers, [{ name: 'Less oil' }]);

    // 2. Failed attempt + retry on the same job work without delivery details.
    await recordWebKitchenPrintAttempt(pool, printerScope, {
      jobId: first.jobId,
      status: 'failed',
      error: 'Popup blocked',
    });
    const retrySameJob = await recordWebKitchenPrintAttempt(pool, printerScope, {
      jobId: first.jobId,
      status: 'submitted',
    });
    assert.equal(retrySameJob.attemptNumber, 2);

    // 3. Reprint with reason works without delivery details.
    const reprint = await requestWebKitchenPrint(pool, printerScope, {
      orderId: deliveryOrderId,
      itemId: deliveryItemId,
      idempotencyKey: id(56),
      reprintReason: 'Rider copy',
    });
    assert.equal(reprint.isReprint, true);

    // 4. Takeaway order prints cleanly without customer/table/delivery details.
    const tkPrint = await requestWebKitchenPrint(pool, printerScope, {
      orderId: takeawayOrderId,
      itemId: takeawayItemId,
      idempotencyKey: id(57),
    });
    assert.equal(tkPrint.ticket.orderType, 'takeaway');
    assert.equal(tkPrint.ticket.tableCode, null);

    // 5. Kitchen printing never alters inventory, payments, invoices, delivery_details or order status.
    assert.equal(
      String(
        db.prepare('SELECT quantity FROM inventory_balances WHERE id=?').get('bal-1')!.quantity,
      ),
      '10.000000',
    );
    assert.equal(count(db, 'order_payments'), 0);
    assert.equal(count(db, 'customer_invoices'), 0);
    assert.equal(count(db, 'delivery_details'), 0);
    assert.equal(
      String(db.prepare('SELECT status FROM orders WHERE id=?').get(deliveryOrderId)!.status),
      'draft',
    );
  } finally {
    db.close();
  }
});

test('multiple web kitchen prints and reprints succeed with migration 024 sync publishing enabled and no branch printer', async () => {
  const { db, pool } = fixture({
    nullablePrinterDevice: true,
    withSyncTables: true,
    systemBusinessName: null,
  });
  try {
    // First print publishes printer.configured once alongside printing.kitchen.queued.
    const first = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(60),
      paperWidthMm: 80,
    });
    assert.equal(first.ticket.restaurantName, 'IBRAHIM AND MUAAZ');
    await recordWebKitchenPrintAttempt(pool, printerScope, {
      jobId: first.jobId,
      status: 'submitted',
    });

    // Second print on another item with a different paper width must NOT collide on printer.configured.
    const second = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item2,
      idempotencyKey: id(61),
      paperWidthMm: 58,
    });
    assert.equal(second.ticket.restaurantName, 'IBRAHIM AND MUAAZ');
    assert.equal(second.ticket.paperWidthMm, 58);

    // Reprint of first item with reason must also succeed without throwing sync identity collision.
    const reprint = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(62),
      reprintReason: 'Ticket lost',
      paperWidthMm: 80,
    });
    assert.equal(reprint.isReprint, true);
    assert.equal(reprint.ticket.restaurantName, 'IBRAHIM AND MUAAZ');

    assert.equal(
      Number(
        db
          .prepare("SELECT COUNT(*) n FROM sync_events WHERE event_type='printer.configured'")
          .get()!.n,
      ),
      1,
    );
    assert.equal(
      Number(
        db
          .prepare("SELECT COUNT(*) n FROM sync_events WHERE event_type='printing.kitchen.queued'")
          .get()!.n,
      ),
      3,
    );
    assert.equal(
      Number(
        db
          .prepare(
            "SELECT COUNT(*) n FROM sync_events WHERE event_type='printing.kitchen.submitted'",
          )
          .get()!.n,
      ),
      1,
    );
  } finally {
    db.close();
  }
});

test('web kitchen print preserves a pre-existing browser printer.configured sync event with different occurredAt/auditId', async () => {
  const { db, pool } = fixture({
    nullablePrinterDevice: true,
    withSyncTables: true,
    systemBusinessName: null,
  });
  try {
    // Seed a legacy-shaped printer.configured row matching the live restaurant_erp condition.
    const first = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(70),
      paperWidthMm: 80,
    });
    assert.ok(first.jobId);
    db.prepare(
      "UPDATE sync_events SET occurred_at=?, payload_hash=? WHERE event_type='printer.configured'",
    ).run(
      '2026-12-01T00:00:00.000Z',
      '0000000000000000000000000000000000000000000000000000000000000000',
    );
    const second = await requestWebKitchenPrint(pool, printerScope, {
      orderId,
      itemId: item2,
      idempotencyKey: id(71),
      paperWidthMm: 80,
    });
    assert.ok(second.jobId);
    const row = db
      .prepare("SELECT payload_hash FROM sync_events WHERE event_type='printer.configured'")
      .get() as { payload_hash: string };
    assert.equal(
      row.payload_hash,
      '0000000000000000000000000000000000000000000000000000000000000000',
    );
  } finally {
    db.close();
  }
});

test('web kitchen print resolves restaurant name from settings or organizations.name and logs fallback when missing', async () => {
  const fromBranch = fixture({
    organizationName: 'IBRAHIM AND MUAAZ',
    systemBusinessName: 'System Name',
    branchBusinessName: 'Branch Name',
  });
  try {
    const result = await requestWebKitchenPrint(fromBranch.pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(80),
    });
    assert.equal(result.ticket.restaurantName, 'Branch Name');
  } finally {
    fromBranch.db.close();
  }

  const blankSettings = fixture({
    organizationName: 'IBRAHIM AND MUAAZ',
    systemBusinessName: '   ',
    branchBusinessName: '',
  });
  try {
    const result = await requestWebKitchenPrint(blankSettings.pool, printerScope, {
      orderId,
      itemId: item1,
      idempotencyKey: id(81),
    });
    assert.equal(result.ticket.restaurantName, 'IBRAHIM AND MUAAZ');
  } finally {
    blankSettings.db.close();
  }

  const warnings: Array<{ message: string; detail: Record<string, string> }> = [];
  assert.equal(
    resolveKitchenRestaurantName(
      { restaurant_name: '   ', branch_name: 'Main Branch' },
      { organizationId: org, branchId: branch, orderId },
      (message, detail) => warnings.push({ message, detail }),
    ),
    'Main Branch',
  );
  assert.equal(warnings.length, 1);
  assert.equal(
    resolveKitchenRestaurantName(
      { restaurant_name: null, branch_name: '' },
      { organizationId: org, branchId: branch, orderId },
      (message, detail) => warnings.push({ message, detail }),
    ),
    'Unnamed Restaurant',
  );
  assert.equal(warnings.length, 2);
});

test('mapWebKitchenPrintError returns actionable non-sensitive errors for sync and DB failures', () => {
  const domain = mapWebKitchenPrintError(
    new WebKitchenPrintError(409, 'KITCHEN_REPRINT_CONFIRM_REQUIRED', 'Enter reprint reason.'),
  );
  assert.equal(domain.status, 409);
  assert.equal(domain.code, 'KITCHEN_REPRINT_CONFIRM_REQUIRED');

  const syncConflict = mapWebKitchenPrintError(
    new Error('Web sync event identity abc reused with different payload'),
  );
  assert.equal(syncConflict.status, 409);
  assert.equal(syncConflict.code, 'PRINT_SYNC_ERROR');
  assert.doesNotMatch(syncConflict.message, /SELECT|password|abc/i);

  const dup = mapWebKitchenPrintError(
    Object.assign(new Error('SQL dup secret'), { code: 'ER_DUP_ENTRY' }),
  );
  assert.equal(dup.status, 409);
  assert.equal(dup.code, 'PRINT_CONFLICT');
  assert.doesNotMatch(dup.message, /secret/i);

  const fk = mapWebKitchenPrintError(
    Object.assign(new Error('fk leak'), { code: 'ER_NO_REFERENCED_ROW_2' }),
  );
  assert.equal(fk.status, 409);
  assert.equal(fk.code, 'PRINT_REFERENCE_MISSING');
  assert.doesNotMatch(fk.message, /fk leak/i);

  const schema = mapWebKitchenPrintError(
    Object.assign(new Error('bad col'), { code: 'ER_BAD_FIELD_ERROR' }),
  );
  assert.equal(schema.status, 503);
  assert.equal(schema.code, 'PRINT_SCHEMA_UNAVAILABLE');

  const unknown = mapWebKitchenPrintError(new Error('password=supersecret mysql crash'));
  assert.equal(unknown.status, 500);
  assert.equal(unknown.code, 'PRINT_FAILED');
  assert.doesNotMatch(unknown.message, /supersecret|mysql/i);
});
