import {
  find,
  insert,
  integer,
  issue,
  nullable,
  record,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';

export async function materializePrinting(ctx: MaterializationContext, p: Data): Promise<boolean> {
  if (!ctx.eventType.startsWith('printing.')) return false;
  const kitchen = ctx.eventType.startsWith('printing.kitchen.');
  const jobs = kitchen ? 'kitchen_print_jobs' : 'invoice_print_jobs';
  const attempts = kitchen ? 'kitchen_print_attempts' : 'invoice_print_attempts';
  const jobFk = kitchen ? 'kitchen_print_job_id' : 'invoice_print_job_id';
  const at = timestamp(p.occurredAt),
    id = str(p.printJobId),
    order = await reference(ctx, 'orders', p.orderId);
  if (order.branch_id !== ctx.branchId || order.order_number !== p.orderNumber)
    issue('conflict', 'PRINT_ORDER', 'The print order differs from the authorized branch.');
  const printer = record(p.printerSnapshot);
  const config = await find(ctx, 'printer_devices', str(printer.printerId));
  if (config && (config.branch_id !== ctx.branchId || config.device_id !== ctx.deviceId))
    issue('conflict', 'PRINT_DEVICE', 'The printer belongs to another device.');
  if (kitchen) {
    const item = await reference(ctx, 'order_items', p.orderItemId);
    if (item.order_id !== order.id)
      issue('conflict', 'PRINT_ITEM', 'The item belongs to another order.');
  } else {
    const invoice = await reference(ctx, 'customer_invoices', p.invoiceId);
    if (invoice.order_id !== order.id || invoice.invoice_number !== p.invoiceNumber)
      issue('conflict', 'PRINT_INVOICE', 'The invoice differs from the original.');
  }
  const existing = await find(ctx, jobs, id, true);
  if (ctx.eventType.endsWith('.queued')) {
    if (existing) issue('conflict', 'PRINT_JOB_EXISTS', 'The print job already exists.');
    if (p.previousPrintJobId != null) {
      const parent = await reference(ctx, jobs, p.previousPrintJobId);
      if (kitchen ? parent.order_id !== order.id : parent.invoice_id !== p.invoiceId)
        issue('conflict', 'PRINT_PARENT', 'The previous print job belongs to another document.');
    }
    const common = {
      id,
      organization_id: ctx.organizationId,
      printer_device_id: config ? String(config.id) : null,
      printer_snapshot: JSON.stringify(printer),
      status: 'pending',
      idempotency_key: str(p.idempotencyKey),
      parent_job_id: nullable(p.previousPrintJobId),
      created_by: str(p.actorUserId),
      device_id: ctx.deviceId,
      created_at: at,
      updated_at: at,
    };
    if (kitchen)
      await insert(ctx, jobs, {
        ...common,
        branch_id: ctx.branchId,
        order_id: str(p.orderId),
        order_item_id: str(p.orderItemId),
        payload: JSON.stringify(p),
      });
    else
      await insert(ctx, jobs, {
        ...common,
        invoice_id: str(p.invoiceId),
        invoice_number_snapshot: str(p.invoiceNumber),
        payload_snapshot: JSON.stringify(p.invoiceSnapshot),
      });
    return true;
  }
  if (!existing) issue('pending', 'PRINT_JOB_MISSING', 'The print job has not arrived.');
  if (
    existing.device_id !== ctx.deviceId ||
    (kitchen
      ? existing.order_id !== order.id || existing.order_item_id !== p.orderItemId
      : existing.invoice_id !== p.invoiceId)
  )
    issue('conflict', 'PRINT_JOB_SCOPE', 'The print attempt differs from its job.');
  if (existing.status !== 'pending')
    issue('conflict', 'PRINT_JOB_STATE', 'The print job already has an outcome.');
  const status = str(p.attemptStatus);
  await insert(ctx, attempts, {
    id: str(p.printAttemptId),
    organization_id: ctx.organizationId,
    [jobFk]: id,
    attempted_at: at,
    succeeded: status === 'submitted' ? 1 : 0,
    error_message: nullable(p.errorDetails),
    status,
    reprint_reason: nullable(p.reprintReason),
    attempted_by: str(p.actorUserId),
    device_id: ctx.deviceId,
    attempt_number: integer(p.attemptNumber).toString(),
    event_snapshot: JSON.stringify(p),
    previous_attempt_id: nullable(p.previousAttemptId),
    created_at: at,
    updated_at: at,
  });
  await update(ctx, jobs, id, {
    status,
    last_attempt_at: at,
    submitted_at: status === 'submitted' ? at : null,
    error_details: nullable(p.errorDetails),
    ...(kitchen
      ? { attempt_count: integer(p.attemptNumber).toString() }
      : { attempts: integer(p.attemptNumber).toString() }),
    updated_at: at,
  });
  return true;
}
