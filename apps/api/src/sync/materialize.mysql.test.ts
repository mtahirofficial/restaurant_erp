import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import type { RowDataPacket } from 'mysql2/promise';
import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { acceptEvent, validateSyncEvent } from './routes.js';
import { processSyncEvent } from './materialize.js';
import { checkoutWebPos, parseWebCheckout } from '../pos/web-checkout.js';
import { migrateSqlite } from '../db/migrate.js';
import { sqliteAll } from '../db/sqlite.js';

// This test only writes to a separately created, migrated local test database.
const database = process.env.MYSQL_SYNC_TEST_DATABASE;

/** Produce real outbox rows with the desktop SQLite checkout triggers. */
async function localCheckoutEvents(input: {
  org: string;
  branch: string;
  device: string;
  actor: string;
  location: string;
  unit: string;
  ingredient: string;
  product: string;
  variant: string;
  recipe: string;
  supplier: string;
  quantity: bigint;
  cost: bigint;
  value: bigint;
  at: string;
}) {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  const order = randomUUID(),
    item = randomUUID();
  try {
    migrateSqlite(
      db,
      fileURLToPath(new URL('../../../../database/sqlite/migrations/', import.meta.url)),
    );
    const { org, branch, device, actor, location, unit, ingredient, product, variant, recipe, at } =
      input;
    db.run(
      'INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [org, 'Sync test', 'TEST', 'PKR', 'active', at, at],
    );
    db.run(
      'INSERT INTO branches(id,organization_id,code,name,timezone,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [branch, org, 'MAIN', 'Main', 'Asia/Karachi', 'active', at, at],
    );
    db.run(
      'INSERT INTO users(id,organization_id,email,display_name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [actor, org, 'test@example.test', 'Test', 'active', at, at],
    );
    db.run(
      'INSERT INTO devices(id,organization_id,branch_id,device_code,name,device_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [device, org, branch, 'POS3', 'POS3', 'pos', 'active', at, at],
    );
    // Retained local history keeps the new checkout above the device's prior
    // sequence numbers. This legacy row is not part of the uploaded fixture.
    const history = randomUUID();
    db.run(
      "INSERT INTO sync_outbox(id,organization_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,created_at,updated_at) VALUES(?,?,?,'recipe',?,18000,'recipe.item.created','{}',?,?,?)",
      [history, org, device, history, at, at, at],
    );
    db.run(
      'INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [location, org, branch, 'MAIN', 'Main', 'branch', 'active', at, at],
    );
    db.run(
      'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [unit, org, 'G', 'Gram', 'mass', at, at],
    );
    db.run(
      'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [ingredient, org, 'BEEF', 'Beef', unit, at, at],
    );
    db.run(
      'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity_scaled,updated_at) VALUES(?,?,?,?,?,?)',
      [randomUUID(), org, location, ingredient, Number(input.quantity), at],
    );
    db.run(
      'INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity_scaled,average_cost_scaled,inventory_value_minor,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        randomUUID(),
        org,
        location,
        ingredient,
        Number(input.quantity),
        Number(input.cost),
        Number(input.value),
        at,
      ],
    );
    db.run(
      'INSERT INTO products(id,organization_id,code,name,product_type,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [product, org, 'P', 'Burger', 'prepared', 1, at, at],
    );
    db.run(
      'INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [variant, org, product, 'V', 'Regular', 1000, 1, at, at],
    );
    db.run(
      'INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [recipe, org, variant, 1, '1', '2000-01-01T00:00:00.000Z', at, at],
    );
    db.run(
      'INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity_scaled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [randomUUID(), org, recipe, ingredient, 1000000, at, at],
    );
    db.run(
      "INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,stock_location_id,created_by,subtotal_minor,tax_minor,total_minor,idempotency_key,created_at,updated_at) VALUES(?,?,?,?,?,'takeaway','draft',?,?,1000,0,1000,?,?,?)",
      [order, org, branch, device, 'REAL-SQLITE-1', location, actor, randomUUID(), at, at],
    );
    db.run(
      'INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      [item, org, order, variant, 1, 1000, 1000, 'Burger', 'Regular', 'V', at, at],
    );
    db.run(
      'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        randomUUID(),
        org,
        order,
        actor,
        JSON.stringify([
          { id: randomUUID(), method: 'cash', amountMinor: 1000, tenderedMinor: 1000 },
        ]),
        at,
      ],
    );
    db.run(
      'INSERT INTO suppliers(id,organization_id,code,name,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [input.supplier, org, 'SUP', 'Supplier', 'active', at, at],
    );
    const receipt = randomUUID();
    db.run(
      'INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        randomUUID(),
        org,
        actor,
        device,
        JSON.stringify({
          invoiceId: receipt,
          eventId: randomUUID(),
          supplierId: input.supplier,
          locationId: location,
          purchaseOrderId: null,
          invoiceNumber: 'REAL-PURCHASE-1',
          invoicedAt: at,
          totalMinor: 30000,
          discountMinor: 0,
          taxMinor: 0,
          chargesMinor: 0,
          items: [
            {
              id: randomUUID(),
              movementId: randomUUID(),
              ingredientId: ingredient,
              purchaseQuantityScaled: 1000000,
              quantityScaled: 2000000,
              purchaseUnitId: unit,
              conversionFactorScaled: 2000000,
              purchaseUnitPriceMinor: 30000,
              lineDiscountMinor: 0,
              netLineMinor: 30000,
              unitCostScaled: 15000000000,
              lineTotalMinor: 30000,
            },
          ],
        }),
        at,
      ],
    );
    const rows = sqliteAll<{
      id: string;
      idempotency_key: string;
      sequence_no: number;
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      payload_version: number;
      payload: string;
      occurred_at: string;
    }>(
      db,
      "SELECT * FROM sync_outbox WHERE event_type IN ('order.finalized','invoice.issued','purchase.received') ORDER BY sequence_no",
    );
    const costResult = sqliteAll<{
      quantity_scaled: number;
      average_cost_scaled: number;
      inventory_value_minor: number;
    }>(
      db,
      'SELECT quantity_scaled,average_cost_scaled,inventory_value_minor FROM inventory_costs WHERE location_id=? AND ingredient_id=?',
      [location, ingredient],
    )[0]!;
    return { order, receipt, rows, costResult };
  } finally {
    db.close();
  }
}
test(
  'canonical sync applies in dependency order and preserves ledger idempotency',
  { skip: !database },
  async () => {
    assert.match(database!, /^restaurant_sync_test_[a-f0-9]{12}$/);
    assert.equal(process.env.MYSQL_DATABASE, database);
    assert(['localhost', '127.0.0.1', '::1'].includes(process.env.MYSQL_HOST ?? ''));
    const pool = getMysqlPool(),
      id = randomUUID;
    const org = id(),
      branch = id(),
      device = id(),
      actor = id(),
      unit = id(),
      ingredient = id(),
      loc = id();
    const at = new Date(),
      iso = at.toISOString();
    try {
      await pool.query(
        'INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)',
        [org, 'Sync test', org, at, at],
      );
      await pool.query(
        'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [branch, org, 'MAIN', 'Main', at, at],
      );
      await pool.query(
        'INSERT INTO users(id,organization_id,email,username,display_name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [actor, org, actor + '@example.test', actor, 'Test', at, at],
      );
      await pool.query(
        'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [id(), org, actor, branch, at, at],
      );
      await pool.query(
        'INSERT INTO devices(id,organization_id,branch_id,device_code,name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [device, org, branch, 'POS', 'POS', at, at],
      );
      await pool.query(
        'INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [loc, org, branch, 'MAIN', 'Main', 'branch', at, at],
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
        'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,?,?)',
        [id(), org, loc, ingredient, '10', at],
      );
      await pool.query(
        'INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [id(), org, loc, ingredient, '10', '10000', '100000', at],
      );
      const scope = { organizationId: org, branchId: branch, deviceId: device, userId: actor };
      const envelope = (
        type: string,
        aggregate: string,
        sequence: number,
        eventId: string,
        extra: Record<string, unknown>,
      ) => {
        const payload = {
          contractVersion: 2,
          organizationId: org,
          branchId: branch,
          deviceId: device,
          sourceTransactionId: aggregate,
          eventId,
          idempotencyKey: eventId,
          occurredAt: iso,
          ...extra,
        };
        const result = validateSyncEvent({
          id: eventId,
          idempotencyKey: eventId,
          sequence,
          eventType: type,
          aggregateType: type.startsWith('inventory.')
            ? 'inventory_operation'
            : type.startsWith('inventory_count.')
              ? 'inventory_count'
              : type.startsWith('transfer.')
                ? 'stock_transfer'
                : type.startsWith('order.')
                  ? 'order'
                  : type === 'invoice.issued'
                    ? 'invoice'
                    : 'customer',
          aggregateId: aggregate,
          payloadVersion: 2,
          occurredAt: iso,
          payload,
        });
        assert.equal(result.error, null);
        return result.event!;
      };
      const customer = id(),
        first = id(),
        second = id();
      const snap = {
        id: customer,
        code: 'C1',
        name: 'Customer',
        phone: '03001234567',
        email: null,
        createdAt: iso,
        updatedAt: iso,
      };
      const common = {
        entityType: 'customer',
        entityId: customer,
        actorUserId: actor,
        auditId: id(),
      };
      const updateEvent = envelope('customer.update', customer, 2, second, {
        ...common,
        operation: 'updated',
        dependsOnEventIds: [first],
        snapshot: {
          ...snap,
          name: 'Updated',
          updatedAt: new Date(at.getTime() + 1000).toISOString(),
        },
      });
      const createEvent = envelope('customer.create', customer, 1, first, {
        ...common,
        operation: 'created',
        dependsOnEventIds: [],
        snapshot: snap,
      });
      await acceptEvent(scope, updateEvent);
      assert.equal(
        (await processSyncEvent(pool, org, device, second)).status,
        'pending_application',
      );
      await acceptEvent(scope, createEvent);
      assert.equal((await processSyncEvent(pool, org, device, first)).status, 'applied');
      assert.equal((await processSyncEvent(pool, org, device, second)).status, 'applied');
      assert.equal((await acceptEvent(scope, createEvent)).duplicate, true);
      const operation = id(),
        movement = id();
      const adjustment = envelope('inventory.adjustment', operation, 3, operation, {
        operationId: operation,
        operationType: 'adjustment',
        stockLocationId: loc,
        ingredientId: ingredient,
        baseUnitId: unit,
        direction: 'increase',
        quantityBeforeScaled: 10000000,
        requestedQuantityDeltaScaled: 1000000,
        quantityDeltaScaled: 1000000,
        quantityAfterScaled: 11000000,
        quantityScaled: 1000000,
        unitCostScaled: 10000000000,
        inventoryValueBeforeMinor: 100000,
        inventoryValueAfterMinor: 110000,
        inventoryValueChangeMinor: 10000,
        wacBeforeScaled: 10000000000,
        wacAfterScaled: 10000000000,
        movementId: movement,
        reason: 'Count correction',
        notes: null,
        actorUserId: actor,
        auditId: id(),
        dependsOnEventId: null,
      });
      await acceptEvent(scope, adjustment);
      const results = await Promise.all([
        processSyncEvent(pool, org, device, operation),
        processSyncEvent(pool, org, device, operation),
      ]);
      assert.deepEqual(
        results.map((x) => x.status),
        ['applied', 'applied'],
      );
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT b.quantity,c.inventory_value_minor,(SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND id=?) n FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=?',
        [org, movement, org, loc, ingredient],
      );
      assert.equal(String(rows[0]!.quantity), '11.000000');
      assert.equal(Number(rows[0]!.inventory_value_minor), 110000);
      assert.equal(Number(rows[0]!.n), 1);
      const bad = id(),
        badMovement = id();
      const badEvent = envelope('inventory.adjustment', bad, 4, bad, {
        ...adjustment.payload,
        sourceTransactionId: bad,
        eventId: bad,
        idempotencyKey: bad,
        operationId: bad,
        movementId: badMovement,
        quantityBeforeScaled: 10000000,
        quantityAfterScaled: 11000000,
      });
      await acceptEvent(scope, badEvent);
      assert.equal((await processSyncEvent(pool, org, device, bad)).status, 'conflict');
      const [rollback] = await pool.query<RowDataPacket[]>(
        'SELECT (SELECT COUNT(*) FROM stock_adjustments WHERE organization_id=? AND id=?) a,(SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND id=?) m',
        [org, bad, org, badMovement],
      );
      assert.deepEqual([Number(rollback[0]!.a), Number(rollback[0]!.m)], [0, 0]);
      const [feed] = await pool.query<RowDataPacket[]>(
        'SELECT e.id FROM sync_applied_changes a JOIN sync_events e ON e.id=a.event_id WHERE a.organization_id=? ORDER BY a.change_sequence',
        [org],
      );
      assert.deepEqual(
        feed.map((x) => x.id),
        [first, second, operation],
      );
      const supplier = id();
      await pool.query(
        'INSERT INTO suppliers(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [supplier, org, 'SUP', 'Supplier', at, at],
      );
      const receipt = id(),
        receiptLine = id(),
        receiptMovement = id(),
        receiptEvent = id();
      const purchase = envelope('purchase.received', receipt, 5, receiptEvent, {
        receiptId: receipt,
        receiptAt: iso,
        supplierId: supplier,
        purchaseOrderId: null,
        stockLocationId: loc,
        invoiceNumber: 'SUP-001',
        currencyCode: 'PKR',
        discountMinor: 0,
        taxMinor: 0,
        inventoryResults: [
          {
            movementId: receiptMovement,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityAfterScaled: 13000000,
            wacAfterScaled: 10769230769,
            inventoryValueAfterMinor: 140000,
          },
        ],
        additionalChargesMinor: 0,
        totalMinor: 30000,
        lines: [
          {
            id: receiptLine,
            movementId: receiptMovement,
            ingredientId: ingredient,
            baseUnitId: unit,
            receivedQuantityScaled: 2000000,
            purchaseQuantityScaled: 2000000,
            purchaseUnitId: unit,
            conversionFactorScaled: 1000000,
            purchaseUnitPriceMinor: 15000,
            lineDiscountMinor: 0,
            netLineMinor: 30000,
            landedCostMinor: 30000,
            unitCostScaled: 15000000000,
            movementQuantityDeltaScaled: 2000000,
            movementUnitCostScaled: 15000000000,
          },
        ],
      });
      await acceptEvent(scope, purchase);
      assert.equal((await processSyncEvent(pool, org, device, receiptEvent)).status, 'applied');
      assert.equal((await processSyncEvent(pool, org, device, receiptEvent)).status, 'applied');
      const [costs] = await pool.query<RowDataPacket[]>(
        'SELECT quantity,average_cost_paisa,inventory_value_minor FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      );
      assert.deepEqual(
        [
          String(costs[0]!.quantity),
          String(costs[0]!.average_cost_paisa),
          Number(costs[0]!.inventory_value_minor),
        ],
        ['13.000000', '10769.230769', 140000],
      );

      const product = id(),
        variant = id(),
        recipe = id(),
        order = id(),
        item = id(),
        invoice = id(),
        saleEvent = id(),
        saleMovement = id(),
        salePayment = id();
      await pool.query(
        'INSERT INTO products(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [product, org, 'P', 'Burger', at, at],
      );
      await pool.query(
        'INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [variant, org, product, 'V', 'Regular', 1000, at, at],
      );
      await pool.query(
        'INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [recipe, org, variant, 1, '1', at, at, at],
      );
      const sale = envelope('order.finalized', order, 6, saleEvent, {
        finalizedAt: iso,
        orderNumber: 'SALE-1',
        orderType: 'takeaway',
        stockLocationId: loc,
        customerId: null,
        tableId: null,
        subtotalMinor: 1000,
        discountMinor: 0,
        taxMinor: 0,
        deliveryFeeMinor: 0,
        serviceChargeMinor: 0,
        totalMinor: 1000,
        currencyCode: 'PKR',
        paymentStatus: 'paid',
        items: [
          {
            id: item,
            productVariantId: variant,
            skuSnapshot: 'V',
            productNameSnapshot: 'Burger',
            variantNameSnapshot: 'Regular',
            quantity: 1,
            unitPriceMinor: 1000,
            lineTotalMinor: 1000,
            discountMinor: 0,
            taxMinor: 0,
            taxRateBasisPoints: 0,
            notes: null,
            modifiers: [],
          },
        ],
        payments: [
          {
            id: salePayment,
            amountMinor: 1000,
            method: 'cash',
            status: 'paid',
            paidAt: iso,
            tenderedMinor: 1000,
            changeMinor: 0,
          },
        ],
        recipeSnapshots: [
          {
            id: id(),
            orderItemId: item,
            recipeId: recipe,
            recipeVersion: 1,
            ingredientId: ingredient,
            quantityScaled: 1000000,
            unitCostScaled: 10769230769,
            unitCode: 'G',
            unitName: 'Gram',
          },
        ],
        inventoryResults: [
          {
            movementId: saleMovement,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityAfterScaled: 12000000,
            wacAfterScaled: 10769230769,
            inventoryValueAfterMinor: 129231,
          },
        ],
        inventoryMovements: [
          {
            movementId: saleMovement,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityDeltaScaled: -1000000,
            unitCostScaled: 10769230769,
            sourceType: 'sale',
            sourceId: order,
            occurredAt: iso,
          },
        ],
        invoice: { id: invoice, invoiceNumber: 'INV-1', totalMinor: 1000, issuedAt: iso },
        delivery: null,
      });
      await acceptEvent(scope, sale);
      assert.equal((await processSyncEvent(pool, org, device, saleEvent)).status, 'applied');
      const invoiceEvent = id(),
        issued = envelope('invoice.issued', invoice, 7, invoiceEvent, {
          sourceTransactionId: order,
          invoiceId: invoice,
          invoiceNumber: 'INV-1',
          issuedAt: iso,
          totalMinor: 1000,
          dependsOnEventId: saleEvent,
          order: {
            id: order,
            orderNumber: 'SALE-1',
            orderType: 'takeaway',
            currencyCode: 'PKR',
            subtotalMinor: 1000,
            discountMinor: 0,
            taxMinor: 0,
            deliveryFeeMinor: 0,
            totalMinor: 1000,
            customerNameSnapshot: null,
            customerPhoneSnapshot: null,
          },
          items: [
            {
              id: item,
              productVariantId: variant,
              productNameSnapshot: 'Burger',
              variantNameSnapshot: 'Regular',
              skuSnapshot: 'V',
              quantity: 1,
              unitPriceMinor: 1000,
              lineTotalMinor: 1000,
              discountMinor: 0,
              taxMinor: 0,
              taxRateNameSnapshot: null,
            },
          ],
          payments: [
            {
              method: 'cash',
              status: 'paid',
              amountMinor: 1000,
              tenderedMinor: 1000,
              changeMinor: 0,
            },
          ],
        });
      await acceptEvent(scope, issued);
      assert.equal((await processSyncEvent(pool, org, device, invoiceEvent)).status, 'applied');
      assert.equal((await processSyncEvent(pool, org, device, invoiceEvent)).status, 'applied');
      const [saleRows] = await pool.query<RowDataPacket[]>(
        'SELECT (SELECT quantity FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?) q,(SELECT COUNT(*) FROM customer_invoices WHERE organization_id=? AND order_id=?) invoices,(SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND source_id=?) moves',
        [org, loc, ingredient, org, order, org, order],
      );
      assert.deepEqual(
        [String(saleRows[0]!.q), Number(saleRows[0]!.invoices), Number(saleRows[0]!.moves)],
        ['12.000000', 1, 1],
      );
      const [invoiceRows] = await pool.query<RowDataPacket[]>(
        'SELECT invoice_snapshot FROM customer_invoices WHERE organization_id=? AND id=?',
        [org, invoice],
      );
      const invoiceSnapshot =
        typeof invoiceRows[0]!.invoice_snapshot === 'string'
          ? JSON.parse(invoiceRows[0]!.invoice_snapshot)
          : invoiceRows[0]!.invoice_snapshot;
      assert.equal(invoiceSnapshot.items[0].productName, 'Burger');
      assert.equal(invoiceSnapshot.paidMinor, '1000');

      const branch2 = id(),
        device2 = id(),
        loc2 = id(),
        transfer = id(),
        transit = id(),
        line = id();
      await pool.query(
        'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [branch2, org, 'SECOND', 'Second', at, at],
      );
      await pool.query(
        'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [id(), org, actor, branch2, at, at],
      );
      await pool.query(
        'INSERT INTO devices(id,organization_id,branch_id,device_code,name,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [device2, org, branch2, 'POS2', 'POS2', at, at],
      );
      await pool.query(
        'INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [loc2, org, branch2, 'SECOND', 'Second', 'branch', at, at],
      );
      const base = {
        transferId: transfer,
        transferNumber: 'TR-1',
        sourceLocationId: loc,
        destinationLocationId: loc2,
        transitLocationId: transit,
        sourceBranchId: branch,
        destinationBranchId: branch2,
        auditId: id(),
      };
      const createId = id(),
        submitId = id(),
        approveId = id(),
        dispatchId = id();
      const created = envelope('transfer.created', transfer, 8, createId, {
        ...base,
        status: 'draft',
        createdBy: actor,
        notes: null,
        dependsOnEventId: null,
        lines: [
          {
            transferItemId: line,
            ingredientId: ingredient,
            requestedQuantityScaled: 3000000,
            baseUnitId: unit,
          },
        ],
      });
      const submitted = envelope('transfer.submitted', transfer, 9, submitId, {
        ...base,
        status: 'submitted',
        previousStatus: 'draft',
        changedBy: actor,
        dependsOnEventId: createId,
      });
      const approved = envelope('transfer.approved', transfer, 10, approveId, {
        ...base,
        status: 'approved',
        previousStatus: 'submitted',
        changedBy: actor,
        dependsOnEventId: submitId,
      });
      const move = (locationId: string, delta: number, eventId: string) => ({
        movementId: id(),
        locationId,
        ingredientId: ingredient,
        quantityDeltaScaled: delta,
        unitCostScaled: 10769230769,
        sourceType: 'transfer_dispatch',
        sourceId: transfer,
        occurredAt: iso,
        syncEventId: eventId,
      });
      const dispatched = envelope('transfer.dispatched', transfer, 11, dispatchId, {
        ...base,
        status: 'dispatched',
        approvedEventId: approveId,
        dependsOnEventId: approveId,
        dispatchedAt: iso,
        dispatchedBy: actor,
        lines: [
          {
            transferItemId: line,
            ingredientId: ingredient,
            requestedQuantityScaled: 3000000,
            dispatchedQuantityScaled: 3000000,
            sourceQuantityBeforeScaled: 12000000,
            sourceQuantityAfterScaled: 9000000,
            sourceCostScaled: 10769230769,
            dispatchedValueMinor: 32308,
            inTransitQuantityScaled: 3000000,
            inTransitValueMinor: 32308,
            baseUnitId: unit,
          },
        ],
        movementReferences: [move(loc, -3000000, dispatchId), move(transit, 3000000, dispatchId)],
      });
      for (const event of [created, submitted, approved, dispatched]) {
        await acceptEvent(scope, event);
        const result = await processSyncEvent(pool, org, device, event.id);
        assert.equal(result.status, 'applied', JSON.stringify(result));
      }
      const scope2 = { ...scope, branchId: branch2, deviceId: device2 };
      const receipt1 = id(),
        receipt2 = id();
      const received = (
        receiptId: string,
        eventId: string,
        sequence: number,
        previous: string | null,
        usable: number,
        damaged: number,
        missing: number,
      ) => {
        const accounted = usable + damaged + missing;
        const movements = [
          {
            movementId: id(),
            locationId: transit,
            ingredientId: ingredient,
            quantityDeltaScaled: -accounted,
            unitCostScaled: 10769230769,
            sourceType: 'transfer_receipt',
            sourceId: transfer,
            occurredAt: iso,
            syncEventId: eventId,
          },
        ];
        if (usable)
          movements.push({
            movementId: id(),
            locationId: loc2,
            ingredientId: ingredient,
            quantityDeltaScaled: usable,
            unitCostScaled: 10769230769,
            sourceType: 'transfer_receipt',
            sourceId: transfer,
            occurredAt: iso,
            syncEventId: eventId,
          });
        return envelope('transfer.receipt.created', transfer, sequence, eventId, {
          ...base,
          deviceId: device2,
          sourceTransactionId: receiptId,
          receiptId,
          receiptNumber: 'R-' + sequence,
          receivedAt: iso,
          receivedBy: actor,
          dependsOnEventId: previous ?? dispatchId,
          previousReceiptEventId: previous,
          resultingStatus: sequence === 1 ? 'partially_received' : 'discrepancy_review',
          isFinalReceipt: sequence === 2,
          lines: [
            {
              receiptItemId: id(),
              transferItemId: line,
              ingredientId: ingredient,
              physicallyReceivedQuantityScaled: usable + damaged,
              usableQuantityScaled: usable,
              damagedQuantityScaled: damaged,
              missingQuantityScaled: missing,
              accountedQuantityScaled: accounted,
              sourceCostScaled: 10769230769,
              sourceValueMinor: sequence === 1 ? 21538 : 10769,
              inventoryValueMinor: usable ? 10769 : 0,
              destinationQuantityBeforeScaled: sequence === 1 ? 0 : 1000000,
              destinationQuantityAfterScaled: 1000000,
              destinationWacAfterScaled: 10769230769,
              destinationInventoryValueAfterMinor: 10769,
              notes: null,
              discrepancyReason: null,
              baseUnitId: unit,
            },
          ],
          discrepancies: [
            {
              id: id(),
              transferItemId: line,
              discrepancyType: damaged ? 'damaged' : 'missing',
              quantityScaled: damaged || missing,
              estimatedCostMinor: 10769,
              notes: null,
              evidenceReference: null,
              status: 'open',
              reportedBy: actor,
              reportedAt: iso,
            },
          ],
          movementReferences: movements,
        });
      };
      const r1 = received(id(), receipt1, 1, null, 1000000, 1000000, 0),
        r2 = received(id(), receipt2, 2, receipt1, 0, 0, 1000000);
      for (const event of [r1, r2]) {
        await acceptEvent(scope2, event);
        const result = await processSyncEvent(pool, org, device2, event.id);
        assert.equal(result.status, 'applied', JSON.stringify(result));
      }
      const [transferRows] = await pool.query<RowDataPacket[]>(
        'SELECT (SELECT quantity FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?) dest,(SELECT quantity FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?) transit,(SELECT COUNT(*) FROM stock_transfer_receipts WHERE organization_id=? AND stock_transfer_id=?) receipts,(SELECT COUNT(*) FROM stock_transfer_discrepancies WHERE organization_id=? AND stock_transfer_id=?) discrepancies',
        [org, loc2, ingredient, org, transit, ingredient, org, transfer, org, transfer],
      );
      assert.deepEqual(
        [
          String(transferRows[0]!.dest),
          String(transferRows[0]!.transit),
          Number(transferRows[0]!.receipts),
          Number(transferRows[0]!.discrepancies),
        ],
        ['1.000000', '0.000000', 2, 2],
      );
      const discrepancy = String((r2.payload.discrepancies as Record<string, unknown>[])[0]!.id);
      const resolutionId = id();
      const resolved = {
        ...envelope('transfer.discrepancy.resolved', discrepancy, 14, resolutionId, {
          ...base,
          sourceTransactionId: transfer,
          deviceId: device2,
          discrepancyId: discrepancy,
          transferItemId: line,
          ingredientId: ingredient,
          discrepancyType: 'missing',
          quantityScaled: 1000000,
          expectedQuantityScaled: 3000000,
          accountedQuantityScaled: 3000000,
          evidenceReference: null,
          resolutionStatus: 'resolved',
          resolutionNotes: 'Reviewed',
          resolvedBy: actor,
          resolvedAt: iso,
          dependsOnEventId: receipt2,
          correctionMovementIds: [],
          status: 'discrepancy_review',
        }),
        aggregateType: 'stock_transfer_discrepancy',
      };
      await acceptEvent(scope2, resolved);
      const resolution = await processSyncEvent(pool, org, device2, resolutionId);
      assert.equal(resolution.status, 'applied', JSON.stringify(resolution));
      // Count finalization references the separately emitted adjustment.
      const [balance] = await pool.query<RowDataPacket[]>(
        'SELECT b.quantity,c.average_cost_paisa,c.inventory_value_minor FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=?',
        [org, loc, ingredient],
      );
      const before = parseScaledDecimal(String(balance[0]!.quantity));
      const cost = parseScaledDecimal(String(balance[0]!.average_cost_paisa));
      const value = BigInt(String(balance[0]!.inventory_value_minor));
      const change = roundHalfUp(cost * 1_000_000n, 1_000_000_000_000n);
      const adjustId = id(),
        countId = id(),
        countMove = id();
      const countAdjustment = envelope('inventory.adjustment', adjustId, 12, adjustId, {
        operationId: adjustId,
        operationType: 'adjustment',
        stockLocationId: loc,
        ingredientId: ingredient,
        baseUnitId: unit,
        direction: 'increase',
        quantityBeforeScaled: Number(before),
        requestedQuantityDeltaScaled: 1000000,
        quantityDeltaScaled: 1000000,
        quantityAfterScaled: Number(before + 1000000n),
        quantityScaled: 1000000,
        unitCostScaled: Number(cost),
        inventoryValueBeforeMinor: Number(value),
        inventoryValueAfterMinor: Number(value + change),
        inventoryValueChangeMinor: Number(change),
        wacBeforeScaled: Number(cost),
        wacAfterScaled: Number(cost),
        movementId: countMove,
        reason: 'Physical stock count',
        notes: null,
        actorUserId: actor,
        auditId: id(),
        dependsOnEventId: null,
      });
      const count = envelope('inventory_count.finalized', countId, 13, countId, {
        countId,
        countNumber: 'COUNT-1',
        stockLocationId: loc,
        status: 'finalized',
        startedAt: iso,
        finalizedAt: iso,
        finalizedBy: actor,
        auditId: id(),
        dependsOnEventId: null,
        lines: [
          {
            countLineId: id(),
            ingredientId: ingredient,
            baseUnitId: unit,
            systemQuantityScaled: Number(before),
            countedQuantityScaled: Number(before + 1000000n),
            varianceScaled: 1000000,
            movementId: countMove,
            movementUnitCostScaled: Number(cost),
            inventoryValueChangeMinor: Number(change),
            quantityAfterScaled: Number(before + 1000000n),
            wacAfterScaled: Number(cost),
            inventoryValueAfterMinor: Number(value + change),
          },
        ],
        movementReferences: [
          {
            movementId: countMove,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityDeltaScaled: 1000000,
            unitCostScaled: Number(cost),
            sourceType: 'adjustment',
            sourceId: adjustId,
            occurredAt: iso,
          },
        ],
      });
      await acceptEvent(scope, count);
      assert.equal(
        (await processSyncEvent(pool, org, device, countId)).status,
        'pending_application',
      );
      await acceptEvent(scope, countAdjustment);
      assert.equal((await processSyncEvent(pool, org, device, adjustId)).status, 'applied');
      const finalized = await processSyncEvent(pool, org, device, countId);
      assert.equal(finalized.status, 'applied', JSON.stringify(finalized));
      assert.equal((await processSyncEvent(pool, org, device, countId)).status, 'applied');
      const [countRows] = await pool.query<RowDataPacket[]>(
        'SELECT (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND id=?) movements,(SELECT inventory_count_id FROM stock_adjustments WHERE organization_id=? AND id=?) count_id',
        [org, countMove, org, adjustId],
      );
      assert.deepEqual([Number(countRows[0]!.movements), countRows[0]!.count_id], [1, countId]);
      // Existing Web checkout still uses its own transaction and is idempotent.
      await pool.query(
        'INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [id(), org, recipe, ingredient, '0.5', at, at],
      );
      const checkout = parseWebCheckout({
        checkoutKey: id(),
        branchId: branch,
        orderType: 'takeaway',
        items: [{ variantId: variant, quantity: 1 }],
        expectedTotalMinor: 1000,
        payments: [{ method: 'cash', amountMinor: 1000, tenderedMinor: 1000 }],
      });
      const [webSale, webRetry] = await Promise.all([
        checkoutWebPos(pool, { organizationId: org, userId: actor }, checkout),
        checkoutWebPos(pool, { organizationId: org, userId: actor }, checkout),
      ]);
      assert.equal(webSale.invoiceId, webRetry.invoiceId);
      const [webRows] = await pool.query<RowDataPacket[]>(
        'SELECT quantity FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      );
      assert.equal(parseScaledDecimal(String(webRows[0]!.quantity)), before + 500000n);
      // A cycle is terminal for its participants; an unrelated aggregate still applies.
      const cycleA = id(),
        cycleB = id(),
        customerA = id(),
        customerB = id();
      const customerUpdate = (
        entityId: string,
        eventId: string,
        sequence: number,
        parent: string,
      ) =>
        envelope('customer.update', entityId, sequence, eventId, {
          entityId,
          entityType: 'customer',
          operation: 'updated',
          actorUserId: actor,
          auditId: id(),
          dependsOnEventIds: [parent],
          snapshot: { ...snap, id: entityId, code: entityId },
        });
      await acceptEvent(scope, customerUpdate(customerA, cycleA, 15, cycleB));
      await acceptEvent(scope, customerUpdate(customerB, cycleB, 16, cycleA));
      const cycle = await processSyncEvent(pool, org, device, cycleA);
      assert.equal(cycle.status, 'permanently_failed');
      assert.equal('code' in cycle && cycle.code, 'DEPENDENCY_CYCLE');
      const independent = id(),
        independentEvent = id();
      await acceptEvent(
        scope,
        envelope('customer.create', independent, 17, independentEvent, {
          ...common,
          entityId: independent,
          operation: 'created',
          dependsOnEventIds: [],
          snapshot: { ...snap, id: independent, code: independent },
        }),
      );
      assert.equal((await processSyncEvent(pool, org, device, independentEvent)).status, 'applied');

      // Purchase lifecycle and its payment use the original identifiers.
      const po = id(),
        poLine = id(),
        poEvent = id(),
        approvalEvent = id();
      const poCreated = envelope('purchase_order.created', po, 18, poEvent, {
        purchaseOrderId: po,
        orderNumber: 'PO-1',
        supplierId: supplier,
        stockLocationId: loc,
        expectedAt: null,
        notes: null,
        status: 'draft',
        currencyCode: 'PKR',
        createdBy: actor,
        auditId: id(),
        dependsOnEventId: null,
        lines: [
          {
            id: poLine,
            ingredientId: ingredient,
            baseUnitId: unit,
            orderedQuantityScaled: 2000000,
            purchaseQuantityScaled: 2000000,
            purchaseUnitId: unit,
            conversionFactorScaled: 1000000,
            unitCostScaled: 15000000000,
          },
        ],
      });
      const approval = envelope('purchase_order.approved', po, 19, approvalEvent, {
        purchaseOrderId: po,
        orderNumber: 'PO-1',
        supplierId: supplier,
        stockLocationId: loc,
        previousStatus: 'draft',
        status: 'approved',
        approvedBy: actor,
        auditId: id(),
        dependsOnEventId: poEvent,
      });
      const paymentId = id(),
        paymentEvent = id();
      const payment = envelope('supplier_payment.created', paymentId, 20, paymentEvent, {
        paymentId,
        supplierId: supplier,
        purchaseInvoiceId: receipt,
        amountMinor: 1000,
        currencyCode: 'PKR',
        method: 'cash',
        paidAt: iso,
        reference: null,
        notes: null,
        allocations: [{ purchaseInvoiceId: receipt, amountMinor: 1000 }],
        actorUserId: actor,
        auditId: id(),
        dependsOnEventId: receiptEvent,
      });
      for (const event of [poCreated, approval, payment]) {
        await acceptEvent(scope, event);
        const result = await processSyncEvent(pool, org, device, event.id);
        assert.equal(result.status, 'applied', JSON.stringify(result));
      }
      const [allocations] = await pool.query<RowDataPacket[]>(
        'SELECT amount_minor FROM supplier_payment_allocations WHERE organization_id=? AND payment_id=?',
        [org, paymentId],
      );
      assert.equal(String(allocations[0]!.amount_minor), '1000');

      // A print submission records an OS outcome without claiming physical output.
      const printer = id(),
        printerEvent = id(),
        job = id(),
        queuedId = id(),
        submittedId = id();
      const configured = envelope('printer.configured', printer, 21, printerEvent, {
        printerId: printer,
        label: 'Kitchen',
        printerRole: 'kitchen',
        paperWidthMm: 80,
        isDefault: true,
        status: 'active',
        actorUserId: actor,
        auditId: id(),
      });
      const printBase = {
        printJobId: job,
        printType: 'kitchen_item',
        previousPrintJobId: null,
        previousAttemptId: null,
        reprintReason: null,
        physicalOutputConfirmed: false,
        orderId: order,
        orderNumber: 'SALE-1',
        orderItemId: item,
        itemSnapshot: { orderItemId: item, name: 'Burger', quantity: 1 },
        invoiceId: null,
        invoiceNumber: null,
        invoiceSnapshot: null,
        errorCode: null,
        errorDetails: null,
        printerSnapshot: {
          printerId: printer,
          label: 'Kitchen',
          connectionType: 'os_dialog',
          printerRole: 'kitchen',
          paperWidthMm: 80,
        },
        actorUserId: actor,
        auditId: id(),
      };
      const queued = envelope('printing.kitchen.queued', job, 22, queuedId, {
        ...printBase,
        printAttemptId: null,
        operation: 'requested',
        attemptNumber: 0,
        jobStatus: 'pending',
        attemptStatus: null,
        dependencyEventIds: [saleEvent],
      });
      const printSubmitted = envelope('printing.kitchen.submitted', job, 23, submittedId, {
        ...printBase,
        printAttemptId: id(),
        operation: 'submitted_to_os',
        attemptNumber: 1,
        jobStatus: 'submitted',
        attemptStatus: 'submitted',
        dependencyEventIds: [queuedId],
      });
      for (const event of [configured, queued, printSubmitted]) {
        await acceptEvent(scope, event);
        const result = await processSyncEvent(pool, org, device, event.id);
        assert.equal(result.status, 'applied', JSON.stringify(result));
      }
      const [attempts] = await pool.query<RowDataPacket[]>(
        'SELECT status,event_snapshot FROM kitchen_print_attempts WHERE organization_id=? AND kitchen_print_job_id=?',
        [org, job],
      );
      assert.equal(attempts[0]!.status, 'submitted');

      const [priorCost] = await pool.query<RowDataPacket[]>(
        'SELECT quantity,average_cost_paisa,inventory_value_minor FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      );
      const priorQuantity = parseScaledDecimal(String(priorCost[0]!.quantity));
      const priorWac = parseScaledDecimal(String(priorCost[0]!.average_cost_paisa));
      const priorValue = BigInt(String(priorCost[0]!.inventory_value_minor));
      const reversalId = id(),
        voidEvent = id();
      const voided = envelope('order.voided', order, 24, voidEvent, {
        orderNumber: 'SALE-1',
        voidedAt: iso,
        voidedBy: actor,
        invoiceId: invoice,
        refunds: [
          { id: id(), paymentId: salePayment, amountMinor: 1000, method: 'cash', refundedAt: iso },
        ],
        originalInventoryMovements: [{ movementId: saleMovement }],
        reversalMovements: [
          {
            movementId: reversalId,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityDeltaScaled: 1000000,
            unitCostScaled: 10769230769,
            sourceType: 'sale_reversal',
            sourceId: order,
            reversalOfId: saleMovement,
            occurredAt: iso,
          },
        ],
        inventoryResults: [
          {
            movementId: reversalId,
            stockLocationId: loc,
            ingredientId: ingredient,
            quantityAfterScaled: Number(priorQuantity + 1000000n),
            wacAfterScaled: Number(priorWac),
            inventoryValueAfterMinor: Number(
              priorValue + roundHalfUp(10769230769n * 1000000n, 1000000000000n),
            ),
          },
        ],
      });
      await acceptEvent(scope, voided);
      const voidResult = await processSyncEvent(pool, org, device, voidEvent);
      assert.equal(voidResult.status, 'applied', JSON.stringify(voidResult));
      assert.equal((await processSyncEvent(pool, org, device, voidEvent)).status, 'applied');

      // A permanently rejected device sequence must not stall unrelated aggregates.
      for (const [sequence, code] of [
        [9000, 'GAP-1'],
        [18000, 'GAP-2'],
      ] as const) {
        const customerId = id(),
          eventId = id();
        const independent = envelope('customer.create', customerId, sequence, eventId, {
          entityType: 'customer',
          entityId: customerId,
          operation: 'created',
          actorUserId: actor,
          auditId: id(),
          dependsOnEventIds: [],
          snapshot: { ...snap, id: customerId, code },
        });
        await acceptEvent(scope, independent);
        assert.equal((await processSyncEvent(pool, org, device, eventId)).status, 'applied');
      }
      // Exercise actual SQLite checkout triggers against canonical MySQL.
      const localDevice = device;
      const [current] = await pool.query<RowDataPacket[]>(
        'SELECT quantity,average_cost_paisa,inventory_value_minor FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      );
      const localQuantityBefore = parseScaledDecimal(String(current[0]!.quantity));
      const local = await localCheckoutEvents({
        org,
        branch,
        device: localDevice,
        actor,
        location: loc,
        unit,
        ingredient,
        product,
        variant,
        recipe,
        supplier,
        quantity: localQuantityBefore,
        cost: parseScaledDecimal(String(current[0]!.average_cost_paisa)),
        value: BigInt(String(current[0]!.inventory_value_minor)),
        at: iso,
      });
      assert.equal(local.rows.length, 3);
      for (const row of local.rows) {
        const parsed = validateSyncEvent({
          id: row.id,
          idempotencyKey: row.idempotency_key,
          sequence: row.sequence_no,
          eventType: row.event_type,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          payloadVersion: row.payload_version,
          occurredAt: row.occurred_at,
          payload: JSON.parse(row.payload),
        });
        assert.equal(parsed.error, null, `${row.event_type}: ${parsed.error}`);
        await acceptEvent({ ...scope, deviceId: localDevice }, parsed.event!);
      }
      for (const row of local.rows) {
        const result = await processSyncEvent(pool, org, localDevice, row.id);
        assert.equal(result.status, 'applied', JSON.stringify(result));
        assert.equal((await processSyncEvent(pool, org, localDevice, row.id)).status, 'applied');
      }
      const [replicated] = await pool.query<RowDataPacket[]>(
        "SELECT (SELECT quantity FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?) quantity,(SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND source_type='sale' AND source_id=?) movements,(SELECT COUNT(*) FROM customer_invoices WHERE organization_id=? AND order_id=?) invoices",
        [org, loc, ingredient, org, local.order, org, local.order],
      );
      assert.equal(
        parseScaledDecimal(String(replicated[0]!.quantity)),
        localQuantityBefore + 1000000n,
      );
      assert.equal(Number(replicated[0]!.movements), 1);
      assert.equal(Number(replicated[0]!.invoices), 1);
      const [costResult] = await pool.query<RowDataPacket[]>(
        'SELECT quantity,average_cost_paisa,inventory_value_minor FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [org, loc, ingredient],
      );
      assert.equal(
        parseScaledDecimal(String(costResult[0]!.quantity)),
        BigInt(local.costResult.quantity_scaled),
      );
      assert.equal(
        parseScaledDecimal(String(costResult[0]!.average_cost_paisa)),
        BigInt(local.costResult.average_cost_scaled),
      );
      assert.equal(
        BigInt(String(costResult[0]!.inventory_value_minor)),
        BigInt(local.costResult.inventory_value_minor),
      );
      const [receiptCount] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) n FROM purchase_invoices WHERE organization_id=? AND id=?',
        [org, local.receipt],
      );
      assert.equal(Number(receiptCount[0]!.n), 1);
    } finally {
      await closeMysqlPool();
    }
  },
);
