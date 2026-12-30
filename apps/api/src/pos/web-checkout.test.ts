import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import { cloudInvoicePrintSnapshot, parseScaledDecimal } from '@restaurant/business-logic';
import { checkoutWebPos, parseWebCheckout, WebCheckoutError } from './web-checkout.js';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const org = id(1),
  branch = id(2),
  actor = id(3),
  location = id(4),
  variant = id(5);
const ingredient = id(6),
  recipe = id(7),
  product = id(8),
  tax = id(9),
  table = id(10);

// Exercise the real checkout and inventory SQL with an isolated SQLite connection.
// MySQL row locks are removed here; MySQL locking still requires a live integration run.
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE organizations(id TEXT PRIMARY KEY,name TEXT,currency_code TEXT);
    CREATE TABLE branches(id TEXT PRIMARY KEY,organization_id TEXT,code TEXT,name TEXT,status TEXT);
    CREATE TABLE users(id TEXT PRIMARY KEY,organization_id TEXT,display_name TEXT);
    CREATE TABLE branch_settings(organization_id TEXT,branch_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE system_settings(organization_id TEXT,setting_key TEXT,value TEXT);
    CREATE TABLE stock_locations(id TEXT PRIMARY KEY,organization_id TEXT,branch_id TEXT,location_type TEXT,status TEXT);
    CREATE TABLE customers(id TEXT PRIMARY KEY,organization_id TEXT,name TEXT,phone TEXT);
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
      UNIQUE(organization_id,branch_id,web_checkout_key),UNIQUE(branch_id,order_number));
    CREATE TABLE order_items(id TEXT PRIMARY KEY,organization_id TEXT,order_id TEXT,product_variant_id TEXT,quantity INTEGER,
      unit_price_minor INTEGER,line_total_minor INTEGER,product_name_snapshot TEXT,variant_name_snapshot TEXT,sku_snapshot TEXT,
      notes TEXT,line_discount_minor INTEGER,tax_minor INTEGER,tax_rate_basis_points INTEGER,tax_rate_name_snapshot TEXT,
      created_at TEXT,updated_at TEXT);
    CREATE TABLE order_item_modifiers(id TEXT PRIMARY KEY,organization_id TEXT,order_item_id TEXT,name_snapshot TEXT,price_delta_minor INTEGER,created_at TEXT);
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
  db.prepare('INSERT INTO branches VALUES(?,?,?,?,?)').run(
    branch,
    org,
    'MAIN',
    'Main Branch',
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
    table,
    org,
    branch,
    'T01',
    'active',
  );
  db.prepare('INSERT INTO tax_rates VALUES(?,?,?,?)').run(tax, org, 'Tax', 1000);
  db.prepare('INSERT INTO products VALUES(?,?,?,?,?)').run(product, org, 'Burger', 'prepared', 1);
  db.prepare('INSERT INTO product_variants VALUES(?,?,?,?,?,?,?)').run(
    variant,
    org,
    product,
    'B1',
    'Regular',
    78000,
    1,
  );
  db.prepare('INSERT OR IGNORE INTO units VALUES(?,?,?,?)').run(id(99), org, 'kg', 'Kilogram');
  db.prepare('INSERT OR IGNORE INTO ingredients VALUES(?,?,?)').run(ingredient, org, id(99));
  db.prepare('INSERT INTO recipes VALUES(?,?,?,?,?,?,?)').run(
    recipe,
    org,
    variant,
    '1.000000',
    'active',
    '2020-01-01',
    1,
  );
  db.prepare('INSERT INTO recipe_items VALUES(?,?,?,?,?)').run(
    id(11),
    org,
    recipe,
    ingredient,
    '0.500000',
  );
  db.prepare('INSERT INTO inventory_balances VALUES(?,?,?,?,NULL)').run(
    org,
    location,
    ingredient,
    '10.000000',
  );
  db.prepare('INSERT INTO inventory_costs VALUES(?,?,?,?,?,?,NULL)').run(
    org,
    location,
    ingredient,
    '10.000000',
    '10000.000000',
    100000,
  );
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
      if (/INFORMATION_SCHEMA\.(COLUMNS|TABLES)/i.test(sql)) return [[], []];
      const statement = sql.replace(/\s+FOR UPDATE\s*$/i, '');
      const values = args.map((value) =>
        value instanceof Date ? value.toISOString() : value,
      ) as Array<string | number | bigint | null | Uint8Array>;
      const prepared = db.prepare(statement);
      return /^\s*SELECT\b/i.test(statement)
        ? [prepared.all(...values), []]
        : [prepared.run(...values), []];
    },
  };
  const pool = {
    async getConnection() {
      return connection;
    },
  } as unknown as Pool;
  return { db, pool };
}

function input(overrides: Record<string, unknown> = {}) {
  return parseWebCheckout({
    checkoutKey: id(12),
    branchId: branch,
    orderType: 'dine_in',
    tableId: table,
    taxRateId: tax,
    discountMinor: 6000,
    deliveryFeeMinor: 0,
    items: [{ variantId: variant, quantity: 2, notes: 'No onions' }],
    expectedTotalMinor: 165000,
    payments: [
      { method: 'cash', amountMinor: 65000, tenderedMinor: 74000 },
      { method: 'card', amountMinor: 100000, tenderedMinor: 100000 },
    ],
    ...overrides,
  });
}
const scope = { organizationId: org, userId: actor };
const count = (db: DatabaseSync, tableName: string) =>
  Number(db.prepare('SELECT COUNT(*) n FROM ' + tableName).get()!.n);
const balance = (db: DatabaseSync) =>
  parseScaledDecimal(String(db.prepare('SELECT quantity FROM inventory_balances').get()!.quantity));

function seedDraft(db: DatabaseSync) {
  db.prepare(
    `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,dining_table_id,
      subtotal_minor,tax_minor,total_minor,idempotency_key,delivery_fee_minor,discount_minor,payment_status,
      checkout_channel,created_at,updated_at) VALUES(?,?,?,?,?,?,'draft',?,?,?,?,?,0,6000,'unpaid','device',?,?)`,
  ).run(
    id(30),
    org,
    branch,
    id(32),
    'MAIN-DRAFT',
    'dine_in',
    table,
    156000,
    15000,
    165000,
    id(30),
    '2026-01-01',
    '2026-01-01',
  );
  db.prepare(
    `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,
      line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,notes,line_discount_minor,
      tax_minor,tax_rate_basis_points,tax_rate_name_snapshot,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id(31),
    org,
    id(30),
    variant,
    2,
    78000,
    165000,
    'Original Burger',
    'Regular',
    'B1',
    'No onions',
    6000,
    15000,
    1000,
    'Tax',
    '2026-01-01',
    '2026-01-01',
  );
}

test('web payment finalizes the existing draft once and retains its item snapshots', async () => {
  const { db, pool } = fixture();
  try {
    seedDraft(db);
    const request = input({ draftOrderId: id(30) });
    const first = await checkoutWebPos(pool, scope, request);
    const second = await checkoutWebPos(pool, scope, request);
    assert.equal(first.orderId, id(30));
    assert.equal(first.orderNumber, 'MAIN-DRAFT');
    assert.equal(second.invoiceId, first.invoiceId);
    assert.equal(second.alreadyFinalized, true);
    assert.equal(count(db, 'orders'), 1);
    assert.equal(count(db, 'order_items'), 1);
    assert.equal(db.prepare('SELECT id FROM order_items').get()!.id, id(31));
    assert.equal(
      (first.snapshot as { items: Array<{ productName: string }> }).items[0]?.productName,
      'Original Burger',
    );
    assert.equal(count(db, 'stock_movements'), 1);
    assert.equal(balance(db), 9_000_000n);
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ draftOrderId: id(30), checkoutKey: id(33) })),
      (error: unknown) => error instanceof WebCheckoutError && error.code === 'DRAFT_UNAVAILABLE',
    );
  } finally {
    db.close();
  }
});

test('a changed draft or failed invoice leaves the original draft and inventory intact', async () => {
  const { db, pool } = fixture();
  try {
    seedDraft(db);
    db.exec('UPDATE product_variants SET price_minor=79000');
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ draftOrderId: id(30) })),
      (error: unknown) => error instanceof WebCheckoutError && error.code === 'DRAFT_CHANGED',
    );
    db.exec(
      "UPDATE product_variants SET price_minor=78000; CREATE TRIGGER fail_invoice BEFORE INSERT ON customer_invoices BEGIN SELECT RAISE(ABORT,'invoice failure'); END",
    );
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ draftOrderId: id(30) })),
      /invoice failure/,
    );
    const draft = db.prepare('SELECT status,web_checkout_key FROM orders').get()!;
    assert.equal(draft.status, 'draft');
    assert.equal(draft.web_checkout_key, null);
    assert.equal(count(db, 'stock_movements'), 0);
    assert.equal(count(db, 'order_payments'), 0);
    assert.equal(count(db, 'customer_invoices'), 0);
    assert.equal(balance(db), 10_000_000n);
  } finally {
    db.close();
  }
});

test('a draft with unsupported item modifiers cannot be paid as an unmodified sale', async () => {
  const { db, pool } = fixture();
  try {
    seedDraft(db);
    db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?,?)').run(
      id(34),
      org,
      id(31),
      'Extra cheese',
      5000,
      '2026-01-01',
    );
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ draftOrderId: id(30) })),
      (error: unknown) => error instanceof WebCheckoutError && error.code === 'DRAFT_CHANGED',
    );
    assert.equal(count(db, 'stock_movements'), 0);
    assert.equal(count(db, 'customer_invoices'), 0);
    assert.equal(balance(db), 10_000_000n);
  } finally {
    db.close();
  }
});

test('web checkout commits server prices, tax, discount, split payments, cost and invoice snapshots', async () => {
  const { db, pool } = fixture();
  try {
    const result = await checkoutWebPos(pool, scope, input());
    const snapshot = result.snapshot as {
      totalMinor: string;
      taxMinor: string;
      changeMinor: string;
      items: Array<{ unitPriceMinor: string }>;
    };
    assert.equal(snapshot.totalMinor, '165000');
    assert.equal(snapshot.taxMinor, '15000');
    assert.equal(snapshot.changeMinor, '9000');
    assert.equal(snapshot.items[0]?.unitPriceMinor, '78000');
    assert.equal(balance(db), 9_000_000n);
    assert.equal(count(db, 'stock_movements'), 1);
    assert.equal(count(db, 'order_item_recipe_snapshots'), 1);
    assert.equal(count(db, 'order_payments'), 2);
    assert.equal(count(db, 'customer_invoices'), 1);
    assert.equal(db.prepare('SELECT status FROM orders').get()!.status, 'completed');
    assert.equal(
      parseScaledDecimal(
        String(db.prepare('SELECT unit_cost_paisa FROM stock_movements').get()!.unit_cost_paisa),
      ),
      10_000_000_000n,
    );
  } finally {
    db.close();
  }
});

test('insufficient combined ingredient stock rolls back all sale records', async () => {
  const { db, pool } = fixture();
  try {
    db.exec("UPDATE inventory_balances SET quantity='0.750000'");
    await assert.rejects(checkoutWebPos(pool, scope, input()), /INSUFFICIENT_STOCK/);
    assert.equal(balance(db), 750_000n);
    for (const name of [
      'orders',
      'order_items',
      'stock_movements',
      'order_payments',
      'customer_invoices',
    ])
      assert.equal(count(db, name), 0, name);
  } finally {
    db.close();
  }
});

test('repeated checkout returns the original invoice without another deduction', async () => {
  const { db, pool } = fixture();
  try {
    const first = await checkoutWebPos(pool, scope, input());
    const second = await checkoutWebPos(pool, scope, input());
    assert.equal(second.alreadyFinalized, true);
    assert.equal(second.invoiceId, first.invoiceId);
    assert.equal(count(db, 'orders'), 1);
    assert.equal(count(db, 'stock_movements'), 1);
    assert.equal(balance(db), 9_000_000n);
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ items: [{ variantId: variant, quantity: 3 }] })),
      (error: unknown) =>
        error instanceof WebCheckoutError && error.code === 'CHECKOUT_KEY_CONFLICT',
    );
  } finally {
    db.close();
  }
});

test('invoice failure rolls back stock, movements, payments and order', async () => {
  const { db, pool } = fixture();
  try {
    db.exec(
      "CREATE TRIGGER fail_invoice BEFORE INSERT ON customer_invoices BEGIN SELECT RAISE(ABORT,'invoice failure'); END",
    );
    await assert.rejects(checkoutWebPos(pool, scope, input()), /invoice failure/);
    assert.equal(balance(db), 10_000_000n);
    for (const name of [
      'orders',
      'order_items',
      'stock_movements',
      'order_item_recipe_snapshots',
      'order_payments',
      'customer_invoices',
    ])
      assert.equal(count(db, name), 0, name);
  } finally {
    db.close();
  }
});

test('branch and table must belong to the organization and selected branch', async () => {
  const { db, pool } = fixture();
  try {
    await assert.rejects(
      checkoutWebPos(pool, { ...scope, organizationId: id(99) }, input()),
      (error: unknown) => error instanceof WebCheckoutError && error.code === 'BRANCH_DENIED',
    );
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ branchId: id(99) })),
      (error: unknown) => error instanceof WebCheckoutError && error.code === 'BRANCH_DENIED',
    );
    await assert.rejects(checkoutWebPos(pool, scope, input({ tableId: id(99) })), /Dining table/);
    assert.equal(count(db, 'orders'), 0);
  } finally {
    db.close();
  }
});

test('stale totals and invalid split payments do not commit', async () => {
  const { db, pool } = fixture();
  try {
    await assert.rejects(
      checkoutWebPos(pool, scope, input({ expectedTotalMinor: 1 })),
      /totals changed/,
    );
    await assert.rejects(
      checkoutWebPos(
        pool,
        scope,
        input({
          payments: [{ method: 'card', amountMinor: 1, tenderedMinor: 1 }],
        }),
      ),
      /Payments must equal/,
    );
    assert.equal(count(db, 'orders'), 0);
    assert.equal(balance(db), 10_000_000n);
  } finally {
    db.close();
  }
});

test('delivery and takeaway use their own details and reject incomplete delivery', async () => {
  const { db, pool } = fixture();
  try {
    assert.throws(() => input({ orderType: 'delivery', tableId: null }), /Delivery requires/);
    const result = await checkoutWebPos(
      pool,
      scope,
      input({
        orderType: 'delivery',
        tableId: null,
        deliveryRecipient: 'Customer',
        deliveryPhone: '03001234567',
        deliveryAddress: 'Main Street',
        deliveryFeeMinor: 1000,
        expectedTotalMinor: 166000,
        payments: [{ method: 'cash', amountMinor: 166000, tenderedMinor: 166000 }],
      }),
    );
    assert.ok(result.invoiceId);
    assert.equal(count(db, 'delivery_details'), 1);
  } finally {
    db.close();
  }
  const takeaway = fixture();
  try {
    await checkoutWebPos(takeaway.pool, scope, input({ orderType: 'takeaway', tableId: null }));
    assert.equal(count(takeaway.db, 'delivery_details'), 0);
  } finally {
    takeaway.db.close();
  }
});

test('client price and tax fields are ignored and invalid quantities are rejected', async () => {
  const { db, pool } = fixture();
  try {
    const result = await checkoutWebPos(
      pool,
      scope,
      input({
        items: [{ variantId: variant, quantity: 2, unitPriceMinor: 1, taxRateBasisPoints: 0 }],
      }),
    );
    assert.equal((result.snapshot as { totalMinor: string }).totalMinor, '165000');
    assert.throws(() => input({ items: [{ variantId: variant, quantity: -1 }] }), /quantity/);
  } finally {
    db.close();
  }
});

test('invoice printing retains the committed snapshot after catalog changes', async () => {
  const { db, pool } = fixture();
  try {
    await checkoutWebPos(pool, scope, input());
    db.exec(
      "UPDATE products SET name='Renamed'; UPDATE product_variants SET price_minor=1; UPDATE tax_rates SET rate_basis_points=0",
    );
    const stored = db.prepare('SELECT invoice_snapshot FROM customer_invoices').get()!
      .invoice_snapshot;
    const invoice = cloudInvoicePrintSnapshot(stored);
    assert.equal(invoice.lines[0]?.productName, 'Burger');
    assert.equal(invoice.lines[0]?.unitPriceMinor, 78000);
    assert.equal(invoice.taxMinor, 15000);
    assert.equal(invoice.totalMinor, 165000);
  } finally {
    db.close();
  }
});

test('shared ingredients are checked against the combined quantity before any deduction', async () => {
  const { db, pool } = fixture();
  try {
    db.prepare('INSERT INTO product_variants VALUES(?,?,?,?,?,?,?)').run(
      id(20),
      org,
      product,
      'B2',
      'Large',
      78000,
      1,
    );
    db.prepare('INSERT OR IGNORE INTO units VALUES(?,?,?,?)').run(id(99), org, 'kg', 'Kilogram');
    db.prepare('INSERT OR IGNORE INTO ingredients VALUES(?,?,?)').run(ingredient, org, id(99));
    db.prepare('INSERT INTO recipes VALUES(?,?,?,?,?,?,?)').run(
      id(21),
      org,
      id(20),
      '1.000000',
      'active',
      '2020-01-01',
      1,
    );
    db.prepare('INSERT INTO recipe_items VALUES(?,?,?,?,?)').run(
      id(22),
      org,
      id(21),
      ingredient,
      '0.500000',
    );
    db.exec("UPDATE inventory_balances SET quantity='0.750000'");
    const split = input({
      items: [
        { variantId: variant, quantity: 1 },
        { variantId: id(20), quantity: 1 },
      ],
    });
    await assert.rejects(checkoutWebPos(pool, scope, split), /INSUFFICIENT_STOCK/);
    assert.equal(balance(db), 750_000n);
    assert.equal(count(db, 'stock_movements'), 0);
    assert.equal(count(db, 'orders'), 0);
  } finally {
    db.close();
  }
});
