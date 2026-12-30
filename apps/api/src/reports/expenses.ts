import { Router } from 'express';
import type { RowDataPacket } from 'mysql2';
import {
  assertBranchAccess,
  authenticate,
  requirePermission,
  sendError,
} from '../auth/middleware.js';
import { csrfGuard } from '../auth/routes.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';

export const expensesRouter = Router();
expensesRouter.use(authenticate, csrfGuard);
const categories = ['rent', 'utilities', 'salaries', 'marketing', 'maintenance', 'other_operating'];
expensesRouter.get('/', requirePermission('expenses.view'), async (req, res, next) => {
  try {
    const pool = getMysqlPool();
    const [allBranches] = await pool.query<RowDataPacket[]>(
      "SELECT id,name FROM branches WHERE organization_id=? AND status='active' ORDER BY name",
      [req.auth!.org],
    );
    const allowed = (
      await Promise.all(
        allBranches.map(async (b) =>
          (await assertBranchAccess(req.auth!, String(b.id))) ? b : null,
        ),
      )
    ).filter((b) => b !== null);
    const ids = allowed.map((b) => String(b.id));
    const [[expenses]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT e.id,e.branch_id,c.name category,e.description,CAST(e.amount_minor AS CHAR) amount_minor,o.currency_code,e.incurred_at
         FROM expenses e JOIN expense_categories c ON c.id=e.expense_category_id AND c.organization_id=e.organization_id
         JOIN organizations o ON o.id=e.organization_id WHERE e.organization_id=? AND e.branch_id IN (${ids.map(() => '?').join(',') || "''"}) AND c.category_type='operating' ORDER BY e.incurred_at DESC,e.id LIMIT 500`,
        [req.auth!.org, ...ids],
      ),
    ]);
    return res.json({ branches: allowed, expenses, categories });
  } catch (error) {
    return next(error);
  }
});
expensesRouter.post(
  '/',
  requirePermission('expenses.view'),
  requirePermission('expenses.create'),
  async (req, res, next) => {
    const { branchId, category, description, amountMinor, incurredAt } = req.body ?? {};
    const date = new Date(incurredAt);
    if (
      typeof branchId !== 'string' ||
      !categories.includes(category) ||
      typeof description !== 'string' ||
      !description.trim() ||
      description.length > 500 ||
      typeof amountMinor !== 'string' ||
      !/^\d{1,14}$/.test(amountMinor) ||
      BigInt(amountMinor) <= 0n ||
      typeof incurredAt !== 'string' ||
      !Number.isFinite(date.getTime())
    )
      return sendError(
        res,
        400,
        'INVALID_EXPENSE',
        'Enter a valid branch, operating category, amount and date.',
      );
    if (!(await assertBranchAccess(req.auth!, branchId)))
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [branches] = await connection.query<RowDataPacket[]>(
        "SELECT b.id,o.currency_code FROM branches b JOIN organizations o ON o.id=b.organization_id WHERE b.organization_id=? AND b.id=? AND b.status='active'",
        [req.auth!.org, branchId],
      );
      if (!branches.length) {
        await connection.rollback();
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      }
      const id = uuid(),
        at = new Date();
      const categoryName = `Operating - ${category.replace(/_/g, ' ')}`;
      await connection.query(
        "INSERT IGNORE INTO expense_categories(id,organization_id,name,category_type,created_at,updated_at) VALUES(?,?,?,'operating',?,?)",
        [uuid(), req.auth!.org, categoryName, at, at],
      );
      const [categoryRows] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM expense_categories WHERE organization_id=? AND name=? AND category_type='operating'",
        [req.auth!.org, categoryName],
      );
      if (!categoryRows.length) {
        await connection.rollback();
        return sendError(
          res,
          409,
          'CATEGORY_CONFLICT',
          'Operating expense category requires review.',
        );
      }
      await connection.query(
        'INSERT INTO expenses(id,organization_id,branch_id,expense_category_id,description,amount_minor,incurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          id,
          req.auth!.org,
          branchId,
          categoryRows[0]!.id,
          description.trim(),
          amountMinor,
          date,
          at,
          at,
        ],
      );
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          uuid(),
          req.auth!.org,
          req.auth!.sub,
          'expenses.created',
          'expense',
          id,
          JSON.stringify({ branchId, category, amountMinor }),
          at,
          at,
          at,
        ],
      );
      await connection.commit();
      return res.status(201).json({ id });
    } catch (error) {
      await connection.rollback();
      return next(error);
    } finally {
      connection.release();
    }
  },
);

expensesRouter.patch(
  '/:id',
  requirePermission('expenses.view'),
  requirePermission('expenses.create'),
  async (req, res, next) => {
    const expenseId = String(req.params.id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(expenseId)) {
      return sendError(res, 400, 'INVALID_EXPENSE', 'Invalid expense ID.');
    }
    const { category, description, amountMinor, incurredAt } = req.body ?? {};
    const date = incurredAt === undefined ? undefined : new Date(incurredAt);
    if (
      (category !== undefined && !categories.includes(category)) ||
      (description !== undefined &&
        (typeof description !== 'string' || !description.trim() || description.length > 500)) ||
      (amountMinor !== undefined &&
        (typeof amountMinor !== 'string' ||
          !/^\d{1,14}$/.test(amountMinor) ||
          BigInt(amountMinor) <= 0n)) ||
      (date !== undefined && !Number.isFinite(date.getTime()))
    ) {
      return sendError(
        res,
        400,
        'INVALID_EXPENSE',
        'Enter a valid operating category, description, amount, and date.',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT e.id,e.branch_id,e.expense_category_id,e.description,CAST(e.amount_minor AS CHAR) amount_minor,e.incurred_at
         FROM expenses e WHERE e.organization_id=? AND e.id=? FOR UPDATE`,
        [req.auth!.org, expenseId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Expense not found.');
      }
      const branchId = String(rows[0].branch_id);
      if (!(await assertBranchAccess(req.auth!, branchId))) {
        await connection.rollback();
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      }
      const at = new Date();
      let categoryId = String(rows[0].expense_category_id);
      if (category !== undefined) {
        const categoryName = `Operating - ${category.replace(/_/g, ' ')}`;
        await connection.query(
          "INSERT IGNORE INTO expense_categories(id,organization_id,name,category_type,created_at,updated_at) VALUES(?,?,?,'operating',?,?)",
          [uuid(), req.auth!.org, categoryName, at, at],
        );
        const [catRows] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM expense_categories WHERE organization_id=? AND name=? AND category_type='operating'",
          [req.auth!.org, categoryName],
        );
        if (!catRows[0]) {
          await connection.rollback();
          return sendError(
            res,
            409,
            'CATEGORY_CONFLICT',
            'Operating expense category requires review.',
          );
        }
        categoryId = String(catRows[0].id);
      }
      const nextDesc = description === undefined ? String(rows[0].description) : description.trim();
      const nextAmount = amountMinor === undefined ? String(rows[0].amount_minor) : amountMinor;
      const nextDate = date === undefined ? new Date(rows[0].incurred_at as string | Date) : date;
      await connection.query(
        'UPDATE expenses SET expense_category_id=?,description=?,amount_minor=?,incurred_at=?,updated_at=? WHERE organization_id=? AND id=?',
        [categoryId, nextDesc, nextAmount, nextDate, at, req.auth!.org, expenseId],
      );
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          uuid(),
          req.auth!.org,
          req.auth!.sub,
          'expenses.updated',
          'expense',
          expenseId,
          JSON.stringify({ branchId, category, amountMinor: nextAmount }),
          at,
          at,
          at,
        ],
      );
      await connection.commit();
      return res.json({ id: expenseId, amountMinor: nextAmount });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

expensesRouter.delete(
  '/:id',
  requirePermission('expenses.view'),
  requirePermission('expenses.create'),
  async (req, res, next) => {
    const expenseId = String(req.params.id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(expenseId)) {
      return sendError(res, 400, 'INVALID_EXPENSE', 'Invalid expense ID.');
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,branch_id,CAST(amount_minor AS CHAR) amount_minor,description FROM expenses WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, expenseId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Expense not found.');
      }
      const branchId = String(rows[0].branch_id);
      if (!(await assertBranchAccess(req.auth!, branchId))) {
        await connection.rollback();
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      }
      const at = new Date();
      await connection.query('DELETE FROM expenses WHERE organization_id=? AND id=?', [
        req.auth!.org,
        expenseId,
      ]);
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          uuid(),
          req.auth!.org,
          req.auth!.sub,
          'expenses.deleted',
          'expense',
          expenseId,
          JSON.stringify({
            branchId,
            amountMinor: String(rows[0].amount_minor),
            description: String(rows[0].description),
          }),
          at,
          at,
          at,
        ],
      );
      await connection.commit();
      return res.json({ ok: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);
