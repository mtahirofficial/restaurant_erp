import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { uuid } from '../auth/security.js';
import { publishWebSyncEvent, webOriginDeviceId } from '../sync/web-publish.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const paisaValue = (quantityMicros: bigint, costMicros: bigint) =>
  roundHalfUp(quantityMicros * costMicros, 1_000_000_000_000n);

function safeInt(value: bigint, label: string): number {
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds the supported safe integer range.`);
  }
  return Number(value);
}

export class VoidOrderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface VoidOrderScope {
  organizationId: string;
  branchId: string;
  userId: string;
  deviceId: string | null;
  strictDevice: boolean;
}

/**
 * Atomically void a finalized/completed paid order:
 * - Inserts order_refunds matching every paid payment exactly and marks payments 'refunded'.
 * - Inserts append-only sale_reversal rows in stock_movements (unique reversal_of_id prevents duplicates)
 *   restoring exact original movement quantities and unit costs using 6-decimal WAC math.
 * - Updates order status='voided', payment_status='refunded', writes status history & audit log.
 * - Publishes a validated v2 order.voided sync event inside the same transaction.
 */
export async function voidPosOrder(
  pool: Pool,
  scope: VoidOrderScope,
  rawOrderId: string,
  rawReason: unknown,
) {
  if (!uuidPattern.test(rawOrderId)) {
    throw new VoidOrderError(400, 'ORDER_ID_INVALID', 'Order ID must be a valid UUID.');
  }
  const orderId = rawOrderId.toLowerCase();
  const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, 500) : '';
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [branchRows] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
      [scope.organizationId, scope.branchId],
    );
    if (!branchRows.length) {
      throw new VoidOrderError(403, 'BRANCH_DENIED', 'Branch is unavailable.');
    }

    const [orderRows] = await connection.query<RowDataPacket[]>(
      `SELECT id,branch_id,device_id,order_number,status,payment_status,total_minor
       FROM orders WHERE organization_id=? AND branch_id=? AND id=? FOR UPDATE`,
      [scope.organizationId, scope.branchId, orderId],
    );
    const order = orderRows[0];
    if (!order) {
      throw new VoidOrderError(404, 'ORDER_NOT_FOUND', 'Order was not found in this branch.');
    }
    if (
      scope.strictDevice &&
      scope.deviceId &&
      order.device_id !== null &&
      String(order.device_id).toLowerCase() !== scope.deviceId.toLowerCase()
    ) {
      throw new VoidOrderError(403, 'DEVICE_DENIED', 'This order belongs to another POS device.');
    }

    // Idempotent retry: return existing refund and reversal records without duplicating effects.
    if (order.status === 'voided' && order.payment_status === 'refunded') {
      const [existingRefunds] = await connection.query<RowDataPacket[]>(
        'SELECT id,payment_id,amount_minor,method,refunded_at FROM order_refunds WHERE organization_id=? AND order_id=? ORDER BY id',
        [scope.organizationId, orderId],
      );
      const [existingReversals] = await connection.query<RowDataPacket[]>(
        "SELECT id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,reversal_of_id FROM stock_movements WHERE organization_id=? AND source_type='sale_reversal' AND source_id=? ORDER BY id",
        [scope.organizationId, orderId],
      );
      await connection.commit();
      return {
        orderId,
        orderNumber: String(order.order_number),
        status: 'voided' as const,
        paymentStatus: 'refunded' as const,
        alreadyVoided: true,
        refunds: existingRefunds.map((r) => ({
          id: String(r.id),
          paymentId: String(r.payment_id),
          amountMinor: String(r.amount_minor),
          method: String(r.method),
          refundedAt: new Date(r.refunded_at).toISOString(),
        })),
        reversalMovements: existingReversals.map((m) => ({
          id: String(m.id),
          locationId: String(m.location_id),
          ingredientId: String(m.ingredient_id),
          quantityDelta: String(m.quantity_delta),
          unitCostPaisa: String(m.unit_cost_paisa),
          reversalOfId: String(m.reversal_of_id),
        })),
      };
    }

    const previousStatus = String(order.status);
    if (!['finalized', 'completed'].includes(previousStatus) || order.payment_status !== 'paid') {
      throw new VoidOrderError(
        409,
        'ORDER_NOT_VOIDABLE',
        'Only a paid finalized or completed order can be voided.',
      );
    }

    const [invoiceRows] = await connection.query<RowDataPacket[]>(
      'SELECT id,invoice_number FROM customer_invoices WHERE organization_id=? AND order_id=? FOR UPDATE',
      [scope.organizationId, orderId],
    );
    const invoice = invoiceRows[0];
    if (!invoice) {
      throw new VoidOrderError(
        409,
        'INVOICE_MISSING',
        'Order has no issued invoice record to void.',
      );
    }

    const [payments] = await connection.query<RowDataPacket[]>(
      "SELECT id,amount_minor,method FROM order_payments WHERE organization_id=? AND order_id=? AND status='paid' ORDER BY id FOR UPDATE",
      [scope.organizationId, orderId],
    );
    if (!payments.length) {
      throw new VoidOrderError(
        409,
        'PAYMENTS_MISSING',
        'Order has no paid payment records eligible for refund.',
      );
    }

    const [saleMovements] = await connection.query<RowDataPacket[]>(
      "SELECT id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,occurred_at FROM stock_movements WHERE organization_id=? AND source_type='sale' AND source_id=? ORDER BY location_id,ingredient_id,id FOR UPDATE",
      [scope.organizationId, orderId],
    );

    const [existingRevCheck] = await connection.query<RowDataPacket[]>(
      "SELECT COUNT(*) c FROM stock_movements WHERE organization_id=? AND source_type='sale_reversal' AND source_id=?",
      [scope.organizationId, orderId],
    );
    if (Number(existingRevCheck[0]?.c ?? 0) > 0) {
      throw new VoidOrderError(
        409,
        'ALREADY_REVERSED',
        'Sale stock movements were already reversed.',
      );
    }

    const at = new Date();
    const occurredIso = at.toISOString();
    const refunds: Array<{
      id: string;
      paymentId: string;
      amountMinor: number;
      method: string;
      refundedAt: string;
    }> = [];
    for (const payment of payments) {
      const refundId = uuid();
      const amount = BigInt(String(payment.amount_minor));
      await connection.query(
        `INSERT INTO order_refunds(id,organization_id,order_id,payment_id,amount_minor,method,refunded_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)`,
        [
          refundId,
          scope.organizationId,
          orderId,
          String(payment.id),
          amount.toString(),
          String(payment.method),
          at,
          at,
          at,
        ],
      );
      await connection.query(
        "UPDATE order_payments SET status='refunded',updated_at=? WHERE organization_id=? AND id=?",
        [at, scope.organizationId, String(payment.id)],
      );
      refunds.push({
        id: refundId,
        paymentId: String(payment.id),
        amountMinor: safeInt(amount, 'Refund amount'),
        method: String(payment.method),
        refundedAt: occurredIso,
      });
    }

    const originalInventoryMovements: Array<Record<string, unknown>> = [];
    const reversalMovements: Array<Record<string, unknown>> = [];
    const inventoryResults: Array<Record<string, unknown>> = [];

    for (const movement of saleMovements) {
      const origId = String(movement.id);
      const locationId = String(movement.location_id);
      const ingredientId = String(movement.ingredient_id);
      const origDelta = parseScaledDecimal(String(movement.quantity_delta));
      if (origDelta >= 0n) {
        throw new VoidOrderError(
          409,
          'INVALID_SALE_MOVEMENT',
          'Original sale movement must be negative to reverse.',
        );
      }
      const restoreQty = -origDelta;
      const origCost = parseScaledDecimal(String(movement.unit_cost_paisa));
      const reversalId = uuid();

      const [stockRows] = await connection.query<RowDataPacket[]>(
        `SELECT b.quantity AS balance_quantity, c.average_cost_paisa, c.inventory_value_minor
         FROM inventory_balances b
         JOIN inventory_costs c
           ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
         WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
        [scope.organizationId, locationId, ingredientId],
      );
      const stock = stockRows[0];
      if (!stock) {
        throw new VoidOrderError(
          409,
          'INVENTORY_RECORD_MISSING',
          'Inventory balance record missing for sale reversal.',
        );
      }
      const curQty = parseScaledDecimal(String(stock.balance_quantity));
      const curWac = parseScaledDecimal(String(stock.average_cost_paisa));
      const curVal = BigInt(String(stock.inventory_value_minor));
      const nextQty = curQty + restoreQty;
      const nextWac = weightedAverageCost(curQty, curWac, restoreQty, origCost);
      const nextVal = curVal + paisaValue(restoreQty, origCost);

      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [formatScaledDecimal(nextQty), at, scope.organizationId, locationId, ingredientId],
      );
      await connection.query(
        'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [
          formatScaledDecimal(nextQty),
          formatScaledDecimal(nextWac),
          nextVal.toString(),
          at,
          scope.organizationId,
          locationId,
          ingredientId,
        ],
      );
      await connection.query(
        `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
          source_type,source_id,occurred_at,reversal_of_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'sale_reversal',?,?,?,?,?)`,
        [
          reversalId,
          scope.organizationId,
          locationId,
          ingredientId,
          formatScaledDecimal(restoreQty),
          formatScaledDecimal(origCost),
          orderId,
          at,
          origId,
          at,
          at,
        ],
      );

      originalInventoryMovements.push({
        movementId: origId,
        stockLocationId: locationId,
        ingredientId,
        quantityDeltaScaled: safeInt(origDelta, 'Original quantity delta'),
        unitCostScaled: safeInt(origCost, 'Original unit cost'),
        sourceType: 'sale',
        sourceId: orderId,
        occurredAt: new Date(movement.occurred_at).toISOString(),
      });
      reversalMovements.push({
        movementId: reversalId,
        reversalOfId: origId,
        stockLocationId: locationId,
        ingredientId,
        quantityDeltaScaled: safeInt(restoreQty, 'Reversal quantity delta'),
        unitCostScaled: safeInt(origCost, 'Reversal unit cost'),
        sourceType: 'sale_reversal',
        sourceId: orderId,
        occurredAt: occurredIso,
      });
      inventoryResults.push({
        movementId: reversalId,
        stockLocationId: locationId,
        ingredientId,
        quantityAfterScaled: safeInt(nextQty, 'Quantity after'),
        wacAfterScaled: safeInt(nextWac, 'WAC after'),
        inventoryValueAfterMinor: safeInt(nextVal, 'Inventory value after'),
      });
    }

    await connection.query(
      "UPDATE orders SET status='voided',payment_status='refunded',updated_at=? WHERE organization_id=? AND branch_id=? AND id=?",
      [at, scope.organizationId, scope.branchId, orderId],
    );
    await connection.query(
      `INSERT INTO order_status_history(id,organization_id,order_id,from_status,to_status,changed_by,changed_at,created_at,updated_at)
       VALUES(?,?,?,?,'voided',?,?,?,?)`,
      [uuid(), scope.organizationId, orderId, previousStatus, scope.userId, at, at, at],
    );
    const auditId = uuid();
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'pos.order.void','order',?,?,?,?,?)`,
      [
        auditId,
        scope.organizationId,
        scope.userId,
        orderId,
        JSON.stringify({
          invoiceId: String(invoice.id),
          refundCount: refunds.length,
          reversalCount: reversalMovements.length,
          reason: reason || null,
        }),
        at,
        at,
        at,
      ],
    );

    const eventId = uuid();
    await publishWebSyncEvent(connection, {
      id: eventId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      actorUserId: scope.userId,
      eventType: 'order.voided',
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
        orderNumber: String(order.order_number),
        voidedAt: occurredIso,
        voidedBy: scope.userId,
        invoiceId: String(invoice.id),
        reason: reason || null,
        auditId,
        refunds,
        originalInventoryMovements,
        reversalMovements,
        inventoryResults,
      },
    });

    await connection.commit();
    return {
      orderId,
      orderNumber: String(order.order_number),
      status: 'voided' as const,
      paymentStatus: 'refunded' as const,
      alreadyVoided: false,
      refunds: refunds.map((r) => ({ ...r, amountMinor: String(r.amountMinor) })),
      reversalMovements: reversalMovements.map((m) => ({
        id: String(m.movementId),
        locationId: String(m.stockLocationId),
        ingredientId: String(m.ingredientId),
        quantityDelta: formatScaledDecimal(BigInt(Number(m.quantityDeltaScaled))),
        unitCostPaisa: formatScaledDecimal(BigInt(Number(m.unitCostScaled))),
        reversalOfId: String(m.reversalOfId),
      })),
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}
