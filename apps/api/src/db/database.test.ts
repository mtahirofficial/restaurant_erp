import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import initSqlJs from 'sql.js';
import {
  currencyToMinorUnits,
  convertScaledQuantity,
  calculatePosTotals,
  addOrIncrementCartLine,
  formatScaledDecimal,
  parseScaledDecimal,
  updateCartLineQuantity,
  validatePosPayments,
  weightedAverageCost,
  buildKitchenTicketHtml,
  buildCustomerInvoiceHtml,
  submitPrint,
  sanitizePrintError,
} from '@restaurant/business-logic';
import { consumeSaleIngredients, receiveStock } from './inventory.js';
import { createRecordId } from './ids.js';
import { migrateSqlite, sqliteStatus } from './migrate.js';
import { sqliteAll } from './sqlite.js';
import { receiveStockTransfer, shipStockTransfer } from './transfers.js';
import { validateSyncPayloadContract } from '@restaurant/validation';
import { buildKitchenTicketPdf } from '../../../../apps/desktop/src/pos/ticket-pdf.js';
import { buildCustomerInvoicePdf } from '../../../../apps/desktop/src/pos/ticket-pdf.js';

const migrationsPath = fileURLToPath(
  new URL('../../../../database/sqlite/migrations/', import.meta.url),
);
const now = '2026-01-01T00:00:00.000Z';

test('SQLite sync migration separates upload receipt from cloud materialization', async () => {
  const db = await createDb();
  try {
    const outboxColumns = sqliteAll(db, 'PRAGMA table_info(sync_outbox)') as { name: string }[];
    const inboxColumns = sqliteAll(db, 'PRAGMA table_info(sync_inbox)') as { name: string }[];
    assert.ok(outboxColumns.some((column) => column.name === 'cloud_status'));
    assert.ok(outboxColumns.some((column) => column.name === 'cloud_applied_at'));
    assert.ok(inboxColumns.some((column) => column.name === 'processing_state'));
    assert.equal(
      sqliteAll(db, "SELECT name FROM sqlite_master WHERE name='provisioning_stage'").length,
      1,
    );
  } finally {
    db.close();
  }
});

async function createDb() {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  migrateSqlite(db, migrationsPath);
  return db;
}

function seedBase(db: Awaited<ReturnType<typeof createDb>>) {
  const org = createRecordId(),
    branch = createRecordId(),
    branch2 = createRecordId();
  const user = createRecordId(),
    device = createRecordId(),
    location = createRecordId();
  const unit = createRecordId(),
    ingredient = createRecordId(),
    ingredient2 = createRecordId(),
    product = createRecordId();
  const variant = createRecordId(),
    recipe = createRecordId(),
    order = createRecordId(),
    item = createRecordId();
  db.run('INSERT INTO organizations VALUES(?,?,?,?,?,?,?)', [
    org,
    'Test org',
    'TST',
    'PKR',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO branches VALUES(?,?,?,?,?,?,?,?)', [
    branch,
    org,
    'A',
    'Branch A',
    'Asia/Karachi',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO branches VALUES(?,?,?,?,?,?,?,?)', [
    branch2,
    org,
    'B',
    'Branch B',
    'Asia/Karachi',
    'active',
    now,
    now,
  ]);
  db.run(
    'INSERT INTO users(id,organization_id,email,display_name,password_hash,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [user, org, 'operator@example.test', 'Operator', null, 'active', now, now],
  );
  db.run('INSERT INTO devices VALUES(?,?,?,?,?,?,?,?,?,?)', [
    device,
    org,
    branch,
    'POS-01',
    'Till',
    'pos',
    null,
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    location,
    org,
    branch,
    'A-STOCK',
    'Branch A Stock',
    'branch',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO units VALUES(?,?,?,?,?,?,?)', [
    unit,
    org,
    'KG',
    'Kilogram',
    'mass',
    now,
    now,
  ]);
  db.run(
    'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [ingredient, org, 'RICE', 'Rice', unit, 1, now, now],
  );
  db.run(
    'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [ingredient2, org, 'FLOUR', 'Flour', unit, 1, now, now],
  );
  db.run('INSERT INTO inventory_balances VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    org,
    location,
    ingredient,
    0,
    now,
  ]);
  db.run('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,?,?)', [
    createRecordId(),
    org,
    location,
    ingredient,
    0,
    0,
    0,
    now,
  ]);
  db.run('INSERT INTO inventory_balances VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    org,
    location,
    ingredient2,
    0,
    now,
  ]);
  db.run('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,?,?)', [
    createRecordId(),
    org,
    location,
    ingredient2,
    0,
    0,
    0,
    now,
  ]);
  db.run('INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?)', [
    product,
    org,
    null,
    'RICE-BOWL',
    'Rice bowl',
    'prepared',
    1,
    now,
    now,
  ]);
  db.run('INSERT INTO product_variants VALUES(?,?,?,?,?,?,?,?,?)', [
    variant,
    org,
    product,
    'RICE-BOWL-1',
    'Regular',
    50000,
    1,
    now,
    now,
  ]);
  db.run(
    'INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [recipe, org, variant, 1, '1', now, now, now],
  );
  db.run('INSERT INTO recipe_items VALUES(?,?,?,?,?,?,?)', [
    createRecordId(),
    org,
    recipe,
    ingredient,
    400_000,
    now,
    now,
  ]);
  db.run('INSERT INTO recipe_items VALUES(?,?,?,?,?,?,?)', [
    createRecordId(),
    org,
    recipe,
    ingredient2,
    500_000,
    now,
    now,
  ]);
  db.run(
    `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,subtotal_minor,tax_minor,total_minor,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,'takeaway','draft',50000,0,50000,?,?,?)`,
    [order, org, branch, device, 'A-1', 'key-1', now, now],
  );
  db.run(
    'INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [item, org, order, variant, 1, 50000, 50000, now, now],
  );
  return {
    org,
    branch,
    branch2,
    user,
    device,
    location,
    unit,
    ingredient,
    ingredient2,
    product,
    variant,
    recipe,
    order,
    item,
  };
}

test('SQLite initialization executes all ordered migrations idempotently and records checksums', async () => {
  const db = await createDb();
  migrateSqlite(db, migrationsPath);
  const status = sqliteStatus(db, migrationsPath);
  assert.equal(status.length, 29);
  assert.equal(status[28]?.version, '029');
  assert.equal(
    sqliteAll<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table'").length,
    109,
  );
  db.close();
});

test('migration 021 preserves cached grants and permits first online login before provisioning', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-auth-cache-migration-'));
  const organizationId = '81000000-0000-4000-8000-000000000001';
  const branchId = '81000000-0000-4000-8000-000000000002';
  const deviceId = '81000000-0000-4000-8000-000000000003';
  try {
    db.run('PRAGMA foreign_keys=ON');
    for (const file of (await readdir(migrationsPath)).filter(
      (name) => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 20,
    ))
      await copyFile(path.join(migrationsPath, file), path.join(directory, file));
    migrateSqlite(db, directory);
    db.run('INSERT INTO organizations VALUES(?,?,?,?,?,?,?)', [
      organizationId,
      'Test organization',
      'TST',
      'PKR',
      'active',
      now,
      now,
    ]);
    db.run('INSERT INTO branches VALUES(?,?,?,?,?,?,?,?)', [
      branchId,
      organizationId,
      'MAIN',
      'Main Branch',
      'Asia/Karachi',
      'active',
      now,
      now,
    ]);
    db.run('INSERT INTO devices VALUES(?,?,?,?,?,?,?,?,?,?)', [
      deviceId,
      organizationId,
      branchId,
      'POS-MAIN-01',
      'POS - Main Branch',
      'pos',
      null,
      'active',
      now,
      now,
    ]);
    db.run('INSERT INTO offline_auth_cache VALUES(?,?,?,?,?,?,?,?)', [
      deviceId,
      'encrypted-grant',
      'salt',
      'iv',
      now,
      '2027-01-01T00:00:00.000Z',
      now,
      now,
    ]);

    await copyFile(
      path.join(migrationsPath, '021_unprovisioned_device_auth_cache.sql'),
      path.join(directory, '021_unprovisioned_device_auth_cache.sql'),
    );
    migrateSqlite(db, directory);
    const foreignKeys = sqliteAll(db, 'PRAGMA foreign_key_list(offline_auth_cache)');
    assert.equal(foreignKeys.length, 0);
    assert.equal(
      sqliteAll<{ ciphertext: string }>(
        db,
        'SELECT ciphertext FROM offline_auth_cache WHERE device_id=?',
        [deviceId],
      )[0]?.ciphertext,
      'encrypted-grant',
    );

    db.run('DELETE FROM devices WHERE id=?', [deviceId]);
    const unprovisionedDeviceId = '81000000-0000-4000-8000-000000000004';
    db.run('INSERT INTO offline_auth_cache VALUES(?,?,?,?,?,?,?,?)', [
      unprovisionedDeviceId,
      'encrypted-new-grant',
      'salt',
      'iv',
      now,
      '2027-01-01T00:00:00.000Z',
      now,
      now,
    ]);
    assert.equal(
      sqliteAll(db, 'SELECT device_id FROM offline_auth_cache ORDER BY device_id').length,
      2,
    );
    assert.equal(sqliteStatus(db, directory).length, 21);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed SQLite migration rolls back DDL and reports its filename', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-bad-migration-'));
  try {
    for (const file of (await readdir(migrationsPath)).filter(
      (name) => name.endsWith('.sql') && Number(name.slice(0, 3)) <= 20,
    ))
      await copyFile(path.join(migrationsPath, file), path.join(directory, file));
    migrateSqlite(db, directory);
    await writeFile(
      path.join(directory, '021_broken.sql'),
      'CREATE TABLE should_rollback(id TEXT); INSERT INTO absent_table VALUES(1);',
    );
    assert.throws(() => migrateSqlite(db, directory), /SQLite migration 021_broken\.sql failed/);
    assert.equal(
      sqliteAll<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type='table' AND name='should_rollback'",
      ).length,
      0,
    );
    assert.equal(sqliteStatus(db, migrationsPath).length, 20);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('inventory v2 migration preserves previously stored v1 outbox payloads', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-inventory-v1-'));
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    const files = (await readdir(migrationsPath)).filter((name) =>
      /^0(0[1-9]|1[0-5])_.*\.sql$/.test(name),
    );
    for (const file of files)
      await copyFile(path.join(migrationsPath, file), path.join(directory, file));
    migrateSqlite(db, directory);
    const ids = seedBase(db);
    const legacyId = createRecordId();
    const legacyPayload = JSON.stringify({ operationId: 'legacy-v1-payload' });
    db.run(
      'INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version) SELECT ?,?,?,?, ?,COALESCE(MAX(sequence_no)+1,1),?,?,?,?,?,1 FROM sync_outbox WHERE device_id=?',
      [
        legacyId,
        ids.org,
        ids.device,
        'inventory_operation',
        createRecordId(),
        'inventory.adjustment',
        legacyPayload,
        now,
        now,
        now,
        ids.device,
      ],
    );
    await copyFile(
      path.join(migrationsPath, '016_transfer_event_producers_v2.sql'),
      path.join(directory, '016_transfer_event_producers_v2.sql'),
    );
    await copyFile(
      path.join(migrationsPath, '017_inventory_event_producers_v2.sql'),
      path.join(directory, '017_inventory_event_producers_v2.sql'),
    );
    await copyFile(
      path.join(migrationsPath, '018_purchasing_event_producers_v2.sql'),
      path.join(directory, '018_purchasing_event_producers_v2.sql'),
    );
    migrateSqlite(db, directory);
    const legacy = sqliteAll<{ payload_version: number; payload: string }>(
      db,
      'SELECT payload_version,payload FROM sync_outbox WHERE id=?',
      [legacyId],
    )[0]!;
    assert.equal(legacy.payload_version, 1);
    assert.equal(legacy.payload, legacyPayload);
    assert.equal(
      validateSyncPayloadContract(
        'inventory.adjustment',
        legacy.payload_version,
        JSON.parse(legacy.payload),
      ).materializationReady,
      false,
    );
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('sync outbox enriches events with registered branch/idempotency metadata and retains acknowledged history', async () => {
  const db = await createDb();
  const ids = seedBase(db),
    eventId = createRecordId();
  const sequence =
    sqliteAll<{ sequence_no: number }>(
      db,
      'SELECT COALESCE(MAX(sequence_no),0)+1 sequence_no FROM sync_outbox WHERE device_id=?',
      [ids.device],
    )[0]?.sequence_no ?? 1;
  db.run(
    `INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'order.finalized','{}',?,?,?)`,
    [eventId, ids.org, ids.device, 'order', ids.order, sequence, now, now, now],
  );
  const row = sqliteAll<{ branch_id: string; idempotency_key: string; sync_status: string }>(
    db,
    'SELECT branch_id,idempotency_key,sync_status FROM sync_outbox WHERE id=?',
    [eventId],
  )[0];
  assert.equal(row?.branch_id, ids.branch);
  assert.equal(row?.idempotency_key, eventId);
  assert.equal(row?.sync_status, 'pending');
  db.run("UPDATE sync_outbox SET synced_at=?,sync_status='acknowledged' WHERE id=?", [
    now,
    eventId,
  ]);
  assert.equal(
    sqliteAll<{ count: number }>(db, 'SELECT COUNT(*) count FROM sync_outbox WHERE id=?', [
      eventId,
    ])[0]?.count,
    1,
  );
  db.close();
});

test('foreign keys and unique constraints reject invalid references and duplicates', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  assert.throws(() =>
    db.run(
      'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [createRecordId(), ids.org, 'RICE', 'Duplicate', ids.unit, 1, now, now],
    ),
  );
  assert.throws(() =>
    db.run(
      `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,subtotal_minor,tax_minor,total_minor,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,?,?,'takeaway','draft',0,0,0,?,?,?)`,
      [createRecordId(), ids.org, ids.branch2, ids.device, 'B-2', 'key-2', now, now],
    ),
  );
  db.close();
});

test('UUID generation returns globally unique UUID v4 identifiers', () => {
  const ids = new Set(Array.from({ length: 100 }, createRecordId));
  assert.equal(ids.size, 100);
  for (const id of ids)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('decimal quantities, WAC and PKR minor units use exact integer arithmetic', () => {
  assert.equal(parseScaledDecimal('12.345678'), 12_345_678n);
  assert.equal(formatScaledDecimal(12_345_678n), '12.345678');
  assert.throws(() => parseScaledDecimal('1.0000001'));
  assert.equal(currencyToMinorUnits('100.005'), 10001n);
  assert.equal(weightedAverageCost(1_000_000n, 1_500_000n, 2_000_000n, 2_500_000n), 2_166_667n);
  assert.equal(convertScaledQuantity(1_500_000n, 1_000_000_000n), 1_500_000_000n);
  assert.throws(() => convertScaledQuantity(1n, 0n), /conversion/);
});

test('POS totals allocate discounts exactly and calculate tax and split cash change with integers', () => {
  const totals = calculatePosTotals(
    [
      { id: 'line-1', quantity: 2, unitPriceMinor: 1_000n, taxRateBasisPoints: 1_000 },
      { id: 'line-2', quantity: 1, unitPriceMinor: 1_000n, taxRateBasisPoints: 1_000 },
    ],
    100n,
    250n,
  );
  assert.equal(totals.subtotalMinor, 3_000n);
  assert.equal(
    totals.lines.reduce((sum, line) => sum + line.discountMinor, 0n),
    100n,
  );
  assert.equal(totals.taxMinor, 290n);
  assert.equal(totals.totalMinor, 3_440n);
  const split = validatePosPayments(3_440n, [
    { method: 'cash', amountMinor: 1_000n, tenderedMinor: 1_500n },
    { method: 'card', amountMinor: 2_440n, tenderedMinor: 2_440n },
  ]);
  assert.equal(split[0]?.changeMinor, 500n);
  assert.throws(
    () =>
      validatePosPayments(3_440n, [{ method: 'cash', amountMinor: 3_441n, tenderedMinor: 3_441n }]),
    /equal the order total/,
  );
});

test('POS cart selection increments a matching variant and rejects invalid quantity changes', () => {
  const cart = [{ id: 'line-a', variantId: 'variant-a', quantity: 1, unitPriceMinor: 500n }];
  const selected = { id: 'line-b', variantId: 'variant-a', quantity: 1, unitPriceMinor: 500n };
  assert.deepEqual(addOrIncrementCartLine(cart, selected), [{ ...cart[0], quantity: 2 }]);
  assert.equal(
    addOrIncrementCartLine(cart, {
      id: 'line-c',
      variantId: 'variant-b',
      quantity: 1,
      unitPriceMinor: 100n,
    }).length,
    2,
  );
  assert.deepEqual(updateCartLineQuantity(cart, 'line-a', -1), []);
  assert.throws(() => updateCartLineQuantity(cart, 'line-a', 0.5), /whole number/);
});

test('purchase receipt applies weighted average cost and keeps balance equal to ledger', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 1_000_000n,
    unitCostScaled: 1_500_000n,
  });
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 2_000_000n,
    unitCostScaled: 2_500_000n,
  });
  const row = sqliteAll<{ quantity_scaled: number; average_cost_scaled: number }>(
    db,
    'SELECT quantity_scaled,average_cost_scaled FROM inventory_costs',
  )[0]!;
  assert.equal(row.quantity_scaled, 3_000_000);
  assert.equal(row.average_cost_scaled, 2_166_667);
  assert.equal(
    sqliteAll<{ quantity_delta_scaled: number }>(
      db,
      'SELECT quantity_delta_scaled FROM stock_movements',
    ).reduce((a, r) => a + r.quantity_delta_scaled, 0),
    row.quantity_scaled,
  );
  assert.throws(() => db.run('DELETE FROM stock_movements'));
  db.close();
});

test('purchase invoice receipt posts stock, WAC, original purchase unit, ledger and outbox atomically', async () => {
  const db = await createDb(),
    ids = seedBase(db),
    supplier = createRecordId(),
    invoice = createRecordId(),
    item = createRecordId(),
    movement = createRecordId(),
    event = createRecordId();
  db.run(
    'INSERT INTO suppliers(id,organization_id,code,name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    [supplier, ids.org, 'SUP-1', 'Supplier', 'active', now, now],
  );
  const payload = {
    invoiceId: invoice,
    eventId: event,
    supplierId: supplier,
    locationId: ids.location,
    purchaseOrderId: null,
    invoiceNumber: 'INV-100',
    invoicedAt: now,
    totalMinor: 10000,
    discountMinor: 0,
    taxMinor: 0,
    chargesMinor: 0,
    items: [
      {
        id: item,
        movementId: movement,
        ingredientId: ids.ingredient,
        purchaseQuantityScaled: 1_000_000,
        quantityScaled: 2_000_000,
        purchaseUnitId: ids.unit,
        conversionFactorScaled: 2_000_000,
        unitCostScaled: 5_000_000_000,
        lineTotalMinor: 10000,
      },
    ],
  };
  db.run(
    'INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, ids.device, JSON.stringify(payload), now],
  );
  const balance = sqliteAll<{
    quantity_scaled: number;
    average_cost_scaled: number;
    inventory_value_minor: number;
  }>(
    db,
    'SELECT quantity_scaled,average_cost_scaled,inventory_value_minor FROM inventory_costs WHERE ingredient_id=?',
    [ids.ingredient],
  )[0]!;
  assert.deepEqual(balance, {
    quantity_scaled: 2_000_000,
    average_cost_scaled: 5_000_000_000,
    inventory_value_minor: 10_000,
  });
  const source = sqliteAll<{ source_type: string; quantity_delta_scaled: number }>(
    db,
    'SELECT source_type,quantity_delta_scaled FROM stock_movements WHERE id=?',
    [movement],
  )[0]!;
  assert.deepEqual(source, { source_type: 'purchase_receipt', quantity_delta_scaled: 2_000_000 });
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type='purchase.received'",
    )[0]?.n,
    1,
  );
  const receiptEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='purchase.received' AND aggregate_id=?",
    [invoice],
  )[0];
  assert.equal(receiptEvent?.payload_version, 2);
  const receiptPayload = JSON.parse(receiptEvent!.payload) as {
    totalMinor: number;
    currencyCode: string;
    lines: Array<{
      movementId: string;
      receivedQuantityScaled: number;
      purchaseUnitPriceMinor: number | null;
      lineDiscountMinor: number | null;
      landedCostMinor: number;
      movementUnitCostScaled: number;
    }>;
  };
  assert.deepEqual(JSON.parse(receiptEvent!.payload).inventoryResults, [
    {
      movementId: movement,
      stockLocationId: ids.location,
      ingredientId: ids.ingredient,
      quantityAfterScaled: 2_000_000,
      wacAfterScaled: 5_000_000_000,
      inventoryValueAfterMinor: 10_000,
    },
  ]);
  assert.equal(receiptPayload.totalMinor, 10_000);
  assert.equal(receiptPayload.currencyCode, 'PKR');
  assert.equal(receiptPayload.lines.length, 1);
  assert.equal(receiptPayload.lines[0]?.movementId, movement);
  assert.equal(receiptPayload.lines[0]?.receivedQuantityScaled, 2_000_000);
  assert.equal(receiptPayload.lines[0]?.purchaseUnitPriceMinor, null);
  assert.equal(receiptPayload.lines[0]?.lineDiscountMinor, null);
  assert.equal(receiptPayload.lines[0]?.landedCostMinor, 10_000);
  assert.equal(receiptPayload.lines[0]?.movementUnitCostScaled, 5_000_000_000);
  assert.deepEqual(validateSyncPayloadContract('purchase.received', 2, receiptPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.throws(() =>
    db.run(
      'INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
      [createRecordId(), ids.org, ids.user, ids.device, JSON.stringify(payload), now],
    ),
  );
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM purchase_invoices')[0]?.n, 1);
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements')[0]?.n, 1);
  db.close();
});

test('purchase order approval, partial receipts, supplier payments, returns and over-limit rollback', async () => {
  const db = await createDb(),
    ids = seedBase(db),
    supplier = createRecordId(),
    po = createRecordId(),
    orderLine = createRecordId();
  const supplierEvent = createRecordId();
  db.run(
    'INSERT INTO supplier_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      ids.device,
      JSON.stringify({
        supplierId: supplier,
        eventId: supplierEvent,
        code: 'SUP-2',
        name: 'Local supplier',
        phone: null,
        email: null,
        status: 'active',
        category: 'produce',
        contactPerson: 'Supplier contact',
        address: null,
        taxRegistration: null,
        notes: 'test supplier',
        paymentTermsDays: 14,
      }),
      now,
    ],
  );
  const supplierResult = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='supplier.saved' AND aggregate_id=?",
    [supplier],
  )[0]!;
  const supplierPayload = JSON.parse(supplierResult.payload) as Record<string, unknown>;
  assert.equal(supplierResult.payload_version, 2);
  assert.equal(supplierPayload.category, 'produce');
  assert.deepEqual(validateSyncPayloadContract('supplier.saved', 2, supplierPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  const supplierUpdateEvent = createRecordId();
  db.run(
    'INSERT INTO supplier_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      ids.device,
      JSON.stringify({
        supplierId: supplier,
        eventId: supplierUpdateEvent,
        code: 'SUP-2',
        name: 'Updated supplier',
        phone: null,
        email: null,
        status: 'active',
        category: 'produce',
        contactPerson: 'Supplier contact',
        address: null,
        taxRegistration: null,
        notes: 'updated supplier',
        paymentTermsDays: 21,
      }),
      now,
    ],
  );
  const supplierUpdatePayload = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      supplierUpdateEvent,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(supplierUpdatePayload.changeType, 'updated');
  assert.equal(supplierUpdatePayload.name, 'Updated supplier');
  assert.deepEqual(validateSyncPayloadContract('supplier.saved', 2, supplierUpdatePayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  const poPayload = {
    orderId: po,
    eventId: createRecordId(),
    orderNumber: 'PO-TEST',
    supplierId: supplier,
    locationId: ids.location,
    expectedAt: now,
    notes: 'weekly',
    items: [
      {
        id: orderLine,
        ingredientId: ids.ingredient,
        purchaseQuantityScaled: 1_000_000,
        quantityScaled: 2_000_000,
        purchaseUnitId: ids.unit,
        conversionFactorScaled: 2_000_000,
        unitCostScaled: 5_000_000_000,
      },
    ],
  };
  db.exec(
    "CREATE TRIGGER fail_purchase_order_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='purchase_order.created' BEGIN SELECT RAISE(ABORT,'PURCHASE_ORDER_OUTBOX_FAIL'); END;",
  );
  const failedOrder = createRecordId();
  assert.throws(
    () =>
      db.run(
        'INSERT INTO purchase_order_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.user,
          ids.device,
          JSON.stringify({
            ...poPayload,
            orderId: failedOrder,
            eventId: createRecordId(),
            orderNumber: 'PO-ROLLBACK',
            items: [{ ...poPayload.items[0], id: createRecordId() }],
          }),
          now,
        ],
      ),
    /PURCHASE_ORDER_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM purchase_orders WHERE id=?', [
      failedOrder,
    ])[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_purchase_order_outbox');
  db.run(
    'INSERT INTO purchase_order_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, ids.device, JSON.stringify(poPayload), now],
  );
  const createdOrderEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='purchase_order.created' AND aggregate_id=?",
    [po],
  )[0]!;
  const createdOrderPayload = JSON.parse(createdOrderEvent.payload) as Record<string, unknown>;
  assert.equal(createdOrderEvent.payload_version, 2);
  assert.equal((createdOrderPayload.lines as unknown[]).length, 1);
  assert.deepEqual(validateSyncPayloadContract('purchase_order.created', 2, createdOrderPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_type='purchase_receipt'",
    )[0]?.n,
    0,
    'purchase order creation must not change stock',
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM purchase_orders WHERE id=?', [po])[0]
      ?.status,
    'draft',
  );
  db.exec(
    "CREATE TRIGGER fail_purchase_approval_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='purchase_order.approved' BEGIN SELECT RAISE(ABORT,'PURCHASE_APPROVAL_OUTBOX_FAIL'); END;",
  );
  assert.throws(
    () =>
      db.run(
        'INSERT INTO purchase_approval_requests(id,organization_id,order_id,user_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
        [createRecordId(), ids.org, po, ids.user, ids.device, now],
      ),
    /PURCHASE_APPROVAL_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM purchase_orders WHERE id=?', [po])[0]
      ?.status,
    'draft',
  );
  db.exec('DROP TRIGGER fail_purchase_approval_outbox');
  db.run(
    'INSERT INTO purchase_approval_requests(id,organization_id,order_id,user_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, po, ids.user, ids.device, now],
  );
  const approvedOrderEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='purchase_order.approved' AND aggregate_id=?",
    [po],
  )[0]!;
  const approvedOrderPayload = JSON.parse(approvedOrderEvent.payload) as Record<string, unknown>;
  assert.equal(approvedOrderEvent.payload_version, 2);
  assert.equal(approvedOrderPayload.dependsOnEventId, createdOrderPayload.eventId);
  assert.deepEqual(
    validateSyncPayloadContract('purchase_order.approved', 2, approvedOrderPayload),
    {
      valid: true,
      error: null,
      materializationReady: true,
    },
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM purchase_orders WHERE id=?', [po])[0]
      ?.status,
    'approved',
  );
  const receive = (invoiceNo: string, received: number, total: number) => {
    const invoiceId = createRecordId(),
      lineId = createRecordId();
    db.run(
      'INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        createRecordId(),
        ids.org,
        ids.user,
        ids.device,
        JSON.stringify({
          invoiceId,
          eventId: createRecordId(),
          supplierId: supplier,
          locationId: ids.location,
          purchaseOrderId: po,
          invoiceNumber: invoiceNo,
          invoicedAt: now,
          totalMinor: total,
          discountMinor: 0,
          taxMinor: 0,
          chargesMinor: 0,
          items: [
            {
              id: lineId,
              movementId: createRecordId(),
              ingredientId: ids.ingredient,
              purchaseQuantityScaled: received / 2,
              quantityScaled: received,
              purchaseUnitId: ids.unit,
              conversionFactorScaled: 2_000_000,
              unitCostScaled: 5_000_000_000,
              lineTotalMinor: total,
            },
          ],
        }),
        now,
      ],
    );
    return { invoiceId, lineId };
  };
  const first = receive('PO-INV-1', 1_000_000, 5000);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM purchase_orders WHERE id=?', [po])[0]
      ?.status,
    'partially_received',
  );
  const second = receive('PO-INV-2', 1_000_000, 5000);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM purchase_orders WHERE id=?', [po])[0]
      ?.status,
    'received',
  );
  const pay = (amount: number) =>
    db.run(
      'INSERT INTO supplier_payment_write_requests(id,organization_id,supplier_id,invoice_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        createRecordId(),
        ids.org,
        supplier,
        first.invoiceId,
        ids.user,
        ids.device,
        JSON.stringify({
          paymentId: createRecordId(),
          eventId: createRecordId(),
          amountMinor: amount,
          method: 'bank_transfer',
          paidAt: now,
          reference: 'REF',
          notes: '',
        }),
        now,
      ],
    );
  db.exec(
    "CREATE TRIGGER fail_supplier_payment_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='supplier_payment.created' BEGIN SELECT RAISE(ABORT,'PAYMENT_OUTBOX_FAIL'); END;",
  );
  assert.throws(() => pay(500), /PAYMENT_OUTBOX_FAIL/);
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM supplier_payments')[0]?.n, 0);
  db.exec('DROP TRIGGER fail_supplier_payment_outbox');
  pay(3000);
  pay(2000);
  assert.throws(() => pay(1), /SUPPLIER_PAYMENT_OVERPAYMENT/);
  const paymentEvents = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='supplier_payment.created' ORDER BY occurred_at,id",
  );
  assert.equal(paymentEvents.length, 2);
  for (const event of paymentEvents) {
    const payload = JSON.parse(event.payload) as Record<string, unknown>;
    assert.equal(event.payload_version, 2);
    assert.equal(payload.currencyCode, 'PKR');
    assert.deepEqual(validateSyncPayloadContract('supplier_payment.created', 2, payload), {
      valid: true,
      error: null,
      materializationReady: true,
    });
    assert.deepEqual(payload.allocations, [
      { purchaseInvoiceId: first.invoiceId, amountMinor: payload.amountMinor },
    ]);
    assert.equal(
      payload.dependsOnEventId,
      sqliteAll<{ id: string }>(
        db,
        "SELECT id FROM sync_outbox WHERE event_type='purchase.received' AND aggregate_id=?",
        [first.invoiceId],
      )[0]?.id,
    );
  }
  const ret = createRecordId();
  const returnItem = createRecordId();
  const returnMovement = createRecordId();
  const returnRequest = (returnId: string, itemId: string, movementId: string) =>
    db.run(
      'INSERT INTO supplier_return_write_requests(id,organization_id,supplier_id,location_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        createRecordId(),
        ids.org,
        supplier,
        ids.location,
        ids.user,
        ids.device,
        JSON.stringify({
          returnId,
          eventId: createRecordId(),
          invoiceId: second.invoiceId,
          returnNumber: `RET-${returnId.slice(0, 8)}`,
          reason: 'damaged',
          notes: 'sealed package issue',
          creditMinor: 2500,
          items: [
            {
              id: itemId,
              movementId,
              invoiceItemId: second.lineId,
              ingredientId: ids.ingredient,
              quantityScaled: 500000,
              sourceUnitCostScaled: 5_000_000_000,
              purchaseUnitId: ids.unit,
              purchaseQuantityScaled: 250000,
              creditMinor: 2500,
            },
          ],
        }),
        now,
      ],
    );
  db.exec(
    "CREATE TRIGGER fail_supplier_return_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='supplier_return.finalized' BEGIN SELECT RAISE(ABORT,'RETURN_OUTBOX_FAIL'); END;",
  );
  const rolledBackReturn = createRecordId();
  assert.throws(
    () => returnRequest(rolledBackReturn, createRecordId(), createRecordId()),
    /RETURN_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM supplier_returns WHERE id=?', [
      rolledBackReturn,
    ])[0]?.n,
    0,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_type='supplier_return'",
    )[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_supplier_return_outbox');
  returnRequest(ret, returnItem, returnMovement);
  const returnEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='supplier_return.finalized' AND aggregate_id=?",
    [ret],
  )[0]!;
  const returnPayload = JSON.parse(returnEvent.payload) as Record<string, unknown>;
  const returnLine = (returnPayload.lines as Array<Record<string, unknown>>)[0]!;
  assert.equal(returnEvent.payload_version, 2);
  assert.equal(returnLine.movementId, returnMovement);
  assert.equal(returnLine.historicalUnitCostScaled, 5_000_000_000);
  assert.equal(returnLine.sourcePurchaseUnitPriceMinor, null);
  assert.equal(returnLine.sourceLandedCostMinor, 5000);
  assert.equal(returnLine.inventoryValueChangeMinor, -2500);
  assert.deepEqual(validateSyncPayloadContract('supplier_return.finalized', 2, returnPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    validateSyncPayloadContract('supplier_return.finalized', 2, {
      ...returnPayload,
      lines: [{ ...returnLine, movementQuantityDeltaScaled: 1 }],
    }).valid,
    false,
  );
  assert.equal(
    returnPayload.dependsOnEventId,
    sqliteAll<{ id: string }>(
      db,
      "SELECT id FROM sync_outbox WHERE event_type='purchase.received' AND aggregate_id=?",
      [second.invoiceId],
    )[0]?.id,
  );
  assert.throws(() => returnRequest(ret, returnItem, returnMovement));
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_type='supplier_return'",
    )[0]?.n,
    1,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    1_500_000,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_type='supplier_return'",
    )[0]?.n,
    1,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM audit_logs WHERE action IN ('purchase.received','purchase_order.approved','supplier_payment.created','supplier_return.finalized')",
    )[0]?.n,
    6,
  );
  assert.throws(() => db.run('DELETE FROM supplier_payments'));
  db.close();
});

test('offline adjustment and wastage update WAC, balances, immutable movements and outbox atomically', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const adjustmentId = createRecordId();
  db.run(
    `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,notes,occurred_at)
    VALUES(?,?,?,?, 'adjustment',?,?,?,'opening correction','physical invoice','${now}')`,
    [adjustmentId, ids.org, ids.location, ids.user, ids.ingredient, 2_500_000, 1_250_000],
  );
  let balance = sqliteAll<{ quantity_scaled: number; average_cost_scaled: number }>(
    db,
    'SELECT b.quantity_scaled,c.average_cost_scaled FROM inventory_balances b JOIN inventory_costs c USING(organization_id,location_id,ingredient_id) WHERE b.ingredient_id=?',
    [ids.ingredient],
  )[0]!;
  assert.equal(balance.quantity_scaled, 2_500_000);
  assert.equal(balance.average_cost_scaled, 1_250_000);
  const adjustmentEvent = sqliteAll<{ id: string; payload_version: number; payload: string }>(
    db,
    "SELECT id,payload_version,payload FROM sync_outbox WHERE event_type='inventory.adjustment' AND aggregate_id=?",
    [adjustmentId],
  )[0]!;
  const adjustmentPayload = JSON.parse(adjustmentEvent.payload) as Record<string, unknown>;
  assert.equal(adjustmentEvent.payload_version, 2);
  assert.equal(adjustmentEvent.id, adjustmentPayload.eventId);
  assert.equal(adjustmentPayload.eventId, adjustmentPayload.idempotencyKey);
  assert.deepEqual(validateSyncPayloadContract('inventory.adjustment', 2, adjustmentPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    adjustmentPayload.movementId,
    sqliteAll<{ id: string }>(
      db,
      "SELECT id FROM stock_movements WHERE source_id=? AND source_type='adjustment'",
      [adjustmentId],
    )[0]?.id,
  );
  assert.equal(adjustmentPayload.quantityBeforeScaled, 0);
  assert.equal(adjustmentPayload.quantityAfterScaled, 2_500_000);
  assert.equal(adjustmentPayload.inventoryValueChangeMinor, 3);
  assert.equal(
    validateSyncPayloadContract('inventory.adjustment', 2, {
      ...adjustmentPayload,
      quantityAfterScaled: 1,
    }).valid,
    false,
  );
  assert.throws(() =>
    db.run(
      `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,occurred_at) VALUES(?,?,?,?, 'adjustment',?,2500000,1250000,'duplicate','${now}')`,
      [adjustmentId, ids.org, ids.location, ids.user, ids.ingredient],
    ),
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      adjustmentId,
    ])[0]?.n,
    1,
  );
  db.run(
    `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,notes,occurred_at)
    VALUES(?,?,?,?, 'wastage',?,-500000,NULL,'spoiled','discarded','${now}')`,
    [createRecordId(), ids.org, ids.location, ids.user, ids.ingredient],
  );
  balance = sqliteAll<{ quantity_scaled: number; average_cost_scaled: number }>(
    db,
    'SELECT b.quantity_scaled,c.average_cost_scaled FROM inventory_balances b JOIN inventory_costs c USING(organization_id,location_id,ingredient_id) WHERE b.ingredient_id=?',
    [ids.ingredient],
  )[0]!;
  assert.equal(balance.quantity_scaled, 2_000_000);
  assert.equal(balance.average_cost_scaled, 1_250_000);
  const wastageMovement = sqliteAll<{ quantity_delta_scaled: number; unit_cost_scaled: number }>(
    db,
    "SELECT quantity_delta_scaled,unit_cost_scaled FROM stock_movements WHERE source_type='wastage'",
  )[0]!;
  assert.equal(wastageMovement.quantity_delta_scaled, -500_000);
  assert.equal(wastageMovement.unit_cost_scaled, 1_250_000);
  const wastageEvent = sqliteAll<{ id: string; payload_version: number; payload: string }>(
    db,
    "SELECT id,payload_version,payload FROM sync_outbox WHERE event_type='inventory.wastage'",
  )[0]!;
  const wastagePayload = JSON.parse(wastageEvent.payload) as Record<string, unknown>;
  assert.equal(wastageEvent.payload_version, 2);
  assert.deepEqual(validateSyncPayloadContract('inventory.wastage', 2, wastagePayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(wastagePayload.unitCostScaled, 1_250_000);
  assert.equal(wastagePayload.wacBeforeScaled, 1_250_000);
  assert.equal(wastagePayload.inventoryValueChangeMinor, -1);
  const stockBeforeFailedOperations = balance.quantity_scaled;
  db.exec(
    "CREATE TRIGGER fail_adjustment_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='inventory.adjustment' BEGIN SELECT RAISE(ABORT,'ADJUSTMENT_OUTBOX_FAIL'); END;",
  );
  const failedAdjustment = createRecordId();
  assert.throws(
    () =>
      db.run(
        `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,occurred_at) VALUES(?,?,?,?, 'adjustment',?,100000,1000000,'rollback','${now}')`,
        [failedAdjustment, ids.org, ids.location, ids.user, ids.ingredient],
      ),
    /ADJUSTMENT_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    2_000_000,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      failedAdjustment,
    ])[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_adjustment_outbox');
  db.exec(
    "CREATE TRIGGER fail_wastage_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='inventory.wastage' BEGIN SELECT RAISE(ABORT,'WASTAGE_OUTBOX_FAIL'); END;",
  );
  const failedWastage = createRecordId();
  assert.throws(
    () =>
      db.run(
        `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,reason,occurred_at) VALUES(?,?,?,?, 'wastage',?,-100000,'rollback','${now}')`,
        [failedWastage, ids.org, ids.location, ids.user, ids.ingredient],
      ),
    /WASTAGE_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    stockBeforeFailedOperations,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      failedWastage,
    ])[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_wastage_outbox');
  assert.throws(
    () =>
      db.run(
        `INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,occurred_at) VALUES(?,?,?,?, 'adjustment',?,-3000000,0,'too much','${now}')`,
        [createRecordId(), ids.org, ids.location, ids.user, ids.ingredient],
      ),
    /INSUFFICIENT_STOCK/,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type IN ('inventory.adjustment','inventory.wastage')",
    )[0]?.n,
    2,
  );
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements')[0]?.n, 2);
  db.close();
});

test('physical stock count finalization posts atomic adjustments and rejects concurrent stock changes', async () => {
  const db = await createDb(),
    ids = seedBase(db),
    countId = createRecordId();
  db.run(
    "INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,created_at,updated_at) VALUES(?,?,?,'CNT-1','draft',?,?,?)",
    [countId, ids.org, ids.location, now, now, now],
  );
  db.run(
    'INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at) VALUES(?,?,?,?,0,1000000,?,?)',
    [createRecordId(), ids.org, countId, ids.ingredient, now, now],
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type='inventory_count.finalized'",
    )[0]?.n,
    0,
  );
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements')[0]?.n, 0);
  db.run(
    'INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at) VALUES(?,?,?,?,?)',
    [createRecordId(), ids.org, countId, ids.user, now],
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM inventory_counts WHERE id=?', [
      countId,
    ])[0]?.status,
    'finalized',
  );
  assert.throws(
    () =>
      db.run(
        'INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at) VALUES(?,?,?,?,?)',
        [createRecordId(), ids.org, countId, ids.user, now],
      ),
    /COUNT_NOT_DRAFT/,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    1_000_000,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type='inventory_count.finalized'",
    )[0]?.n,
    1,
  );
  const countEvent = sqliteAll<{ id: string; payload_version: number; payload: string }>(
    db,
    "SELECT id,payload_version,payload FROM sync_outbox WHERE event_type='inventory_count.finalized' AND aggregate_id=?",
    [countId],
  )[0]!;
  const countPayload = JSON.parse(countEvent.payload) as Record<string, unknown>;
  assert.equal(countEvent.id, countId);
  assert.equal(countEvent.payload_version, 2);
  assert.deepEqual(validateSyncPayloadContract('inventory_count.finalized', 2, countPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    (countPayload.lines as Array<Record<string, unknown>>)[0]?.varianceScaled,
    1_000_000,
  );
  assert.equal(
    typeof (countPayload.lines as Array<Record<string, unknown>>)[0]?.movementId,
    'string',
  );
  assert.equal((countPayload.movementReferences as unknown[]).length, 1);
  const failedCountId = createRecordId();
  db.run(
    "INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,created_at,updated_at) VALUES(?,?,?,'CNT-FAIL','draft',?,?,?)",
    [failedCountId, ids.org, ids.location, now, now, now],
  );
  db.run(
    'INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at) VALUES(?,?,?,?,1000000,2000000,?,?)',
    [createRecordId(), ids.org, failedCountId, ids.ingredient, now, now],
  );
  db.exec(
    "CREATE TRIGGER fail_count_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='inventory_count.finalized' BEGIN SELECT RAISE(ABORT,'COUNT_OUTBOX_FAIL'); END;",
  );
  assert.throws(
    () =>
      db.run(
        'INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at) VALUES(?,?,?,?,?)',
        [createRecordId(), ids.org, failedCountId, ids.user, now],
      ),
    /COUNT_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM inventory_counts WHERE id=?', [
      failedCountId,
    ])[0]?.status,
    'draft',
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    1_000_000,
  );
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements')[0]?.n, 1);
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      'SELECT COUNT(*) n FROM stock_adjustments WHERE inventory_count_id=?',
      [failedCountId],
    )[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_count_outbox');
  const changedId = createRecordId();
  db.run(
    "INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,created_at,updated_at) VALUES(?,?,?,'CNT-2','draft',?,?,?)",
    [changedId, ids.org, ids.location, now, now, now],
  );
  db.run(
    'INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at) VALUES(?,?,?,?,1000000,1000000,?,?)',
    [createRecordId(), ids.org, changedId, ids.ingredient, now, now],
  );
  db.run('UPDATE inventory_balances SET quantity_scaled=quantity_scaled+1 WHERE ingredient_id=?', [
    ids.ingredient,
  ]);
  assert.throws(
    () =>
      db.run(
        'INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at) VALUES(?,?,?,?,?)',
        [createRecordId(), ids.org, changedId, ids.user, now],
      ),
    /COUNT_STOCK_CHANGED/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM inventory_counts WHERE id=?', [
      changedId,
    ])[0]?.status,
    'draft',
  );
  db.close();
});

test('unit conversion and recipe version commands validate dimensions and commit recipe items atomically', async () => {
  const db = await createDb(),
    ids = seedBase(db),
    gram = createRecordId(),
    recipeId = createRecordId();
  db.run('INSERT INTO units VALUES(?,?,?,?,?,?,?)', [gram, ids.org, 'G', 'Gram', 'mass', now, now]);
  db.run('INSERT INTO unit_conversion_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
    createRecordId(),
    JSON.stringify({
      id: createRecordId(),
      reverseId: createRecordId(),
      outboxId: createRecordId(),
      organizationId: ids.org,
      deviceId: ids.device,
      actorUserId: ids.user,
      fromUnitId: ids.unit,
      toUnitId: gram,
      factorScaled: 1000000000,
      reverseScaled: 1000,
      factorText: '1000',
      reverseText: '0.001',
    }),
    now,
  ]);
  assert.equal(
    sqliteAll<{ factor_scaled: number }>(
      db,
      'SELECT factor_scaled FROM unit_conversions WHERE from_unit_id=? AND to_unit_id=?',
      [ids.unit, gram],
    )[0]?.factor_scaled,
    1_000_000_000,
  );
  const items = [
    { id: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 150_000_000 },
    { id: createRecordId(), ingredientId: ids.ingredient2, quantityScaled: 300_000 },
  ];
  db.run('INSERT INTO recipe_version_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
    createRecordId(),
    JSON.stringify({
      recipeId,
      organizationId: ids.org,
      variantId: ids.variant,
      deviceId: ids.device,
      actorUserId: ids.user,
      outboxId: createRecordId(),
      items,
    }),
    now,
  ]);
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM recipe_items WHERE recipe_id=?', [
      recipeId,
    ])[0]?.n,
    2,
  );
  const before = sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM recipes')[0]?.n;
  assert.throws(
    () =>
      db.run(
        'INSERT INTO recipe_version_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
        [
          createRecordId(),
          JSON.stringify({
            recipeId: createRecordId(),
            organizationId: ids.org,
            variantId: ids.variant,
            items: [
              ...items,
              { id: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 100 },
            ],
          }),
          now,
        ],
      ),
    /RECIPE_INGREDIENT_DUPLICATE/,
  );
  assert.equal(sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM recipes')[0]?.n, before);
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type IN ('recipe.version.created','recipe.item.created')",
    )[0]?.n,
    1,
  );
  db.close();
});

test('sale consumption validates all ingredients before deduction and rolls back on shortage', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 2_000_000n,
  });
  assert.throws(
    () =>
      consumeSaleIngredients(db, {
        organizationId: ids.org,
        locationId: ids.location,
        orderId: ids.order,
      }),
    /INSUFFICIENT_STOCK/,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    500_000,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient2],
    )[0]?.quantity_scaled,
    0,
  );
  assert.equal(
    sqliteAll<{ id: string }>(db, "SELECT id FROM stock_movements WHERE source_type='sale'").length,
    0,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'draft',
  );
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient2,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 3_000_000n,
  });
  consumeSaleIngredients(db, {
    organizationId: ids.org,
    locationId: ids.location,
    orderId: ids.order,
  });
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    100_000,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM order_item_recipe_snapshots WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    400_000,
  );
  db.run('UPDATE recipe_items SET quantity_scaled=900000 WHERE recipe_id=? AND ingredient_id=?', [
    ids.recipe,
    ids.ingredient,
  ]);
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM order_item_recipe_snapshots WHERE ingredient_id=?',
      [ids.ingredient],
    )[0]?.quantity_scaled,
    400_000,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'finalized',
  );
  assert.throws(
    () =>
      consumeSaleIngredients(db, {
        organizationId: ids.org,
        locationId: ids.location,
        orderId: ids.order,
      }),
    /Only a draft/,
  );
  db.close();
});

test('recipe yield is normalized before exact scaled ingredient consumption', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE recipes SET yield_quantity=?,yield_quantity_scaled=? WHERE id=?', [
    '2',
    2_000_000,
    ids.recipe,
  ]);
  for (const ingredientId of [ids.ingredient, ids.ingredient2])
    receiveStock(db, {
      organizationId: ids.org,
      locationId: ids.location,
      ingredientId,
      sourceType: 'purchase',
      sourceId: createRecordId(),
      quantityScaled: 300_000n,
      unitCostScaled: 1_000_000n,
    });
  consumeSaleIngredients(db, {
    organizationId: ids.org,
    locationId: ids.location,
    orderId: ids.order,
  });
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [ids.location, ids.ingredient],
    )[0]?.quantity_scaled,
    100_000,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM order_item_recipe_snapshots WHERE order_item_id=? AND ingredient_id=?',
      [ids.item, ids.ingredient],
    )[0]?.quantity_scaled,
    200_000,
  );
  db.close();
});

test('POS checkout writes payment, ingredient snapshots, stock ledger and outbox atomically', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  db.run(
    "UPDATE order_items SET product_name_snapshot='Rice bowl',variant_name_snapshot='Regular',sku_snapshot='RICE-BOWL-1' WHERE id=?",
    [ids.item],
  );
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 2_000_000n,
  });
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient2,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 3_000_000n,
  });
  const requestId = createRecordId();
  db.run(
    'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      requestId,
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        {
          id: createRecordId(),
          method: 'cash',
          amountMinor: 50_000,
          tenderedMinor: 60_000,
        },
      ]),
      '2026-12-11T00:00:00.000Z',
    ],
  );
  assert.equal(
    sqliteAll<{ status: string; payment_status: string }>(
      db,
      'SELECT status,payment_status FROM orders WHERE id=?',
      [ids.order],
    )[0]?.status,
    'finalized',
  );
  assert.equal(
    sqliteAll<{ change_minor: number }>(
      db,
      'SELECT change_minor FROM order_payments WHERE order_id=?',
      [ids.order],
    )[0]?.change_minor,
    10_000,
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      'SELECT COUNT(*) count FROM order_item_recipe_snapshots WHERE order_item_id=?',
      [ids.item],
    )[0]?.count,
    2,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [ids.location, ids.ingredient],
    )[0]?.quantity_scaled,
    100_000,
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      "SELECT COUNT(*) count FROM stock_movements WHERE source_type='sale' AND source_id=?",
      [ids.order],
    )[0]?.count,
    2,
  );
  assert.equal(
    sqliteAll<{ event_type: string; payload_version: number; payload: string }>(
      db,
      'SELECT event_type,payload_version,payload FROM sync_outbox WHERE aggregate_id=? AND event_type=?',
      [ids.order, 'order.finalized'],
    )[0]?.event_type,
    'order.finalized',
  );
  const saleEvent = sqliteAll<{ id: string; payload_version: number; payload: string }>(
    db,
    "SELECT id,payload_version,payload FROM sync_outbox WHERE aggregate_id=? AND event_type='order.finalized'",
    [ids.order],
  )[0];
  assert.equal(saleEvent?.payload_version, 2);
  const salePayload = JSON.parse(saleEvent!.payload) as {
    items: Array<{ skuSnapshot: string | null }>;
    recipeSnapshots: Array<{ recipeVersion: number }>;
    inventoryMovements: Array<{ quantityDeltaScaled: number; unitCostScaled: number }>;
    invoice: { invoiceNumber: string; totalMinor: number };
    currencyCode: string;
  };
  assert.equal(salePayload.currencyCode, 'PKR');
  assert.equal(salePayload.items[0]?.skuSnapshot, 'RICE-BOWL-1');
  assert.equal(salePayload.recipeSnapshots.length, 2);
  assert.ok(salePayload.recipeSnapshots.every((snapshot) => snapshot.recipeVersion === 1));
  assert.equal(salePayload.inventoryMovements.length, 2);
  const saleResults = JSON.parse(saleEvent!.payload).inventoryResults as Array<{
    stockLocationId: string;
    ingredientId: string;
    quantityAfterScaled: number;
  }>;
  assert.equal(saleResults.length, 2);
  for (const result of saleResults) {
    const balance = sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [result.stockLocationId, result.ingredientId],
    )[0];
    assert.equal(result.quantityAfterScaled, balance?.quantity_scaled);
  }
  assert.ok(salePayload.inventoryMovements.every((movement) => movement.quantityDeltaScaled < 0));
  assert.ok(salePayload.inventoryMovements.every((movement) => movement.unitCostScaled > 0));
  assert.equal(salePayload.invoice.totalMinor, 50_000);
  assert.deepEqual(validateSyncPayloadContract('order.finalized', 2, salePayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  const invoiceEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='invoice.issued' AND aggregate_id=(SELECT id FROM customer_invoices WHERE order_id=?)",
    [ids.order],
  )[0];
  assert.equal(invoiceEvent?.payload_version, 2);
  const invoicePayload = JSON.parse(invoiceEvent!.payload) as {
    dependsOnEventId: string;
    totalMinor: number;
    items: unknown[];
    payments: unknown[];
  };
  assert.equal(invoicePayload.dependsOnEventId, saleEvent?.id);
  assert.equal(invoicePayload.totalMinor, 50_000);
  assert.equal(invoicePayload.items.length, 1);
  assert.equal(invoicePayload.payments.length, 1);
  assert.deepEqual(validateSyncPayloadContract('invoice.issued', 2, invoicePayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      'SELECT COUNT(*) count FROM order_checkout_requests WHERE id=?',
      [requestId],
    )[0]?.count,
    1,
  );
  const invoices = sqliteAll<{ invoice_number: string; total_minor: number }>(
    db,
    'SELECT invoice_number,total_minor FROM customer_invoices WHERE order_id=?',
    [ids.order],
  );
  assert.equal(invoices.length, 1);
  assert.match(invoices[0]!.invoice_number, /^INV-/);
  assert.equal(invoices[0]!.total_minor, 50_000);
  db.close();
});

test('POS checkout rolls back stock, payment, invoice and order when its outbox insert fails', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 2_000_000n,
  });
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient2,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 3_000_000n,
  });
  const before = sqliteAll<{ quantity_scaled: number }>(
    db,
    'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
    [ids.location, ids.ingredient],
  )[0]?.quantity_scaled;
  db.run(`CREATE TRIGGER reject_finalized_sale_event BEFORE INSERT ON sync_outbox
    WHEN NEW.event_type='order.finalized' BEGIN SELECT RAISE(ABORT,'OUTBOX_UNAVAILABLE'); END`);
  assert.throws(
    () =>
      db.run(
        'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.order,
          ids.user,
          JSON.stringify([
            {
              id: createRecordId(),
              method: 'cash',
              amountMinor: 50_000,
              tenderedMinor: 50_000,
            },
          ]),
          now,
        ],
      ),
    /OUTBOX_UNAVAILABLE/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'draft',
  );
  assert.equal(
    sqliteAll<{ count: number }>(db, 'SELECT COUNT(*) count FROM order_payments WHERE order_id=?', [
      ids.order,
    ])[0]?.count,
    0,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [ids.location, ids.ingredient],
    )[0]?.quantity_scaled,
    before,
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      "SELECT COUNT(*) count FROM stock_movements WHERE source_type='sale' AND source_id=?",
      [ids.order],
    )[0]?.count,
    0,
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      'SELECT COUNT(*) count FROM customer_invoices WHERE order_id=?',
      [ids.order],
    )[0]?.count,
    0,
  );
  db.close();
});

test('kitchen ticket prints only its immutable item snapshot and escapes content', () => {
  const html = buildKitchenTicketHtml({
    restaurantName: 'R & D',
    branchName: 'Main',
    orderNumber: 'O-1',
    orderType: 'takeaway',
    productName: '<Burger>',
    variantName: 'Large',
    quantity: 2,
    notes: 'No onions',
    modifiers: [{ name: 'Cheese' }],
    ticketReference: 'ticket-1',
    printedAt: now,
    paperWidthMm: 58,
  });
  assert.match(html, /class="kitchen-item-quantity">2 ×/);
  assert.match(html, /class="kitchen-item-product">&lt;Burger&gt;/);
  assert.match(html, /No onions/);
  assert.match(html, /\+ Cheese/);
  assert.doesNotMatch(html, /Pizza|Cold Drinks/);
  assert.match(html, /R &amp; D/);
  assert.match(html, /kitchen-top-rule/);
  assert.match(html, /kitchen-brand-name/);
  assert.match(html, /font-size:18px/);
  assert.match(html, /border-top:1mm dashed #000/);
  assert.match(html, /width:100%/);
  assert.match(html, /kitchen-meta/);
  assert.match(html, /KITCHEN ORDER/);
  assert.match(html, /RESTAURANT/);
  assert.doesNotMatch(html, /chef-hat|fork-and-spoon|table-icon|<svg/i);
  assert.doesNotMatch(html, />Main</);
  assert.doesNotMatch(html, /ticket-1/);
  assert.doesNotMatch(html, /Printed:/);
  assert.doesNotMatch(html, /2026-01-01T00:00:00\.000Z/);
  assert.match(html, /\.rule\{display:block;width:100%/);
});

test('80mm kitchen ticket and dynamic PDF preserve the reference hierarchy and multiple item snapshots', () => {
  const ticket = {
    restaurantName: 'Ibrahim and Muaaz Restaurant',
    branchName: 'Main Branch',
    orderNumber: 'MAIN-261217-4D26313E',
    orderType: 'dine_in',
    tableCode: 'T08',
    productName: 'Classic Burger',
    variantName: 'Regular',
    quantity: 1,
    modifiers: [],
    ticketReference: 'ticket-reference-is-not-printed',
    printedAt: now,
    paperWidthMm: 80 as const,
    items: [
      {
        productName: 'Classic Burger',
        variantName: 'Regular',
        quantity: 1,
        modifiers: [{ name: 'Extra cheese' }],
      },
      {
        productName: 'A very long spicy chicken shawarma wrap',
        variantName: 'Large',
        quantity: 2,
        notes: 'No onions',
        modifiers: [],
      },
    ],
  };
  const html = buildKitchenTicketHtml(ticket);
  assert.match(html, /Ibrahim and Muaaz/);
  assert.match(html, /text-transform:uppercase/);
  assert.doesNotMatch(html, /Main Branch/);
  assert.match(html, /class="kitchen-brand-type">RESTAURANT/);
  assert.match(html, /Order:/);
  assert.match(html, /Dine In/);
  assert.match(html, /Table:/);
  assert.match(html, /T08/);
  assert.match(html, /Classic Burger/);
  assert.match(html, /A very long spicy chicken shawarma wrap/);
  assert.match(html, /Extra cheese/);
  assert.match(html, /No onions/);
  assert.match(html, /font-size:32px/);
  assert.match(html, /font-size:36px/);
  assert.match(html, /border-top:1mm dashed #000/);
  assert.doesNotMatch(html, /ticket-reference-is-not-printed/);
  assert.doesNotMatch(html, /PKR|Subtotal|Tax|Payment/);

  const pdf = new TextDecoder().decode(buildKitchenTicketPdf(ticket));
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /\(Classic Burger\) Tj/);
  assert.match(pdf, /MediaBox \[0 0 226\.8 \d+\]/);
  assert.match(pdf, /A very long spicy/);
  assert.match(pdf, /chicken shawarma/);
  assert.match(pdf, /Extra cheese/);
  assert.match(pdf, /No onions/);
  assert.match(pdf, /KITCHEN ORDER/);
  assert.match(pdf, /Courier-Bold/);
  assert.doesNotMatch(pdf, /Main Branch|PKR|Subtotal|Tax|ticket-reference-is-not-printed/);
});

test('invoice renderer uses supplied historical money snapshots and print adapter disclaims physical output', async () => {
  const html = buildCustomerInvoiceHtml({
    restaurantName: 'Cafe',
    branchName: 'North',
    invoiceNumber: 'INV-N-000001',
    orderNumber: 'O-1',
    issuedAt: now,
    orderType: 'dine_in',
    tableCode: 'T08',
    cashierName: 'Cashier',
    currencyCode: 'PKR',
    lines: [
      {
        productName: 'Burger',
        variantName: 'Regular',
        quantity: 1,
        unitPriceMinor: 12550,
        lineTotalMinor: 12000,
        discountMinor: 550,
        taxMinor: 0,
      },
    ],
    subtotalMinor: 12550,
    discountMinor: 550,
    taxMinor: 0,
    deliveryFeeMinor: 0,
    totalMinor: 12000,
    payments: [{ method: 'cash', amountMinor: 12000, tenderedMinor: 12500, changeMinor: 500 }],
    paidMinor: 12000,
    outstandingMinor: 0,
    changeMinor: 500,
    paperWidthMm: 80,
  });
  const pdf = new TextDecoder().decode(
    buildCustomerInvoicePdf({
      restaurantName: 'Cafe',
      branchName: 'North',
      invoiceNumber: 'INV-N-000001',
      orderNumber: 'O-1',
      issuedAt: now,
      orderType: 'dine_in',
      cashierName: 'Cashier',
      currencyCode: 'PKR',
      lines: [
        {
          productName: 'Burger',
          variantName: 'Regular',
          quantity: 1,
          unitPriceMinor: 12550,
          lineTotalMinor: 12000,
          discountMinor: 550,
          taxMinor: 0,
        },
      ],
      subtotalMinor: 12550,
      discountMinor: 550,
      taxMinor: 0,
      deliveryFeeMinor: 0,
      totalMinor: 12000,
      payments: [{ method: 'cash', amountMinor: 12000, tenderedMinor: 12000, changeMinor: 0 }],
      paidMinor: 12000,
      outstandingMinor: 0,
      changeMinor: 0,
      paperWidthMm: 80,
    }),
  );
  assert.match(html, /INV-N-000001/);
  assert.match(html, /Order<\/span><b>O-1<\/b>/);
  assert.match(html, /Type<\/span><b>Dine In<\/b>/);
  assert.match(html, /Table<\/span><b>T08<\/b>/);
  assert.match(html, /Paid \(Cash\)/);
  assert.doesNotMatch(html, />Payment</);
  assert.match(html, /120\.00/);
  assert.match(html, /discount 5\.50/);
  assert.match(html, /<svg class="cookie-icon"/);
  assert.match(html, /invoice-thanks/);
  const defaultNameHtml = buildCustomerInvoiceHtml({
    restaurantName: 'IMR',
    branchName: 'Main',
    invoiceNumber: 'I-2',
    orderNumber: 'O-2',
    issuedAt: now,
    orderType: 'takeaway',
    cashierName: 'Cashier',
    currencyCode: 'PKR',
    lines: [],
    subtotalMinor: 0,
    discountMinor: 0,
    taxMinor: 0,
    deliveryFeeMinor: 0,
    totalMinor: 0,
    payments: [],
    paidMinor: 0,
    outstandingMinor: 0,
    changeMinor: 0,
    paperWidthMm: 80,
  });
  assert.match(defaultNameHtml, /Ibrahim and Muaaz Restaurant/);
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /MediaBox \[0 0 226\.8 \d+\]/);
  assert.match(pdf, /INV-N-000001|Burger|120\.00/);
  let submitted = 0;
  const result = await submitPrint({
    submit: () => {
      submitted += 1;
    },
  });
  assert.equal(submitted, 1);
  assert.deepEqual(result, { status: 'submitted', physicalOutputConfirmed: false });
});

test('printing jobs and attempts emit validated v2 committed-result events without claiming paper output', async () => {
  assert.equal(
    sanitizePrintError('OS queue failed\u0000 token=secret-value'),
    'OS queue failed token=[redacted]',
  );
  const db = await createDb();
  const ids = seedBase(db);
  const role = createRecordId(),
    printer = createRecordId(),
    job = createRecordId();
  const now2 = '2026-12-12T10:00:00.000Z';
  db.run('INSERT INTO roles(id,organization_id,name,created_at,updated_at) VALUES(?,?,?,?,?)', [
    role,
    ids.org,
    'Print test',
    now,
    now,
  ]);
  db.run(
    'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, role, now, now],
  );
  db.run(
    `INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
    SELECT lower(hex(randomblob(16))),r.id,p.id,?,? FROM roles r JOIN permissions p ON p.code IN ('printing.kitchen','printing.kitchen.reprint','printing.invoice','printing.invoice.reprint','printing.settings') WHERE r.id=?`,
    [now, now, role],
  );
  db.run(
    `INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role)
    VALUES(?,?,?,?,?,'os_dialog','LOCAL PRINTER QUEUE','active',?,?,1,80,'both')`,
    [printer, ids.org, ids.branch, ids.device, 'Front counter', now, now],
  );
  const secondItem = createRecordId();
  db.run(
    'INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [secondItem, ids.org, ids.order, ids.variant, 3, 150000, 450000, now, now],
  );
  const kitchenPayload = {
    orderId: ids.order,
    orderItemId: ids.item,
    orderNumber: 'A-1',
    orderType: 'takeaway',
    productName: 'Rice Bowl',
    variantName: 'Regular',
    quantity: 1,
    notes: 'No chili',
    modifiers: [],
    ticketReference: job,
    printedAt: now2,
    paperWidthMm: 80,
    printerName: 'LOCAL PRINTER QUEUE',
    reprintReason: null,
  };
  db.run(
    `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
    VALUES(?,?,?, ?,?,'pending',?,?,?,?,?,NULL,?,?,0)`,
    [
      job,
      ids.org,
      ids.branch,
      ids.order,
      printer,
      JSON.stringify(kitchenPayload),
      now2,
      now2,
      ids.item,
      createRecordId(),
      ids.user,
      ids.device,
    ],
  );
  const queued = sqliteAll<{
    id: string;
    event_type: string;
    payload_version: number;
    payload: string;
  }>(
    db,
    'SELECT id,event_type,payload_version,payload FROM sync_outbox WHERE aggregate_id=? ORDER BY sequence_no',
    [job],
  );
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.id, job);
  assert.equal(queued[0]?.event_type, 'printing.kitchen.queued');
  assert.equal(queued[0]?.payload_version, 2);
  const kitchenRequest = JSON.parse(queued[0]!.payload) as Record<string, unknown>;
  assert.equal(kitchenRequest.orderItemId, ids.item);
  assert.equal((kitchenRequest.itemSnapshot as Record<string, unknown>).orderItemId, ids.item);
  assert.equal((kitchenRequest.itemSnapshot as Record<string, unknown>).quantity, 1);
  assert.equal(kitchenRequest.physicalOutputConfirmed, false);
  assert.deepEqual(validateSyncPayloadContract(queued[0]!.event_type, 2, kitchenRequest), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  assert.equal(
    sqliteAll(
      db,
      "SELECT id FROM sync_outbox WHERE aggregate_id=? AND event_type LIKE 'printing.kitchen.%'",
      [job],
    ).length,
    1,
  );

  const attempt = createRecordId();
  db.run(
    `INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
    VALUES(?,?,?, ?,1,NULL,?,?,1,'submitted',NULL,?,?,NULL)`,
    [attempt, ids.org, job, now2, now2, now2, ids.user, ids.device],
  );
  const submitted = sqliteAll<{ event_type: string; payload_version: number; payload: string }>(
    db,
    'SELECT event_type,payload_version,payload FROM sync_outbox WHERE id=?',
    [attempt],
  )[0]!;
  const submittedPayload = JSON.parse(submitted.payload) as Record<string, unknown>;
  assert.equal(submitted.event_type, 'printing.kitchen.submitted');
  assert.equal(submitted.payload_version, 2);
  assert.equal(submittedPayload.operation, 'submitted_to_os');
  assert.equal(submittedPayload.physicalOutputConfirmed, false);
  assert.deepEqual(validateSyncPayloadContract(submitted.event_type, 2, submittedPayload), {
    valid: true,
    error: null,
    materializationReady: true,
  });

  const failedJob = createRecordId(),
    failedAttempt = createRecordId();
  const retryPayload = {
    ...kitchenPayload,
    ticketReference: failedJob,
    reprintReason: 'Retry after OS queue unavailable',
  };
  db.run(
    `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
    VALUES(?,?,?, ?,?,'pending',?,?,?,?,?,?,?,?,0)`,
    [
      failedJob,
      ids.org,
      ids.branch,
      ids.order,
      printer,
      JSON.stringify(retryPayload),
      '2026-12-12T10:01:00.000Z',
      '2026-12-12T10:01:00.000Z',
      ids.item,
      createRecordId(),
      job,
      ids.user,
      ids.device,
    ],
  );
  const retryQueued = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      failedJob,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(retryQueued.operation, 'reprint_requested');
  assert.equal(retryQueued.previousPrintJobId, job);
  assert.equal(retryQueued.reprintReason, 'Retry after OS queue unavailable');
  db.run(
    `INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
    VALUES(?,?,?, ?,0,?,?,?,1,'failed',?,?,?,'printer_unavailable')`,
    [
      failedAttempt,
      ids.org,
      failedJob,
      '2026-12-12T10:02:00.000Z',
      'OS printer unavailable; token=[redacted]',
      '2026-12-12T10:02:00.000Z',
      '2026-12-12T10:02:00.000Z',
      'Retry after OS queue unavailable',
      ids.user,
      ids.device,
    ],
  );
  const failed = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      failedAttempt,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(failed.errorCode, 'printer_unavailable');
  assert.doesNotMatch(String(failed.errorDetails), /token=secret-value/i);
  assert.equal(validateSyncPayloadContract('printing.kitchen.failed', 2, failed).valid, true);
  const retryJob = createRecordId();
  db.run(
    `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
     VALUES(?,?,?, ?,?,'pending',?,?,?,?,?,?,?,?,0)`,
    [
      retryJob,
      ids.org,
      ids.branch,
      ids.order,
      printer,
      JSON.stringify({
        ...retryPayload,
        ticketReference: retryJob,
        reprintReason: 'Retry failed submission',
      }),
      '2026-12-12T10:03:00.000Z',
      '2026-12-12T10:03:00.000Z',
      ids.item,
      createRecordId(),
      failedJob,
      ids.user,
      ids.device,
    ],
  );
  const retryEvent = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [retryJob])[0]!
      .payload,
  ) as Record<string, unknown>;
  assert.equal(retryEvent.operation, 'retry_requested');
  assert.equal(retryEvent.previousPrintJobId, failedJob);
  assert.equal(retryEvent.previousAttemptId, failedAttempt);

  const invoiceId = createRecordId(),
    invoiceJobId = createRecordId(),
    invoiceAttemptId = createRecordId();
  db.run(
    'INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,issued_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [invoiceId, ids.org, ids.branch, ids.order, 'INV-A-000099', 50000, now2, now2, now2],
  );
  const invoiceEventId = createRecordId();
  db.run(
    `INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
     SELECT ?,?,?,'customer_invoice',?,COALESCE(MAX(sequence_no)+1,1),'invoice.issued',?, ?,?,? FROM sync_outbox WHERE device_id=?`,
    [
      invoiceEventId,
      ids.org,
      ids.device,
      invoiceId,
      JSON.stringify({ invoiceId }),
      now2,
      now2,
      now2,
      ids.device,
    ],
  );
  const invoice = { id: invoiceId, invoice_number: 'INV-A-000099' };
  const actualPayload = {
    invoiceId,
    invoiceNumber: invoice.invoice_number,
    reprintReason: null,
    snapshot: { invoiceNumber: invoice.invoice_number, orderNumber: 'A-1', totalMinor: 50000 },
  };
  db.run(
    `INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,invoice_number_snapshot,payload_snapshot)
    VALUES(?,?,?,?,'pending',0,?,?,?,NULL,?,?,?,?)`,
    [
      invoiceJobId,
      ids.org,
      invoice.id,
      printer,
      '2026-12-12T10:03:00.000Z',
      '2026-12-12T10:03:00.000Z',
      createRecordId(),
      ids.user,
      ids.device,
      invoice.invoice_number,
      JSON.stringify(actualPayload),
    ],
  );
  const invoiceRequest = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      invoiceJobId,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(invoiceRequest.invoiceId, invoice.id);
  assert.equal(invoiceRequest.invoiceNumber, invoice.invoice_number);
  assert.deepEqual(invoiceRequest.dependencyEventIds, [invoiceEventId]);
  assert.equal(
    validateSyncPayloadContract('printing.invoice.queued', 2, invoiceRequest).valid,
    true,
  );
  db.run(
    `INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at,error_code)
    VALUES(?,?,?, ?,1,NULL,'submitted',?,?,1,NULL,?,?,NULL)`,
    [
      invoiceAttemptId,
      ids.org,
      invoiceJobId,
      '2026-12-12T10:04:00.000Z',
      ids.user,
      ids.device,
      '2026-12-12T10:04:00.000Z',
      '2026-12-12T10:04:00.000Z',
    ],
  );
  const invoiceSubmitted = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      invoiceAttemptId,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(
    validateSyncPayloadContract('printing.invoice.submitted', 2, invoiceSubmitted).valid,
    true,
  );
  assert.equal(
    sqliteAll(db, 'SELECT id FROM customer_invoices WHERE id=?', [invoice.id]).length,
    1,
  );
  const configuredId = createRecordId();
  db.run(
    'INSERT INTO printer_config_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      configuredId,
      ids.org,
      ids.user,
      ids.device,
      JSON.stringify({
        printerId: printer,
        branchId: ids.branch,
        name: 'Front counter',
        osPrinterName: 'OS queue should remain local',
        printerRole: 'both',
        paperWidthMm: 80,
        isDefault: 1,
        enabled: 1,
      }),
      '2026-12-12T10:05:00.000Z',
    ],
  );
  const configuration = JSON.parse(
    sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
      configuredId,
    ])[0]!.payload,
  ) as Record<string, unknown>;
  assert.equal(validateSyncPayloadContract('printer.configured', 2, configuration).valid, true);
  assert.equal(configuration.eventId, configuredId);
  assert.equal('printerName' in configuration, false);
  assert.equal('address' in configuration, false);
  assert.equal(
    validateSyncPayloadContract('printing.kitchen.queued', 1, { jobId: job }).materializationReady,
    false,
  );
  db.close();
});

test('printing outbox failure and duplicate pending requests roll back local writes', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const role = createRecordId(),
    printer = createRecordId();
  db.run('INSERT INTO roles(id,organization_id,name,created_at,updated_at) VALUES(?,?,?,?,?)', [
    role,
    ids.org,
    'Print rollback test',
    now,
    now,
  ]);
  db.run(
    'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, role, now, now],
  );
  db.run(
    `INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at)
    SELECT lower(hex(randomblob(16))),r.id,p.id,?,? FROM roles r JOIN permissions p ON p.code='printing.kitchen' WHERE r.id=?`,
    [now, now, role],
  );
  db.run(
    `INSERT INTO printer_devices(id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at,is_default,paper_width_mm,printer_role)
    VALUES(?,?,?,?,?,'os_dialog','queue','active',?,?,1,80,'kitchen')`,
    [printer, ids.org, ids.branch, ids.device, 'Kitchen', now, now],
  );
  const insertJob = (jobId: string, itemId: string) =>
    db.run(
      `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
    VALUES(?,?,?, ?,?,'pending',?,?,?,?,?,NULL,?,?,0)`,
      [
        jobId,
        ids.org,
        ids.branch,
        ids.order,
        printer,
        JSON.stringify({
          orderId: ids.order,
          orderItemId: itemId,
          orderNumber: 'A-1',
          productName: 'Rice bowl',
          quantity: 1,
          reprintReason: null,
        }),
        now,
        now,
        itemId,
        createRecordId(),
        ids.user,
        ids.device,
      ],
    );
  insertJob(createRecordId(), ids.item);
  assert.throws(() => insertJob(createRecordId(), ids.item), /KITCHEN_PRINT_ALREADY_PENDING/);
  assert.equal(
    sqliteAll(db, 'SELECT id FROM kitchen_print_jobs WHERE order_item_id=?', [ids.item]).length,
    1,
  );
  const secondItem = createRecordId();
  const thirdItem = createRecordId();
  db.run(
    'INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [secondItem, ids.org, ids.order, ids.variant, 1, 50000, 50000, now, now],
  );
  db.run(
    'INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [thirdItem, ids.org, ids.order, ids.variant, 1, 50000, 50000, now, now],
  );
  const attemptJob = createRecordId();
  insertJob(attemptJob, thirdItem);
  db.run(
    `CREATE TRIGGER reject_print_event BEFORE INSERT ON sync_outbox WHEN NEW.event_type LIKE 'printing.%' BEGIN SELECT RAISE(ABORT,'PRINT_OUTBOX_REJECTED'); END`,
  );
  assert.throws(() => insertJob(createRecordId(), secondItem), /PRINT_OUTBOX_REJECTED/);
  assert.equal(
    sqliteAll(db, 'SELECT id FROM kitchen_print_jobs WHERE order_item_id=?', [secondItem]).length,
    0,
  );
  assert.equal(
    sqliteAll(
      db,
      "SELECT id FROM audit_logs WHERE entity_type='kitchen_print_job' AND entity_id=?",
      [secondItem],
    ).length,
    0,
  );
  const attemptId = createRecordId();
  assert.throws(
    () =>
      db.run(
        `INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
      VALUES(?,?,?, ?,1,NULL,?,?,1,'submitted',NULL,?,?,NULL)`,
        [attemptId, ids.org, attemptJob, now, now, now, ids.user, ids.device],
      ),
    /PRINT_OUTBOX_REJECTED/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM kitchen_print_jobs WHERE id=?', [
      attemptJob,
    ])[0]?.status,
    'pending',
  );
  assert.equal(
    sqliteAll(db, 'SELECT id FROM kitchen_print_attempts WHERE id=?', [attemptId]).length,
    0,
  );
  assert.equal(sqliteAll(db, 'SELECT id FROM audit_logs WHERE id=?', [attemptId]).length, 0);
  db.close();
});

test('printing v1 outbox history remains byte-for-byte unchanged by migration 019', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-printing-v1-'));
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  try {
    const names = (await readdir(migrationsPath)).filter(
      (name) => Number(name.slice(0, 3)) <= 18 && name.endsWith('.sql'),
    );
    for (const name of names)
      await copyFile(path.join(migrationsPath, name), path.join(directory, name));
    migrateSqlite(db, directory);
    const ids = seedBase(db),
      legacyId = createRecordId();
    const legacyPayload = JSON.stringify({
      printerRole: 'both',
      paperWidthMm: 80,
      deviceScoped: 1,
    });
    db.run(
      `INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at)
      SELECT ?,?,?,'printer_device',?,COALESCE(MAX(sequence_no)+1,1),'printer.configured',?,?,?,? FROM sync_outbox WHERE device_id=?`,
      [legacyId, ids.org, ids.device, createRecordId(), legacyPayload, now, now, now, ids.device],
    );
    const before = sqliteAll<{ payload_version: number; payload: string }>(
      db,
      'SELECT payload_version,payload FROM sync_outbox WHERE id=?',
      [legacyId],
    )[0]!;
    await copyFile(
      path.join(migrationsPath, '019_printing_event_producers_v2.sql'),
      path.join(directory, '019_printing_event_producers_v2.sql'),
    );
    migrateSqlite(db, directory);
    const after = sqliteAll<{ payload_version: number; payload: string }>(
      db,
      'SELECT payload_version,payload FROM sync_outbox WHERE id=?',
      [legacyId],
    )[0]!;
    assert.deepEqual(after, before);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('core local writes emit validated v2 customer, ingredient, conversion, recipe, draft and completion results', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const at = '2026-12-12T12:00:00.000Z';
  try {
    const customer = createRecordId(),
      customerEvent = createRecordId();
    db.run('INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify({
        operation: 'create',
        customerId: customer,
        organizationId: ids.org,
        deviceId: ids.device,
        userId: ids.user,
        code: 'POS-NEW',
        name: 'Offline Guest',
        phone: null,
        email: null,
        outboxId: customerEvent,
      }),
      at,
    ]);
    const customerPayload = JSON.parse(
      sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
        customerEvent,
      ])[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(
      validateSyncPayloadContract('customer.create', 2, customerPayload).valid,
      true,
      validateSyncPayloadContract('customer.create', 2, customerPayload).error ?? '',
    );
    assert.equal(customerPayload.actorUserId, ids.user);
    assert.equal(customerPayload.branchId, ids.branch);
    assert.equal(customerPayload.deviceId, ids.device);
    assert.equal((customerPayload.snapshot as Record<string, unknown>).name, 'Offline Guest');
    assert.throws(() =>
      db.run('INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
        createRecordId(),
        JSON.stringify({
          operation: 'create',
          customerId: customer,
          organizationId: ids.org,
          deviceId: ids.device,
          userId: ids.user,
          code: 'POS-NEW',
          name: 'Offline Guest',
          phone: null,
          email: null,
          outboxId: customerEvent,
        }),
        at,
      ]),
    );
    assert.equal(
      sqliteAll(db, "SELECT id FROM sync_outbox WHERE event_type='customer.create'").length,
      1,
    );
    const customerUpdateEvent = createRecordId();
    db.run('INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify({
        operation: 'update',
        customerId: customer,
        organizationId: ids.org,
        deviceId: ids.device,
        userId: ids.user,
        name: 'Updated guest',
        phone: null,
        email: null,
        outboxId: customerUpdateEvent,
      }),
      at,
    ]);
    const customerUpdate = JSON.parse(
      sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
        customerUpdateEvent,
      ])[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(validateSyncPayloadContract('customer.update', 2, customerUpdate).valid, true);
    assert.equal((customerUpdate.snapshot as Record<string, unknown>).name, 'Updated guest');

    const ingredient = createRecordId();
    db.run(
      'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at,last_changed_by,last_changed_device_id) VALUES(?,?,?,?,?,1,?,?,?,?)',
      [ingredient, ids.org, 'OIL', 'Oil', ids.unit, at, at, ids.user, ids.device],
    );
    const ingredientCreated = sqliteAll<{ id: string; payload: string }>(
      db,
      "SELECT id,payload FROM sync_outbox WHERE event_type='ingredient.created' AND aggregate_id=?",
      [ingredient],
    )[0]!;
    const ingredientPayload = JSON.parse(ingredientCreated.payload) as Record<string, unknown>;
    assert.equal(
      validateSyncPayloadContract('ingredient.created', 2, ingredientPayload).valid,
      true,
    );
    assert.equal(ingredientPayload.actorUserId, ids.user);
    db.run(
      "UPDATE ingredients SET is_active=0,updated_at=?,last_changed_by=?,last_changed_device_id=?,last_changed_operation='deactivated' WHERE id=?",
      [at, ids.user, ids.device, ingredient],
    );
    const deactivated = JSON.parse(
      sqliteAll<{ payload: string }>(
        db,
        "SELECT payload FROM sync_outbox WHERE event_type='ingredient.updated' AND aggregate_id=? ORDER BY sequence_no DESC LIMIT 1",
        [ingredient],
      )[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(deactivated.operation, 'deactivated');
    assert.equal(validateSyncPayloadContract('ingredient.updated', 2, deactivated).valid, true);
    db.run(
      "UPDATE ingredients SET is_active=1,updated_at=?,last_changed_by=?,last_changed_device_id=?,last_changed_operation='activated' WHERE id=?",
      [at, ids.user, ids.device, ingredient],
    );
    const activated = JSON.parse(
      sqliteAll<{ payload: string }>(
        db,
        "SELECT payload FROM sync_outbox WHERE event_type='ingredient.updated' AND aggregate_id=? ORDER BY sequence_no DESC LIMIT 1",
        [ingredient],
      )[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(activated.operation, 'activated');
    assert.equal(validateSyncPayloadContract('ingredient.updated', 2, activated).valid, true);

    const unit2 = createRecordId();
    db.run(
      'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [unit2, ids.org, 'G', 'Gram', 'mass', at, at],
    );
    const conversionEvent = createRecordId();
    db.run('INSERT INTO unit_conversion_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      conversionEvent,
      JSON.stringify({
        id: createRecordId(),
        reverseId: createRecordId(),
        outboxId: conversionEvent,
        organizationId: ids.org,
        deviceId: ids.device,
        actorUserId: ids.user,
        fromUnitId: ids.unit,
        toUnitId: unit2,
        factorScaled: 1000000000,
        reverseScaled: 1000,
        factorText: '1000',
        reverseText: '0.001',
      }),
      at,
    ]);
    const conversion = JSON.parse(
      sqliteAll<{ payload: string }>(
        db,
        "SELECT payload FROM sync_outbox WHERE event_type='unit_conversion.updated' ORDER BY sequence_no DESC LIMIT 1",
      )[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(validateSyncPayloadContract('unit_conversion.updated', 2, conversion).valid, true);
    assert.equal(conversion.actorUserId, ids.user);
    assert.equal((conversion.snapshot as { conversions: unknown[] }).conversions.length, 2);

    const recipe = createRecordId(),
      recipeEvent = createRecordId();
    db.run('INSERT INTO recipe_version_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify({
        recipeId: recipe,
        organizationId: ids.org,
        variantId: ids.variant,
        actorUserId: ids.user,
        deviceId: ids.device,
        outboxId: recipeEvent,
        items: [
          { id: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 125000 },
          { id: createRecordId(), ingredientId: ids.ingredient2, quantityScaled: 250000 },
        ],
      }),
      at,
    ]);
    const recipePayload = JSON.parse(
      sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
        recipeEvent,
      ])[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(
      validateSyncPayloadContract('recipe.version.created', 2, recipePayload).valid,
      true,
      validateSyncPayloadContract('recipe.version.created', 2, recipePayload).error ?? '',
    );
    assert.equal((recipePayload.snapshot as { items: unknown[] }).items.length, 2);
    assert.equal(
      sqliteAll(
        db,
        "SELECT id FROM sync_outbox WHERE event_type='recipe.item.created' AND aggregate_id=?",
        [recipe],
      ).length,
      0,
    );

    const draftEvent = createRecordId();
    db.run('INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify({
        orderId: ids.order,
        organizationId: ids.org,
        branchId: ids.branch,
        deviceId: ids.device,
        userId: ids.user,
        orderNumber: 'A-1',
        idempotencyKey: createRecordId(),
        orderType: 'takeaway',
        tableId: null,
        customerId: customer,
        customerName: 'Offline Guest',
        customerPhone: null,
        deliveryAddress: null,
        deliveryRecipient: null,
        deliveryFeeMinor: 0,
        discountMinor: 0,
        subtotalMinor: 50000,
        taxMinor: 0,
        totalMinor: 50000,
        stockLocationId: ids.location,
        outboxId: draftEvent,
        deliveryId: createRecordId(),
        operation: 'updated',
        items: [
          {
            id: ids.item,
            variantId: ids.variant,
            quantity: 1,
            unitPriceMinor: 50000,
            lineTotalMinor: 50000,
            productName: 'Rice bowl',
            variantName: 'Regular',
            notes: null,
            discountMinor: 0,
            taxMinor: 0,
            taxRateName: null,
            taxRateBasisPoints: 0,
            modifiers: [],
          },
        ],
      }),
      at,
    ]);
    const draftPayload = JSON.parse(
      sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
        draftEvent,
      ])[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(
      validateSyncPayloadContract('order.draft.saved', 2, draftPayload).valid,
      true,
      validateSyncPayloadContract('order.draft.saved', 2, draftPayload).error ?? '',
    );
    assert.equal(draftPayload.actorUserId, ids.user);
    assert.equal((draftPayload.snapshot as { items: unknown[] }).items.length, 1);

    db.run("UPDATE orders SET status='finalized',last_actor_user_id=?,finalized_at=? WHERE id=?", [
      ids.user,
      at,
      ids.order,
    ]);
    const finalizedEvent = createRecordId();
    db.run(
      "INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version) VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(sequence_no),0)+1 FROM sync_outbox WHERE device_id=?),'order.finalized','{}',?,?,?,2)",
      [finalizedEvent, ids.org, ids.device, 'order', ids.order, ids.device, at, at, at],
    );
    db.run("UPDATE orders SET status='completed',last_actor_user_id=?,updated_at=? WHERE id=?", [
      ids.user,
      at,
      ids.order,
    ]);
    const completed = JSON.parse(
      sqliteAll<{ payload: string }>(
        db,
        "SELECT payload FROM sync_outbox WHERE event_type='order.completed' AND aggregate_id=?",
        [ids.order],
      )[0]!.payload,
    ) as Record<string, unknown>;
    assert.equal(validateSyncPayloadContract('order.completed', 2, completed).valid, true);
    assert.equal(completed.dependsOnEventId, finalizedEvent);

    assert.equal(
      validateSyncPayloadContract('ingredient.created', 2, { contractVersion: 2 }).valid,
      false,
    );
  } finally {
    db.close();
  }
});

test('core v2 producer outbox failure rolls back customer writes and preserves legacy event payloads', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const at = '2026-12-12T12:10:00.000Z';
  try {
    const legacyId = createRecordId(),
      legacyPayload = JSON.stringify({ recipeId: ids.recipe, old: true });
    db.run(
      "INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at,payload_version) VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(sequence_no),0)+1 FROM sync_outbox WHERE device_id=?),'recipe.item.created',?,?,?, ?,1)",
      [legacyId, ids.org, ids.device, 'recipe', ids.recipe, ids.device, legacyPayload, at, at, at],
    );
    db.run(
      "CREATE TRIGGER reject_core_event BEFORE INSERT ON sync_outbox WHEN NEW.event_type='customer.create' BEGIN SELECT RAISE(ABORT,'OUTBOX_REJECTED'); END",
    );
    const customer = createRecordId();
    assert.throws(() =>
      db.run('INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
        createRecordId(),
        JSON.stringify({
          operation: 'create',
          customerId: customer,
          organizationId: ids.org,
          deviceId: ids.device,
          userId: ids.user,
          code: 'ROLLBACK',
          name: 'Rollback Guest',
          outboxId: createRecordId(),
        }),
        at,
      ]),
    );
    assert.equal(sqliteAll(db, 'SELECT id FROM customers WHERE id=?', [customer]).length, 0);
    assert.equal(sqliteAll(db, 'SELECT id FROM pos_customer_write_requests').length, 0);
    assert.equal(
      sqliteAll<{ payload: string }>(db, 'SELECT payload FROM sync_outbox WHERE id=?', [
        legacyId,
      ])[0]!.payload,
      legacyPayload,
    );
  } finally {
    db.close();
  }
});

test('core producer failures roll back ingredient and complete recipe version writes', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const at = '2026-12-12T12:20:00.000Z';
  try {
    db.run(
      "CREATE TRIGGER reject_core_events BEFORE INSERT ON sync_outbox WHEN NEW.event_type IN ('ingredient.created','recipe.version.created') BEGIN SELECT RAISE(ABORT,'OUTBOX_REJECTED'); END",
    );
    const ingredient = createRecordId();
    assert.throws(() =>
      db.run(
        'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at,last_changed_by,last_changed_device_id) VALUES(?,?,?,?,?,1,?,?,?,?)',
        [ingredient, ids.org, 'ROLLBACK', 'Rollback', ids.unit, at, at, ids.user, ids.device],
      ),
    );
    assert.equal(sqliteAll(db, 'SELECT id FROM ingredients WHERE id=?', [ingredient]).length, 0);
    const recipe = createRecordId();
    assert.throws(() =>
      db.run(
        'INSERT INTO recipe_version_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
        [
          createRecordId(),
          JSON.stringify({
            recipeId: recipe,
            organizationId: ids.org,
            variantId: ids.variant,
            actorUserId: ids.user,
            deviceId: ids.device,
            outboxId: createRecordId(),
            items: [{ id: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 1000 }],
          }),
          at,
        ],
      ),
    );
    assert.equal(sqliteAll(db, 'SELECT id FROM recipes WHERE id=?', [recipe]).length, 0);
    assert.equal(
      sqliteAll(db, 'SELECT id FROM recipe_items WHERE recipe_id=?', [recipe]).length,
      0,
    );
    assert.equal(sqliteAll(db, 'SELECT id FROM recipe_version_write_requests').length, 0);
  } finally {
    db.close();
  }
});

test('migration 020 leaves pre-existing v1 core outbox payloads unchanged', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-core-v1-preserve-'));
  try {
    for (const file of (await readdir(migrationsPath)).filter((name) =>
      /^0(?:0[1-9]|1[0-9])_.*\.sql$/.test(name),
    ))
      await copyFile(path.join(migrationsPath, file), path.join(directory, file));
    migrateSqlite(db, directory);
    const ids = seedBase(db);
    const eventId = createRecordId(),
      payload = JSON.stringify({ id: ids.ingredient, legacy: 'keep' });
    db.run(
      "INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(sequence_no),0)+1 FROM sync_outbox WHERE device_id=?),'ingredient.updated',?,?,?,?)",
      [
        eventId,
        ids.org,
        ids.device,
        'ingredient',
        ids.ingredient,
        ids.device,
        payload,
        now,
        now,
        now,
      ],
    );
    await copyFile(
      path.join(migrationsPath, '020_core_event_producers_v2.sql'),
      path.join(directory, '020_core_event_producers_v2.sql'),
    );
    migrateSqlite(db, directory);
    const saved = sqliteAll<{ payload: string; payload_version: number }>(
      db,
      'SELECT payload,payload_version FROM sync_outbox WHERE id=?',
      [eventId],
    )[0]!;
    assert.equal(saved.payload, payload);
    assert.equal(saved.payload_version, 1);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('POS draft save persists the order and replaces its items atomically through the local outbox', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const orderId = createRecordId();
  const save = (itemId: string, note: string, total: number) => {
    const at = '2026-12-11T00:00:00.000Z';
    const payload = {
      orderId,
      organizationId: ids.org,
      branchId: ids.branch,
      deviceId: ids.device,
      userId: ids.user,
      orderNumber: 'A-20261211-001',
      idempotencyKey: createRecordId(),
      orderType: 'takeaway',
      tableId: null,
      customerId: null,
      customerName: null,
      customerPhone: null,
      deliveryAddress: null,
      deliveryRecipient: null,
      deliveryFeeMinor: 0,
      discountMinor: 0,
      subtotalMinor: total,
      taxMinor: 0,
      totalMinor: total,
      stockLocationId: ids.location,
      outboxId: createRecordId(),
      deliveryId: createRecordId(),
      items: [
        {
          id: itemId,
          variantId: ids.variant,
          quantity: 1,
          unitPriceMinor: total,
          lineTotalMinor: total,
          productName: 'Rice bowl',
          variantName: 'Regular',
          notes: note,
          discountMinor: 0,
          taxMinor: 0,
          taxRateName: null,
          taxRateBasisPoints: 0,
          modifiers: [],
        },
      ],
    };
    db.run('INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify(payload),
      at,
    ]);
  };
  const firstItem = createRecordId();
  save(firstItem, 'no onions', 50_000);
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      "SELECT COUNT(*) count FROM orders WHERE id=? AND status='draft'",
      [orderId],
    )[0]?.count,
    1,
  );
  assert.equal(
    sqliteAll<{ notes: string }>(db, 'SELECT notes FROM order_items WHERE order_id=?', [orderId])[0]
      ?.notes,
    'no onions',
  );
  save(createRecordId(), 'extra sauce', 60_000);
  assert.equal(
    sqliteAll<{ notes: string }>(db, 'SELECT notes FROM order_items WHERE order_id=?', [orderId])[0]
      ?.notes,
    'extra sauce',
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      'SELECT COUNT(*) count FROM sync_outbox WHERE aggregate_id=?',
      [orderId],
    )[0]?.count,
    2,
  );
  assert.equal(
    sqliteAll<{ id: string }>(db, 'SELECT id FROM order_draft_write_requests').length,
    0,
  );
  db.close();
});

test('offline POS customer create and edit persist outbox changes in the same SQLite write', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const customerId = createRecordId();
  const save = (operation: 'create' | 'update', name: string) =>
    db.run('INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)', [
      createRecordId(),
      JSON.stringify({
        operation,
        customerId,
        organizationId: ids.org,
        deviceId: ids.device,
        code: `POS-${customerId.slice(0, 8)}`,
        name,
        phone: '03001234567',
        email: null,
        outboxId: createRecordId(),
      }),
      '2026-12-11T00:00:00.000Z',
    ]);
  save('create', 'Ayesha Khan');
  save('update', 'Ayesha K.');
  assert.equal(
    sqliteAll<{ name: string }>(db, 'SELECT name FROM customers WHERE id=?', [customerId])[0]?.name,
    'Ayesha K.',
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      'SELECT COUNT(*) count FROM sync_outbox WHERE aggregate_id=?',
      [customerId],
    )[0]?.count,
    2,
  );
  assert.equal(
    sqliteAll<{ count: number }>(db, 'SELECT COUNT(*) count FROM pos_customer_write_requests')[0]
      ?.count,
    0,
  );
  db.close();
});

test('POS checkout shortage and invalid payment roll back all side effects', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 500_000n,
    unitCostScaled: 2_000_000n,
  });
  const checkout = (amountMinor: number) =>
    db.run(
      'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        createRecordId(),
        ids.org,
        ids.order,
        ids.user,
        JSON.stringify([
          {
            id: createRecordId(),
            method: 'cash',
            amountMinor,
            tenderedMinor: amountMinor,
          },
        ]),
        '2026-12-11T00:00:00.000Z',
      ],
    );
  assert.throws(() => checkout(50_000), /INSUFFICIENT_STOCK/);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'draft',
  );
  assert.equal(
    sqliteAll<{ id: string }>(db, 'SELECT id FROM order_payments WHERE order_id=?', [ids.order])
      .length,
    0,
  );
  assert.equal(
    sqliteAll<{ id: string }>(db, 'SELECT id FROM sync_outbox WHERE aggregate_id=?', [ids.order])
      .length,
    0,
  );
  assert.equal(
    sqliteAll<{ id: string }>(
      db,
      'SELECT id FROM order_item_recipe_snapshots WHERE order_item_id=?',
      [ids.item],
    ).length,
    0,
  );
  assert.throws(() => checkout(49_999), /PAYMENT_TOTAL_MISMATCH/);
  db.close();
});

test('POS void records a full refund, restores consumed stock and preserves reversal links atomically', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  for (const [ingredientId, unitCost] of [
    [ids.ingredient, 2_000_000n],
    [ids.ingredient2, 3_000_000n],
  ] as const)
    receiveStock(db, {
      organizationId: ids.org,
      locationId: ids.location,
      ingredientId,
      sourceType: 'purchase',
      sourceId: createRecordId(),
      quantityScaled: 500_000n,
      unitCostScaled: unitCost,
    });
  const at = '2026-12-11T00:00:00.000Z';
  db.run(
    'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        { id: createRecordId(), method: 'cash', amountMinor: 50_000, tenderedMinor: 50_000 },
      ]),
      at,
    ],
  );
  const payment = sqliteAll<{ id: string; amount_minor: number; method: string }>(
    db,
    'SELECT id,amount_minor,method FROM order_payments WHERE order_id=?',
    [ids.order],
  )[0]!;
  assert.throws(
    () =>
      db.run(
        'INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?,?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.order,
          ids.user,
          JSON.stringify([
            {
              id: createRecordId(),
              paymentId: payment.id,
              amountMinor: payment.amount_minor - 1,
              method: payment.method,
            },
          ]),
          at,
        ],
      ),
    /REFUND_TOTAL_MISMATCH/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'finalized',
  );
  db.run(
    'INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        {
          id: createRecordId(),
          paymentId: payment.id,
          amountMinor: payment.amount_minor,
          method: payment.method,
        },
      ]),
      at,
    ],
  );
  assert.equal(
    sqliteAll<{ status: string; payment_status: string }>(
      db,
      'SELECT status,payment_status FROM orders WHERE id=?',
      [ids.order],
    )[0]?.status,
    'voided',
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM order_payments WHERE id=?', [
      payment.id,
    ])[0]?.status,
    'refunded',
  );
  assert.equal(
    sqliteAll<{ count: number }>(db, 'SELECT COUNT(*) count FROM order_refunds WHERE order_id=?', [
      ids.order,
    ])[0]?.count,
    1,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [ids.location, ids.ingredient],
    )[0]?.quantity_scaled,
    500_000,
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      "SELECT COUNT(*) count FROM stock_movements WHERE source_type='sale_reversal' AND source_id=? AND reversal_of_id IS NOT NULL",
      [ids.order],
    )[0]?.count,
    2,
  );
  assert.equal(
    sqliteAll<{ event_type: string }>(
      db,
      'SELECT event_type FROM sync_outbox WHERE aggregate_id=? ORDER BY sequence_no DESC LIMIT 1',
      [ids.order],
    )[0]?.event_type,
    'order.voided',
  );
  const voidEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE aggregate_id=? AND event_type='order.voided'",
    [ids.order],
  )[0];
  assert.equal(voidEvent?.payload_version, 2);
  assert.equal(
    JSON.parse(voidEvent!.payload).inventoryResults.length,
    JSON.parse(voidEvent!.payload).reversalMovements.length,
  );
  assert.deepEqual(validateSyncPayloadContract('order.voided', 2, JSON.parse(voidEvent!.payload)), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  db.close();
});

test('POS void supports completed paid orders, captures audit reason, and preserves exact inventory_value_minor across multiple orders', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  for (const [ingredientId, unitCost] of [
    [ids.ingredient, 2_000_000n],
    [ids.ingredient2, 3_000_000n],
  ] as const)
    receiveStock(db, {
      organizationId: ids.org,
      locationId: ids.location,
      ingredientId,
      sourceType: 'purchase',
      sourceId: createRecordId(),
      quantityScaled: 1_000_000n,
      unitCostScaled: unitCost,
    });
  const at = '2026-12-29T10:00:00.000Z';
  const order2 = createRecordId();
  const item2 = createRecordId();
  db.run(
    `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,payment_status,subtotal_minor,tax_minor,total_minor,idempotency_key,stock_location_id,created_by,created_at,updated_at)
     VALUES(?,?,?,?,'ORD-2','dine_in','draft','unpaid',50000,0,50000,?,?,?, ?,?)`,
    [order2, ids.org, ids.branch, ids.device, createRecordId(), ids.location, ids.user, at, at],
  );
  db.run(
    `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,created_at,updated_at)
     VALUES(?,?,?,?,1,50000,50000,?,?)`,
    [item2, ids.org, order2, ids.variant, at, at],
  );
  // Finalize & complete order 1 (leaves order 2 as an extra historical order later)
  db.run(
    'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        { id: createRecordId(), method: 'cash', amountMinor: 50_000, tenderedMinor: 50_000 },
      ]),
      at,
    ],
  );
  db.run(
    'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      order2,
      ids.user,
      JSON.stringify([
        { id: createRecordId(), method: 'cash', amountMinor: 50_000, tenderedMinor: 50_000 },
      ]),
      at,
    ],
  );
  const valBeforeVoid = sqliteAll<{ inventory_value_minor: number }>(
    db,
    'SELECT inventory_value_minor FROM inventory_costs WHERE location_id=? AND ingredient_id=?',
    [ids.location, ids.ingredient],
  )[0]!.inventory_value_minor;
  const soldValue = sqliteAll<{ quantity_scaled: number; unit_cost_scaled: number }>(
    db,
    `SELECT s.quantity_scaled,s.unit_cost_scaled FROM order_item_recipe_snapshots s
     JOIN order_items oi ON oi.id=s.order_item_id WHERE oi.order_id=? AND s.ingredient_id=?`,
    [ids.order, ids.ingredient],
  )[0]!;
  const expectedRestoreMinor = Math.round(
    (soldValue.quantity_scaled * soldValue.unit_cost_scaled) / 1_000_000_000_000,
  );
  db.run("UPDATE orders SET status='completed',last_actor_user_id=?,updated_at=? WHERE id=?", [
    ids.user,
    at,
    ids.order,
  ]);
  db.run(
    `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
     VALUES(?,?,?,'order.voided','order',?,?,?,?,?)`,
    [
      createRecordId(),
      ids.org,
      ids.user,
      ids.order,
      'Customer cancelled completed order',
      at,
      at,
      at,
    ],
  );
  const payment = sqliteAll<{ id: string; amount_minor: number; method: string }>(
    db,
    'SELECT id,amount_minor,method FROM order_payments WHERE order_id=?',
    [ids.order],
  )[0]!;
  db.run(
    'INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        {
          id: createRecordId(),
          paymentId: payment.id,
          amountMinor: payment.amount_minor,
          method: payment.method,
        },
      ]),
      at,
    ],
  );
  assert.equal(
    sqliteAll<{ status: string; payment_status: string }>(
      db,
      'SELECT status,payment_status FROM orders WHERE id=?',
      [ids.order],
    )[0]?.status,
    'voided',
  );
  const valAfterVoid = sqliteAll<{ inventory_value_minor: number }>(
    db,
    'SELECT inventory_value_minor FROM inventory_costs WHERE location_id=? AND ingredient_id=?',
    [ids.location, ids.ingredient],
  )[0]!.inventory_value_minor;
  assert.equal(valAfterVoid, valBeforeVoid + expectedRestoreMinor);
  const voidEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE aggregate_id=? AND event_type='order.voided'",
    [ids.order],
  )[0]!;
  const parsed = JSON.parse(voidEvent.payload);
  assert.equal(parsed.reason, 'Customer cancelled completed order');
  assert.deepEqual(validateSyncPayloadContract('order.voided', 2, parsed), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  db.close();
});

test('completed POS orders release their dining table and create a sync event', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  db.run('UPDATE orders SET stock_location_id=?,created_by=? WHERE id=?', [
    ids.location,
    ids.user,
    ids.order,
  ]);
  for (const ingredientId of [ids.ingredient, ids.ingredient2])
    receiveStock(db, {
      organizationId: ids.org,
      locationId: ids.location,
      ingredientId,
      sourceType: 'purchase',
      sourceId: createRecordId(),
      quantityScaled: 500_000n,
      unitCostScaled: 1_000_000n,
    });
  const at = '2026-12-11T00:00:00.000Z';
  db.run(
    'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.order,
      ids.user,
      JSON.stringify([
        { id: createRecordId(), method: 'cash', amountMinor: 50_000, tenderedMinor: 50_000 },
      ]),
      at,
    ],
  );
  db.run("UPDATE orders SET status='completed',last_actor_user_id=?,updated_at=? WHERE id=?", [
    ids.user,
    at,
    ids.order,
  ]);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM orders WHERE id=?', [ids.order])[0]
      ?.status,
    'completed',
  );
  assert.equal(
    sqliteAll<{ event_type: string }>(
      db,
      'SELECT event_type FROM sync_outbox WHERE aggregate_id=? ORDER BY sequence_no DESC LIMIT 1',
      [ids.order],
    )[0]?.event_type,
    'order.completed',
  );
  assert.equal(
    sqliteAll<{ count: number }>(
      db,
      "SELECT COUNT(*) count FROM order_status_history WHERE order_id=? AND to_status='completed'",
      [ids.order],
    )[0]?.count,
    1,
  );
  db.close();
});

test('transfer shipment uses source WAC and supports atomic partial receipts without overshipping', async () => {
  const db = await createDb();
  const ids = seedBase(db);
  const destination = createRecordId(),
    transit = createRecordId(),
    transfer = createRecordId(),
    transferItem = createRecordId();
  const now = Date.now();
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    destination,
    ids.org,
    ids.branch2,
    'B-STOCK',
    'Branch B',
    'branch',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    transit,
    ids.org,
    null,
    'T-1',
    'Transfer transit',
    'transit',
    'active',
    now,
    now,
  ]);
  for (const location of [destination, transit]) {
    db.run('INSERT INTO inventory_balances VALUES(?,?,?,?,?,?)', [
      createRecordId(),
      ids.org,
      location,
      ids.ingredient,
      0,
      now,
    ]);
    db.run('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,?,?)', [
      createRecordId(),
      ids.org,
      location,
      ids.ingredient,
      0,
      0,
      0,
      now,
    ]);
  }
  receiveStock(db, {
    organizationId: ids.org,
    locationId: ids.location,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 1_000_000n,
    unitCostScaled: 1_500_000n,
  });
  db.run(
    'INSERT INTO stock_transfers(id,organization_id,source_location_id,destination_location_id,transit_location_id,transfer_number,status,shipped_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [transfer, ids.org, ids.location, destination, transit, 'TR-1', 'draft', null, now, now],
  );
  db.run(
    'INSERT INTO stock_transfer_items(id,organization_id,stock_transfer_id,ingredient_id,shipped_quantity_scaled,source_cost_scaled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    [transferItem, ids.org, transfer, ids.ingredient, 1_000_000, 0, now, now],
  );
  shipStockTransfer(db, transfer);
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=?',
      [transit],
    )[0]?.quantity_scaled,
    1_000_000,
  );
  receiveStockTransfer(db, {
    transferId: transfer,
    receiptNumber: 'RC-1',
    receivedBy: ids.user,
    items: [{ transferItemId: transferItem, quantityScaled: 300_000n }],
  });
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'partially_received',
  );
  assert.throws(
    () =>
      receiveStockTransfer(db, {
        transferId: transfer,
        receiptNumber: 'RC-OVER',
        receivedBy: ids.user,
        items: [{ transferItemId: transferItem, quantityScaled: 800_000n }],
      }),
    /OVER_RECEIPT/,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=?',
      [destination],
    )[0]?.quantity_scaled,
    300_000,
  );
  receiveStockTransfer(db, {
    transferId: transfer,
    receiptNumber: 'RC-2',
    receivedBy: ids.user,
    items: [{ transferItemId: transferItem, quantityScaled: 700_000n }],
  });
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'received',
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=?',
      [transit],
    )[0]?.quantity_scaled,
    0,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number; average_cost_scaled: number }>(
      db,
      'SELECT quantity_scaled,average_cost_scaled FROM inventory_costs WHERE location_id=?',
      [destination],
    )[0]?.average_cost_scaled,
    1_500_000,
  );
  assert.equal(
    sqliteAll<{ inventory_value_minor: number }>(
      db,
      'SELECT inventory_value_minor FROM inventory_costs WHERE location_id=?',
      [destination],
    )[0]?.inventory_value_minor,
    2,
  );
  db.close();
});

test('file-backed SQLite initialization persists migration history', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'restaurant-db-'));
  try {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    migrateSqlite(db, migrationsPath);
    const file = path.join(dir, 'db.sqlite');
    const { writeFile, readFile } = await import('node:fs/promises');
    await writeFile(file, Buffer.from(db.export()));
    db.close();
    const reopened = new SQL.Database(await readFile(file));
    assert.equal(sqliteStatus(reopened, migrationsPath).length, 29);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('offline transfer lifecycle records dispatch, partial usable/damaged/missing receipt and audited resolution atomically', async () => {
  const db = await createDb();
  const ids = seedBase(db),
    warehouse = createRecordId(),
    destination = createRecordId();
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    warehouse,
    ids.org,
    null,
    'WH',
    'Warehouse',
    'warehouse',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    destination,
    ids.org,
    ids.branch2,
    'B-STOCK',
    'Branch B Stock',
    'branch',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO user_branch_access VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    ids.user,
    ids.branch2,
    now,
    now,
  ]);
  const role = createRecordId();
  db.run('INSERT INTO roles VALUES(?,?,?,?,?,?)', [role, ids.org, 'Owner', null, now, now]);
  db.run('INSERT INTO user_roles VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    ids.user,
    role,
    now,
    now,
  ]);
  for (const code of [
    'transfers.create',
    'transfers.submit',
    'transfers.approve',
    'transfers.dispatch',
    'transfers.receive',
    'transfers.warehouse',
    'transfers.branch_to_branch',
    'transfers.branch_to_warehouse',
    'transfers.cancel',
    'transfers.discrepancy.resolve',
  ]) {
    const permission = sqliteAll<{ id: string }>(db, 'SELECT id FROM permissions WHERE code=?', [
      code,
    ])[0]!;
    db.run('INSERT INTO role_permissions VALUES(?,?,?,?,?)', [
      createRecordId(),
      role,
      permission.id,
      now,
      now,
    ]);
  }
  const unassignedBranch = createRecordId(),
    unassignedLocation = createRecordId();
  db.run('INSERT INTO branches VALUES(?,?,?,?,?,?,?,?)', [
    unassignedBranch,
    ids.org,
    'C',
    'Branch C',
    'Asia/Karachi',
    'active',
    now,
    now,
  ]);
  db.run('INSERT INTO stock_locations VALUES(?,?,?,?,?,?,?,?,?)', [
    unassignedLocation,
    ids.org,
    unassignedBranch,
    'C-STOCK',
    'Branch C Stock',
    'branch',
    'active',
    now,
    now,
  ]);
  assert.throws(
    () =>
      db.run('INSERT INTO transfer_write_requests VALUES(?,?,?,?,?,?)', [
        createRecordId(),
        ids.org,
        ids.user,
        ids.device,
        JSON.stringify({
          transferId: createRecordId(),
          transitId: createRecordId(),
          eventId: createRecordId(),
          transferNumber: 'TR-UNAUTHORIZED',
          sourceId: warehouse,
          destinationId: unassignedLocation,
          items: [{ itemId: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 1 }],
        }),
        now,
      ]),
    /TRANSFER_DESTINATION_FORBIDDEN/,
  );
  db.run('INSERT INTO inventory_balances VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    warehouse,
    ids.ingredient,
    0,
    now,
  ]);
  db.run('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    warehouse,
    ids.ingredient,
    0,
    0,
    0,
    now,
  ]);
  receiveStock(db, {
    organizationId: ids.org,
    locationId: warehouse,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 100_000_000n,
    unitCostScaled: 2_500_000n,
  });
  const transfer = createRecordId(),
    transit = createRecordId(),
    item = createRecordId();
  db.run('INSERT INTO transfer_write_requests VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    ids.user,
    ids.device,
    JSON.stringify({
      transferId: transfer,
      transitId: transit,
      eventId: createRecordId(),
      transferNumber: 'TR-OFFLINE-1',
      sourceId: warehouse,
      destinationId: destination,
      notes: 'Chilled stock',
      items: [{ itemId: item, ingredientId: ids.ingredient, quantityScaled: 100_000_000 }],
    }),
    now,
  ]);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'draft',
  );
  db.run(
    'INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, transfer, ids.device, now],
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'submitted',
  );
  db.run(
    'INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, transfer, ids.device, now],
  );
  db.run(
    'INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      JSON.stringify({ transferId: transfer, deviceId: ids.device, eventId: createRecordId() }),
      now,
    ],
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [warehouse, ids.ingredient],
    )[0]?.quantity_scaled,
    0,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [transit, ids.ingredient],
    )[0]?.quantity_scaled,
    100_000_000,
  );
  assert.throws(
    () =>
      db.run(
        'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.user,
          JSON.stringify({
            transferId: transfer,
            receiptId: createRecordId(),
            receiptNumber: 'RCV-OVER',
            deviceId: ids.device,
            items: [
              {
                transferItemId: item,
                receiptItemId: createRecordId(),
                usableScaled: 101_000_000,
                damagedScaled: 0,
                missingScaled: 0,
              },
            ],
          }),
          now,
        ],
      ),
    /TRANSFER_RECEIPT_QUANTITY_INVALID/,
  );
  const firstReceipt = createRecordId();
  db.run(
    'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      JSON.stringify({
        transferId: transfer,
        receiptId: firstReceipt,
        receiptNumber: 'RCV-OFFLINE-1',
        deviceId: ids.device,
        eventId: createRecordId(),
        items: [
          {
            transferItemId: item,
            receiptItemId: createRecordId(),
            usableScaled: 60_000_000,
            damagedScaled: 0,
            missingScaled: 0,
            notes: 'First partial receipt',
          },
        ],
      }),
      now,
    ],
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'partially_received',
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [destination, ids.ingredient],
    )[0]?.quantity_scaled,
    60_000_000,
  );
  const receipt = createRecordId();
  db.run(
    'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      JSON.stringify({
        transferId: transfer,
        receiptId: receipt,
        receiptNumber: 'RCV-OFFLINE-2',
        deviceId: ids.device,
        eventId: createRecordId(),
        items: [
          {
            transferItemId: item,
            receiptItemId: createRecordId(),
            usableScaled: 35_000_000,
            damagedScaled: 3_000_000,
            missingScaled: 2_000_000,
            notes: '3 kg spoiled; 2 kg not delivered',
            reason: 'Transit discrepancy',
          },
        ],
      }),
      now,
    ],
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [destination, ids.ingredient],
    )[0]?.quantity_scaled,
    95_000_000,
  );
  assert.equal(
    sqliteAll<{ average_cost_scaled: number }>(
      db,
      'SELECT average_cost_scaled FROM inventory_costs WHERE location_id=? AND ingredient_id=?',
      [destination, ids.ingredient],
    )[0]?.average_cost_scaled,
    2_500_000,
  );
  const recordedReceipt = sqliteAll<{
    damaged_quantity_scaled: number;
    missing_quantity_scaled: number;
  }>(
    db,
    'SELECT damaged_quantity_scaled,missing_quantity_scaled FROM stock_transfer_receipt_items WHERE stock_transfer_receipt_id=?',
    [receipt],
  )[0];
  assert.equal(recordedReceipt?.damaged_quantity_scaled, 3_000_000);
  assert.equal(recordedReceipt?.missing_quantity_scaled, 2_000_000);
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [transit, ids.ingredient],
    )[0]?.quantity_scaled,
    0,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'discrepancy_review',
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_transfer_discrepancies WHERE stock_transfer_id=? AND status='open'",
      [transfer],
    )[0]?.n,
    2,
  );
  for (const d of sqliteAll<{ id: string }>(
    db,
    'SELECT id FROM stock_transfer_discrepancies WHERE stock_transfer_id=?',
    [transfer],
  ))
    db.run('INSERT INTO transfer_resolution_requests VALUES(?,?,?,?,?,?,?)', [
      createRecordId(),
      ids.org,
      ids.user,
      d.id,
      ids.device,
      'Supplier claim filed',
      now,
    ]);
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      transfer,
    ])[0]?.status,
    'received',
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM sync_outbox WHERE aggregate_id=?', [
      transfer,
    ])[0]?.n,
    6,
  );
  const transferEvents = sqliteAll<{
    event_type: string;
    payload_version: number;
    payload: string;
    id: string;
    idempotency_key: string;
  }>(
    db,
    'SELECT event_type,payload_version,payload,id,idempotency_key FROM sync_outbox WHERE aggregate_id=? ORDER BY sequence_no',
    [transfer],
  );
  assert.deepEqual(
    transferEvents.map((event) => event.event_type),
    [
      'transfer.created',
      'transfer.submitted',
      'transfer.approved',
      'transfer.dispatched',
      'transfer.receipt.created',
      'transfer.receipt.created',
    ],
  );
  for (const event of transferEvents) {
    assert.equal(
      event.payload_version,
      2,
      `${event.event_type} payload version was ${event.payload_version}`,
    );
    const payload = JSON.parse(event.payload) as Record<string, unknown>;
    assert.equal(payload.eventId, event.id);
    assert.equal(payload.idempotencyKey, event.idempotency_key);
    assert.deepEqual(validateSyncPayloadContract(event.event_type, 2, JSON.parse(event.payload)), {
      valid: true,
      error: null,
      materializationReady: true,
    });
  }
  const dispatchPayload = JSON.parse(transferEvents[3]!.payload) as Record<string, unknown>;
  assert.equal(
    dispatchPayload.eventId,
    sqliteAll<{ id: string }>(
      db,
      "SELECT id FROM sync_outbox WHERE event_type='transfer.dispatched' AND aggregate_id=?",
      [transfer],
    )[0]?.id,
  );
  assert.equal(
    (dispatchPayload.lines as Array<Record<string, unknown>>)[0]?.sourceCostScaled,
    2_500_000,
  );
  assert.equal((dispatchPayload.movementReferences as unknown[]).length, 2);
  const receipts = transferEvents
    .slice(4)
    .map((event) => JSON.parse(event.payload) as Record<string, unknown>);
  assert.deepEqual(
    (receipts[0]!.lines as Array<Record<string, unknown>>).map((line) => [
      line.usableQuantityScaled,
      line.damagedQuantityScaled,
      line.missingQuantityScaled,
    ]),
    [[60_000_000, 0, 0]],
  );
  assert.deepEqual(
    (receipts[1]!.lines as Array<Record<string, unknown>>).map((line) => [
      line.usableQuantityScaled,
      line.damagedQuantityScaled,
      line.missingQuantityScaled,
    ]),
    [[35_000_000, 3_000_000, 2_000_000]],
  );
  assert.equal((receipts[1]!.discrepancies as unknown[]).length, 2);
  const resolvedEvents = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='transfer.discrepancy.resolved'",
  );
  assert.equal(resolvedEvents.length, 2);
  for (const event of resolvedEvents) {
    assert.equal(event.payload_version, 2);
    assert.equal(
      validateSyncPayloadContract('transfer.discrepancy.resolved', 2, JSON.parse(event.payload))
        .valid,
      true,
    );
    assert.deepEqual(
      (JSON.parse(event.payload) as Record<string, unknown>).correctionMovementIds,
      [],
    );
  }
  receiveStock(db, {
    organizationId: ids.org,
    locationId: warehouse,
    ingredientId: ids.ingredient,
    sourceType: 'purchase',
    sourceId: createRecordId(),
    quantityScaled: 2_000_000n,
    unitCostScaled: 2_500_000n,
  });
  const cancelledTransfer = createRecordId();
  db.run('INSERT INTO transfer_write_requests VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    ids.user,
    ids.device,
    JSON.stringify({
      transferId: cancelledTransfer,
      transitId: createRecordId(),
      eventId: createRecordId(),
      transferNumber: 'TR-CANCEL',
      sourceId: warehouse,
      destinationId: destination,
      notes: null,
      items: [
        { itemId: createRecordId(), ingredientId: ids.ingredient, quantityScaled: 1_000_000 },
      ],
    }),
    now,
  ]);
  db.run(
    'INSERT INTO transfer_cancel_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, cancelledTransfer, ids.device, now],
  );
  const cancelEvent = sqliteAll<{ payload_version: number; payload: string }>(
    db,
    "SELECT payload_version,payload FROM sync_outbox WHERE event_type='transfer.cancelled' AND aggregate_id=?",
    [cancelledTransfer],
  )[0]!;
  assert.equal(cancelEvent.payload_version, 2);
  assert.deepEqual(
    validateSyncPayloadContract('transfer.cancelled', 2, JSON.parse(cancelEvent.payload)),
    { valid: true, error: null, materializationReady: true },
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      cancelledTransfer,
    ])[0]?.n,
    0,
  );

  const rollbackTransfer = createRecordId(),
    rollbackItem = createRecordId();
  db.run('INSERT INTO transfer_write_requests VALUES(?,?,?,?,?,?)', [
    createRecordId(),
    ids.org,
    ids.user,
    ids.device,
    JSON.stringify({
      transferId: rollbackTransfer,
      transitId: createRecordId(),
      eventId: createRecordId(),
      transferNumber: 'TR-ROLLBACK',
      sourceId: warehouse,
      destinationId: destination,
      notes: null,
      items: [{ itemId: rollbackItem, ingredientId: ids.ingredient, quantityScaled: 1_000_000 }],
    }),
    now,
  ]);
  db.run(
    'INSERT INTO transfer_submit_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, rollbackTransfer, ids.device, now],
  );
  db.run(
    'INSERT INTO transfer_approval_requests(id,organization_id,user_id,transfer_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, rollbackTransfer, ids.device, now],
  );
  db.exec(
    "CREATE TRIGGER fail_transfer_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='transfer.dispatched' BEGIN SELECT RAISE(ABORT,'OUTBOX_FAIL'); END;",
  );
  const sourceBeforeFailedDispatch = sqliteAll<{ quantity_scaled: number }>(
    db,
    'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
    [warehouse, ids.ingredient],
  )[0]?.quantity_scaled;
  assert.throws(
    () =>
      db.run(
        'INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.user,
          JSON.stringify({
            transferId: rollbackTransfer,
            deviceId: ids.device,
            eventId: createRecordId(),
          }),
          now,
        ],
      ),
    /OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ status: string }>(db, 'SELECT status FROM stock_transfers WHERE id=?', [
      rollbackTransfer,
    ])[0]?.status,
    'approved',
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [warehouse, ids.ingredient],
    )[0]?.quantity_scaled,
    sourceBeforeFailedDispatch,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      rollbackTransfer,
    ])[0]?.n,
    0,
  );
  db.exec('DROP TRIGGER fail_transfer_outbox');
  const dispatchRequestEventId = createRecordId();
  db.run(
    'INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [
      createRecordId(),
      ids.org,
      ids.user,
      JSON.stringify({
        transferId: rollbackTransfer,
        deviceId: ids.device,
        eventId: dispatchRequestEventId,
      }),
      now,
    ],
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      rollbackTransfer,
    ])[0]?.n,
    2,
  );
  assert.throws(
    () =>
      db.run(
        'INSERT INTO transfer_dispatch_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
        [
          createRecordId(),
          ids.org,
          ids.user,
          JSON.stringify({
            transferId: rollbackTransfer,
            deviceId: ids.device,
            eventId: dispatchRequestEventId,
          }),
          now,
        ],
      ),
    /TRANSFER_NOT_APPROVED/,
  );
  db.exec(
    "CREATE TRIGGER fail_transfer_receipt_outbox BEFORE INSERT ON sync_outbox WHEN NEW.event_type='transfer.receipt.created' BEGIN SELECT RAISE(ABORT,'RECEIPT_OUTBOX_FAIL'); END;",
  );
  const rollbackReceipt = createRecordId(),
    rollbackReceiptItem = createRecordId();
  const rollbackReceiptEvent = createRecordId();
  const rollbackReceiptPayload = JSON.stringify({
    transferId: rollbackTransfer,
    receiptId: rollbackReceipt,
    receiptNumber: 'RCV-ROLLBACK',
    deviceId: ids.device,
    eventId: rollbackReceiptEvent,
    items: [
      {
        transferItemId: rollbackItem,
        receiptItemId: rollbackReceiptItem,
        usableScaled: 1_000_000,
        damagedScaled: 0,
        missingScaled: 0,
      },
    ],
  });
  assert.throws(
    () =>
      db.run(
        'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
        [createRecordId(), ids.org, ids.user, rollbackReceiptPayload, now],
      ),
    /RECEIPT_OUTBOX_FAIL/,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_transfer_receipts WHERE id=?', [
      rollbackReceipt,
    ])[0]?.n,
    0,
  );
  assert.equal(
    sqliteAll<{ quantity_scaled: number }>(
      db,
      'SELECT quantity_scaled FROM inventory_balances WHERE location_id=? AND ingredient_id=?',
      [destination, ids.ingredient],
    )[0]?.quantity_scaled,
    95_000_000,
  );
  db.exec('DROP TRIGGER fail_transfer_receipt_outbox');
  db.run(
    'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
    [createRecordId(), ids.org, ids.user, rollbackReceiptPayload, now],
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_transfer_receipts WHERE id=?', [
      rollbackReceipt,
    ])[0]?.n,
    1,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_id=? AND source_type='transfer_receipt'",
      [rollbackTransfer],
    )[0]?.n,
    2,
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM sync_outbox WHERE event_type='transfer.receipt.created' AND json_extract(payload,'$.receiptId')=?",
      [rollbackReceipt],
    )[0]?.n,
    1,
  );
  assert.throws(() =>
    db.run(
      'INSERT INTO transfer_receipt_requests(id,organization_id,user_id,payload_json,created_at) VALUES(?,?,?,?,?)',
      [createRecordId(), ids.org, ids.user, rollbackReceiptPayload, now],
    ),
  );
  assert.equal(
    sqliteAll<{ n: number }>(
      db,
      "SELECT COUNT(*) n FROM stock_movements WHERE source_id=? AND source_type='transfer_receipt'",
      [rollbackTransfer],
    )[0]?.n,
    2,
  );
  assert.equal(
    sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) n FROM stock_movements WHERE source_id=?', [
      transfer,
    ])[0]?.n,
    6,
  );
  db.close();
});
