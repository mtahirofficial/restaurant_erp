import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { uuid } from '../auth/security.js';
import {
  canPublishWebSyncEvents,
  publishWebSyncEvent,
  webBrowserPrinterId,
  webOriginDeviceId,
  webPrinterConfiguredEventId,
} from '../sync/web-publish.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const forbiddenKeys = new Set([
  'printername',
  'address',
  'password',
  'token',
  'secret',
  'credential',
]);

export class WebInvoicePrintError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface WebInvoicePrintScope {
  organizationId: string;
  branchId: string;
  userId: string;
  permissions: string[];
}

function validId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !uuidPattern.test(value))
    throw new WebInvoicePrintError(400, 'PRINT_VALIDATION', `${label} must be a UUID.`);
  return value.toLowerCase();
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

async function queryRows(connection: PoolConnection, sql: string, args: unknown[]) {
  const [rows] = await connection.query<RowDataPacket[]>(sql, args);
  return rows;
}

async function inspectInvoicePrintSchema(connection: PoolConnection) {
  const jobColumns = await queryRows(
    connection,
    `SELECT COLUMN_NAME, IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoice_print_jobs'
       AND COLUMN_NAME IN ('printer_device_id','printer_snapshot')`,
    [],
  );
  const attemptColumns = await queryRows(
    connection,
    `SELECT IS_NULLABLE
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='invoice_print_attempts'
       AND COLUMN_NAME='device_id' LIMIT 1`,
    [],
  );
  const printerDeviceCol = jobColumns.find((col) => col.COLUMN_NAME === 'printer_device_id');
  return {
    printerDeviceNullable: String(printerDeviceCol?.IS_NULLABLE ?? 'NO').toUpperCase() === 'YES',
    hasPrinterSnapshot: jobColumns.some((col) => col.COLUMN_NAME === 'printer_snapshot'),
    attemptDeviceNullable: String(attemptColumns[0]?.IS_NULLABLE ?? 'NO').toUpperCase() === 'YES',
  };
}

/**
 * Strip forbidden credential/printer keys recursively so sync payload validation passes
 * while preserving the immutable invoice number and display snapshot fields.
 */
function sanitizeInvoiceSnapshotForSync(
  raw: unknown,
  invoiceNumber: string,
): Record<string, unknown> {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (forbiddenKeys.has(key.toLowerCase())) continue;
      out[key] = clean(child);
    }
    return out;
  };
  const parsed =
    typeof raw === 'string'
      ? (() => {
          try {
            return JSON.parse(raw) as unknown;
          } catch {
            return {};
          }
        })()
      : raw;
  const cleaned = clean(parsed);
  const base =
    cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
      ? (cleaned as Record<string, unknown>)
      : {};
  return { ...base, invoiceNumber };
}

function extractReprintReason(payload: unknown): string | null {
  try {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === 'object' && 'reprintReason' in parsed) {
      const value = (parsed as Record<string, unknown>).reprintReason;
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    }
  } catch {
    // Ignore malformed legacy snapshot.
  }
  return null;
}

function extractPaperWidth(payload: unknown): 58 | 80 {
  try {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === 'object' && 'paperWidthMm' in parsed) {
      return Number((parsed as Record<string, unknown>).paperWidthMm) === 58 ? 58 : 80;
    }
  } catch {
    // Ignore malformed legacy snapshot.
  }
  return 80;
}

export function mapWebInvoicePrintError(error: unknown): {
  status: number;
  code: string;
  message: string;
  driverCode: string | null;
} {
  if (error instanceof WebInvoicePrintError) {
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
        'A duplicate invoice print request conflicted with an existing record. Refresh print history and try again.',
      driverCode,
    };
  }
  if (driverCode === 'ER_NO_REFERENCED_ROW_2' || driverCode === 'ER_ROW_IS_REFERENCED_2') {
    return {
      status: 409,
      code: 'PRINT_REFERENCE_MISSING',
      message:
        'Required invoice, branch, or printer data could not be verified. Reload the order and try again.',
      driverCode,
    };
  }
  if (driverCode === 'ER_BAD_FIELD_ERROR' || driverCode === 'ER_NO_SUCH_TABLE') {
    return {
      status: 503,
      code: 'PRINT_SCHEMA_UNAVAILABLE',
      message:
        'Invoice print storage is not aligned with the server version. Please contact support.',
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
        'Invoice print could not be synced due to a print configuration conflict. Please contact support.',
      driverCode,
    };
  }
  return {
    status: 500,
    code: 'PRINT_FAILED',
    message: 'Invoice print request failed on the server. Please retry or check server logs.',
    driverCode,
  };
}

/**
 * Records a Web invoice print/reprint job without issuing a new invoice, creating payments,
 * or modifying order/inventory state.
 */
export async function requestWebInvoicePrint(
  pool: Pool,
  scope: WebInvoicePrintScope,
  params: {
    invoiceId: unknown;
    idempotencyKey?: unknown;
    paperWidthMm?: unknown;
    reprintReason?: unknown;
  },
) {
  const canPrint = scope.permissions.includes('printing.invoice');
  const canReprint = scope.permissions.includes('printing.invoice.reprint');
  if (!canPrint && !canReprint)
    throw new WebInvoicePrintError(403, 'FORBIDDEN', 'Invoice printing permission is required.');
  const invoiceId = validId(params.invoiceId, 'Invoice ID');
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
      throw new WebInvoicePrintError(403, 'BRANCH_DENIED', 'This branch is unavailable.');

    const [invoice] = await queryRows(
      connection,
      `SELECT i.id,i.order_id,i.invoice_number,i.invoice_snapshot,i.branch_id,o.order_number
       FROM customer_invoices i
       JOIN orders o ON o.organization_id=i.organization_id AND o.id=i.order_id
       WHERE i.organization_id=? AND i.branch_id=? AND i.id=?
       FOR UPDATE`,
      [scope.organizationId, scope.branchId, invoiceId],
    );
    if (!invoice)
      throw new WebInvoicePrintError(
        404,
        'INVOICE_NOT_FOUND',
        'Invoice was not found in the selected branch.',
      );

    // Return existing job on idempotent retry before checking reprint confirmation.
    const [existingRetry] = await queryRows(
      connection,
      `SELECT id,status,parent_job_id,invoice_number_snapshot
       FROM invoice_print_jobs
       WHERE organization_id=? AND invoice_id=? AND device_id IS NULL AND idempotency_key=? LIMIT 1`,
      [scope.organizationId, invoiceId, idempotencyKey],
    );
    if (existingRetry) {
      await connection.commit();
      return {
        jobId: String(existingRetry.id),
        invoiceId,
        invoiceNumber: String(existingRetry.invoice_number_snapshot || invoice.invoice_number),
        status: String(existingRetry.status),
        isReprint: Boolean(existingRetry.parent_job_id),
        historyRecorded: true,
        duplicate: true,
        warning: null,
      };
    }

    const [priorJob] = await queryRows(
      connection,
      `SELECT id,status FROM invoice_print_jobs
       WHERE organization_id=? AND invoice_id=?
       ORDER BY created_at DESC,id DESC LIMIT 1`,
      [scope.organizationId, invoiceId],
    );
    if (priorJob) {
      if (!canReprint)
        throw new WebInvoicePrintError(
          403,
          'REPRINT_DENIED',
          'Missing printing.invoice.reprint permission to reprint this invoice.',
        );
      if (!reprintReason)
        throw new WebInvoicePrintError(
          409,
          'INVOICE_REPRINT_CONFIRM_REQUIRED',
          'This invoice was already printed. Enter a reprint reason to continue.',
        );
    } else if (!canPrint) {
      throw new WebInvoicePrintError(
        403,
        'FORBIDDEN',
        'Missing printing.invoice permission to print this invoice.',
      );
    }

    const [branchPrinter] = await queryRows(
      connection,
      `SELECT id,name,paper_width_mm FROM printer_devices
       WHERE organization_id=? AND branch_id=? AND device_id IS NULL
         AND connection_type='os_dialog' AND status='active'
         AND printer_role IN ('invoice','both')
       ORDER BY is_default DESC,name LIMIT 1`,
      [scope.organizationId, scope.branchId],
    );
    const paperWidthMm: 58 | 80 =
      requestedWidth ?? (Number(branchPrinter?.paper_width_mm) === 58 ? 58 : 80);
    const invoiceNumber = String(invoice.invoice_number);
    const orderId = String(invoice.order_id);
    const orderNumber = String(invoice.order_number);
    const at = new Date();
    const jobId = uuid();
    const schema = await inspectInvoicePrintSchema(connection);
    const canPersistJob = Boolean(branchPrinter?.id) || schema.printerDeviceNullable;
    const rawSnapshot =
      typeof invoice.invoice_snapshot === 'string'
        ? (() => {
            try {
              return JSON.parse(invoice.invoice_snapshot) as unknown;
            } catch {
              return {};
            }
          })()
        : invoice.invoice_snapshot;
    const jobPayload = {
      invoiceId,
      invoiceNumber,
      orderId,
      orderNumber,
      reprintReason: priorJob ? reprintReason : null,
      paperWidthMm,
      channel: 'web',
      printMethod: 'browser_dialog',
      snapshot: rawSnapshot ?? null,
    };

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
        printerRole: 'invoice',
        paperWidthMm,
      };
      const printerSnapshot = JSON.stringify(printerSnapshotObj);

      if (schema.hasPrinterSnapshot) {
        await connection.query(
          `INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,printer_snapshot,
           status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,
           invoice_number_snapshot,payload_snapshot)
           VALUES(?,?,?,?,?,'pending',0,?,?,?,?,?,NULL,?,?)`,
          [
            jobId,
            scope.organizationId,
            invoiceId,
            branchPrinter?.id ? String(branchPrinter.id) : null,
            printerSnapshot,
            at,
            at,
            idempotencyKey,
            priorJob?.id ? String(priorJob.id) : null,
            scope.userId,
            invoiceNumber,
            JSON.stringify(jobPayload),
          ],
        );
      } else {
        await connection.query(
          `INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,
           status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,
           invoice_number_snapshot,payload_snapshot)
           VALUES(?,?,?,?,'pending',0,?,?,?,?,?,NULL,?,?)`,
          [
            jobId,
            scope.organizationId,
            invoiceId,
            branchPrinter?.id ? String(branchPrinter.id) : null,
            at,
            at,
            idempotencyKey,
            priorJob?.id ? String(priorJob.id) : null,
            scope.userId,
            invoiceNumber,
            JSON.stringify(jobPayload),
          ],
        );
      }
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'printing.invoice.web_requested','invoice_print_job',?,?,?,?,?)`,
        [
          auditId,
          scope.organizationId,
          scope.userId,
          jobId,
          JSON.stringify({
            source: 'web',
            branchId: scope.branchId,
            orderId,
            invoiceId,
            invoiceNumber,
            isReprint: Boolean(priorJob),
            reprintReason: priorJob ? reprintReason : null,
          }),
          at,
          at,
          at,
        ],
      );
      if (await canPublishWebSyncEvents(connection)) {
        if (!branchPrinter?.id) {
          const printerEventId = webPrinterConfiguredEventId(effectivePrinterId);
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
                printerRole: 'both',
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
          eventType: 'printing.invoice.queued',
          aggregateType: 'invoice_print_job',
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
            printType: 'customer_invoice',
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
            orderNumber,
            orderItemId: null,
            itemSnapshot: null,
            invoiceId,
            invoiceNumber,
            invoiceSnapshot: sanitizeInvoiceSnapshotForSync(rawSnapshot, invoiceNumber),
            errorCode: null,
            errorDetails: null,
            actorUserId: scope.userId,
            auditId,
            dependencyEventIds: [],
          },
        });
      }
      await connection.commit();
      return {
        jobId,
        invoiceId,
        invoiceNumber,
        status: 'pending',
        isReprint: Boolean(priorJob),
        historyRecorded: true,
        duplicate: false,
        warning: schema.attemptDeviceNullable
          ? null
          : 'Print job recorded; per-attempt history requires migration 027.',
      };
    }

    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,'printing.invoice.web_unrecorded','customer_invoice',?,?,?,?,?)`,
      [
        uuid(),
        scope.organizationId,
        scope.userId,
        invoiceId,
        JSON.stringify({
          source: 'web',
          branchId: scope.branchId,
          orderId,
          invoiceId,
          invoiceNumber,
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
      invoiceId,
      invoiceNumber,
      status: 'pending',
      isReprint: Boolean(priorJob),
      historyRecorded: false,
      duplicate: false,
      warning:
        'Invoice print history could not be saved because no branch invoice printer is configured on this database schema.',
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export async function recordWebInvoicePrintAttempt(
  pool: Pool,
  scope: WebInvoicePrintScope,
  params: { jobId: unknown; status: unknown; error?: unknown },
) {
  if (
    !scope.permissions.includes('printing.invoice') &&
    !scope.permissions.includes('printing.invoice.reprint')
  )
    throw new WebInvoicePrintError(403, 'FORBIDDEN', 'Invoice printing permission is required.');
  const jobId = validId(params.jobId, 'Print job ID');
  const status = params.status;
  if (status !== 'submitted' && status !== 'failed' && status !== 'cancelled')
    throw new WebInvoicePrintError(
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
      `SELECT j.id,j.invoice_id,j.status,j.printer_device_id,j.parent_job_id,j.attempts,
        j.device_id,j.invoice_number_snapshot,j.payload_snapshot,
        i.order_id,i.invoice_number,i.invoice_snapshot,o.order_number
       FROM invoice_print_jobs j
       JOIN customer_invoices i ON i.organization_id=j.organization_id AND i.id=j.invoice_id
       JOIN orders o ON o.organization_id=i.organization_id AND o.id=i.order_id
       WHERE j.organization_id=? AND i.branch_id=? AND j.id=? FOR UPDATE`,
      [scope.organizationId, scope.branchId, jobId],
    );
    if (!job || job.device_id !== null)
      throw new WebInvoicePrintError(
        404,
        'PRINT_JOB_NOT_FOUND',
        'Web invoice print job was not found in this branch.',
      );

    const schema = await inspectInvoicePrintSchema(connection);
    const at = new Date();
    const attemptId = uuid();
    const auditId = uuid();
    const reprintReason = extractReprintReason(job.payload_snapshot);
    let attemptNumber = Number(job.attempts ?? 0) + 1;
    let previousAttemptId: string | null = null;

    if (schema.attemptDeviceNullable) {
      const [countRow] = await queryRows(
        connection,
        'SELECT COALESCE(MAX(attempt_number),0) max_num FROM invoice_print_attempts WHERE organization_id=? AND invoice_print_job_id=?',
        [scope.organizationId, jobId],
      );
      attemptNumber = Number(countRow?.max_num ?? 0) + 1;
      if (attemptNumber > 1) {
        const [previousAttemptRow] = await queryRows(
          connection,
          'SELECT id FROM invoice_print_attempts WHERE organization_id=? AND invoice_print_job_id=? AND attempt_number=? LIMIT 1',
          [scope.organizationId, jobId, attemptNumber - 1],
        );
        previousAttemptId = previousAttemptRow?.id ? String(previousAttemptRow.id) : null;
      }
      await connection.query(
        `INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,
         succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?)`,
        [
          attemptId,
          scope.organizationId,
          jobId,
          at,
          status === 'submitted' ? 1 : 0,
          errorMessage,
          status,
          scope.userId,
          attemptNumber,
          reprintReason,
          at,
          at,
        ],
      );
    }

    await connection.query(
      `UPDATE invoice_print_jobs SET status=?,attempts=?,last_attempt_at=?,
       submitted_at=IF(?='submitted',?,submitted_at),error_details=?,updated_at=?
       WHERE organization_id=? AND id=?`,
      [status, attemptNumber, at, status, at, errorMessage, at, scope.organizationId, jobId],
    );
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        auditId,
        scope.organizationId,
        scope.userId,
        `printing.invoice.${status}`,
        'invoice_print_job',
        jobId,
        JSON.stringify({
          source: 'web',
          branchId: scope.branchId,
          orderId: job.order_id,
          invoiceId: job.invoice_id,
          invoiceNumber: job.invoice_number,
          attemptNumber,
          attemptRecorded: schema.attemptDeviceNullable,
          reprintReason,
          error: errorMessage,
        }),
        at,
        at,
        at,
      ],
    );

    if (schema.attemptDeviceNullable && (await canPublishWebSyncEvents(connection))) {
      const originDeviceId = webOriginDeviceId(scope.organizationId, scope.branchId);
      const effectivePrinterId = job.printer_device_id
        ? String(job.printer_device_id)
        : webBrowserPrinterId(scope.organizationId, scope.branchId);
      const invoiceNumber = String(job.invoice_number);
      const attemptEventId = uuid();
      await publishWebSyncEvent(connection, {
        id: attemptEventId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        actorUserId: scope.userId,
        eventType:
          status === 'submitted'
            ? 'printing.invoice.submitted'
            : status === 'failed'
              ? 'printing.invoice.failed'
              : 'printing.invoice.cancelled',
        aggregateType: 'invoice_print_job',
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
          printType: 'customer_invoice',
          operation:
            status === 'submitted'
              ? 'submitted_to_os'
              : status === 'failed'
                ? 'submission_failed'
                : 'cancelled',
          attemptNumber,
          previousPrintJobId: job.parent_job_id ? String(job.parent_job_id) : null,
          previousAttemptId,
          reprintReason: job.parent_job_id ? reprintReason : null,
          jobStatus: status,
          attemptStatus: status,
          physicalOutputConfirmed: false,
          printerSnapshot: {
            printerId: effectivePrinterId,
            label: 'Browser print dialog',
            connectionType: 'os_dialog',
            printerRole: 'invoice',
            paperWidthMm: extractPaperWidth(job.payload_snapshot),
          },
          orderId: String(job.order_id),
          orderNumber: String(job.order_number),
          orderItemId: null,
          itemSnapshot: null,
          invoiceId: String(job.invoice_id),
          invoiceNumber,
          invoiceSnapshot: sanitizeInvoiceSnapshotForSync(job.invoice_snapshot, invoiceNumber),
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
      attemptRecorded: schema.attemptDeviceNullable,
      errorDetails: errorMessage,
      physicalOutputConfirmed: false,
      warning: schema.attemptDeviceNullable
        ? null
        : 'Per-attempt history requires migration 027; job status and audit log were updated.',
    };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export async function listWebInvoicePrintHistory(
  pool: Pool,
  scope: WebInvoicePrintScope,
  rawInvoiceId: unknown,
) {
  if (
    !scope.permissions.includes('printing.invoice') &&
    !scope.permissions.includes('printing.invoice.reprint') &&
    !scope.permissions.includes('printing.history.view')
  )
    throw new WebInvoicePrintError(403, 'FORBIDDEN', 'Invoice printing permission is required.');
  const invoiceId = validId(rawInvoiceId, 'Invoice ID');
  const [jobs] = await pool.query<RowDataPacket[]>(
    `SELECT j.id,j.invoice_id,j.invoice_number_snapshot,j.status,j.parent_job_id,j.attempts,
      j.created_at,j.last_attempt_at,j.submitted_at,j.error_details,j.payload_snapshot
     FROM invoice_print_jobs j
     JOIN customer_invoices i ON i.organization_id=j.organization_id AND i.id=j.invoice_id
     WHERE j.organization_id=? AND i.branch_id=? AND j.invoice_id=?
     ORDER BY j.created_at DESC,j.id DESC LIMIT 100`,
    [scope.organizationId, scope.branchId, invoiceId],
  );
  const jobIds = jobs.map((job) => String(job.id));
  const attemptsByJob = new Map<string, Array<Record<string, unknown>>>();
  if (jobIds.length) {
    const slots = jobIds.map(() => '?').join(',');
    const [attempts] = await pool.query<RowDataPacket[]>(
      `SELECT id,invoice_print_job_id,attempt_number,status,succeeded,error_message,reprint_reason,attempted_at
       FROM invoice_print_attempts
       WHERE organization_id=? AND invoice_print_job_id IN (${slots})
       ORDER BY attempt_number DESC`,
      [scope.organizationId, ...jobIds],
    );
    for (const attempt of attempts) {
      const key = String(attempt.invoice_print_job_id);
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
      invoiceId: String(job.invoice_id),
      invoiceNumber: String(job.invoice_number_snapshot ?? ''),
      status: String(job.status),
      parentJobId: job.parent_job_id ? String(job.parent_job_id) : null,
      attemptCount: Number(job.attempts ?? 0),
      createdAt: job.created_at,
      lastAttemptAt: job.last_attempt_at ?? null,
      submittedAt: job.submitted_at ?? null,
      errorDetails: job.error_details ? String(job.error_details) : null,
      reprintReason: extractReprintReason(job.payload_snapshot),
      attempts: attemptsByJob.get(String(job.id)) ?? [],
    })),
  };
}
