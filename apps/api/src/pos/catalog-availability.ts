import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';
import { parseScaledDecimal, QUANTITY_SCALE } from '@restaurant/business-logic';

export async function loadPosRequirements(pool: Pool, organizationId: string, locationId: string) {
  const [recipeRows] = await pool.query<RowDataPacket[]>(
    `SELECT r.id recipe_id,r.product_variant_id,r.yield_quantity,ri.ingredient_id,ri.quantity,
     COALESCE(b.quantity,'0') available
     FROM recipes r JOIN recipe_items ri ON ri.organization_id=r.organization_id AND ri.recipe_id=r.id
     LEFT JOIN inventory_balances b ON b.organization_id=ri.organization_id AND b.location_id=? AND b.ingredient_id=ri.ingredient_id
     WHERE r.organization_id=? AND r.status='active' AND r.effective_at<=UTC_TIMESTAMP(3)
      AND r.id=(SELECT r2.id FROM recipes r2 WHERE r2.organization_id=r.organization_id
        AND r2.product_variant_id=r.product_variant_id AND r2.status='active' AND r2.effective_at<=UTC_TIMESTAMP(3)
        ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)`,
    [locationId, organizationId],
  );
  const requirements = new Map<string, Map<string, { required: bigint; available: bigint }>>();
  for (const row of recipeRows) {
    const variantId = String(row.product_variant_id);
    const byIngredient =
      requirements.get(variantId) ?? new Map<string, { required: bigint; available: bigint }>();
    const yieldQuantity = parseScaledDecimal(String(row.yield_quantity));
    const recipeQuantity = parseScaledDecimal(String(row.quantity));
    if (yieldQuantity <= 0n || recipeQuantity <= 0n)
      throw new Error('Cloud recipe contains an invalid quantity');
    const required = (recipeQuantity * QUANTITY_SCALE + yieldQuantity / 2n) / yieldQuantity;
    const ingredientId = String(row.ingredient_id);
    const previous = byIngredient.get(ingredientId);
    byIngredient.set(ingredientId, {
      required: (previous?.required ?? 0n) + required,
      available: parseScaledDecimal(String(row.available)),
    });
    requirements.set(variantId, byIngredient);
  }
  return requirements;
}

export function isPosProductAvailable(
  type: string,
  variantId: string,
  requirements: Awaited<ReturnType<typeof loadPosRequirements>>,
) {
  if (type !== 'prepared') return true;
  const needs = requirements.get(variantId);
  return !!needs?.size && [...needs.values()].every((line) => line.available >= line.required);
}
