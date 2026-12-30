import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { KitchenTicketSnapshot } from '@restaurant/business-logic';
import { uuid } from '../auth/security.js';
import {
  canPublishWebSyncEvents,
  publishWebSyncEvent,
  webBrowserPrinterId,
  webOriginDeviceId,
  webPrinterConfiguredEventId,
} from '../sync/web-publish.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class WebKitchenPrintError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface WebKitchenPrintScope {
  organizationId: string;
  branchId: string;
  userId: string;
  permissions: string[];
}

function validId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value))
    throw new WebKitchenPrintError(400, 'PRINT_VALIDATION', `${label} must be a UUID.`);
  return value.toLowerCase();
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

async function queryRows(connection: PoolConnection, sql: string, args: unknown[]) {
  const [rows] = await connection.query<RowDataPacket[]>(sql, args);
  return rows;
}

async function inspectPrintSchema(connection: PoolConnection) {
  const columns = await queryRows(
    connection,
    `SELECT COLUMN_NAME, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kitchen_print_jobs'
       AND COLUMN_NAME IN ('printer_device_id','printer_snapshot')`,
    [],
  );
  const printerDeviceCol = columns.find((col) => col.COLUMN_NAME === 'printer_device_id');
  const hasPrinterSnapshot = columns.some((col) => col.COLUMN_NAME === 'printer_snapshot');
  return {
    printerDeviceNullable: String(printerDeviceCol?.IS_NULLABLE ?? 'NO').toUpperCase() === 'YES',
    hasPrinterSnapshot,
  };
}

function extractReprintReason(payload: unknown): string | null {
  try {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === 'object' && 'reprintReason' in parsed) {
      const value = (parsed as Record<string, unknown>).reprintReason;
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    }
  } catch {
    // Ignore malformed legacy payload.
  }
  return null;
}

function extractTicketFromPayload(payload: unknown): KitchenTicketSnapshot | null {
  try {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === 'object' && 'orderNumber' in parsed && 'productName' in parsed)
      return parsed as KitchenTicketSnapshot;
  } catch {
    // Ignore malformed legacy payload.
  }
  return null;
}

function sanitizePrintItemSnapshot(
  ticket: KitchenTicketSnapshot,
  orderId: string,
  orderItemId: string,
  reprintReason: string | null,
): Record<string, unknown> {
  return {
    orderId,
    orderItemId,
    orderNumber: ticket.orderNumber,
    orderType: ticket.orderType,
    tableCode: ticket.tableCode,
    productName: ticket.productName,
    variantName: ticket.variantName,
    quantity: ticket.quantity,
    notes: ticket.notes,
    modifiers: ticket.modifiers,
    restaurantName: ticket.restaurantName,
    branchName: ticket.branchName,
    branchPhone: ticket.branchPhone,
    ticketReference: ticket.ticketReference,
    printedAt: ticket.printedAt,
    paperWidthMm: ticket.paperWidthMm,
    ...(reprintReason ? { reprintReason } : {}),
  };
}

export function resolveDisplayRestaurantName(
  item: Record<string, unknown>,
  context: {
    organizationId: string;
    branchId: string;
    orderId: string;
    contextLabel?: string;
  },
  warn: (message: string, detail: Record<string, string>) => void = console.warn,
): string {
  const configured = typeof item.restaurant_name === 'string' ? item.restaurant_name.trim() : '';
  if (configured) return configured;
  warn(
    `${context.contextLabel ?? 'Web kitchen print'} restaurant name is missing; using fallback.`,
    {
      organizationId: context.organizationId,
      branchId: context.branchId,
      orderId: context.orderId,
    },
  );
  const branchName = typeof item.branch_name === 'string' ? item.branch_name.trim() : '';
  return branchName || 'Unnamed Restaurant';
}

export function resolveKitchenRestaurantName(
  item: Record<string, unknown>,
  context: { organizationId: string; branchId: string; orderId: string },
  warn: (message: string, detail: Record<string, string>) => void = console.warn,
): string {
  return resolveDisplayRestaurantName(item, context, warn);
}

export function mapWebKitchenPrintError(error: unknown): {
  status: number;
  code: string;
  message: string;
  driverCode: string | null;
} {
  if (error instanceof WebKitchenPrintError) {
    return { status: error.status, code: error.code, message: error.message, driverCode: null };
  }
  const rawDriverCode =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : null;
  const driverCode = rawDriverCode && /^ER_[A-Z0-9_]+$/.test(rawDriverCode) ? rawDriverCode : null;
  if (driverCode === 'ER_DUP_ENTRY') {
    return {
      status: 409,
      code: 'PRINT_CONFLICT',
      message:
        'A duplicate kitchen print request conflicted with an existing record. Refresh print history and try again.',
      driverCode,
    };
  }
  if (driverCode === 'ER_NO_REFERENCED_ROW_2' || driverCode === 'ER_ROW_IS_REFERENCED_2') {
    return {
      status: 409,
      code: 'PRINT_REFERENCE_MISSING',
      message:
        'Required order, branch, or printer data could not be verified. Save or reload the order and try again.',
      driverCode,
    };
  }
  if (driverCode === 'ER_BAD_FIELD_ERROR' || driverCode === 'ER_NO_SUCH_TABLE') {
    return {
      status: 503,
      code: 'PRINT_SCHEMA_UNAVAILABLE',
      message:
        'Kitchen print storage is not aligned with the server version. Please contact support.',
      driverCode,
    };
  }
  if (
    error instanceof Error &&
    /^(Web sync event identity|Invalid Web sync payload)/.test(error.message)
  ) {
    return {
      status: 409,
      code: 'PRINT_SYNC_ERROR',
      message:
        'Kitchen print could not be synced due to a print configuration conflict. Please contact support.',
      driverCode,
    };
  }
  return {
    status: 500,
    code: 'PRINT_FAILED',
    message: 'Kitchen print request failed on the server. Please retry or check server logs.',
    driverCode,
  };
}

export async function requestWebKitchenPrint(
  pool: Pool,
  scope: WebKitchenPrintScope,
  params: {
    orderId: unknown;
    itemId: unknown;
    idempotencyKey?: unknown;
    paperWidthMm?: unknown;
    reprintReason?: unknown;
  },
) {
  if (!scope.permissions.includes('printing.kitchen'))
    throw new WebKitchenPrintError(403, 'FORBIDDEN', 'Kitchen printing permission is required.');
  const orderId = validId(params.orderId, 'Order ID');
  const itemId = validId(params.itemId, 'Order item ID');
  const idempotencyKey =
    params.idempotencyKey == null || params.idempotencyKey === ''
      ? uuid()
      : validId(params.idempotencyKey, 'Idempotency key');
  const requestedWidth =
    params.paperWidthMm === 58 || params.paperWidthMm === 80 ? params.paperWidthMm : null;
  const reprintReason = cleanText(params.reprintReason, 500);

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [branchRow] = await queryRows(
      connection,
      "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
      [scope.organizationId, scope.branchId],
    );
    if (!branchRow)
      throw new WebKitchenPrintError(403, 'BRANCH_DENIED', 'This branch is unavailable.');

    const [item] = await queryRows(
      connection,
      `SELECT o.id order_id,o.order_number,o.order_type,o.status order_status,t.table_code,
        oi.id item_id,oi.product_name_snapshot product_name,oi.variant_name_snapshot variant_name,
        oi.quantity,oi.notes,b.name branch_name,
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
         AND o.status IN ('draft','finalized','completed')
       FOR UPDATE`,
      [scope.organizationId, scope.branchId, orderId, itemId],
    );
    if (!item)
      throw new WebKitchenPrintError(
        404,
        'ORDER_ITEM_NOT_FOUND',
        'Save the current order first. This item was not found in the selected branch.',
      );

    // Return existing job on duplicate retry before requiring reprint confirmation.
    const [existingRetry] = await queryRows(
      connection,
      `SELECT id,status,parent_job_id,payload FROM kitchen_print_jobs
       WHERE organization_id=? AND branch_id=? AND order_item_id=? AND device_id IS NULL
         AND idempotency_key=? LIMIT 1`,
      [scope.organizationId, scope.branchId, itemId, idempotencyKey],
    );
    if (existingRetry) {
      const savedTicket = extractTicketFromPayload(existingRetry.payload);
      await connection.commit();
      if (savedTicket) {
        return {
          jobId: String(existingRetry.id),
          status: String(existingRetry.status),
          isReprint: Boolean(existingRetry.parent_job_id),
          historyRecorded: true,
          duplicate: true,
          warning: null,
          ticket: savedTicket,
        };
      }
    }

    const [priorJob] = await queryRows(
      connection,
      `SELECT id,status FROM kitchen_print_jobs
       WHERE organization_id=? AND branch_id=? AND order_item_id=?
       ORDER BY created_at DESC,id DESC LIMIT 1`,
      [scope.organizationId, scope.branchId, itemId],
    );
    if (priorJob) {
      if (!scope.permissions.includes('printing.kitchen.reprint'))
        throw new WebKitchenPrintError(
          403,
          'REPRINT_DENIED',
          'Missing printing.kitchen.reprint permission to reprint this item.',
        );
      if (!reprintReason)
        throw new WebKitchenPrintError(
          409,
          'KITCHEN_REPRINT_CONFIRM_REQUIRED',
          'This item was already sent to the kitchen. Enter a reprint reason to continue.',
        );
    }

    const modifierRows = await queryRows(
      connection,
      'SELECT name_snapshot FROM order_item_modifiers WHERE organization_id=? AND order_item_id=? ORDER BY created_at,id',
      [scope.organizationId, itemId],
    );
    const [branchPrinter] = await queryRows(
      connection,
      `SELECT id,name,paper_width_mm FROM printer_devices
       WHERE organization_id=? AND branch_id=? AND device_id IS NULL
         AND connection_type='os_dialog' AND status='active'
         AND printer_role IN ('kitchen','both')
       ORDER BY is_default DESC,name LIMIT 1`,
      [scope.organizationId, scope.branchId],
    );

    const paperWidthMm: 58 | 80 =
      requestedWidth ?? (Number(branchPrinter?.paper_width_mm) === 58 ? 58 : 80);
    const at = new Date();
    const jobId = uuid();
    const ticket: KitchenTicketSnapshot = {
      restaurantName: resolveKitchenRestaurantName(item, {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        orderId,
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
      ticketReference: jobId,
      printedAt: at.toISOString(),
      paperWidthMm,
    };
    const jobPayload = {
      ...ticket,
      orderId,
      orderItemId: itemId,
      reprintReason: priorJob ? reprintReason : null,
      channel: 'web',
      printMethod: 'browser_dialog',
    };

    const schema = await inspectPrintSchema(connection);
    const canPersistJob = Boolean(branchPrinter?.id) || schema.printerDeviceNullable;
    if (canPersistJob) {
      const originDeviceId = webOriginDeviceId(scope.organizationId, scope.branchId);
      const effectivePrinterId = branchPrinter?.id
        ? String(branchPrinter.id)
        : webBrowserPrinterId(scope.organizationId, scope.branchId);
      const effectivePrinterLabel = branchPrinter?.name
        ? String(branchPrinter.name)
        : 'Browser print dialog';
      const printerSnapshotObj = {
        printerId: effectivePrinterId,
        label: effectivePrinterLabel,
        connectionType: 'os_dialog',
        printerRole: 'kitchen',
        paperWidthMm,
      };
      const printerSnapshot = JSON.stringify({
        ...printerSnapshotObj,
        printerId: branchPrinter?.id ? String(branchPrinter.id) : null,
      });
      if (schema.hasPrinterSnapshot) {
        await connection.query(
          `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,printer_snapshot,
           status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
           VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,NULL,0)`,
          [
            jobId,
            scope.organizationId,
            scope.branchId,
            orderId,
            branchPrinter?.id ? String(branchPrinter.id) : null,
            printerSnapshot,
            JSON.stringify(jobPayload),
            at,
            at,
            itemId,
            idempotencyKey,
            priorJob?.id ? String(priorJob.id) : null,
            scope.userId,
          ],
        );
      } else {
        await connection.query(
          `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,
           status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
           VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,NULL,0)`,
          [
            jobId,
            scope.organizationId,
            scope.branchId,
            orderId,
            branchPrinter?.id ? String(branchPrinter.id) : null,
            JSON.stringify(jobPayload),
            at,
            at,
            itemId,
            idempotencyKey,
            priorJob?.id ? String(priorJob.id) : null,
            scope.userId,
          ],
        );
      }
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'printing.kitchen.web_requested','kitchen_print_job',?,?,?,?,?)`,
        [
          auditId,
          scope.organizationId,
          scope.userId,
          jobId,
          JSON.stringify({
            source: 'web',
            branchId: scope.branchId,
            orderId,
            orderItemId: itemId,
            isReprint: Boolean(priorJob),
            reprintReason: priorJob ? reprintReason : null,
          }),
          at,
          at,
          at,
        ],
      );
      if (!branchPrinter?.id && (await canPublishWebSyncEvents(connection))) {
        const printerEventId = webPrinterConfiguredEventId(effectivePrinterId);
        // Serialize on the change-feed lock so concurrent first prints emit the synthetic
        // browser-printer event once instead of reusing its deterministic ID with new metadata.
        await connection.query('SELECT id FROM sync_change_feed_lock WHERE id=1 FOR UPDATE');
        const [existingPrinterEvent] = await queryRows(
          connection,
          'SELECT id FROM sync_events WHERE organization_id=? AND id=? LIMIT 1',
          [scope.organizationId, printerEventId],
        );
        if (!existingPrinterEvent) {
          await publishWebSyncEvent(connection, {
            id: printerEventId,
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            actorUserId: scope.userId,
            eventType: 'printer.configured',
            aggregateType: 'printer_device',
            aggregateId: effectivePrinterId,
            occurredAt: at,
            payload: {
              contractVersion: 2,
              organizationId: scope.organizationId,
              branchId: scope.branchId,
              deviceId: originDeviceId,
              sourceTransactionId: effectivePrinterId,
              eventId: printerEventId,
              idempotencyKey: printerEventId,
              occurredAt: at.toISOString(),
              printerId: effectivePrinterId,
              label: effectivePrinterLabel,
              printerRole: 'kitchen',
              paperWidthMm,
              isDefault: false,
              status: 'active',
              actorUserId: scope.userId,
              auditId: uuid(),
            },
          });
        }
      }
      const queuedEventId = uuid();
      await publishWebSyncEvent(connection, {
        id: queuedEventId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        actorUserId: scope.userId,
        eventType: 'printing.kitchen.queued',
        aggregateType: 'kitchen_print_job',
        aggregateId: jobId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          deviceId: originDeviceId,
          sourceTransactionId: jobId,
          eventId: queuedEventId,
          idempotencyKey: queuedEventId,
          occurredAt: at.toISOString(),
          printJobId: jobId,
          printAttemptId: null,
          printType: 'kitchen_item',
          operation: priorJob ? 'reprint_requested' : 'requested',
          attemptNumber: 0,
          previousPrintJobId: priorJob?.id ? String(priorJob.id) : null,
          previousAttemptId: null,
          reprintReason: priorJob ? reprintReason : null,
          jobStatus: 'pending',
          attemptStatus: null,
          physicalOutputConfirmed: false,
          printerSnapshot: printerSnapshotObj,
          orderId,
          orderNumber: String(item.order_number),
          orderItemId: itemId,
          itemSnapshot: sanitizePrintItemSnapshot(
            ticket,
            orderId,
            itemId,
            priorJob ? reprintReason : null,
          ),
          invoiceId: null,
          invoiceNumber: null,
          invoiceSnapshot: null,
          errorCode: null,
          errorDetails: null,
          actorUserId: scope.userId,
          auditId,
          dependencyEventIds: [],
        },
      });
      await connection.commit();
      return {
        jobId,
        status: 'pending',
        isReprint: Boolean(priorJob),
        historyRecorded: true,
        duplicate: false,
        warning: null,
        ticket,
      };
    }

    // Legacy schema (<020) without a configured branch browser printer: still honor
    // auth/branch/reprint rules and audit the request without inserting fake printer rows.
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'printing.kitchen.web_unrecorded','order_item',?,?,?,?,?)`,
      [
        uuid(),
        scope.organizationId,
        scope.userId,
        itemId,
        JSON.stringify({
          source: 'web',
          branchId: scope.branchId,
          orderId,
          orderItemId: itemId,
          isReprint: Boolean(priorJob),
          reprintReason: priorJob ? reprintReason : null,
          reason: 'no_branch_printer_or_pre_020_schema',
        }),
        at,
        at,
        at,
      ],
    );
    await connection.commit();
    return {
      jobId: null,
      status: 'pending',
      isReprint: Boolean(priorJob),
      historyRecorded: false,
      duplicate: false,
      warning:
        'Print job history could not be saved because no branch kitchen printer is configured on this pre-020 database schema.',
      ticket,
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export async function recordWebKitchenPrintAttempt(
  pool: Pool,
  scope: WebKitchenPrintScope,
  params: { jobId: unknown; status: unknown; error?: unknown },
) {
  if (!scope.permissions.includes('printing.kitchen'))
    throw new WebKitchenPrintError(403, 'FORBIDDEN', 'Kitchen printing permission is required.');
  const jobId = validId(params.jobId, 'Print job ID');
  const status = params.status;
  if (status !== 'submitted' && status !== 'failed' && status !== 'cancelled')
    throw new WebKitchenPrintError(
      400,
      'PRINT_STATUS_INVALID',
      'Print attempt status must be submitted, failed, or cancelled.',
    );
  const errorMessage =
    status === 'submitted'
      ? null
      : cleanText(params.error, 500) ||
        (status === 'cancelled'
          ? 'Print cancelled before submission.'
          : 'Browser print submission failed.');

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [job] = await queryRows(
      connection,
      `SELECT id,order_id,order_item_id,status,payload,printer_device_id,parent_job_id,attempt_count,device_id
       FROM kitchen_print_jobs
       WHERE organization_id=? AND branch_id=? AND id=? FOR UPDATE`,
      [scope.organizationId, scope.branchId, jobId],
    );
    if (!job || job.device_id !== null)
      throw new WebKitchenPrintError(
        404,
        'PRINT_JOB_NOT_FOUND',
        'Web kitchen print job was not found in this branch.',
      );
    const [countRow] = await queryRows(
      connection,
      'SELECT COALESCE(MAX(attempt_number),0) max_num FROM kitchen_print_attempts WHERE organization_id=? AND kitchen_print_job_id=?',
      [scope.organizationId, jobId],
    );
    const attemptNumber = Number(countRow?.max_num ?? 0) + 1;
    const [previousAttemptRow] =
      attemptNumber > 1
        ? await queryRows(
            connection,
            'SELECT id FROM kitchen_print_attempts WHERE organization_id=? AND kitchen_print_job_id=? AND attempt_number=? LIMIT 1',
            [scope.organizationId, jobId, attemptNumber - 1],
          )
        : [undefined];
    const at = new Date();
    const attemptId = uuid();
    const auditId = uuid();
    const reprintReason = extractReprintReason(job.payload);
    await connection.query(
      `INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,
       error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
      [
        attemptId,
        scope.organizationId,
        jobId,
        at,
        status === 'submitted' ? 1 : 0,
        errorMessage,
        at,
        at,
        attemptNumber,
        status,
        reprintReason,
        scope.userId,
      ],
    );
    await connection.query(
      `UPDATE kitchen_print_jobs SET status=?,attempt_count=?,last_attempt_at=?,
       submitted_at=IF(?='submitted',?,submitted_at),error_details=?,updated_at=?
       WHERE organization_id=? AND branch_id=? AND id=?`,
      [
        status,
        attemptNumber,
        at,
        status,
        at,
        errorMessage,
        at,
        scope.organizationId,
        scope.branchId,
        jobId,
      ],
    );
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        auditId,
        scope.organizationId,
        scope.userId,
        `printing.kitchen.${status}`,
        'kitchen_print_job',
        jobId,
        JSON.stringify({
          source: 'web',
          branchId: scope.branchId,
          orderId: job.order_id,
          orderItemId: job.order_item_id,
          attemptNumber,
          reprintReason,
          error: errorMessage,
        }),
        at,
        at,
        at,
      ],
    );
    const ticket = extractTicketFromPayload(job.payload);
    if (ticket && job.order_item_id) {
      const originDeviceId = webOriginDeviceId(scope.organizationId, scope.branchId);
      const effectivePrinterId = job.printer_device_id
        ? String(job.printer_device_id)
        : webBrowserPrinterId(scope.organizationId, scope.branchId);
      const attemptEventId = uuid();
      await publishWebSyncEvent(connection, {
        id: attemptEventId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        actorUserId: scope.userId,
        eventType:
          status === 'submitted'
            ? 'printing.kitchen.submitted'
            : status === 'failed'
              ? 'printing.kitchen.failed'
              : 'printing.kitchen.cancelled',
        aggregateType: 'kitchen_print_job',
        aggregateId: jobId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          deviceId: originDeviceId,
          sourceTransactionId: jobId,
          eventId: attemptEventId,
          idempotencyKey: attemptEventId,
          occurredAt: at.toISOString(),
          printJobId: jobId,
          printAttemptId: attemptId,
          printType: 'kitchen_item',
          operation:
            status === 'submitted'
              ? 'submitted_to_os'
              : status === 'failed'
                ? 'submission_failed'
                : 'cancelled',
          attemptNumber,
          previousPrintJobId: job.parent_job_id ? String(job.parent_job_id) : null,
          previousAttemptId: previousAttemptRow?.id ? String(previousAttemptRow.id) : null,
          reprintReason: job.parent_job_id ? reprintReason : null,
          jobStatus: status,
          attemptStatus: status,
          physicalOutputConfirmed: false,
          printerSnapshot: {
            printerId: effectivePrinterId,
            label: 'Browser print dialog',
            connectionType: 'os_dialog',
            printerRole: 'kitchen',
            paperWidthMm: ticket.paperWidthMm === 58 ? 58 : 80,
          },
          orderId: String(job.order_id),
          orderNumber: ticket.orderNumber,
          orderItemId: String(job.order_item_id),
          itemSnapshot: sanitizePrintItemSnapshot(
            ticket,
            String(job.order_id),
            String(job.order_item_id),
            job.parent_job_id ? reprintReason : null,
          ),
          invoiceId: null,
          invoiceNumber: null,
          invoiceSnapshot: null,
          errorCode: status === 'failed' ? 'os_submission_failed' : null,
          errorDetails: errorMessage,
          actorUserId: scope.userId,
          auditId,
          dependencyEventIds: [],
        },
      });
    }
    await connection.commit();
    return {
      jobId,
      status,
      attemptNumber,
      errorDetails: errorMessage,
      physicalOutputConfirmed: false,
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export async function listWebKitchenPrintHistory(
  pool: Pool,
  scope: WebKitchenPrintScope,
  rawOrderId: unknown,
) {
  if (
    !scope.permissions.includes('printing.kitchen') &&
    !scope.permissions.includes('printing.history.view')
  )
    throw new WebKitchenPrintError(403, 'FORBIDDEN', 'Kitchen printing permission is required.');
  const orderId = validId(rawOrderId, 'Order ID');
  const [jobs] = await pool.query<RowDataPacket[]>(
    `SELECT j.id,j.order_id,j.order_item_id,j.status,j.parent_job_id,j.attempt_count,
      j.created_at,j.last_attempt_at,j.submitted_at,j.error_details,j.payload
     FROM kitchen_print_jobs j
     WHERE j.organization_id=? AND j.branch_id=? AND j.order_id=?
     ORDER BY j.created_at DESC,j.id DESC LIMIT 100`,
    [scope.organizationId, scope.branchId, orderId],
  );
  const jobIds = jobs.map((job) => String(job.id));
  const attemptsByJob = new Map<string, Array<Record<string, unknown>>>();
  if (jobIds.length) {
    const slots = jobIds.map(() => '?').join(',');
    const [attempts] = await pool.query<RowDataPacket[]>(
      `SELECT id,kitchen_print_job_id,attempt_number,status,succeeded,error_message,reprint_reason,attempted_at
       FROM kitchen_print_attempts
       WHERE organization_id=? AND kitchen_print_job_id IN (${slots})
       ORDER BY attempt_number DESC`,
      [scope.organizationId, ...jobIds],
    );
    for (const attempt of attempts) {
      const key = String(attempt.kitchen_print_job_id);
      const list = attemptsByJob.get(key) ?? [];
      list.push({
        id: String(attempt.id),
        attemptNumber: Number(attempt.attempt_number),
        status: String(attempt.status),
        succeeded: Number(attempt.succeeded) === 1,
        errorMessage: attempt.error_message ? String(attempt.error_message) : null,
        reprintReason: attempt.reprint_reason ? String(attempt.reprint_reason) : null,
        attemptedAt: attempt.attempted_at,
      });
      attemptsByJob.set(key, list);
    }
  }
  return {
    jobs: jobs.map((job) => ({
      id: String(job.id),
      order_item_id: job.order_item_id ? String(job.order_item_id) : '',
      status: String(job.status),
      parent_job_id: job.parent_job_id ? String(job.parent_job_id) : null,
      attempt_count: Number(job.attempt_count ?? 0),
      created_at: job.created_at,
      last_attempt_at: job.last_attempt_at ?? null,
      submitted_at: job.submitted_at ?? null,
      error_details: job.error_details ? String(job.error_details) : null,
      reprint_reason: extractReprintReason(job.payload),
      attempts: attemptsByJob.get(String(job.id)) ?? [],
    })),
  };
}
