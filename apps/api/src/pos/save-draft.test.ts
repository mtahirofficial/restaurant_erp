import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import { parseScaledDecimal } from '@restaurant/business-logic';
import { loadPosDraft } from './load-draft.js';
import { PosDraftError, savePosDraft, type SavePosDraftScope } from './save-draft.js';
import { checkoutWebPos, parseWebCheckout } from './web-checkout.js';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const org = id(1),
  branch = id(2),
  otherBranch = id(3),
  actor = id(4),
  device = id(5),
  otherDevice = id(6),
  location = id(7),
  ingredient = id(8),
  recipe1 = id(9),
  recipe2 = id(10),
  product1 = id(11),
  product2 = id(12),
  variant1 = id(13),
  variant2 = id(14),
  tax = id(15),
  table1 = id(16),
  table2 = id(17),
  customer = id(18);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE organizations(id TEXT PRIMARY KEY,name TEXT,currency_code TEXT);
    CREATE TABLE branches(id TEXT PRIMARY KEY,organization_id TEXT,code TEXT,name TEXT,status TEXT);
    CREATE TABLE users(id TEXT PRIMARY KEY,organization_id TEXT,display_name TEXT);
    CREATE TABLE branch_settings(organization_id TEXT,branch_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE system_settings(organization_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE stock_locations(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,location_type TEXT,status TEXT);
    CREATE TABLE customers(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,phone TEXT,email TEXT);
    CREATE TABLE dining_tables(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,table_code TEXT,status TEXT);
    CREATE TABLE tax_rates(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,rate_basis_points INTEGER);
    CREATE TABLE products(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,product_type TEXT,is_active INTEGER);
    CREATE TABLE product_variants(id TEXT PRIMARY KEY,organization_id TEXT,product_id TEXT,code TEXT,name TEXT,price_minor INTEGER,is_active INTEGER);
    CREATE TABLE units(id TEXT PRIMARY KEY,organization_id TEXT,code TEXT,name TEXT);
    CREATE TABLE ingredients(id TEXT PRIMARY KEY,organization_id TEXT,base_unit_id TEXT);
    CREATE TABLE recipes(id TEXT PRIMARY KEY,organization_id TEXT,product_variant_id TEXT,yield_quantity TEXT,status TEXT,effective_at TEXT,version INTEGER);
    CREATE TABLE recipe_items(id TEXT PRIMARY KEY,organization_id TEXT,recipe_id TEXT,ingredient_id TEXT,quantity TEXT);
    CREATE TABLE inventory_balances(organization_id TEXT,location_id TEXT,ingredient_id TEXT,quantity TEXT,updated_at TEXT,
      PRIMARY KEY(organization_id,location_id,ingredient_id));
    CREATE TABLE inventory_costs(organization_id TEXT,location_id TEXT,ingredient_id TEXT,quantity TEXT,average_cost_paisa TEXT,
      inventory_value_minor INTEGER,updated_at TEXT,PRIMARY KEY(organization_id,location_id,ingredient_id));
    CREATE TABLE orders(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,device_id TEXT,order_number TEXT,order_type TEXT,
      status TEXT,customer_id TEXT,dining_table_id TEXT,subtotal_minor INTEGER,tax_minor INTEGER,total_minor INTEGER,
      idempotency_key TEXT,customer_name_snapshot TEXT,customer_phone_snapshot TEXT,delivery_address_snapshot TEXT,
      delivery_recipient_name TEXT,delivery_fee_minor INTEGER,discount_minor INTEGER,payment_status TEXT,created_by TEXT,
      checkout_channel TEXT,web_checkout_key TEXT,web_checkout_hash TEXT,created_at TEXT,updated_at TEXT,finalized_at TEXT,
      UNIQUE(organization_id,branch_id,web_checkout_key),UNIQUE(branch_id,order_number),
      CHECK ((checkout_channel='device' AND web_checkout_key IS NULL AND web_checkout_hash IS NULL)
        OR (checkout_channel='web' AND web_checkout_key IS NOT NULL AND web_checkout_hash IS NOT NULL)));
    CREATE TABLE order_items(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,product_variant_id TEXT,quantity INTEGER,
      unit_price_minor INTEGER,line_total_minor INTEGER,product_name_snapshot TEXT,variant_name_snapshot TEXT,sku_snapshot TEXT,
      notes TEXT,line_discount_minor INTEGER,tax_minor INTEGER,tax_rate_basis_points INTEGER,tax_rate_name_snapshot TEXT,
      created_at TEXT,updated_at TEXT);
    CREATE TABLE order_item_modifiers(id TEXT PRIMARY KEY,organization_id TEXT,order_item_id TEXT,name_snapshot TEXT,
      price_delta_minor INTEGER,created_at TEXT);
    CREATE TABLE kitchen_print_jobs(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,order_item_id TEXT);
    CREATE TABLE delivery_details(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT UNIQUE,address TEXT,recipient_name TEXT,
      recipient_phone TEXT,delivery_fee_minor INTEGER,status TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE stock_movements(id TEXT PRIMARY KEY,organization_id TEXT,location_id TEXT,ingredient_id TEXT,quantity_delta TEXT,
      unit_cost_paisa TEXT,source_type TEXT,source_id TEXT,occurred_at TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE order_item_recipe_snapshots(id TEXT PRIMARY KEY,organization_id TEXT,order_item_id TEXT,recipe_id TEXT,
      ingredient_id TEXT,quantity TEXT,unit_cost_paisa TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE order_payments(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,amount_minor INTEGER,method TEXT,status TEXT,
      paid_at TEXT,tendered_minor INTEGER,reference TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE customer_invoices(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,order_id TEXT UNIQUE,invoice_number TEXT,
      total_minor INTEGER,issued_at TEXT,invoice_snapshot TEXT,created_at TEXT,updated_at TEXT,UNIQUE(branch_id,invoice_number));
    CREATE TABLE order_status_history(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,from_status TEXT,to_status TEXT,
      changed_by TEXT,changed_at TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE audit_logs(id TEXT PRIMARY KEY,organization_id TEXT,actor_user_id TEXT,action TEXT,entity_type TEXT,
      entity_id TEXT,detail TEXT,occurred_at TEXT,created_at TEXT,updated_at TEXT);
  `);
  db.prepare('INSERT INTO organizations VALUES(?,?,?)').run(org, 'Restaurant', 'PKR');
  db.prepare('INSERT INTO branches VALUES(?,?,?,?,?)').run(branch, org, 'MAIN', 'Main', 'active');
  db.prepare('INSERT INTO branches VALUES(?,?,?,?,?)').run(
    otherBranch,
    org,
    'BR2',
    'Branch 2',
    'active',
  );
  db.prepare('INSERT INTO users VALUES(?,?,?)').run(actor, org, 'Cashier');
  db.prepare('INSERT INTO stock_locations VALUES(?,?,?,?,?)').run(
    location,
    org,
    branch,
    'branch',
    'active',
  );
  db.prepare('INSERT INTO dining_tables VALUES(?,?,?,?,?)').run(
    table1,
    org,
    branch,
    'T01',
    'active',
  );
  db.prepare('INSERT INTO dining_tables VALUES(?,?,?,?,?)').run(
    table2,
    org,
    branch,
    'T02',
    'active',
  );
  db.prepare('INSERT INTO customers VALUES(?,?,?,?,?)').run(
    customer,
    org,
    'Ali',
    '03001234567',
    null,
  );
  db.prepare('INSERT INTO tax_rates VALUES(?,?,?,?)').run(tax, org, 'GST', 1000);
  db.prepare('INSERT INTO products VALUES(?,?,?,?,?)').run(product1, org, 'Burger', 'prepared', 1);
  db.prepare('INSERT INTO products VALUES(?,?,?,?,?)').run(product2, org, 'Fries', 'prepared', 1);
  db.prepare('INSERT INTO product_variants VALUES(?,?,?,?,?,?,?)').run(
    variant1,
    org,
    product1,
    'B1',
    'Regular',
    50000,
    1,
  );
  db.prepare('INSERT INTO product_variants VALUES(?,?,?,?,?,?,?)').run(
    variant2,
    org,
    product2,
    'F1',
    'Large',
    20000,
    1,
  );
  db.prepare('INSERT OR IGNORE INTO units VALUES(?,?,?,?)').run(id(99), org, 'kg', 'Kilogram');
  db.prepare('INSERT OR IGNORE INTO ingredients VALUES(?,?,?)').run(ingredient, org, id(99));
  db.prepare('INSERT INTO recipes VALUES(?,?,?,?,?,?,?)').run(
    recipe1,
    org,
    variant1,
    '1.000000',
    'active',
    '2020-01-01',
    1,
  );
  db.prepare('INSERT OR IGNORE INTO units VALUES(?,?,?,?)').run(id(99), org, 'kg', 'Kilogram');
  db.prepare('INSERT OR IGNORE INTO ingredients VALUES(?,?,?)').run(ingredient, org, id(99));
  db.prepare('INSERT INTO recipes VALUES(?,?,?,?,?,?,?)').run(
    recipe2,
    org,
    variant2,
    '1.000000',
    'active',
    '2020-01-01',
    1,
  );
  db.prepare('INSERT INTO recipe_items VALUES(?,?,?,?,?)').run(
    id(19),
    org,
    recipe1,
    ingredient,
    '1.000000',
  );
  db.prepare('INSERT INTO recipe_items VALUES(?,?,?,?,?)').run(
    id(20),
    org,
    recipe2,
    ingredient,
    '0.500000',
  );
  db.prepare('INSERT INTO inventory_balances VALUES(?,?,?,?,NULL)').run(
    org,
    location,
    ingredient,
    '2.000000',
  );
  db.prepare('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,NULL)').run(
    org,
    location,
    ingredient,
    '2.000000',
    '10000.000000',
    20000,
  );

  let txDepth = 0;
  const runSql = (sql: string, args: unknown[] = []) => {
    if (/INFORMATION_SCHEMA\.(COLUMNS|TABLES)/i.test(sql)) return [[], []];
    const statement = sql
      .replace(/\s+FOR UPDATE\s*$/i, '')
      .replace(
        /ON DUPLICATE KEY UPDATE[\s\S]*$/i,
        'ON CONFLICT(order_id) DO UPDATE SET address=excluded.address,recipient_name=excluded.recipient_name,recipient_phone=excluded.recipient_phone,delivery_fee_minor=excluded.delivery_fee_minor,updated_at=excluded.updated_at',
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
      txDepth += 1;
      db.exec('BEGIN IMMEDIATE');
    },
    async commit() {
      if (txDepth > 0) {
        txDepth -= 1;
        db.exec('COMMIT');
      }
    },
    async rollback() {
      if (txDepth > 0) {
        txDepth -= 1;
        db.exec('ROLLBACK');
      }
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

const webScope: SavePosDraftScope = {
  organizationId: org,
  branchId: branch,
  branchCode: 'MAIN',
  userId: actor,
  permissions: ['pos.order.create', 'pos.order.finalize', 'pos.discount.apply'],
  deviceId: null,
  strictDevice: false,
  source: 'web',
};

const count = (db: DatabaseSync, table: string) =>
  Number(db.prepare('SELECT COUNT(*) n FROM ' + table).get()!.n);

const balance = (db: DatabaseSync) =>
  parseScaledDecimal(String(db.prepare('SELECT quantity FROM inventory_balances').get()!.quantity));

test('web can create, reload, add multiple items, update quantities/notes, remove unprinted items, and retry idempotently without deducting stock', async () => {
  const { db, pool } = fixture();
  try {
    const orderId = id(30);
    const item1 = id(31);
    const item2 = id(32);

    const created = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table1,
      customerId: customer,
      discountMinor: 5000,
      items: [
        {
          id: item1,
          variantId: variant1,
          quantity: 1,
          unitPriceMinor: 50000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'Less salt',
        },
      ],
    });
    assert.equal(created.orderId, orderId);
    assert.equal(created.unchanged, false);
    // subtotal=50000, discount=5000, taxable=45000, tax=4500, total=49500
    assert.deepEqual(created.totals, {
      subtotalMinor: 50000,
      discountMinor: 5000,
      taxMinor: 4500,
      totalMinor: 49500,
    });
    // Web drafts must satisfy migration 019 CHECK constraint.
    const row = db
      .prepare('SELECT checkout_channel,web_checkout_key,web_checkout_hash,device_id FROM orders')
      .get()!;
    assert.equal(row.checkout_channel, 'web');
    assert.equal(row.web_checkout_key, orderId);
    assert.ok(String(row.web_checkout_hash).length === 64);
    assert.equal(row.device_id, null);

    // Add second item, increase qty of first, update notes, keep original order ID & item1 ID.
    const updated = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table1,
      customerId: customer,
      discountMinor: 5000,
      items: [
        {
          id: item1,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'No onions',
        },
        {
          id: item2,
          variantId: variant2,
          quantity: 1,
          unitPriceMinor: 20000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'Extra crispy',
        },
      ],
    });
    assert.equal(updated.orderNumber, created.orderNumber);
    assert.equal(updated.unchanged, false);
    // subtotal=120000, discount=5000, taxable=115000, tax=11500, total=126500
    assert.deepEqual(updated.totals, {
      subtotalMinor: 120000,
      discountMinor: 5000,
      taxMinor: 11500,
      totalMinor: 126500,
    });
    assert.equal(count(db, 'stock_movements'), 0);
    assert.equal(balance(db), 2_000_000n);

    // Duplicate retry is a no-op (does not duplicate items or bump audit logs).
    const auditsBeforeRetry = count(db, 'audit_logs');
    const retry = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table1,
      customerId: customer,
      discountMinor: 5000,
      items: [
        {
          id: item1,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'No onions',
        },
        {
          id: item2,
          variantId: variant2,
          quantity: 1,
          unitPriceMinor: 20000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'Extra crispy',
        },
      ],
    });
    assert.equal(retry.unchanged, true);
    assert.equal(count(db, 'order_items'), 2);
    assert.equal(count(db, 'audit_logs'), auditsBeforeRetry);

    // Reload preserves all saved fields and original item IDs.
    const loaded = await loadPosDraft(pool, {
      organizationId: org,
      branchId: branch,
      deviceId: null,
      orderId,
    });
    assert.equal(loaded?.editable, true);
    assert.equal(loaded?.input.lines.length, 2);
    assert.equal(loaded?.input.lines[0]?.id, item1);
    assert.equal(loaded?.input.lines[0]?.notes, 'No onions');
    assert.equal(loaded?.input.lines[1]?.id, item2);
    assert.equal(loaded?.input.lines[1]?.notes, 'Extra crispy');

    // Finalize with split payments on the edited draft; check recipe snapshot & stock check.
    // First test insufficient stock: 2 burgers (2.0) + 1 fries (0.5) = 2.5 > 2.0 available.
    await assert.rejects(
      checkoutWebPos(
        pool,
        { organizationId: org, userId: actor },
        parseWebCheckout({
          checkoutKey: id(33),
          branchId: branch,
          draftOrderId: orderId,
          orderType: 'dine_in',
          tableId: table1,
          customerId: customer,
          taxRateId: tax,
          discountMinor: 5000,
          deliveryFeeMinor: 0,
          items: [
            { variantId: variant1, quantity: 2, notes: 'No onions' },
            { variantId: variant2, quantity: 1, notes: 'Extra crispy' },
          ],
          expectedTotalMinor: 126500,
          payments: [
            { method: 'cash', amountMinor: 26500, tenderedMinor: 30000 },
            { method: 'card', amountMinor: 100000, tenderedMinor: 100000 },
          ],
        }),
      ),
      /INSUFFICIENT_STOCK/,
    );
    assert.equal(balance(db), 2_000_000n);

    // Remove unprinted item2 and finalize edited draft (qty 2 burger = 2.0 exact stock).
    await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table1,
      customerId: customer,
      discountMinor: 5000,
      items: [
        {
          id: item1,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          taxRateName: 'GST',
          taxRateBasisPoints: 1000,
          notes: 'No onions',
        },
      ],
    });
    assert.equal(count(db, 'order_items'), 1);
    const finalized = await checkoutWebPos(
      pool,
      { organizationId: org, userId: actor },
      parseWebCheckout({
        checkoutKey: id(34),
        branchId: branch,
        draftOrderId: orderId,
        orderType: 'dine_in',
        tableId: table1,
        customerId: customer,
        taxRateId: tax,
        discountMinor: 5000,
        deliveryFeeMinor: 0,
        items: [{ variantId: variant1, quantity: 2, notes: 'No onions' }],
        expectedTotalMinor: 104500,
        payments: [
          { method: 'cash', amountMinor: 54500, tenderedMinor: 60000 },
          { method: 'card', amountMinor: 50000, tenderedMinor: 50000 },
        ],
      }),
    );
    assert.equal(finalized.orderId, orderId);
    assert.equal(finalized.orderNumber, created.orderNumber);
    assert.equal(count(db, 'order_payments'), 2);
    assert.equal(count(db, 'customer_invoices'), 1);
    assert.equal(balance(db), 0n);

    // Editing a finalized/completed order must be rejected.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [
          {
            id: item1,
            variantId: variant1,
            quantity: 1,
            unitPriceMinor: 50000,
            taxRateName: 'GST',
            taxRateBasisPoints: 1000,
          },
        ],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'ORDER_NOT_EDITABLE',
    );
  } finally {
    db.close();
  }
});

test('printed draft items and existing modifiers are protected during edits', async () => {
  const { db, pool } = fixture();
  try {
    const orderId = id(40);
    const item1 = id(41);
    const item2 = id(42);
    const mod1 = id(43);
    db.prepare(
      `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,dining_table_id,
       subtotal_minor,tax_minor,total_minor,idempotency_key,delivery_fee_minor,discount_minor,payment_status,
       checkout_channel,created_at,updated_at) VALUES(?,?,?,?,?,?,'draft',?,50000,0,50000,?,0,0,'unpaid','device','2026-01-01','2026-01-01')`,
    ).run(orderId, org, branch, device, 'DEV-DRAFT-1', 'dine_in', table1, orderId);
    db.prepare(
      `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,
       line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,notes,line_discount_minor,
       tax_minor,tax_rate_basis_points,tax_rate_name_snapshot,created_at,updated_at)
       VALUES(?,?,?,?,1,50000,50000,'Burger','Regular','B1',NULL,0,0,0,NULL,'2026-01-01','2026-01-01')`,
    ).run(item1, org, orderId, variant1);
    db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?,?)').run(
      mod1,
      org,
      item1,
      'Extra cheese',
      5000,
      '2026-01-01',
    );
    db.prepare('INSERT INTO kitchen_print_jobs VALUES(?,?,?,?)').run(id(44), org, orderId, item1);

    // Web can add item2 while preserving printed item1 and its modifier.
    const saved = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table1,
      items: [
        {
          id: item1,
          variantId: variant1,
          quantity: 1,
          unitPriceMinor: 50000,
          modifiers: [{ id: mod1, name: 'Extra cheese', priceDeltaMinor: 5000 }],
        },
        {
          id: item2,
          variantId: variant2,
          quantity: 1,
          unitPriceMinor: 20000,
        },
      ],
    });
    assert.equal(saved.totals.subtotalMinor, 75000);
    assert.equal(count(db, 'order_item_modifiers'), 1);

    // Removing printed item1 fails.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [{ id: item2, variantId: variant2, quantity: 1, unitPriceMinor: 20000 }],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'PRINTED_DRAFT_ITEM',
    );

    // Replacing variant of printed item1 fails.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [
          {
            id: item1,
            variantId: variant2,
            quantity: 1,
            unitPriceMinor: 20000,
            modifiers: [{ id: mod1, name: 'Extra cheese', priceDeltaMinor: 5000 }],
          },
        ],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'PRINTED_DRAFT_ITEM',
    );

    // Dropping/mutating modifier fails.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'PRINTED_DRAFT_ITEM',
    );
  } finally {
    db.close();
  }
});

test('branch, device, discount, table occupancy and voided/paid locks are enforced', async () => {
  const { db, pool } = fixture();
  try {
    const orderId = id(50);
    const item1 = id(51);
    db.prepare(
      `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,dining_table_id,
       subtotal_minor,tax_minor,total_minor,idempotency_key,delivery_fee_minor,discount_minor,payment_status,
       checkout_channel,created_at,updated_at) VALUES(?,?,?,?,?,?,'draft',?,50000,0,50000,?,0,0,'unpaid','device','2026-01-01','2026-01-01')`,
    ).run(orderId, org, branch, device, 'DEV-DRAFT-2', 'dine_in', table1, orderId);
    db.prepare(
      `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,
       line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,notes,line_discount_minor,
       tax_minor,tax_rate_basis_points,tax_rate_name_snapshot,created_at,updated_at)
       VALUES(?,?,?,?,1,50000,50000,'Burger','Regular','B1',NULL,0,0,0,NULL,'2026-01-01','2026-01-01')`,
    ).run(item1, org, orderId, variant1);

    // Other branch denied.
    await assert.rejects(
      savePosDraft(
        pool,
        { ...webScope, branchId: otherBranch },
        {
          orderId,
          orderType: 'dine_in',
          tableId: table1,
          items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
        },
      ),
      (err: unknown) => err instanceof PosDraftError && err.code === 'BRANCH_DENIED',
    );

    // Strict device scope rejects editing another device's draft.
    await assert.rejects(
      savePosDraft(
        pool,
        { ...webScope, deviceId: otherDevice, strictDevice: true, source: 'device' },
        {
          orderId,
          orderType: 'dine_in',
          tableId: table1,
          items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
        },
      ),
      (err: unknown) => err instanceof PosDraftError && err.code === 'DEVICE_SCOPE_DENIED',
    );

    // Discount without permission denied.
    await assert.rejects(
      savePosDraft(
        pool,
        { ...webScope, permissions: ['pos.order.create'] },
        {
          orderId,
          orderType: 'dine_in',
          tableId: table1,
          discountMinor: 1000,
          items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
        },
      ),
      (err: unknown) => err instanceof PosDraftError && err.code === 'FORBIDDEN',
    );

    // Existing table occupancy blocks another draft on table1.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId: id(52),
        orderType: 'dine_in',
        tableId: table1,
        items: [{ id: id(53), variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'TABLE_OCCUPIED',
    );

    // Existing payment locks draft even if status is still draft.
    db.prepare(
      "INSERT INTO order_payments VALUES(?,?,?,1000,'cash','paid','2026-01-01',1000,NULL,'2026-01-01','2026-01-01')",
    ).run(id(54), org, orderId);
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [{ id: item1, variantId: variant1, quantity: 2, unitPriceMinor: 50000 }],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'ORDER_NOT_EDITABLE',
    );
    assert.equal(count(db, 'order_payments'), 1);

    // Voided order cannot be edited.
    db.prepare('DELETE FROM order_payments WHERE id=?').run(id(54));
    db.prepare("UPDATE orders SET status='voided' WHERE id=?").run(orderId);
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'dine_in',
        tableId: table1,
        items: [{ id: item1, variantId: variant1, quantity: 2, unitPriceMinor: 50000 }],
      }),
      (err: unknown) => err instanceof PosDraftError && err.code === 'ORDER_NOT_EDITABLE',
    );
  } finally {
    db.close();
  }
});

test('delivery fee validation stays strict while switching delivery to takeaway or dine-in clears delivery details', async () => {
  const { db, pool } = fixture();
  try {
    const orderId = id(60);
    const item1 = id(61);

    // Server continues rejecting non-zero delivery fees on non-delivery orders.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId,
        orderType: 'takeaway',
        deliveryFeeMinor: 15000,
        items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
      }),
      (err: unknown) =>
        err instanceof PosDraftError &&
        err.message === 'A delivery fee is only valid for delivery orders.',
    );

    // Valid delivery order saves delivery fee and details.
    const delivery = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'delivery',
      deliveryRecipient: 'Ali',
      deliveryPhone: '03001234567',
      deliveryAddress: 'Main Street',
      deliveryFeeMinor: 15000,
      items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
    });
    assert.equal(delivery.totals.totalMinor, 65000);
    assert.equal(count(db, 'delivery_details'), 1);

    // Switching Delivery -> Takeaway with fee 0 clears delivery_details and fee.
    const takeaway = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'takeaway',
      deliveryFeeMinor: 0,
      items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
    });
    assert.equal(takeaway.totals.totalMinor, 50000);
    assert.equal(count(db, 'delivery_details'), 0);
    const reloadedTakeaway = await loadPosDraft(pool, {
      organizationId: org,
      branchId: branch,
      deviceId: null,
      orderId,
    });
    assert.equal(reloadedTakeaway?.input.orderType, 'takeaway');
    assert.equal(reloadedTakeaway?.input.deliveryFeeMinor, 0);

    // Switching Takeaway -> Dine-in with a table succeeds cleanly.
    const dineIn = await savePosDraft(pool, webScope, {
      orderId,
      orderType: 'dine_in',
      tableId: table2,
      deliveryFeeMinor: 0,
      items: [{ id: item1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
    });
    assert.equal(dineIn.totals.totalMinor, 50000);
    assert.equal(count(db, 'delivery_details'), 0);
    const reloadedDineIn = await loadPosDraft(pool, {
      organizationId: org,
      branchId: branch,
      deviceId: null,
      orderId,
    });
    assert.equal(reloadedDineIn?.input.orderType, 'dine_in');
    assert.equal(reloadedDineIn?.input.tableId, table2);
    assert.equal(reloadedDineIn?.input.deliveryFeeMinor, 0);
  } finally {
    db.close();
  }
});

test('kitchen_print purpose allows Delivery drafts without address while regular saves still require delivery details', async () => {
  const { db, pool } = fixture();
  try {
    const startBalance = balance(db);
    const deliveryOrderId = '70000000-0000-4000-8000-000000000070';
    const deliveryItemId = '71000000-0000-4000-8000-000000000071';

    // Regular save without delivery recipient/phone/address still fails.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId: deliveryOrderId,
        orderType: 'delivery',
        items: [{ id: deliveryItemId, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
      }),
      (err: unknown) =>
        err instanceof PosDraftError &&
        err.status === 400 &&
        err.code === 'DELIVERY_DETAILS_REQUIRED',
    );

    // Unknown purpose values must not bypass delivery validation.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId: deliveryOrderId,
        orderType: 'delivery',
        purpose: 'checkout',
        items: [{ id: deliveryItemId, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
      }),
      (err: unknown) =>
        err instanceof PosDraftError &&
        err.status === 400 &&
        err.code === 'DELIVERY_DETAILS_REQUIRED',
    );

    // Kitchen print save allows a Delivery draft with no customer or delivery address.
    const kitchenSaved = await savePosDraft(pool, webScope, {
      orderId: deliveryOrderId,
      orderType: 'delivery',
      purpose: 'kitchen_print',
      items: [
        {
          id: deliveryItemId,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          notes: 'Extra crispy',
        },
      ],
    });
    assert.equal(kitchenSaved.orderId, deliveryOrderId);
    assert.equal(kitchenSaved.unchanged, false);
    assert.equal(count(db, 'delivery_details'), 0);
    const rawOrder = db
      .prepare(
        'SELECT delivery_address_snapshot,delivery_recipient_name,customer_phone_snapshot FROM orders WHERE id=?',
      )
      .get(deliveryOrderId) as {
      delivery_address_snapshot: string | null;
      delivery_recipient_name: string | null;
      customer_phone_snapshot: string | null;
    };
    assert.equal(rawOrder.delivery_address_snapshot, null);
    assert.equal(rawOrder.delivery_recipient_name, null);
    assert.equal(rawOrder.customer_phone_snapshot, null);

    // Repeating the same kitchen_print save is idempotent.
    const kitchenRetry = await savePosDraft(pool, webScope, {
      orderId: deliveryOrderId,
      orderType: 'delivery',
      purpose: 'kitchen_print',
      items: [
        {
          id: deliveryItemId,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          notes: 'Extra crispy',
        },
      ],
    });
    assert.equal(kitchenRetry.unchanged, true);
    assert.equal(count(db, 'order_items'), 1);

    // Reloading returns clean empty delivery strings and preserves notes and quantity.
    const reloaded = await loadPosDraft(pool, {
      organizationId: org,
      branchId: branch,
      deviceId: null,
      orderId: deliveryOrderId,
    });
    assert.equal(reloaded?.input.orderType, 'delivery');
    assert.equal(reloaded?.input.deliveryAddress, '');
    assert.equal(reloaded?.input.deliveryRecipient, '');
    assert.equal(reloaded?.input.deliveryPhone, '');
    assert.equal(reloaded?.input.lines[0]?.quantity, 2);
    assert.equal(reloaded?.input.lines[0]?.notes, 'Extra crispy');

    // Regular save (checkout/save) still requires delivery details until completed.
    await assert.rejects(
      savePosDraft(pool, webScope, {
        orderId: deliveryOrderId,
        orderType: 'delivery',
        items: [
          {
            id: deliveryItemId,
            variantId: variant1,
            quantity: 2,
            unitPriceMinor: 50000,
            notes: 'Extra crispy',
          },
        ],
      }),
      (err: unknown) =>
        err instanceof PosDraftError &&
        err.status === 400 &&
        err.code === 'DELIVERY_DETAILS_REQUIRED',
    );

    // Completing delivery details inserts delivery_details and keeps item history intact.
    await savePosDraft(pool, webScope, {
      orderId: deliveryOrderId,
      orderType: 'delivery',
      deliveryRecipient: 'Ali',
      deliveryPhone: '03001234567',
      deliveryAddress: 'Block 4 Street 9',
      deliveryFeeMinor: 10000,
      items: [
        {
          id: deliveryItemId,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          notes: 'Extra crispy',
        },
      ],
    });
    assert.equal(count(db, 'delivery_details'), 1);

    // Dine-in and Takeaway drafts with kitchen_print need no customer or address.
    const dineInOrderId = '72000000-0000-4000-8000-000000000072';
    const dineInSaved = await savePosDraft(pool, webScope, {
      orderId: dineInOrderId,
      orderType: 'dine_in',
      tableId: table1,
      purpose: 'kitchen_print',
      items: [
        {
          id: '73000000-0000-4000-8000-000000000073',
          variantId: variant1,
          quantity: 1,
          unitPriceMinor: 50000,
        },
      ],
    });
    assert.equal(dineInSaved.orderId, dineInOrderId);
    const takeawayOrderId = '74000000-0000-4000-8000-000000000074';
    const takeawaySaved = await savePosDraft(pool, webScope, {
      orderId: takeawayOrderId,
      orderType: 'takeaway',
      purpose: 'kitchen_print',
      items: [
        {
          id: '75000000-0000-4000-8000-000000000075',
          variantId: variant2,
          quantity: 1,
          unitPriceMinor: 20000,
        },
      ],
    });
    assert.equal(takeawaySaved.orderId, takeawayOrderId);
    assert.equal(balance(db), startBalance);
  } finally {
    db.close();
  }
});

test('desktop strictDevice session can view and edit same-branch web drafts (device_id NULL) while peer-device drafts stay isolated', async () => {
  const { db, pool } = fixture();
  try {
    const webOrderId = '76000000-0000-4000-8000-000000000076';
    const webItem1 = '77000000-0000-4000-8000-000000000077';
    const webItem2 = '78000000-0000-4000-8000-000000000078';

    await savePosDraft(pool, webScope, {
      orderId: webOrderId,
      orderType: 'delivery',
      purpose: 'kitchen_print',
      items: [
        {
          id: webItem1,
          variantId: variant1,
          quantity: 1,
          unitPriceMinor: 50000,
        },
      ],
    });
    const deviceScope: SavePosDraftScope = {
      ...webScope,
      deviceId: device,
      strictDevice: true,
      source: 'device',
    };
    // Branch-scoped loadDraft (deviceId: null) opens the Web draft.
    const loadedByDesktop = await loadPosDraft(pool, {
      organizationId: org,
      branchId: branch,
      deviceId: null,
      orderId: webOrderId,
    });
    assert.equal(loadedByDesktop?.input.orderId, webOrderId);
    assert.equal(loadedByDesktop?.deviceId, null);

    // Desktop POS device can update the same-branch Web draft without reassigning device_id.
    const edited = await savePosDraft(pool, deviceScope, {
      orderId: webOrderId,
      orderType: 'delivery',
      purpose: 'kitchen_print',
      items: [
        {
          id: webItem1,
          variantId: variant1,
          quantity: 2,
          unitPriceMinor: 50000,
          notes: 'Less ice',
        },
        {
          id: webItem2,
          variantId: variant2,
          quantity: 1,
          unitPriceMinor: 20000,
        },
      ],
    });
    assert.equal(edited.totals.totalMinor, 120000);
    const stored = db
      .prepare('SELECT device_id,checkout_channel FROM orders WHERE id=?')
      .get(webOrderId) as { device_id: string | null; checkout_channel: string };
    assert.equal(stored.device_id, null);
    assert.equal(stored.checkout_channel, 'web');

    // Cross-branch POS device is still blocked.
    await assert.rejects(
      savePosDraft(
        pool,
        { ...deviceScope, branchId: otherBranch },
        {
          orderId: webOrderId,
          orderType: 'delivery',
          purpose: 'kitchen_print',
          items: [{ id: webItem1, variantId: variant1, quantity: 1, unitPriceMinor: 50000 }],
        },
      ),
      (err: unknown) => err instanceof PosDraftError && err.code === 'BRANCH_DENIED',
    );
  } finally {
    db.close();
  }
});
