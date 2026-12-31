import { Router, type Request } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import {
  matchesInventoryUnit,
  parseScaledDecimal,
  STANDARD_INVENTORY_UNITS,
  validatePosPayments,
} from '@restaurant/business-logic';
import {
  assertBranchAccess,
  authenticate,
  requirePermission,
  sendError,
} from '../auth/middleware.js';
import { csrfGuard } from '../auth/routes.js';
import { getMysqlPool } from '../db/mysql.js';
import { adjustMysqlStock, consumeMysqlSaleIngredients } from '../db/mysql-inventory.js';
import { uuid } from '../auth/security.js';
import { loadPosRequirements, isPosProductAvailable } from './catalog-availability.js';
import { loadPosDraft } from './load-draft.js';
import { PosDraftError, savePosDraft } from './save-draft.js';
import { webCheckoutRouter } from './web-checkout-routes.js';
import { resolveDisplayRestaurantName } from './web-kitchen-print.js';
import { loadModifierGroupsForProducts } from './modifiers.js';
import { voidPosOrder, VoidOrderError } from './void-order.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';

export const posRouter = Router();
posRouter.use('/web', webCheckoutRouter);
const apiNow = () => new Date();

function requestId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[a-f\d-]{36}$/i.test(value))
    throw new TypeError(`${label} must be a UUID`);
  return value;
}

function minorValue(value: unknown, label: string): bigint {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new TypeError(`${label} must be a non-negative integer minor currency amount`);
  return BigInt(Number(value));
}

async function assertPosScope(request: Request) {
  const auth = request.auth!;
  if (!auth.branch || !auth.device)
    throw new Error('Registered branch POS device context is required');
  if (!(await assertBranchAccess(auth, auth.branch))) throw new Error('Branch access denied');
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT l.id location_id,b.code branch_code FROM branches b
     JOIN devices d ON d.organization_id=b.organization_id AND d.branch_id=b.id
     JOIN stock_locations l ON l.organization_id=b.organization_id AND l.branch_id=b.id
     WHERE b.organization_id=? AND b.id=? AND d.id=? AND d.status='active' AND b.status='active'
      AND l.location_type='branch' AND l.status='active'`,
    [auth.org, auth.branch, auth.device],
  );
  if (rows.length !== 1)
    throw new Error('Registered POS device has no unique active branch stock location');
  return {
    auth,
    locationId: String(rows[0]!.location_id),
    branchCode: String(rows[0]!.branch_code),
  };
}

function safeMinor(value: unknown): number {
  const minor = BigInt(String(value ?? 0));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < 0n)
    throw new RangeError('Cloud POS amount exceeds the supported integer range');
  return Number(minor);
}

function safeScaled(value: unknown): number {
  const scaled = parseScaledDecimal(String(value ?? 0));
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER) || scaled < BigInt(Number.MIN_SAFE_INTEGER))
    throw new RangeError('Inventory quantity exceeds the supported display range');
  return Number(scaled);
}

posRouter.get(
  '/inventory',
  authenticate,
  requirePermission('inventory.view'),
  async (request, response, next) => {
    try {
      const { auth, locationId } = await assertPosScope(request);
      const requestedLocation = request.query.locationId;
      if (requestedLocation && requestedLocation !== locationId)
        return sendError(
          response,
          403,
          'LOCATION_DENIED',
          'This POS can only view its assigned branch stock location',
        );
      const pool = getMysqlPool();
      const [
        [locations],
        [ingredients],
        [movements],
        [purchases],
        [wastage],
        [adjustments],
        [units],
      ] = await Promise.all([
        pool.query<RowDataPacket[]>(
          "SELECT id,name,branch_id,location_type FROM stock_locations WHERE organization_id=? AND id=? AND status='active'",
          [auth.org, locationId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT i.id,i.code,i.name,i.description,i.base_unit_id,u.code unit_code,u.name unit_name,
             i.minimum_stock,i.reorder_level,i.is_active,i.purchase_unit_id,COALESCE(b.quantity,0) quantity,
             COALESCE(c.average_cost_paisa,0) average_cost_paisa,COALESCE(c.inventory_value_minor,0) inventory_value_minor,
             l.id location_id,l.name location_name
             FROM ingredients i JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
             JOIN stock_locations l ON l.organization_id=i.organization_id AND l.id=?
             LEFT JOIN inventory_balances b ON b.organization_id=i.organization_id AND b.location_id=l.id AND b.ingredient_id=i.id
             LEFT JOIN inventory_costs c ON c.organization_id=i.organization_id AND c.location_id=l.id AND c.ingredient_id=i.id
             WHERE i.organization_id=? ORDER BY i.name`,
          [locationId, auth.org],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT m.id,m.ingredient_id,i.name ingredient_name,m.quantity_delta,m.unit_cost_paisa,m.source_type,m.source_id,m.occurred_at
             FROM stock_movements m JOIN ingredients i ON i.organization_id=m.organization_id AND i.id=m.ingredient_id
             WHERE m.organization_id=? AND m.location_id=? ORDER BY m.occurred_at DESC LIMIT 30`,
          [auth.org, locationId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,invoice_number,invoiced_at,status FROM purchase_invoices WHERE organization_id=? AND destination_location_id=? ORDER BY invoiced_at DESC LIMIT 10',
          [auth.org, locationId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,wastage_number,reason,created_at FROM stock_wastage WHERE organization_id=? AND location_id=? ORDER BY created_at DESC LIMIT 10',
          [auth.org, locationId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,adjustment_number,reason,created_at FROM stock_adjustments WHERE organization_id=? AND location_id=? ORDER BY created_at DESC LIMIT 10',
          [auth.org, locationId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,code,name,dimension FROM units WHERE organization_id=? ORDER BY name',
          [auth.org],
        ),
      ]);
      response.json({
        dataSource: 'cloud',
        locations: locations.map((row) => ({
          id: String(row.id),
          name: String(row.name),
          branch_id: row.branch_id ? String(row.branch_id) : null,
          location_type: String(row.location_type),
        })),
        locationId,
        ingredients: ingredients.map((row) => ({
          id: String(row.id),
          code: String(row.code),
          name: String(row.name),
          description: row.description ? String(row.description) : null,
          base_unit_id: String(row.base_unit_id),
          unit_code: String(row.unit_code),
          unit_name: String(row.unit_name),
          minimum_stock_scaled: safeScaled(row.minimum_stock),
          reorder_level_scaled: safeScaled(row.reorder_level),
          is_active: Number(row.is_active),
          purchase_unit_id: row.purchase_unit_id ? String(row.purchase_unit_id) : null,
          quantity_scaled: safeScaled(row.quantity),
          average_cost_scaled: safeScaled(row.average_cost_paisa),
          inventory_value_minor: safeMinor(row.inventory_value_minor),
          location_id: String(row.location_id),
          location_name: String(row.location_name),
        })),
        movements: movements.map((row) => ({
          id: String(row.id),
          ingredient_id: String(row.ingredient_id),
          ingredient_name: String(row.ingredient_name),
          quantity_delta_scaled: safeScaled(row.quantity_delta),
          unit_cost_scaled: safeScaled(row.unit_cost_paisa),
          source_type: String(row.source_type),
          source_id: String(row.source_id),
          occurred_at: row.occurred_at,
        })),
        purchases,
        wastage,
        adjustments,
        units,
      });
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.post(
  '/inventory/ingredients',
  authenticate,
  requirePermission('ingredients.create'),
  async (request, response, next) => {
    const pool = getMysqlPool();
    const connection = await pool.getConnection().catch(next);
    if (!connection) return;
    try {
      const { auth } = await assertPosScope(request);
      const body = request.body as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
      const standard = STANDARD_INVENTORY_UNITS.find((unit) => body.standardUnit === unit.code);
      let unitId = standard ? '' : requestId(body.unitId, 'Base unit ID');
      if (!name || name.length > 191 || !code || code.length > 64)
        return sendError(response, 400, 'INGREDIENT_INVALID', 'Enter a name and a valid SKU.');
      await connection.beginTransaction();
      if (standard) {
        const [available] = await connection.query<RowDataPacket[]>(
          'SELECT id,code,name FROM units WHERE organization_id=? FOR UPDATE',
          [auth.org],
        );
        const match = available.find((unit) =>
          matchesInventoryUnit({ code: String(unit.code), name: String(unit.name) }, standard),
        );
        if (match) unitId = String(match.id);
        else {
          unitId = uuid();
          const at = new Date();
          await connection.query(
            'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
            [unitId, auth.org, standard.code, standard.name, standard.dimension, at, at],
          );
        }
      }
      const [units] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM units WHERE organization_id=? AND id=?',
        [auth.org, unitId],
      );
      if (!units.length) {
        await connection.rollback();
        return sendError(response, 400, 'UNIT_INVALID', 'Select a unit in this organization.');
      }
      const id = uuid();
      const at = new Date();
      await connection.query(
        `INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,purchase_unit_id,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,1,?,?)`,
        [id, auth.org, code, name, unitId, unitId, at, at],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          'ingredient.created',
          'ingredient',
          id,
          JSON.stringify({ branchId: auth.branch, deviceId: auth.device, unitId }),
          at,
          at,
          at,
        ],
      );
      if (auth.branch) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId: auth.branch,
          actorUserId: auth.sub,
          eventType: 'ingredient.created',
          aggregateType: 'ingredient',
          aggregateId: id,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId: auth.branch,
            deviceId: webOriginDeviceId(auth.org, auth.branch),
            sourceTransactionId: id,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'ingredient',
            entityId: id,
            operation: 'created',
            actorUserId: auth.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id,
              code,
              name,
              baseUnitId: unitId,
              purchaseUnitId: unitId,
              description: null,
              minimumStockScaled: 0,
              reorderLevelScaled: 0,
              active: true,
              createdAt: atIso,
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return response.status(201).json({ ingredient: { id, unitId } });
    } catch (error) {
      await connection.rollback();
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY')
        return sendError(response, 409, 'INGREDIENT_DUPLICATE', 'This SKU already exists.');
      return next(error);
    } finally {
      connection.release();
    }
  },
);

posRouter.post(
  '/inventory/adjustments',
  authenticate,
  requirePermission('stock.adjust'),
  async (request, response, next) => {
    try {
      const { auth, locationId } = await assertPosScope(request);
      const body = request.body as Record<string, unknown>;
      const ingredientId = requestId(body.ingredientId, 'Ingredient ID');
      const quantity = typeof body.quantity === 'string' ? body.quantity.trim() : '';
      const unitCostPaisa = typeof body.unitCostPaisa === 'string' ? body.unitCostPaisa.trim() : '';
      const direction = body.direction;
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '';
      if (!quantity || !unitCostPaisa || !['increase', 'decrease'].includes(String(direction)))
        return sendError(
          response,
          400,
          'INVENTORY_ADJUSTMENT_INVALID',
          'Enter quantity, unit cost and adjustment direction',
        );
      if (!['correction', 'opening_balance', 'other'].includes(reason))
        return sendError(
          response,
          400,
          'INVENTORY_ADJUSTMENT_REASON_INVALID',
          'Select a valid adjustment reason',
        );
      try {
        if (parseScaledDecimal(quantity) <= 0n || parseScaledDecimal(unitCostPaisa) < 0n)
          throw new RangeError('Quantity must be positive and unit cost cannot be negative');
      } catch (error) {
        return sendError(
          response,
          400,
          'INVENTORY_ADJUSTMENT_INVALID',
          error instanceof Error ? error.message : 'Enter a valid quantity and cost',
        );
      }
      const adjustment = await adjustMysqlStock(getMysqlPool(), {
        organizationId: auth.org,
        branchId: auth.branch!,
        locationId,
        ingredientId,
        actorUserId: auth.sub,
        deviceId: auth.device!,
        quantity,
        unitCostPaisa,
        direction: direction as 'increase' | 'decrease',
        reason,
        notes,
      });
      return response.status(201).json({ adjustment });
    } catch (error) {
      if (error instanceof RangeError)
        return sendError(response, 400, 'INVENTORY_ADJUSTMENT_INVALID', error.message);
      if (error instanceof Error && /outside the authorized branch/.test(error.message))
        return sendError(response, 403, 'LOCATION_DENIED', error.message);
      return next(error);
    }
  },
);

posRouter.post(
  '/orders/:orderId/finalize',
  authenticate,
  requirePermission('pos.order.finalize'),
  async (request, response, next) => {
    try {
      const { auth, locationId, branchCode } = await assertPosScope(request);
      const orderId = requestId(request.params.orderId, 'Order ID');
      const body = request.body as Record<string, unknown>;
      if (!Array.isArray(body.payments) || body.payments.length < 1 || body.payments.length > 10)
        return sendError(response, 400, 'PAYMENTS_INVALID', 'Enter one or more valid payments');
      const payments = body.payments.map((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new TypeError('Invalid payment entry');
        const row = raw as Record<string, unknown>;
        if (!['cash', 'card', 'bank_transfer', 'other'].includes(String(row.method)))
          throw new TypeError('Unsupported payment method');
        return {
          id: row.id ? requestId(row.id, 'Payment ID') : uuid(),
          method: row.method as 'cash' | 'card' | 'bank_transfer' | 'other',
          amountMinor: minorValue(row.amountMinor, 'Payment amount'),
          tenderedMinor: minorValue(row.tenderedMinor, 'Tendered amount'),
        };
      });

      const pool = getMysqlPool();
      const [alreadyRows] = await pool.query<RowDataPacket[]>(
        `SELECT i.id invoice_id,i.invoice_number FROM orders o JOIN customer_invoices i
          ON i.organization_id=o.organization_id AND i.order_id=o.id
         WHERE o.organization_id=? AND o.branch_id=? AND (o.device_id IS NULL OR o.device_id=?) AND o.id=? AND o.status IN ('finalized','completed')`,
        [auth.org, auth.branch, auth.device, orderId],
      );
      if (alreadyRows[0])
        return response.json({
          invoiceId: String(alreadyRows[0].invoice_id),
          invoiceNumber: String(alreadyRows[0].invoice_number),
          alreadyFinalized: true,
        });

      let result: { invoiceId: string; invoiceNumber: string; snapshot: unknown } | undefined;
      await consumeMysqlSaleIngredients(
        pool,
        {
          organizationId: auth.org,
          branchId: auth.branch!,
          locationId,
          orderId,
        },
        async (connection, at, committedInventory) => {
          const [orderRows] = await connection.query<RowDataPacket[]>(
            `SELECT o.order_number,o.order_type,o.customer_id,o.dining_table_id,o.customer_name_snapshot,o.customer_phone_snapshot,
             delivery_address_snapshot,delivery_recipient_name,delivery_fee_minor,discount_minor,
             subtotal_minor,tax_minor,total_minor,org.currency_code,
             COALESCE(
               (SELECT NULLIF(TRIM(value),'') FROM branch_settings WHERE organization_id=org.id AND branch_id=o.branch_id AND setting_key='business_name' LIMIT 1),
               (SELECT NULLIF(TRIM(value),'') FROM system_settings WHERE organization_id=org.id AND setting_key='business_name' LIMIT 1),
               (SELECT NULLIF(TRIM(value),'') FROM branch_settings WHERE organization_id=org.id AND branch_id=o.branch_id AND setting_key='restaurant_name' LIMIT 1),
               NULLIF(TRIM(org.name),'')
             ) restaurant_name,
             (SELECT name FROM branches WHERE organization_id=o.organization_id AND id=o.branch_id) branch_name,
             (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=o.branch_id AND setting_key='address') branch_address,
             (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=o.branch_id AND setting_key='phone') branch_phone,
             (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=o.branch_id AND setting_key='invoice_footer') invoice_footer,
             (SELECT table_code FROM dining_tables WHERE organization_id=o.organization_id AND branch_id=o.branch_id AND id=o.dining_table_id) table_code,
             (SELECT display_name FROM users WHERE organization_id=o.organization_id AND id=?) cashier_name
             FROM orders o JOIN organizations org ON org.id=o.organization_id
             WHERE o.organization_id=? AND o.branch_id=? AND (o.device_id IS NULL OR o.device_id=?) AND o.id=? FOR UPDATE`,
            [auth.sub, auth.org, auth.branch, auth.device, orderId],
          );
          const order = orderRows[0];
          if (!order) throw new Error('Draft order is unavailable to this POS device');
          if (
            String(order.order_type) === 'delivery' &&
            (!String(order.delivery_recipient_name ?? '').trim() ||
              !String(order.customer_phone_snapshot ?? '').trim() ||
              !String(order.delivery_address_snapshot ?? '').trim())
          ) {
            throw new Error('DELIVERY_DETAILS_REQUIRED');
          }
          const validated = validatePosPayments(BigInt(String(order.total_minor)), payments);
          const [itemRows] = await connection.query<RowDataPacket[]>(
            `SELECT id,product_variant_id,quantity,unit_price_minor,line_total_minor,product_name_snapshot,
             variant_name_snapshot,sku_snapshot,notes,line_discount_minor,tax_minor,tax_rate_basis_points,
             tax_rate_name_snapshot FROM order_items WHERE organization_id=? AND order_id=? ORDER BY id`,
            [auth.org, orderId],
          );
          const issuedAt = at;
          const invoiceId = uuid();
          const invoiceDate = issuedAt.toISOString().slice(0, 10).replaceAll('-', '');
          const invoiceNumber = `${branchCode}-${invoiceDate}-${orderId.slice(0, 8).toUpperCase()}`;
          const paymentSnapshots = [];
          for (const [index, payment] of validated.entries()) {
            const paymentId = payments[index]!.id;
            await connection.query(
              `INSERT INTO order_payments(id,organization_id,order_id,amount_minor,method,status,paid_at,
               tendered_minor,reference,created_at,updated_at) VALUES(?,?,?,?,?,'paid',?,?,NULL,?,?)`,
              [
                paymentId,
                auth.org,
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
          const [modRows] = await connection.query<RowDataPacket[]>(
            `SELECT m.id,m.order_item_id,m.name_snapshot,m.price_delta_minor
             FROM order_item_modifiers m
             JOIN order_items oi ON oi.organization_id=m.organization_id AND oi.id=m.order_item_id
             WHERE m.organization_id=? AND oi.order_id=? ORDER BY m.created_at,m.id`,
            [auth.org, orderId],
          );
          const modsByItem = new Map<
            string,
            Array<{ id: string; nameSnapshot: string; priceDeltaMinor: number }>
          >();
          for (const mod of modRows) {
            const key = String(mod.order_item_id);
            const list = modsByItem.get(key) ?? [];
            list.push({
              id: String(mod.id),
              nameSnapshot: String(mod.name_snapshot),
              priceDeltaMinor: Number(BigInt(String(mod.price_delta_minor ?? 0))),
            });
            modsByItem.set(key, list);
          }
          const resolvedRestaurantName = resolveDisplayRestaurantName(order, {
            organizationId: auth.org,
            branchId: auth.branch!,
            orderId,
            contextLabel: 'POS invoice',
          });
          const invoiceSnapshot = {
            organizationId: auth.org,
            branchId: auth.branch,
            orderId,
            orderNumber: String(order.order_number),
            invoiceNumber,
            issuedAt: issuedAt.toISOString(),
            orderType: String(order.order_type),
            tableId: order.dining_table_id ? String(order.dining_table_id) : null,
            customer: {
              name: order.customer_name_snapshot ? String(order.customer_name_snapshot) : null,
              phone: order.customer_phone_snapshot ? String(order.customer_phone_snapshot) : null,
              deliveryAddress: order.delivery_address_snapshot
                ? String(order.delivery_address_snapshot)
                : null,
              deliveryRecipient: order.delivery_recipient_name
                ? String(order.delivery_recipient_name)
                : null,
            },
            currencyCode: String(order.currency_code ?? 'PKR'),
            subtotalMinor: String(order.subtotal_minor),
            discountMinor: String(order.discount_minor),
            taxMinor: String(order.tax_minor),
            deliveryFeeMinor: String(order.delivery_fee_minor),
            totalMinor: String(order.total_minor),
            items: itemRows.map((item) => ({
              id: String(item.id),
              productVariantId: String(item.product_variant_id),
              productName: String(item.product_name_snapshot ?? ''),
              variantName: String(item.variant_name_snapshot ?? ''),
              sku: String(item.sku_snapshot ?? ''),
              quantity: Number(item.quantity),
              unitPriceMinor: String(item.unit_price_minor),
              lineTotalMinor: String(item.line_total_minor),
              discountMinor: String(item.line_discount_minor),
              taxMinor: String(item.tax_minor),
              taxRateBasisPoints: Number(item.tax_rate_basis_points),
              taxRateName: item.tax_rate_name_snapshot ? String(item.tax_rate_name_snapshot) : null,
              notes: item.notes ? String(item.notes) : null,
              modifiers: (modsByItem.get(String(item.id)) ?? []).map((mod) => ({
                id: mod.id,
                name: mod.nameSnapshot,
                priceDeltaMinor: String(mod.priceDeltaMinor),
              })),
            })),
            payments: paymentSnapshots,
            cashierId: auth.sub,
            restaurantName: resolvedRestaurantName,
            branchName: String(order.branch_name ?? ''),
            branchAddress: order.branch_address ? String(order.branch_address) : null,
            branchPhone: order.branch_phone ? String(order.branch_phone) : null,
            tableCode: order.table_code ? String(order.table_code) : null,
            cashierName: String(order.cashier_name ?? ''),
            footer: order.invoice_footer ? String(order.invoice_footer) : null,
            paperWidthMm: 80,
            paidMinor: validated.reduce((sum, payment) => sum + payment.amountMinor, 0n).toString(),
            outstandingMinor: '0',
            changeMinor: validated
              .reduce((sum, payment) => sum + payment.changeMinor, 0n)
              .toString(),
          };
          await connection.query(
            `INSERT INTO customer_invoices(id,organization_id,branch_id,order_id,invoice_number,total_minor,
             issued_at,invoice_snapshot,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
            [
              invoiceId,
              auth.org,
              auth.branch,
              orderId,
              invoiceNumber,
              String(order.total_minor),
              issuedAt,
              JSON.stringify(invoiceSnapshot),
              issuedAt,
              issuedAt,
            ],
          );
          await connection.query(
            "UPDATE orders SET payment_status='paid',updated_at=? WHERE organization_id=? AND branch_id=? AND id=?",
            [issuedAt, auth.org, auth.branch, orderId],
          );
          await connection.query(
            `INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,
             changed_at,created_at,updated_at) VALUES(?,?,?,'draft','finalized',?,?,?,?)`,
            [uuid(), auth.org, orderId, auth.sub, issuedAt, issuedAt, issuedAt],
          );
          await connection.query(
            `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,
             occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,?,?)`,
            [
              uuid(),
              auth.org,
              auth.sub,
              'pos.order.finalize',
              'order',
              orderId,
              JSON.stringify({ invoiceId, invoiceNumber, paymentCount: validated.length }),
              issuedAt,
              issuedAt,
              issuedAt,
            ],
          );
          const originDeviceId = webOriginDeviceId(auth.org, auth.branch!);
          const occurredIso = issuedAt.toISOString();
          const finalizedEventId = uuid();
          const invoiceEventId = uuid();
          const syncItems = itemRows.map((item) => ({
            id: String(item.id),
            productVariantId: String(item.product_variant_id),
            skuSnapshot: String(item.sku_snapshot ?? ''),
            productNameSnapshot: String(item.product_name_snapshot ?? ''),
            variantNameSnapshot: String(item.variant_name_snapshot ?? ''),
            quantity: Number(item.quantity),
            unitPriceMinor: safeMinor(item.unit_price_minor),
            lineTotalMinor: safeMinor(item.line_total_minor),
            discountMinor: safeMinor(item.line_discount_minor),
            taxMinor: safeMinor(item.tax_minor),
            taxRateBasisPoints: Number(item.tax_rate_basis_points),
            taxRateNameSnapshot: item.tax_rate_name_snapshot
              ? String(item.tax_rate_name_snapshot)
              : null,
            notes: item.notes ? String(item.notes) : null,
            modifiers: modsByItem.get(String(item.id)) ?? [],
          }));
          const syncPayments = paymentSnapshots.map((p) => ({
            id: p.id,
            amountMinor: safeMinor(BigInt(p.amountMinor)),
            method: p.method,
            status: 'paid',
            paidAt: p.paidAt,
            tenderedMinor: safeMinor(BigInt(p.tenderedMinor)),
            changeMinor: safeMinor(BigInt(p.changeMinor)),
          }));
          await publishWebSyncEvent(connection, {
            id: finalizedEventId,
            organizationId: auth.org,
            branchId: auth.branch!,
            actorUserId: auth.sub,
            eventType: 'order.finalized',
            aggregateType: 'order',
            aggregateId: orderId,
            occurredAt: issuedAt,
            payload: {
              contractVersion: 2,
              organizationId: auth.org,
              branchId: auth.branch!,
              deviceId: originDeviceId,
              sourceTransactionId: orderId,
              eventId: finalizedEventId,
              idempotencyKey: finalizedEventId,
              finalizedAt: occurredIso,
              orderNumber: String(order.order_number),
              orderType: String(order.order_type),
              customerId: order.customer_id ? String(order.customer_id) : null,
              tableId: order.dining_table_id ? String(order.dining_table_id) : null,
              stockLocationId: locationId,
              createdBy: auth.sub,
              actorUserId: auth.sub,
              paymentStatus: 'paid',
              customerNameSnapshot: order.customer_name_snapshot
                ? String(order.customer_name_snapshot)
                : null,
              customerPhoneSnapshot: order.customer_phone_snapshot
                ? String(order.customer_phone_snapshot)
                : null,
              deliveryAddressSnapshot: order.delivery_address_snapshot
                ? String(order.delivery_address_snapshot)
                : null,
              subtotalMinor: safeMinor(order.subtotal_minor),
              discountMinor: safeMinor(order.discount_minor),
              taxMinor: safeMinor(order.tax_minor),
              deliveryFeeMinor: safeMinor(order.delivery_fee_minor),
              serviceChargeMinor: 0,
              totalMinor: safeMinor(order.total_minor),
              currencyCode: String(order.currency_code ?? 'PKR'),
              ...(String(order.order_type) === 'delivery'
                ? {
                    delivery: {
                      address: String(order.delivery_address_snapshot ?? ''),
                      recipientName: String(order.delivery_recipient_name ?? ''),
                      recipientPhone: String(order.customer_phone_snapshot ?? ''),
                      deliveryFeeMinor: safeMinor(order.delivery_fee_minor),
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
                totalMinor: safeMinor(order.total_minor),
                issuedAt: occurredIso,
              },
            },
          });
          await publishWebSyncEvent(connection, {
            id: invoiceEventId,
            organizationId: auth.org,
            branchId: auth.branch!,
            actorUserId: auth.sub,
            eventType: 'invoice.issued',
            aggregateType: 'customer_invoice',
            aggregateId: invoiceId,
            occurredAt: issuedAt,
            payload: {
              contractVersion: 2,
              organizationId: auth.org,
              branchId: auth.branch!,
              deviceId: originDeviceId,
              sourceTransactionId: orderId,
              eventId: invoiceEventId,
              idempotencyKey: invoiceEventId,
              invoiceId,
              invoiceNumber,
              issuedAt: occurredIso,
              totalMinor: safeMinor(order.total_minor),
              dependsOnEventId: finalizedEventId,
              order: {
                id: orderId,
                orderNumber: String(order.order_number),
                orderType: String(order.order_type),
                status: 'finalized',
                tableId: order.dining_table_id ? String(order.dining_table_id) : null,
                tableCode: order.table_code ? String(order.table_code) : null,
                customerId: order.customer_id ? String(order.customer_id) : null,
                customerNameSnapshot: order.customer_name_snapshot
                  ? String(order.customer_name_snapshot)
                  : null,
                customerPhoneSnapshot: order.customer_phone_snapshot
                  ? String(order.customer_phone_snapshot)
                  : null,
                deliveryAddressSnapshot: order.delivery_address_snapshot
                  ? String(order.delivery_address_snapshot)
                  : null,
                deliveryRecipientName: order.delivery_recipient_name
                  ? String(order.delivery_recipient_name)
                  : null,
                currencyCode: String(order.currency_code ?? 'PKR'),
                subtotalMinor: safeMinor(order.subtotal_minor),
                discountMinor: safeMinor(order.discount_minor),
                taxMinor: safeMinor(order.tax_minor),
                deliveryFeeMinor: safeMinor(order.delivery_fee_minor),
                totalMinor: safeMinor(order.total_minor),
                restaurantName: resolvedRestaurantName,
                branchName: String(order.branch_name ?? ''),
                branchAddress: order.branch_address ? String(order.branch_address) : null,
                branchPhone: order.branch_phone ? String(order.branch_phone) : null,
                cashierName: String(order.cashier_name ?? ''),
                footer: order.invoice_footer ? String(order.invoice_footer) : null,
              },
              items: syncItems,
              payments: syncPayments,
            },
          });
          result = { invoiceId, invoiceNumber, snapshot: invoiceSnapshot };
        },
      );
      return response.json(result);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError)
        return sendError(response, 400, 'CHECKOUT_VALIDATION', error.message);
      try {
        const [rows] = await getMysqlPool().query<RowDataPacket[]>(
          `SELECT i.id invoice_id,i.invoice_number FROM customer_invoices i
           JOIN orders o ON o.organization_id=i.organization_id AND o.id=i.order_id
           WHERE o.organization_id=? AND o.branch_id=? AND (o.device_id IS NULL OR o.device_id=?) AND o.id=? AND o.status IN ('finalized','completed')`,
          [request.auth!.org, request.auth!.branch, request.auth!.device, request.params.orderId],
        );
        if (rows[0])
          return response.json({
            invoiceId: String(rows[0].invoice_id),
            invoiceNumber: String(rows[0].invoice_number),
            alreadyFinalized: true,
          });
      } catch {
        // Preserve the original checkout error if idempotency lookup is unavailable.
      }
      if (error instanceof Error && error.message === 'DELIVERY_DETAILS_REQUIRED')
        return sendError(
          response,
          400,
          'DELIVERY_DETAILS_REQUIRED',
          'Delivery requires recipient, phone and address before finalizing and issuing an invoice.',
        );
      if (error instanceof Error && error.message.startsWith('INSUFFICIENT_STOCK:')) {
        const ingredientId = error.message.slice('INSUFFICIENT_STOCK:'.length);
        const [rows] = await getMysqlPool().query<RowDataPacket[]>(
          'SELECT name FROM ingredients WHERE organization_id=? AND id=?',
          [request.auth!.org, ingredientId],
        );
        return sendError(
          response,
          409,
          'INSUFFICIENT_STOCK',
          `Insufficient stock for ${String(rows[0]?.name ?? 'a required ingredient')}. No sale was finalized.`,
        );
      }
      return next(error);
    }
  },
);

posRouter.post(
  '/orders/:orderId/void',
  csrfGuard,
  authenticate,
  requirePermission('pos.order.void'),
  async (request, response, next) => {
    try {
      const auth = request.auth!;
      const body = (request.body ?? {}) as { branchId?: unknown; reason?: unknown };
      const requestedBranch =
        typeof body.branchId === 'string' && body.branchId.trim()
          ? body.branchId.trim()
          : (auth.branch ?? '');
      if (!requestedBranch || !(await assertBranchAccess(auth, requestedBranch))) {
        return sendError(response, 403, 'BRANCH_DENIED', 'Branch access denied.');
      }
      const result = await voidPosOrder(
        getMysqlPool(),
        {
          organizationId: auth.org,
          branchId: requestedBranch,
          userId: auth.sub,
          deviceId: auth.device ?? null,
          strictDevice: Boolean(auth.device),
        },
        String(request.params.orderId),
        body.reason,
      );
      return response.json(result);
    } catch (error) {
      if (error instanceof VoidOrderError) {
        return sendError(response, error.status, error.code, error.message);
      }
      if (error instanceof RangeError) {
        return sendError(response, 400, 'RANGE_ERROR', error.message);
      }
      return next(error);
    }
  },
);

posRouter.post(
  '/orders/:orderId/complete',
  authenticate,
  requirePermission('pos.order.finalize'),
  async (request, response, next) => {
    const connection = await getMysqlPool().getConnection();
    try {
      const { auth } = await assertPosScope(request);
      const orderId = requestId(request.params.orderId, 'Order ID');
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT order_number,status,payment_status FROM orders
         WHERE organization_id=? AND branch_id=? AND (device_id IS NULL OR device_id=?) AND id=? FOR UPDATE`,
        [auth.org, auth.branch, auth.device, orderId],
      );
      const order = rows[0];
      if (!order) {
        await connection.rollback();
        return sendError(response, 404, 'ORDER_NOT_FOUND', 'Order was not found on this POS.');
      }
      if (order.status === 'completed' && order.payment_status === 'paid') {
        await connection.commit();
        return response.json({ completed: true, alreadyCompleted: true });
      }
      if (order.status !== 'finalized' || order.payment_status !== 'paid') {
        await connection.rollback();
        return sendError(
          response,
          409,
          'ORDER_NOT_PAID',
          'Only a paid, finalized order can be completed.',
        );
      }
      const at = new Date();
      await connection.query(
        `UPDATE orders SET status='completed',updated_at=?
         WHERE organization_id=? AND branch_id=? AND (device_id IS NULL OR device_id=?) AND id=? AND status='finalized'`,
        [at, auth.org, auth.branch, auth.device, orderId],
      );
      await connection.query(
        `INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
         VALUES(?,?,?,'finalized','completed',?,?,?,?)`,
        [uuid(), auth.org, orderId, auth.sub, at, at, at],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'pos.order.complete','order',?,'{"source":"paid_checkout"}',?,?,?)`,
        [auditId, auth.org, auth.sub, orderId, at, at, at],
      );
      const [finalizedEvents] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM sync_events WHERE organization_id=? AND aggregate_id=? AND event_type='order.finalized'
         ORDER BY occurred_at DESC LIMIT 1`,
        [auth.org, orderId],
      );
      if (auth.branch && finalizedEvents[0]) {
        const eventId = uuid();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId: auth.branch,
          actorUserId: auth.sub,
          eventType: 'order.completed',
          aggregateType: 'order',
          aggregateId: orderId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId: auth.branch,
            deviceId: webOriginDeviceId(auth.org, auth.branch),
            sourceTransactionId: orderId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: at.toISOString(),
            orderId,
            orderNumber: String(order.order_number),
            previousStatus: 'finalized',
            status: 'completed',
            actorUserId: auth.sub,
            auditId,
            dependsOnEventId: String(finalizedEvents[0].id),
          },
        });
      }
      await connection.commit();
      return response.json({
        completed: true,
        orderNumber: String(order.order_number),
        actorUserId: auth.sub,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

posRouter.get(
  '/customers/search',
  authenticate,
  requirePermission('pos.order.create'),
  async (request, response, next) => {
    try {
      const { auth } = await assertPosScope(request);
      const query = typeof request.query.q === 'string' ? request.query.q.trim() : '';
      if (!query || query.length > 100)
        return sendError(response, 400, 'CUSTOMER_SEARCH_INVALID', 'Enter a valid search term');
      const pattern = `%${query}%`;
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,name,phone,email FROM customers WHERE organization_id=?
         AND (name LIKE ? OR phone LIKE ? OR email LIKE ?) ORDER BY name LIMIT 20`,
        [auth.org, pattern, pattern, pattern],
      );
      return response.json({
        customers: rows.map((row) => ({
          id: String(row.id),
          name: String(row.name),
          phone: row.phone ? String(row.phone) : null,
          email: row.email ? String(row.email) : null,
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.post(
  '/customers',
  authenticate,
  requirePermission('customers.create'),
  async (request, response, next) => {
    const connection = await getMysqlPool().getConnection();
    try {
      const { auth } = await assertPosScope(request);
      const body = request.body as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!name || name.length > 191 || !phone || phone.length > 50 || email.length > 191)
        return sendError(
          response,
          400,
          'CUSTOMER_INVALID',
          'Customer name and phone number are required',
        );
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return sendError(
          response,
          400,
          'CUSTOMER_EMAIL_INVALID',
          'Enter a valid customer email address',
        );

      const customerId = uuid();
      const code = `POS-${customerId.slice(0, 8).toUpperCase()}`;
      const at = apiNow();
      await connection.beginTransaction();
      await connection.query(
        'INSERT INTO customers(id,organization_id,code,name,phone,email,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        [customerId, auth.org, code, name, phone || null, email || null, at, at],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'pos.customer.create','customer',?,?, ?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          customerId,
          JSON.stringify({ branchId: auth.branch, deviceId: auth.device }),
          at,
          at,
          at,
        ],
      );
      if (auth.branch) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId: auth.branch,
          actorUserId: auth.sub,
          eventType: 'customer.create',
          aggregateType: 'customer',
          aggregateId: customerId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId: auth.branch,
            deviceId: webOriginDeviceId(auth.org, auth.branch),
            sourceTransactionId: customerId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'customer',
            entityId: customerId,
            operation: 'created',
            actorUserId: auth.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id: customerId,
              code,
              name,
              phone: phone || null,
              email: email || null,
              createdAt: atIso,
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return response.status(201).json({
        customer: { id: customerId, name, phone: phone || null, email: email || null },
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

posRouter.put(
  '/customers/:customerId',
  authenticate,
  requirePermission('customers.update'),
  async (request, response, next) => {
    const connection = await getMysqlPool().getConnection();
    try {
      const { auth } = await assertPosScope(request);
      const customerId = requestId(request.params.customerId, 'Customer ID');
      const body = request.body as Record<string, unknown>;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!name || name.length > 191 || phone.length > 50 || email.length > 191)
        return sendError(
          response,
          400,
          'CUSTOMER_INVALID',
          'Enter a valid customer name and contact details',
        );
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return sendError(
          response,
          400,
          'CUSTOMER_EMAIL_INVALID',
          'Enter a valid customer email address',
        );

      const at = apiNow();
      await connection.beginTransaction();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,code,created_at FROM customers WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, customerId],
      );
      if (existing.length !== 1) {
        await connection.rollback();
        return sendError(
          response,
          404,
          'CUSTOMER_NOT_FOUND',
          'Customer was not found in this organization',
        );
      }
      await connection.query(
        'UPDATE customers SET name=?,phone=?,email=?,updated_at=? WHERE organization_id=? AND id=?',
        [name, phone || null, email || null, at, auth.org, customerId],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'pos.customer.update','customer',?,?, ?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          customerId,
          JSON.stringify({ branchId: auth.branch, deviceId: auth.device }),
          at,
          at,
          at,
        ],
      );
      if (auth.branch) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId: auth.branch,
          actorUserId: auth.sub,
          eventType: 'customer.update',
          aggregateType: 'customer',
          aggregateId: customerId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId: auth.branch,
            deviceId: webOriginDeviceId(auth.org, auth.branch),
            sourceTransactionId: customerId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'customer',
            entityId: customerId,
            operation: 'updated',
            actorUserId: auth.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id: customerId,
              code: String(existing[0]!.code),
              name,
              phone: phone || null,
              email: email || null,
              createdAt: new Date(existing[0]!.created_at as string | Date).toISOString(),
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return response.json({
        customer: { id: customerId, name, phone: phone || null, email: email || null },
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

posRouter.post(
  '/drafts',
  csrfGuard,
  authenticate,
  requirePermission('pos.order.create'),
  async (request, response, next) => {
    try {
      const auth = request.auth!;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const webBranchRequested =
        typeof body.branchId === 'string' && body.branchId.trim().length > 0;
      let scope: Parameters<typeof savePosDraft>[1];
      if (webBranchRequested || !auth.device) {
        const branchId =
          typeof body.branchId === 'string' && /^[a-f\d-]{36}$/i.test(body.branchId)
            ? body.branchId
            : auth.branch && /^[a-f\d-]{36}$/i.test(auth.branch)
              ? auth.branch
              : '';
        if (!branchId)
          return sendError(response, 400, 'BRANCH_REQUIRED', 'Select an authorized branch.');
        if (!(await assertBranchAccess(auth, branchId)))
          return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
        const [branches] = await getMysqlPool().query<RowDataPacket[]>(
          "SELECT code FROM branches WHERE organization_id=? AND id=? AND status='active'",
          [auth.org, branchId],
        );
        if (!branches[0])
          return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
        scope = {
          organizationId: auth.org,
          branchId,
          branchCode: String(branches[0].code),
          userId: auth.sub,
          permissions: auth.permissions,
          deviceId: auth.device && auth.branch === branchId ? auth.device : null,
          strictDevice: false,
          source: 'web',
        };
      } else {
        const posScope = await assertPosScope(request);
        scope = {
          organizationId: posScope.auth.org,
          branchId: posScope.auth.branch!,
          branchCode: posScope.branchCode,
          userId: posScope.auth.sub,
          permissions: posScope.auth.permissions,
          deviceId: posScope.auth.device!,
          strictDevice: true,
          source: 'device',
        };
      }
      const result = await savePosDraft(getMysqlPool(), scope, request.body);
      return response.json(result);
    } catch (error) {
      if (error instanceof PosDraftError)
        return sendError(response, error.status, error.code, error.message);
      if (error instanceof TypeError || error instanceof RangeError)
        return sendError(response, 400, 'ORDER_VALIDATION', error.message);
      if (error instanceof Error && /access denied|permission/i.test(error.message))
        return sendError(response, 403, 'BRANCH_DENIED', error.message);
      return next(error);
    }
  },
);

posRouter.get(
  '/orders/:orderId/items/:itemId/kitchen-ticket',
  authenticate,
  requirePermission('printing.kitchen'),
  async (request, response, next) => {
    try {
      const { auth } = await assertPosScope(request);
      const orderId = requestId(request.params.orderId, 'Order ID');
      const itemId = requestId(request.params.itemId, 'Order item ID');
      const pool = getMysqlPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.order_number,o.order_type,t.table_code,oi.id item_id,
          oi.product_name_snapshot product_name,oi.variant_name_snapshot variant_name,oi.quantity,oi.notes,
          b.name branch_name,
          COALESCE(
            (SELECT NULLIF(TRIM(value),'') FROM branch_settings WHERE organization_id=o.organization_id AND branch_id=o.branch_id AND setting_key='business_name' LIMIT 1),
            (SELECT NULLIF(TRIM(value),'') FROM system_settings WHERE organization_id=o.organization_id AND setting_key='business_name' LIMIT 1),
            (SELECT NULLIF(TRIM(value),'') FROM branch_settings WHERE organization_id=o.organization_id AND branch_id=o.branch_id AND setting_key='restaurant_name' LIMIT 1),
            NULLIF(TRIM(org.name),'')
          ) restaurant_name,
          (SELECT value FROM branch_settings WHERE organization_id=o.organization_id AND branch_id=o.branch_id AND setting_key='address') branch_address,
          (SELECT value FROM branch_settings WHERE organization_id=o.organization_id AND branch_id=o.branch_id AND setting_key='phone') branch_phone
         FROM orders o
         JOIN organizations org ON org.id=o.organization_id
         JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
         JOIN branches b ON b.organization_id=o.organization_id AND b.id=o.branch_id
         LEFT JOIN dining_tables t ON t.organization_id=o.organization_id AND t.branch_id=o.branch_id AND t.id=o.dining_table_id
         WHERE o.organization_id=? AND o.branch_id=? AND o.id=? AND oi.id=?
           AND o.status IN ('draft','finalized','completed')`,
        [auth.org, auth.branch, orderId, itemId],
      );
      const item = rows[0];
      if (!item)
        return sendError(
          response,
          404,
          'ORDER_ITEM_NOT_FOUND',
          'Saved order item was not found in this authorized branch.',
        );
      const [modifierRows] = await pool.query<RowDataPacket[]>(
        'SELECT name_snapshot FROM order_item_modifiers WHERE organization_id=? AND order_item_id=? ORDER BY created_at,id',
        [auth.org, itemId],
      );
      return response.json({
        ticket: {
          restaurantName: resolveDisplayRestaurantName(item, {
            organizationId: auth.org,
            branchId: auth.branch!,
            orderId,
            contextLabel: 'POS kitchen ticket',
          }),
          branchName: String(item.branch_name),
          branchAddress: item.branch_address ? String(item.branch_address) : null,
          branchPhone: item.branch_phone ? String(item.branch_phone) : null,
          orderNumber: String(item.order_number),
          orderType: String(item.order_type),
          tableCode: item.table_code ? String(item.table_code) : null,
          productName: String(item.product_name),
          variantName: String(item.variant_name),
          quantity: Number(item.quantity),
          notes: item.notes ? String(item.notes) : null,
          modifiers: modifierRows.map((modifier) => ({ name: String(modifier.name_snapshot) })),
          ticketReference: uuid(),
          printedAt: new Date().toISOString(),
          paperWidthMm: 80,
        },
      });
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.get(
  '/drafts/:orderId',
  authenticate,
  requirePermission('pos.order.create'),
  async (request, response, next) => {
    try {
      const { auth } = await assertPosScope(request);
      const orderId = requestId(request.params.orderId, 'Order ID');
      const draft = await loadPosDraft(getMysqlPool(), {
        organizationId: auth.org,
        branchId: auth.branch!,
        deviceId: null,
        orderId,
      });
      if (!draft) return sendError(response, 404, 'DRAFT_NOT_FOUND', 'Draft order was not found');
      return response.json(draft);
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.get(
  '/orders/:orderId',
  authenticate,
  requirePermission('pos.access'),
  async (request, response, next) => {
    try {
      const { auth } = await assertPosScope(request);
      const orderId = requestId(request.params.orderId, 'Order ID');
      const pool = getMysqlPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.status,o.payment_status,i.id invoice_id,i.invoice_number,i.invoice_snapshot,
          (SELECT h.changed_by FROM order_status_history h
           WHERE h.organization_id=o.organization_id AND h.order_id=o.id AND h.to_status='completed'
           ORDER BY h.changed_at DESC LIMIT 1) completed_by_user_id,
          (SELECT u.display_name FROM order_status_history h
           JOIN users u ON u.organization_id=h.organization_id AND u.id=h.changed_by
           WHERE h.organization_id=o.organization_id AND h.order_id=o.id AND h.to_status='completed'
           ORDER BY h.changed_at DESC LIMIT 1) completed_by_name
         FROM orders o
         LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.branch_id=o.branch_id AND i.order_id=o.id
         WHERE o.organization_id=? AND o.branch_id=? AND o.id=?`,
        [auth.org, auth.branch, orderId],
      );
      const order = rows[0];
      if (!order) return sendError(response, 404, 'ORDER_NOT_FOUND', 'Order was not found.');
      if (order.status === 'draft') {
        const draft = await loadPosDraft(pool, {
          organizationId: auth.org,
          branchId: auth.branch!,
          deviceId: null,
          orderId,
        });
        if (!draft) return sendError(response, 404, 'DRAFT_NOT_FOUND', 'Draft was not found.');
        return response.json({ kind: 'draft', ...draft });
      }
      if (!order.invoice_id || !order.invoice_snapshot) {
        const saved = await loadPosDraft(pool, {
          organizationId: auth.org,
          branchId: auth.branch!,
          deviceId: null,
          orderId,
          allowFinalizedRead: true,
        });
        if (!saved) return sendError(response, 404, 'ORDER_NOT_FOUND', 'Order was not found.');
        return response.json({
          kind: 'order',
          completedByUserId: order.completed_by_user_id ? String(order.completed_by_user_id) : null,
          completedByName: order.completed_by_name ? String(order.completed_by_name) : null,
          ...saved,
        });
      }
      return response.json({
        kind: 'finalized',
        status: String(order.status),
        paymentStatus: String(order.payment_status),
        invoiceId: String(order.invoice_id),
        invoiceNumber: String(order.invoice_number),
        snapshot: order.invoice_snapshot,
        completedByUserId: order.completed_by_user_id ? String(order.completed_by_user_id) : null,
        completedByName: order.completed_by_name ? String(order.completed_by_name) : null,
      });
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.get(
  '/orders',
  authenticate,
  requirePermission('pos.access'),
  async (request, response, next) => {
    try {
      const { auth } = await assertPosScope(request);
      const filter = String(request.query.filter ?? 'all');
      const search = String(request.query.search ?? '')
        .trim()
        .slice(0, 100);
      const page = Number(request.query.page ?? 1);
      if (
        !['all', 'draft', 'paid'].includes(filter) ||
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 100000
      )
        return sendError(response, 400, 'INVALID_FILTER', 'Invalid order filter or page');
      const where = `o.organization_id=? AND o.branch_id=?
      AND ((?='all' AND o.status IN ('draft','finalized','completed','voided'))
       OR (?='draft' AND o.status='draft') OR (?='paid' AND o.status IN ('finalized','completed')))
      AND (?='' OR INSTR(LOWER(o.order_number),LOWER(?))>0
       OR INSTR(LOWER(COALESCE(o.customer_name_snapshot,'')),LOWER(?))>0
       OR INSTR(LOWER(COALESCE(t.table_code,'')),LOWER(?))>0)`;
      const args = [auth.org, auth.branch, filter, filter, filter, search, search, search, search];
      const joins =
        'LEFT JOIN dining_tables t ON t.organization_id=o.organization_id AND t.id=o.dining_table_id';
      const pool = getMysqlPool();
      const [[count], [rows]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) total FROM orders o ${joins} WHERE ${where}`,
          args,
        ),
        pool.query<RowDataPacket[]>(
          `SELECT o.id,o.order_number,o.order_type,o.status,o.dining_table_id,
        o.customer_name_snapshot,o.total_minor,o.created_at,o.updated_at,i.id invoice_id,i.invoice_snapshot
        FROM orders o ${joins} LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
        WHERE ${where} ORDER BY o.updated_at DESC,o.id DESC LIMIT 30 OFFSET ${(page - 1) * 30}`,
          args,
        ),
      ]);
      return response.json({
        orders: rows.map((row) => ({ ...row, total_minor: safeMinor(row.total_minor) })),
        total: Number(count[0]?.total ?? 0),
      });
    } catch (error) {
      return next(error);
    }
  },
);

posRouter.get(
  '/bootstrap',
  authenticate,
  requirePermission('pos.access'),
  async (request, response, next) => {
    try {
      const auth = request.auth!;
      if (!auth.branch || !auth.device) {
        return sendError(
          response,
          403,
          'POS_CONTEXT_REQUIRED',
          'Sign in on a registered branch POS device',
        );
      }
      if (!(await assertBranchAccess(auth, auth.branch)))
        return sendError(
          response,
          403,
          'BRANCH_DENIED',
          'This account cannot access the POS branch',
        );

      const pool = getMysqlPool();
      const [contextRows] = await pool.query<RowDataPacket[]>(
        `SELECT o.id organization_id,COALESCE(
        (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='business_name'),
        (SELECT value FROM system_settings WHERE organization_id=o.id AND setting_key='business_name'),
        (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='restaurant_name'),
        o.name) restaurant_name,o.code organization_code,b.id branch_id,b.code branch_code,b.name branch_name,
        l.id location_id,l.name location_name,u.display_name user_name
       FROM organizations o JOIN branches b ON b.organization_id=o.id
       JOIN devices d ON d.organization_id=b.organization_id AND d.branch_id=b.id
       JOIN stock_locations l ON l.organization_id=b.organization_id AND l.branch_id=b.id
       JOIN users u ON u.organization_id=o.id AND u.id=?
       WHERE o.id=? AND b.id=? AND d.id=? AND d.status='active' AND b.status='active' AND o.status='active'
        AND l.location_type='branch' AND l.status='active' LIMIT 2`,
        [auth.sub, auth.org, auth.branch, auth.device],
      );
      if (contextRows.length !== 1)
        return sendError(
          response,
          403,
          'POS_CONTEXT_INVALID',
          'Registered device has no active branch stock location',
        );
      const context = contextRows[0]!;
      const organizationId = String(context.organization_id);
      const branchId = String(context.branch_id);
      const locationId = String(context.location_id);

      const [
        [categoryRows],
        [catalogRows],
        [tableRows],
        [customerRows],
        [taxRows],
        [draftRows],
        [finalRows],
        [printRows],
      ] = await Promise.all([
        pool.query<RowDataPacket[]>(
          'SELECT id,name FROM product_categories WHERE organization_id=? ORDER BY sort_order,name',
          [organizationId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT v.id,v.product_id,p.category_id,c.name category_name,v.code,v.name,
          p.name product_name,p.product_type,p.kitchen_print_enabled,v.price_minor
         FROM products p JOIN product_variants v ON v.organization_id=p.organization_id AND v.product_id=p.id
         LEFT JOIN product_categories c ON c.organization_id=p.organization_id AND c.id=p.category_id
         WHERE p.organization_id=? AND p.is_active=1 AND v.is_active=1
         ORDER BY c.sort_order,c.name,p.name,v.name`,
          [organizationId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT t.id,t.table_code,t.capacity,EXISTS(SELECT 1 FROM orders o WHERE o.organization_id=t.organization_id
          AND o.branch_id=t.branch_id AND o.dining_table_id=t.id AND o.status IN ('draft','finalized','preparing','ready')) occupied
         FROM dining_tables t WHERE t.organization_id=? AND t.branch_id=? AND t.status='active' ORDER BY t.table_code`,
          [organizationId, branchId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,name,phone,email FROM customers WHERE organization_id=? ORDER BY name LIMIT 500',
          [organizationId],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,name,rate_basis_points FROM tax_rates WHERE organization_id=? ORDER BY name',
          [organizationId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id,order_number,order_type,dining_table_id,customer_name_snapshot,total_minor,created_at,updated_at FROM orders
         WHERE organization_id=? AND branch_id=? AND status='draft' ORDER BY updated_at DESC LIMIT 20`,
          [organizationId, branchId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT o.id,i.id invoice_id,i.invoice_snapshot,o.order_number,o.order_type,o.dining_table_id,o.customer_name_snapshot,o.status,o.total_minor,o.created_at FROM orders o
         LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
         WHERE o.organization_id=? AND o.branch_id=? AND o.status IN ('finalized','completed')
         ORDER BY o.finalized_at DESC LIMIT 10`,
          [organizationId, branchId],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT j.order_item_id,j.status,j.created_at,j.error_details
         FROM kitchen_print_jobs j WHERE j.organization_id=? AND j.branch_id=? ORDER BY j.created_at DESC LIMIT 300`,
          [organizationId, branchId],
        ),
      ]);

      const requirements = await loadPosRequirements(pool, organizationId, locationId);
      const modifierGroupsByProduct = await loadModifierGroupsForProducts(
        pool,
        organizationId,
        catalogRows.map((row) => String(row.product_id)),
      );
      let discountPresetRows: RowDataPacket[] = [];
      try {
        const [presets] = await pool.query<RowDataPacket[]>(
          `SELECT id,code,name,discount_type,CAST(value AS CHAR) value,
            CASE WHEN max_discount_minor IS NULL THEN NULL ELSE CAST(max_discount_minor AS CHAR) END max_discount_minor
           FROM discount_presets WHERE organization_id=? AND is_active=1 ORDER BY name`,
          [organizationId],
        );
        discountPresetRows = presets;
      } catch (err) {
        if (!(
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string }).code === 'ER_NO_SUCH_TABLE'
        )) {
          throw err;
        }
      }

      const products = catalogRows.map((row) => {
        const type = String(row.product_type);
        const available = isPosProductAvailable(type, String(row.id), requirements);
        return {
          id: String(row.id),
          productId: String(row.product_id),
          categoryId: row.category_id ? String(row.category_id) : null,
          categoryName: String(row.category_name ?? 'Uncategorized'),
          code: String(row.code),
          name: String(row.name),
          productName: String(row.product_name),
          productType: type,
          kitchenPrintEnabled: Number(row.kitchen_print_enabled ?? 0) === 1,
          priceMinor: safeMinor(row.price_minor),
          available,
          modifierGroups: modifierGroupsByProduct.get(String(row.product_id).toLowerCase()) ?? [],
        };
      });

      response.json({
        dataSource: 'cloud',
        context: {
          organization_id: organizationId,
          restaurant_name: String(context.restaurant_name),
          branch_id: branchId,
          branch_code: String(context.branch_code),
          location_id: locationId,
          location_name: String(context.location_name),
          userName: String(context.user_name),
        },
        categories: categoryRows.map((row) => ({ id: String(row.id), name: String(row.name) })),
        products,
        tables: tableRows.map((row) => ({
          id: String(row.id),
          code: String(row.table_code),
          capacity: Number(row.capacity),
          // mysql2 may return EXISTS() as the string "0"; Boolean("0") is true.
          occupied: Number(row.occupied) === 1,
        })),
        customers: customerRows.map((row) => ({
          id: String(row.id),
          name: String(row.name),
          phone: row.phone ? String(row.phone) : null,
          email: row.email ? String(row.email) : null,
        })),
        taxRates: taxRows.map((row) => ({
          id: String(row.id),
          name: String(row.name),
          rateBasisPoints: Number(row.rate_basis_points),
        })),
        discountPresets: discountPresetRows.map((p) => ({
          id: String(p.id),
          code: String(p.code),
          name: String(p.name),
          discountType: String(p.discount_type) as 'fixed' | 'percent',
          value: String(p.value),
          maxDiscountMinor: p.max_discount_minor == null ? null : String(p.max_discount_minor),
        })),
        drafts: draftRows.map((row) => ({
          id: String(row.id),
          order_number: String(row.order_number),
          order_type: String(row.order_type),
          status: String(row.status),
          dining_table_id: row.dining_table_id ? String(row.dining_table_id) : null,
          customer_name_snapshot: row.customer_name_snapshot
            ? String(row.customer_name_snapshot)
            : null,
          total_minor: safeMinor(row.total_minor),
          created_at: row.created_at,
          updated_at: row.updated_at,
        })),
        finalizedOrders: finalRows.map((row) => ({
          id: String(row.id),
          invoice_id: row.invoice_id ? String(row.invoice_id) : null,
          invoice_snapshot: row.invoice_snapshot ?? null,
          order_number: String(row.order_number),
          order_type: String(row.order_type),
          dining_table_id: row.dining_table_id ? String(row.dining_table_id) : null,
          customer_name_snapshot: row.customer_name_snapshot
            ? String(row.customer_name_snapshot)
            : null,
          status: String(row.status),
          total_minor: safeMinor(row.total_minor),
          created_at: row.created_at,
        })),
        kitchenPrintJobs: printRows.map((row) => ({
          order_item_id: row.order_item_id ? String(row.order_item_id) : '',
          status: String(row.status),
          created_at: row.created_at,
          error_details: row.error_details ?? null,
        })),
        pendingSync: 0,
      });
    } catch (error) {
      return next(error);
    }
  },
);
