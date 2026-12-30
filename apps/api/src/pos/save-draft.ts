import { createHash } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { calculatePosTotals, type PosModifier } from '@restaurant/business-logic';
import { uuid } from '../auth/security.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';
import {
  hasOrderItemModifierIdColumn,
  loadModifierGroupsForProducts,
  ModifierValidationError,
  validateSelectedModifiers,
} from './modifiers.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PosDraftError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function requestId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value))
    throw new PosDraftError(400, 'ORDER_VALIDATION', `${label} must be a UUID.`);
  return value.toLowerCase();
}

function minorValue(value: unknown, label: string): bigint {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new PosDraftError(
      400,
      'ORDER_VALIDATION',
      `${label} must be a non-negative integer minor currency amount.`,
    );
  return BigInt(Number(value));
}

function safeMinor(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < 0n)
    throw new RangeError('Cloud POS amount exceeds the supported integer range.');
  return Number(value);
}

function signedMinor(value: unknown, label: string): bigint {
  if (!Number.isSafeInteger(value))
    throw new PosDraftError(400, 'ORDER_VALIDATION', `${label} must be an integer minor amount.`);
  return BigInt(Number(value));
}

async function queryRows(connection: PoolConnection, sql: string, args: unknown[]) {
  const [rows] = await connection.query<RowDataPacket[]>(sql, args);
  return rows;
}

function sameModifiers(
  existing: Array<{ id: string; name_snapshot: string; price_delta_minor: bigint }>,
  incoming: Array<{ id: string; name: string; priceDeltaMinor: bigint }>,
): boolean {
  if (existing.length !== incoming.length) return false;
  const sortKey = (id: string, name: string, price: bigint) =>
    `${id.toLowerCase()}|${name}|${price.toString()}`;
  const left = existing.map((m) => sortKey(m.id, m.name_snapshot, m.price_delta_minor)).sort();
  const right = incoming.map((m) => sortKey(m.id, m.name, m.priceDeltaMinor)).sort();
  return left.every((value, index) => value === right[index]);
}

export interface SavePosDraftScope {
  organizationId: string;
  branchId: string;
  branchCode: string;
  userId: string;
  permissions: string[];
  /** Device ID for newly created device-scoped orders; null for Web-created drafts. */
  deviceId: string | null;
  /** When true (legacy device POS route), edits are limited to drafts owned by this device. */
  strictDevice: boolean;
  source: 'device' | 'web';
}

export async function savePosDraft(pool: Pool, scope: SavePosDraftScope, rawBody: unknown) {
  const body =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  const orderType = body.orderType;
  if (orderType !== 'dine_in' && orderType !== 'takeaway' && orderType !== 'delivery')
    throw new PosDraftError(400, 'ORDER_TYPE_INVALID', 'Select dine-in, takeaway or delivery.');
  const orderId = body.orderId ? requestId(body.orderId, 'Order ID') : uuid();
  const customerId =
    body.customerId == null || body.customerId === ''
      ? null
      : requestId(body.customerId, 'Customer ID');
  const tableId =
    body.tableId == null || body.tableId === '' ? null : requestId(body.tableId, 'Table ID');
  const deliveryFeeMinor = minorValue(body.deliveryFeeMinor ?? 0, 'Delivery fee');
  const discountMinor = minorValue(body.discountMinor ?? 0, 'Discount');
  if (discountMinor > 0n && !scope.permissions.includes('pos.discount.apply'))
    throw new PosDraftError(403, 'FORBIDDEN', 'Discount permission is required.');
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100)
    throw new PosDraftError(400, 'ORDER_ITEMS_INVALID', 'An order must contain 1 to 100 items.');
  if (orderType === 'dine_in' && !tableId)
    throw new PosDraftError(400, 'TABLE_REQUIRED', 'Select a dining table.');
  if (orderType !== 'dine_in' && tableId)
    throw new PosDraftError(400, 'ORDER_VALIDATION', 'A table is only valid for dine-in orders.');
  const kitchenPrintDraft = body.purpose === 'kitchen_print';
  const deliveryRecipient =
    typeof body.deliveryRecipient === 'string' ? body.deliveryRecipient.trim().slice(0, 191) : '';
  const deliveryPhone =
    typeof body.deliveryPhone === 'string' ? body.deliveryPhone.trim().slice(0, 50) : '';
  const deliveryAddress =
    typeof body.deliveryAddress === 'string' ? body.deliveryAddress.trim().slice(0, 2000) : '';
  const hasCompleteDeliveryDetails = Boolean(deliveryRecipient && deliveryPhone && deliveryAddress);
  if (orderType === 'delivery' && !kitchenPrintDraft && !hasCompleteDeliveryDetails)
    throw new PosDraftError(
      400,
      'DELIVERY_DETAILS_REQUIRED',
      'Delivery requires recipient, phone and address.',
    );
  if (orderType !== 'delivery' && deliveryFeeMinor > 0n)
    throw new PosDraftError(
      400,
      'ORDER_VALIDATION',
      'A delivery fee is only valid for delivery orders.',
    );

  const items = body.items.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new PosDraftError(400, 'ORDER_VALIDATION', 'Invalid order item.');
    const row = raw as Record<string, unknown>;
    if (
      typeof row.quantity !== 'number' ||
      !Number.isSafeInteger(row.quantity) ||
      row.quantity < 1 ||
      row.quantity > 999
    )
      throw new PosDraftError(
        400,
        'ORDER_VALIDATION',
        'Item quantity must be a whole number between 1 and 999.',
      );
    const rawModifiers = row.modifiers == null ? [] : row.modifiers;
    if (!Array.isArray(rawModifiers))
      throw new PosDraftError(400, 'ORDER_VALIDATION', 'Item modifiers must be an array.');
    const modifiers = rawModifiers.map((rawMod) => {
      if (!rawMod || typeof rawMod !== 'object' || Array.isArray(rawMod))
        throw new PosDraftError(400, 'ORDER_VALIDATION', 'Invalid item modifier.');
      const mod = rawMod as Record<string, unknown>;
      const modName = typeof mod.name === 'string' ? mod.name.trim() : '';
      const rawModifierId =
        mod.modifierId == null || mod.modifierId === ''
          ? null
          : requestId(mod.modifierId, 'Modifier catalog ID');
      if (!modName && !rawModifierId)
        throw new PosDraftError(400, 'ORDER_VALIDATION', 'Modifier name is required.');
      if (modName.length > 191)
        throw new PosDraftError(400, 'ORDER_VALIDATION', 'Modifier name is required.');
      return {
        id: requestId(mod.id, 'Modifier ID'),
        modifierId: rawModifierId,
        name: modName,
        priceDeltaMinor:
          mod.priceDeltaMinor == null
            ? null
            : signedMinor(mod.priceDeltaMinor, 'Modifier price delta'),
      };
    });
    const taxRateBasisPoints = row.taxRateBasisPoints == null ? 0 : Number(row.taxRateBasisPoints);
    if (
      !Number.isSafeInteger(taxRateBasisPoints) ||
      taxRateBasisPoints < 0 ||
      taxRateBasisPoints > 10_000
    )
      throw new PosDraftError(400, 'ORDER_VALIDATION', 'Tax rate basis points are invalid.');
    return {
      id: requestId(row.id, 'Order item ID'),
      variantId: requestId(row.variantId, 'Product variant ID'),
      quantity: row.quantity,
      submittedPrice: minorValue(row.unitPriceMinor, 'Unit price'),
      taxRateName:
        typeof row.taxRateName === 'string' && row.taxRateName.trim()
          ? row.taxRateName.trim()
          : null,
      taxRateBasisPoints,
      notes: typeof row.notes === 'string' ? row.notes.trim().slice(0, 2000) : '',
      modifiers,
    };
  });

  if (new Set(items.map((item) => item.variantId.toLowerCase())).size !== items.length)
    throw new PosDraftError(
      400,
      'DUPLICATE_ORDER_LINES',
      'Combine duplicate product lines before saving.',
    );
  if (new Set(items.map((item) => item.id.toLowerCase())).size !== items.length)
    throw new PosDraftError(
      400,
      'DUPLICATE_ORDER_ITEM_IDS',
      'Order item IDs must be unique within an order.',
    );

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [branchRow] = await queryRows(
      connection,
      "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
      [scope.organizationId, scope.branchId],
    );
    if (!branchRow) throw new PosDraftError(403, 'BRANCH_DENIED', 'Branch is unavailable.');

    const existingRows = await queryRows(
      connection,
      `SELECT id,branch_id,device_id,order_number,order_type,status,payment_status,customer_id,dining_table_id,
       customer_name_snapshot,customer_phone_snapshot,delivery_address_snapshot,delivery_recipient_name,
       delivery_fee_minor,discount_minor,subtotal_minor,tax_minor,total_minor,updated_at
       FROM orders WHERE organization_id=? AND id=? FOR UPDATE`,
      [scope.organizationId, orderId],
    );
    const existing = existingRows[0];
    if (existing) {
      if (String(existing.branch_id) !== scope.branchId)
        throw new PosDraftError(403, 'BRANCH_DENIED', 'This order belongs to a different branch.');
      if (
        scope.strictDevice &&
        existing.device_id !== null &&
        String(existing.device_id) !== String(scope.deviceId ?? '')
      )
        throw new PosDraftError(
          403,
          'DEVICE_SCOPE_DENIED',
          'This draft belongs to another POS device.',
        );
      if (existing.status !== 'draft' || existing.payment_status !== 'unpaid')
        throw new PosDraftError(
          409,
          'ORDER_NOT_EDITABLE',
          'Only unpaid draft orders can be edited.',
        );
      const [effects] = await queryRows(
        connection,
        `SELECT
          (SELECT COUNT(*) FROM order_payments WHERE organization_id=? AND order_id=?) payments,
          (SELECT COUNT(*) FROM customer_invoices WHERE organization_id=? AND order_id=?) invoices,
          (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND source_type='sale' AND source_id=?) movements`,
        [
          scope.organizationId,
          orderId,
          scope.organizationId,
          orderId,
          scope.organizationId,
          orderId,
        ],
      );
      if (Number(effects?.payments) || Number(effects?.invoices) || Number(effects?.movements))
        throw new PosDraftError(
          409,
          'ORDER_NOT_EDITABLE',
          'Orders with existing payments, invoices, or stock deductions cannot be edited.',
        );
    }

    const customerSnapshot = customerId
      ? (
          await queryRows(
            connection,
            'SELECT name,phone FROM customers WHERE organization_id=? AND id=?',
            [scope.organizationId, customerId],
          )
        )[0]
      : undefined;
    if (customerId && !customerSnapshot)
      throw new PosDraftError(
        400,
        'CUSTOMER_INVALID',
        'Customer does not belong to this organization.',
      );
    if (tableId) {
      const [table] = await queryRows(
        connection,
        "SELECT id FROM dining_tables WHERE organization_id=? AND branch_id=? AND id=? AND status='active'",
        [scope.organizationId, scope.branchId, tableId],
      );
      if (!table)
        throw new PosDraftError(400, 'TABLE_INVALID', 'Dining table is not active in this branch.');
      const [occupying] = await queryRows(
        connection,
        `SELECT id FROM orders WHERE organization_id=? AND branch_id=? AND dining_table_id=?
         AND status IN ('draft','finalized','preparing','ready') AND id<>? LIMIT 1`,
        [scope.organizationId, scope.branchId, tableId, orderId],
      );
      if (occupying)
        throw new PosDraftError(
          409,
          'TABLE_OCCUPIED',
          'This dining table already has an active order.',
        );
    }

    const existingItems = existing
      ? await queryRows(
          connection,
          `SELECT id,product_variant_id,quantity,unit_price_minor,line_total_minor,line_discount_minor,
           tax_minor,tax_rate_basis_points,tax_rate_name_snapshot,notes,product_name_snapshot,
           variant_name_snapshot,sku_snapshot
           FROM order_items WHERE organization_id=? AND order_id=? FOR UPDATE`,
          [scope.organizationId, orderId],
        )
      : [];
    const existingItemById = new Map(
      existingItems.map((row) => [String(row.id).toLowerCase(), row]),
    );
    const existingItemIds = existingItems.map((row) => String(row.id));
    const existingModifiersByItem = new Map<
      string,
      Array<{ id: string; name_snapshot: string; price_delta_minor: bigint }>
    >();
    const printedItemIds = new Set<string>();
    if (existingItemIds.length) {
      const slots = existingItemIds.map(() => '?').join(',');
      const [modifierRows, printRows] = await Promise.all([
        queryRows(
          connection,
          `SELECT id,order_item_id,name_snapshot,price_delta_minor
           FROM order_item_modifiers WHERE organization_id=? AND order_item_id IN (${slots})`,
          [scope.organizationId, ...existingItemIds],
        ),
        queryRows(
          connection,
          `SELECT DISTINCT order_item_id FROM kitchen_print_jobs
           WHERE organization_id=? AND order_id=? AND order_item_id IN (${slots})`,
          [scope.organizationId, orderId, ...existingItemIds],
        ),
      ]);
      for (const mod of modifierRows) {
        const key = String(mod.order_item_id).toLowerCase();
        const list = existingModifiersByItem.get(key) ?? [];
        list.push({
          id: String(mod.id),
          name_snapshot: String(mod.name_snapshot),
          price_delta_minor: BigInt(String(mod.price_delta_minor)),
        });
        existingModifiersByItem.set(key, list);
      }
      for (const job of printRows) {
        if (job.order_item_id) printedItemIds.add(String(job.order_item_id).toLowerCase());
      }
    }

    const incomingIds = new Set(items.map((item) => item.id.toLowerCase()));
    for (const oldItem of existingItems) {
      const oldKey = String(oldItem.id).toLowerCase();
      if (!incomingIds.has(oldKey) && printedItemIds.has(oldKey))
        throw new PosDraftError(
          409,
          'PRINTED_DRAFT_ITEM',
          'Items with kitchen print history cannot be removed.',
        );
    }

    // Ensure no incoming item ID collides with an item belonging to a different order.
    const itemSlots = items.map(() => '?').join(',');
    const foreignItems = await queryRows(
      connection,
      `SELECT id,order_id FROM order_items WHERE organization_id=? AND id IN (${itemSlots}) FOR UPDATE`,
      [scope.organizationId, ...items.map((item) => item.id)],
    );
    for (const row of foreignItems) {
      if (String(row.order_id).toLowerCase() !== orderId.toLowerCase())
        throw new PosDraftError(
          409,
          'ORDER_ITEM_ID_CONFLICT',
          'An order item ID is already assigned to another order.',
        );
    }

    const variantSlots = items.map(() => '?').join(',');
    const variantRows = await queryRows(
      connection,
      `SELECT v.id,v.product_id,v.code,v.name,v.price_minor,p.name product_name,p.product_type
       FROM product_variants v JOIN products p ON p.organization_id=v.organization_id AND p.id=v.product_id
       WHERE v.organization_id=? AND v.is_active=1 AND p.is_active=1 AND v.id IN (${variantSlots}) FOR UPDATE`,
      [scope.organizationId, ...items.map((item) => item.variantId)],
    );
    const variants = new Map(variantRows.map((row) => [String(row.id).toLowerCase(), row]));
    if (variants.size !== items.length)
      throw new PosDraftError(
        409,
        'PRODUCT_UNAVAILABLE',
        'One or more products are unavailable. Refresh the menu.',
      );
    const modifierGroupsByProduct = await loadModifierGroupsForProducts(
      connection,
      scope.organizationId,
      variantRows.map((row) => String(row.product_id)),
    );
    const hasModifierIdCol = await hasOrderItemModifierIdColumn(connection);

    const taxRateCache = new Map<string, number>();
    const pricedItems = [] as Array<
      Omit<(typeof items)[number], 'modifiers'> & {
        modifiers: Array<{
          id: string;
          modifierId: string | null;
          name: string;
          priceDeltaMinor: bigint;
        }>;
        modifiersChanged: boolean;
        productName: string;
        variantName: string;
        code: string;
        price: bigint;
        taxBps: number;
      }
    >;
    for (const item of items) {
      const priorItem = existingItemById.get(item.id.toLowerCase());
      const priorModifiers = existingModifiersByItem.get(item.id.toLowerCase()) ?? [];
      if (priorItem && printedItemIds.has(item.id.toLowerCase())) {
        if (String(priorItem.product_variant_id).toLowerCase() !== item.variantId.toLowerCase())
          throw new PosDraftError(
            409,
            'PRINTED_DRAFT_ITEM',
            'A printed order item cannot be replaced with a different product.',
          );
      }
      const product = variants.get(item.variantId.toLowerCase())!;
      const matchesPriorModifiers =
        priorItem !== undefined &&
        item.modifiers.every((mod) => mod.priceDeltaMinor !== null) &&
        sameModifiers(
          priorModifiers,
          item.modifiers as Array<{ id: string; name: string; priceDeltaMinor: bigint }>,
        );
      let resolvedItemModifiers: Array<{
        id: string;
        modifierId: string | null;
        name: string;
        priceDeltaMinor: bigint;
      }>;
      let modifiersChanged = false;
      if (matchesPriorModifiers) {
        resolvedItemModifiers = priorModifiers.map((mod) => ({
          id: mod.id,
          modifierId: null,
          name: mod.name_snapshot,
          priceDeltaMinor: mod.price_delta_minor,
        }));
      } else {
        if (priorItem && printedItemIds.has(item.id.toLowerCase())) {
          throw new PosDraftError(
            409,
            'PRINTED_DRAFT_ITEM',
            'Modifiers on an already printed item cannot be changed.',
          );
        }
        const productGroups = modifierGroupsByProduct.get(String(product.product_id).toLowerCase());
        const selectedCatalogIds = item.modifiers.map((mod) => mod.modifierId ?? mod.id);
        let validated;
        try {
          validated = validateSelectedModifiers(productGroups, selectedCatalogIds);
        } catch (err) {
          if (err instanceof ModifierValidationError) {
            throw new PosDraftError(err.status, err.code, err.message);
          }
          throw err;
        }
        resolvedItemModifiers = validated.map((resolved) => {
          const submitted = item.modifiers.find(
            (mod) => (mod.modifierId ?? mod.id).toLowerCase() === resolved.modifierId.toLowerCase(),
          );
          if (
            submitted &&
            submitted.priceDeltaMinor !== null &&
            submitted.priceDeltaMinor !== resolved.priceDeltaMinor
          ) {
            throw new PosDraftError(
              409,
              'MODIFIER_CHANGED',
              'A modifier price changed. Refresh the menu and try again.',
            );
          }
          return {
            id:
              submitted && submitted.id.toLowerCase() !== resolved.modifierId.toLowerCase()
                ? submitted.id
                : uuid(),
            modifierId: resolved.modifierId,
            name: resolved.name,
            priceDeltaMinor: resolved.priceDeltaMinor,
          };
        });
        modifiersChanged = true;
      }
      const price = BigInt(String(product.price_minor));
      if (price !== item.submittedPrice)
        throw new PosDraftError(
          409,
          'PRICE_CHANGED',
          'A product price changed. Refresh the menu and try again.',
        );
      let taxBps = 0;
      if (item.taxRateName) {
        if (taxRateCache.has(item.taxRateName)) {
          taxBps = taxRateCache.get(item.taxRateName)!;
        } else {
          const [taxRow] = await queryRows(
            connection,
            'SELECT rate_basis_points FROM tax_rates WHERE organization_id=? AND name=?',
            [scope.organizationId, item.taxRateName],
          );
          if (!taxRow)
            throw new PosDraftError(
              400,
              'TAX_RATE_INVALID',
              'Selected tax rate is no longer valid.',
            );
          taxBps = Number(taxRow.rate_basis_points);
          taxRateCache.set(item.taxRateName, taxBps);
        }
        if (taxBps !== item.taxRateBasisPoints)
          throw new PosDraftError(
            409,
            'TAX_RATE_CHANGED',
            'Selected tax rate is no longer valid. Refresh the menu.',
          );
      } else if (item.taxRateBasisPoints !== 0) {
        throw new PosDraftError(400, 'TAX_RATE_INVALID', 'Tax rate is not configured.');
      }
      pricedItems.push({
        ...item,
        modifiers: resolvedItemModifiers,
        modifiersChanged,
        productName: priorItem
          ? String(priorItem.product_name_snapshot)
          : String(product.product_name),
        variantName: priorItem ? String(priorItem.variant_name_snapshot) : String(product.name),
        code:
          priorItem && priorItem.sku_snapshot
            ? String(priorItem.sku_snapshot)
            : String(product.code),
        price,
        taxBps,
      });
    }

    const totals = calculatePosTotals(
      pricedItems.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        unitPriceMinor: item.price,
        taxRateBasisPoints: item.taxBps,
        notes: item.notes,
        modifiers: item.modifiers as PosModifier[],
      })),
      discountMinor,
      deliveryFeeMinor,
    );

    const nextCustomerName = customerSnapshot?.name == null ? null : String(customerSnapshot.name);
    const nextCustomerPhone =
      orderType === 'delivery'
        ? deliveryPhone || (customerSnapshot?.phone == null ? null : String(customerSnapshot.phone))
        : customerSnapshot?.phone == null
          ? null
          : String(customerSnapshot.phone);
    const nextDeliveryAddress = orderType === 'delivery' ? deliveryAddress || null : null;
    const nextDeliveryRecipient = orderType === 'delivery' ? deliveryRecipient || null : null;
    const nextTableId = orderType === 'dine_in' ? tableId : null;

    // Detect idempotent retry where the saved draft already matches the submitted snapshot.
    if (existing) {
      const headerUnchanged =
        existing.order_type === orderType &&
        (existing.customer_id ?? null) === customerId &&
        (existing.dining_table_id ?? null) === nextTableId &&
        (existing.customer_name_snapshot ?? null) === nextCustomerName &&
        (existing.customer_phone_snapshot ?? null) === nextCustomerPhone &&
        (existing.delivery_address_snapshot ?? null) === nextDeliveryAddress &&
        (existing.delivery_recipient_name ?? null) === nextDeliveryRecipient &&
        BigInt(String(existing.delivery_fee_minor)) === deliveryFeeMinor &&
        BigInt(String(existing.discount_minor)) === totals.discountMinor &&
        BigInt(String(existing.subtotal_minor)) === totals.subtotalMinor &&
        BigInt(String(existing.tax_minor)) === totals.taxMinor &&
        BigInt(String(existing.total_minor)) === totals.totalMinor;
      const linesUnchanged =
        headerUnchanged &&
        existingItems.length === totals.lines.length &&
        totals.lines.every((line) => {
          const item = pricedItems.find((entry) => entry.id === line.id)!;
          const prior = existingItemById.get(line.id.toLowerCase());
          return (
            prior &&
            String(prior.product_variant_id).toLowerCase() === item.variantId.toLowerCase() &&
            Number(prior.quantity) === item.quantity &&
            BigInt(String(prior.unit_price_minor)) === item.price &&
            BigInt(String(prior.line_total_minor)) === line.totalMinor &&
            BigInt(String(prior.line_discount_minor)) === line.discountMinor &&
            BigInt(String(prior.tax_minor)) === line.taxMinor &&
            Number(prior.tax_rate_basis_points) === item.taxBps &&
            (prior.tax_rate_name_snapshot ?? null) === item.taxRateName &&
            String(prior.notes ?? '') === item.notes &&
            !item.modifiersChanged
          );
        });
      if (linesUnchanged) {
        await connection.commit();
        return {
          orderId,
          orderNumber: String(existing.order_number),
          savedAt: new Date(existing.updated_at).toISOString(),
          unchanged: true,
          totals: {
            subtotalMinor: safeMinor(totals.subtotalMinor),
            discountMinor: safeMinor(totals.discountMinor),
            taxMinor: safeMinor(totals.taxMinor),
            totalMinor: safeMinor(totals.totalMinor),
          },
        };
      }
    }

    const at = new Date();
    const orderNumber = existing
      ? String(existing.order_number)
      : `${scope.branchCode}-${at.toISOString().slice(2, 10).replaceAll('-', '')}-${orderId.slice(0, 8).toUpperCase()}`;

    if (existing) {
      await connection.query(
        `UPDATE orders SET order_type=?,customer_id=?,dining_table_id=?,customer_name_snapshot=?,
         customer_phone_snapshot=?,delivery_address_snapshot=?,delivery_recipient_name=?,
         delivery_fee_minor=?,discount_minor=?,subtotal_minor=?,tax_minor=?,total_minor=?,updated_at=?
         WHERE organization_id=? AND branch_id=? AND id=? AND status='draft' AND payment_status='unpaid'`,
        [
          orderType,
          customerId,
          nextTableId,
          nextCustomerName,
          nextCustomerPhone,
          nextDeliveryAddress,
          nextDeliveryRecipient,
          safeMinor(deliveryFeeMinor),
          safeMinor(totals.discountMinor),
          safeMinor(totals.subtotalMinor),
          safeMinor(totals.taxMinor),
          safeMinor(totals.totalMinor),
          at,
          scope.organizationId,
          scope.branchId,
          orderId,
        ],
      );
      for (const oldItem of existingItems) {
        if (!incomingIds.has(String(oldItem.id).toLowerCase())) {
          await connection.query(
            'DELETE FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
            [scope.organizationId, oldItem.id],
          );
          await connection.query(
            'DELETE FROM order_items WHERE organization_id=? AND order_id=? AND id=?',
            [scope.organizationId, orderId, oldItem.id],
          );
        }
      }
    } else {
      const checkoutChannel = scope.deviceId ? 'device' : 'web';
      const webKey = checkoutChannel === 'web' ? orderId : null;
      const webHash =
        checkoutChannel === 'web'
          ? createHash('sha256').update(`draft:${orderId}`).digest('hex')
          : null;
      await connection.query(
        `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,customer_id,
         dining_table_id,subtotal_minor,tax_minor,total_minor,idempotency_key,customer_name_snapshot,
         customer_phone_snapshot,delivery_address_snapshot,delivery_recipient_name,delivery_fee_minor,
         discount_minor,payment_status,created_by,checkout_channel,web_checkout_key,web_checkout_hash,
         created_at,updated_at)
         VALUES(?,?,?,?,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,?,'unpaid',?,?,?,?,?,?)`,
        [
          orderId,
          scope.organizationId,
          scope.branchId,
          scope.deviceId,
          orderNumber,
          orderType,
          customerId,
          nextTableId,
          safeMinor(totals.subtotalMinor),
          safeMinor(totals.taxMinor),
          safeMinor(totals.totalMinor),
          orderId,
          nextCustomerName,
          nextCustomerPhone,
          nextDeliveryAddress,
          nextDeliveryRecipient,
          safeMinor(deliveryFeeMinor),
          safeMinor(totals.discountMinor),
          scope.userId,
          checkoutChannel,
          webKey,
          webHash,
          at,
          at,
        ],
      );
    }

    for (const line of totals.lines) {
      const item = pricedItems.find((entry) => entry.id === line.id)!;
      const prior = existingItemById.get(line.id.toLowerCase());
      if (prior) {
        await connection.query(
          `UPDATE order_items SET product_variant_id=?,quantity=?,unit_price_minor=?,line_total_minor=?,
           product_name_snapshot=?,variant_name_snapshot=?,sku_snapshot=?,notes=?,line_discount_minor=?,
           tax_minor=?,tax_rate_basis_points=?,tax_rate_name_snapshot=?,updated_at=?
           WHERE organization_id=? AND order_id=? AND id=?`,
          [
            item.variantId,
            item.quantity,
            safeMinor(item.price),
            safeMinor(line.totalMinor),
            item.productName,
            item.variantName,
            item.code,
            item.notes || null,
            safeMinor(line.discountMinor),
            safeMinor(line.taxMinor),
            item.taxBps,
            item.taxRateName,
            at,
            scope.organizationId,
            orderId,
            prior.id,
          ],
        );
      } else {
        await connection.query(
          `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,
           line_total_minor,product_name_snapshot,variant_name_snapshot,sku_snapshot,notes,line_discount_minor,
           tax_minor,tax_rate_basis_points,tax_rate_name_snapshot,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            line.id,
            scope.organizationId,
            orderId,
            item.variantId,
            item.quantity,
            safeMinor(item.price),
            safeMinor(line.totalMinor),
            item.productName,
            item.variantName,
            item.code,
            item.notes || null,
            safeMinor(line.discountMinor),
            safeMinor(line.taxMinor),
            item.taxBps,
            item.taxRateName,
            at,
            at,
          ],
        );
      }
      if (item.modifiersChanged) {
        await connection.query(
          'DELETE FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
          [scope.organizationId, line.id],
        );
        for (const mod of item.modifiers) {
          if (hasModifierIdCol && mod.modifierId) {
            await connection.query(
              `INSERT INTO order_item_modifiers(id,organization_id,order_item_id,modifier_id,name_snapshot,price_delta_minor,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?)`,
              [
                mod.id,
                scope.organizationId,
                line.id,
                mod.modifierId,
                mod.name,
                mod.priceDeltaMinor.toString(),
                at,
                at,
              ],
            );
          } else {
            await connection.query(
              `INSERT INTO order_item_modifiers(id,organization_id,order_item_id,name_snapshot,price_delta_minor,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?)`,
              [
                mod.id,
                scope.organizationId,
                line.id,
                mod.name,
                mod.priceDeltaMinor.toString(),
                at,
                at,
              ],
            );
          }
        }
      }
    }

    if (orderType === 'delivery' && hasCompleteDeliveryDetails) {
      await connection.query(
        `INSERT INTO delivery_details(id,organization_id,order_id,address,recipient_name,recipient_phone,
         delivery_fee_minor,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'pending',?,?)
         ON DUPLICATE KEY UPDATE address=VALUES(address),recipient_name=VALUES(recipient_name),
         recipient_phone=VALUES(recipient_phone),delivery_fee_minor=VALUES(delivery_fee_minor),updated_at=VALUES(updated_at)`,
        [
          uuid(),
          scope.organizationId,
          orderId,
          deliveryAddress,
          deliveryRecipient,
          deliveryPhone,
          safeMinor(deliveryFeeMinor),
          at,
          at,
        ],
      );
    } else if (orderType !== 'delivery' && existing) {
      await connection.query(
        'DELETE FROM delivery_details WHERE organization_id=? AND order_id=?',
        [scope.organizationId, orderId],
      );
    }

    const auditId = uuid();
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,
       occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        auditId,
        scope.organizationId,
        scope.userId,
        existing ? 'pos.draft.updated' : 'pos.draft.created',
        'order',
        orderId,
        JSON.stringify({
          source: scope.source,
          branchId: scope.branchId,
          itemCount: totals.lines.length,
        }),
        at,
        at,
        at,
      ],
    );

    // Publish every committed online draft save (Web or Desktop) so polling clients
    // automatically receive new/updated active orders without requiring manual refresh.
    const eventId = uuid();
    const occurredIso = at.toISOString();
    await publishWebSyncEvent(connection, {
      id: eventId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      actorUserId: scope.userId,
      eventType: 'order.draft.saved',
      aggregateType: 'order',
      aggregateId: orderId,
      occurredAt: at,
      payload: {
        contractVersion: 2,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        deviceId: webOriginDeviceId(scope.organizationId, scope.branchId),
        sourceTransactionId: orderId,
        eventId,
        idempotencyKey: eventId,
        occurredAt: occurredIso,
        orderId,
        orderNumber,
        operation: existing ? 'updated' : 'created',
        status: 'draft',
        actorUserId: scope.userId,
        auditId,
        dependsOnEventIds: [],
        snapshot: {
          id: orderId,
          orderNumber,
          orderType,
          status: 'draft',
          customerId,
          tableId: nextTableId,
          stockLocationId: null,
          subtotalMinor: safeMinor(totals.subtotalMinor),
          discountMinor: safeMinor(totals.discountMinor),
          taxMinor: safeMinor(totals.taxMinor),
          deliveryFeeMinor: safeMinor(deliveryFeeMinor),
          serviceChargeMinor: 0,
          totalMinor: safeMinor(totals.totalMinor),
          customerNameSnapshot: nextCustomerName,
          customerPhoneSnapshot: nextCustomerPhone,
          deliveryAddressSnapshot: nextDeliveryAddress,
          items: totals.lines.map((line) => {
            const item = pricedItems.find((entry) => entry.id === line.id)!;
            return {
              id: line.id,
              productVariantId: item.variantId,
              skuSnapshot: item.code,
              productNameSnapshot: item.productName,
              variantNameSnapshot: item.variantName,
              quantity: item.quantity,
              unitPriceMinor: safeMinor(item.price),
              lineTotalMinor: safeMinor(line.totalMinor),
              discountMinor: safeMinor(line.discountMinor),
              taxMinor: safeMinor(line.taxMinor),
              taxRateBasisPoints: item.taxBps,
              taxRateNameSnapshot: item.taxRateName,
              notes: item.notes || null,
              modifiers: item.modifiers.map((mod) => ({
                id: mod.id,
                nameSnapshot: mod.name,
                priceDeltaMinor: Number(mod.priceDeltaMinor),
              })),
            };
          }),
        },
      },
    });

    await connection.commit();
    return {
      orderId,
      orderNumber,
      savedAt: at.toISOString(),
      unchanged: false,
      totals: {
        subtotalMinor: safeMinor(totals.subtotalMinor),
        discountMinor: safeMinor(totals.discountMinor),
        taxMinor: safeMinor(totals.taxMinor),
        totalMinor: safeMinor(totals.totalMinor),
      },
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}
