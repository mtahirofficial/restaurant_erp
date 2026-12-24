import type { RowDataPacket } from 'mysql2/promise';
import { parseScaledDecimal } from '@restaurant/business-logic';
import { createRecordId } from '../db/ids.js';
import {
  applyMovement,
  committedInventory,
  decimal,
  find,
  insert,
  integer,
  issue,
  nullable,
  record,
  records,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';
import { branchLocation } from './materialize-inventory.js';

async function orderRow(ctx: MaterializationContext, id: unknown) {
  const row = await find(ctx, 'orders', str(id), true);
  if (!row) return issue('pending', 'ORDER_MISSING', 'The order has not arrived.');
  if (row.branch_id !== ctx.branchId)
    issue('conflict', 'ORDER_SCOPE', 'The order belongs to another branch.');
  return row;
}
async function itemRows(
  ctx: MaterializationContext,
  id: string,
  items: Data[],
  at: Date,
  existing: boolean,
) {
  if (existing) {
    const [old] = await ctx.connection.query<RowDataPacket[]>(
      'SELECT id FROM order_items WHERE organization_id=? AND order_id=? FOR UPDATE',
      [ctx.organizationId, id],
    );
    const incoming = new Set(items.map((x) => str(x.id)));
    for (const item of old)
      if (!incoming.has(String(item.id))) {
        const [prints] = await ctx.connection.query<RowDataPacket[]>(
          'SELECT id FROM kitchen_print_jobs WHERE organization_id=? AND order_item_id=? LIMIT 1',
          [ctx.organizationId, item.id],
        );
        if (prints.length)
          issue('conflict', 'PRINTED_DRAFT_ITEM', 'A removed draft item has print history.');
        await ctx.connection.query(
          'DELETE FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
          [ctx.organizationId, item.id],
        );
        await ctx.connection.query(
          'DELETE FROM order_items WHERE organization_id=? AND order_id=? AND id=?',
          [ctx.organizationId, id, item.id],
        );
      }
  }
  for (const item of items) {
    await reference(ctx, 'product_variants', item.productVariantId);
    const itemId = str(item.id),
      prior = await find(ctx, 'order_items', itemId, true);
    if (prior && (!existing || prior.order_id !== id))
      issue('conflict', 'ORDER_ITEM_ID', 'An order item identity is already in use.');
    const values = {
      product_variant_id: str(item.productVariantId),
      sku_snapshot: nullable(item.skuSnapshot),
      product_name_snapshot: str(item.productNameSnapshot),
      variant_name_snapshot: str(item.variantNameSnapshot),
      quantity: integer(item.quantity).toString(),
      unit_price_minor: integer(item.unitPriceMinor).toString(),
      line_total_minor: integer(item.lineTotalMinor).toString(),
      line_discount_minor: integer(item.discountMinor ?? 0).toString(),
      tax_minor: integer(item.taxMinor ?? 0).toString(),
      tax_rate_basis_points: integer(item.taxRateBasisPoints ?? 0).toString(),
      tax_rate_name_snapshot: nullable(item.taxRateNameSnapshot),
      notes: nullable(item.notes),
      updated_at: at,
    };
    if (prior) {
      await update(ctx, 'order_items', itemId, values);
      await ctx.connection.query(
        'DELETE FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
        [ctx.organizationId, itemId],
      );
    } else
      await insert(ctx, 'order_items', {
        id: itemId,
        organization_id: ctx.organizationId,
        order_id: id,
        created_at: at,
        ...values,
      });
    for (const m of records(item.modifiers ?? []))
      await insert(ctx, 'order_item_modifiers', {
        id: str(m.id),
        organization_id: ctx.organizationId,
        order_item_id: itemId,
        name_snapshot: str(m.nameSnapshot),
        price_delta_minor: integer(m.priceDeltaMinor, true).toString(),
        created_at: at,
        updated_at: at,
      });
  }
}
export async function materializeSale(ctx: MaterializationContext, p: Data): Promise<boolean> {
  const t = ctx.eventType;
  if (
    ![
      'order.draft.saved',
      'order.finalized',
      'order.completed',
      'order.voided',
      'invoice.issued',
    ].includes(t)
  )
    return false;
  if (t === 'invoice.issued') {
    const order = await orderRow(ctx, p.sourceTransactionId);
    if (
      !['finalized', 'completed', 'voided'].includes(String(order.status)) ||
      String(order.total_minor) !== String(p.totalMinor)
    )
      issue('conflict', 'INVOICE_ORDER', 'Invoice totals or order status differ.');
    const snapshot = record(p.order);
    if (snapshot.id !== order.id)
      issue('permanent', 'INVOICE_ID', 'Invoice order identity differs.');
    // The desktop contract contains order and financial snapshots, but older
    // events do not capture branding or a table label. Keep those unknown.
    const items = records(p.items).map((item) => ({
      ...item,
      productName: str(item.productNameSnapshot),
      variantName: str(item.variantNameSnapshot),
      sku: nullable(item.skuSnapshot),
      taxRateName: nullable(item.taxRateNameSnapshot),
    }));
    const payments = records(p.payments);
    const paid = payments
      .filter((payment) => payment.status === 'paid')
      .reduce((sum, payment) => sum + integer(payment.amountMinor), 0n);
    const change = payments.reduce((sum, payment) => sum + integer(payment.changeMinor), 0n);
    const total = integer(p.totalMinor);
    const invoiceSnapshot = {
      ...snapshot,
      organizationId: ctx.organizationId,
      branchId: ctx.branchId,
      orderId: String(order.id),
      invoiceNumber: str(p.invoiceNumber),
      issuedAt: str(p.issuedAt),
      items,
      payments,
      restaurantName: null,
      branchName: null,
      branchAddress: null,
      branchPhone: null,
      cashierName: null,
      tableCode: null,
      footer: null,
      customer: {
        name: nullable(snapshot.customerNameSnapshot),
        phone: nullable(snapshot.customerPhoneSnapshot),
      },
      paidMinor: paid.toString(),
      outstandingMinor: (total > paid ? total - paid : 0n).toString(),
      changeMinor: change.toString(),
      paperWidthMm: 80,
    };
    await insert(ctx, 'customer_invoices', {
      id: str(p.invoiceId),
      organization_id: ctx.organizationId,
      branch_id: ctx.branchId,
      order_id: String(order.id),
      invoice_number: str(p.invoiceNumber),
      total_minor: integer(p.totalMinor).toString(),
      issued_at: timestamp(p.issuedAt),
      invoice_snapshot: JSON.stringify(invoiceSnapshot),
      created_at: timestamp(p.issuedAt),
      updated_at: timestamp(p.issuedAt),
    });
    return true;
  }
  if (t === 'order.completed') {
    const order = await orderRow(ctx, p.orderId);
    if (order.status !== 'finalized')
      issue('conflict', 'ORDER_STATE', 'The order is not finalized.');
    await update(ctx, 'orders', String(order.id), {
      status: 'completed',
      updated_at: timestamp(p.occurredAt),
    });
    return true;
  }
  if (t === 'order.voided') {
    const order = await orderRow(ctx, p.sourceTransactionId);
    if (!['finalized', 'completed'].includes(String(order.status)))
      issue('conflict', 'ORDER_STATE', 'The order cannot be voided.');
    const invoice = await reference(ctx, 'customer_invoices', p.invoiceId);
    if (invoice.order_id !== order.id)
      issue('conflict', 'INVOICE_ORDER', 'The invoice belongs to another order.');
    const at = timestamp(p.voidedAt);
    const refunds = records(p.refunds);
    const [paidPayments] = await ctx.connection.query<RowDataPacket[]>(
      'SELECT id,amount_minor,method FROM order_payments WHERE organization_id=? AND order_id=? AND status=? FOR UPDATE',
      [ctx.organizationId, order.id, 'paid'],
    );
    if (
      refunds.length !== paidPayments.length ||
      new Set(refunds.map((refund) => refund.paymentId)).size !== refunds.length ||
      refunds.some((refund) => {
        const paid = paidPayments.find((payment) => payment.id === refund.paymentId);
        return (
          !paid ||
          String(paid.amount_minor) !== String(refund.amountMinor) ||
          paid.method !== refund.method
        );
      })
    )
      issue('conflict', 'REFUND_TOTAL', 'The refunds do not match the original paid amounts.');
    for (const refund of refunds) {
      const payment = await reference(ctx, 'order_payments', refund.paymentId);
      if (payment.order_id !== order.id)
        issue('conflict', 'REFUND_PAYMENT', 'The payment belongs to another order.');
      await insert(ctx, 'order_refunds', {
        id: str(refund.id),
        organization_id: ctx.organizationId,
        order_id: String(order.id),
        payment_id: str(refund.paymentId),
        amount_minor: integer(refund.amountMinor).toString(),
        method: str(refund.method),
        refunded_at: timestamp(refund.refundedAt),
        created_at: at,
        updated_at: at,
      });
      await update(ctx, 'order_payments', str(refund.paymentId), {
        status: 'refunded',
        updated_at: at,
      });
    }
    const reversals = records(p.reversalMovements);
    const [saleMovements] = await ctx.connection.query<RowDataPacket[]>(
      "SELECT id FROM stock_movements WHERE organization_id=? AND source_type='sale' AND source_id=? FOR UPDATE",
      [ctx.organizationId, order.id],
    );
    if (
      reversals.length !== saleMovements.length ||
      new Set(reversals.map((movement) => movement.reversalOfId)).size !== reversals.length ||
      reversals.some((movement) => !saleMovements.some((sale) => sale.id === movement.reversalOfId))
    )
      issue(
        'conflict',
        'REVERSAL_SET',
        'The reversal set differs from the original sale movements.',
      );
    for (const m of reversals) {
      const original = await reference(ctx, 'stock_movements', m.reversalOfId);
      if (
        original.source_id !== order.id ||
        original.location_id !== m.stockLocationId ||
        original.ingredient_id !== m.ingredientId ||
        m.sourceType !== 'sale_reversal' ||
        m.sourceId !== order.id
      )
        issue('conflict', 'REVERSAL_SOURCE', 'The original movement differs.');
      await branchLocation(ctx, m.stockLocationId);
      const delta = integer(m.quantityDeltaScaled);
      if (
        original.source_type !== 'sale' ||
        parseScaledDecimal(String(original.quantity_delta)) !== -delta ||
        parseScaledDecimal(String(original.unit_cost_paisa)) !== integer(m.unitCostScaled)
      )
        issue(
          'conflict',
          'REVERSAL_VALUE',
          'The reversal quantity or cost differs from the original movement.',
        );
      await applyMovement(ctx, {
        id: str(m.movementId),
        locationId: str(m.stockLocationId),
        ingredientId: str(m.ingredientId),
        delta,
        cost: integer(m.unitCostScaled),
        sourceType: str(m.sourceType),
        sourceId: str(m.sourceId),
        at: timestamp(m.occurredAt),
        reversalOfId: str(m.reversalOfId),
        ...committedInventory(
          p,
          str(m.movementId),
          str(m.stockLocationId),
          str(m.ingredientId),
          delta,
        ),
      });
    }
    await update(ctx, 'orders', String(order.id), {
      status: 'voided',
      payment_status: 'refunded',
      updated_at: at,
    });
    return true;
  }
  const draft = t === 'order.draft.saved';
  const s = draft ? record(p.snapshot) : p;
  const id = str(draft ? p.orderId : p.sourceTransactionId);
  const at = timestamp(draft ? p.occurredAt : p.finalizedAt);
  const existing = await find(ctx, 'orders', id, true);
  if (existing && (existing.branch_id !== ctx.branchId || existing.status !== 'draft'))
    issue('conflict', 'ORDER_STATE', 'An existing order cannot be replaced.');
  if (draft && p.operation === 'created' && existing)
    issue('conflict', 'ORDER_EXISTS', 'The draft already exists.');
  if (draft && p.operation === 'updated' && !existing)
    issue('pending', 'ORDER_MISSING', 'The draft has not arrived.');
  if (s.stockLocationId != null) await branchLocation(ctx, s.stockLocationId);
  if (s.customerId != null) await reference(ctx, 'customers', s.customerId);
  if (s.tableId != null) {
    const table = await reference(ctx, 'dining_tables', s.tableId);
    if (table.branch_id !== ctx.branchId)
      issue('conflict', 'TABLE_SCOPE', 'The table belongs to another branch.');
  }
  const values = {
    order_number: str(s.orderNumber),
    order_type: str(s.orderType),
    status: draft ? 'draft' : 'finalized',
    customer_id: nullable(s.customerId),
    dining_table_id: nullable(s.tableId),
    stock_location_id: nullable(s.stockLocationId),
    currency_code: nullable(s.currencyCode),
    subtotal_minor: integer(s.subtotalMinor ?? 0).toString(),
    discount_minor: integer(s.discountMinor ?? 0).toString(),
    tax_minor: integer(s.taxMinor ?? 0).toString(),
    delivery_fee_minor: integer(s.deliveryFeeMinor ?? 0).toString(),
    service_charge_minor: integer(s.serviceChargeMinor ?? 0).toString(),
    total_minor: integer(s.totalMinor ?? 0).toString(),
    payment_status: draft ? 'unpaid' : str(s.paymentStatus),
    customer_name_snapshot: nullable(s.customerNameSnapshot),
    customer_phone_snapshot: nullable(s.customerPhoneSnapshot),
    delivery_address_snapshot: nullable(s.deliveryAddressSnapshot),
    finalized_at: draft ? null : at,
    updated_at: at,
  };
  if (existing) await update(ctx, 'orders', id, values);
  else
    await insert(ctx, 'orders', {
      id,
      organization_id: ctx.organizationId,
      branch_id: ctx.branchId,
      device_id: ctx.deviceId,
      checkout_channel: 'device',
      idempotency_key: ctx.eventId,
      created_by: nullable(p.createdBy ?? p.actorUserId),
      created_at: at,
      ...values,
    });
  await itemRows(ctx, id, records(s.items), at, !!existing);
  if (draft) return true;
  if (p.delivery != null) {
    const delivery = record(p.delivery);
    if (s.orderType !== 'delivery')
      issue('permanent', 'DELIVERY_SCOPE', 'Delivery details require a delivery order.');
    await update(ctx, 'orders', id, {
      delivery_address_snapshot: str(delivery.address),
      delivery_recipient_name: str(delivery.recipientName),
    });
    await insert(ctx, 'delivery_details', {
      id: createRecordId(),
      organization_id: ctx.organizationId,
      order_id: id,
      address: str(delivery.address),
      recipient_name: str(delivery.recipientName),
      recipient_phone: str(delivery.recipientPhone),
      delivery_fee_minor: integer(delivery.deliveryFeeMinor).toString(),
      status: str(delivery.status),
      created_at: at,
      updated_at: at,
    });
  }
  for (const payment of records(p.payments))
    await insert(ctx, 'order_payments', {
      id: str(payment.id),
      organization_id: ctx.organizationId,
      order_id: id,
      amount_minor: integer(payment.amountMinor).toString(),
      method: str(payment.method),
      status: str(payment.status),
      paid_at: payment.paidAt == null ? null : timestamp(payment.paidAt),
      tendered_minor: integer(payment.tenderedMinor).toString(),
      change_minor: integer(payment.changeMinor).toString(),
      created_at: at,
      updated_at: at,
    });
  for (const snap of records(p.recipeSnapshots)) {
    const recipe = await reference(ctx, 'recipes', snap.recipeId);
    if (Number(recipe.version) !== Number(snap.recipeVersion))
      issue('conflict', 'RECIPE_VERSION', 'The recipe version differs.');
    await insert(ctx, 'order_item_recipe_snapshots', {
      id: str(snap.id),
      organization_id: ctx.organizationId,
      order_item_id: str(snap.orderItemId),
      recipe_id: str(snap.recipeId),
      ingredient_id: str(snap.ingredientId),
      recipe_version: integer(snap.recipeVersion).toString(),
      quantity: decimal(snap.quantityScaled),
      unit_cost_paisa: decimal(snap.unitCostScaled),
      unit_code_snapshot: str(snap.unitCode),
      unit_name_snapshot: str(snap.unitName),
      created_at: at,
      updated_at: at,
    });
  }
  for (const m of records(p.inventoryMovements)) {
    if (m.stockLocationId !== p.stockLocationId || m.sourceId !== id || m.sourceType !== 'sale')
      issue('permanent', 'SALE_MOVEMENT', 'The sale movement scope differs.');
    await branchLocation(ctx, m.stockLocationId);
    const delta = integer(m.quantityDeltaScaled, true);
    if (delta >= 0n) issue('permanent', 'SALE_MOVEMENT', 'A sale movement must deduct stock.');
    await applyMovement(ctx, {
      id: str(m.movementId),
      locationId: str(m.stockLocationId),
      ingredientId: str(m.ingredientId),
      delta,
      cost: integer(m.unitCostScaled),
      sourceType: str(m.sourceType),
      sourceId: id,
      at: timestamp(m.occurredAt),
      ...committedInventory(
        p,
        str(m.movementId),
        str(m.stockLocationId),
        str(m.ingredientId),
        delta,
      ),
    });
  }
  return true;
}
