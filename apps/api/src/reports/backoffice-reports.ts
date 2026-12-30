import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2';
import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import { requirePermission, sendError } from '../auth/middleware.js';
import { getMysqlPool } from '../db/mysql.js';
import { snapshotCost, summarizeLines, summarizeProducts, type ReportLine } from './profit.js';

export const backofficeReportsRouter = Router();

const isoPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export interface ReportScope {
  orgId: string;
  currency: string;
  start: Date;
  end: Date;
  dayFormat: Intl.DateTimeFormat;
  branches: Array<{ id: string; name: string }>;
  selected: Array<{ id: string; name: string }>;
  branchIds: string[];
}

export async function resolveReportScope(req: Request, res: Response): Promise<ReportScope | null> {
  const auth = req.auth!;
  const from = String(req.query.from ?? '');
  const to = String(req.query.to ?? '');
  const start = new Date(from);
  const end = new Date(to);
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    !isoPattern.test(from) ||
    !isoPattern.test(to) ||
    end <= start ||
    end.getTime() - start.getTime() > 366 * 86_400_000
  ) {
    sendError(res, 400, 'INVALID_PERIOD', 'Choose a valid period of up to 366 days.');
    return null;
  }
  let dayFormat: Intl.DateTimeFormat;
  try {
    dayFormat = new Intl.DateTimeFormat('en', {
      timeZone: String(req.query.timeZone ?? 'UTC'),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    sendError(res, 400, 'INVALID_TIMEZONE', 'Invalid report timezone.');
    return null;
  }
  const pool = getMysqlPool();
  const isOwner = auth.roles.some((r) => r.toLowerCase() === 'owner');
  const cashier = !isOwner && auth.roles.some((r) => r.toLowerCase() === 'cashier');
  const [branchRows] = await pool.query<RowDataPacket[]>(
    `SELECT b.id,b.name FROM branches b WHERE b.organization_id=?
     AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?))
     AND (?=0 OR b.id=?) ORDER BY b.name`,
    [auth.org, isOwner ? 1 : 0, auth.sub, cashier ? 1 : 0, auth.branch],
  );
  const branches = branchRows.map((b) => ({ id: String(b.id), name: String(b.name) }));
  const requested = String(req.query.branch ?? 'all');
  const selected = requested === 'all' ? branches : branches.filter((b) => b.id === requested);
  if (requested !== 'all' && !selected.length) {
    sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied.');
    return null;
  }
  const [orgs] = await pool.query<RowDataPacket[]>(
    'SELECT currency_code FROM organizations WHERE id=?',
    [auth.org],
  );
  return {
    orgId: auth.org,
    currency: String(orgs[0]?.currency_code ?? 'PKR'),
    start,
    end,
    dayFormat,
    branches,
    selected,
    branchIds: selected.map((b) => b.id),
  };
}

function inSlots(ids: string[]) {
  return ids.map(() => '?').join(',');
}

// 1. Sales summary (reconciles with profit report; shows voids & refunds separately)
backofficeReportsRouter.get('/sales-summary', async (req, res, next) => {
  try {
    const scope = await resolveReportScope(req, res);
    if (!scope) return;
    if (!scope.branchIds.length) {
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        orders: 0,
        grossSalesMinor: '0',
        discountMinor: '0',
        netProductSalesMinor: '0',
        deliveryFeesMinor: '0',
        totalRevenueMinor: '0',
        taxMinor: '0',
        totalCollectedMinor: '0',
        voidedOrders: 0,
        voidedTotalMinor: '0',
        refundedMinor: '0',
      });
    }
    const pool = getMysqlPool();
    const slots = inSlots(scope.branchIds);
    const [[saleRows], [voidRows], [refundRows]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS orders,
          COALESCE(SUM(subtotal_minor),0) AS subtotal_minor,
          COALESCE(SUM(discount_minor),0) AS discount_minor,
          COALESCE(SUM(CASE WHEN order_type='delivery' THEN delivery_fee_minor ELSE 0 END),0) AS delivery_fee_minor,
          COALESCE(SUM(tax_minor),0) AS tax_minor,
          COALESCE(SUM(total_minor),0) AS total_minor
         FROM orders
         WHERE organization_id=? AND branch_id IN (${slots})
           AND status IN ('finalized','completed') AND payment_status<>'refunded'
           AND finalized_at>=? AND finalized_at<?`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS orders, COALESCE(SUM(total_minor),0) AS total_minor
         FROM orders
         WHERE organization_id=? AND branch_id IN (${slots})
           AND (status='voided' OR payment_status='refunded')
           AND finalized_at>=? AND finalized_at<?`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(r.amount_minor),0) AS refunded_minor
         FROM order_refunds r
         JOIN orders o ON o.organization_id=r.organization_id AND o.id=r.order_id
         WHERE r.organization_id=? AND o.branch_id IN (${slots})
           AND r.refunded_at>=? AND r.refunded_at<?`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      ),
    ]);
    const s = saleRows[0]!;
    const gross = BigInt(String(s.subtotal_minor ?? 0));
    const discount = BigInt(String(s.discount_minor ?? 0));
    const netProduct = gross - discount;
    const deliveryFees = BigInt(String(s.delivery_fee_minor ?? 0));
    const tax = BigInt(String(s.tax_minor ?? 0));
    const total = BigInt(String(s.total_minor ?? 0));
    return res.json({
      currency: scope.currency,
      branches: scope.branches,
      orders: Number(s.orders ?? 0),
      grossSalesMinor: gross.toString(),
      discountMinor: discount.toString(),
      netProductSalesMinor: netProduct.toString(),
      deliveryFeesMinor: deliveryFees.toString(),
      totalRevenueMinor: (netProduct + deliveryFees).toString(),
      taxMinor: tax.toString(),
      totalCollectedMinor: total.toString(),
      voidedOrders: Number(voidRows[0]?.orders ?? 0),
      voidedTotalMinor: String(voidRows[0]?.total_minor ?? '0'),
      refundedMinor: String(refundRows[0]?.refunded_minor ?? '0'),
    });
  } catch (error) {
    return next(error);
  }
});

// 2. Sales by order type (dine_in / takeaway / delivery)
backofficeReportsRouter.get('/sales-by-order-type', async (req, res, next) => {
  try {
    const scope = await resolveReportScope(req, res);
    if (!scope) return;
    if (!scope.branchIds.length) {
      return res.json({ currency: scope.currency, branches: scope.branches, rows: [] });
    }
    const pool = getMysqlPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT order_type,
        COUNT(*) AS orders,
        COALESCE(SUM(subtotal_minor),0) AS gross_minor,
        COALESCE(SUM(discount_minor),0) AS discount_minor,
        COALESCE(SUM(CASE WHEN order_type='delivery' THEN delivery_fee_minor ELSE 0 END),0) AS delivery_fee_minor,
        COALESCE(SUM(tax_minor),0) AS tax_minor,
        COALESCE(SUM(total_minor),0) AS total_minor
       FROM orders
       WHERE organization_id=? AND branch_id IN (${inSlots(scope.branchIds)})
         AND status IN ('finalized','completed') AND payment_status<>'refunded'
         AND finalized_at>=? AND finalized_at<?
       GROUP BY order_type ORDER BY order_type`,
      [scope.orgId, ...scope.branchIds, scope.start, scope.end],
    );
    return res.json({
      currency: scope.currency,
      branches: scope.branches,
      rows: rows.map((r) => {
        const gross = BigInt(String(r.gross_minor ?? 0));
        const discount = BigInt(String(r.discount_minor ?? 0));
        const delivery = BigInt(String(r.delivery_fee_minor ?? 0));
        const tax = BigInt(String(r.tax_minor ?? 0));
        const total = BigInt(String(r.total_minor ?? 0));
        return {
          orderType: String(r.order_type),
          orders: Number(r.orders ?? 0),
          grossSalesMinor: gross.toString(),
          discountMinor: discount.toString(),
          netProductSalesMinor: (gross - discount).toString(),
          deliveryFeesMinor: delivery.toString(),
          totalRevenueMinor: (gross - discount + delivery).toString(),
          taxMinor: tax.toString(),
          totalCollectedMinor: total.toString(),
        };
      }),
    });
  } catch (error) {
    return next(error);
  }
});

// 3. Payment methods breakdown (paid vs refunded)
backofficeReportsRouter.get('/payment-methods', async (req, res, next) => {
  try {
    const scope = await resolveReportScope(req, res);
    if (!scope) return;
    if (!scope.branchIds.length) {
      return res.json({ currency: scope.currency, branches: scope.branches, rows: [] });
    }
    const pool = getMysqlPool();
    const slots = inSlots(scope.branchIds);
    const [[paidRows], [refundRows]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT p.method,
          COUNT(*) AS payment_count,
          COALESCE(SUM(p.amount_minor),0) AS gross_paid_minor,
          COALESCE(SUM(COALESCE(p.tendered_minor, p.amount_minor)),0) AS tendered_minor,
          COALESCE(SUM(COALESCE(p.change_minor, 0)),0) AS change_minor
         FROM order_payments p
         JOIN orders o ON o.organization_id=p.organization_id AND o.id=p.order_id
         WHERE p.organization_id=? AND o.branch_id IN (${slots})
           AND p.status IN ('paid','refunded')
           AND p.paid_at>=? AND p.paid_at<?
         GROUP BY p.method ORDER BY p.method`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT r.method,
          COUNT(*) AS refund_count,
          COALESCE(SUM(r.amount_minor),0) AS refunded_minor
         FROM order_refunds r
         JOIN orders o ON o.organization_id=r.organization_id AND o.id=r.order_id
         WHERE r.organization_id=? AND o.branch_id IN (${slots})
           AND r.refunded_at>=? AND r.refunded_at<?
         GROUP BY r.method ORDER BY r.method`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      ),
    ]);
    const refundMap = new Map(
      refundRows.map((r) => [
        String(r.method),
        { count: Number(r.refund_count ?? 0), minor: BigInt(String(r.refunded_minor ?? 0)) },
      ]),
    );
    const methods = [
      ...new Set([...paidRows.map((r) => String(r.method)), ...refundMap.keys()]),
    ].sort();
    const paidMap = new Map(paidRows.map((r) => [String(r.method), r]));
    return res.json({
      currency: scope.currency,
      branches: scope.branches,
      rows: methods.map((method) => {
        const p = paidMap.get(method);
        const rf = refundMap.get(method) ?? { count: 0, minor: 0n };
        const grossPaid = BigInt(String(p?.gross_paid_minor ?? 0));
        return {
          method,
          paymentCount: Number(p?.payment_count ?? 0),
          grossPaidMinor: grossPaid.toString(),
          tenderedMinor: String(p?.tendered_minor ?? '0'),
          changeMinor: String(p?.change_minor ?? '0'),
          refundCount: rf.count,
          refundedMinor: rf.minor.toString(),
          netCollectedMinor: (grossPaid - rf.minor).toString(),
        };
      }),
    });
  } catch (error) {
    return next(error);
  }
});

// 4. Product sales (requires cost view; preserves DEF-03 uncosted visibility)
backofficeReportsRouter.get(
  '/product-sales',
  requirePermission('inventory.cost.view'),
  async (req, res, next) => {
    try {
      const scope = await resolveReportScope(req, res);
      if (!scope) return;
      if (!scope.branchIds.length) {
        return res.json({ currency: scope.currency, branches: scope.branches, products: [] });
      }
      const pool = getMysqlPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.id order_id,o.branch_id,o.order_type,o.delivery_fee_minor,o.finalized_at,
         oi.id item_id,oi.product_variant_id,oi.product_name_snapshot,oi.variant_name_snapshot,
         oi.sku_snapshot,oi.quantity,oi.unit_price_minor,oi.line_discount_minor,oi.line_total_minor,oi.tax_minor,
         s.id snapshot_id,s.quantity ingredient_quantity,s.unit_cost_paisa
         FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
         LEFT JOIN order_item_recipe_snapshots s ON s.organization_id=oi.organization_id AND s.order_item_id=oi.id
         WHERE o.organization_id=? AND o.branch_id IN (${inSlots(scope.branchIds)})
           AND o.status IN ('finalized','completed') AND o.payment_status<>'refunded'
           AND o.finalized_at>=? AND o.finalized_at<?
         ORDER BY o.finalized_at DESC,oi.id,s.id LIMIT 100001`,
        [scope.orgId, ...scope.branchIds, scope.start, scope.end],
      );
      if (rows.length > 100_000) {
        return sendError(
          res,
          400,
          'REPORT_TOO_LARGE',
          'Narrow the date range or choose one branch.',
        );
      }
      const byItem = new Map<string, ReportLine>();
      for (const row of rows) {
        const id = String(row.item_id);
        let line = byItem.get(id);
        if (!line) {
          const parts = Object.fromEntries(
            scope.dayFormat.formatToParts(new Date(row.finalized_at)).map((p) => [p.type, p.value]),
          );
          line = {
            id,
            orderId: String(row.order_id),
            orderType: String(row.order_type) as 'dine_in' | 'takeaway' | 'delivery',
            orderDeliveryFeeMinor: BigInt(String(row.delivery_fee_minor ?? 0)),
            branchId: String(row.branch_id),
            day: `${parts.year}-${parts.month}-${parts.day}`,
            variantId: String(row.product_variant_id),
            name: String(row.product_name_snapshot ?? 'Unknown product'),
            variant: String(row.variant_name_snapshot ?? ''),
            sku: row.sku_snapshot ? String(row.sku_snapshot) : null,
            quantity: BigInt(String(row.quantity)),
            unitPrice: BigInt(String(row.unit_price_minor)),
            discount: BigInt(String(row.line_discount_minor ?? 0)),
            total: BigInt(String(row.line_total_minor)),
            tax: BigInt(String(row.tax_minor)),
            cost: null,
          };
          byItem.set(id, line);
        }
        if (row.snapshot_id) {
          line.cost =
            (line.cost ?? 0n) +
            snapshotCost(String(row.ingredient_quantity), String(row.unit_cost_paisa));
        }
      }
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        products: summarizeProducts([...byItem.values()]),
      });
    } catch (error) {
      return next(error);
    }
  },
);

// 5. Inventory valuation (current balances x WAC; never reports missing cost as zero verified)
backofficeReportsRouter.get(
  '/inventory-valuation',
  requirePermission('inventory.cost.view'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const pool = getMysqlPool();
      const isOwner = auth.roles.some((r) => r.toLowerCase() === 'owner');
      const [branchRows] = await pool.query<RowDataPacket[]>(
        `SELECT b.id,b.name FROM branches b WHERE b.organization_id=?
         AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?))
         ORDER BY b.name`,
        [auth.org, isOwner ? 1 : 0, auth.sub],
      );
      const requested = String(req.query.branch ?? 'all');
      const allowedIds = branchRows.map((b) => String(b.id));
      if (requested !== 'all' && !allowedIds.includes(requested)) {
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied.');
      }
      const targetBranchIds = requested === 'all' ? allowedIds : [requested];
      const [orgs] = await pool.query<RowDataPacket[]>(
        'SELECT currency_code FROM organizations WHERE id=?',
        [auth.org],
      );
      const includeWarehouses = isOwner && requested === 'all';
      if (!targetBranchIds.length && !includeWarehouses) {
        return res.json({
          currency: String(orgs[0]?.currency_code ?? 'PKR'),
          totalValueMinor: '0',
          costCompleteness: 'complete',
          missingCostRows: 0,
          rows: [],
        });
      }
      const locFilter = includeWarehouses
        ? targetBranchIds.length
          ? `(l.branch_id IN (${targetBranchIds.map(() => '?').join(',')}) OR l.branch_id IS NULL)`
          : 'l.branch_id IS NULL'
        : `l.branch_id IN (${targetBranchIds.map(() => '?').join(',')})`;
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT l.id location_id,l.name location_name,l.branch_id,l.location_type,
          i.id ingredient_id,i.code ingredient_code,i.name ingredient_name,u.code unit_code,
          b.quantity,c.average_cost_paisa,c.inventory_value_minor
         FROM inventory_balances b
         JOIN stock_locations l ON l.organization_id=b.organization_id AND l.id=b.location_id
         JOIN ingredients i ON i.organization_id=b.organization_id AND i.id=b.ingredient_id
         JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
         LEFT JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
         WHERE b.organization_id=? AND ${locFilter}
         ORDER BY l.name,i.name`,
        [auth.org, ...targetBranchIds],
      );
      let totalVal = 0n;
      let missingCostRows = 0;
      const mapped = rows.map((r) => {
        const hasCost = r.inventory_value_minor !== null && r.inventory_value_minor !== undefined;
        if (!hasCost) missingCostRows += 1;
        else totalVal += BigInt(String(r.inventory_value_minor));
        return {
          locationId: String(r.location_id),
          locationName: String(r.location_name),
          branchId: r.branch_id ? String(r.branch_id) : null,
          locationType: String(r.location_type),
          ingredientId: String(r.ingredient_id),
          ingredientCode: String(r.ingredient_code),
          ingredientName: String(r.ingredient_name),
          unitCode: String(r.unit_code),
          quantity: String(r.quantity),
          averageCostPaisa: hasCost ? String(r.average_cost_paisa) : null,
          inventoryValueMinor: hasCost ? String(r.inventory_value_minor) : null,
        };
      });
      return res.json({
        currency: String(orgs[0]?.currency_code ?? 'PKR'),
        totalValueMinor: missingCostRows === 0 ? totalVal.toString() : null,
        knownValueMinor: totalVal.toString(),
        costCompleteness:
          missingCostRows === 0
            ? 'complete'
            : missingCostRows < mapped.length
              ? 'partial'
              : 'incomplete',
        missingCostRows,
        rows: mapped,
      });
    } catch (error) {
      return next(error);
    }
  },
);

// 6. Append-only stock movements ledger
backofficeReportsRouter.get(
  '/stock-movements',
  requirePermission('inventory.cost.view'),
  async (req, res, next) => {
    try {
      const scope = await resolveReportScope(req, res);
      if (!scope) return;
      if (!scope.branchIds.length) {
        return res.json({ currency: scope.currency, branches: scope.branches, rows: [] });
      }
      const limitRaw = Number(req.query.limit ?? 200);
      const limit =
        Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 1000 ? limitRaw : 200;
      const sourceType =
        typeof req.query.sourceType === 'string' ? req.query.sourceType.trim() : '';
      const ingredientId =
        typeof req.query.ingredientId === 'string' ? req.query.ingredientId.trim() : '';
      const params: unknown[] = [scope.orgId, ...scope.branchIds, scope.start, scope.end];
      let extra = '';
      if (sourceType) {
        extra += ' AND m.source_type=?';
        params.push(sourceType);
      }
      if (ingredientId) {
        extra += ' AND m.ingredient_id=?';
        params.push(ingredientId);
      }
      params.push(limit);
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT m.id,m.location_id,l.name location_name,l.branch_id,m.ingredient_id,
          i.code ingredient_code,i.name ingredient_name,u.code unit_code,
          m.quantity_delta,m.unit_cost_paisa,m.source_type,m.source_id,m.reversal_of_id,m.occurred_at
         FROM stock_movements m
         JOIN stock_locations l ON l.organization_id=m.organization_id AND l.id=m.location_id
         JOIN ingredients i ON i.organization_id=m.organization_id AND i.id=m.ingredient_id
         JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
         WHERE m.organization_id=? AND l.branch_id IN (${inSlots(scope.branchIds)})
           AND m.occurred_at>=? AND m.occurred_at<?${extra}
         ORDER BY m.occurred_at DESC,m.id DESC LIMIT ?`,
        params,
      );
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        rows: rows.map((r) => ({
          id: String(r.id),
          locationId: String(r.location_id),
          locationName: String(r.location_name),
          branchId: r.branch_id ? String(r.branch_id) : null,
          ingredientId: String(r.ingredient_id),
          ingredientCode: String(r.ingredient_code),
          ingredientName: String(r.ingredient_name),
          unitCode: String(r.unit_code),
          quantityDelta: String(r.quantity_delta),
          unitCostPaisa: String(r.unit_cost_paisa),
          sourceType: String(r.source_type),
          sourceId: String(r.source_id),
          reversalOfId: r.reversal_of_id ? String(r.reversal_of_id) : null,
          occurredAt: new Date(r.occurred_at).toISOString(),
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

// 7. Purchasing summary (invoices, discounts, landed cost, payments, returns)
backofficeReportsRouter.get(
  '/purchasing',
  requirePermission('inventory.cost.view'),
  requirePermission('purchases.reports.view'),
  async (req, res, next) => {
    try {
      const scope = await resolveReportScope(req, res);
      if (!scope) return;
      if (!scope.branchIds.length) {
        return res.json({
          currency: scope.currency,
          branches: scope.branches,
          invoiceCount: 0,
          invoicesTotalMinor: '0',
          discountsMinor: '0',
          taxMinor: '0',
          chargesMinor: '0',
          landedCostMinor: '0',
          paymentsMinor: '0',
          returnsMinor: '0',
          netPayableMinor: '0',
        });
      }
      const pool = getMysqlPool();
      const slots = inSlots(scope.branchIds);
      const [[invRows], [lineRows], [payRows], [retRows]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS count,
            COALESCE(SUM(pi.total_minor),0) AS total_minor,
            COALESCE(SUM(pi.discount_minor),0) AS discount_minor,
            COALESCE(SUM(pi.tax_minor),0) AS tax_minor,
            COALESCE(SUM(pi.charges_minor),0) AS charges_minor
           FROM purchase_invoices pi
           JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
           WHERE pi.organization_id=? AND l.branch_id IN (${slots})
             AND pi.invoiced_at>=? AND pi.invoiced_at<?`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COALESCE(SUM(pii.line_total_minor),0) AS landed_cost_minor
           FROM purchase_invoice_items pii
           JOIN purchase_invoices pi ON pi.organization_id=pii.organization_id AND pi.id=pii.purchase_invoice_id
           JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
           WHERE pii.organization_id=? AND l.branch_id IN (${slots})
             AND pi.invoiced_at>=? AND pi.invoiced_at<?`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT COALESCE(SUM(p_rows.allocated_minor),0) AS amount_minor FROM (
             SELECT spa.amount_minor AS allocated_minor
             FROM supplier_payment_allocations spa
             JOIN supplier_payments sp ON sp.organization_id=spa.organization_id AND sp.id=spa.payment_id
             JOIN purchase_invoices pi ON pi.organization_id=spa.organization_id AND pi.id=spa.purchase_invoice_id
             JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
             WHERE spa.organization_id=? AND l.branch_id IN (${slots})
               AND sp.paid_at>=? AND sp.paid_at<?
             UNION ALL
             SELECT sp.amount_minor AS allocated_minor
             FROM supplier_payments sp
             JOIN purchase_invoices pi ON pi.organization_id=sp.organization_id AND pi.id=sp.purchase_invoice_id
             JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
             WHERE sp.organization_id=? AND l.branch_id IN (${slots})
               AND sp.paid_at>=? AND sp.paid_at<?
               AND NOT EXISTS (
                 SELECT 1 FROM supplier_payment_allocations spa
                 WHERE spa.organization_id=sp.organization_id AND spa.payment_id=sp.id
               )
           ) p_rows`,
          [
            scope.orgId,
            ...scope.branchIds,
            scope.start,
            scope.end,
            scope.orgId,
            ...scope.branchIds,
            scope.start,
            scope.end,
          ],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT sr.id, sr.credit_minor, sri.line_credit_minor, sri.quantity, sri.unit_cost_paisa
           FROM supplier_returns sr
           LEFT JOIN supplier_return_items sri ON sri.organization_id=sr.organization_id AND sri.supplier_return_id=sr.id
           JOIN stock_locations l ON l.organization_id=sr.organization_id AND l.id=sr.source_location_id
           WHERE sr.organization_id=? AND l.branch_id IN (${slots})
             AND sr.status='finalized' AND sr.returned_at>=? AND sr.returned_at<?
           ORDER BY sr.id`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
      ]);
      const returnsById = new Map<string, { creditMinor: bigint; itemFallback: bigint }>();
      for (const r of retRows) {
        const id = String(r.id);
        const entry = returnsById.get(id) ?? {
          creditMinor: BigInt(String(r.credit_minor ?? 0)),
          itemFallback: 0n,
        };
        if (r.line_credit_minor !== null && r.line_credit_minor !== undefined) {
          entry.itemFallback += BigInt(String(r.line_credit_minor));
        } else if (r.quantity !== null && r.unit_cost_paisa !== null) {
          entry.itemFallback += roundHalfUp(
            parseScaledDecimal(String(r.quantity)) * parseScaledDecimal(String(r.unit_cost_paisa)),
            1_000_000_000_000n,
          );
        }
        returnsById.set(id, entry);
      }
      const returnsMinor = [...returnsById.values()].reduce(
        (sum, r) => sum + (r.creditMinor > 0n ? r.creditMinor : r.itemFallback),
        0n,
      );
      const invTotal = BigInt(String(invRows[0]?.total_minor ?? 0));
      const paid = BigInt(String(payRows[0]?.amount_minor ?? 0));
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        invoiceCount: Number(invRows[0]?.count ?? 0),
        invoicesTotalMinor: invTotal.toString(),
        discountsMinor: String(invRows[0]?.discount_minor ?? '0'),
        taxMinor: String(invRows[0]?.tax_minor ?? '0'),
        chargesMinor: String(invRows[0]?.charges_minor ?? '0'),
        landedCostMinor: String(lineRows[0]?.landed_cost_minor ?? '0'),
        paymentsMinor: paid.toString(),
        returnsMinor: returnsMinor.toString(),
        netPayableMinor: (invTotal - paid - returnsMinor).toString(),
      });
    } catch (error) {
      return next(error);
    }
  },
);

// 8. Operating expenses summary by category & branch
backofficeReportsRouter.get('/expenses', async (req, res, next) => {
  try {
    const scope = await resolveReportScope(req, res);
    if (!scope) return;
    if (!scope.branchIds.length) {
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        totalMinor: '0',
        byCategory: [],
        byBranch: [],
      });
    }
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT e.branch_id, c.name AS category, COUNT(*) AS count, COALESCE(SUM(e.amount_minor),0) AS amount_minor
       FROM expenses e
       JOIN expense_categories c ON c.id=e.expense_category_id AND c.organization_id=e.organization_id
       WHERE e.organization_id=? AND e.branch_id IN (${inSlots(scope.branchIds)})
         AND c.category_type='operating'
         AND e.incurred_at>=? AND e.incurred_at<?
       GROUP BY e.branch_id, c.name ORDER BY c.name`,
      [scope.orgId, ...scope.branchIds, scope.start, scope.end],
    );
    let total = 0n;
    const catMap = new Map<string, { count: number; amount: bigint }>();
    const brMap = new Map<string, bigint>();
    for (const r of rows) {
      const amt = BigInt(String(r.amount_minor ?? 0));
      const cat = String(r.category);
      const br = String(r.branch_id);
      total += amt;
      const prevCat = catMap.get(cat) ?? { count: 0, amount: 0n };
      catMap.set(cat, {
        count: prevCat.count + Number(r.count ?? 0),
        amount: prevCat.amount + amt,
      });
      brMap.set(br, (brMap.get(br) ?? 0n) + amt);
    }
    return res.json({
      currency: scope.currency,
      branches: scope.branches,
      totalMinor: total.toString(),
      byCategory: [...catMap.entries()].map(([category, v]) => ({
        category,
        count: v.count,
        amountMinor: v.amount.toString(),
      })),
      byBranch: scope.selected.map((b) => ({
        branchId: b.id,
        branchName: b.name,
        amountMinor: (brMap.get(b.id) ?? 0n).toString(),
      })),
    });
  } catch (error) {
    return next(error);
  }
});

// 9. Branch comparison report (sales, profit completeness, expenses, wastage, inventory value)
backofficeReportsRouter.get(
  '/branch-comparison',
  requirePermission('inventory.cost.view'),
  async (req, res, next) => {
    try {
      const scope = await resolveReportScope(req, res);
      if (!scope) return;
      if (!scope.branchIds.length) {
        return res.json({ currency: scope.currency, branches: scope.branches, rows: [] });
      }
      const pool = getMysqlPool();
      const slots = inSlots(scope.branchIds);
      const [[orderRows], [expenseRows], [wastageRows], [invRows]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT o.id order_id,o.branch_id,o.order_type,o.delivery_fee_minor,o.finalized_at,
            oi.id item_id,oi.product_variant_id,oi.product_name_snapshot,oi.variant_name_snapshot,
            oi.sku_snapshot,oi.quantity,oi.unit_price_minor,oi.line_discount_minor,oi.line_total_minor,oi.tax_minor,
            s.id snapshot_id,s.quantity ingredient_quantity,s.unit_cost_paisa
           FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
           LEFT JOIN order_item_recipe_snapshots s ON s.organization_id=oi.organization_id AND s.order_item_id=oi.id
           WHERE o.organization_id=? AND o.branch_id IN (${slots})
             AND o.status IN ('finalized','completed') AND o.payment_status<>'refunded'
             AND o.finalized_at>=? AND o.finalized_at<?
           LIMIT 100001`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT e.branch_id, COALESCE(SUM(e.amount_minor),0) amount
           FROM expenses e
           JOIN expense_categories c ON c.id=e.expense_category_id AND c.organization_id=e.organization_id AND c.category_type='operating'
           WHERE e.organization_id=? AND e.branch_id IN (${slots})
             AND e.incurred_at>=? AND e.incurred_at<?
           GROUP BY e.branch_id`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT l.branch_id, wi.quantity, wi.unit_cost_paisa
           FROM stock_wastage w
           JOIN stock_wastage_items wi ON wi.organization_id=w.organization_id AND wi.stock_wastage_id=w.id
           JOIN stock_locations l ON l.organization_id=w.organization_id AND l.id=w.location_id
           WHERE w.organization_id=? AND l.branch_id IN (${slots})
             AND w.created_at>=? AND w.created_at<?`,
          [scope.orgId, ...scope.branchIds, scope.start, scope.end],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT l.branch_id,
            COALESCE(SUM(c.inventory_value_minor),0) val,
            SUM(CASE WHEN c.inventory_value_minor IS NULL THEN 1 ELSE 0 END) missing_rows
           FROM inventory_balances b
           JOIN stock_locations l ON l.organization_id=b.organization_id AND l.id=b.location_id
           LEFT JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
           WHERE b.organization_id=? AND l.branch_id IN (${slots})
           GROUP BY l.branch_id`,
          [scope.orgId, ...scope.branchIds],
        ),
      ]);
      if (orderRows.length > 100_000) {
        return sendError(
          res,
          400,
          'REPORT_TOO_LARGE',
          'Narrow the date range or choose one branch.',
        );
      }
      const byItem = new Map<string, ReportLine>();
      for (const row of orderRows) {
        const id = String(row.item_id);
        let line = byItem.get(id);
        if (!line) {
          line = {
            id,
            orderId: String(row.order_id),
            orderType: String(row.order_type) as 'dine_in' | 'takeaway' | 'delivery',
            orderDeliveryFeeMinor: BigInt(String(row.delivery_fee_minor ?? 0)),
            branchId: String(row.branch_id),
            day: '',
            variantId: String(row.product_variant_id),
            name: String(row.product_name_snapshot ?? 'Unknown'),
            variant: String(row.variant_name_snapshot ?? ''),
            sku: row.sku_snapshot ? String(row.sku_snapshot) : null,
            quantity: BigInt(String(row.quantity)),
            unitPrice: BigInt(String(row.unit_price_minor)),
            discount: BigInt(String(row.line_discount_minor ?? 0)),
            total: BigInt(String(row.line_total_minor)),
            tax: BigInt(String(row.tax_minor)),
            cost: null,
          };
          byItem.set(id, line);
        }
        if (row.snapshot_id) {
          line.cost =
            (line.cost ?? 0n) +
            snapshotCost(String(row.ingredient_quantity), String(row.unit_cost_paisa));
        }
      }
      const lines = [...byItem.values()];
      const expMap = new Map(
        expenseRows.map((r) => [String(r.branch_id), BigInt(String(r.amount))]),
      );
      const invMap = new Map(
        invRows.map((r) => [
          String(r.branch_id),
          {
            val: BigInt(String(r.val ?? 0)),
            missing: Number(r.missing_rows ?? 0),
          },
        ]),
      );
      const wstMap = new Map<string, bigint>();
      for (const w of wastageRows) {
        const b = String(w.branch_id);
        const cost = roundHalfUp(
          parseScaledDecimal(String(w.quantity)) * parseScaledDecimal(String(w.unit_cost_paisa)),
          1_000_000_000_000n,
        );
        wstMap.set(b, (wstMap.get(b) ?? 0n) + cost);
      }
      return res.json({
        currency: scope.currency,
        branches: scope.branches,
        rows: scope.selected.map((b) => {
          const inv = invMap.get(b.id) ?? { val: 0n, missing: 0 };
          return {
            branchId: b.id,
            branchName: b.name,
            ...summarizeLines(
              lines.filter((l) => l.branchId === b.id),
              expMap.get(b.id) ?? 0n,
            ),
            wastageCostMinor: (wstMap.get(b.id) ?? 0n).toString(),
            inventoryKnownValueMinor: inv.val.toString(),
            inventoryValueMinor: inv.missing === 0 ? inv.val.toString() : null,
            inventoryMissingCostRows: inv.missing,
          };
        }),
      });
    } catch (error) {
      return next(error);
    }
  },
);
