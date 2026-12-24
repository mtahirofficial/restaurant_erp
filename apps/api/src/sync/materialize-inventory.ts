import { parseScaledDecimal } from '@restaurant/business-logic';
import { createRecordId } from '../db/ids.js';
import {
  applyMovement,
  decimal,
  find,
  insert,
  integer,
  issue,
  location,
  records,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';

export async function branchLocation(ctx: MaterializationContext, id: unknown) {
  const loc = await location(ctx, id);
  if (loc.branch_id !== null && loc.branch_id !== ctx.branchId)
    issue('conflict', 'LOCATION_SCOPE', 'The location is outside the event branch.');
  return loc;
}
async function checkUnit(ctx: MaterializationContext, ingredientId: unknown, baseUnitId: unknown) {
  const ingredient = await reference(ctx, 'ingredients', ingredientId);
  if (ingredient.base_unit_id !== baseUnitId)
    issue('conflict', 'UNIT_MISMATCH', 'The ingredient base unit differs.');
}
export async function materializeInventory(ctx: MaterializationContext, p: Data): Promise<boolean> {
  if (ctx.eventType === 'inventory.adjustment' || ctx.eventType === 'inventory.wastage') {
    await branchLocation(ctx, p.stockLocationId);
    await checkUnit(ctx, p.ingredientId, p.baseUnitId);
    const id = str(p.operationId),
      at = timestamp(p.occurredAt);
    if (id !== p.sourceTransactionId)
      issue('permanent', 'OPERATION_ID', 'The operation identity differs.');
    const delta = integer(p.quantityDeltaScaled, true);
    const values = {
      id,
      organization_id: ctx.organizationId,
      location_id: str(p.stockLocationId),
      reason: str(p.reason),
      status: 'finalized',
      created_at: at,
      updated_at: at,
    };
    if (ctx.eventType === 'inventory.adjustment') {
      await insert(ctx, 'stock_adjustments', {
        ...values,
        // The local operation has no document number. Use its full stable ID
        // for the cloud's required document key.
        adjustment_number: 'ADJ-' + id,
        created_by: str(p.actorUserId),
      });
      await insert(ctx, 'stock_adjustment_items', {
        id: createRecordId(),
        organization_id: ctx.organizationId,
        stock_adjustment_id: id,
        ingredient_id: str(p.ingredientId),
        quantity_delta: decimal(p.quantityDeltaScaled, true),
        unit_cost_paisa: decimal(p.unitCostScaled),
        created_at: at,
        updated_at: at,
      });
    } else {
      await insert(ctx, 'stock_wastage', { ...values, wastage_number: 'WST-' + id });
      await insert(ctx, 'stock_wastage_items', {
        id: createRecordId(),
        organization_id: ctx.organizationId,
        stock_wastage_id: id,
        ingredient_id: str(p.ingredientId),
        quantity: decimal(p.quantityScaled),
        unit_cost_paisa: decimal(p.unitCostScaled),
        created_at: at,
        updated_at: at,
      });
    }
    await applyMovement(ctx, {
      id: str(p.movementId),
      locationId: str(p.stockLocationId),
      ingredientId: str(p.ingredientId),
      delta,
      cost: integer(p.unitCostScaled),
      sourceType: str(p.operationType),
      sourceId: id,
      at,
      expectedBefore: integer(p.quantityBeforeScaled),
      expectedAfter: integer(p.quantityAfterScaled),
      expectedWac: integer(p.wacAfterScaled),
      expectedValue: integer(p.inventoryValueAfterMinor),
      valueDelta: integer(p.inventoryValueChangeMinor, true),
    });
    return true;
  }
  if (ctx.eventType !== 'inventory_count.finalized') return false;
  await branchLocation(ctx, p.stockLocationId);
  const id = str(p.countId),
    at = timestamp(p.finalizedAt);
  await insert(ctx, 'inventory_counts', {
    id,
    organization_id: ctx.organizationId,
    location_id: str(p.stockLocationId),
    count_number: str(p.countNumber),
    status: 'finalized',
    started_at: timestamp(p.startedAt),
    completed_at: at,
    created_at: timestamp(p.startedAt),
    updated_at: at,
  });
  const lines = records(p.lines),
    movements = records(p.movementReferences);
  for (const line of lines) {
    await checkUnit(ctx, line.ingredientId, line.baseUnitId);
    if (
      integer(line.systemQuantityScaled) + integer(line.varianceScaled, true) !==
        integer(line.countedQuantityScaled) ||
      integer(line.quantityAfterScaled) !== integer(line.countedQuantityScaled)
    )
      issue('permanent', 'COUNT_QUANTITY', 'The committed count quantities differ.');
    await insert(ctx, 'inventory_count_items', {
      id: str(line.countLineId),
      organization_id: ctx.organizationId,
      inventory_count_id: id,
      ingredient_id: str(line.ingredientId),
      expected_quantity: decimal(line.systemQuantityScaled),
      counted_quantity: decimal(line.countedQuantityScaled),
      created_at: at,
      updated_at: at,
    });
    if (line.movementId == null) {
      if (integer(line.varianceScaled, true) !== 0n)
        issue('permanent', 'COUNT_MOVEMENT', 'A count variance lacks a movement.');
      continue;
    }
    const m = movements.find(
      (x) => x.movementId === line.movementId && x.ingredientId === line.ingredientId,
    );
    if (!m || m.stockLocationId !== p.stockLocationId)
      issue('permanent', 'COUNT_MOVEMENT', 'Count movement references differ.');
    const adjustmentId = str(m.sourceId);
    // The local count trigger already emitted a separate adjustment event.
    // Link its replicated movement here without posting the stock twice.
    const movement = await find(ctx, 'stock_movements', str(m.movementId), true);
    const adjustment = await find(ctx, 'stock_adjustments', adjustmentId, true);
    if (!movement || !adjustment)
      issue('pending', 'COUNT_ADJUSTMENT_PENDING', 'Waiting for the count adjustment.');
    if (
      movement.source_id !== adjustmentId ||
      movement.source_type !== 'adjustment' ||
      movement.location_id !== p.stockLocationId ||
      movement.ingredient_id !== line.ingredientId ||
      parseScaledDecimal(String(movement.quantity_delta)) !== integer(line.varianceScaled, true) ||
      parseScaledDecimal(String(movement.unit_cost_paisa)) !== integer(m.unitCostScaled) ||
      (adjustment.inventory_count_id != null && adjustment.inventory_count_id !== id)
    )
      issue('conflict', 'COUNT_MOVEMENT', 'The replicated adjustment differs from the count.');
    await update(ctx, 'stock_adjustments', adjustmentId, { inventory_count_id: id });
  }
  return true;
}
