import { initializeLocalDatabase } from '../database';
import { getPairedDeviceId } from '../device-config';
import {
  buildCustomerInvoiceHtml,
  buildKitchenTicketHtml,
  sanitizePrintError,
} from '@restaurant/business-logic';
import type { CustomerInvoiceSnapshot, KitchenTicketSnapshot } from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';
import type { DraftInput } from './repository';
import { createRecordId } from './runtime-id';

const id = createRecordId;
const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
const now = () => new Date().toISOString();
export type PrintFailureCode = 'printer_unavailable' | 'os_submission_failed' | 'unknown';
export class InvoicePrinterConfigurationError extends Error {
  constructor(
    readonly snapshot: CustomerInvoiceSnapshot,
    cause: Error,
  ) {
    super(cause.message);
    this.name = 'InvoicePrinterConfigurationError';
  }
}
function authorize(grant: OfflineGrant, permission: string) {
  if (!grant.permissions.includes(permission)) throw new Error(`Missing ${permission} permission.`);
  if (
    !grant.branchId ||
    !grant.branches.some((branch) => branch.id === grant.branchId) ||
    !getPairedDeviceId()
  )
    throw new Error('The current branch or POS device is not authorized.');
}
function requirePrinter(printers: Printer[], role: 'kitchen' | 'invoice') {
  const selected =
    printers.find(
      (printer) =>
        printer.is_default && (printer.printer_role === role || printer.printer_role === 'both'),
    ) ??
    printers.find((printer) => printer.printer_role === role || printer.printer_role === 'both');
  if (!selected) throw new Error(`Configure an active ${role} printer for this POS device first.`);
  return selected;
}
export interface Printer {
  id: string;
  name: string;
  os_printer_name: string;
  printer_role: 'kitchen' | 'invoice' | 'both';
  paper_width_mm: 58 | 80;
  is_default: number;
  status: string;
}
export async function loadPrinting(grant: OfflineGrant) {
  if (
    !grant.permissions.includes('printing.history.view') &&
    !grant.permissions.includes('printing.settings')
  )
    throw new Error('Missing printing.history.view permission.');
  const db = await initializeLocalDatabase();
  const deviceId = getPairedDeviceId();
  const canViewHistory = grant.permissions.includes('printing.history.view');
  const printers = await db.select<Printer[]>(
    `SELECT id,name,address os_printer_name,printer_role,paper_width_mm,is_default,status FROM printer_devices
     WHERE organization_id=? AND branch_id=? AND device_id=? ORDER BY is_default DESC,name`,
    [grant.organizationId, grant.branchId, deviceId],
  );
  const invoices = canViewHistory
    ? await db.select<Record<string, unknown>[]>(
        `SELECT ci.id,ci.invoice_number,ci.total_minor,ci.issued_at,o.id order_id,o.order_number,o.status order_status,
      (SELECT j.status FROM invoice_print_jobs j WHERE j.invoice_id=ci.id ORDER BY j.created_at DESC LIMIT 1) print_status,
      (SELECT j.submitted_at FROM invoice_print_jobs j WHERE j.invoice_id=ci.id ORDER BY j.created_at DESC LIMIT 1) last_printed_at
     FROM customer_invoices ci JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id
     WHERE ci.organization_id=? AND ci.branch_id=? AND o.device_id=? ORDER BY ci.issued_at DESC LIMIT 100`,
        [grant.organizationId, grant.branchId, deviceId],
      )
    : [];
  const kitchenJobs = canViewHistory
    ? await db.select<Record<string, unknown>[]>(
        `SELECT j.id,j.order_id,j.order_item_id,j.status,j.created_at,j.last_attempt_at,j.submitted_at,j.error_details,
      j.parent_job_id,json_extract(j.payload,'$.productName') product_name,json_extract(j.payload,'$.quantity') quantity,
      json_extract(j.payload,'$.orderNumber') order_number,
      (SELECT a.reprint_reason FROM kitchen_print_attempts a WHERE a.kitchen_print_job_id=j.id ORDER BY a.attempted_at DESC LIMIT 1) reprint_reason
     FROM kitchen_print_jobs j WHERE j.organization_id=? AND j.branch_id=? AND j.device_id=? ORDER BY j.created_at DESC LIMIT 200`,
        [grant.organizationId, grant.branchId, deviceId],
      )
    : [];
  const invoiceJobs = canViewHistory
    ? await db.select<Record<string, unknown>[]>(
        `SELECT j.id,j.invoice_id,j.invoice_number_snapshot invoice_number,j.status,j.created_at,j.last_attempt_at,j.submitted_at,j.error_details,j.parent_job_id,
      (SELECT a.reprint_reason FROM invoice_print_attempts a WHERE a.invoice_print_job_id=j.id ORDER BY a.attempted_at DESC LIMIT 1) reprint_reason
     FROM invoice_print_jobs j WHERE j.organization_id=? AND j.device_id=? ORDER BY j.created_at DESC LIMIT 200`,
        [grant.organizationId, deviceId],
      )
    : [];
  const context = await db.select<
    {
      branch_name: string;
      restaurant_name: string;
      address: string | null;
      phone: string | null;
      currency_code: string;
      footer: string | null;
    }[]
  >(
    `SELECT b.name branch_name,COALESCE(
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='business_name'),
      (SELECT value FROM system_settings WHERE organization_id=o.id AND setting_key='business_name'),
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='restaurant_name'),o.name) restaurant_name,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='address') address,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='phone') phone,
      o.currency_code,(SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='invoice_footer') footer
     FROM branches b JOIN organizations o ON o.id=b.organization_id WHERE b.organization_id=? AND b.id=?`,
    [grant.organizationId, grant.branchId],
  );
  return { printers, invoices, kitchenJobs, invoiceJobs, context: context[0] };
}

export async function savePrinter(
  grant: OfflineGrant,
  input: {
    id?: string;
    name: string;
    osPrinterName: string;
    printerRole: Printer['printer_role'];
    paperWidthMm: 58 | 80;
    isDefault: boolean;
    enabled: boolean;
  },
) {
  authorize(grant, 'printing.settings');
  if (!input.name.trim() || !input.osPrinterName.trim())
    throw new Error('Enter the printer label and installed operating system printer name.');
  const db = await initializeLocalDatabase(),
    at = now(),
    printerId = input.id ?? id();
  await db.execute(
    'INSERT INTO printer_config_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      getPairedDeviceId(),
      JSON.stringify({
        printerId,
        branchId: grant.branchId,
        name: input.name.trim(),
        osPrinterName: input.osPrinterName.trim(),
        printerRole: input.printerRole,
        paperWidthMm: input.paperWidthMm,
        isDefault: input.isDefault ? 1 : 0,
        enabled: input.enabled ? 1 : 0,
      }),
      at,
    ],
  );
}

async function printerFor(grant: OfflineGrant, role: 'kitchen' | 'invoice') {
  const db = await initializeLocalDatabase();
  const deviceId = getPairedDeviceId();
  const printers = await db.select<Printer[]>(
    `SELECT id,name,address os_printer_name,printer_role,paper_width_mm,is_default,status FROM printer_devices
     WHERE organization_id=? AND branch_id=? AND device_id=? AND status='active'`,
    [grant.organizationId, grant.branchId, deviceId],
  );
  return requirePrinter(printers, role);
}
async function branchSettings(grant: OfflineGrant) {
  const db = await initializeLocalDatabase();
  const rows = await db.select<
    {
      branch_name: string;
      restaurant_name: string;
      address: string | null;
      phone: string | null;
      currency_code: string;
      footer: string | null;
    }[]
  >(
    `SELECT b.name branch_name,COALESCE(
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='business_name'),
      (SELECT value FROM system_settings WHERE organization_id=o.id AND setting_key='business_name'),
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='restaurant_name'),o.name) restaurant_name,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='address') address,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='phone') phone,o.currency_code,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='invoice_footer') footer
     FROM branches b JOIN organizations o ON o.id=b.organization_id WHERE b.organization_id=? AND b.id=?`,
    [grant.organizationId, grant.branchId],
  );
  if (!rows[0]) throw new Error('Local branch information is unavailable.');
  return rows[0];
}

export async function createKitchenPrintJob(
  grant: OfflineGrant,
  orderId: string,
  itemId: string,
  reprintReason = '',
) {
  authorize(grant, 'printing.kitchen');
  const deviceId = getPairedDeviceId();
  const db = await initializeLocalDatabase(),
    printer = await printerFor(grant, 'kitchen');
  const rows = await db.select<
    {
      order_number: string;
      order_type: string;
      status: string;
      table_code: string | null;
      item_id: string;
      product_name: string;
      variant_name: string;
      quantity: number;
      notes: string | null;
    }[]
  >(
    `SELECT o.order_number,o.order_type,o.status,t.table_code,oi.id item_id,oi.product_name_snapshot product_name,oi.variant_name_snapshot variant_name,oi.quantity,oi.notes
     FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id LEFT JOIN dining_tables t ON t.branch_id=o.branch_id AND t.id=o.dining_table_id
     WHERE o.organization_id=? AND o.branch_id=? AND o.device_id=? AND o.id=? AND oi.id=? AND o.status IN ('draft','finalized')`,
    [grant.organizationId, grant.branchId, deviceId, orderId, itemId],
  );
  const item = rows[0];
  if (!item) throw new Error('Save the current order first. This item is not stored on this POS.');
  const existing = await db.select<{ id: string; status: string }[]>(
    'SELECT id,status FROM kitchen_print_jobs WHERE organization_id=? AND order_item_id=? ORDER BY created_at DESC LIMIT 1',
    [grant.organizationId, itemId],
  );
  const parent = existing[0];
  if (parent && !reprintReason.trim()) throw new Error('KITCHEN_REPRINT_CONFIRM_REQUIRED');
  if (parent && !grant.permissions.includes('printing.kitchen.reprint'))
    throw new Error('Missing printing.kitchen.reprint permission.');
  const modifiers = await db.select<{ name_snapshot: string }[]>(
    'SELECT name_snapshot FROM order_item_modifiers WHERE organization_id=? AND order_item_id=? ORDER BY created_at,id',
    [grant.organizationId, itemId],
  );
  const context = await branchSettings(grant),
    jobId = id(),
    at = now();
  const ticket: KitchenTicketSnapshot = {
    restaurantName: context.restaurant_name,
    branchName: context.branch_name,
    branchAddress: context.address,
    branchPhone: context.phone,
    orderNumber: item.order_number,
    orderType: item.order_type,
    tableCode: item.table_code,
    productName: item.product_name,
    variantName: item.variant_name,
    quantity: item.quantity,
    notes: item.notes,
    modifiers: modifiers.map((row) => ({ name: row.name_snapshot })),
    ticketReference: jobId,
    printedAt: at,
    paperWidthMm: printer.paper_width_mm,
  };
  const payload = {
    ...ticket,
    orderId,
    orderItemId: itemId,
    printerName: printer.os_printer_name,
    reprintReason: reprintReason.trim() || null,
  };
  await db.execute(
    `INSERT INTO kitchen_print_jobs(id,organization_id,branch_id,order_id,printer_device_id,status,payload,created_at,updated_at,order_item_id,idempotency_key,parent_job_id,created_by,device_id,attempt_count)
     VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?, ?,0)`,
    [
      jobId,
      grant.organizationId,
      grant.branchId,
      orderId,
      printer.id,
      JSON.stringify(payload),
      at,
      at,
      itemId,
      id(),
      parent?.id ?? null,
      grant.userId,
      deviceId,
    ],
  );
  return {
    jobId,
    html: buildKitchenTicketHtml(ticket),
    selectedPrinter: printer.os_printer_name,
    ticket,
  };
}

/** Builds a kitchen ticket directly from the active draft without requiring delivery/customer address fields. */
export async function buildDraftKitchenTicketSnapshot(
  grant: OfflineGrant,
  input: DraftInput,
  itemId: string,
): Promise<KitchenTicketSnapshot> {
  authorize(grant, 'printing.kitchen');
  const item = input.lines.find((line) => line.id === itemId);
  if (!item) throw new Error('Order item was not found on the current ticket.');
  const context = await branchSettings(grant);
  let tableCode: string | null = null;
  if (input.orderType === 'dine_in' && input.tableId) {
    const db = await initializeLocalDatabase();
    const tables = await db.select<{ table_code: string }[]>(
      'SELECT table_code FROM dining_tables WHERE organization_id=? AND branch_id=? AND id=? LIMIT 1',
      [grant.organizationId, grant.branchId, input.tableId],
    );
    tableCode = tables[0]?.table_code ?? null;
  }
  return {
    restaurantName: context.restaurant_name,
    branchName: context.branch_name,
    branchAddress: context.address,
    branchPhone: context.phone,
    orderNumber: input.orderNumber ?? 'DRAFT',
    orderType: input.orderType,
    tableCode,
    productName: item.productName,
    variantName: item.variantName,
    quantity: item.quantity,
    notes: item.notes.trim() || null,
    modifiers: item.modifiers.map((modifier) => ({ name: modifier.name })),
    ticketReference: id(),
    printedAt: now(),
    paperWidthMm: 80,
  };
}

/** Loads the saved item snapshot for direct OS-dialog printing when no printer is configured. */
export async function loadKitchenTicketSnapshot(
  grant: OfflineGrant,
  orderId: string,
  itemId: string,
): Promise<KitchenTicketSnapshot> {
  authorize(grant, 'printing.kitchen');
  const db = await initializeLocalDatabase();
  const rows = await db.select<
    {
      order_number: string;
      order_type: string;
      table_code: string | null;
      product_name: string;
      variant_name: string;
      quantity: number;
      notes: string | null;
    }[]
  >(
    `SELECT o.order_number,o.order_type,t.table_code,oi.product_name_snapshot product_name,
      oi.variant_name_snapshot variant_name,oi.quantity,oi.notes
     FROM orders o JOIN order_items oi ON oi.organization_id=o.organization_id AND oi.order_id=o.id
     LEFT JOIN dining_tables t ON t.branch_id=o.branch_id AND t.id=o.dining_table_id
     WHERE o.organization_id=? AND o.branch_id=? AND o.id=? AND oi.id=?
       AND o.status IN ('draft','finalized','completed')`,
    [grant.organizationId, grant.branchId, orderId, itemId],
  );
  const item = rows[0];
  if (!item) throw new Error('Saved order item was not found in this branch.');
  const modifiers = await db.select<{ name_snapshot: string }[]>(
    'SELECT name_snapshot FROM order_item_modifiers WHERE organization_id=? AND order_item_id=? ORDER BY created_at,id',
    [grant.organizationId, itemId],
  );
  const context = await branchSettings(grant);
  return {
    restaurantName: context.restaurant_name,
    branchName: context.branch_name,
    branchAddress: context.address,
    branchPhone: context.phone,
    orderNumber: item.order_number,
    orderType: item.order_type,
    tableCode: item.table_code,
    productName: item.product_name,
    variantName: item.variant_name,
    quantity: item.quantity,
    notes: item.notes,
    modifiers: modifiers.map((row) => ({ name: row.name_snapshot })),
    ticketReference: id(),
    printedAt: now(),
    paperWidthMm: 80,
  };
}

export async function loadCloudKitchenTicketSnapshot(
  accessToken: string,
  orderId: string,
  itemId: string,
): Promise<KitchenTicketSnapshot> {
  const response = await fetch(
    `${apiUrl}/api/pos/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/kitchen-ticket`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const body = (await response.json().catch(() => null)) as {
    ticket?: KitchenTicketSnapshot;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.ticket)
    throw new Error(body?.error?.message ?? 'Kitchen item could not be loaded from the ERP.');
  return body.ticket;
}

export async function recordKitchenPrintAttempt(
  grant: OfflineGrant,
  jobId: string,
  result: { status: 'submitted' | 'failed'; error?: string; errorCode?: PrintFailureCode },
) {
  authorize(grant, 'printing.kitchen');
  if (result.status === 'failed' && !result.error?.trim())
    throw new Error('Record the printer error before retrying.');
  const deviceId = getPairedDeviceId();
  const db = await initializeLocalDatabase(),
    at = now(),
    attemptId = id();
  const inserted = await db.execute(
    `INSERT INTO kitchen_print_attempts(id,organization_id,kitchen_print_job_id,attempted_at,succeeded,error_message,created_at,updated_at,attempt_number,status,reprint_reason,attempted_by,device_id,error_code)
      SELECT ?,organization_id,id,?, ?,?,?,?,1,json_extract(payload,'$.reprintReason'),?,?,?,? FROM kitchen_print_jobs WHERE organization_id=? AND id=? AND device_id=? AND created_by=? AND status='pending'`,
    [
      attemptId,
      at,
      result.status === 'submitted' ? 1 : 0,
      result.status === 'failed' ? sanitizePrintError(result.error ?? '') : null,
      at,
      at,
      result.status,
      grant.userId,
      deviceId,
      result.status === 'failed' ? (result.errorCode ?? 'os_submission_failed') : null,
      grant.organizationId,
      jobId,
      deviceId,
      grant.userId,
    ],
  );
  if (inserted.rowsAffected !== 1)
    throw new Error('Kitchen print job is not pending or is outside this device scope.');
}

export async function createInvoicePrintJob(
  grant: OfflineGrant,
  invoiceId: string,
  reprintReason = '',
) {
  authorize(grant, 'printing.invoice');
  const deviceId = getPairedDeviceId();
  const db = await initializeLocalDatabase();
  let printer: Printer | undefined;
  let printerError: Error | undefined;
  try {
    printer = await printerFor(grant, 'invoice');
  } catch (cause) {
    if (
      !(cause instanceof Error) ||
      !cause.message.startsWith('Configure an active invoice printer')
    )
      throw cause;
    printerError = cause;
  }
  const rows = await db.select<
    {
      id: string;
      invoice_number: string;
      issued_at: string;
      total_minor: number;
      order_id: string;
      order_number: string;
      order_type: string;
      dining_table_id: string | null;
      branch_code: string;
      customer_name: string | null;
      customer_phone: string | null;
      subtotal_minor: number;
      discount_minor: number;
      tax_minor: number;
      delivery_fee_minor: number;
      currency_code: string;
      footer: string | null;
      address: string | null;
      phone: string | null;
      branch_name: string;
      restaurant_name: string;
    }[]
  >(
    `SELECT ci.id,ci.invoice_number,ci.issued_at,ci.total_minor,o.id order_id,o.order_number,o.order_type,o.dining_table_id,b.code branch_code,
      o.customer_name_snapshot customer_name,o.customer_phone_snapshot customer_phone,o.subtotal_minor,o.discount_minor,o.tax_minor,o.delivery_fee_minor,
      org.currency_code,b.name branch_name,COALESCE(
        (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='business_name'),
        (SELECT value FROM system_settings WHERE organization_id=org.id AND setting_key='business_name'),
        (SELECT value FROM branch_settings WHERE organization_id=org.id AND branch_id=b.id AND setting_key='restaurant_name'),'Ibrahim and Muaaz Restaurant') restaurant_name,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='address') address,(SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='phone') phone,
      (SELECT value FROM branch_settings WHERE branch_id=b.id AND setting_key='invoice_footer') footer
     FROM customer_invoices ci JOIN orders o ON o.organization_id=ci.organization_id AND o.id=ci.order_id JOIN branches b ON b.organization_id=ci.organization_id AND b.id=ci.branch_id JOIN organizations org ON org.id=ci.organization_id
     WHERE ci.organization_id=? AND ci.branch_id=? AND ci.id=? AND o.device_id=? AND o.status IN ('finalized','completed','voided')`,
    [grant.organizationId, grant.branchId, invoiceId, deviceId],
  );
  const invoice = rows[0];
  if (!invoice) throw new Error('Finalized invoice was not found for this authorized POS device.');
  const previous = await db.select<{ id: string }[]>(
    'SELECT id FROM invoice_print_jobs WHERE organization_id=? AND invoice_id=? ORDER BY created_at DESC LIMIT 1',
    [grant.organizationId, invoiceId],
  );
  const parent = previous[0];
  if (parent && !reprintReason.trim()) throw new Error('INVOICE_REPRINT_CONFIRM_REQUIRED');
  if (parent && !grant.permissions.includes('printing.invoice.reprint'))
    throw new Error('Missing printing.invoice.reprint permission.');
  const items = await db.select<
    {
      id: string;
      product_name_snapshot: string;
      variant_name_snapshot: string;
      quantity: number;
      unit_price_minor: number;
      line_total_minor: number;
      discount_minor: number;
      tax_minor: number;
      tax_rate_name_snapshot: string | null;
    }[]
  >(
    'SELECT id,product_name_snapshot,variant_name_snapshot,quantity,unit_price_minor,line_total_minor,discount_minor,tax_minor,tax_rate_name_snapshot FROM order_items WHERE organization_id=? AND order_id=? ORDER BY created_at,id',
    [grant.organizationId, invoice.order_id],
  );
  const itemModifiers = new Map<string, Array<{ name: string; priceDeltaMinor: number }>>();
  for (const item of items) {
    const mods = await db.select<{ name_snapshot: string; price_delta_minor: number }[]>(
      'SELECT name_snapshot,price_delta_minor FROM order_item_modifiers WHERE organization_id=? AND order_item_id=? ORDER BY created_at,id',
      [grant.organizationId, item.id],
    );
    if (mods.length) {
      itemModifiers.set(
        item.id,
        mods.map((mod) => ({ name: mod.name_snapshot, priceDeltaMinor: mod.price_delta_minor })),
      );
    }
  }
  const payments = await db.select<
    { method: string; amount_minor: number; tendered_minor: number; change_minor: number }[]
  >(
    "SELECT method,amount_minor,tendered_minor,change_minor FROM order_payments WHERE organization_id=? AND order_id=? AND status='paid' ORDER BY created_at,id",
    [grant.organizationId, invoice.order_id],
  );
  const tables = invoice.dining_table_id
    ? await db.select<{ table_code: string }[]>(
        'SELECT table_code FROM dining_tables WHERE organization_id=? AND branch_id=? AND id=?',
        [grant.organizationId, grant.branchId, invoice.dining_table_id],
      )
    : [];
  const cashier = await db.select<{ display_name: string }[]>(
    'SELECT u.display_name FROM orders o JOIN users u ON u.organization_id=o.organization_id AND u.id=o.created_by WHERE o.id=?',
    [invoice.order_id],
  );
  const context = await branchSettings(grant),
    at = now(),
    jobId = id();
  const snapshot: CustomerInvoiceSnapshot = {
    restaurantName: invoice.restaurant_name,
    branchName: invoice.branch_name,
    branchAddress: invoice.address,
    branchPhone: invoice.phone,
    invoiceNumber: invoice.invoice_number,
    orderNumber: invoice.order_number,
    issuedAt: invoice.issued_at,
    orderType: invoice.order_type,
    tableCode: tables[0]?.table_code ?? null,
    customerName: invoice.customer_name,
    customerPhone: invoice.customer_phone,
    cashierName: cashier[0]?.display_name ?? grant.name,
    currencyCode: invoice.currency_code,
    lines: items.map((x) => {
      const modifiers = itemModifiers.get(x.id);
      return {
        productName: x.product_name_snapshot,
        variantName: x.variant_name_snapshot,
        quantity: x.quantity,
        unitPriceMinor: x.unit_price_minor,
        lineTotalMinor: x.line_total_minor,
        discountMinor: x.discount_minor,
        taxMinor: x.tax_minor,
        taxName: x.tax_rate_name_snapshot,
        ...(modifiers?.length ? { modifiers } : {}),
      };
    }),
    subtotalMinor: invoice.subtotal_minor,
    discountMinor: invoice.discount_minor,
    taxMinor: invoice.tax_minor,
    deliveryFeeMinor: invoice.delivery_fee_minor,
    totalMinor: invoice.total_minor,
    payments: payments.map((x) => ({
      method: x.method,
      amountMinor: x.amount_minor,
      tenderedMinor: x.tendered_minor,
      changeMinor: x.change_minor,
    })),
    paidMinor: payments.reduce((sum, x) => sum + x.amount_minor, 0),
    outstandingMinor: Math.max(
      0,
      invoice.total_minor - payments.reduce((sum, x) => sum + x.amount_minor, 0),
    ),
    changeMinor: payments.reduce((sum, x) => sum + x.change_minor, 0),
    footer: context.footer,
    paperWidthMm: printer?.paper_width_mm ?? 80,
  };
  if (!printer) throw new InvoicePrinterConfigurationError(snapshot, printerError!);
  const payload = {
    invoiceId,
    invoiceNumber: invoice.invoice_number,
    reprintReason: reprintReason.trim() || null,
    printerName: printer.os_printer_name,
    snapshot,
  };
  await db.execute(
    `INSERT INTO invoice_print_jobs(id,organization_id,invoice_id,printer_device_id,status,attempts,created_at,updated_at,idempotency_key,parent_job_id,created_by,device_id,invoice_number_snapshot,payload_snapshot)
     VALUES(?,?,?,?,'pending',0,?,?,?,?,?,?,?,?)`,
    [
      jobId,
      grant.organizationId,
      invoiceId,
      printer.id,
      at,
      at,
      id(),
      parent?.id ?? null,
      grant.userId,
      deviceId,
      invoice.invoice_number,
      JSON.stringify(payload),
    ],
  );
  return {
    jobId,
    html: buildCustomerInvoiceHtml(snapshot),
    snapshot,
    selectedPrinter: printer.os_printer_name,
  };
}

export async function recordInvoicePrintAttempt(
  grant: OfflineGrant,
  jobId: string,
  result: { status: 'submitted' | 'failed'; error?: string; errorCode?: PrintFailureCode },
) {
  authorize(grant, 'printing.invoice');
  if (result.status === 'failed' && !result.error?.trim())
    throw new Error('Record the printer error before retrying.');
  const deviceId = getPairedDeviceId();
  const db = await initializeLocalDatabase(),
    at = now();
  const inserted = await db.execute(
    `INSERT INTO invoice_print_attempts(id,organization_id,invoice_print_job_id,attempted_at,succeeded,error_message,status,attempted_by,device_id,attempt_number,reprint_reason,created_at,updated_at,error_code)
      SELECT ?,organization_id,id,?,?,?, ?,?,?,1,json_extract(payload_snapshot,'$.reprintReason'),?,?,? FROM invoice_print_jobs WHERE organization_id=? AND id=? AND device_id=? AND created_by=? AND status='pending'`,
    [
      id(),
      at,
      result.status === 'submitted' ? 1 : 0,
      result.status === 'failed' ? sanitizePrintError(result.error ?? '') : null,
      result.status,
      grant.userId,
      deviceId,
      at,
      at,
      result.status === 'failed' ? (result.errorCode ?? 'os_submission_failed') : null,
      grant.organizationId,
      jobId,
      deviceId,
      grant.userId,
    ],
  );
  if (inserted.rowsAffected !== 1)
    throw new Error('Invoice print job is not pending or is outside this device scope.');
}
