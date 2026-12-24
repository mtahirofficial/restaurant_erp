import 'dotenv/config';
import type { RowDataPacket } from 'mysql2/promise';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { uuid } from '../auth/security.js';

const units = [
  { code: 'DEMO-G', name: 'Gram', dimension: 'weight' },
  { code: 'DEMO-ML', name: 'Milliliter', dimension: 'volume' },
  { code: 'DEMO-PC', name: 'Piece', dimension: 'count' },
];

const ingredients = [
  { code: 'DEMO-DOUGH', name: 'Pizza dough', unit: 'DEMO-G', stock: '30000', costPaisa: '20' },
  {
    code: 'DEMO-CHEESE',
    name: 'Mozzarella cheese',
    unit: 'DEMO-G',
    stock: '20000',
    costPaisa: '120',
  },
  {
    code: 'DEMO-TOMATO-SAUCE',
    name: 'Tomato sauce',
    unit: 'DEMO-G',
    stock: '12000',
    costPaisa: '25',
  },
  { code: 'DEMO-BUN', name: 'Burger bun', unit: 'DEMO-PC', stock: '250', costPaisa: '3000' },
  { code: 'DEMO-BEEF-PATTY', name: 'Beef patty', unit: 'DEMO-G', stock: '25000', costPaisa: '90' },
  { code: 'DEMO-LETTUCE', name: 'Lettuce', unit: 'DEMO-G', stock: '6000', costPaisa: '18' },
  { code: 'DEMO-MAYO', name: 'Mayonnaise', unit: 'DEMO-G', stock: '8000', costPaisa: '35' },
  { code: 'DEMO-CHICKEN', name: 'Chicken', unit: 'DEMO-G', stock: '40000', costPaisa: '80' },
  {
    code: 'DEMO-BREADING',
    name: 'Breading flour',
    unit: 'DEMO-G',
    stock: '15000',
    costPaisa: '12',
  },
  { code: 'DEMO-OIL', name: 'Cooking oil', unit: 'DEMO-ML', stock: '30000', costPaisa: '50' },
  {
    code: 'DEMO-SHAWARMA-BREAD',
    name: 'Shawarma bread',
    unit: 'DEMO-PC',
    stock: '250',
    costPaisa: '2500',
  },
  {
    code: 'DEMO-GARLIC-SAUCE',
    name: 'Garlic sauce',
    unit: 'DEMO-G',
    stock: '8000',
    costPaisa: '30',
  },
  { code: 'DEMO-MILK', name: 'Milk', unit: 'DEMO-ML', stock: '40000', costPaisa: '25' },
  { code: 'DEMO-RICE', name: 'Rice', unit: 'DEMO-G', stock: '10000', costPaisa: '30' },
  { code: 'DEMO-SUGAR', name: 'Sugar', unit: 'DEMO-G', stock: '10000', costPaisa: '15' },
  {
    code: 'DEMO-GREEN-TEA',
    name: 'Green tea leaves',
    unit: 'DEMO-G',
    stock: '1000',
    costPaisa: '80',
  },
  { code: 'DEMO-POTATO', name: 'Potato', unit: 'DEMO-G', stock: '50000', costPaisa: '10' },
  {
    code: 'DEMO-BOTTLED-DRINK',
    name: 'Bottled soft drink',
    unit: 'DEMO-PC',
    stock: '120',
    costPaisa: '7000',
  },
];

const recipes = [
  {
    product: 'DEMO-PIZZA',
    items: [
      ['DEMO-DOUGH', '180'],
      ['DEMO-CHEESE', '80'],
      ['DEMO-TOMATO-SAUCE', '40'],
    ],
  },
  {
    product: 'DEMO-BURGER',
    items: [
      ['DEMO-BUN', '1'],
      ['DEMO-BEEF-PATTY', '120'],
      ['DEMO-LETTUCE', '15'],
      ['DEMO-MAYO', '15'],
    ],
  },
  {
    product: 'DEMO-ZINGER',
    items: [
      ['DEMO-BUN', '1'],
      ['DEMO-CHICKEN', '150'],
      ['DEMO-BREADING', '35'],
      ['DEMO-OIL', '20'],
      ['DEMO-LETTUCE', '15'],
    ],
  },
  {
    product: 'DEMO-SHAWARMA',
    items: [
      ['DEMO-SHAWARMA-BREAD', '1'],
      ['DEMO-CHICKEN', '120'],
      ['DEMO-GARLIC-SAUCE', '20'],
    ],
  },
  {
    product: 'DEMO-KHEER',
    items: [
      ['DEMO-MILK', '200'],
      ['DEMO-RICE', '30'],
      ['DEMO-SUGAR', '25'],
    ],
  },
  {
    product: 'DEMO-GREEN-TEA',
    items: [
      ['DEMO-GREEN-TEA', '2'],
      ['DEMO-SUGAR', '5'],
    ],
  },
  {
    product: 'DEMO-FRIES',
    items: [
      ['DEMO-POTATO', '200'],
      ['DEMO-OIL', '20'],
    ],
  },
  { product: 'DEMO-SOFT-DRINK', items: [['DEMO-BOTTLED-DRINK', '1']] },
];

const valueInPaisa = (quantityMicros: bigint, costPaisaMicros: bigint) =>
  roundHalfUp(quantityMicros * costPaisaMicros, 1_000_000_000_000n);

async function main() {
  const pool = getMysqlPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [organizations] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM organizations WHERE code='imr' FOR UPDATE",
    );
    if (organizations.length !== 1) throw new Error('Organization imr was not found exactly once.');
    const organizationId = String(organizations[0]!.id);
    const [branches] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM branches WHERE organization_id=? AND code='MAIN' FOR UPDATE",
      [organizationId],
    );
    if (branches.length !== 1) throw new Error('Branch MAIN was not found exactly once in imr.');
    const branchId = String(branches[0]!.id);
    const [locations] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM stock_locations WHERE organization_id=? AND branch_id=? AND location_type='branch' AND status='active' FOR UPDATE",
      [organizationId, branchId],
    );
    if (locations.length !== 1)
      throw new Error('MAIN must have exactly one active branch stock location.');
    const locationId = String(locations[0]!.id);
    const [owners] = await connection.query<RowDataPacket[]>(
      `SELECT u.id FROM users u JOIN user_roles ur ON ur.organization_id=u.organization_id AND ur.user_id=u.id
       JOIN roles r ON r.organization_id=ur.organization_id AND r.id=ur.role_id
       WHERE u.organization_id=? AND LOWER(r.name)='owner' AND u.status='active' ORDER BY u.created_at LIMIT 1`,
      [organizationId],
    );
    if (!owners[0])
      throw new Error('An active Owner account is required to audit the opening stock adjustment.');
    const actorId = String(owners[0].id);
    const now = new Date();

    const unitIds = new Map<string, string>();
    for (const unit of units) {
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id,dimension FROM units WHERE organization_id=? AND code=?',
        [organizationId, unit.code],
      );
      let unitId = found[0] ? String(found[0].id) : '';
      if (found[0] && String(found[0].dimension) !== unit.dimension)
        throw new Error(`Existing ${unit.code} unit has an incompatible dimension.`);
      if (!unitId) {
        unitId = uuid();
        await connection.query(
          'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
          [unitId, organizationId, unit.code, unit.name, unit.dimension, now, now],
        );
      }
      unitIds.set(unit.code, unitId);
    }

    const ingredientIds = new Map<string, string>();
    for (const ingredient of ingredients) {
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id,base_unit_id FROM ingredients WHERE organization_id=? AND code=?',
        [organizationId, ingredient.code],
      );
      let ingredientId = found[0] ? String(found[0].id) : '';
      if (found[0] && String(found[0].base_unit_id) !== unitIds.get(ingredient.unit))
        throw new Error(`Existing ${ingredient.code} ingredient has an incompatible base unit.`);
      if (!ingredientId) {
        ingredientId = uuid();
        await connection.query(
          `INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at)
           VALUES(?,?,?,?,?,1,?,?)`,
          [
            ingredientId,
            organizationId,
            ingredient.code,
            ingredient.name,
            unitIds.get(ingredient.unit),
            now,
            now,
          ],
        );
      }
      ingredientIds.set(ingredient.code, ingredientId);
    }

    const [adjustmentRows] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM stock_adjustments WHERE organization_id=? AND adjustment_number='DEMO-OPENING-MAIN' FOR UPDATE",
      [organizationId],
    );
    const adjustmentId = adjustmentRows[0] ? String(adjustmentRows[0].id) : uuid();
    if (!adjustmentRows[0])
      await connection.query(
        `INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at)
         VALUES(?,?,?,'DEMO-OPENING-MAIN','Demo opening stock for POS inventory testing','finalized',?,?,?)`,
        [adjustmentId, organizationId, locationId, actorId, now, now],
      );

    let stockLinesAdded = 0;
    for (const ingredient of ingredients) {
      const ingredientId = ingredientIds.get(ingredient.code)!;
      const [prior] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM stock_adjustment_items WHERE organization_id=? AND stock_adjustment_id=? AND ingredient_id=?',
        [organizationId, adjustmentId, ingredientId],
      );
      if (prior[0]) continue;
      const [existingRows] = await connection.query<RowDataPacket[]>(
        `SELECT b.id balance_id,b.quantity,c.id cost_id,c.quantity cost_quantity,c.average_cost_paisa,c.inventory_value_minor
         FROM inventory_balances b LEFT JOIN inventory_costs c
          ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
         WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
        [organizationId, locationId, ingredientId],
      );
      const existing = existingRows[0];
      if (existing && !existing.cost_id)
        throw new Error(
          `Inventory costing row is missing for ${ingredient.code}; no stock was changed.`,
        );
      const incomingQuantity = parseScaledDecimal(ingredient.stock);
      const incomingCost = parseScaledDecimal(ingredient.costPaisa);
      const incomingValue = valueInPaisa(incomingQuantity, incomingCost);
      const previousQuantity = existing ? parseScaledDecimal(String(existing.quantity)) : 0n;
      const previousCost = existing ? parseScaledDecimal(String(existing.average_cost_paisa)) : 0n;
      const previousValue = existing ? BigInt(String(existing.inventory_value_minor)) : 0n;
      const resultingQuantity = previousQuantity + incomingQuantity;
      const resultingValue = previousValue + incomingValue;
      const resultingCost = weightedAverageCost(
        previousQuantity,
        previousCost,
        incomingQuantity,
        incomingCost,
      );
      const movementId = uuid();
      await connection.query(
        `INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta,unit_cost_paisa,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [
          uuid(),
          organizationId,
          adjustmentId,
          ingredientId,
          ingredient.stock,
          ingredient.costPaisa,
          now,
          now,
        ],
      );
      if (existing) {
        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(resultingQuantity), now, organizationId, locationId, ingredientId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [
            formatScaledDecimal(resultingQuantity),
            formatScaledDecimal(resultingCost),
            resultingValue.toString(),
            now,
            organizationId,
            locationId,
            ingredientId,
          ],
        );
      } else {
        await connection.query(
          'INSERT INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at) VALUES(?,?,?,?,?,?)',
          [
            uuid(),
            organizationId,
            locationId,
            ingredientId,
            formatScaledDecimal(resultingQuantity),
            now,
          ],
        );
        await connection.query(
          'INSERT INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at) VALUES(?,?,?,?,?,?,?,?)',
          [
            uuid(),
            organizationId,
            locationId,
            ingredientId,
            formatScaledDecimal(resultingQuantity),
            formatScaledDecimal(resultingCost),
            resultingValue.toString(),
            now,
          ],
        );
      }
      await connection.query(
        `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
         source_type,source_id,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'adjustment',?,?,?,?)`,
        [
          movementId,
          organizationId,
          locationId,
          ingredientId,
          ingredient.stock,
          ingredient.costPaisa,
          adjustmentId,
          now,
          now,
          now,
        ],
      );
      stockLinesAdded += 1;
    }

    for (const recipe of recipes) {
      const [productRows] = await connection.query<RowDataPacket[]>(
        `SELECT p.id product_id,v.id variant_id FROM products p JOIN product_variants v
         ON v.organization_id=p.organization_id AND v.product_id=p.id
         WHERE p.organization_id=? AND p.code=? AND v.code=?`,
        [organizationId, recipe.product, `${recipe.product}-REG`],
      );
      if (productRows.length !== 1)
        throw new Error(`Demo menu product ${recipe.product} is missing or ambiguous.`);
      const productId = String(productRows[0]!.product_id);
      const variantId = String(productRows[0]!.variant_id);
      await connection.query(
        "UPDATE products SET product_type='prepared',updated_at=? WHERE organization_id=? AND id=?",
        [now, organizationId, productId],
      );
      const [recipeRows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM recipes WHERE organization_id=? AND product_variant_id=? AND version=1 FOR UPDATE',
        [organizationId, variantId],
      );
      const recipeId = recipeRows[0] ? String(recipeRows[0].id) : uuid();
      if (!recipeRows[0])
        await connection.query(
          `INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,status,created_at,updated_at)
           VALUES(?,?,?,1,1,?,'active',?,?)`,
          [recipeId, organizationId, variantId, now, now, now],
        );
      for (const [ingredientCode, quantity] of recipe.items) {
        if (!ingredientCode || !quantity)
          throw new Error('Demo recipe contains an incomplete ingredient line.');
        const ingredientId = ingredientIds.get(ingredientCode);
        if (!ingredientId) throw new Error(`Recipe ingredient ${ingredientCode} is not defined.`);
        const [recipeItemRows] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM recipe_items WHERE organization_id=? AND recipe_id=? AND ingredient_id=?',
          [organizationId, recipeId, ingredientId],
        );
        if (!recipeItemRows[0])
          await connection.query(
            'INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
            [uuid(), organizationId, recipeId, ingredientId, quantity, now, now],
          );
      }
    }

    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'inventory.demo_seed','stock_adjustment',?,?,?, ?,?)`,
      [
        uuid(),
        organizationId,
        actorId,
        adjustmentId,
        JSON.stringify({ locationId, stockLinesAdded }),
        now,
        now,
        now,
      ],
    );
    await connection.commit();
    console.log(
      `Demo inventory ready for imr/MAIN: ${ingredients.length} ingredients, ${recipes.length} recipes, ${stockLinesAdded} opening stock lines added. All stock is recorded as an audited adjustment; repeated runs do not add it again.`,
    );
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await closeMysqlPool();
  }
}

main().catch((error: unknown) => {
  console.error(
    'Demo inventory setup failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exitCode = 1;
});
