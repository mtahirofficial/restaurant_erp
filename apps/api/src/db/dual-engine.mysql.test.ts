import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { fileURLToPath } from 'node:url';
import { createMysqlPool } from './mysql.js';
import { migrateMysql, mysqlStatus } from './migrate.js';
import {
  MARIADB_010_ADAPTER_ID,
  MARIADB_STRICT_SQL_MODE,
  MYSQL_STRICT_SQL_MODE,
  queryMysqlEngine,
  type MysqlEngine,
} from './mysql-engine.js';
import { checkoutWebPos, parseWebCheckout } from '../pos/web-checkout.js';
import { acceptEvent, validateSyncEvent } from '../sync/routes.js';
import { processSyncEvent } from '../sync/materialize.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../../../database/mysql/migrations/', import.meta.url),
);

function parseLocalAdminUrl(raw: string): mysql.ConnectionOptions {
  const url = new URL(raw);
  assert.equal(url.protocol, 'mysql:');
  assert(
    LOCAL_HOSTS.has(url.hostname.toLowerCase()),
    'Dual-engine tests only run against localhost servers',
  );
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: 'mysql',
    timezone: 'Z',
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
  };
}

async function copyMigrations001To027(): Promise<{ dir: string; files: string[] }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'restaurant-def11j-mig-'));
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name) && name < '028_')
    .sort();
  assert.equal(files.length, 27, `Expected 27 migrations (001..027), got ${files.length}`);
  assert(
    !files.some((name) => name.startsWith('028_')),
    'Migration 028 must never be applied in DEF-11J',
  );
  for (const file of files) {
    await copyFile(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
  }
  return { dir, files };
}

async function runDualEngineSuite(expectedEngine: MysqlEngine, adminUrl: string): Promise<void> {
  const adminOptions = parseLocalAdminUrl(adminUrl);
  const database = `def11j_${expectedEngine}_${randomBytes(8).toString('hex')}`;
  assert.match(database, /^def11j_(mysql|mariadb)_[a-f0-9]{16}$/);

  const admin = await mysql.createConnection(adminOptions);
  const { dir: migrations001To027, files } = await copyMigrations001To027();
  let created = false;
  let pool: Pool | undefined;
  let singlePool: Pool | undefined;
  let rawMigrationPool: Pool | undefined;
  let lockConnA: mysql.PoolConnection | undefined;
  let lockConnB: mysql.PoolConnection | undefined;
  const warnings: string[] = [];
  const originalWarn = console.warn;

  try {
    const [globalBefore] = await admin.query<RowDataPacket[]>('SELECT @@GLOBAL.sql_mode AS mode');
    const globalSqlModeBefore = String(globalBefore[0]!.mode);

    const detectedAdmin = await queryMysqlEngine(admin);
    assert.equal(detectedAdmin.engine, expectedEngine);

    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
    created = true;

    const basePoolOptions: mysql.PoolOptions = {
      ...adminOptions,
      database,
      connectionLimit: 4,
      waitForConnections: true,
    };

    // Pass a RAW mysql.createPool directly to migrateMysql to prove the migration runner
    // enforces strict SESSION sql_mode even without createMysqlPool().
    rawMigrationPool = mysql.createPool(basePoolOptions);
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    await migrateMysql(rawMigrationPool, migrations001To027);
    console.warn = originalWarn;
    await rawMigrationPool.end();
    rawMigrationPool = undefined;

    if (expectedEngine === 'mariadb') {
      assert.equal(
        warnings.filter((line) => line.includes(MARIADB_010_ADAPTER_ID)).length,
        1,
        `Expected exactly 1 Option C adapter log on MariaDB, got: ${JSON.stringify(warnings)}`,
      );
      assert.match(
        warnings.find((line) => line.includes(MARIADB_010_ADAPTER_ID))!,
        /engine=mariadb.*adapter=mariadb-010-drop-check-to-constraint file=010_sync_materialization_states\.sql statement=1/,
      );
    } else {
      assert.equal(
        warnings.filter((line) => line.includes(MARIADB_010_ADAPTER_ID)).length,
        0,
        'Oracle MySQL must never invoke the MariaDB 010 adapter',
      );
    }

    // Main app pool via createMysqlPool() (strict SQL mode on every connection).
    pool = createMysqlPool(basePoolOptions);
    const expectedSqlMode =
      expectedEngine === 'mariadb' ? MARIADB_STRICT_SQL_MODE : MYSQL_STRICT_SQL_MODE;

    // 1. Canonical checksum verification for all 27 migrations (including 010).
    const status = await mysqlStatus(pool, migrations001To027);
    assert.equal(status.length, 27);
    for (const file of files) {
      const version = file.split('_')[0]!;
      const diskHash = createHash('sha256')
        .update(await readFile(path.join(migrations001To027, file), 'utf8'))
        .digest('hex');
      const record = status.find((entry) => entry.version === version);
      assert(record, `Missing migration record for ${file}`);
      assert.equal(record.checksum, diskHash, `Canonical checksum mismatch for ${file}`);
    }
    // Re-run is a clean no-op.
    await migrateMysql(pool, migrations001To027);
    assert.equal((await mysqlStatus(pool, migrations001To027)).length, 27);

    // 2. Raw DROP CHECK proof on MariaDB (confirms adapter was truly needed).
    if (expectedEngine === 'mariadb') {
      await assert.rejects(
        pool.query('ALTER TABLE sync_inbox DROP CHECK chk_sync_inbox_status'),
        (err: unknown) => (err as { code?: string }).code === 'ER_PARSE_ERROR',
      );
    }

    // 3. Strict SQL mode across pool.query, pool.execute, new, reused, and transaction connections.
    const [poolQueryMode] = await pool.query<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    assert.equal(String(poolQueryMode[0]!.mode), expectedSqlMode);
    const [poolExecMode] = await pool.execute<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    assert.equal(String(poolExecMode[0]!.mode), expectedSqlMode);

    singlePool = createMysqlPool({ ...basePoolOptions, connectionLimit: 1 });
    const conn1 = await singlePool.getConnection();
    const thread1 = conn1.threadId;
    const [c1Mode] = await conn1.query<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    assert.equal(String(c1Mode[0]!.mode), expectedSqlMode);
    conn1.release();

    // Reused connection (same threadId) keeps strict mode.
    const conn2 = await singlePool.getConnection();
    assert.equal(conn2.threadId, thread1);
    const [c2Mode] = await conn2.query<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    assert.equal(String(c2Mode[0]!.mode), expectedSqlMode);
    await conn2.beginTransaction();
    const [txMode] = await conn2.query<RowDataPacket[]>('SELECT @@SESSION.sql_mode AS mode');
    assert.equal(String(txMode[0]!.mode), expectedSqlMode);
    await conn2.rollback();
    conn2.release();
    await singlePool.end();
    singlePool = undefined;

    // Global SQL mode must remain untouched.
    const [globalAfter] = await admin.query<RowDataPacket[]>('SELECT @@GLOBAL.sql_mode AS mode');
    assert.equal(String(globalAfter[0]!.mode), globalSqlModeBefore);

    // 4. Strict SQL mode rejections: invalid date, oversized string, out-of-range decimal.
    const at = new Date();
    const org = randomUUID();
    await assert.rejects(
      pool.query(
        "INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?,?,?,?,?,'not-a-date',?)",
        [randomUUID(), 'BadDate', 'BAD-DATE', 'PKR', 'active', at],
      ),
      (err: unknown) => Boolean((err as { code?: string }).code),
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [randomUUID(), 'LongCode', 'x'.repeat(200), 'PKR', 'active', at, at],
      ),
      (err: unknown) => Boolean((err as { code?: string }).code),
    );

    // Seed baseline fixture.
    const branch = randomUUID();
    const device = randomUUID();
    const actor = randomUUID();
    const loc = randomUUID();
    const unit = randomUUID();
    const ingredient = randomUUID();
    const product = randomUUID();
    const variant = randomUUID();
    const recipe = randomUUID();
    const iso = at.toISOString();

    await pool.query(
      'INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)',
      [org, 'Dual Engine Test', `ORG-${org.slice(0, 8)}`, at, at],
    );
    await pool.query(
      'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [branch, org, 'MAIN', 'Main', at, at],
    );
    await pool.query(
      'INSERT INTO users(id,organization_id,email,username,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [actor, org, `${actor}@example.test`, `u_${actor.slice(0, 8)}`, 'Actor', at, at],
    );
    await pool.query(
      'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [randomUUID(), org, actor, branch, at, at],
    );
    await pool.query(
      'INSERT INTO devices(id,organization_id,branch_id,device_code,name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [device, org, branch, 'POS-1', 'POS 1', at, at],
    );
    await pool.query(
      "INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?,?,?,?,?,'branch',?,?)",
      [loc, org, branch, 'MAIN', 'Main Stock', at, at],
    );
    await pool.query(
      'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [unit, org, 'KG', 'Kilogram', 'mass', at, at],
    );
    await pool.query(
      'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [ingredient, org, 'BEEF', 'Beef', unit, at, at],
    );
    await assert.rejects(
      pool.query(
        'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,?,?)',
        [randomUUID(), org, loc, ingredient, '99999999999999999999.999999', at],
      ),
      (err: unknown) => Boolean((err as { code?: string }).code),
    );
    await pool.query(
      'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,?,?)',
      [randomUUID(), org, loc, ingredient, '10', at],
    );
    await pool.query(
      'INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [randomUUID(), org, loc, ingredient, '10', '10000', '100000', at],
    );
    // Negative quantity CHECK constraint enforcement.
    await assert.rejects(
      pool.query(
        'UPDATE inventory_balances SET quantity=-1 WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      ),
      (err: unknown) => Boolean((err as { code?: string }).code),
    );

    // 5. Triggers (001 delete + 025 update immutability).
    const [triggers] = await pool.query<RowDataPacket[]>(
      'SELECT TRIGGER_NAME FROM information_schema.triggers WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME',
    );
    assert.deepEqual(
      triggers.map((row) => String(row.TRIGGER_NAME)),
      ['prevent_stock_movement_delete', 'prevent_stock_movement_update'],
    );
    const seedMovementId = randomUUID();
    await pool.query(
      "INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,source_type,source_id,occurred_at,created_at,updated_at) VALUES(?,?,?,?,10,10000,'opening',?,?,?,?)",
      [seedMovementId, org, loc, ingredient, seedMovementId, at, at, at],
    );
    await assert.rejects(
      pool.query('UPDATE stock_movements SET quantity_delta=5 WHERE id=?', [seedMovementId]),
      /Stock movements are immutable/,
    );
    await assert.rejects(
      pool.query('DELETE FROM stock_movements WHERE id=?', [seedMovementId]),
      /Stock movements are immutable/,
    );

    // 6. Migration 019 foreign-key behavior (fk_orders_pos_device + nullable device_id).
    const [ordersDdl] = await pool.query<RowDataPacket[]>('SHOW CREATE TABLE orders');
    assert.match(String(ordersDdl[0]!['Create Table']), /fk_orders_pos_device/);
    const webOrderId = randomUUID();
    await pool.query(
      `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,
        checkout_channel,web_checkout_key,web_checkout_hash,
        subtotal_minor,tax_minor,total_minor,idempotency_key,payment_status,created_by,created_at,updated_at)
       VALUES(?,?,?,NULL,'WEB-FK-1','takeaway','draft','web',?,?,1000,0,1000,?,'unpaid',?,?,?)`,
      [webOrderId, org, branch, randomUUID(), 'a'.repeat(64), randomUUID(), actor, at, at],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,
          subtotal_minor,tax_minor,total_minor,idempotency_key,payment_status,created_by,created_at,updated_at)
         VALUES(?,?,?,?,'BAD-FK-1','takeaway','draft',1000,0,1000,?,'unpaid',?,?,?)`,
        [randomUUID(), org, branch, randomUUID(), randomUUID(), actor, at, at],
      ),
      (err: unknown) => (err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2',
    );

    // 7. JSON extraction and NULL handling + invalid JSON rejection.
    const [jsonRows] = await pool.query<RowDataPacket[]>(
      `SELECT
        JSON_UNQUOTE(JSON_EXTRACT('{"actorUserId":null}', '$.actorUserId')) AS raw_unquoted_null,
        NULLIF(JSON_UNQUOTE(JSON_EXTRACT('{"actorUserId":null}', '$.actorUserId')), 'null') AS nullif_null,
        JSON_UNQUOTE(JSON_EXTRACT('{"actorUserId":"abc"}', '$.actorUserId')) AS val_str`,
    );
    assert.equal(jsonRows[0]!.raw_unquoted_null, 'null');
    assert.equal(jsonRows[0]!.nullif_null, null);
    assert.equal(jsonRows[0]!.val_str, 'abc');
    await assert.rejects(
      pool.query(
        "INSERT INTO sync_event_state_history(organization_id,device_id,event_id,state,detail_json,occurred_at) VALUES(?,?,?,'received','{not-json',?)",
        [org, device, randomUUID(), at],
      ),
      (err: unknown) => Boolean((err as { code?: string }).code),
    );

    // 8. GET_LOCK / RELEASE_LOCK mutual exclusion across two connections.
    const lockName = `def11j_${expectedEngine}_${randomBytes(4).toString('hex')}`;
    lockConnA = await pool.getConnection();
    lockConnB = await pool.getConnection();
    const [acqA] = await lockConnA.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS ok', [
      lockName,
    ]);
    assert.equal(Number(acqA[0]!.ok), 1);
    const [acqBBlocked] = await lockConnB.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS ok', [
      lockName,
    ]);
    assert.equal(Number(acqBBlocked[0]!.ok), 0);
    const [relA] = await lockConnA.query<RowDataPacket[]>('SELECT RELEASE_LOCK(?) AS ok', [
      lockName,
    ]);
    assert.equal(Number(relA[0]!.ok), 1);
    const [acqB] = await lockConnB.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS ok', [
      lockName,
    ]);
    assert.equal(Number(acqB[0]!.ok), 1);
    const [relB] = await lockConnB.query<RowDataPacket[]>('SELECT RELEASE_LOCK(?) AS ok', [
      lockName,
    ]);
    assert.equal(Number(relB[0]!.ok), 1);
    lockConnA.release();
    lockConnA = undefined;
    lockConnB.release();
    lockConnB = undefined;

    // 9. WAC and inventory invariants via real checkoutWebPos.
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
    const checkoutInput = parseWebCheckout({
      checkoutKey: randomUUID(),
      branchId: branch,
      orderType: 'takeaway',
      items: [{ variantId: variant, quantity: 2 }],
      expectedTotalMinor: 156000,
      payments: [
        { method: 'cash', amountMinor: 56000, tenderedMinor: 60000 },
        { method: 'card', amountMinor: 100000, tenderedMinor: 100000 },
      ],
    });
    const [firstSale, retrySale] = await Promise.all([
      checkoutWebPos(pool, { organizationId: org, userId: actor }, checkoutInput),
      checkoutWebPos(pool, { organizationId: org, userId: actor }, checkoutInput),
    ]);
    assert.equal(firstSale.invoiceId, retrySale.invoiceId);
    assert.notEqual(firstSale.alreadyFinalized, retrySale.alreadyFinalized);

    const [afterSale] = await pool.query<RowDataPacket[]>(
      `SELECT b.quantity AS bal_qty, c.quantity AS cost_qty, c.average_cost_paisa, c.inventory_value_minor,
        (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND source_type='sale') AS sale_moves,
        (SELECT COUNT(*) FROM customer_invoices WHERE organization_id=?) AS invoices
       FROM inventory_balances b
       JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
       WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=?`,
      [org, org, org, loc, ingredient],
    );
    assert.equal(String(afterSale[0]!.bal_qty), '9.000000');
    assert.equal(String(afterSale[0]!.cost_qty), '9.000000');
    assert.equal(String(afterSale[0]!.average_cost_paisa), '10000.000000');
    assert.equal(Number(afterSale[0]!.inventory_value_minor), 90000);
    assert.equal(Number(afterSale[0]!.sale_moves), 1);
    assert.equal(Number(afterSale[0]!.invoices), 1);

    await assert.rejects(
      checkoutWebPos(
        pool,
        { organizationId: org, userId: actor },
        parseWebCheckout({
          checkoutKey: randomUUID(),
          branchId: branch,
          orderType: 'takeaway',
          items: [{ variantId: variant, quantity: 999 }],
          expectedTotalMinor: 77922000,
          payments: [{ method: 'cash', amountMinor: 77922000, tenderedMinor: 77922000 }],
        }),
      ),
      /INSUFFICIENT_STOCK/,
    );

    // 10. Sync materialization: out-of-order dependency, duplicate delivery, concurrent idempotency, conflict rollback.
    // Note: acceptEvent uses getMysqlPool() internally, so point env temporarily only via acceptEvent's pool?
    // Wait: acceptEvent calls getMysqlPool() directly — instead temporarily bind MYSQL_* to this disposable DB!
    const prevEnv = {
      MYSQL_HOST: process.env.MYSQL_HOST,
      MYSQL_PORT: process.env.MYSQL_PORT,
      MYSQL_DATABASE: process.env.MYSQL_DATABASE,
      MYSQL_USER: process.env.MYSQL_USER,
      MYSQL_PASSWORD: process.env.MYSQL_PASSWORD,
      MYSQL_SSL: process.env.MYSQL_SSL,
    };
    const { closeMysqlPool, getMysqlPool } = await import('./mysql.js');
    await closeMysqlPool();
    process.env.MYSQL_HOST = String(adminOptions.host);
    process.env.MYSQL_PORT = String(adminOptions.port);
    process.env.MYSQL_DATABASE = database;
    process.env.MYSQL_USER = String(adminOptions.user);
    process.env.MYSQL_PASSWORD = String(adminOptions.password);
    process.env.MYSQL_SSL = 'false';

    try {
      const [appPoolMode] = await getMysqlPool().query<RowDataPacket[]>(
        'SELECT @@SESSION.sql_mode AS mode',
      );
      assert.equal(String(appPoolMode[0]!.mode), expectedSqlMode);
      const scope = { organizationId: org, branchId: branch, deviceId: device, userId: actor };
      const envelope = (
        type: string,
        aggregate: string,
        sequence: number,
        eventId: string,
        extra: Record<string, unknown>,
      ) => {
        const result = validateSyncEvent({
          id: eventId,
          idempotencyKey: eventId,
          sequence,
          eventType: type,
          aggregateType: type.startsWith('inventory.') ? 'inventory_operation' : 'customer',
          aggregateId: aggregate,
          payloadVersion: 2,
          occurredAt: iso,
          payload: {
            contractVersion: 2,
            organizationId: org,
            branchId: branch,
            deviceId: device,
            sourceTransactionId: aggregate,
            eventId,
            idempotencyKey: eventId,
            occurredAt: iso,
            ...extra,
          },
        });
        assert.equal(result.error, null, JSON.stringify(result.error));
        return result.event!;
      };

      const customer = randomUUID();
      const firstId = randomUUID();
      const secondId = randomUUID();
      const customerSnap = {
        id: customer,
        code: 'C-DUAL',
        name: 'Dual Customer',
        phone: '03001234567',
        email: null,
        createdAt: iso,
        updatedAt: iso,
      };
      const common = {
        entityType: 'customer',
        entityId: customer,
        actorUserId: actor,
        auditId: randomUUID(),
      };
      const createEvt = envelope('customer.create', customer, 1, firstId, {
        ...common,
        operation: 'created',
        dependsOnEventIds: [],
        snapshot: customerSnap,
      });
      const updateEvt = envelope('customer.update', customer, 2, secondId, {
        ...common,
        operation: 'updated',
        dependsOnEventIds: [firstId],
        snapshot: {
          ...customerSnap,
          name: 'Dual Customer Updated',
          updatedAt: new Date(at.getTime() + 1000).toISOString(),
        },
      });
      await acceptEvent(scope, updateEvt);
      assert.equal(
        (await processSyncEvent(pool, org, device, secondId)).status,
        'pending_application',
      );
      await acceptEvent(scope, createEvt);
      assert.equal((await processSyncEvent(pool, org, device, firstId)).status, 'applied');
      assert.equal((await processSyncEvent(pool, org, device, secondId)).status, 'applied');
      assert.equal((await acceptEvent(scope, createEvt)).duplicate, true);

      const opId = randomUUID();
      const movId = randomUUID();
      const adjEvt = envelope('inventory.adjustment', opId, 3, opId, {
        operationId: opId,
        operationType: 'adjustment',
        stockLocationId: loc,
        ingredientId: ingredient,
        baseUnitId: unit,
        direction: 'increase',
        quantityBeforeScaled: 9000000,
        requestedQuantityDeltaScaled: 2000000,
        quantityDeltaScaled: 2000000,
        quantityAfterScaled: 11000000,
        quantityScaled: 2000000,
        unitCostScaled: 10000000000,
        inventoryValueBeforeMinor: 90000,
        inventoryValueAfterMinor: 110000,
        inventoryValueChangeMinor: 20000,
        wacBeforeScaled: 10000000000,
        wacAfterScaled: 10000000000,
        movementId: movId,
        reason: 'Dual engine count',
        notes: null,
        actorUserId: actor,
        auditId: randomUUID(),
        dependsOnEventId: null,
      });
      await acceptEvent(scope, adjEvt);
      const concurrent = await Promise.all([
        processSyncEvent(pool, org, device, opId),
        processSyncEvent(pool, org, device, opId),
      ]);
      assert.deepEqual(
        concurrent.map((r) => r.status),
        ['applied', 'applied'],
      );

      const conflictId = randomUUID();
      const conflictMov = randomUUID();
      const conflictEvt = envelope('inventory.adjustment', conflictId, 4, conflictId, {
        ...adjEvt.payload,
        sourceTransactionId: conflictId,
        eventId: conflictId,
        idempotencyKey: conflictId,
        operationId: conflictId,
        movementId: conflictMov,
        quantityBeforeScaled: 9000000,
        quantityAfterScaled: 11000000,
      });
      await acceptEvent(scope, conflictEvt);
      assert.equal((await processSyncEvent(pool, org, device, conflictId)).status, 'conflict');

      const [finalState] = await pool.query<RowDataPacket[]>(
        `SELECT b.quantity, c.inventory_value_minor,
          (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND id=?) AS adj_moves,
          (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND id=?) AS conflict_moves,
          (SELECT name FROM customers WHERE organization_id=? AND id=?) AS customer_name
         FROM inventory_balances b
         JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
         WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=?`,
        [org, movId, org, conflictMov, org, customer, org, loc, ingredient],
      );
      assert.equal(String(finalState[0]!.quantity), '11.000000');
      assert.equal(Number(finalState[0]!.inventory_value_minor), 110000);
      assert.equal(Number(finalState[0]!.adj_moves), 1);
      assert.equal(Number(finalState[0]!.conflict_moves), 0);
      assert.equal(String(finalState[0]!.customer_name), 'Dual Customer Updated');
    } finally {
      await closeMysqlPool();
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    console.warn = originalWarn;
    lockConnA?.release();
    lockConnB?.release();
    if (singlePool) await singlePool.end().catch(() => undefined);
    if (rawMigrationPool) await rawMigrationPool.end().catch(() => undefined);
    if (pool) await pool.end().catch(() => undefined);
    if (created) {
      assert.match(database, /^def11j_(mysql|mariadb)_[a-f0-9]{16}$/);
      await admin.query(`DROP DATABASE \`${database}\``);
    }
    await admin.end();
    await rm(migrations001To027, { recursive: true, force: true });
  }
}

test(
  'dual-engine regression suite passes on Oracle MySQL 8.4',
  { skip: !process.env.MYSQL_DUAL_TEST_ADMIN_URL },
  async () => {
    await runDualEngineSuite('mysql', process.env.MYSQL_DUAL_TEST_ADMIN_URL!);
  },
);

test(
  'dual-engine regression suite passes on MariaDB 11.4',
  { skip: !process.env.MARIADB_DUAL_TEST_ADMIN_URL },
  async () => {
    await runDualEngineSuite('mariadb', process.env.MARIADB_DUAL_TEST_ADMIN_URL!);
  },
);
