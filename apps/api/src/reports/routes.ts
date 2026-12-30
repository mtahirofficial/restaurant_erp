import { Router } from 'express';
import type { RowDataPacket } from 'mysql2';
import { authenticate, requirePermission, sendError } from '../auth/middleware.js';
import { getMysqlPool } from '../db/mysql.js';
import {
  snapshotCost,
  summarizeDays,
  summarizeLines,
  summarizeProducts,
  type ReportLine,
} from './profit.js';

import { backofficeReportsRouter } from './backoffice-reports.js';

export const reportsRouter = Router();
reportsRouter.use(authenticate, requirePermission('reports.view'));
reportsRouter.use(backofficeReportsRouter);
reportsRouter.get('/profit', requirePermission('inventory.cost.view'), async (req, res, next) => {
  const auth = req.auth!;
  const from = String(req.query.from ?? ''),
    to = String(req.query.to ?? '');
  const start = new Date(from),
    end = new Date(to);
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(from) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(to) ||
    end <= start ||
    end.getTime() - start.getTime() > 366 * 86400000
  )
    return sendError(res, 400, 'INVALID_PERIOD', 'Choose a valid period of up to 366 days.');
  let dayFormat: Intl.DateTimeFormat;
  try {
    dayFormat = new Intl.DateTimeFormat('en', {
      timeZone: String(req.query.timeZone ?? 'UTC'),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    return sendError(res, 400, 'INVALID_TIMEZONE', 'Invalid report timezone.');
  }
  try {
    const pool = getMysqlPool();
    const isOwner = auth.roles.some((r) => r.toLowerCase() === 'owner');
    const cashier = !isOwner && auth.roles.some((r) => r.toLowerCase() === 'cashier');
    const [branches] = await pool.query<RowDataPacket[]>(
      `SELECT b.id,b.name FROM branches b WHERE b.organization_id=?
       AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?))
       AND (?=0 OR b.id=?) ORDER BY b.name`,
      [auth.org, isOwner ? 1 : 0, auth.sub, cashier ? 1 : 0, auth.branch],
    );
    const requested = String(req.query.branch ?? 'all');
    const selected = requested === 'all' ? branches : branches.filter((b) => b.id === requested);
    if (requested !== 'all' && !selected.length)
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch access denied.');
    const ids = selected.map((b) => String(b.id));
    const [orgs] = await pool.query<RowDataPacket[]>(
      'SELECT currency_code FROM organizations WHERE id=?',
      [auth.org],
    );
    const base = {
      currency: String(orgs[0]?.currency_code ?? 'PKR'),
      branches: branches.map((b) => ({ id: String(b.id), name: String(b.name) })),
    };
    if (!ids.length)
      return res.json({
        ...base,
        totals: summarizeLines([], 0n),
        products: [],
        branchTotals: [],
        dailyTotals: [],
      });
    const placeholders = ids.map(() => '?').join(',');
    // One row per historical ingredient snapshot. Limit prevents unbounded report requests.
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT o.id order_id,o.branch_id,o.order_type,o.delivery_fee_minor,o.finalized_at,
       oi.id item_id,oi.product_variant_id,oi.product_name_snapshot,
       oi.variant_name_snapshot,oi.sku_snapshot,oi.quantity,oi.unit_price_minor,
       oi.line_discount_minor,oi.line_total_minor,oi.tax_minor,
       s.id snapshot_id,s.quantity ingredient_quantity,s.unit_cost_paisa
       FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
       LEFT JOIN order_item_recipe_snapshots s ON s.organization_id=oi.organization_id AND s.order_item_id=oi.id
       WHERE o.organization_id=? AND o.branch_id IN (${placeholders})
       AND o.status IN ('finalized','completed') AND o.payment_status<>'refunded'
       AND o.finalized_at>=? AND o.finalized_at<? ORDER BY o.finalized_at DESC,oi.id,s.id LIMIT 100001`,
      [auth.org, ...ids, start, end],
    );
    if (rows.length > 100000)
      return sendError(res, 400, 'REPORT_TOO_LARGE', 'Narrow the date range or choose one branch.');
    const byItem = new Map<string, ReportLine>();
    for (const row of rows) {
      const id = String(row.item_id);
      let line = byItem.get(id);
      if (!line) {
        const quantity = BigInt(String(row.quantity));
        if (quantity <= 0n) throw new Error('Invalid historical order quantity');
        const parts = Object.fromEntries(
          dayFormat.formatToParts(new Date(row.finalized_at)).map((p) => [p.type, p.value]),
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
          quantity,
          unitPrice: BigInt(String(row.unit_price_minor)),
          discount: BigInt(String(row.line_discount_minor ?? 0)),
          total: BigInt(String(row.line_total_minor)),
          tax: BigInt(String(row.tax_minor)),
          cost: null,
        };
        byItem.set(id, line);
      }
      if (row.snapshot_id)
        line.cost =
          (line.cost ?? 0n) +
          snapshotCost(String(row.ingredient_quantity), String(row.unit_cost_paisa));
    }
    const [expenseRows] = await pool.query<RowDataPacket[]>(
      `SELECT e.branch_id,SUM(e.amount_minor) amount FROM expenses e
       JOIN expense_categories c ON c.id=e.expense_category_id AND c.organization_id=e.organization_id AND c.category_type='operating'
       WHERE e.organization_id=? AND e.branch_id IN (${placeholders}) AND e.incurred_at>=? AND e.incurred_at<? GROUP BY e.branch_id`,
      [auth.org, ...ids, start, end],
    );
    const expenses = new Map(
      expenseRows.map((r) => [String(r.branch_id), BigInt(String(r.amount ?? 0))]),
    );
    const lines = [...byItem.values()];
    const totalExpenses = [...expenses.values()].reduce((a, b) => a + b, 0n);
    return res.json({
      ...base,
      totals: summarizeLines(lines, totalExpenses),
      products: summarizeProducts(lines),
      dailyTotals: summarizeDays(lines),
      branchTotals: selected.map((b) => ({
        branchId: String(b.id),
        branchName: String(b.name),
        ...summarizeLines(
          lines.filter((l) => l.branchId === b.id),
          expenses.get(String(b.id)) ?? 0n,
        ),
      })),
    });
  } catch (error) {
    return next(error);
  }
});
