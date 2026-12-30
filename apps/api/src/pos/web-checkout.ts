import { createHash } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  calculatePosTotals,
  validatePosPayments,
  type PosPaymentInput,
} from '@restaurant/business-logic';
import { uuid } from '../auth/security.js';
import { consumeMysqlSaleIngredients } from '../db/mysql-inventory.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';
import {
  hasOrderItemModifierIdColumn,
  loadModifierGroupsForProducts,
  ModifierValidationError,
  validateSelectedModifiers,
} from './modifiers.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class WebCheckoutError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new WebCheckoutError(400, 'CHECKOUT_VALIDATION', message);
}

function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) invalid(label + ' must be a UUID.');
  return value.toLowerCase();
}

function optionalId(value: unknown, label: string): string | null {
  return value == null || value === '' ? null : id(value, label);
}

function minor(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    invalid(label + ' must be a non-negative integer amount.');
  return Number(value);
}

function text(value: unknown, label: string, max: number): string {
  if (value == null) return '';
  if (typeof value !== 'string' || value.trim().length > max) invalid(label + ' is invalid.');
  return value.trim();
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('Invalid checkout data.');
  return value as Record<string, unknown>;
}

/** Normalize only the fields used by checkout. Prices and tax rates come from MySQL. */
export function parseWebCheckout(value: unknown) {
  const body = record(value);
  const orderType = body.orderType;
  if (orderType !== 'dine_in' && orderType !== 'takeaway' && orderType !== 'delivery')
    invalid('Select dine-in, takeaway or delivery.');
  const tableId = optionalId(body.tableId, 'Table');
  const customerId = optionalId(body.customerId, 'Customer');
  const taxRateId = optionalId(body.taxRateId, 'Tax rate');
  const deliveryRecipient = text(body.deliveryRecipient, 'Delivery recipient', 191);
  const deliveryPhone = text(body.deliveryPhone, 'Delivery phone', 50);
  const deliveryAddress = text(body.deliveryAddress, 'Delivery address', 2000);
  const deliveryFeeMinor = minor(body.deliveryFeeMinor ?? 0, 'Delivery fee');
  const discountMinor = minor(body.discountMinor ?? 0, 'Discount');
  if (orderType === 'dine_in' && !tableId) invalid('Select a dining table.');
  if (orderType !== 'dine_in' && tableId) invalid('A table is only valid for dine-in orders.');
  if (orderType === 'delivery' && (!deliveryRecipient || !deliveryPhone || !deliveryAddress))
    invalid('Delivery requires a recipient, phone and address.');
  if (
    orderType !== 'delivery' &&
    (deliveryFeeMinor || deliveryRecipient || deliveryPhone || deliveryAddress)
  )
    invalid('Delivery details are only valid for delivery orders.');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100)
    invalid('An order must contain 1 to 100 items.');
  const items = body.items.map((value: unknown) => {
    const row = record(value);
    let modifierIds: string[] = [];
    if (row.modifierIds != null) {
      if (!Array.isArray(row.modifierIds)) invalid('Modifier IDs must be an array.');
      modifierIds = row.modifierIds.map((entry) => id(entry, 'Modifier ID'));
    } else if (row.modifiers != null) {
      if (!Array.isArray(row.modifiers)) invalid('Product modifiers must be an array.');
      modifierIds = row.modifiers.map((entry) => {
        if (typeof entry === 'string') return id(entry, 'Modifier ID');
        const mod = record(entry);
        return id(mod.modifierId ?? mod.id, 'Modifier ID');
      });
    }
    if (
      !Number.isSafeInteger(row.quantity) ||
      Number(row.quantity) < 1 ||
      Number(row.quantity) > 999
    )
      invalid('Item quantity must be between 1 and 999.');
    return {
      variantId: id(row.variantId, 'Product variant'),
      quantity: Number(row.quantity),
      notes: text(row.notes, 'Item notes', 2000),
      modifierIds,
    };
  });
  if (new Set(items.map((item) => item.variantId)).size !== items.length)
    invalid('Combine duplicate product lines before checkout.');
  if (!Array.isArray(body.payments) || !body.payments.length || body.payments.length > 10)
    invalid('Enter 1 to 10 payments.');
  const payments = body.payments.map((value: unknown) => {
    const row = record(value);
    if (
      typeof row.method !== 'string' ||
      !['cash', 'card', 'bank_transfer', 'other'].includes(row.method)
    )
      invalid('Select a supported payment method.');
    return {
      method: row.method as PosPaymentInput['method'],
      amountMinor: minor(row.amountMinor, 'Payment'),
      tenderedMinor: minor(row.tenderedMinor, 'Tendered amount'),
    };
  });
  return {
    checkoutKey: id(body.checkoutKey, 'Checkout key'),
    branchId: id(body.branchId, 'Branch'),
    draftOrderId: optionalId(body.draftOrderId, 'Draft order'),
    orderType,
    tableId,
    customerId,
    taxRateId,
    deliveryRecipient,
    deliveryPhone,
    deliveryAddress,
    deliveryFeeMinor,
    discountMinor,
    items,
    payments,
    expectedTotalMinor: minor(body.expectedTotalMinor, 'Expected total'),
  };
}

export type WebCheckoutInput = ReturnType<typeof parseWebCheckout>;

export function webCheckoutHash(actorId: string, input: WebCheckoutInput): string {
  return createHash('sha256').update(JSON.stringify({ actorId, input })).digest('hex');
}

function safeMinor(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    invalid('Order amount exceeds the supported range.');
  return Number(value);
}

async function rows(connection: PoolConnection, sql: string, values: unknown[]) {
  const [result] = await connection.query<RowDataPacket[]>(sql, values);
  return result;
}

/**
 * Create and finalize a web sale in one transaction. The existing inventory service owns
 * recipe expansion, stock locks, movement creation and historical costing.
 */
export async function checkoutWebPos(
  pool: Pool,
  actor: { organizationId: string; userId: string },
  input: WebCheckoutInput,
) {
  const connection = await pool.getConnection();
  const org = actor.organizationId;
  const branch = input.branchId;
  const hash = webCheckoutHash(actor.userId, input);
  try {
    await connection.beginTransaction();
    const [branchRow] = await rows(
      connection,
      "SELECT id,code,name FROM branches WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
      [org, branch],
    );
    if (!branchRow) throw new WebCheckoutError(403, 'BRANCH_DENIED', 'Branch is unavailable.');

    // The branch lock serializes concurrent submissions with the same checkout key.
    const [existing] = await rows(
      connection,
      `SELECT o.id,o.order_number,o.web_checkout_hash,i.id invoice_id,i.invoice_number,i.invoice_snapshot
       FROM orders o JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
       WHERE o.organization_id=? AND o.branch_id=? AND o.web_checkout_key=? FOR UPDATE`,
      [org, branch, input.checkoutKey],
    );
    if (existing) {
      if (existing.web_checkout_hash !== hash)
        throw new WebCheckoutError(
          409,
          'CHECKOUT_KEY_CONFLICT',
          'This checkout key was already used for a different request.',
        );
      await connection.commit();
      return {
        orderId: String(existing.id),
        orderNumber: String(existing.order_number),
        invoiceId: String(existing.invoice_id),
        invoiceNumber: String(existing.invoice_number),
        snapshot:
          typeof existing.invoice_snapshot === 'string'
            ? JSON.parse(existing.invoice_snapshot)
            : existing.invoice_snapshot,
        alreadyFinalized: true,
      };
    }

    // A saved draft is finalized in place. Its item IDs and any print history stay intact.
    const [draft] = input.draftOrderId
      ? await rows(
          connection,
          `SELECT id,order_number,status,payment_status,order_type,customer_id,dining_table_id,
           customer_name_snapshot,customer_phone_snapshot,delivery_address_snapshot,delivery_recipient_name,
           delivery_fee_minor,discount_minor,subtotal_minor,tax_minor,total_minor
           FROM orders WHERE organization_id=? AND branch_id=? AND id=? FOR UPDATE`,
          [org, branch, input.draftOrderId],
        )
      : [];
    if (
      input.draftOrderId &&
      (!draft || draft.status !== 'draft' || draft.payment_status !== 'unpaid')
    )
      throw new WebCheckoutError(
        409,
        'DRAFT_UNAVAILABLE',
        'This draft is unavailable or has already been paid.',
      );
    const draftItems = new Map<string, RowDataPacket>();
    const hasModIdCol = await hasOrderItemModifierIdColumn(connection);
    const draftModifiersByItem = new Map<
      string,
      Array<{ id: string; modifierId: string | null; name: string; priceDeltaMinor: bigint }>
    >();
    if (draft) {
      const previous = await rows(
        connection,
        `SELECT id,product_variant_id,quantity,unit_price_minor,line_total_minor,product_name_snapshot,
         variant_name_snapshot,sku_snapshot,notes,line_discount_minor,tax_minor,tax_rate_basis_points,
         tax_rate_name_snapshot FROM order_items WHERE organization_id=? AND order_id=?`,
        [org, draft.id],
      );
      for (const item of previous) draftItems.set(String(item.product_variant_id), item);
      const [effects] = await rows(
        connection,
        `SELECT (SELECT COUNT(*) FROM order_payments WHERE organization_id=? AND order_id=?) payments,
          (SELECT COUNT(*) FROM customer_invoices WHERE organization_id=? AND order_id=?) invoices,
          (SELECT COUNT(*) FROM stock_movements WHERE organization_id=? AND source_type='sale' AND source_id=?) movements`,
        [org, draft.id, org, draft.id, org, draft.id],
      );
      const existingModRows =
        previous.length > 0
          ? await rows(
              connection,
              hasModIdCol
                ? `SELECT m.id,m.order_item_id,m.modifier_id,m.name_snapshot,m.price_delta_minor
                   FROM order_item_modifiers m JOIN order_items i ON i.organization_id=m.organization_id
                   AND i.id=m.order_item_id WHERE i.organization_id=? AND i.order_id=? ORDER BY m.created_at,m.id`
                : `SELECT m.id,m.order_item_id,m.name_snapshot,m.price_delta_minor
                   FROM order_item_modifiers m JOIN order_items i ON i.organization_id=m.organization_id
                   AND i.id=m.order_item_id WHERE i.organization_id=? AND i.order_id=? ORDER BY m.created_at,m.id`,
              [org, draft.id],
            )
          : [];
      for (const mod of existingModRows) {
        const key = String(mod.order_item_id);
        const list = draftModifiersByItem.get(key) ?? [];
        list.push({
          id: String(mod.id),
          modifierId: hasModIdCol && mod.modifier_id ? String(mod.modifier_id) : null,
          name: String(mod.name_snapshot ?? ''),
          priceDeltaMinor: BigInt(String(mod.price_delta_minor ?? 0)),
        });
        draftModifiersByItem.set(key, list);
      }
      if (
        draftItems.size !== input.items.length ||
        draftItems.size !== previous.length ||
        Number(effects?.payments) ||
        Number(effects?.invoices) ||
        Number(effects?.movements) ||
        draft.order_type !== input.orderType ||
        (draft.customer_id ?? null) !== input.customerId ||
        (draft.dining_table_id ?? null) !== input.tableId ||
        BigInt(String(draft.discount_minor)) !== BigInt(input.discountMinor) ||
        BigInt(String(draft.delivery_fee_minor)) !== BigInt(input.deliveryFeeMinor) ||
        (input.orderType === 'delivery' &&
          (draft.delivery_address_snapshot !== input.deliveryAddress ||
            draft.delivery_recipient_name !== input.deliveryRecipient ||
            draft.customer_phone_snapshot !== input.deliveryPhone))
      )
        throw new WebCheckoutError(
          409,
          'DRAFT_CHANGED',
          'This draft changed. Reopen it before taking payment.',
        );
    }

    const locations = await rows(
      connection,
      "SELECT id FROM stock_locations WHERE organization_id=? AND branch_id=? AND location_type='branch' AND status='active' FOR UPDATE",
      [org, branch],
    );
    if (locations.length !== 1)
      throw new WebCheckoutError(
        409,
        'LOCATION_UNAVAILABLE',
        'This branch needs exactly one active stock location.',
      );
    const locationId = String(locations[0]!.id);
    const customer = input.customerId
      ? (
          await rows(
            connection,
            'SELECT id,name,phone FROM customers WHERE organization_id=? AND id=?',
            [org, input.customerId],
          )
        )[0]
      : undefined;
    if (input.customerId && !customer) invalid('Customer was not found in this organization.');
    const table = input.tableId
      ? (
          await rows(
            connection,
            "SELECT id,table_code FROM dining_tables WHERE organization_id=? AND branch_id=? AND id=? AND status='active'",
            [org, branch, input.tableId],
          )
        )[0]
      : undefined;
    if (input.tableId && !table) invalid('Dining table is not active in this branch.');
    const tax = input.taxRateId
      ? (
          await rows(
            connection,
            'SELECT name,rate_basis_points FROM tax_rates WHERE organization_id=? AND id=?',
            [org, input.taxRateId],
          )
        )[0]
      : undefined;
    if (input.taxRateId && !tax) invalid('The selected tax rate is unavailable.');

    const variants = await rows(
      connection,
      `SELECT v.id,v.product_id,v.code,v.name,v.price_minor,p.name product_name FROM product_variants v
       JOIN products p ON p.organization_id=v.organization_id AND p.id=v.product_id
       WHERE v.organization_id=? AND v.is_active=1 AND p.is_active=1
       AND v.id IN (${input.items.map(() => '?').join(',')}) FOR UPDATE`,
      [org, ...input.items.map((item) => item.variantId)],
    );
    const byId = new Map(variants.map((variant) => [String(variant.id).toLowerCase(), variant]));
    if (byId.size !== input.items.length)
      throw new WebCheckoutError(
        409,
        'PRODUCT_UNAVAILABLE',
        'One or more products are unavailable. Refresh the menu.',
      );
    const modifierGroupsByProduct = await loadModifierGroupsForProducts(
      connection,
      org,
      variants.map((variant) => String(variant.product_id)),
    );
    const priced = input.items.map((item) => {
      const product = byId.get(item.variantId)!;
      const saved = draftItems.get(item.variantId);
      const price = BigInt(String(product.price_minor));
      const taxBps = Number(tax?.rate_basis_points ?? 0);
      const savedMods = saved ? (draftModifiersByItem.get(String(saved.id)) ?? []) : [];
      // Reject paying a draft with unrequested or mismatched persisted modifiers.
      if (saved && savedMods.length > 0 && item.modifierIds.length === 0) {
        throw new WebCheckoutError(
          409,
          'DRAFT_CHANGED',
          'Draft items include modifiers. Reopen the draft before taking payment.',
        );
      }
      let resolvedMods;
      try {
        resolvedMods = validateSelectedModifiers(
          modifierGroupsByProduct.get(String(product.product_id).toLowerCase()),
          item.modifierIds,
        );
      } catch (err) {
        if (err instanceof ModifierValidationError) {
          throw new WebCheckoutError(err.status, err.code, err.message);
        }
        throw err;
      }
      if (saved) {
        const savedKeys = savedMods
          .map((m) => `${(m.modifierId ?? m.id).toLowerCase()}|${m.name}|${m.priceDeltaMinor}`)
          .sort();
        const incomingKeys = resolvedMods
          .map((m) => `${m.modifierId.toLowerCase()}|${m.name}|${m.priceDeltaMinor}`)
          .sort();
        if (
          savedKeys.length !== incomingKeys.length ||
          !savedKeys.every((val, idx) => val === incomingKeys[idx])
        ) {
          throw new WebCheckoutError(
            409,
            'DRAFT_CHANGED',
            'Draft item modifiers changed. Reopen the draft before taking payment.',
          );
        }
      }
      if (
        draft &&
        (!saved ||
          Number(saved.quantity) !== item.quantity ||
          String(saved.notes ?? '') !== item.notes ||
          BigInt(String(saved.unit_price_minor)) !== price ||
          Number(saved.tax_rate_basis_points) !== taxBps ||
          (saved.tax_rate_name_snapshot ?? null) !== (tax?.name ?? null))
      )
        throw new WebCheckoutError(
          409,
          'DRAFT_CHANGED',
          'Draft items or menu prices changed. Review the draft on its original POS.',
        );
      return {
        ...item,
        id: saved ? String(saved.id) : uuid(),
        modifiers: resolvedMods.map((mod) => ({
          id: saved
            ? (savedMods.find(
                (entry) =>
                  (entry.modifierId ?? entry.id).toLowerCase() === mod.modifierId.toLowerCase(),
              )?.id ?? uuid())
            : uuid(),
          modifierId: mod.modifierId,
          name: mod.name,
          priceDeltaMinor: mod.priceDeltaMinor,
        })),
        product: saved
          ? {
              ...product,
              product_name: saved.product_name_snapshot ?? '',
              name: saved.variant_name_snapshot ?? '',
              code: saved.sku_snapshot ?? '',
            }
          : product,
        unitPriceMinor: price,
        taxRateBasisPoints: taxBps,
      };
    });
    const totals = calculatePosTotals(
      priced,
      BigInt(input.discountMinor),
      BigInt(input.deliveryFeeMinor),
    );
    if (totals.totalMinor !== BigInt(input.expectedTotalMinor))
      throw new WebCheckoutError(
        409,
        'TOTAL_CHANGED',
        'Menu prices or totals changed. Refresh the menu and review the order.',
      );
    if (
      draft &&
      (BigInt(String(draft.subtotal_minor)) !== totals.subtotalMinor ||
        BigInt(String(draft.tax_minor)) !== totals.taxMinor ||
        BigInt(String(draft.total_minor)) !== totals.totalMinor)
    )
      throw new WebCheckoutError(
        409,
        'DRAFT_CHANGED',
        'The saved draft total changed. Review it on its original POS.',
      );
    let payments: ReturnType<typeof validatePosPayments>;
    try {
      payments = validatePosPayments(
        totals.totalMinor,
        input.payments.map((payment) => ({
          method: payment.method,
          amountMinor: BigInt(payment.amountMinor),
          tenderedMinor: BigInt(payment.tenderedMinor),
        })),
      );
    } catch (error) {
      invalid(error instanceof Error ? error.message : 'Check the payments.');
    }

    const at = new Date();
    const orderId = draft ? String(draft.id) : uuid();
    const orderNumber = draft
      ? String(draft.order_number)
      : String(branchRow.code) +
        '-' +
        at.toISOString().slice(2, 10).replaceAll('-', '') +
        '-' +
        orderId.slice(0, 8).toUpperCase();
    if (draft) {
      await connection.query(
        "UPDATE orders SET web_checkout_key=?,web_checkout_hash=?,updated_at=? WHERE organization_id=? AND branch_id=? AND id=? AND status='draft'",
        [input.checkoutKey, hash, at, org, branch, orderId],
      );
    } else {
      await connection.query(
        `INSERT INTO orders(id,organization_id,branch_id,device_id,order_number,order_type,status,customer_id,dining_table_id,
       subtotal_minor,tax_minor,total_minor,idempotency_key,customer_name_snapshot,customer_phone_snapshot,
       delivery_address_snapshot,delivery_recipient_name,delivery_fee_minor,discount_minor,payment_status,
       created_by,checkout_channel,web_checkout_key,web_checkout_hash,created_at,updated_at)
       VALUES(?,?,?,NULL,?,?,'draft',?,?,?,?,?,?,?,?,?,?,?,?,'unpaid',?,'web',?,?,?,?)`,
        [
          orderId,
          org,
          branch,
          orderNumber,
          input.orderType,
          input.customerId,
          input.tableId,
          safeMinor(totals.subtotalMinor),
          safeMinor(totals.taxMinor),
          safeMinor(totals.totalMinor),
          input.checkoutKey,
          customer?.name ?? null,
          input.orderType === 'delivery' ? input.deliveryPhone : (customer?.phone ?? null),
          input.orderType === 'delivery' ? input.deliveryAddress : null,
          input.orderType === 'delivery' ? input.deliveryRecipient : null,
          input.deliveryFeeMinor,
          input.discountMinor,
          actor.userId,
          input.checkoutKey,
          hash,
          at,
          at,
        ],
      );
      for (const line of totals.lines) {
        const item = priced.find((entry) => entry.id === line.id)!;
        await connection.query(
          `INSERT INTO order_items(id,organization_id,order_id,product_variant_id,quantity,unit_price_minor,line_total_minor,
         product_name_snapshot,variant_name_snapshot,sku_snapshot,notes,line_discount_minor,tax_minor,tax_rate_basis_points,
         tax_rate_name_snapshot,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            line.id,
            org,
            orderId,
            item.variantId,
            item.quantity,
            safeMinor(item.unitPriceMinor),
            safeMinor(line.totalMinor),
            item.product.product_name,
            item.product.name,
            item.product.code,
            item.notes || null,
            safeMinor(line.discountMinor),
            safeMinor(line.taxMinor),
            item.taxRateBasisPoints,
            tax?.name ?? null,
            at,
            at,
          ],
        );
        for (const mod of item.modifiers) {
          if (hasModIdCol) {
            await connection.query(
              `INSERT INTO order_item_modifiers(id,organization_id,order_item_id,modifier_id,name_snapshot,price_delta_minor,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?)`,
              [
                mod.id,
                org,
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
              [mod.id, org, line.id, mod.name, mod.priceDeltaMinor.toString(), at, at],
            );
          }
        }
      }
      if (input.orderType === 'delivery') {
        await connection.query(
          `INSERT INTO delivery_details(id,organization_id,order_id,address,recipient_name,recipient_phone,delivery_fee_minor,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'pending',?,?)`,
          [
            uuid(),
            org,
            orderId,
            input.deliveryAddress,
            input.deliveryRecipient,
            input.deliveryPhone,
            input.deliveryFeeMinor,
            at,
            at,
          ],
        );
      }
    }

    let result:
      | {
          orderId: string;
          orderNumber: string;
          invoiceId: string;
          invoiceNumber: string;
          snapshot: unknown;
          alreadyFinalized: boolean;
        }
      | undefined;
    await consumeMysqlSaleIngredients(
      pool,
      { organizationId: org, branchId: branch, locationId, orderId },
      async (tx, issuedAt, committedInventory) => {
        const [branding] = await rows(
          tx,
          `SELECT org.currency_code,b.name branch_name,u.display_name cashier_name,
         COALESCE((SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='business_name'),
          (SELECT value FROM system_settings WHERE organization_id=org.id AND setting_key='business_name'),org.name) restaurant_name,
         (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='address') branch_address,
         (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='phone') branch_phone,
         (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='invoice_footer') invoice_footer
         FROM organizations org JOIN branches b ON b.organization_id=org.id AND b.id=?
         JOIN users u ON u.organization_id=org.id AND u.id=? WHERE org.id=?`,
          [branch, actor.userId, org],
        );
        if (!branding)
          throw new WebCheckoutError(
            409,
            'CHECKOUT_UNAVAILABLE',
            'Checkout configuration is unavailable.',
          );
        const invoiceId = uuid();
        const invoiceNumber =
          String(branchRow.code) +
          '-' +
          issuedAt.toISOString().slice(0, 10).replaceAll('-', '') +
          '-' +
          orderId.slice(0, 8).toUpperCase();
        const paymentSnapshots = [];
        for (const payment of payments) {
          const paymentId = uuid();
          await tx.query(
            `INSERT INTO order_payments(id,organization_id,order_id,amount_minor,method,status,paid_at,tendered_minor,reference,created_at,updated_at)
           VALUES(?,?,?,?,?,'paid',?,?,NULL,?,?)`,
            [
              paymentId,
              org,
              orderId,
              payment.amountMinor.toString(),
              payment.method,
              issuedAt,
              payment.tenderedMinor.toString(),
              issuedAt,
              issuedAt,
            ],
          );
          paymentSnapshots.push({
            id: paymentId,
            method: payment.method,
            amountMinor: payment.amountMinor.toString(),
            tenderedMinor: payment.tenderedMinor.toString(),
            changeMinor: payment.changeMinor.toString(),
            paidAt: issuedAt.toISOString(),
          });
        }
        const snapshot = {
          organizationId: org,
          branchId: branch,
          orderId,
          orderNumber,
          invoiceNumber,
          issuedAt: issuedAt.toISOString(),
          orderType: input.orderType,
          tableId: input.tableId,
          tableCode: table?.table_code ?? null,
          customer: {
            name: draft ? (draft.customer_name_snapshot ?? null) : (customer?.name ?? null),
            phone: draft
              ? (draft.customer_phone_snapshot ?? null)
              : input.orderType === 'delivery'
                ? input.deliveryPhone
                : (customer?.phone ?? null),
            deliveryAddress: input.orderType === 'delivery' ? input.deliveryAddress : null,
            deliveryRecipient: input.orderType === 'delivery' ? input.deliveryRecipient : null,
          },
          currencyCode: String(branding.currency_code),
          subtotalMinor: totals.subtotalMinor.toString(),
          discountMinor: totals.discountMinor.toString(),
          taxMinor: totals.taxMinor.toString(),
          deliveryFeeMinor: totals.deliveryFeeMinor.toString(),
          totalMinor: totals.totalMinor.toString(),
          items: totals.lines.map((line) => {
            const item = priced.find((entry) => entry.id === line.id)!;
            const saved = draftItems.get(item.variantId);
            return {
              id: line.id,
              productVariantId: item.variantId,
              productName: String(item.product.product_name),
              variantName: String(item.product.name),
              sku: String(item.product.code),
              quantity: item.quantity,
              unitPriceMinor: item.unitPriceMinor.toString(),
              lineTotalMinor: saved ? String(saved.line_total_minor) : line.totalMinor.toString(),
              discountMinor: saved
                ? String(saved.line_discount_minor)
                : line.discountMinor.toString(),
              taxMinor: saved ? String(saved.tax_minor) : line.taxMinor.toString(),
              taxRateBasisPoints: item.taxRateBasisPoints,
              taxRateName: tax?.name ?? null,
              notes: item.notes || null,
              modifiers: item.modifiers.map((mod) => ({
                id: mod.id,
                modifierId: mod.modifierId,
                name: mod.name,
                priceDeltaMinor: mod.priceDeltaMinor.toString(),
              })),
            };
          }),
          payments: paymentSnapshots,
          cashierId: actor.userId,
          restaurantName: String(branding.restaurant_name),
          branchName: String(branding.branch_name),
          branchAddress: branding.branch_address ?? null,
          branchPhone: branding.branch_phone ?? null,
          cashierName: String(branding.cashier_name),
          footer: branding.invoice_footer ?? null,
          paperWidthMm: 80,
          paidMinor: payments.reduce((sum, payment) => sum + payment.amountMinor, 0n).toString(),
          outstandingMinor: '0',
          changeMinor: payments.reduce((sum, payment) => sum + payment.changeMinor, 0n).toString(),
        };
        await tx.query(
          `INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,issued_at,invoice_snapshot,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
          [
            invoiceId,
            org,
            branch,
            orderId,
            invoiceNumber,
            totals.totalMinor.toString(),
            issuedAt,
            JSON.stringify(snapshot),
            issuedAt,
            issuedAt,
          ],
        );
        await tx.query(
          "UPDATE orders SET status='completed',payment_status='paid',updated_at=? WHERE organization_id=? AND branch_id=? AND id=?",
          [issuedAt, org, branch, orderId],
        );
        for (const [from, to] of [
          ['draft', 'finalized'],
          ['finalized', 'completed'],
        ]) {
          await tx.query(
            `INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?)`,
            [uuid(), org, orderId, from, to, actor.userId, issuedAt, issuedAt, issuedAt],
          );
        }
        await tx.query(
          `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'pos.order.finalize','order',?,?,?,?,?)`,
          [
            uuid(),
            org,
            actor.userId,
            orderId,
            JSON.stringify({
              invoiceId,
              invoiceNumber,
              source: 'web',
              paymentCount: payments.length,
            }),
            issuedAt,
            issuedAt,
            issuedAt,
          ],
        );
        await tx.query(
          `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
           VALUES(?,?,?,'pos.order.complete','order',?,'{"source":"web_checkout"}',?,?,?)`,
          [uuid(), org, actor.userId, orderId, issuedAt, issuedAt, issuedAt],
        );

        const originDeviceId = webOriginDeviceId(org, branch);
        const occurredIso = issuedAt.toISOString();
        const finalizedEventId = uuid();
        const invoiceEventId = uuid();
        const completedEventId = uuid();
        const syncItems = totals.lines.map((line) => {
          const item = priced.find((entry) => entry.id === line.id)!;
          const saved = draftItems.get(item.variantId);
          return {
            id: line.id,
            productVariantId: item.variantId,
            skuSnapshot: String(item.product.code),
            productNameSnapshot: String(item.product.product_name),
            variantNameSnapshot: String(item.product.name),
            quantity: item.quantity,
            unitPriceMinor: safeMinor(item.unitPriceMinor),
            lineTotalMinor: safeMinor(
              saved ? BigInt(String(saved.line_total_minor)) : line.totalMinor,
            ),
            discountMinor: safeMinor(
              saved ? BigInt(String(saved.line_discount_minor)) : line.discountMinor,
            ),
            taxMinor: safeMinor(saved ? BigInt(String(saved.tax_minor)) : line.taxMinor),
            taxRateBasisPoints: item.taxRateBasisPoints,
            taxRateNameSnapshot: tax?.name ?? null,
            notes: item.notes || null,
            modifiers: item.modifiers.map((mod) => ({
              id: mod.id,
              nameSnapshot: mod.name,
              priceDeltaMinor: safeMinor(mod.priceDeltaMinor),
            })),
          };
        });
        const syncPayments = paymentSnapshots.map((p) => ({
          id: p.id,
          amountMinor: safeMinor(BigInt(p.amountMinor)),
          method: p.method,
          status: 'paid',
          paidAt: p.paidAt,
          tenderedMinor: safeMinor(BigInt(p.tenderedMinor)),
          changeMinor: safeMinor(BigInt(p.changeMinor)),
        }));
        const customerNameSnap = draft
          ? draft.customer_name_snapshot == null
            ? null
            : String(draft.customer_name_snapshot)
          : (customer?.name ?? null);
        const customerPhoneSnap = draft
          ? draft.customer_phone_snapshot == null
            ? null
            : String(draft.customer_phone_snapshot)
          : input.orderType === 'delivery'
            ? input.deliveryPhone
            : (customer?.phone ?? null);
        const deliveryAddrSnap = input.orderType === 'delivery' ? input.deliveryAddress : null;

        await publishWebSyncEvent(tx, {
          id: finalizedEventId,
          organizationId: org,
          branchId: branch,
          actorUserId: actor.userId,
          eventType: 'order.finalized',
          aggregateType: 'order',
          aggregateId: orderId,
          occurredAt: issuedAt,
          payload: {
            contractVersion: 2,
            organizationId: org,
            branchId: branch,
            deviceId: originDeviceId,
            sourceTransactionId: orderId,
            eventId: finalizedEventId,
            idempotencyKey: finalizedEventId,
            finalizedAt: occurredIso,
            orderNumber,
            orderType: input.orderType,
            customerId: input.customerId,
            tableId: input.tableId,
            stockLocationId: locationId,
            createdBy: actor.userId,
            actorUserId: actor.userId,
            paymentStatus: 'paid',
            customerNameSnapshot: customerNameSnap,
            customerPhoneSnapshot: customerPhoneSnap,
            deliveryAddressSnapshot: deliveryAddrSnap,
            subtotalMinor: safeMinor(totals.subtotalMinor),
            discountMinor: safeMinor(totals.discountMinor),
            taxMinor: safeMinor(totals.taxMinor),
            deliveryFeeMinor: safeMinor(totals.deliveryFeeMinor),
            serviceChargeMinor: 0,
            totalMinor: safeMinor(totals.totalMinor),
            currencyCode: String(branding.currency_code),
            ...(input.orderType === 'delivery'
              ? {
                  delivery: {
                    address: input.deliveryAddress,
                    recipientName: input.deliveryRecipient,
                    recipientPhone: input.deliveryPhone,
                    deliveryFeeMinor: input.deliveryFeeMinor,
                    status: 'pending',
                  },
                }
              : {}),
            items: syncItems,
            payments: syncPayments,
            recipeSnapshots: committedInventory.recipeSnapshots,
            inventoryMovements: committedInventory.inventoryMovements,
            inventoryResults: committedInventory.inventoryResults,
            invoice: {
              id: invoiceId,
              invoiceNumber,
              totalMinor: safeMinor(totals.totalMinor),
              issuedAt: occurredIso,
            },
          },
        });

        await publishWebSyncEvent(tx, {
          id: invoiceEventId,
          organizationId: org,
          branchId: branch,
          actorUserId: actor.userId,
          eventType: 'invoice.issued',
          aggregateType: 'customer_invoice',
          aggregateId: invoiceId,
          occurredAt: issuedAt,
          payload: {
            contractVersion: 2,
            organizationId: org,
            branchId: branch,
            deviceId: originDeviceId,
            sourceTransactionId: orderId,
            eventId: invoiceEventId,
            idempotencyKey: invoiceEventId,
            invoiceId,
            invoiceNumber,
            issuedAt: occurredIso,
            totalMinor: safeMinor(totals.totalMinor),
            dependsOnEventId: finalizedEventId,
            order: {
              id: orderId,
              orderNumber,
              orderType: input.orderType,
              status: 'completed',
              tableId: input.tableId,
              tableCode: table?.table_code ?? null,
              customerId: input.customerId,
              customerNameSnapshot: customerNameSnap,
              customerPhoneSnapshot: customerPhoneSnap,
              deliveryAddressSnapshot: deliveryAddrSnap,
              deliveryRecipientName:
                input.orderType === 'delivery' ? input.deliveryRecipient : null,
              currencyCode: String(branding.currency_code),
              subtotalMinor: safeMinor(totals.subtotalMinor),
              discountMinor: safeMinor(totals.discountMinor),
              taxMinor: safeMinor(totals.taxMinor),
              deliveryFeeMinor: safeMinor(totals.deliveryFeeMinor),
              totalMinor: safeMinor(totals.totalMinor),
              restaurantName: String(branding.restaurant_name),
              branchName: String(branding.branch_name),
              branchAddress: branding.branch_address ?? null,
              branchPhone: branding.branch_phone ?? null,
              cashierName: String(branding.cashier_name),
              footer: branding.invoice_footer ?? null,
            },
            items: syncItems,
            payments: syncPayments,
          },
        });

        await publishWebSyncEvent(tx, {
          id: completedEventId,
          organizationId: org,
          branchId: branch,
          actorUserId: actor.userId,
          eventType: 'order.completed',
          aggregateType: 'order',
          aggregateId: orderId,
          occurredAt: issuedAt,
          payload: {
            contractVersion: 2,
            organizationId: org,
            branchId: branch,
            deviceId: originDeviceId,
            sourceTransactionId: orderId,
            eventId: completedEventId,
            idempotencyKey: completedEventId,
            occurredAt: occurredIso,
            orderId,
            orderNumber,
            previousStatus: 'finalized',
            status: 'completed',
            actorUserId: actor.userId,
            auditId: uuid(),
            dependsOnEventId: finalizedEventId,
          },
        });

        result = {
          orderId,
          orderNumber,
          invoiceId,
          invoiceNumber,
          snapshot,
          alreadyFinalized: false,
        };
      },
      connection,
    );
    if (!result) throw new Error('Checkout did not create an invoice.');
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}
