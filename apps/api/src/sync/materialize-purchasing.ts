import { formatScaledDecimal, parseScaledDecimal } from '@restaurant/business-logic';
import type { RowDataPacket } from 'mysql2/promise';
import {
  applyMovement,
  committedInventory,
  decimal,
  find,
  insert,
  integer,
  issue,
  nullable,
  records,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';
import { branchLocation } from './materialize-inventory.js';

async function supplier(ctx: MaterializationContext, id: unknown) {
  await reference(ctx, 'suppliers', id);
}
async function unit(
  ctx: MaterializationContext,
  ingredientId: unknown,
  baseUnitId: unknown,
  purchaseUnitId: unknown,
) {
  const i = await reference(ctx, 'ingredients', ingredientId);
  if (i.base_unit_id !== baseUnitId)
    issue('conflict', 'UNIT_MISMATCH', 'The ingredient base unit differs.');
  if (purchaseUnitId != null) await reference(ctx, 'units', purchaseUnitId);
}
export async function materializePurchasing(
  ctx: MaterializationContext,
  p: Data,
): Promise<boolean> {
  const t = ctx.eventType;
  if (
    ![
      'purchase_order.created',
      'purchase_order.approved',
      'purchase.received',
      'supplier_payment.created',
      'supplier_return.finalized',
    ].includes(t)
  )
    return false;
  if (t === 'purchase_order.created') {
    await supplier(ctx, p.supplierId);
    await branchLocation(ctx, p.stockLocationId);
    const at = timestamp(p.occurredAt),
      id = str(p.purchaseOrderId);
    await insert(ctx, 'purchase_orders', {
      id,
      organization_id: ctx.organizationId,
      supplier_id: str(p.supplierId),
      destination_location_id: str(p.stockLocationId),
      order_number: str(p.orderNumber),
      status: 'draft',
      ordered_at: at,
      expected_at: p.expectedAt == null ? null : timestamp(p.expectedAt),
      notes: nullable(p.notes),
      currency_code: str(p.currencyCode),
      created_by: str(p.createdBy),
      device_id: ctx.deviceId,
      created_at: at,
      updated_at: at,
    });
    for (const line of records(p.lines)) {
      await unit(ctx, line.ingredientId, line.baseUnitId, line.purchaseUnitId);
      await insert(ctx, 'purchase_order_items', {
        id: str(line.id),
        organization_id: ctx.organizationId,
        purchase_order_id: id,
        ingredient_id: str(line.ingredientId),
        quantity: decimal(line.orderedQuantityScaled),
        purchase_quantity: decimal(line.purchaseQuantityScaled),
        purchase_unit_id: nullable(line.purchaseUnitId),
        base_unit_id: str(line.baseUnitId),
        conversion_factor: decimal(line.conversionFactorScaled),
        unit_cost_paisa: decimal(line.unitCostScaled),
        created_at: at,
        updated_at: at,
      });
    }
    return true;
  }
  if (t === 'purchase_order.approved') {
    const id = str(p.purchaseOrderId),
      po = await find(ctx, 'purchase_orders', id, true);
    if (!po) issue('pending', 'ORDER_MISSING', 'The purchase order has not arrived.');
    if (
      po.status !== 'draft' ||
      po.supplier_id !== p.supplierId ||
      po.destination_location_id !== p.stockLocationId
    )
      issue('conflict', 'PURCHASE_STATE', 'The purchase order state differs.');
    await branchLocation(ctx, p.stockLocationId);
    await update(ctx, 'purchase_orders', id, {
      status: 'approved',
      approved_by: str(p.approvedBy),
      updated_at: timestamp(p.occurredAt),
    });
    return true;
  }
  if (t === 'purchase.received') {
    await supplier(ctx, p.supplierId);
    await branchLocation(ctx, p.stockLocationId);
    const id = str(p.receiptId),
      at = timestamp(p.receiptAt);
    if (id !== p.sourceTransactionId)
      issue('permanent', 'RECEIPT_ID', 'The receipt identity differs.');
    let po: Awaited<ReturnType<typeof find>>;
    if (p.purchaseOrderId != null) {
      po = await find(ctx, 'purchase_orders', str(p.purchaseOrderId), true);
      if (!po) issue('pending', 'ORDER_MISSING', 'The purchase order has not arrived.');
      if (
        !['approved', 'partially_received'].includes(String(po.status)) ||
        po.supplier_id !== p.supplierId ||
        po.destination_location_id !== p.stockLocationId
      )
        issue('conflict', 'PURCHASE_STATE', 'The purchase order cannot receive this invoice.');
    }
    await insert(ctx, 'purchase_invoices', {
      id,
      organization_id: ctx.organizationId,
      supplier_id: str(p.supplierId),
      destination_location_id: str(p.stockLocationId),
      invoice_number: str(p.invoiceNumber),
      total_minor: integer(p.totalMinor).toString(),
      status: 'received',
      invoiced_at: at,
      created_at: at,
      updated_at: at,
      purchase_order_id: nullable(p.purchaseOrderId),
      discount_minor: integer(p.discountMinor).toString(),
      tax_minor: integer(p.taxMinor).toString(),
      charges_minor: integer(p.additionalChargesMinor).toString(),
      created_by: ctx.actorId,
      device_id: ctx.deviceId,
      currency_code: str(p.currencyCode),
    });
    const seen = new Set<string>();
    for (const line of records(p.lines)) {
      await unit(ctx, line.ingredientId, line.baseUnitId, line.purchaseUnitId);
      const ingredient = str(line.ingredientId);
      if (seen.has(ingredient))
        issue('conflict', 'AMBIGUOUS_RECEIPT', 'Repeated ingredient lines need separate review.');
      seen.add(ingredient);
      const qty = integer(line.receivedQuantityScaled);
      if (
        qty !== integer(line.movementQuantityDeltaScaled, true) ||
        integer(line.unitCostScaled) !== integer(line.movementUnitCostScaled)
      )
        issue('permanent', 'RECEIPT_MOVEMENT', 'Receipt and movement quantities or costs differ.');
      if (po) {
        const [matches] = await ctx.connection.query<RowDataPacket[]>(
          'SELECT * FROM purchase_order_items WHERE organization_id=? AND purchase_order_id=? AND ingredient_id=? FOR UPDATE',
          [ctx.organizationId, po.id, ingredient],
        );
        if (matches.length !== 1)
          issue('conflict', 'PURCHASE_LINE', 'The purchase order line is ambiguous or missing.');
        const item = matches[0]!;
        const received = parseScaledDecimal(String(item.received_quantity)) + qty;
        if (received > parseScaledDecimal(String(item.quantity)))
          issue('conflict', 'OVER_RECEIPT', 'The receipt exceeds the ordered quantity.');
        await update(ctx, 'purchase_order_items', String(item.id), {
          received_quantity: formatScaledDecimal(received),
          updated_at: at,
        });
      }
      await insert(ctx, 'purchase_invoice_items', {
        id: str(line.id),
        organization_id: ctx.organizationId,
        purchase_invoice_id: id,
        ingredient_id: ingredient,
        quantity: decimal(line.receivedQuantityScaled),
        unit_cost_paisa: decimal(line.unitCostScaled),
        line_total_minor: integer(line.landedCostMinor).toString(),
        purchase_quantity: decimal(line.purchaseQuantityScaled),
        purchase_unit_id: nullable(line.purchaseUnitId),
        conversion_factor: decimal(line.conversionFactorScaled),
        base_unit_id: str(line.baseUnitId),
        purchase_unit_price_minor:
          line.purchaseUnitPriceMinor == null
            ? null
            : integer(line.purchaseUnitPriceMinor).toString(),
        line_discount_minor:
          line.lineDiscountMinor == null ? null : integer(line.lineDiscountMinor).toString(),
        net_line_minor: line.netLineMinor == null ? null : integer(line.netLineMinor).toString(),
        movement_id: str(line.movementId),
        created_at: at,
        updated_at: at,
      });
      await applyMovement(ctx, {
        id: str(line.movementId),
        locationId: str(p.stockLocationId),
        ingredientId: ingredient,
        delta: qty,
        cost: integer(line.movementUnitCostScaled),
        sourceType: 'purchase_receipt',
        sourceId: id,
        at,
        valueDelta: integer(line.landedCostMinor),
        ...committedInventory(p, str(line.movementId), str(p.stockLocationId), ingredient, qty),
      });
    }
    if (po) {
      const [remaining] = await ctx.connection.query<RowDataPacket[]>(
        'SELECT id FROM purchase_order_items WHERE organization_id=? AND purchase_order_id=? AND received_quantity<quantity LIMIT 1',
        [ctx.organizationId, po.id],
      );
      await update(ctx, 'purchase_orders', String(po.id), {
        status: remaining.length ? 'partially_received' : 'received',
        updated_at: at,
      });
    }
    return true;
  }
  if (t === 'supplier_payment.created') {
    await supplier(ctx, p.supplierId);
    const at = timestamp(p.paidAt),
      id = str(p.paymentId);
    const allocations = records(p.allocations);
    for (const a of allocations) {
      const invoice = await reference(ctx, 'purchase_invoices', a.purchaseInvoiceId);
      if (invoice.supplier_id !== p.supplierId)
        issue('conflict', 'SUPPLIER_MISMATCH', 'The invoice belongs to another supplier.');
      await branchLocation(ctx, invoice.destination_location_id);
    }
    if (p.purchaseInvoiceId != null) {
      const invoice = await reference(ctx, 'purchase_invoices', p.purchaseInvoiceId);
      if (invoice.supplier_id !== p.supplierId)
        issue('conflict', 'SUPPLIER_MISMATCH', 'The invoice belongs to another supplier.');
      await branchLocation(ctx, invoice.destination_location_id);
    }
    await insert(ctx, 'supplier_payments', {
      id,
      organization_id: ctx.organizationId,
      supplier_id: str(p.supplierId),
      purchase_invoice_id: nullable(p.purchaseInvoiceId),
      amount_minor: integer(p.amountMinor).toString(),
      currency_code: str(p.currencyCode),
      method: str(p.method),
      paid_at: at,
      reference: nullable(p.reference),
      notes: nullable(p.notes),
      created_at: at,
      updated_at: at,
    });
    for (const a of allocations)
      await insert(ctx, 'supplier_payment_allocations', {
        payment_id: id,
        organization_id: ctx.organizationId,
        purchase_invoice_id: str(a.purchaseInvoiceId),
        amount_minor: integer(a.amountMinor).toString(),
      });
    return true;
  }
  await supplier(ctx, p.supplierId);
  await branchLocation(ctx, p.stockLocationId);
  const invoice = await reference(ctx, 'purchase_invoices', p.purchaseInvoiceId);
  if (invoice.supplier_id !== p.supplierId || invoice.destination_location_id !== p.stockLocationId)
    issue('conflict', 'RETURN_SCOPE', 'The original invoice differs from the return.');
  const at = timestamp(p.occurredAt),
    id = str(p.returnId);
  await insert(ctx, 'supplier_returns', {
    id,
    organization_id: ctx.organizationId,
    supplier_id: str(p.supplierId),
    source_location_id: str(p.stockLocationId),
    return_number: str(p.returnNumber),
    status: 'finalized',
    returned_at: at,
    purchase_invoice_id: str(p.purchaseInvoiceId),
    purchase_order_id: nullable(p.purchaseOrderId),
    currency_code: str(p.currencyCode),
    reason: str(p.reason),
    notes: nullable(p.notes),
    credit_minor: integer(p.creditMinor).toString(),
    created_by: str(p.createdBy),
    created_at: at,
    updated_at: at,
  });
  for (const line of records(p.lines)) {
    await unit(ctx, line.ingredientId, line.baseUnitId, line.purchaseUnitId);
    const [original] = await ctx.connection.query<RowDataPacket[]>(
      'SELECT * FROM purchase_invoice_items WHERE organization_id=? AND id=? AND purchase_invoice_id=? FOR UPDATE',
      [ctx.organizationId, str(line.purchaseInvoiceItemId), str(p.purchaseInvoiceId)],
    );
    if (!original[0] || original[0].ingredient_id !== line.ingredientId)
      issue('conflict', 'RETURN_LINE', 'The original receipt line differs.');
    const [prior] = await ctx.connection.query<RowDataPacket[]>(
      'SELECT COALESCE(SUM(quantity),0) returned FROM supplier_return_items WHERE organization_id=? AND purchase_invoice_item_id=?',
      [ctx.organizationId, str(line.purchaseInvoiceItemId)],
    );
    if (
      BigInt(0) > integer(line.returnedQuantityScaled) ||
      parseScaledDecimal(String(prior[0]?.returned ?? '0')) + integer(line.returnedQuantityScaled) >
        parseScaledDecimal(String(original[0].quantity))
    )
      issue('conflict', 'OVER_RETURN', 'The return exceeds the original received quantity.');
    await insert(ctx, 'supplier_return_items', {
      id: str(line.id),
      organization_id: ctx.organizationId,
      supplier_return_id: id,
      ingredient_id: str(line.ingredientId),
      quantity: decimal(line.returnedQuantityScaled),
      unit_cost_paisa: decimal(line.movementUnitCostScaled),
      historical_unit_cost_paisa: decimal(line.historicalUnitCostScaled),
      purchase_invoice_item_id: str(line.purchaseInvoiceItemId),
      purchase_unit_id: nullable(line.purchaseUnitId),
      purchase_quantity: decimal(line.purchaseQuantityScaled),
      source_cost_minor: integer(line.lineCreditMinor).toString(),
      source_line_discount_minor:
        line.sourceLineDiscountMinor == null
          ? null
          : integer(line.sourceLineDiscountMinor).toString(),
      source_landed_cost_minor: integer(line.sourceLandedCostMinor).toString(),
      line_credit_minor: integer(line.lineCreditMinor).toString(),
      movement_id: str(line.movementId),
      created_at: at,
      updated_at: at,
    });
    const retDelta = integer(line.movementQuantityDeltaScaled, true);
    const retValAfter = integer(line.inventoryValueAfterMinor);
    const retQtyAfter = integer(line.quantityAfterScaled);
    const retValChange = integer(line.inventoryValueChangeMinor, true);
    const [curCost] = await ctx.connection.query<RowDataPacket[]>(
      'SELECT average_cost_paisa FROM inventory_costs WHERE organization_id=? AND location_id=? AND ingredient_id=?',
      [ctx.organizationId, str(p.stockLocationId), str(line.ingredientId)],
    );
    const curWac = curCost[0] ? parseScaledDecimal(String(curCost[0].average_cost_paisa)) : 0n;
    const expectedAtWac = (-retDelta * curWac + 500_000_000_000n) / 1_000_000_000_000n;
    const expectedWac =
      retQtyAfter === 0n
        ? 0n
        : -retValChange !== expectedAtWac
          ? (retValAfter * 1_000_000_000_000n + retQtyAfter / 2n) / retQtyAfter
          : undefined;
    await applyMovement(ctx, {
      id: str(line.movementId),
      locationId: str(p.stockLocationId),
      ingredientId: str(line.ingredientId),
      delta: retDelta,
      cost: integer(line.movementUnitCostScaled),
      sourceType: 'supplier_return',
      sourceId: id,
      at,
      expectedBefore: integer(line.quantityBeforeScaled),
      expectedAfter: retQtyAfter,
      ...(expectedWac !== undefined ? { expectedWac } : {}),
      expectedValue: retValAfter,
      valueDelta: retValChange,
    });
  }
  return true;
}
