import { Router, type Request, type Response, type NextFunction } from 'express';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { formatScaledDecimal, parseScaledDecimal } from '@restaurant/business-logic';
import { assertBranchAccess, sendError } from '../auth/middleware.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import {
  publishWebSyncEvent,
  resolveWebEventBranchId,
  webOriginDeviceId,
} from '../sync/web-publish.js';

export const catalogConfigRouter = Router();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const codePattern = /^[A-Za-z0-9_-]{1,40}$/;
const decimal6Pattern = /^\d{1,12}(\.\d{1,6})?$/;
const uintMinorPattern = /^\d{1,14}$/;

function hasAny(perms: readonly string[], required: readonly string[]): boolean {
  return required.some((code) => perms.includes(code));
}

function requireAny(codes: readonly string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !hasAny(req.auth.permissions, codes)) {
      return sendError(res, 403, 'FORBIDDEN', 'You do not have permission for this action.');
    }
    return next();
  };
}

function validUuid(value: unknown): string | null {
  return typeof value === 'string' && uuidPattern.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 191 ? trimmed : null;
}

function cleanMinor(value: unknown): bigint | null {
  if (typeof value === 'string' && uintMinorPattern.test(value.trim())) {
    return BigInt(value.trim());
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  return null;
}

function cleanInt(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseMysqlDecimal6(raw: unknown): bigint {
  const s = String(raw ?? '0').trim();
  const normalized = s.includes('.') ? s.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') : s;
  return parseScaledDecimal(normalized);
}

function isMissingDiscountTable(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: string }).code === 'ER_NO_SUCH_TABLE',
  );
}

function isDupEntry(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: string }).code === 'ER_DUP_ENTRY',
  );
}

async function audit(
  connection: PoolConnection,
  orgId: string,
  userId: string,
  action: string,
  entityType: string,
  entityId: string,
  detail: Record<string, unknown>,
  at: Date,
) {
  await connection.query(
    `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [uuid(), orgId, userId, action, entityType, entityId, JSON.stringify(detail), at, at, at],
  );
}

// ============================================================
// 1. Tax Rates CRUD (historical order_items snapshots remain immutable)
// ============================================================
catalogConfigRouter.get(
  '/tax-rates',
  requireAny(['roles.manage', 'pos.access', 'reports.view']),
  async (req, res, next) => {
    try {
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,name,rate_basis_points,created_at,updated_at
         FROM tax_rates WHERE organization_id=? ORDER BY name`,
        [req.auth!.org],
      );
      return res.json({
        taxRates: rows.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          rateBasisPoints: Number(r.rate_basis_points),
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.post('/tax-rates', requireAny(['roles.manage']), async (req, res, next) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = cleanName(body.name);
  const rateBasisPoints = cleanInt(body.rateBasisPoints, 0, 10000);
  if (!name || rateBasisPoints === null) {
    return sendError(
      res,
      400,
      'INVALID_TAX_RATE',
      'Enter a tax name and rate between 0 and 100% (0–10000 basis points).',
    );
  }
  const connection = await getMysqlPool().getConnection();
  try {
    const id = uuid();
    const at = new Date();
    await connection.beginTransaction();
    await connection.query(
      'INSERT INTO tax_rates(id,organization_id,name,rate_basis_points,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [id, req.auth!.org, name, rateBasisPoints, at, at],
    );
    await audit(
      connection,
      req.auth!.org,
      req.auth!.sub,
      'tax_rate.created',
      'tax_rate',
      id,
      {
        name,
        rateBasisPoints,
      },
      at,
    );
    await connection.commit();
    return res.status(201).json({ id, name, rateBasisPoints });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    if (isDupEntry(error)) {
      return sendError(res, 409, 'DUPLICATE_TAX_RATE', 'A tax rate with that name already exists.');
    }
    return next(error);
  } finally {
    connection.release();
  }
});

catalogConfigRouter.patch(
  '/tax-rates/:id',
  requireAny(['roles.manage']),
  async (req, res, next) => {
    const taxId = validUuid(req.params.id);
    if (!taxId) return sendError(res, 400, 'INVALID_ID', 'Invalid tax rate ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = body.name === undefined ? undefined : cleanName(body.name);
    const rateBasisPoints =
      body.rateBasisPoints === undefined ? undefined : cleanInt(body.rateBasisPoints, 0, 10000);
    if (
      name === null ||
      rateBasisPoints === null ||
      (name === undefined && rateBasisPoints === undefined)
    ) {
      return sendError(
        res,
        400,
        'INVALID_TAX_RATE',
        'Provide a valid tax name and/or rate (0–10000 basis points).',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,rate_basis_points FROM tax_rates WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, taxId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Tax rate not found.');
      }
      const nextName = name ?? String(rows[0].name);
      const nextBps = rateBasisPoints ?? Number(rows[0].rate_basis_points);
      const at = new Date();
      await connection.query(
        'UPDATE tax_rates SET name=?,rate_basis_points=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextName, nextBps, at, req.auth!.org, taxId],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'tax_rate.updated',
        'tax_rate',
        taxId,
        {
          name: nextName,
          rateBasisPoints: nextBps,
        },
        at,
      );
      await connection.commit();
      return res.json({ id: taxId, name: nextName, rateBasisPoints: nextBps });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_TAX_RATE',
          'A tax rate with that name already exists.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.delete(
  '/tax-rates/:id',
  requireAny(['roles.manage']),
  async (req, res, next) => {
    const taxId = validUuid(req.params.id);
    if (!taxId) return sendError(res, 400, 'INVALID_ID', 'Invalid tax rate ID.');
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,rate_basis_points FROM tax_rates WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, taxId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Tax rate not found.');
      }
      const at = new Date();
      await connection.query('DELETE FROM tax_rates WHERE organization_id=? AND id=?', [
        req.auth!.org,
        taxId,
      ]);
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'tax_rate.deleted',
        'tax_rate',
        taxId,
        {
          name: String(rows[0].name),
          rateBasisPoints: Number(rows[0].rate_basis_points),
        },
        at,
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

// ============================================================
// 2. Discount Presets CRUD (migration 028; degrades gracefully on pre-028 schemas)
// ============================================================
catalogConfigRouter.get(
  '/discounts',
  requireAny(['roles.manage', 'pos.access', 'pos.discount.apply']),
  async (req, res, next) => {
    try {
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,code,name,discount_type,CAST(value AS CHAR) value,
          CASE WHEN max_discount_minor IS NULL THEN NULL ELSE CAST(max_discount_minor AS CHAR) END max_discount_minor,
          is_active,created_at,updated_at
         FROM discount_presets WHERE organization_id=? ORDER BY is_active DESC, name`,
        [req.auth!.org],
      );
      return res.json({
        available: true,
        discounts: rows.map((r) => ({
          id: String(r.id),
          code: String(r.code),
          name: String(r.name),
          discountType: String(r.discount_type) as 'fixed' | 'percent',
          value: String(r.value),
          maxDiscountMinor: r.max_discount_minor == null ? null : String(r.max_discount_minor),
          isActive: Number(r.is_active) === 1,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      });
    } catch (error) {
      if (isMissingDiscountTable(error)) {
        return res.json({ available: false, discounts: [] });
      }
      return next(error);
    }
  },
);

catalogConfigRouter.post('/discounts', requireAny(['roles.manage']), async (req, res, next) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = cleanName(body.name);
  const code =
    typeof body.code === 'string' && codePattern.test(body.code.trim())
      ? body.code.trim().toUpperCase()
      : null;
  const discountType =
    body.discountType === 'fixed' || body.discountType === 'percent' ? body.discountType : null;
  const valueBig = discountType ? cleanMinor(body.value) : null;
  const maxMinor =
    body.maxDiscountMinor === undefined ||
    body.maxDiscountMinor === null ||
    body.maxDiscountMinor === ''
      ? null
      : cleanMinor(body.maxDiscountMinor);
  if (
    !name ||
    !code ||
    !discountType ||
    valueBig === null ||
    valueBig <= 0n ||
    (discountType === 'percent' && valueBig > 10000n) ||
    (body.maxDiscountMinor !== undefined &&
      body.maxDiscountMinor !== null &&
      body.maxDiscountMinor !== '' &&
      (maxMinor === null || maxMinor <= 0n))
  ) {
    return sendError(
      res,
      400,
      'INVALID_DISCOUNT',
      'Enter a valid name, code, type (fixed/percent), positive value (percent ≤ 100%), and optional cap.',
    );
  }
  const connection = await getMysqlPool().getConnection();
  try {
    const id = uuid();
    const at = new Date();
    await connection.beginTransaction();
    await connection.query(
      `INSERT INTO discount_presets(id,organization_id,code,name,discount_type,value,max_discount_minor,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,1,?,?)`,
      [
        id,
        req.auth!.org,
        code,
        name,
        discountType,
        valueBig.toString(),
        maxMinor?.toString() ?? null,
        at,
        at,
      ],
    );
    await audit(
      connection,
      req.auth!.org,
      req.auth!.sub,
      'discount_preset.created',
      'discount_preset',
      id,
      {
        code,
        name,
        discountType,
        value: valueBig.toString(),
        maxDiscountMinor: maxMinor?.toString() ?? null,
      },
      at,
    );
    await connection.commit();
    return res.status(201).json({
      id,
      code,
      name,
      discountType,
      value: valueBig.toString(),
      maxDiscountMinor: maxMinor?.toString() ?? null,
      isActive: true,
    });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    if (isMissingDiscountTable(error)) {
      return sendError(
        res,
        503,
        'MIGRATION_REQUIRED',
        'Apply migration 028 to enable discount presets.',
      );
    }
    if (isDupEntry(error)) {
      return sendError(
        res,
        409,
        'DUPLICATE_DISCOUNT',
        'A discount preset with that code already exists.',
      );
    }
    return next(error);
  } finally {
    connection.release();
  }
});

catalogConfigRouter.patch(
  '/discounts/:id',
  requireAny(['roles.manage']),
  async (req, res, next) => {
    const discountId = validUuid(req.params.id);
    if (!discountId) return sendError(res, 400, 'INVALID_ID', 'Invalid discount preset ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id,code,name,discount_type,CAST(value AS CHAR) value,
          CASE WHEN max_discount_minor IS NULL THEN NULL ELSE CAST(max_discount_minor AS CHAR) END max_discount_minor,
          is_active
         FROM discount_presets WHERE organization_id=? AND id=? FOR UPDATE`,
        [req.auth!.org, discountId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Discount preset not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextType =
        body.discountType === undefined
          ? (String(rows[0].discount_type) as 'fixed' | 'percent')
          : body.discountType === 'fixed' || body.discountType === 'percent'
            ? body.discountType
            : null;
      const nextValue =
        body.value === undefined ? BigInt(String(rows[0].value)) : cleanMinor(body.value);
      const nextMax =
        body.maxDiscountMinor === undefined
          ? rows[0].max_discount_minor == null
            ? null
            : BigInt(String(rows[0].max_discount_minor))
          : body.maxDiscountMinor === null || body.maxDiscountMinor === ''
            ? null
            : cleanMinor(body.maxDiscountMinor);
      const nextActive =
        body.isActive === undefined
          ? Number(rows[0].is_active) === 1
          : typeof body.isActive === 'boolean'
            ? body.isActive
            : null;
      if (
        !nextName ||
        !nextType ||
        nextValue === null ||
        nextValue <= 0n ||
        (nextType === 'percent' && nextValue > 10000n) ||
        (body.maxDiscountMinor !== undefined &&
          body.maxDiscountMinor !== null &&
          body.maxDiscountMinor !== '' &&
          (nextMax === null || nextMax <= 0n)) ||
        nextActive === null
      ) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_DISCOUNT', 'Invalid discount preset update values.');
      }
      const at = new Date();
      await connection.query(
        `UPDATE discount_presets SET name=?,discount_type=?,value=?,max_discount_minor=?,is_active=?,updated_at=?
         WHERE organization_id=? AND id=?`,
        [
          nextName,
          nextType,
          nextValue.toString(),
          nextMax?.toString() ?? null,
          nextActive ? 1 : 0,
          at,
          req.auth!.org,
          discountId,
        ],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'discount_preset.updated',
        'discount_preset',
        discountId,
        {
          name: nextName,
          discountType: nextType,
          value: nextValue.toString(),
          maxDiscountMinor: nextMax?.toString() ?? null,
          isActive: nextActive,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: discountId,
        code: String(rows[0].code),
        name: nextName,
        discountType: nextType,
        value: nextValue.toString(),
        maxDiscountMinor: nextMax?.toString() ?? null,
        isActive: nextActive,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isMissingDiscountTable(error)) {
        return sendError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Apply migration 028 to enable discount presets.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// ============================================================
// 3. Dining Tables CRUD (branch-scoped)
// ============================================================
catalogConfigRouter.get(
  '/tables',
  requireAny(['branches.assign', 'roles.manage', 'pos.access']),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const pool = getMysqlPool();
      const [branches] = await pool.query<RowDataPacket[]>(
        `SELECT id,name,code FROM branches WHERE organization_id=? AND status='active' ORDER BY name`,
        [auth.org],
      );
      const allowedBranches: RowDataPacket[] = [];
      for (const b of branches) {
        if (await assertBranchAccess(auth, String(b.id))) allowedBranches.push(b);
      }
      if (!allowedBranches.length) return res.json({ branches: [], tables: [] });
      const ids = allowedBranches.map((b) => String(b.id));
      const [tables] = await pool.query<RowDataPacket[]>(
        `SELECT t.id,t.branch_id,b.name branch_name,t.table_code,t.capacity,t.status,
          EXISTS(SELECT 1 FROM orders o WHERE o.organization_id=t.organization_id AND o.branch_id=t.branch_id
            AND o.dining_table_id=t.id AND o.status='draft' AND o.payment_status='unpaid') occupied
         FROM dining_tables t
         JOIN branches b ON b.organization_id=t.organization_id AND b.id=t.branch_id
         WHERE t.organization_id=? AND t.branch_id IN (${ids.map(() => '?').join(',')})
         ORDER BY b.name,t.table_code`,
        [auth.org, ...ids],
      );
      return res.json({
        branches: allowedBranches.map((b) => ({
          id: String(b.id),
          name: String(b.name),
          code: String(b.code),
        })),
        tables: tables.map((t) => ({
          id: String(t.id),
          branchId: String(t.branch_id),
          branchName: String(t.branch_name),
          tableCode: String(t.table_code),
          capacity: Number(t.capacity),
          status: String(t.status),
          occupied: Number(t.occupied) === 1,
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.post(
  '/tables',
  requireAny(['branches.assign', 'roles.manage']),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const branchId = validUuid(body.branchId);
    const tableCode =
      typeof body.tableCode === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(body.tableCode.trim())
        ? body.tableCode.trim().toUpperCase()
        : null;
    const capacity = cleanInt(body.capacity, 1, 999);
    if (!branchId || !tableCode || capacity === null) {
      return sendError(
        res,
        400,
        'INVALID_TABLE',
        'Select a branch, table code, and capacity (1–999).',
      );
    }
    if (!(await assertBranchAccess(req.auth!, branchId))) {
      return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
    }
    const connection = await getMysqlPool().getConnection();
    try {
      const id = uuid();
      const at = new Date();
      await connection.beginTransaction();
      await connection.query(
        "INSERT INTO dining_tables(id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at) VALUES(?,?,?,?,?,'active',?,?)",
        [id, req.auth!.org, branchId, tableCode, capacity, at, at],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'dining_table.created',
        'dining_table',
        id,
        {
          branchId,
          tableCode,
          capacity,
        },
        at,
      );
      await connection.commit();
      return res.status(201).json({ id, branchId, tableCode, capacity, status: 'active' });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_TABLE',
          'That table code already exists in this branch.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.patch(
  '/tables/:id',
  requireAny(['branches.assign', 'roles.manage']),
  async (req, res, next) => {
    const tableId = validUuid(req.params.id);
    if (!tableId) return sendError(res, 400, 'INVALID_ID', 'Invalid table ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,branch_id,table_code,capacity,status FROM dining_tables WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, tableId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Dining table not found.');
      }
      const branchId = String(rows[0].branch_id);
      if (!(await assertBranchAccess(req.auth!, branchId))) {
        await connection.rollback();
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      }
      const nextCode =
        body.tableCode === undefined
          ? String(rows[0].table_code)
          : typeof body.tableCode === 'string' &&
              /^[A-Za-z0-9_-]{1,32}$/.test(body.tableCode.trim())
            ? body.tableCode.trim().toUpperCase()
            : null;
      const nextCapacity =
        body.capacity === undefined ? Number(rows[0].capacity) : cleanInt(body.capacity, 1, 999);
      const nextStatus =
        body.status === undefined
          ? String(rows[0].status)
          : body.status === 'active' || body.status === 'inactive'
            ? body.status
            : null;
      if (!nextCode || nextCapacity === null || !nextStatus) {
        await connection.rollback();
        return sendError(
          res,
          400,
          'INVALID_TABLE',
          'Enter a valid table code, capacity, and status.',
        );
      }
      if (nextStatus === 'inactive') {
        const [activeOrders] = await connection.query<RowDataPacket[]>(
          "SELECT id FROM orders WHERE organization_id=? AND branch_id=? AND dining_table_id=? AND status='draft' AND payment_status='unpaid' LIMIT 1",
          [req.auth!.org, branchId, tableId],
        );
        if (activeOrders[0]) {
          await connection.rollback();
          return sendError(
            res,
            409,
            'TABLE_IN_USE',
            'Cannot deactivate a table with an active unpaid order.',
          );
        }
      }
      const at = new Date();
      await connection.query(
        'UPDATE dining_tables SET table_code=?,capacity=?,status=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextCode, nextCapacity, nextStatus, at, req.auth!.org, tableId],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'dining_table.updated',
        'dining_table',
        tableId,
        {
          branchId,
          tableCode: nextCode,
          capacity: nextCapacity,
          status: nextStatus,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: tableId,
        branchId,
        tableCode: nextCode,
        capacity: nextCapacity,
        status: nextStatus,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_TABLE',
          'That table code already exists in this branch.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// ============================================================
// 4. Modifier Groups, Options & Product Assignment CRUD (026_product_modifiers)
// ============================================================
catalogConfigRouter.get(
  '/modifiers',
  requireAny(['products.create', 'recipes.view', 'recipes.update', 'roles.manage', 'pos.access']),
  async (req, res, next) => {
    try {
      const pool = getMysqlPool();
      const org = req.auth!.org;
      const [[groups], [options], [products], [links]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          'SELECT id,name,min_select,max_select,is_required,sort_order,status FROM modifier_groups WHERE organization_id=? ORDER BY sort_order,name',
          [org],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,modifier_group_id,name,CAST(price_delta_minor AS CHAR) price_delta_minor,sort_order,status FROM modifiers WHERE organization_id=? ORDER BY sort_order,name',
          [org],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT id,code,name,is_active FROM products WHERE organization_id=? ORDER BY name',
          [org],
        ),
        pool.query<RowDataPacket[]>(
          'SELECT product_id,modifier_group_id,sort_order FROM product_modifier_groups WHERE organization_id=? ORDER BY sort_order',
          [org],
        ),
      ]);
      const linksByProduct = new Map<string, string[]>();
      for (const l of links) {
        const key = String(l.product_id);
        const list = linksByProduct.get(key) ?? [];
        list.push(String(l.modifier_group_id));
        linksByProduct.set(key, list);
      }
      return res.json({
        groups: groups.map((g) => ({
          id: String(g.id),
          name: String(g.name),
          minSelect: Number(g.min_select),
          maxSelect: g.max_select == null ? null : Number(g.max_select),
          isRequired: Number(g.is_required) === 1,
          sortOrder: Number(g.sort_order),
          status: String(g.status),
          options: options
            .filter((o) => String(o.modifier_group_id) === String(g.id))
            .map((o) => ({
              id: String(o.id),
              groupId: String(o.modifier_group_id),
              name: String(o.name),
              priceDeltaMinor: String(o.price_delta_minor),
              sortOrder: Number(o.sort_order),
              status: String(o.status),
            })),
        })),
        products: products.map((p) => ({
          id: String(p.id),
          code: String(p.code),
          name: String(p.name),
          isActive: Number(p.is_active) === 1,
          assignedGroupIds: linksByProduct.get(String(p.id)) ?? [],
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.post(
  '/modifier-groups',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = cleanName(body.name);
    const minSelect = cleanInt(body.minSelect ?? 0, 0, 100);
    const maxSelect =
      body.maxSelect === undefined || body.maxSelect === null || body.maxSelect === ''
        ? null
        : cleanInt(body.maxSelect, 0, 100);
    const isRequired = Boolean(body.isRequired);
    const sortOrder = cleanInt(body.sortOrder ?? 0, 0, 9999);
    const effectiveMin = isRequired && minSelect !== null ? Math.max(1, minSelect) : minSelect;
    if (
      !name ||
      effectiveMin === null ||
      sortOrder === null ||
      (body.maxSelect !== undefined &&
        body.maxSelect !== null &&
        body.maxSelect !== '' &&
        maxSelect === null) ||
      (maxSelect !== null && maxSelect < effectiveMin)
    ) {
      return sendError(
        res,
        400,
        'INVALID_MODIFIER_GROUP',
        'Enter a valid group name, min selection, and max selection (max ≥ min).',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      const id = uuid();
      const at = new Date();
      await connection.beginTransaction();
      await connection.query(
        `INSERT INTO modifier_groups(id,organization_id,name,min_select,max_select,is_required,sort_order,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,'active',?,?)`,
        [id, req.auth!.org, name, effectiveMin, maxSelect, isRequired ? 1 : 0, sortOrder, at, at],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'modifier_group.created',
        'modifier_group',
        id,
        {
          name,
          minSelect: effectiveMin,
          maxSelect,
          isRequired,
        },
        at,
      );
      await connection.commit();
      return res.status(201).json({
        id,
        name,
        minSelect: effectiveMin,
        maxSelect,
        isRequired,
        sortOrder,
        status: 'active',
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_MODIFIER_GROUP',
          'A modifier group with that name already exists.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.patch(
  '/modifier-groups/:id',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const groupId = validUuid(req.params.id);
    if (!groupId) return sendError(res, 400, 'INVALID_ID', 'Invalid modifier group ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,min_select,max_select,is_required,sort_order,status FROM modifier_groups WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, groupId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Modifier group not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextRequired =
        body.isRequired === undefined
          ? Number(rows[0].is_required) === 1
          : Boolean(body.isRequired);
      const rawMin =
        body.minSelect === undefined
          ? Number(rows[0].min_select)
          : cleanInt(body.minSelect, 0, 100);
      const nextMin = rawMin === null ? null : nextRequired ? Math.max(1, rawMin) : rawMin;
      const nextMax =
        body.maxSelect === undefined
          ? rows[0].max_select == null
            ? null
            : Number(rows[0].max_select)
          : body.maxSelect === null || body.maxSelect === ''
            ? null
            : cleanInt(body.maxSelect, 0, 100);
      const nextSort =
        body.sortOrder === undefined
          ? Number(rows[0].sort_order)
          : cleanInt(body.sortOrder, 0, 9999);
      const nextStatus =
        body.status === undefined
          ? String(rows[0].status)
          : body.status === 'active' || body.status === 'inactive'
            ? body.status
            : null;
      if (
        !nextName ||
        nextMin === null ||
        nextSort === null ||
        !nextStatus ||
        (body.maxSelect !== undefined &&
          body.maxSelect !== null &&
          body.maxSelect !== '' &&
          nextMax === null) ||
        (nextMax !== null && nextMax < nextMin)
      ) {
        await connection.rollback();
        return sendError(
          res,
          400,
          'INVALID_MODIFIER_GROUP',
          'Invalid modifier group update values.',
        );
      }
      const at = new Date();
      await connection.query(
        `UPDATE modifier_groups SET name=?,min_select=?,max_select=?,is_required=?,sort_order=?,status=?,updated_at=?
         WHERE organization_id=? AND id=?`,
        [
          nextName,
          nextMin,
          nextMax,
          nextRequired ? 1 : 0,
          nextSort,
          nextStatus,
          at,
          req.auth!.org,
          groupId,
        ],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'modifier_group.updated',
        'modifier_group',
        groupId,
        {
          name: nextName,
          minSelect: nextMin,
          maxSelect: nextMax,
          isRequired: nextRequired,
          status: nextStatus,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: groupId,
        name: nextName,
        minSelect: nextMin,
        maxSelect: nextMax,
        isRequired: nextRequired,
        sortOrder: nextSort,
        status: nextStatus,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_MODIFIER_GROUP',
          'A modifier group with that name already exists.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.post(
  '/modifier-groups/:groupId/options',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const groupId = validUuid(req.params.groupId);
    if (!groupId) return sendError(res, 400, 'INVALID_ID', 'Invalid modifier group ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = cleanName(body.name);
    const priceDeltaMinor = cleanMinor(body.priceDeltaMinor ?? 0);
    const sortOrder = cleanInt(body.sortOrder ?? 0, 0, 9999);
    if (!name || priceDeltaMinor === null || sortOrder === null) {
      return sendError(res, 400, 'INVALID_MODIFIER', 'Enter a valid option name and price delta.');
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [groupRows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM modifier_groups WHERE organization_id=? AND id=? LIMIT 1',
        [req.auth!.org, groupId],
      );
      if (!groupRows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Modifier group not found.');
      }
      const id = uuid();
      const at = new Date();
      await connection.query(
        `INSERT INTO modifiers(id,organization_id,modifier_group_id,name,price_delta_minor,sort_order,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'active',?,?)`,
        [id, req.auth!.org, groupId, name, priceDeltaMinor.toString(), sortOrder, at, at],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'modifier.created',
        'modifier',
        id,
        {
          groupId,
          name,
          priceDeltaMinor: priceDeltaMinor.toString(),
        },
        at,
      );
      await connection.commit();
      return res.status(201).json({
        id,
        groupId,
        name,
        priceDeltaMinor: priceDeltaMinor.toString(),
        sortOrder,
        status: 'active',
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_MODIFIER',
          'That option already exists in this group.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.patch(
  '/modifiers/:id',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const modId = validUuid(req.params.id);
    if (!modId) return sendError(res, 400, 'INVALID_ID', 'Invalid modifier ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,modifier_group_id,name,CAST(price_delta_minor AS CHAR) price_delta_minor,sort_order,status FROM modifiers WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, modId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Modifier option not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextPrice =
        body.priceDeltaMinor === undefined
          ? BigInt(String(rows[0].price_delta_minor))
          : cleanMinor(body.priceDeltaMinor);
      const nextSort =
        body.sortOrder === undefined
          ? Number(rows[0].sort_order)
          : cleanInt(body.sortOrder, 0, 9999);
      const nextStatus =
        body.status === undefined
          ? String(rows[0].status)
          : body.status === 'active' || body.status === 'inactive'
            ? body.status
            : null;
      if (!nextName || nextPrice === null || nextSort === null || !nextStatus) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_MODIFIER', 'Invalid modifier option update values.');
      }
      const at = new Date();
      await connection.query(
        'UPDATE modifiers SET name=?,price_delta_minor=?,sort_order=?,status=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextName, nextPrice.toString(), nextSort, nextStatus, at, req.auth!.org, modId],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'modifier.updated',
        'modifier',
        modId,
        {
          name: nextName,
          priceDeltaMinor: nextPrice.toString(),
          status: nextStatus,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: modId,
        groupId: String(rows[0].modifier_group_id),
        name: nextName,
        priceDeltaMinor: nextPrice.toString(),
        sortOrder: nextSort,
        status: nextStatus,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(
          res,
          409,
          'DUPLICATE_MODIFIER',
          'That option already exists in this group.',
        );
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.put(
  '/products/:productId/modifier-groups',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const productId = validUuid(req.params.productId);
    if (!productId) return sendError(res, 400, 'INVALID_ID', 'Invalid product ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!Array.isArray(body.groupIds) || body.groupIds.length > 50) {
      return sendError(res, 400, 'INVALID_MODIFIER_ASSIGNMENT', 'groupIds must be an array.');
    }
    const groupIds = [...new Set(body.groupIds.map(validUuid))];
    if (groupIds.some((g) => !g)) {
      return sendError(
        res,
        400,
        'INVALID_MODIFIER_ASSIGNMENT',
        'All modifier group IDs must be UUIDs.',
      );
    }
    const cleanGroupIds = groupIds as string[];
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [products] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM products WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, productId],
      );
      if (!products[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Product not found.');
      }
      if (cleanGroupIds.length) {
        const [validGroups] = await connection.query<RowDataPacket[]>(
          `SELECT id FROM modifier_groups WHERE organization_id=? AND id IN (${cleanGroupIds.map(() => '?').join(',')})`,
          [req.auth!.org, ...cleanGroupIds],
        );
        if (validGroups.length !== cleanGroupIds.length) {
          await connection.rollback();
          return sendError(
            res,
            400,
            'INVALID_MODIFIER_GROUP',
            'One or more modifier groups are invalid.',
          );
        }
      }
      const at = new Date();
      await connection.query(
        'DELETE FROM product_modifier_groups WHERE organization_id=? AND product_id=?',
        [req.auth!.org, productId],
      );
      for (const [idx, gId] of cleanGroupIds.entries()) {
        await connection.query(
          'INSERT INTO product_modifier_groups(id,organization_id,product_id,modifier_group_id,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
          [uuid(), req.auth!.org, productId, gId, idx, at, at],
        );
      }
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'product.modifier_groups.updated',
        'product',
        productId,
        { groupIds: cleanGroupIds },
        at,
      );
      await connection.commit();
      return res.json({ productId, groupIds: cleanGroupIds });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// ============================================================
// 5. Products & Variants GET / PATCH / POST variant
// ============================================================
catalogConfigRouter.get(
  '/products',
  requireAny(['products.create', 'recipes.view', 'recipes.update', 'roles.manage']),
  async (req, res, next) => {
    try {
      const pool = getMysqlPool();
      const org = req.auth!.org;
      const [[products], [variants]] = await Promise.all([
        pool.query<RowDataPacket[]>(
          `SELECT p.id,p.code,p.name,p.category_id,c.name category_name,p.is_active,p.kitchen_print_enabled
           FROM products p LEFT JOIN product_categories c ON c.organization_id=p.organization_id AND c.id=p.category_id
           WHERE p.organization_id=? ORDER BY p.name`,
          [org],
        ),
        pool.query<RowDataPacket[]>(
          `SELECT id,product_id,code,name,CAST(price_minor AS CHAR) price_minor,is_active
           FROM product_variants WHERE organization_id=? ORDER BY name`,
          [org],
        ),
      ]);
      return res.json({
        products: products.map((p) => ({
          id: String(p.id),
          code: String(p.code),
          name: String(p.name),
          categoryName: p.category_name ? String(p.category_name) : '',
          isActive: Number(p.is_active) === 1,
          kitchenPrintEnabled: Number(p.kitchen_print_enabled ?? 0) === 1,
          variants: variants
            .filter((v) => String(v.product_id) === String(p.id))
            .map((v) => ({
              id: String(v.id),
              code: String(v.code),
              name: String(v.name),
              priceMinor: String(v.price_minor),
              isActive: Number(v.is_active) === 1,
            })),
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.patch(
  '/products/:id',
  requireAny(['products.create', 'recipes.update', 'roles.manage']),
  async (req, res, next) => {
    const productId = validUuid(req.params.id);
    if (!productId) return sendError(res, 400, 'INVALID_ID', 'Invalid product ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,category_id,is_active,kitchen_print_enabled FROM products WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, productId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Product not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextActive =
        body.isActive === undefined
          ? Number(rows[0].is_active) === 1
          : typeof body.isActive === 'boolean'
            ? body.isActive
            : null;
      const nextKitchenPrint =
        body.kitchenPrintEnabled === undefined
          ? Number(rows[0].kitchen_print_enabled ?? 0) === 1
          : typeof body.kitchenPrintEnabled === 'boolean'
            ? body.kitchenPrintEnabled
            : null;
      if (!nextName || nextActive === null || nextKitchenPrint === null) {
        await connection.rollback();
        return sendError(
          res,
          400,
          'INVALID_PRODUCT',
          'Enter a valid product name, active flag, and kitchen print flag.',
        );
      }
      const at = new Date();
      let nextCatId = rows[0].category_id ? String(rows[0].category_id) : null;
      if (typeof body.categoryName === 'string') {
        const cat = body.categoryName.trim();
        if (!cat) {
          nextCatId = null;
        } else {
          await connection.query(
            'INSERT IGNORE INTO product_categories(id,organization_id,name,sort_order,created_at,updated_at) VALUES(?,?,?,0,?,?)',
            [uuid(), req.auth!.org, cat, at, at],
          );
          const [catRows] = await connection.query<RowDataPacket[]>(
            'SELECT id FROM product_categories WHERE organization_id=? AND name=? LIMIT 1',
            [req.auth!.org, cat],
          );
          nextCatId = catRows[0] ? String(catRows[0].id) : nextCatId;
        }
      }
      await connection.query(
        'UPDATE products SET name=?,category_id=?,is_active=?,kitchen_print_enabled=?,updated_at=? WHERE organization_id=? AND id=?',
        [
          nextName,
          nextCatId,
          nextActive ? 1 : 0,
          nextKitchenPrint ? 1 : 0,
          at,
          req.auth!.org,
          productId,
        ],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'product.updated',
        'product',
        productId,
        {
          name: nextName,
          isActive: nextActive,
          kitchenPrintEnabled: nextKitchenPrint,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: productId,
        name: nextName,
        isActive: nextActive,
        kitchenPrintEnabled: nextKitchenPrint,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.post(
  '/products/:productId/variants',
  requireAny(['products.create', 'roles.manage']),
  async (req, res, next) => {
    const productId = validUuid(req.params.productId);
    if (!productId) return sendError(res, 400, 'INVALID_ID', 'Invalid product ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = cleanName(body.name);
    const code =
      typeof body.code === 'string' && codePattern.test(body.code.trim())
        ? body.code.trim().toUpperCase()
        : null;
    const priceMinor = cleanMinor(body.priceMinor);
    if (!name || !code || priceMinor === null) {
      return sendError(
        res,
        400,
        'INVALID_VARIANT',
        'Enter a variant name, code, and non-negative price.',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [products] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM products WHERE organization_id=? AND id=? LIMIT 1',
        [req.auth!.org, productId],
      );
      if (!products[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Product not found.');
      }
      const id = uuid();
      const at = new Date();
      await connection.query(
        'INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)',
        [id, req.auth!.org, productId, code, name, priceMinor.toString(), at, at],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'product_variant.created',
        'product_variant',
        id,
        {
          productId,
          code,
          name,
          priceMinor: priceMinor.toString(),
        },
        at,
      );
      await connection.commit();
      return res
        .status(201)
        .json({ id, productId, code, name, priceMinor: priceMinor.toString(), isActive: true });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (isDupEntry(error)) {
        return sendError(res, 409, 'DUPLICATE_VARIANT', 'A variant with that code already exists.');
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

catalogConfigRouter.patch(
  '/variants/:id',
  requireAny(['products.create', 'recipes.update', 'roles.manage']),
  async (req, res, next) => {
    const variantId = validUuid(req.params.id);
    if (!variantId) return sendError(res, 400, 'INVALID_ID', 'Invalid variant ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,CAST(price_minor AS CHAR) price_minor,is_active FROM product_variants WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, variantId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Variant not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextPrice =
        body.priceMinor === undefined
          ? BigInt(String(rows[0].price_minor))
          : cleanMinor(body.priceMinor);
      const nextActive =
        body.isActive === undefined
          ? Number(rows[0].is_active) === 1
          : typeof body.isActive === 'boolean'
            ? body.isActive
            : null;
      if (!nextName || nextPrice === null || nextActive === null) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_VARIANT', 'Enter valid variant details.');
      }
      const at = new Date();
      await connection.query(
        'UPDATE product_variants SET name=?,price_minor=?,is_active=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextName, nextPrice.toString(), nextActive ? 1 : 0, at, req.auth!.org, variantId],
      );
      await audit(
        connection,
        req.auth!.org,
        req.auth!.sub,
        'product_variant.updated',
        'product_variant',
        variantId,
        {
          name: nextName,
          priceMinor: nextPrice.toString(),
          isActive: nextActive,
        },
        at,
      );
      await connection.commit();
      return res.json({
        id: variantId,
        name: nextName,
        priceMinor: nextPrice.toString(),
        isActive: nextActive,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// ============================================================
// 6. Ingredients GET / PATCH (emits ingredient.updated v2)
// ============================================================
catalogConfigRouter.get(
  '/ingredients',
  requireAny(['ingredients.view', 'inventory.view', 'ingredients.update']),
  async (req, res, next) => {
    try {
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT i.id,i.code,i.name,i.base_unit_id,u.name unit_name,i.description,
          CAST(i.minimum_stock AS CHAR) minimum_stock,CAST(i.reorder_level AS CHAR) reorder_level,i.is_active
         FROM ingredients i JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
         WHERE i.organization_id=? ORDER BY i.name`,
        [req.auth!.org],
      );
      return res.json({
        ingredients: rows.map((r) => ({
          id: String(r.id),
          code: String(r.code),
          name: String(r.name),
          baseUnitId: String(r.base_unit_id),
          unitName: String(r.unit_name),
          description: r.description ? String(r.description) : '',
          minimumStock: formatScaledDecimal(parseMysqlDecimal6(r.minimum_stock)),
          reorderLevel: formatScaledDecimal(parseMysqlDecimal6(r.reorder_level)),
          isActive: Number(r.is_active) === 1,
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.patch(
  '/ingredients/:id',
  requireAny(['ingredients.update']),
  async (req, res, next) => {
    const ingId = validUuid(req.params.id);
    if (!ingId) return sendError(res, 400, 'INVALID_ID', 'Invalid ingredient ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id,code,name,base_unit_id,purchase_unit_id,description,
          CAST(minimum_stock AS CHAR) minimum_stock,CAST(reorder_level AS CHAR) reorder_level,is_active,created_at
         FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE`,
        [req.auth!.org, ingId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Ingredient not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextDesc =
        body.description === undefined
          ? rows[0].description
            ? String(rows[0].description)
            : null
          : typeof body.description === 'string' && body.description.trim().length <= 500
            ? body.description.trim() || null
            : undefined;
      const parseOptDec = (raw: unknown, fallback: unknown) => {
        if (raw === undefined) return parseMysqlDecimal6(fallback);
        if (typeof raw !== 'string' || !decimal6Pattern.test(raw.trim())) return null;
        return parseScaledDecimal(raw.trim());
      };
      const nextMin = parseOptDec(body.minimumStock, rows[0].minimum_stock);
      const nextReorder = parseOptDec(body.reorderLevel, rows[0].reorder_level);
      const prevActive = Number(rows[0].is_active) === 1;
      const nextActive =
        body.isActive === undefined
          ? prevActive
          : typeof body.isActive === 'boolean'
            ? body.isActive
            : null;
      if (
        !nextName ||
        nextDesc === undefined ||
        nextMin === null ||
        nextReorder === null ||
        nextActive === null
      ) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_INGREDIENT', 'Enter valid ingredient details.');
      }
      const at = new Date();
      await connection.query(
        'UPDATE ingredients SET name=?,description=?,minimum_stock=?,reorder_level=?,is_active=?,updated_at=? WHERE organization_id=? AND id=?',
        [
          nextName,
          nextDesc,
          formatScaledDecimal(nextMin),
          formatScaledDecimal(nextReorder),
          nextActive ? 1 : 0,
          at,
          req.auth!.org,
          ingId,
        ],
      );
      const auditId = uuid();
      const op = nextActive === prevActive ? 'updated' : nextActive ? 'activated' : 'deactivated';
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'ingredient.updated','ingredient',?,?,?,?,?)`,
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          ingId,
          JSON.stringify({ op, name: nextName, isActive: nextActive }),
          at,
          at,
          at,
        ],
      );
      const branchId = await resolveWebEventBranchId(connection, req.auth!.org, req.auth!.branch);
      if (branchId) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: req.auth!.org,
          branchId,
          actorUserId: req.auth!.sub,
          eventType: 'ingredient.updated',
          aggregateType: 'ingredient',
          aggregateId: ingId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: ingId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'ingredient',
            entityId: ingId,
            operation: op,
            actorUserId: req.auth!.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id: ingId,
              code: String(rows[0].code),
              name: nextName,
              baseUnitId: String(rows[0].base_unit_id),
              purchaseUnitId: rows[0].purchase_unit_id ? String(rows[0].purchase_unit_id) : null,
              description: nextDesc,
              minimumStockScaled: Number(nextMin),
              reorderLevelScaled: Number(nextReorder),
              active: nextActive,
              createdAt: new Date(rows[0].created_at as string | Date).toISOString(),
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return res.json({ id: ingId, name: nextName, isActive: nextActive });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// ============================================================
// 7. Customers GET / PATCH (emits customer.update v2)
// ============================================================
catalogConfigRouter.get(
  '/customers',
  requireAny(['customers.create', 'customers.update', 'pos.access', 'roles.manage']),
  async (req, res, next) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const params: unknown[] = [req.auth!.org];
      let filter = '';
      if (q) {
        filter = ' AND (name LIKE ? OR phone LIKE ? OR email LIKE ? OR code LIKE ?)';
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,code,name,phone,email,created_at,updated_at FROM customers
         WHERE organization_id=?${filter} ORDER BY name LIMIT 500`,
        params,
      );
      return res.json({
        customers: rows.map((r) => ({
          id: String(r.id),
          code: String(r.code),
          name: String(r.name),
          phone: r.phone ? String(r.phone) : '',
          email: r.email ? String(r.email) : '',
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

catalogConfigRouter.patch(
  '/customers/:id',
  requireAny(['customers.update']),
  async (req, res, next) => {
    const custId = validUuid(req.params.id);
    if (!custId) return sendError(res, 400, 'INVALID_ID', 'Invalid customer ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,code,name,phone,email,created_at FROM customers WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, custId],
      );
      if (!rows[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Customer not found.');
      }
      const nextName = body.name === undefined ? String(rows[0].name) : cleanName(body.name);
      const nextPhone =
        body.phone === undefined
          ? rows[0].phone
            ? String(rows[0].phone)
            : null
          : typeof body.phone === 'string' && body.phone.trim().length <= 50
            ? body.phone.trim() || null
            : undefined;
      const nextEmail =
        body.email === undefined
          ? rows[0].email
            ? String(rows[0].email)
            : null
          : typeof body.email === 'string' && body.email.trim().length <= 191
            ? body.email.trim() || null
            : undefined;
      if (!nextName || nextPhone === undefined || nextEmail === undefined) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_CUSTOMER', 'Enter valid customer details.');
      }
      const at = new Date();
      await connection.query(
        'UPDATE customers SET name=?,phone=?,email=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextName, nextPhone, nextEmail, at, req.auth!.org, custId],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'customer.updated','customer',?,?,?,?,?)`,
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          custId,
          JSON.stringify({ name: nextName }),
          at,
          at,
          at,
        ],
      );
      const branchId = await resolveWebEventBranchId(connection, req.auth!.org, req.auth!.branch);
      if (branchId) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: req.auth!.org,
          branchId,
          actorUserId: req.auth!.sub,
          eventType: 'customer.update',
          aggregateType: 'customer',
          aggregateId: custId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: custId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'customer',
            entityId: custId,
            operation: 'updated',
            actorUserId: req.auth!.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id: custId,
              code: String(rows[0].code),
              name: nextName,
              phone: nextPhone,
              email: nextEmail,
              createdAt: new Date(rows[0].created_at as string | Date).toISOString(),
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return res.json({
        id: custId,
        code: String(rows[0].code),
        name: nextName,
        phone: nextPhone,
        email: nextEmail,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);
