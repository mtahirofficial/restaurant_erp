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
import type { Response } from 'express';
import {
  listWebKitchenPrintHistory,
  mapWebKitchenPrintError,
  recordWebKitchenPrintAttempt,
  requestWebKitchenPrint,
  WebKitchenPrintError,
} from './web-kitchen-print.js';
import {
  listWebInvoicePrintHistory,
  mapWebInvoicePrintError,
  recordWebInvoicePrintAttempt,
  requestWebInvoicePrint,
  WebInvoicePrintError,
} from './web-invoice-print.js';
import {
  publishWebSyncEvent,
  resolveWebEventBranchId,
  webOriginDeviceId,
} from '../sync/web-publish.js';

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
      const code = 'POS-' + id.slice(0, 8).toUpperCase();
      const auditId = uuid();
      const at = new Date();
      await connection.beginTransaction();
      await connection.query(
        'INSERT INTO customers(id,organization_id,code,name,phone,email,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?)',
        [id, auth.org, code, name, phone, at, at],
      );
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'pos.customer.create','customer',?,'{"source":"web"}',?,?,?)`,
        [auditId, auth.org, auth.sub, id, at, at, at],
      );
      const branchId = await resolveWebEventBranchId(connection, auth.org, auth.branch);
      if (branchId) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId,
          actorUserId: auth.sub,
          eventType: 'customer.create',
          aggregateType: 'customer',
          aggregateId: id,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId,
            deviceId: webOriginDeviceId(auth.org, branchId),
            sourceTransactionId: id,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'customer',
            entityId: id,
            operation: 'created',
            actorUserId: auth.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id,
              code,
              name,
              phone,
              email: null,
              createdAt: atIso,
              updatedAt: atIso,
            },
          },
        });
      }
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

function respondWebKitchenPrintError(
  response: Response,
  error: unknown,
  action: 'request' | 'attempt' | 'history',
) {
  if (error instanceof WebKitchenPrintError) {
    return sendError(response, error.status, error.code, error.message);
  }
  const mapped = mapWebKitchenPrintError(error);
  console.error('Web kitchen print failed', {
    action,
    code: mapped.code,
    driverCode: mapped.driverCode,
    errorName: error instanceof Error ? error.name : 'UnknownError',
  });
  return sendError(response, mapped.status, mapped.code, mapped.message);
}

webCheckoutRouter.post(
  '/orders/:orderId/items/:itemId/kitchen-print',
  requirePermission('printing.kitchen'),
  async (request, response) => {
    try {
      const auth = request.auth!;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const branchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
      if (!branchId || !(await assertBranchAccess(auth, branchId)))
        return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
      const result = await requestWebKitchenPrint(
        getMysqlPool(),
        {
          organizationId: auth.org,
          branchId,
          userId: auth.sub,
          permissions: auth.permissions,
        },
        {
          orderId: request.params.orderId,
          itemId: request.params.itemId,
          idempotencyKey: body.idempotencyKey,
          paperWidthMm: body.paperWidthMm,
          reprintReason: body.reprintReason,
        },
      );
      return response.status(result.historyRecorded && !result.duplicate ? 201 : 200).json(result);
    } catch (error) {
      return respondWebKitchenPrintError(response, error, 'request');
    }
  },
);

webCheckoutRouter.post(
  '/kitchen-print/:jobId/attempts',
  requirePermission('printing.kitchen'),
  async (request, response) => {
    try {
      const auth = request.auth!;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const branchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
      if (!branchId || !(await assertBranchAccess(auth, branchId)))
        return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
      const result = await recordWebKitchenPrintAttempt(
        getMysqlPool(),
        {
          organizationId: auth.org,
          branchId,
          userId: auth.sub,
          permissions: auth.permissions,
        },
        {
          jobId: request.params.jobId,
          status: body.status,
          error: body.error,
        },
      );
      return response.status(201).json(result);
    } catch (error) {
      return respondWebKitchenPrintError(response, error, 'attempt');
    }
  },
);

function respondWebInvoicePrintError(
  response: Response,
  error: unknown,
  action: 'request' | 'attempt' | 'history',
) {
  if (error instanceof WebInvoicePrintError) {
    return sendError(response, error.status, error.code, error.message);
  }
  const mapped = mapWebInvoicePrintError(error);
  console.error('Web invoice print failed', {
    action,
    code: mapped.code,
    driverCode: mapped.driverCode,
    errorName: error instanceof Error ? error.name : 'UnknownError',
  });
  return sendError(response, mapped.status, mapped.code, mapped.message);
}

webCheckoutRouter.post('/invoices/:invoiceId/print', async (request, response) => {
  try {
    const auth = request.auth!;
    if (
      !auth.permissions.includes('printing.invoice') &&
      !auth.permissions.includes('printing.invoice.reprint')
    )
      return sendError(response, 403, 'FORBIDDEN', 'Invoice printing permission is required.');
    const body = (request.body ?? {}) as Record<string, unknown>;
    const branchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
    if (!branchId || !(await assertBranchAccess(auth, branchId)))
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    const result = await requestWebInvoicePrint(
      getMysqlPool(),
      {
        organizationId: auth.org,
        branchId,
        userId: auth.sub,
        permissions: auth.permissions,
      },
      {
        invoiceId: request.params.invoiceId,
        idempotencyKey: body.idempotencyKey,
        paperWidthMm: body.paperWidthMm,
        reprintReason: body.reprintReason,
      },
    );
    return response.status(result.historyRecorded && !result.duplicate ? 201 : 200).json(result);
  } catch (error) {
    return respondWebInvoicePrintError(response, error, 'request');
  }
});

webCheckoutRouter.post('/invoice-print/:jobId/attempts', async (request, response) => {
  try {
    const auth = request.auth!;
    if (
      !auth.permissions.includes('printing.invoice') &&
      !auth.permissions.includes('printing.invoice.reprint')
    )
      return sendError(response, 403, 'FORBIDDEN', 'Invoice printing permission is required.');
    const body = (request.body ?? {}) as Record<string, unknown>;
    const branchId = typeof body.branchId === 'string' ? body.branchId.trim() : '';
    if (!branchId || !(await assertBranchAccess(auth, branchId)))
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    const result = await recordWebInvoicePrintAttempt(
      getMysqlPool(),
      {
        organizationId: auth.org,
        branchId,
        userId: auth.sub,
        permissions: auth.permissions,
      },
      {
        jobId: request.params.jobId,
        status: body.status,
        error: body.error,
      },
    );
    return response.status(201).json(result);
  } catch (error) {
    return respondWebInvoicePrintError(response, error, 'attempt');
  }
});

webCheckoutRouter.get('/invoices/:invoiceId/print-history', async (request, response) => {
  try {
    const auth = request.auth!;
    if (
      !auth.permissions.includes('printing.invoice') &&
      !auth.permissions.includes('printing.invoice.reprint') &&
      !auth.permissions.includes('printing.history.view')
    )
      return sendError(response, 403, 'FORBIDDEN', 'Invoice printing permission is required.');
    const branchId =
      typeof request.query.branchId === 'string' ? request.query.branchId.trim() : '';
    if (!branchId || !(await assertBranchAccess(auth, branchId)))
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    const result = await listWebInvoicePrintHistory(
      getMysqlPool(),
      {
        organizationId: auth.org,
        branchId,
        userId: auth.sub,
        permissions: auth.permissions,
      },
      request.params.invoiceId,
    );
    return response.json(result);
  } catch (error) {
    return respondWebInvoicePrintError(response, error, 'history');
  }
});

webCheckoutRouter.get('/orders/:orderId/kitchen-print-history', async (request, response) => {
  try {
    const auth = request.auth!;
    if (
      !auth.permissions.includes('printing.kitchen') &&
      !auth.permissions.includes('printing.history.view')
    )
      return sendError(response, 403, 'FORBIDDEN', 'Kitchen printing permission is required.');
    const branchId =
      typeof request.query.branchId === 'string' ? request.query.branchId.trim() : '';
    if (!branchId || !(await assertBranchAccess(auth, branchId)))
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    const result = await listWebKitchenPrintHistory(
      getMysqlPool(),
      {
        organizationId: auth.org,
        branchId,
        userId: auth.sub,
        permissions: auth.permissions,
      },
      request.params.orderId,
    );
    return response.json(result);
  } catch (error) {
    return respondWebKitchenPrintError(response, error, 'history');
  }
});
