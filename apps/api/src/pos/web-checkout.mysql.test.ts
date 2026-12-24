import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { migrateMysql } from '../db/migrate.js';
import { checkoutWebPos, parseWebCheckout } from './web-checkout.js';

// Opt in with a local MySQL administrator URL. Only a freshly named test database is used.
test(
  'web checkout on MySQL preserves stock, rollback and concurrent idempotency',
  {
    skip: !process.env.MYSQL_TEST_ADMIN_URL,
  },
  async () => {
    const url = new URL(process.env.MYSQL_TEST_ADMIN_URL!);
    assert.equal(url.protocol, 'mysql:');
    assert(
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
      'Use a local test MySQL server',
    );
    const config = {
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port || 3306),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      timezone: 'Z',
      supportBigNumbers: true,
      bigNumberStrings: true,
    };
    const database = 'restaurant_test_' + randomUUID().replaceAll('-', '');
    const admin = await mysql.createConnection({ ...config, database: 'mysql' });
    let pool: Pool | undefined;
    let created = false;
    try {
      await admin.query('CREATE DATABASE `' + database + '` CHARACTER SET utf8mb4');
      created = true;
      pool = mysql.createPool({ ...config, database, connectionLimit: 4 });
      const migrations = fileURLToPath(
        new URL('../../../../database/mysql/migrations/', import.meta.url),
      );
      await migrateMysql(pool, migrations);
      const [org, branch, actor, location, unit, ingredient, product, variant, recipe] = Array.from(
        { length: 9 },
        () => randomUUID(),
      ) as [string, string, string, string, string, string, string, string, string];
      const at = new Date();
      await pool.query(
        'INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)',
        [org, 'Test', 'TEST', at, at],
      );
      await pool.query(
        'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [branch, org, 'MAIN', 'Main', at, at],
      );
      await pool.query(
        'INSERT INTO users(id,organization_id,email,username,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [actor, org, 'cashier@example.test', 'cashier', 'Cashier', at, at],
      );
      await pool.query(
        "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?,?,?,?,?,'branch',?,?)",
        [location, org, branch, 'MAIN', 'Main stock', at, at],
      );
      await pool.query(
        'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [unit, org, 'G', 'Gram', 'mass', at, at],
      );
      await pool.query(
        'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [ingredient, org, 'BEEF', 'Beef', unit, at, at],
      );
      await pool.query(
        'INSERT INTO products(id,organization_id,code,name,product_type,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [product, org, 'BURGER', 'Burger', 'prepared', at, at],
      );
      await pool.query(
        'INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [variant, org, product, 'BURGER-R', 'Regular', 78000, at, at],
      );
      await pool.query(
        'INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [recipe, org, variant, 1, '1', at, at, at],
      );
      await pool.query(
        'INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [randomUUID(), org, recipe, ingredient, '0.5', at, at],
      );
      await pool.query(
        'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,?,?)',
        [randomUUID(), org, location, ingredient, '10', at],
      );
      await pool.query(
        'INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [randomUUID(), org, location, ingredient, '10', '10000', '100000', at],
      );
      const scope = { organizationId: org, userId: actor };
      const body = {
        checkoutKey: randomUUID(),
        branchId: branch,
        orderType: 'takeaway',
        items: [{ variantId: variant, quantity: 2 }],
        expectedTotalMinor: 156000,
        payments: [
          { method: 'cash', amountMinor: 56000, tenderedMinor: 60000 },
          { method: 'card', amountMinor: 100000, tenderedMinor: 100000 },
        ],
      };
      const input = parseWebCheckout(body);
      const [first, duplicate] = await Promise.all([
        checkoutWebPos(pool, scope, input),
        checkoutWebPos(pool, scope, input),
      ]);
      assert.equal(first.invoiceId, duplicate.invoiceId);
      assert.notEqual(first.alreadyFinalized, duplicate.alreadyFinalized);
      const [balances] = await pool.query<RowDataPacket[]>(
        'SELECT quantity FROM inventory_balances WHERE organization_id=?',
        [org],
      );
      assert.equal(Number(balances[0]!.quantity), 9);
      const [counts] = await pool.query<RowDataPacket[]>(
        'SELECT (SELECT COUNT(*) FROM orders WHERE organization_id=?) orders_count,(SELECT COUNT(*) FROM stock_movements WHERE organization_id=?) movements_count,(SELECT COUNT(*) FROM order_payments WHERE organization_id=?) payments_count,(SELECT COUNT(*) FROM customer_invoices WHERE organization_id=?) invoices_count',
        [org, org, org, org],
      );
      assert.deepEqual(
        [
          counts[0]!.orders_count,
          counts[0]!.movements_count,
          counts[0]!.payments_count,
          counts[0]!.invoices_count,
        ].map(Number),
        [1, 1, 2, 1],
      );
      const deviceId = randomUUID();
      const draftId = randomUUID();
      const draftItemId = randomUUID();
      await pool.query(
        'INSERT INTO devices(id,organization_id,branch_id,device_code,name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [deviceId, org, branch, 'POS-TEST', 'Test POS', at, at],
      );
      await pool.query(
        `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,
          subtotal_minor,tax_minor,total_minor,idempotency_key,payment_status,created_by,created_at,updated_at)
         VALUES(?,?,?,?,?,'takeaway','draft',?,0,?,?,'unpaid',?,?,?)`,
        [draftId, org, branch, deviceId, 'DRAFT-TEST', 156000, 156000, draftId, actor, at, at],
      );
      await pool.query(
        `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,
          line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          draftItemId,
          org,
          draftId,
          variant,
          2,
          78000,
          156000,
          'Original Burger',
          'Regular',
          'BURGER-R',
          at,
          at,
        ],
      );
      const draftRequest = parseWebCheckout({
        ...body,
        checkoutKey: randomUUID(),
        draftOrderId: draftId,
      });
      const [draftFirst, draftRetry] = await Promise.all([
        checkoutWebPos(pool, scope, draftRequest),
        checkoutWebPos(pool, scope, draftRequest),
      ]);
      assert.equal(draftFirst.orderId, draftId);
      assert.equal(draftFirst.invoiceId, draftRetry.invoiceId);
      const [draftItems] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM order_items WHERE organization_id=? AND order_id=?',
        [org, draftId],
      );
      assert.deepEqual(
        draftItems.map((row) => row.id),
        [draftItemId],
      );
      await assert.rejects(
        checkoutWebPos(
          pool,
          scope,
          parseWebCheckout({
            ...body,
            checkoutKey: randomUUID(),
            items: [{ variantId: variant, quantity: 999 }],
            expectedTotalMinor: 77922000,
            payments: [{ method: 'cash', amountMinor: 77922000, tenderedMinor: 77922000 }],
          }),
        ),
        /INSUFFICIENT_STOCK/,
      );
      await pool.query(
        "CREATE TRIGGER test_invoice_failure BEFORE INSERT ON customer_invoices FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test invoice failure'",
      );
      await assert.rejects(
        checkoutWebPos(pool, scope, parseWebCheckout({ ...body, checkoutKey: randomUUID() })),
        /test invoice failure/,
      );
      const [after] = await pool.query<RowDataPacket[]>(
        'SELECT quantity FROM inventory_balances WHERE organization_id=?',
        [org],
      );
      assert.equal(Number(after[0]!.quantity), 8);
    } finally {
      if (pool) await pool.end();
      if (created) await admin.query('DROP DATABASE `' + database + '`');
      await admin.end();
    }
  },
);
