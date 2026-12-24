import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import { loadPosDraft } from './load-draft.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE orders(id TEXT,organization_id TEXT,branch_id TEXT,device_id TEXT,status TEXT,
      order_number TEXT,order_type TEXT,dining_table_id TEXT,customer_id TEXT,customer_name_snapshot TEXT,
      customer_phone_snapshot TEXT,delivery_address_snapshot TEXT,delivery_recipient_name TEXT,
      delivery_fee_minor INTEGER,discount_minor INTEGER,subtotal_minor INTEGER,tax_minor INTEGER,total_minor INTEGER,updated_at TEXT);
    CREATE TABLE order_items(id TEXT,organization_id TEXT,order_id TEXT,product_variant_id TEXT,
      product_name_snapshot TEXT,variant_name_snapshot TEXT,quantity INTEGER,unit_price_minor INTEGER,
      line_total_minor INTEGER,notes TEXT,tax_rate_basis_points INTEGER,tax_rate_name_snapshot TEXT,created_at TEXT);
    CREATE TABLE customers(id TEXT,organization_id TEXT,name TEXT,phone TEXT,email TEXT);
    CREATE TABLE delivery_details(organization_id TEXT,order_id TEXT,recipient_name TEXT,recipient_phone TEXT,address TEXT);
    INSERT INTO orders VALUES('order','org','branch','device','completed','ORD-1','dine_in','table','customer',
      'Original customer','0300',NULL,NULL,0,0,78000,0,78000,'2026-01-01T10:00:00Z');
    INSERT INTO order_items VALUES('item','org','order','variant','Original burger','Regular',1,78000,78000,NULL,0,NULL,'2026-01-01');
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
