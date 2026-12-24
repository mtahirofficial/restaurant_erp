import { Router } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import {
  assertBranchAccess,
  authenticate,
  requirePermission,
  sendError,
} from '../auth/middleware.js';
import { csrfGuard } from '../auth/routes.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import { checkoutWebPos, parseWebCheckout, WebCheckoutError } from './web-checkout.js';

export const webCheckoutRouter = Router();
webCheckoutRouter.use(csrfGuard, authenticate);

webCheckoutRouter.post(
  '/checkout',
  requirePermission('pos.order.create'),
  requirePermission('pos.order.finalize'),
  async (request, response, next) => {
    try {
      const input = parseWebCheckout(request.body);
      const auth = request.auth!;
      if (!(await assertBranchAccess(auth, input.branchId)))
        return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
      if (input.discountMinor && !auth.permissions.includes('pos.discount.apply'))
        return sendError(response, 403, 'DISCOUNT_DENIED', 'Discount permission is required.');
      const result = await checkoutWebPos(
        getMysqlPool(),
        { organizationId: auth.org, userId: auth.sub },
        input,
      );
      return response.status(result.alreadyFinalized ? 200 : 201).json(result);
    } catch (error) {
      if (error instanceof WebCheckoutError)
        return sendError(response, error.status, error.code, error.message);
      if (error instanceof RangeError)
        return sendError(response, 400, 'CHECKOUT_VALIDATION', error.message);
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
          'Insufficient stock for ' +
            String(rows[0]?.name ?? 'a required ingredient') +
            '. No sale was finalized.',
        );
      }
      if (error instanceof Error && /^(MISSING_RECIPE|EMPTY_RECIPE):/.test(error.message))
        return sendError(
          response,
          409,
          'RECIPE_UNAVAILABLE',
          'A product recipe is unavailable. No sale was finalized.',
        );
      return next(error);
    }
  },
);

webCheckoutRouter.post(
  '/customers',
  requirePermission('customers.create'),
  async (request, response, next) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    if (!name || name.length > 191 || !phone || phone.length > 50)
      return sendError(
        response,
        400,
        'CUSTOMER_INVALID',
        'Customer name and phone number are required.',
      );
    const connection = await getMysqlPool().getConnection();
    try {
      const auth = request.auth!;
      const id = uuid();
      const at = new Date();
      await connection.beginTransaction();
      await connection.query(
        'INSERT INTO customers(id,organization_id,code,name,phone,email,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?)',
        [id, auth.org, 'POS-' + id.slice(0, 8).toUpperCase(), name, phone, at, at],
      );
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'pos.customer.create','customer',?,'{"source":"web"}',?,?,?)`,
        [uuid(), auth.org, auth.sub, id, at, at, at],
      );
      await connection.commit();
      return response.status(201).json({ customer: { id, name, phone, email: null } });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);
