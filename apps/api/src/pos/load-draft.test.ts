import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import { loadPosDraft } from './load-draft.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE orders(id TEXT,organization_id TEXT,branch_id TEXT,device_id TEXT,status TEXT,payment_status TEXT,
      order_number TEXT,order_type TEXT,dining_table_id TEXT,customer_id TEXT,customer_name_snapshot TEXT,
      customer_phone_snapshot TEXT,delivery_address_snapshot TEXT,delivery_recipient_name TEXT,
      delivery_fee_minor INTEGER,discount_minor INTEGER,subtotal_minor INTEGER,tax_minor INTEGER,total_minor INTEGER,updated_at TEXT);
    CREATE TABLE order_items(id TEXT,organization_id TEXT,order_id TEXT,product_variant_id TEXT,
      product_name_snapshot TEXT,variant_name_snapshot TEXT,quantity INTEGER,unit_price_minor INTEGER,
      line_total_minor INTEGER,line_discount_minor INTEGER,tax_minor INTEGER,notes TEXT,tax_rate_basis_points INTEGER,tax_rate_name_snapshot TEXT,created_at TEXT);
    CREATE TABLE order_item_modifiers(id TEXT,organization_id TEXT,order_item_id TEXT,name_snapshot TEXT,price_delta_minor INTEGER,created_at TEXT);
    CREATE TABLE kitchen_print_jobs(id TEXT,organization_id TEXT,order_id TEXT,order_item_id TEXT);
    CREATE TABLE order_payments(id TEXT,organization_id TEXT,order_id TEXT);
    CREATE TABLE customer_invoices(id TEXT,organization_id TEXT,order_id TEXT);
    CREATE TABLE customers(id TEXT,organization_id TEXT,name TEXT,phone TEXT,email TEXT);
    CREATE TABLE delivery_details(organization_id TEXT,order_id TEXT,recipient_name TEXT,recipient_phone TEXT,address TEXT);
    INSERT INTO orders VALUES('order','org','branch','device','completed','paid','ORD-1','dine_in','table','customer',
      'Original customer','0300',NULL,NULL,0,0,78000,0,78000,'2026-01-01T10:00:00Z');
    INSERT INTO order_items VALUES('item','org','order','variant','Original burger','Regular',1,78000,78000,0,0,NULL,0,NULL,'2026-01-01');
    INSERT INTO customers VALUES('customer','org','Updated customer','0311',NULL);
  `);
  const pool = {
    query: async (sql: string, args: (string | number | null)[]) => [
      db.prepare(sql).all(...args),
      [],
    ],
  } as unknown as Pool;
  return { db, pool };
}

test('completed order reads retain saved snapshots without opening completed orders for editing', async () => {
  const { db, pool } = fixture();
  try {
    const scope = { organizationId: 'org', branchId: 'branch', deviceId: null, orderId: 'order' };
    assert.equal(await loadPosDraft(pool, scope), null);
    const view = await loadPosDraft(pool, { ...scope, allowFinalizedRead: true });
    assert.equal(view?.input.customer?.name, 'Original customer');
    assert.equal(view?.input.lines[0]?.productName, 'Original burger');
    assert.equal(view?.input.totalMinor, 78000);
  } finally {
    db.close();
  }
});

test('active drafts expose modifiers, printed items, and editability flags', async () => {
  const { db, pool } = fixture();
  try {
    db.exec("UPDATE orders SET status='draft',payment_status='unpaid' WHERE id='order'");
    db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?,?)').run(
      'mod-1',
      'org',
      'item',
      'Extra cheese',
      5000,
      '2026-01-01',
    );
    db.prepare('INSERT INTO kitchen_print_jobs VALUES(?,?,?,?)').run(
      'job-1',
      'org',
      'order',
      'item',
    );
    const editableDraft = await loadPosDraft(pool, {
      organizationId: 'org',
      branchId: 'branch',
      deviceId: null,
      orderId: 'order',
    });
    assert.equal(editableDraft?.editable, true);
    assert.deepEqual(editableDraft?.printedItemIds, ['item']);
    assert.deepEqual(editableDraft?.input.lines[0]?.modifiers, [
      { id: 'mod-1', name: 'Extra cheese', priceDeltaMinor: 5000 },
    ]);
    db.prepare('INSERT INTO order_payments VALUES(?,?,?)').run('pay-1', 'org', 'order');
    const lockedDraft = await loadPosDraft(pool, {
      organizationId: 'org',
      branchId: 'branch',
      deviceId: null,
      orderId: 'order',
    });
    assert.equal(lockedDraft?.editable, false);
    assert.equal(lockedDraft?.paymentCount, 1);
  } finally {
    db.close();
  }
});

test('completed order reads stay within the requested organization and branch', async () => {
  const { db, pool } = fixture();
  try {
    const scope = {
      organizationId: 'org',
      branchId: 'branch',
      deviceId: null,
      orderId: 'order',
      allowFinalizedRead: true,
    };
    assert.equal(await loadPosDraft(pool, { ...scope, organizationId: 'other' }), null);
    assert.equal(await loadPosDraft(pool, { ...scope, branchId: 'other' }), null);
  } finally {
    db.close();
  }
});
