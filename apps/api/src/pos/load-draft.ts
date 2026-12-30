import type { Pool, RowDataPacket } from 'mysql2/promise';
import { hasOrderItemModifierIdColumn } from './modifiers.js';

function minor(value: unknown): number {
  const parsed = BigInt(String(value ?? 0));
  if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Invalid order amount');
  return Number(parsed);
}

/** Reads the stored draft snapshots. A device restriction is supplied for POS sessions. */
export async function loadPosDraft(
  pool: Pool,
  scope: {
    organizationId: string;
    branchId: string;
    deviceId: string | null;
    orderId: string;
    allowFinalizedRead?: boolean;
  },
) {
  const { organizationId, branchId, deviceId, orderId } = scope;
  const [orders] = await pool.query<RowDataPacket[]>(
    `SELECT id,device_id,order_number,order_type,status,payment_status,dining_table_id,customer_id,
     customer_name_snapshot,customer_phone_snapshot,delivery_address_snapshot,delivery_recipient_name,
     delivery_fee_minor,discount_minor,subtotal_minor,tax_minor,total_minor,updated_at
     FROM orders WHERE organization_id=? AND branch_id=? AND id=?
     AND (?=1 OR status='draft') AND (? IS NULL OR device_id=?)`,
    [organizationId, branchId, orderId, scope.allowFinalizedRead ? 1 : 0, deviceId, deviceId],
  );
  const order = orders[0];
  if (!order) return null;
  const hasModId = await hasOrderItemModifierIdColumn(pool);
  const [[items], [customers], [deliveries], [modifiers], [printJobs], [effectRows]] =
    await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT id,product_variant_id,product_name_snapshot,variant_name_snapshot,quantity,
         unit_price_minor,line_total_minor,line_discount_minor,tax_minor,notes,
         tax_rate_basis_points,tax_rate_name_snapshot
         FROM order_items WHERE organization_id=? AND order_id=? ORDER BY created_at,id`,
        [organizationId, orderId],
      ),
      order.customer_id
        ? pool.query<RowDataPacket[]>(
            'SELECT id,name,phone,email FROM customers WHERE organization_id=? AND id=?',
            [organizationId, order.customer_id],
          )
        : Promise.resolve([[] as RowDataPacket[], []]),
      pool.query<RowDataPacket[]>(
        'SELECT recipient_name,recipient_phone,address FROM delivery_details WHERE organization_id=? AND order_id=?',
        [organizationId, orderId],
      ),
      pool.query<RowDataPacket[]>(
        hasModId
          ? `SELECT m.id,m.order_item_id,m.modifier_id,m.name_snapshot,m.price_delta_minor
             FROM order_item_modifiers m
             JOIN order_items i ON i.organization_id=m.organization_id AND i.id=m.order_item_id
             WHERE m.organization_id=? AND i.order_id=? ORDER BY m.created_at,m.id`
          : `SELECT m.id,m.order_item_id,m.name_snapshot,m.price_delta_minor
             FROM order_item_modifiers m
             JOIN order_items i ON i.organization_id=m.organization_id AND i.id=m.order_item_id
             WHERE m.organization_id=? AND i.order_id=? ORDER BY m.created_at,m.id`,
        [organizationId, orderId],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT DISTINCT order_item_id FROM kitchen_print_jobs
         WHERE organization_id=? AND order_id=? AND order_item_id IS NOT NULL`,
        [organizationId, orderId],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT
          (SELECT COUNT(*) FROM order_payments WHERE organization_id=? AND order_id=?) payment_count,
          (SELECT COUNT(*) FROM customer_invoices WHERE organization_id=? AND order_id=?) invoice_count`,
        [organizationId, orderId, organizationId, orderId],
      ),
    ]);
  const customer = customers[0],
    delivery = deliveries[0];
  const modifiersByItem = new Map<
    string,
    Array<{ id: string; modifierId?: string | null; name: string; priceDeltaMinor: number }>
  >();
  for (const mod of modifiers) {
    const key = String(mod.order_item_id);
    const list = modifiersByItem.get(key) ?? [];
    list.push({
      id: String(mod.id),
      ...(hasModId ? { modifierId: mod.modifier_id ? String(mod.modifier_id) : null } : {}),
      name: String(mod.name_snapshot),
      priceDeltaMinor: Number(BigInt(String(mod.price_delta_minor ?? 0))),
    });
    modifiersByItem.set(key, list);
  }
  const printedItemIds = printJobs.map((row) => String(row.order_item_id));
  const paymentCount = Number(effectRows[0]?.payment_count ?? 0);
  const invoiceCount = Number(effectRows[0]?.invoice_count ?? 0);
  const status = String(order.status ?? 'draft');
  const paymentStatus = String(order.payment_status ?? 'unpaid');
  return {
    savedAt: new Date(order.updated_at).toISOString(),
    status,
    paymentStatus,
    deviceId: order.device_id ? String(order.device_id) : null,
    paymentCount,
    invoiceCount,
    printedItemIds,
    editable:
      !scope.allowFinalizedRead &&
      status === 'draft' &&
      paymentStatus === 'unpaid' &&
      paymentCount === 0 &&
      invoiceCount === 0,
    input: {
      orderId: String(order.id),
      orderNumber: String(order.order_number),
      orderType: String(order.order_type),
      tableId: order.dining_table_id ? String(order.dining_table_id) : null,
      customer:
        scope.allowFinalizedRead && order.customer_name_snapshot
          ? {
              id: String(order.customer_id ?? ''),
              name: String(order.customer_name_snapshot),
              phone: order.customer_phone_snapshot ? String(order.customer_phone_snapshot) : null,
              email: null,
            }
          : customer && !scope.allowFinalizedRead
            ? {
                id: String(customer.id),
                name: String(customer.name),
                phone: customer.phone ? String(customer.phone) : null,
                email: customer.email ? String(customer.email) : null,
              }
            : null,
      deliveryRecipient: String(delivery?.recipient_name ?? order.delivery_recipient_name ?? ''),
      deliveryPhone: String(delivery?.recipient_phone ?? order.customer_phone_snapshot ?? ''),
      deliveryAddress: String(delivery?.address ?? order.delivery_address_snapshot ?? ''),
      deliveryFeeMinor: minor(order.delivery_fee_minor),
      discountMinor: minor(order.discount_minor),
      subtotalMinor: minor(order.subtotal_minor),
      taxMinor: minor(order.tax_minor),
      totalMinor: minor(order.total_minor),
      taxRate: null,
      lines: items.map((item) => ({
        id: String(item.id),
        variantId: String(item.product_variant_id),
        productName: String(item.product_name_snapshot ?? ''),
        variantName: String(item.variant_name_snapshot ?? ''),
        quantity: Number(item.quantity),
        unitPriceMinor: minor(item.unit_price_minor),
        lineTotalMinor: minor(item.line_total_minor),
        discountMinor: minor(item.line_discount_minor),
        taxMinor: minor(item.tax_minor),
        taxRateBasisPoints: Number(item.tax_rate_basis_points),
        taxRateName: item.tax_rate_name_snapshot ? String(item.tax_rate_name_snapshot) : null,
        notes: item.notes ? String(item.notes) : '',
        modifiers: modifiersByItem.get(String(item.id)) ?? [],
      })),
    },
  };
}
