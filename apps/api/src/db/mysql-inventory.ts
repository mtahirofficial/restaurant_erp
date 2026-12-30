import type { Pool, PoolConnection } from 'mysql2/promise';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  QUANTITY_SCALE,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { createRecordId } from './ids.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';

const paisaValue = (quantityMicros: bigint, costMicros: bigint) =>
  roundHalfUp(quantityMicros * costMicros, 1_000_000_000_000n);

interface MysqlTransferPlan {
  item: { id: string; ingredient_id: string; shipped_quantity: string; source_cost_paisa: string };
  quantity: bigint;
  allocatedValue: bigint;
  transit: { quantity: string; inventory_value_minor: string };
  destination: { quantity: string; average_cost_paisa: string; inventory_value_minor: string };
}

async function insertMysqlMovement(
  connection: Awaited<ReturnType<Pool['getConnection']>>,
  input: {
    id?: string;
    organizationId: string;
    locationId: string;
    ingredientId: string;
    quantity: bigint;
    unitCost: bigint;
    sourceId: string;
    sourceType: string;
    now: Date;
  },
) {
  await connection.query(
    `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
    source_type,source_id,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [
      input.id ?? createRecordId(),
      input.organizationId,
      input.locationId,
      input.ingredientId,
      formatScaledDecimal(input.quantity),
      formatScaledDecimal(input.unitCost),
      input.sourceType,
      input.sourceId,
      input.now,
      input.now,
      input.now,
    ],
  );
}

/** MySQL purchase or transfer receipt, with row locks and the same six-place WAC as SQLite. */
export async function receiveMysqlStock(
  pool: Pool,
  input: {
    organizationId: string;
    locationId: string;
    ingredientId: string;
    sourceType: string;
    sourceId: string;
    quantity: string;
    unitCostPaisa: string;
  },
): Promise<void> {
  const incomingQuantity = parseScaledDecimal(input.quantity);
  const incomingCost = parseScaledDecimal(input.unitCostPaisa);
  if (incomingQuantity <= 0n || incomingCost < 0n)
    throw new RangeError('Invalid receipt quantity or unit cost');
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(
      `SELECT b.quantity AS balance_quantity,
      c.average_cost_paisa,c.inventory_value_minor FROM inventory_balances b JOIN inventory_costs c
      ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
      WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
      [input.organizationId, input.locationId, input.ingredientId],
    );
    const row = (
      rows as Array<{
        balance_quantity: string;
        cost_quantity: string;
        average_cost_paisa: string;
        inventory_value_minor: string;
      }>
    )[0];
    if (!row) throw new Error('Inventory balance must be initialized for the ingredient/location');
    const existingQuantity = parseScaledDecimal(row.balance_quantity);
    const existingCost = parseScaledDecimal(row.average_cost_paisa);
    const newQuantity = existingQuantity + incomingQuantity;
    const newCost = weightedAverageCost(
      existingQuantity,
      existingCost,
      incomingQuantity,
      incomingCost,
    );
    const newValue = BigInt(row.inventory_value_minor) + paisaValue(incomingQuantity, incomingCost);
    const now = new Date();
    await connection.query(
      'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [
        formatScaledDecimal(newQuantity),
        now,
        input.organizationId,
        input.locationId,
        input.ingredientId,
      ],
    );
    await connection.query(
      'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [
        formatScaledDecimal(newQuantity),
        formatScaledDecimal(newCost),
        newValue.toString(),
        now,
        input.organizationId,
        input.locationId,
        input.ingredientId,
      ],
    );
    await connection.query(
      `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
      source_type,source_id,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        createRecordId(),
        input.organizationId,
        input.locationId,
        input.ingredientId,
        formatScaledDecimal(incomingQuantity),
        formatScaledDecimal(incomingCost),
        input.sourceType,
        input.sourceId,
        now,
        now,
        now,
      ],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function adjustMysqlStock(
  pool: Pool,
  input: {
    organizationId: string;
    branchId: string;
    locationId: string;
    ingredientId: string;
    actorUserId: string;
    deviceId: string;
    quantity: string;
    unitCostPaisa: string;
    direction: 'increase' | 'decrease';
    reason: string;
    notes: string;
  },
) {
  const quantity = parseScaledDecimal(input.quantity);
  const incomingCost = parseScaledDecimal(input.unitCostPaisa);
  if (quantity <= 0n || incomingCost < 0n)
    throw new RangeError('Enter a positive quantity and a nonnegative unit cost');

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [locations] = await connection.query(
      `SELECT branch_id,location_type,status FROM stock_locations
       WHERE organization_id=? AND id=? FOR UPDATE`,
      [input.organizationId, input.locationId],
    );
    const location = (
      locations as Array<{ branch_id: string | null; location_type: string; status: string }>
    )[0];
    if (
      !location ||
      location.branch_id !== input.branchId ||
      location.location_type !== 'branch' ||
      location.status !== 'active'
    )
      throw new Error('Stock adjustment location is outside the authorized branch');

    const [ingredients] = await connection.query(
      'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
      [input.organizationId, input.ingredientId],
    );
    const ingredient = (
      ingredients as Array<{ id: string; base_unit_id: string; is_active: number }>
    )[0];
    if (!ingredient || Number(ingredient.is_active) !== 1)
      throw new Error('Ingredient is not active in this organization');

    const at = new Date();
    await connection.query(
      `INSERT IGNORE INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at)
       VALUES(?,?,?,?,0,?)`,
      [createRecordId(), input.organizationId, input.locationId, input.ingredientId, at],
    );
    await connection.query(
      `INSERT IGNORE INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at)
       VALUES(?,?,?,?,0,0,0,?)`,
      [createRecordId(), input.organizationId, input.locationId, input.ingredientId, at],
    );
    const [balances] = await connection.query(
      `SELECT b.quantity,c.average_cost_paisa,c.inventory_value_minor
       FROM inventory_balances b JOIN inventory_costs c
        ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
       WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
      [input.organizationId, input.locationId, input.ingredientId],
    );
    const balance = (
      balances as Array<{
        quantity: string;
        average_cost_paisa: string;
        inventory_value_minor: string;
      }>
    )[0];
    if (!balance) throw new Error('Inventory balance could not be initialized');

    const oldQuantity = parseScaledDecimal(balance.quantity);
    const oldCost = parseScaledDecimal(balance.average_cost_paisa);
    const delta = input.direction === 'increase' ? quantity : -quantity;
    if (delta < 0n && quantity > oldQuantity)
      throw new Error('This stock decrease would make the balance negative');
    const movementCost = delta > 0n ? incomingCost : oldCost;
    const valueDelta = paisaValue(quantity, movementCost);
    const oldValue = BigInt(balance.inventory_value_minor);
    const newQuantity = oldQuantity + delta;
    const newValue = delta > 0n ? oldValue + valueDelta : oldValue - valueDelta;
    if (newValue < 0n)
      throw new Error('Stock value would become negative; review inventory costing');
    const newCost =
      newQuantity === 0n
        ? 0n
        : delta > 0n
          ? weightedAverageCost(oldQuantity, oldCost, quantity, incomingCost)
          : oldCost;

    const adjustmentId = createRecordId();
    const adjustmentItemId = createRecordId();
    const movementId = createRecordId();
    const adjustmentNumber = `ADJ-${adjustmentId.slice(0, 8).toUpperCase()}`;
    await connection.query(
      `INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at)
       VALUES(?,?,?,?,?,'finalized',?,?,?)`,
      [
        adjustmentId,
        input.organizationId,
        input.locationId,
        adjustmentNumber,
        input.reason,
        input.actorUserId,
        at,
        at,
      ],
    );
    await connection.query(
      `INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta,unit_cost_paisa,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [
        adjustmentItemId,
        input.organizationId,
        adjustmentId,
        input.ingredientId,
        formatScaledDecimal(delta),
        formatScaledDecimal(movementCost),
        at,
        at,
      ],
    );
    await connection.query(
      'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [
        formatScaledDecimal(newQuantity),
        at,
        input.organizationId,
        input.locationId,
        input.ingredientId,
      ],
    );
    await connection.query(
      'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [
        formatScaledDecimal(newQuantity),
        formatScaledDecimal(newCost),
        newValue.toString(),
        at,
        input.organizationId,
        input.locationId,
        input.ingredientId,
      ],
    );
    await insertMysqlMovement(connection, {
      id: movementId,
      organizationId: input.organizationId,
      locationId: input.locationId,
      ingredientId: input.ingredientId,
      quantity: delta,
      unitCost: movementCost,
      sourceId: adjustmentId,
      sourceType: 'adjustment',
      now: at,
    });
    const auditId = createRecordId();
    const valueChange = delta > 0n ? valueDelta : -valueDelta;
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        auditId,
        input.organizationId,
        input.actorUserId,
        'inventory.adjustment',
        'stock_adjustment',
        adjustmentId,
        JSON.stringify({
          branchId: input.branchId,
          deviceId: input.deviceId,
          adjustmentItemId,
          movementId,
          ingredientId: input.ingredientId,
          quantityDelta: formatScaledDecimal(delta),
          unitCostPaisa: formatScaledDecimal(movementCost),
          inventoryValueChangeMinor: valueChange.toString(),
          reason: input.reason,
          notes: input.notes || null,
        }),
        at,
        at,
        at,
      ],
    );
    await publishWebSyncEvent(connection, {
      id: adjustmentId,
      organizationId: input.organizationId,
      branchId: input.branchId,
      actorUserId: input.actorUserId,
      eventType: 'inventory.adjustment',
      aggregateType: 'stock_adjustment',
      aggregateId: adjustmentId,
      occurredAt: at,
      payload: {
        contractVersion: 2,
        organizationId: input.organizationId,
        branchId: input.branchId,
        deviceId: webOriginDeviceId(input.organizationId, input.branchId),
        sourceTransactionId: adjustmentId,
        eventId: adjustmentId,
        idempotencyKey: adjustmentId,
        occurredAt: at.toISOString(),
        operationId: adjustmentId,
        operationType: 'adjustment',
        stockLocationId: input.locationId,
        ingredientId: input.ingredientId,
        baseUnitId: String(ingredient.base_unit_id),
        direction: input.direction,
        quantityBeforeScaled: Number(oldQuantity),
        requestedQuantityDeltaScaled: Number(delta),
        quantityDeltaScaled: Number(delta),
        quantityAfterScaled: Number(newQuantity),
        quantityScaled: Number(quantity),
        unitCostScaled: Number(movementCost),
        inventoryValueBeforeMinor: Number(oldValue),
        inventoryValueAfterMinor: Number(newValue),
        inventoryValueChangeMinor: Number(valueChange),
        wacBeforeScaled: Number(oldCost),
        wacAfterScaled: Number(newCost),
        movementId,
        reason: input.reason,
        notes: input.notes || null,
        actorUserId: input.actorUserId,
        auditId,
        dependsOnEventId: null,
      },
    });
    await connection.commit();
    return {
      adjustmentId,
      adjustmentNumber,
      adjustmentItemId,
      movementId,
      quantityBefore: formatScaledDecimal(oldQuantity),
      quantityDelta: formatScaledDecimal(delta),
      quantityAfter: formatScaledDecimal(newQuantity),
      unitCostPaisa: formatScaledDecimal(movementCost),
      inventoryValueMinor: newValue.toString(),
      averageCostPaisa: formatScaledDecimal(newCost),
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Lock and validate all local branch ingredients before any cloud sale deductions or snapshots. */
/**
 * When a caller supplies a transaction connection, it owns commit and rollback.
 * This lets checkout include order creation in the same stock transaction.
 */
export interface CommittedSaleInventoryData {
  recipeSnapshots: Array<{
    id: string;
    orderItemId: string;
    recipeId: string;
    recipeVersion: number;
    ingredientId: string;
    quantityScaled: number;
    unitCostScaled: number;
    unitCode: string;
    unitName: string;
  }>;
  inventoryMovements: Array<{
    movementId: string;
    stockLocationId: string;
    ingredientId: string;
    quantityDeltaScaled: number;
    unitCostScaled: number;
    sourceType: 'sale';
    sourceId: string;
    occurredAt: string;
  }>;
  inventoryResults: Array<{
    movementId: string;
    stockLocationId: string;
    ingredientId: string;
    quantityAfterScaled: number;
    wacAfterScaled: number;
    inventoryValueAfterMinor: number;
  }>;
}

export async function consumeMysqlSaleIngredients(
  pool: Pool,
  input: {
    organizationId: string;
    branchId: string;
    locationId: string;
    orderId: string;
  },
  finalizeRelated?: (
    connection: PoolConnection,
    at: Date,
    committed: CommittedSaleInventoryData,
  ) => Promise<void>,
  transactionConnection?: PoolConnection,
): Promise<void> {
  const connection = transactionConnection ?? (await pool.getConnection());
  try {
    if (!transactionConnection) await connection.beginTransaction();
    const [orderRows] = await connection.query(
      `SELECT branch_id,status FROM orders WHERE id=? AND organization_id=? FOR UPDATE`,
      [input.orderId, input.organizationId],
    );
    const order = (orderRows as Array<{ branch_id: string; status: string }>)[0];
    if (!order || order.branch_id !== input.branchId || order.status !== 'draft')
      throw new Error('Only a draft order in this organization/branch can be finalized');
    const [locationRows] = await connection.query(
      `SELECT branch_id,location_type FROM stock_locations WHERE organization_id=? AND id=? FOR UPDATE`,
      [input.organizationId, input.locationId],
    );
    const location = (
      locationRows as Array<{ branch_id: string | null; location_type: string }>
    )[0];
    if (!location || location.branch_id !== input.branchId || location.location_type !== 'branch')
      throw new Error('Sale stock location must belong to the order branch');
    const now = new Date();
    const [recipeRows] = await connection.query(
      `SELECT oi.id AS order_item_id,oi.quantity AS item_quantity,p.product_type,r.id AS recipe_id,r.version AS recipe_version,r.yield_quantity,
        ri.ingredient_id,ri.quantity AS recipe_quantity,u.code AS unit_code,u.name AS unit_name
      FROM order_items oi
      JOIN product_variants pv ON pv.id=oi.product_variant_id AND pv.organization_id=oi.organization_id
      JOIN products p ON p.id=pv.product_id AND p.organization_id=oi.organization_id
      LEFT JOIN recipes r ON r.id=(SELECT r2.id FROM recipes r2 WHERE r2.product_variant_id=pv.id
        AND r2.organization_id=oi.organization_id AND r2.status='active' AND r2.effective_at<=? ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)
      LEFT JOIN recipe_items ri ON ri.recipe_id=r.id AND ri.organization_id=oi.organization_id
      LEFT JOIN ingredients ing ON ing.id=ri.ingredient_id AND ing.organization_id=oi.organization_id
      LEFT JOIN units u ON u.id=ing.base_unit_id AND u.organization_id=oi.organization_id
      WHERE oi.order_id=? AND oi.organization_id=? ORDER BY oi.id,ri.ingredient_id FOR UPDATE`,
      [now, input.orderId, input.organizationId],
    );
    const derivedRequirements: Array<{
      orderItemId: string;
      recipeId: string;
      recipeVersion: number;
      ingredientId: string;
      unitCode: string;
      unitName: string;
      quantity: string;
    }> = [];
    const derivedRows = recipeRows as Array<{
      order_item_id: string;
      item_quantity: number;
      product_type: string;
      recipe_id: string | null;
      recipe_version: number | null;
      yield_quantity: string | null;
      ingredient_id: string | null;
      recipe_quantity: string | null;
      unit_code: string | null;
      unit_name: string | null;
    }>;
    if (derivedRows.length === 0) throw new Error('Cannot finalize an order without items');
    for (const row of derivedRows) {
      if (!row.recipe_id) {
        if (row.product_type === 'prepared') throw new Error(`MISSING_RECIPE:${row.order_item_id}`);
        continue;
      }
      if (!row.ingredient_id || row.recipe_quantity === null)
        throw new Error(`EMPTY_RECIPE:${row.recipe_id}`);
      const quantity = roundHalfUp(
        parseScaledDecimal(row.recipe_quantity) * BigInt(row.item_quantity) * QUANTITY_SCALE,
        parseScaledDecimal(row.yield_quantity ?? '1'),
      );
      derivedRequirements.push({
        orderItemId: row.order_item_id,
        recipeId: row.recipe_id,
        recipeVersion: Number(row.recipe_version ?? 1),
        ingredientId: row.ingredient_id,
        unitCode: String(row.unit_code ?? ''),
        unitName: String(row.unit_name ?? ''),
        quantity: formatScaledDecimal(quantity),
      });
    }
    const aggregated = new Map<string, bigint>();
    for (const item of derivedRequirements) {
      const quantity = parseScaledDecimal(item.quantity);
      if (quantity <= 0n) throw new RangeError('Ingredient quantity must be positive');
      aggregated.set(item.ingredientId, (aggregated.get(item.ingredientId) ?? 0n) + quantity);
    }
    const ingredientIds = [...aggregated.keys()].sort();
    const balances = new Map<
      string,
      {
        ingredient_id: string;
        quantity: string;
        average_cost_paisa: string;
        inventory_value_minor: string;
      }
    >();
    if (ingredientIds.length) {
      const [rows] = await connection.query(
        `SELECT b.ingredient_id,b.quantity,c.average_cost_paisa,c.inventory_value_minor
        FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
        WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id IN (${ingredientIds.map(() => '?').join(',')})
        ORDER BY b.ingredient_id FOR UPDATE`,
        [input.organizationId, input.locationId, ...ingredientIds],
      );
      for (const row of rows as Array<{
        ingredient_id: string;
        quantity: string;
        average_cost_paisa: string;
        inventory_value_minor: string;
      }>)
        balances.set(row.ingredient_id, row);
    }
    for (const [ingredientId, required] of aggregated) {
      const row = balances.get(ingredientId);
      if (!row || parseScaledDecimal(row.quantity) < required)
        throw new Error(`INSUFFICIENT_STOCK:${ingredientId}`);
    }
    const committed: CommittedSaleInventoryData = {
      recipeSnapshots: [],
      inventoryMovements: [],
      inventoryResults: [],
    };
    for (const item of derivedRequirements) {
      const row = balances.get(item.ingredientId)!;
      const quantity = parseScaledDecimal(item.quantity);
      const cost = parseScaledDecimal(row.average_cost_paisa);
      const remaining = parseScaledDecimal(row.quantity) - quantity;
      const valueReduction = paisaValue(quantity, cost);
      const remainingValue = BigInt(row.inventory_value_minor) - valueReduction;
      if (remainingValue < 0n) throw new Error(`INVENTORY_VALUE_MISMATCH:${item.ingredientId}`);
      const movementId = createRecordId();
      const recipeSnapshotId = createRecordId();
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(remaining),
          now,
          input.organizationId,
          input.locationId,
          item.ingredientId,
        ],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(remaining),
          remainingValue.toString(),
          now,
          input.organizationId,
          input.locationId,
          item.ingredientId,
        ],
      );
      await connection.query(
        `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,source_type,source_id,occurred_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'sale',?,?,?,?)`,
        [
          movementId,
          input.organizationId,
          input.locationId,
          item.ingredientId,
          formatScaledDecimal(-quantity),
          formatScaledDecimal(cost),
          input.orderId,
          now,
          now,
          now,
        ],
      );
      await connection.query(
        `INSERT INTO order_item_recipe_snapshots(id,organization_id,order_item_id,recipe_id,ingredient_id,quantity,unit_cost_paisa,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        [
          recipeSnapshotId,
          input.organizationId,
          item.orderItemId,
          item.recipeId,
          item.ingredientId,
          formatScaledDecimal(quantity),
          formatScaledDecimal(cost),
          now,
          now,
        ],
      );
      committed.recipeSnapshots.push({
        id: recipeSnapshotId,
        orderItemId: item.orderItemId,
        recipeId: item.recipeId,
        recipeVersion: item.recipeVersion,
        ingredientId: item.ingredientId,
        quantityScaled: Number(quantity),
        unitCostScaled: Number(cost),
        unitCode: item.unitCode,
        unitName: item.unitName,
      });
      committed.inventoryMovements.push({
        movementId,
        stockLocationId: input.locationId,
        ingredientId: item.ingredientId,
        quantityDeltaScaled: Number(-quantity),
        unitCostScaled: Number(cost),
        sourceType: 'sale',
        sourceId: input.orderId,
        occurredAt: now.toISOString(),
      });
      committed.inventoryResults.push({
        movementId,
        stockLocationId: input.locationId,
        ingredientId: item.ingredientId,
        quantityAfterScaled: Number(remaining),
        wacAfterScaled: Number(cost),
        inventoryValueAfterMinor: Number(remainingValue),
      });
      row.quantity = formatScaledDecimal(remaining);
      row.inventory_value_minor = remainingValue.toString();
    }
    await connection.query(
      "UPDATE orders SET status='finalized',finalized_at=?,updated_at=? WHERE id=? AND status='draft'",
      [now, now, input.orderId],
    );
    if (finalizeRelated) await finalizeRelated(connection, now, committed);
    if (!transactionConnection) await connection.commit();
  } catch (error) {
    if (!transactionConnection) await connection.rollback();
    throw error;
  } finally {
    if (!transactionConnection) connection.release();
  }
}

/** Atomically move a full transfer shipment from its source into a dedicated transit location. */
export async function shipMysqlStockTransfer(pool: Pool, transferId: string): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [transferRows] = await connection.query(
      `SELECT organization_id,source_location_id,destination_location_id,transit_location_id,status
      FROM stock_transfers WHERE id=? FOR UPDATE`,
      [transferId],
    );
    const transfer = (
      transferRows as Array<{
        organization_id: string;
        source_location_id: string;
        destination_location_id: string;
        transit_location_id: string;
        status: string;
      }>
    )[0];
    if (!transfer || transfer.status !== 'draft')
      throw new Error('Transfer must exist in draft status before shipment');
    const [itemRows] = await connection.query(
      `SELECT id,ingredient_id,shipped_quantity FROM stock_transfer_items WHERE stock_transfer_id=? ORDER BY ingredient_id FOR UPDATE`,
      [transferId],
    );
    const items = itemRows as Array<{
      id: string;
      ingredient_id: string;
      shipped_quantity: string;
    }>;
    if (!items.length) throw new Error('Cannot ship an empty transfer');
    const ids = items.map((item) => item.ingredient_id);
    const [balanceRows] = await connection.query(
      `SELECT b.location_id,b.ingredient_id,b.quantity,c.average_cost_paisa,c.inventory_value_minor
      FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
      WHERE b.organization_id=? AND b.location_id IN (?,?,?) AND b.ingredient_id IN (${ids.map(() => '?').join(',')})
      ORDER BY b.location_id,b.ingredient_id FOR UPDATE`,
      [
        transfer.organization_id,
        transfer.source_location_id,
        transfer.destination_location_id,
        transfer.transit_location_id,
        ...ids,
      ],
    );
    const balances = new Map(
      (
        balanceRows as Array<{
          location_id: string;
          ingredient_id: string;
          quantity: string;
          average_cost_paisa: string;
          inventory_value_minor: string;
        }>
      ).map((row) => [`${row.location_id}:${row.ingredient_id}`, row]),
    );
    const [locationRows] = await connection.query(
      'SELECT id,location_type FROM stock_locations WHERE id IN (?,?,?)',
      [transfer.source_location_id, transfer.destination_location_id, transfer.transit_location_id],
    );
    if (
      (locationRows as Array<{ id: string; location_type: string }>).find(
        (row) => row.id === transfer.transit_location_id,
      )?.location_type !== 'transit'
    )
      throw new Error('Transfer requires a transit stock location');
    const planned = items.map((item) => {
      const source = balances.get(`${transfer.source_location_id}:${item.ingredient_id}`);
      const transit = balances.get(`${transfer.transit_location_id}:${item.ingredient_id}`);
      if (
        !source ||
        !transit ||
        !balances.has(`${transfer.destination_location_id}:${item.ingredient_id}`)
      )
        throw new Error(`Missing inventory projection for ${item.ingredient_id}`);
      const quantity = parseScaledDecimal(item.shipped_quantity);
      if (quantity <= 0n) throw new Error('Transfer quantities must be positive');
      if (parseScaledDecimal(source.quantity) < quantity)
        throw new Error(`INSUFFICIENT_STOCK:${item.ingredient_id}`);
      if (
        parseScaledDecimal(transit.quantity) !== 0n ||
        BigInt(transit.inventory_value_minor) !== 0n
      )
        throw new Error('Transit location must be empty at shipment');
      return { item, source, quantity, cost: parseScaledDecimal(source.average_cost_paisa) };
    });
    const now = new Date();
    for (const { item, source, quantity, cost } of planned) {
      const amount = paisaValue(quantity, cost),
        sourceQuantity = parseScaledDecimal(source.quantity) - quantity;
      const sourceValue = BigInt(source.inventory_value_minor) - amount;
      if (sourceValue < 0n) throw new Error(`INVENTORY_VALUE_MISMATCH:${item.ingredient_id}`);
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(sourceQuantity),
          now,
          transfer.organization_id,
          transfer.source_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(sourceQuantity),
          sourceValue.toString(),
          now,
          transfer.organization_id,
          transfer.source_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(quantity),
          now,
          transfer.organization_id,
          transfer.transit_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(quantity),
          formatScaledDecimal(cost),
          amount.toString(),
          now,
          transfer.organization_id,
          transfer.transit_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE stock_transfer_items SET source_cost_paisa=?,updated_at=? WHERE id=?',
        [formatScaledDecimal(cost), now, item.id],
      );
      await insertMysqlMovement(connection, {
        organizationId: transfer.organization_id,
        locationId: transfer.source_location_id,
        ingredientId: item.ingredient_id,
        quantity: -quantity,
        unitCost: cost,
        sourceId: transferId,
        sourceType: 'stock_transfer',
        now,
      });
      await insertMysqlMovement(connection, {
        organizationId: transfer.organization_id,
        locationId: transfer.transit_location_id,
        ingredientId: item.ingredient_id,
        quantity,
        unitCost: cost,
        sourceId: transferId,
        sourceType: 'stock_transfer',
        now,
      });
    }
    await connection.query(
      "UPDATE stock_transfers SET status='in_transit',shipped_at=?,updated_at=? WHERE id=?",
      [now, now, transferId],
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

/** Record a partial MySQL transfer receipt under the transfer-row lock; over-receipt rolls back. */
export async function receiveMysqlStockTransfer(
  pool: Pool,
  input: {
    transferId: string;
    receiptNumber: string;
    receivedBy: string;
    items: Array<{ transferItemId: string; quantity: string }>;
  },
): Promise<string> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [transferRows] = await connection.query(
      `SELECT organization_id,destination_location_id,transit_location_id,status
      FROM stock_transfers WHERE id=? FOR UPDATE`,
      [input.transferId],
    );
    const transfer = (
      transferRows as Array<{
        organization_id: string;
        destination_location_id: string;
        transit_location_id: string;
        status: string;
      }>
    )[0];
    if (!transfer || !['in_transit', 'partially_received'].includes(transfer.status))
      throw new Error('Transfer is not awaiting receipt');
    if (!input.items.length) throw new Error('Receipt must contain at least one item');
    const now = new Date(),
      receiptId = createRecordId();
    const planned: MysqlTransferPlan[] = [];
    for (const receipt of input.items) {
      const quantity = parseScaledDecimal(receipt.quantity);
      if (quantity <= 0n) throw new RangeError('Received quantity must be positive');
      const [itemRows] = await connection.query(
        `SELECT id,ingredient_id,shipped_quantity,source_cost_paisa FROM stock_transfer_items WHERE id=? AND stock_transfer_id=? FOR UPDATE`,
        [receipt.transferItemId, input.transferId],
      );
      const item = (
        itemRows as Array<{
          id: string;
          ingredient_id: string;
          shipped_quantity: string;
          source_cost_paisa: string;
        }>
      )[0];
      if (!item) throw new Error('Receipt item does not belong to this transfer');
      const [receivedRows] = await connection.query(
        `SELECT COALESCE(SUM(received_quantity),0) received,COALESCE(SUM(inventory_value_minor),0) received_value
        FROM stock_transfer_receipt_items WHERE stock_transfer_item_id=?`,
        [item.id],
      );
      const received = (receivedRows as Array<{ received: string; received_value: string }>)[0]!;
      const shipped = parseScaledDecimal(item.shipped_quantity),
        prior = parseScaledDecimal(received.received);
      if (quantity > shipped - prior) throw new Error(`OVER_RECEIPT:${item.ingredient_id}`);
      const sourceCost = parseScaledDecimal(item.source_cost_paisa),
        cumulative = prior + quantity;
      const targetValue = paisaValue(shipped, sourceCost),
        priorValue = BigInt(received.received_value);
      const allocatedValue =
        cumulative === shipped ? targetValue - priorValue : paisaValue(quantity, sourceCost);
      if (allocatedValue < 0n) throw new Error('TRANSFER_VALUE_MISMATCH');
      const [balanceRows] = await connection.query(
        `SELECT b.location_id,b.quantity,c.average_cost_paisa,c.inventory_value_minor
        FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
        WHERE b.organization_id=? AND b.location_id IN (?,?) AND b.ingredient_id=? ORDER BY b.location_id FOR UPDATE`,
        [
          transfer.organization_id,
          transfer.transit_location_id,
          transfer.destination_location_id,
          item.ingredient_id,
        ],
      );
      const balances = new Map(
        (
          balanceRows as Array<{
            location_id: string;
            quantity: string;
            average_cost_paisa: string;
            inventory_value_minor: string;
          }>
        ).map((row) => [row.location_id, row]),
      );
      const transit = balances.get(transfer.transit_location_id),
        destination = balances.get(transfer.destination_location_id);
      if (
        !transit ||
        !destination ||
        parseScaledDecimal(transit.quantity) < quantity ||
        BigInt(transit.inventory_value_minor) < allocatedValue
      )
        throw new Error(`TRANSIT_STOCK_MISMATCH:${item.ingredient_id}`);
      planned.push({ item, quantity, allocatedValue, transit, destination });
    }
    await connection.query(
      `INSERT INTO stock_transfer_receipts(id,organization_id,stock_transfer_id,receipt_number,received_at,received_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?)`,
      [
        receiptId,
        transfer.organization_id,
        input.transferId,
        input.receiptNumber,
        now,
        input.receivedBy,
        now,
        now,
      ],
    );
    for (const { item, quantity, allocatedValue, transit, destination } of planned) {
      const transitQuantity = parseScaledDecimal(transit.quantity) - quantity;
      const destinationQuantity = parseScaledDecimal(destination.quantity);
      const sourceCost = parseScaledDecimal(item.source_cost_paisa);
      const destinationCost = weightedAverageCost(
        destinationQuantity,
        parseScaledDecimal(destination.average_cost_paisa),
        quantity,
        sourceCost,
      );
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(transitQuantity),
          now,
          transfer.organization_id,
          transfer.transit_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(transitQuantity),
          (BigInt(transit.inventory_value_minor) - allocatedValue).toString(),
          now,
          transfer.organization_id,
          transfer.transit_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(destinationQuantity + quantity),
          now,
          transfer.organization_id,
          transfer.destination_location_id,
          item.ingredient_id,
        ],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(destinationQuantity + quantity),
          formatScaledDecimal(destinationCost),
          (BigInt(destination.inventory_value_minor) + allocatedValue).toString(),
          now,
          transfer.organization_id,
          transfer.destination_location_id,
          item.ingredient_id,
        ],
      );
      await insertMysqlMovement(connection, {
        organizationId: transfer.organization_id,
        locationId: transfer.transit_location_id,
        ingredientId: item.ingredient_id,
        quantity: -quantity,
        unitCost: sourceCost,
        sourceId: input.transferId,
        sourceType: 'stock_transfer',
        now,
      });
      await insertMysqlMovement(connection, {
        organizationId: transfer.organization_id,
        locationId: transfer.destination_location_id,
        ingredientId: item.ingredient_id,
        quantity,
        unitCost: sourceCost,
        sourceId: input.transferId,
        sourceType: 'stock_transfer',
        now,
      });
      await connection.query(
        `INSERT INTO stock_transfer_receipt_items(id,organization_id,stock_transfer_receipt_id,stock_transfer_item_id,received_quantity,inventory_value_minor,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?)`,
        [
          createRecordId(),
          transfer.organization_id,
          receiptId,
          item.id,
          formatScaledDecimal(quantity),
          allocatedValue.toString(),
          now,
          now,
        ],
      );
    }
    const [totalsRows] = await connection.query(
      `SELECT SUM(i.shipped_quantity) shipped,
      (SELECT COALESCE(SUM(ri.received_quantity),0) FROM stock_transfer_receipt_items ri JOIN stock_transfer_items ti ON ti.id=ri.stock_transfer_item_id WHERE ti.stock_transfer_id=?) received
      FROM stock_transfer_items i WHERE i.stock_transfer_id=?`,
      [input.transferId, input.transferId],
    );
    const totals = (totalsRows as Array<{ shipped: string; received: string }>)[0]!;
    const status =
      parseScaledDecimal(totals.shipped) === parseScaledDecimal(totals.received)
        ? 'received'
        : 'partially_received';
    await connection.query('UPDATE stock_transfers SET status=?,updated_at=? WHERE id=?', [
      status,
      now,
      input.transferId,
    ]);
    await connection.commit();
    return receiptId;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
