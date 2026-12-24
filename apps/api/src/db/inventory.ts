import type { Database } from 'sql.js';
import {
  QUANTITY_SCALE,
  parseScaledDecimal,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { createRecordId } from './ids.js';
import { sqliteAll, sqliteGet, sqliteRun, sqliteTransaction } from './sqlite.js';

/** Atomically validates every ingredient, deducts stock and stores sale-time recipe/cost snapshots. */
export function consumeSaleIngredients(
  db: Database,
  input: {
    organizationId: string;
    locationId: string;
    orderId: string;
  },
): void {
  sqliteTransaction(db, () => {
    const order = sqliteGet<{ organization_id: string; branch_id: string; status: string }>(
      db,
      'SELECT organization_id,branch_id,status FROM orders WHERE id=?',
      [input.orderId],
    );
    if (!order || order.organization_id !== input.organizationId || order.status !== 'draft')
      throw new Error('Only a draft order in this organization can be finalized');
    const location = sqliteGet<{ branch_id: string | null; location_type: string }>(
      db,
      'SELECT branch_id,location_type FROM stock_locations WHERE organization_id=? AND id=?',
      [input.organizationId, input.locationId],
    );
    if (!location || location.location_type !== 'branch' || location.branch_id !== order.branch_id)
      throw new Error('Sale stock location must belong to the order branch');
    const now = new Date().toISOString();
    const recipeRows = sqliteAll<{
      order_item_id: string;
      item_quantity: number;
      product_type: string;
      recipe_id: string | null;
      recipe_yield_quantity: string | null;
      ingredient_id: string | null;
      recipe_quantity_scaled: number | null;
    }>(
      db,
      `SELECT oi.id AS order_item_id,oi.quantity AS item_quantity,p.product_type,r.id AS recipe_id,r.yield_quantity AS recipe_yield_quantity,
        ri.ingredient_id,ri.quantity_scaled AS recipe_quantity_scaled
      FROM order_items oi JOIN product_variants pv ON pv.id=oi.product_variant_id AND pv.organization_id=oi.organization_id
      JOIN products p ON p.id=pv.product_id AND p.organization_id=oi.organization_id
      LEFT JOIN recipes r ON r.id=(SELECT r2.id FROM recipes r2 WHERE r2.product_variant_id=pv.id
        AND r2.organization_id=oi.organization_id AND r2.effective_at<=? ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)
      LEFT JOIN recipe_items ri ON ri.recipe_id=r.id AND ri.organization_id=oi.organization_id
      WHERE oi.order_id=? AND oi.organization_id=? ORDER BY oi.id,ri.ingredient_id`,
      [now, input.orderId, input.organizationId],
    );
    if (recipeRows.length === 0) throw new Error('Cannot finalize an order without items');
    const requirements: Array<{
      orderItemId: string;
      recipeId: string;
      ingredientId: string;
      quantityScaled: bigint;
    }> = [];
    for (const row of recipeRows) {
      if (!row.recipe_id) {
        if (row.product_type === 'prepared') throw new Error(`MISSING_RECIPE:${row.order_item_id}`);
        continue;
      }
      if (!row.ingredient_id || row.recipe_quantity_scaled === null)
        throw new Error(`EMPTY_RECIPE:${row.recipe_id}`);
      requirements.push({
        orderItemId: row.order_item_id,
        recipeId: row.recipe_id,
        ingredientId: row.ingredient_id,
        quantityScaled: roundHalfUp(
          BigInt(row.recipe_quantity_scaled) * BigInt(row.item_quantity) * QUANTITY_SCALE,
          parseScaledDecimal(row.recipe_yield_quantity ?? '1'),
        ),
      });
    }
    const aggregate = new Map<string, bigint>();
    for (const requirement of requirements) {
      if (requirement.quantityScaled <= 0n)
        throw new RangeError('Ingredient quantity must be positive');
      aggregate.set(
        requirement.ingredientId,
        (aggregate.get(requirement.ingredientId) ?? 0n) + requirement.quantityScaled,
      );
    }

    const balances = new Map<string, { quantity: bigint; cost: bigint; valueMinor: bigint }>();
    for (const [ingredientId, required] of aggregate) {
      const balance = sqliteGet<{
        quantity_scaled: number;
        average_cost_scaled: number;
        inventory_value_minor: number;
      }>(
        db,
        `SELECT b.quantity_scaled, c.average_cost_scaled, c.inventory_value_minor
        FROM inventory_balances b JOIN inventory_costs c
        ON c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
        WHERE b.location_id=? AND b.ingredient_id=?`,
        [input.locationId, ingredientId],
      );
      if (!balance || BigInt(balance.quantity_scaled) < required) {
        throw new Error(`INSUFFICIENT_STOCK:${ingredientId}`);
      }
      balances.set(ingredientId, {
        quantity: BigInt(balance.quantity_scaled),
        cost: BigInt(balance.average_cost_scaled),
        valueMinor: BigInt(balance.inventory_value_minor),
      });
    }

    const updateBalance = `UPDATE inventory_balances SET quantity_scaled=quantity_scaled-?, updated_at=?
      WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?`;
    const updateCost = `UPDATE inventory_costs SET quantity_scaled=quantity_scaled-?,
      inventory_value_minor=MAX(0,inventory_value_minor-?), updated_at=? WHERE location_id=? AND ingredient_id=? AND quantity_scaled>=?`;
    const insertMovement = `INSERT INTO stock_movements
      (id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at)
      VALUES(?,?,?,?,? ,?,'sale',?,?,?,?)`;
    const insertSnapshot = `INSERT INTO order_item_recipe_snapshots
      (id,organization_id,order_item_id,recipe_id,ingredient_id,quantity_scaled,unit_cost_scaled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`;
    for (const requirement of requirements) {
      const current = balances.get(requirement.ingredientId)!;
      const valueReduction = roundHalfUp(
        requirement.quantityScaled * current.cost,
        1_000_000_000_000n,
      );
      const amount = toSqliteInteger(requirement.quantityScaled);
      const reduction = toSqliteInteger(valueReduction);
      const changed = sqliteRun(db, updateBalance, [
        amount,
        now,
        input.locationId,
        requirement.ingredientId,
        amount,
      ]);
      if (changed !== 1) throw new Error(`INSUFFICIENT_STOCK:${requirement.ingredientId}`);
      const costChanged = sqliteRun(db, updateCost, [
        amount,
        reduction,
        now,
        input.locationId,
        requirement.ingredientId,
        amount,
      ]);
      if (costChanged !== 1) throw new Error(`INVENTORY_COST_MISMATCH:${requirement.ingredientId}`);
      sqliteRun(db, insertMovement, [
        createRecordId(),
        input.organizationId,
        input.locationId,
        requirement.ingredientId,
        -amount,
        toSqliteInteger(current.cost),
        input.orderId,
        now,
        now,
        now,
      ]);
      sqliteRun(db, insertSnapshot, [
        createRecordId(),
        input.organizationId,
        requirement.orderItemId,
        requirement.recipeId,
        requirement.ingredientId,
        amount,
        toSqliteInteger(current.cost),
        now,
        now,
      ]);
      current.quantity -= requirement.quantityScaled;
      current.valueMinor -= valueReduction;
    }
    sqliteRun(
      db,
      "UPDATE orders SET status='finalized',finalized_at=?,updated_at=? WHERE id=? AND status='draft'",
      [now, now, input.orderId],
    );
  });
}

/** Receive a purchase or source-costed transfer item; update quantity, WAC and ledger atomically. */
export function receiveStock(
  db: Database,
  input: {
    organizationId: string;
    locationId: string;
    ingredientId: string;
    sourceType: string;
    sourceId: string;
    quantityScaled: bigint;
    unitCostScaled: bigint;
  },
): void {
  if (input.quantityScaled <= 0n || input.unitCostScaled < 0n)
    throw new RangeError('Invalid receipt quantity or unit cost');
  sqliteTransaction(db, () => {
    const current = sqliteGet<{
      quantity_scaled: number;
      average_cost_scaled: number;
      inventory_value_minor: number;
    }>(
      db,
      `SELECT b.quantity_scaled,c.average_cost_scaled,c.inventory_value_minor
      FROM inventory_balances b JOIN inventory_costs c ON c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
      WHERE b.location_id=? AND b.ingredient_id=?`,
      [input.locationId, input.ingredientId],
    );
    if (!current)
      throw new Error('Inventory balance must be initialized for the ingredient/location');
    const oldQuantity = BigInt(current.quantity_scaled),
      oldCost = BigInt(current.average_cost_scaled);
    const newAverage = weightedAverageCost(
      oldQuantity,
      oldCost,
      input.quantityScaled,
      input.unitCostScaled,
    );
    const totalQuantity = oldQuantity + input.quantityScaled;
    const oldValue = BigInt(current.inventory_value_minor);
    const incomingValue = roundHalfUp(
      input.quantityScaled * input.unitCostScaled,
      1_000_000_000_000n,
    );
    const update = `UPDATE inventory_balances SET quantity_scaled=?,updated_at=? WHERE location_id=? AND ingredient_id=?`;
    const updateCost = `UPDATE inventory_costs SET quantity_scaled=?,average_cost_scaled=?,inventory_value_minor=?,updated_at=? WHERE location_id=? AND ingredient_id=?`;
    const now = new Date().toISOString();
    sqliteRun(db, update, [
      toSqliteInteger(totalQuantity),
      now,
      input.locationId,
      input.ingredientId,
    ]);
    sqliteRun(db, updateCost, [
      toSqliteInteger(totalQuantity),
      toSqliteInteger(newAverage),
      toSqliteInteger(oldValue + incomingValue),
      now,
      input.locationId,
      input.ingredientId,
    ]);
    sqliteRun(
      db,
      `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta_scaled,unit_cost_scaled,source_type,source_id,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        createRecordId(),
        input.organizationId,
        input.locationId,
        input.ingredientId,
        toSqliteInteger(input.quantityScaled),
        toSqliteInteger(input.unitCostScaled),
        input.sourceType,
        input.sourceId,
        now,
        now,
        now,
      ],
    );
  });
}

function toSqliteInteger(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('SQLite integer exceeds the application safe integer range');
  }
  return Number(value);
}
