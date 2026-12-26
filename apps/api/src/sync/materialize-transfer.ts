import { parseScaledDecimal } from '@restaurant/business-logic';
import type { RowDataPacket } from 'mysql2/promise';
import {
  applyMovement,
  decimal,
  find,
  insert,
  integer,
  issue,
  location,
  nullable,
  records,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';

async function locations(ctx: MaterializationContext, p: Data) {
  const source = await location(ctx, p.sourceLocationId, p.sourceBranchId);
  const destination = await location(ctx, p.destinationLocationId, p.destinationBranchId);
  if (source.id === destination.id)
    issue('permanent', 'TRANSFER_LOCATION', 'Source and destination must differ.');
  return { source, destination };
}
async function transfer(ctx: MaterializationContext, p: Data) {
  const row = await find(ctx, 'stock_transfers', str(p.transferId), true);
  if (!row) return issue('pending', 'TRANSFER_MISSING', 'The transfer has not arrived.');
  if (
    row.source_location_id !== p.sourceLocationId ||
    row.destination_location_id !== p.destinationLocationId ||
    row.transfer_number !== p.transferNumber
  )
    issue('conflict', 'TRANSFER_IDENTITY', 'The transfer locations or number differ.');
  return row;
}
async function item(
  ctx: MaterializationContext,
  id: unknown,
  transferId: string,
  ingredient: unknown,
) {
  const row = await reference(ctx, 'stock_transfer_items', id);
  if (row.stock_transfer_id !== transferId || row.ingredient_id !== ingredient)
    issue('conflict', 'TRANSFER_LINE', 'The transfer line differs.');
  return row;
}
export async function materializeTransfer(ctx: MaterializationContext, p: Data): Promise<boolean> {
  const t = ctx.eventType;
  if (!t.startsWith('transfer.')) return false;
  if (t === 'transfer.created') {
    await locations(ctx, p);
    const id = str(p.transferId),
      transit = str(p.transitLocationId),
      at = timestamp(p.occurredAt);
    const existing = await find(ctx, 'stock_locations', transit, true);
    if (existing) issue('conflict', 'TRANSIT_EXISTS', 'The transit location already exists.');
    // SQLite creates one transit location for each transfer using these same values.
    await insert(ctx, 'stock_locations', {
      id: transit,
      organization_id: ctx.organizationId,
      branch_id: null,
      code: 'TRANSIT-' + id.slice(0, 8),
      name: 'In transit ' + str(p.transferNumber),
      location_type: 'transit',
      status: 'active',
      created_at: at,
      updated_at: at,
    });
    await insert(ctx, 'stock_transfers', {
      id,
      organization_id: ctx.organizationId,
      source_location_id: str(p.sourceLocationId),
      destination_location_id: str(p.destinationLocationId),
      transit_location_id: transit,
      transfer_number: str(p.transferNumber),
      status: str(p.status),
      created_by: str(p.createdBy),
      device_id: ctx.deviceId,
      notes: nullable(p.notes),
      idempotency_key: ctx.eventId,
      created_at: at,
      updated_at: at,
    });
    for (const x of records(p.lines)) {
      const ingredient = await reference(ctx, 'ingredients', x.ingredientId);
      if (ingredient.base_unit_id !== x.baseUnitId)
        issue('conflict', 'UNIT_MISMATCH', 'The transfer unit differs.');
      await insert(ctx, 'stock_transfer_items', {
        id: str(x.transferItemId),
        organization_id: ctx.organizationId,
        stock_transfer_id: id,
        ingredient_id: str(x.ingredientId),
        shipped_quantity: decimal(x.requestedQuantityScaled),
        source_cost_paisa: '0',
        created_at: at,
        updated_at: at,
      });
    }
    return true;
  }
  const row = await transfer(ctx, p),
    id = String(row.id);
  await locations(ctx, p);
  if (p.transitLocationId != null && p.transitLocationId !== row.transit_location_id)
    issue('conflict', 'TRANSIT_IDENTITY', 'The transit location differs.');
  if (['transfer.submitted', 'transfer.approved', 'transfer.cancelled'].includes(t)) {
    if (row.status !== p.previousStatus)
      issue('conflict', 'TRANSFER_STATE', 'The transfer state differs.');
    if (t === 'transfer.cancelled' && row.shipped_at)
      issue('conflict', 'TRANSFER_DISPATCHED', 'A dispatched transfer cannot be cancelled.');
    const at = timestamp(p.occurredAt);
    await update(ctx, 'stock_transfers', id, {
      status: str(p.status),
      updated_at: at,
      ...(t === 'transfer.submitted' ? { submitted_at: at } : {}),
      ...(t === 'transfer.approved' ? { approved_by: str(p.changedBy) } : {}),
    });
    return true;
  }
  if (t === 'transfer.dispatched') {
    if (row.status !== 'approved' || row.shipped_at)
      issue('conflict', 'TRANSFER_STATE', 'The transfer is not ready for dispatch.');
    if (ctx.branchId !== p.sourceBranchId && p.sourceBranchId != null)
      issue('conflict', 'DISPATCH_SCOPE', 'Dispatch must originate at the source.');
    const at = timestamp(p.dispatchedAt),
      lines = records(p.lines),
      moves = records(p.movementReferences);
    for (const line of lines) {
      const it = await item(ctx, line.transferItemId, id, line.ingredientId);
      const qty = integer(line.dispatchedQuantityScaled),
        cost = integer(line.sourceCostScaled);
      if (
        parseScaledDecimal(String(it.shipped_quantity)) !== qty ||
        integer(line.inTransitQuantityScaled) !== qty
      )
        issue(
          'conflict',
          'DISPATCH_QUANTITY',
          'The dispatched quantity differs from the transfer.',
        );
      const matching = moves.filter((m) => m.ingredientId === line.ingredientId);
      const out = matching.find(
        (m) =>
          m.locationId === row.source_location_id && integer(m.quantityDeltaScaled, true) === -qty,
      );
      const into = matching.find(
        (m) =>
          m.locationId === row.transit_location_id && integer(m.quantityDeltaScaled, true) === qty,
      );
      if (
        !out ||
        !into ||
        matching.length !== 2 ||
        matching.some((m) => integer(m.unitCostScaled) !== cost || m.sourceId !== id)
      )
        issue('permanent', 'DISPATCH_MOVEMENTS', 'The dispatch ledger is incomplete.');
      await update(ctx, 'stock_transfer_items', String(it.id), {
        source_cost_paisa: decimal(line.sourceCostScaled),
        updated_at: at,
      });
      await applyMovement(ctx, {
        id: str(out.movementId),
        locationId: String(row.source_location_id),
        ingredientId: str(line.ingredientId),
        delta: -qty,
        cost,
        sourceType: 'transfer_dispatch',
        sourceId: id,
        at: timestamp(out.occurredAt),
        expectedBefore: integer(line.sourceQuantityBeforeScaled),
        expectedAfter: integer(line.sourceQuantityAfterScaled),
      });
      await applyMovement(ctx, {
        id: str(into.movementId),
        locationId: String(row.transit_location_id),
        ingredientId: str(line.ingredientId),
        delta: qty,
        cost,
        sourceType: 'transfer_dispatch',
        sourceId: id,
        at: timestamp(into.occurredAt),
        valueDelta: integer(line.dispatchedValueMinor),
        expectedWac: cost,
        expectedValue: integer(line.inTransitValueMinor),
      });
    }
    if (moves.length !== lines.length * 2)
      issue('permanent', 'DISPATCH_MOVEMENTS', 'Unexpected dispatch movements.');
    await update(ctx, 'stock_transfers', id, {
      status: str(p.status),
      shipped_at: at,
      dispatched_by: str(p.dispatchedBy),
      updated_at: at,
    });
    return true;
  }
  if (t === 'transfer.receipt.created') {
    if (
      !['in_transit', 'dispatched', 'partially_received', 'discrepancy_review'].includes(
        String(row.status),
      )
    )
      issue('conflict', 'TRANSFER_STATE', 'The transfer cannot receive stock.');
    if (ctx.branchId !== p.destinationBranchId && p.destinationBranchId != null)
      issue('conflict', 'RECEIPT_SCOPE', 'Receipt must originate at the destination.');
    const at = timestamp(p.receivedAt),
      receiptId = str(p.receiptId),
      moves = records(p.movementReferences);
    await insert(ctx, 'stock_transfer_receipts', {
      id: receiptId,
      organization_id: ctx.organizationId,
      stock_transfer_id: id,
      receipt_number: str(p.receiptNumber),
      received_at: at,
      received_by: str(p.receivedBy),
      created_at: at,
      updated_at: at,
    });
    let expectedMoves = 0;
    for (const line of records(p.lines)) {
      const it = await item(ctx, line.transferItemId, id, line.ingredientId);
      const usable = integer(line.usableQuantityScaled),
        damaged = integer(line.damagedQuantityScaled),
        missing = integer(line.missingQuantityScaled);
      const accounted = usable + damaged + missing,
        cost = integer(line.sourceCostScaled);
      if (
        accounted !== integer(line.accountedQuantityScaled) ||
        parseScaledDecimal(String(it.source_cost_paisa)) !== cost
      )
        issue('conflict', 'RECEIPT_COST', 'The receipt quantity or dispatch cost differs.');
      const [prior] = await ctx.connection.query<RowDataPacket[]>(
        'SELECT (SELECT COALESCE(SUM(received_quantity+missing_quantity),0) FROM stock_transfer_receipt_items WHERE organization_id=? AND stock_transfer_item_id=?) + (SELECT COALESCE(SUM(missing_quantity),0) FROM stock_transfer_receipt_missing_items WHERE organization_id=? AND stock_transfer_item_id=?) total',
        [ctx.organizationId, it.id, ctx.organizationId, it.id],
      );
      if (
        parseScaledDecimal(String(prior[0]?.total ?? '0')) + accounted >
        parseScaledDecimal(String(it.shipped_quantity))
      )
        issue('conflict', 'OVER_RECEIPT', 'The receipt exceeds the dispatched quantity.');
      if (usable + damaged > 0n)
        await insert(ctx, 'stock_transfer_receipt_items', {
          id: str(line.receiptItemId),
          organization_id: ctx.organizationId,
          stock_transfer_receipt_id: receiptId,
          stock_transfer_item_id: String(it.id),
          received_quantity: decimal(line.physicallyReceivedQuantityScaled),
          inventory_value_minor: integer(line.inventoryValueMinor).toString(),
          damaged_quantity: decimal(line.damagedQuantityScaled),
          missing_quantity: decimal(line.missingQuantityScaled),
          notes: nullable(line.notes),
          discrepancy_reason: nullable(line.discrepancyReason),
          created_at: at,
          updated_at: at,
        });
      else if (missing > 0n)
        await insert(ctx, 'stock_transfer_receipt_missing_items', {
          id: str(line.receiptItemId),
          organization_id: ctx.organizationId,
          stock_transfer_receipt_id: receiptId,
          stock_transfer_item_id: String(it.id),
          missing_quantity: decimal(line.missingQuantityScaled),
          notes: nullable(line.notes),
          discrepancy_reason: nullable(line.discrepancyReason),
          created_at: at,
        });
      const matching = moves.filter((m) => m.ingredientId === line.ingredientId);
      const out = matching.find(
        (m) =>
          m.locationId === row.transit_location_id &&
          integer(m.quantityDeltaScaled, true) === -accounted,
      );
      const into = matching.find(
        (m) =>
          m.locationId === row.destination_location_id &&
          integer(m.quantityDeltaScaled, true) === usable,
      );
      if (
        !out ||
        (usable > 0n && !into) ||
        matching.some((m) => integer(m.unitCostScaled) !== cost || m.sourceId !== id)
      )
        issue('permanent', 'RECEIPT_MOVEMENTS', 'The receipt ledger is incomplete.');
      expectedMoves += usable > 0n ? 2 : 1;
      await applyMovement(ctx, {
        id: str(out.movementId),
        locationId: String(row.transit_location_id),
        ingredientId: str(line.ingredientId),
        delta: -accounted,
        cost,
        sourceType: 'transfer_receipt',
        sourceId: id,
        at: timestamp(out.occurredAt),
      });
      if (into)
        await applyMovement(ctx, {
          id: str(into.movementId),
          locationId: String(row.destination_location_id),
          ingredientId: str(line.ingredientId),
          delta: usable,
          cost,
          sourceType: 'transfer_receipt',
          sourceId: id,
          at: timestamp(into.occurredAt),
          expectedBefore: integer(line.destinationQuantityBeforeScaled),
          expectedAfter: integer(line.destinationQuantityAfterScaled),
          expectedWac: integer(line.destinationWacAfterScaled),
          expectedValue: integer(line.destinationInventoryValueAfterMinor),
        });
    }
    if (moves.length !== expectedMoves)
      issue('permanent', 'RECEIPT_MOVEMENTS', 'Unexpected receipt movements.');
    for (const d of records(p.discrepancies)) {
      await item(
        ctx,
        d.transferItemId,
        id,
        records(p.lines).find((x) => x.transferItemId === d.transferItemId)?.ingredientId,
      );
      await insert(ctx, 'stock_transfer_discrepancies', {
        id: str(d.id),
        organization_id: ctx.organizationId,
        stock_transfer_id: id,
        stock_transfer_item_id: str(d.transferItemId),
        stock_transfer_receipt_id: receiptId,
        discrepancy_type: str(d.discrepancyType),
        quantity: decimal(d.quantityScaled),
        estimated_cost_minor: integer(d.estimatedCostMinor).toString(),
        notes: nullable(d.notes),
        evidence_reference: nullable(d.evidenceReference),
        status: str(d.status),
        reported_by: str(d.reportedBy),
        reported_at: timestamp(d.reportedAt),
        created_at: at,
        updated_at: at,
      });
    }
    await update(ctx, 'stock_transfers', id, {
      status: str(p.resultingStatus),
      received_by: str(p.receivedBy),
      completed_at: p.isFinalReceipt ? at : null,
      updated_at: at,
    });
    return true;
  }
  if (t === 'transfer.discrepancy.resolved') {
    if (!Array.isArray(p.correctionMovementIds) || p.correctionMovementIds.length)
      issue('conflict', 'CORRECTION_REQUIRED', 'Corrections require their actual movement events.');
    const discrepancy = await reference(ctx, 'stock_transfer_discrepancies', p.discrepancyId);
    if (
      discrepancy.stock_transfer_id !== id ||
      discrepancy.stock_transfer_item_id !== p.transferItemId ||
      discrepancy.status !== 'open'
    )
      issue('conflict', 'DISCREPANCY_STATE', 'The discrepancy differs or was already resolved.');
    const at = timestamp(p.resolvedAt);
    await update(ctx, 'stock_transfer_discrepancies', String(discrepancy.id), {
      status: 'resolved',
      resolution_notes: str(p.resolutionNotes),
      resolved_by: str(p.resolvedBy),
      resolved_at: at,
      updated_at: at,
    });
    await update(ctx, 'stock_transfers', id, { status: str(p.status), updated_at: at });
    return true;
  }
  return false;
}
