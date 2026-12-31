import { createRecordId } from './runtime-id';
import { initializeLocalDatabase } from '../database';
import { getPairedDeviceId } from '../device-config';
import {
  calculatePosTotals,
  formatScaledDecimal,
  validatePosPayments,
} from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';
import type { CustomerInvoiceSnapshot } from '@restaurant/business-logic';

const now = () => new Date().toISOString();
const id = createRecordId;
const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

function assertPermission(grant: OfflineGrant, permission: string) {
  if (!grant.permissions.includes(permission))
    throw new Error(`You do not have ${permission} permission.`);
  if (!grant.branchId || !grant.branches.some((branch) => branch.id === grant.branchId))
    throw new Error('This POS session is not assigned to an authorized branch.');
  if (!getPairedDeviceId()) throw new Error('This POS device has not been paired yet.');
}

function safeInteger(value: bigint, label: string) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
    throw new RangeError(`${label} exceeds the supported local currency range.`);
  return Number(value);
}

export interface ModifierOptionCatalog {
  id: string;
  modifierGroupId: string;
  name: string;
  priceDeltaMinor: number;
  sortOrder: number;
}

export interface ModifierGroupCatalog {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number | null;
  isRequired: boolean;
  sortOrder: number;
  modifiers: ModifierOptionCatalog[];
}

export interface PosVariant {
  id: string;
  productId: string;
  categoryId: string | null;
  categoryName: string;
  code: string;
  name: string;
  productName: string;
  productType: string;
  kitchenPrintEnabled?: boolean;
  priceMinor: number;
  available: boolean;
  modifierGroups?: ModifierGroupCatalog[];
}

export interface PosDiscountPreset {
  id: string;
  code: string;
  name: string;
  discountType: 'fixed' | 'percent';
  value: string;
  maxDiscountMinor: string | null;
}

export interface PosTable {
  id: string;
  code: string;
  capacity: number;
  occupied: boolean;
}

export interface PosTaxRate {
  id: string;
  name: string;
  rateBasisPoints: number;
}

export interface PosCustomer {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
}

export interface PosOrderSummary {
  id: string;
  invoice_id: string | null;
  invoice_snapshot?: unknown;
  order_number: string;
  order_type: string;
  status: 'draft' | 'finalized' | 'completed' | 'voided';
  dining_table_id: string | null;
  customer_name_snapshot: string | null;
  total_minor: number;
  created_at: string;
  updated_at: string;
}

export async function loadOrderList(
  grant: OfflineGrant,
  accessToken: string | null,
  filter: 'all' | 'draft' | 'paid',
  search: string,
  page: number,
): Promise<{ orders: PosOrderSummary[]; total: number }> {
  assertPermission(grant, 'pos.access');
  if (navigator.onLine && accessToken) {
    const params = new URLSearchParams({ filter, search, page: String(page) });
    const response = await fetch(`${apiUrl}/api/pos/orders?${params}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message ?? 'Orders could not be loaded.');
    return result as { orders: PosOrderSummary[]; total: number };
  }
  const db = await initializeLocalDatabase();
  const where = `o.organization_id=? AND o.branch_id=?
    AND ((?='all' AND o.status IN ('draft','finalized','completed','voided')) OR
      (?='draft' AND o.status='draft') OR (?='paid' AND o.status IN ('finalized','completed')))
    AND (?='' OR instr(lower(o.order_number),lower(?))>0 OR
      instr(lower(coalesce(o.customer_name_snapshot,'')),lower(?))>0 OR instr(lower(coalesce(t.table_code,'')),lower(?))>0)`;
  const joins =
    'LEFT JOIN dining_tables t ON t.organization_id=o.organization_id AND t.id=o.dining_table_id';
  const args = [
    grant.organizationId,
    grant.branchId!,
    filter,
    filter,
    filter,
    search,
    search,
    search,
    search,
  ];
  const count = await db.select<{ total: number }[]>(
    `SELECT count(*) total FROM orders o ${joins} WHERE ${where}`,
    args,
  );
  const orders = await db.select<PosOrderSummary[]>(
    `SELECT o.id,i.id invoice_id,o.order_number,o.order_type,o.status,o.dining_table_id,
     o.customer_name_snapshot,o.total_minor,o.created_at,o.updated_at FROM orders o ${joins}
     LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
     WHERE ${where} ORDER BY o.updated_at DESC,o.id DESC LIMIT 30 OFFSET ?`,
    [...args, (page - 1) * 30],
  );
  return { orders, total: count[0]?.total ?? 0 };
}

export interface PosDraftLine {
  id: string;
  variantId: string;
  productName: string;
  variantName: string;
  quantity: number;
  unitPriceMinor: bigint;
  taxRateBasisPoints: number;
  taxRateName: string | null;
  notes: string;
  modifiers: {
    id: string;
    modifierId?: string | null;
    name: string;
    priceDeltaMinor: bigint;
  }[];
}

export interface DraftInput {
  orderId: string | null;
  orderNumber?: string;
  orderType: 'dine_in' | 'takeaway' | 'delivery';
  tableId: string | null;
  customer: PosCustomer | null;
  deliveryRecipient: string;
  deliveryPhone: string;
  deliveryAddress: string;
  deliveryFeeMinor: bigint;
  discountMinor: bigint;
  taxRate: PosTaxRate | null;
  lines: PosDraftLine[];
}

export interface CheckoutPayment {
  method: 'cash' | 'card' | 'bank_transfer' | 'other';
  amountMinor: bigint;
  tenderedMinor: bigint;
}

export async function loadPosData(grant: OfflineGrant, accessToken: string | null = null) {
  assertPermission(grant, 'pos.access');
  if (navigator.onLine && accessToken) {
    try {
      const response = await fetch(`${apiUrl}/api/pos/bootstrap`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const body = (await response.json().catch(() => null)) as
        Awaited<ReturnType<typeof loadPosDataLocal>> | { error?: { message?: string } } | null;
      if (!response.ok)
        throw new Error(
          (body as { error?: { message?: string } } | null)?.error?.message ??
            `POS API returned ${response.status}.`,
        );
      const result = body as Awaited<ReturnType<typeof loadPosDataLocal>>;
      // Keep local SQLite discount_presets and kitchen_print_enabled synced for offline POS use.
      if (Array.isArray(result.discountPresets)) {
        void initializeLocalDatabase()
          .then(async (db) => {
            const at = now();
            await db.execute('DELETE FROM discount_presets WHERE organization_id=?', [
              grant.organizationId,
            ]);
            for (const preset of result.discountPresets ?? []) {
              await db.execute(
                `INSERT OR REPLACE INTO discount_presets
                 (id,organization_id,code,name,discount_type,value,max_discount_minor,is_active,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,1,?,?)`,
                [
                  preset.id,
                  grant.organizationId,
                  preset.code,
                  preset.name,
                  preset.discountType,
                  Number(preset.value),
                  preset.maxDiscountMinor == null ? null : Number(preset.maxDiscountMinor),
                  at,
                  at,
                ],
              );
            }
          })
          .catch(() => undefined);
      }
      return {
        ...result,
        discountPresets: Array.isArray(result.discountPresets) ? result.discountPresets : [],
      };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      // A network outage may use the previously provisioned local SQLite snapshot.
    }
  }
  return loadPosDataLocal(grant);
}

async function loadPosDataLocal(grant: OfflineGrant) {
  const database = await initializeLocalDatabase();
  const organizationId = grant.organizationId;
  const branchId = grant.branchId!;
  const context = await database.select<
    {
      organization_id: string;
      restaurant_name: string;
      branch_id: string;
      branch_code: string;
      location_id: string;
      location_name: string;
    }[]
  >(
    `SELECT o.id organization_id,COALESCE(
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='business_name'),
      (SELECT value FROM system_settings WHERE organization_id=o.id AND setting_key='business_name'),
      (SELECT value FROM branch_settings WHERE organization_id=o.id AND branch_id=b.id AND setting_key='restaurant_name'),
      o.name) restaurant_name,b.id branch_id,b.code branch_code,l.id location_id,l.name location_name
     FROM organizations o JOIN branches b ON b.organization_id=o.id
     JOIN devices d ON d.organization_id=b.organization_id AND d.branch_id=b.id
     JOIN stock_locations l ON l.organization_id=b.organization_id AND l.branch_id=b.id
     WHERE o.id=? AND b.id=? AND d.id=? AND d.status='active' AND b.status='active'
       AND o.status='active' AND l.location_type='branch' AND l.status='active' LIMIT 2`,
    [organizationId, branchId, getPairedDeviceId()],
  );
  if (context.length !== 1)
    throw new Error(
      'Local branch, registered device or branch stock location is not provisioned. Connect to the ERP data provisioning service before using this device.',
    );
  const stockLocationId = context[0]!.location_id;
  const categories = await database.select<{ id: string; name: string }[]>(
    'SELECT id,name FROM product_categories WHERE organization_id=? ORDER BY sort_order,name',
    [organizationId],
  );
  let catalogRows: {
    id: string;
    product_id: string;
    category_id: string | null;
    category_name: string | null;
    code: string;
    name: string;
    product_name: string;
    product_type: string;
    kitchen_print_enabled?: number;
    price_minor: number;
  }[];
  try {
    catalogRows = await database.select(
      `SELECT v.id,p.id product_id,p.category_id,c.name category_name,v.code,v.name,
        p.name product_name,p.product_type,p.kitchen_print_enabled,v.price_minor
       FROM products p JOIN product_variants v ON v.organization_id=p.organization_id AND v.product_id=p.id
       LEFT JOIN product_categories c ON c.organization_id=p.organization_id AND c.id=p.category_id
       WHERE p.organization_id=? AND p.is_active=1 AND v.is_active=1 ORDER BY c.sort_order,c.name,p.name,v.name`,
      [organizationId],
    );
  } catch {
    catalogRows = await database.select(
      `SELECT v.id,p.id product_id,p.category_id,c.name category_name,v.code,v.name,
        p.name product_name,p.product_type,v.price_minor
       FROM products p JOIN product_variants v ON v.organization_id=p.organization_id AND v.product_id=p.id
       LEFT JOIN product_categories c ON c.organization_id=p.organization_id AND c.id=p.category_id
       WHERE p.organization_id=? AND p.is_active=1 AND v.is_active=1 ORDER BY c.sort_order,c.name,p.name,v.name`,
      [organizationId],
    );
  }
  const products: PosVariant[] = [];
  const modifierGroupsByProduct = new Map<string, ModifierGroupCatalog[]>();
  try {
    const productIds = [...new Set(catalogRows.map((row) => row.product_id))];
    if (productIds.length > 0) {
      const slots = productIds.map(() => '?').join(',');
      const groupRows = await database.select<
        {
          product_id: string;
          group_id: string;
          group_name: string;
          min_select: number;
          max_select: number | null;
          is_required: number;
          group_sort_order: number;
          link_sort_order: number;
        }[]
      >(
        `SELECT pmg.product_id,g.id group_id,g.name group_name,g.min_select,g.max_select,
          g.is_required,g.sort_order group_sort_order,pmg.sort_order link_sort_order
         FROM product_modifier_groups pmg
         JOIN modifier_groups g ON g.organization_id=pmg.organization_id AND g.id=pmg.modifier_group_id
         WHERE pmg.organization_id=? AND pmg.product_id IN (${slots}) AND g.status='active'
         ORDER BY pmg.sort_order,g.sort_order,g.name`,
        [organizationId, ...productIds],
      );
      if (groupRows.length > 0) {
        const groupIds = [...new Set(groupRows.map((row) => row.group_id))];
        const gSlots = groupIds.map(() => '?').join(',');
        const optionRows = await database.select<
          {
            id: string;
            modifier_group_id: string;
            name: string;
            price_delta_minor: number;
            sort_order: number;
          }[]
        >(
          `SELECT id,modifier_group_id,name,price_delta_minor,sort_order FROM modifiers
           WHERE organization_id=? AND modifier_group_id IN (${gSlots}) AND status='active'
           ORDER BY sort_order,name`,
          [organizationId, ...groupIds],
        );
        const optionsByGroup = new Map<string, ModifierOptionCatalog[]>();
        for (const opt of optionRows) {
          const list = optionsByGroup.get(opt.modifier_group_id) ?? [];
          list.push({
            id: opt.id,
            modifierGroupId: opt.modifier_group_id,
            name: opt.name,
            priceDeltaMinor: opt.price_delta_minor,
            sortOrder: opt.sort_order,
          });
          optionsByGroup.set(opt.modifier_group_id, list);
        }
        for (const row of groupRows) {
          const list = modifierGroupsByProduct.get(row.product_id) ?? [];
          list.push({
            id: row.group_id,
            name: row.group_name,
            minSelect: row.min_select,
            maxSelect: row.max_select,
            isRequired: row.is_required === 1,
            sortOrder: row.link_sort_order ?? row.group_sort_order,
            modifiers: optionsByGroup.get(row.group_id) ?? [],
          });
          modifierGroupsByProduct.set(row.product_id, list);
        }
      }
    }
  } catch {
    // Pre-027 local databases simply expose no modifier catalog groups.
  }
  for (const row of catalogRows) {
    let available = row.product_type !== 'prepared';
    if (row.product_type === 'prepared') {
      const requirements = await database.select<
        { ingredient_id: string; required: number; available: number }[]
      >(
        `SELECT ri.ingredient_id,SUM(CAST((ri.quantity_scaled*1000000+r.yield_quantity_scaled/2)/r.yield_quantity_scaled AS INTEGER)) required,COALESCE(b.quantity_scaled,0) available
         FROM recipes r JOIN recipe_items ri ON ri.organization_id=r.organization_id AND ri.recipe_id=r.id
         LEFT JOIN inventory_balances b ON b.organization_id=ri.organization_id AND b.ingredient_id=ri.ingredient_id AND b.location_id=?
         WHERE r.organization_id=? AND r.product_variant_id=? AND r.effective_at<=?
           AND r.id=(SELECT r2.id FROM recipes r2 WHERE r2.organization_id=r.organization_id
             AND r2.product_variant_id=r.product_variant_id AND r2.effective_at<=? ORDER BY r2.effective_at DESC,r2.version DESC LIMIT 1)
         GROUP BY ri.ingredient_id,b.quantity_scaled`,
        [stockLocationId, organizationId, row.id, now(), now()],
      );
      available =
        requirements.length > 0 &&
        requirements.every((requirement) => requirement.available >= requirement.required);
    }
    products.push({
      id: row.id,
      productId: row.product_id,
      categoryId: row.category_id,
      categoryName: row.category_name ?? 'Uncategorized',
      code: row.code,
      name: row.name,
      productName: row.product_name,
      productType: row.product_type,
      kitchenPrintEnabled: Number(row.kitchen_print_enabled ?? 0) === 1,
      priceMinor: row.price_minor,
      available,
      modifierGroups: modifierGroupsByProduct.get(row.product_id) ?? [],
    });
  }
  const tables = await database.select<
    { id: string; table_code: string; capacity: number; occupied: number }[]
  >(
    `SELECT t.id,t.table_code,t.capacity,EXISTS(SELECT 1 FROM orders o WHERE o.organization_id=t.organization_id
      AND o.branch_id=t.branch_id AND o.dining_table_id=t.id AND o.status IN ('draft','finalized','preparing','ready')) occupied
     FROM dining_tables t WHERE t.organization_id=? AND t.branch_id=? AND t.status='active' ORDER BY t.table_code`,
    [organizationId, branchId],
  );
  const customers = await database.select<PosCustomer[]>(
    'SELECT id,name,phone,email FROM customers WHERE organization_id=? ORDER BY name LIMIT 500',
    [organizationId],
  );
  const taxRates = await database.select<{ id: string; name: string; rate_basis_points: number }[]>(
    'SELECT id,name,rate_basis_points FROM tax_rates WHERE organization_id=? ORDER BY name',
    [organizationId],
  );
  let discountPresets: PosDiscountPreset[] = [];
  try {
    const rows = await database.select<
      {
        id: string;
        code: string;
        name: string;
        discount_type: 'fixed' | 'percent';
        value: number;
        max_discount_minor: number | null;
      }[]
    >(
      `SELECT id,code,name,discount_type,value,max_discount_minor
       FROM discount_presets WHERE organization_id=? AND is_active=1 ORDER BY name`,
      [organizationId],
    );
    discountPresets = rows.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      discountType: p.discount_type,
      value: String(p.value),
      maxDiscountMinor: p.max_discount_minor == null ? null : String(p.max_discount_minor),
    }));
  } catch {
    discountPresets = [];
  }
  const drafts = await database.select<
    {
      id: string;
      order_number: string;
      order_type: string;
      dining_table_id: string | null;
      customer_name_snapshot: string | null;
      total_minor: number;
      created_at: string;
      updated_at: string;
    }[]
  >(
    `SELECT id,order_number,order_type,dining_table_id,customer_name_snapshot,total_minor,created_at,updated_at FROM orders
     WHERE organization_id=? AND branch_id=? AND status='draft' ORDER BY updated_at DESC LIMIT 20`,
    [organizationId, branchId],
  );
  const finalizedOrders = await database.select<
    {
      id: string;
      invoice_id: string | null;
      invoice_snapshot?: unknown;
      order_number: string;
      order_type: string;
      dining_table_id: string | null;
      customer_name_snapshot: string | null;
      status: 'finalized' | 'completed';
      total_minor: number;
      created_at: string;
    }[]
  >(
    `SELECT o.id,i.id invoice_id,o.order_number,o.order_type,o.dining_table_id,o.customer_name_snapshot,o.status,o.total_minor,o.created_at FROM orders o
     LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
     WHERE o.organization_id=? AND o.branch_id=? AND o.status IN ('finalized','completed') ORDER BY o.finalized_at DESC LIMIT 10`,
    [organizationId, branchId],
  );
  const kitchenPrintJobs = await database.select<
    { order_item_id: string; status: string; created_at: string; error_details: string | null }[]
  >(
    `SELECT order_item_id,status,created_at,error_details FROM kitchen_print_jobs
     WHERE organization_id=? AND branch_id=? ORDER BY created_at DESC LIMIT 300`,
    [organizationId, branchId],
  );
  const pending = await database.select<{ count: number }[]>(
    "SELECT COUNT(*) count FROM sync_outbox WHERE organization_id=? AND device_id=? AND sync_status IN ('pending','in_flight','retryable_error')",
    [organizationId, getPairedDeviceId()],
  );
  return {
    dataSource: 'offline' as 'cloud' | 'offline',
    context: { ...context[0]!, userName: grant.name },
    categories,
    products,
    tables: tables.map((table) => ({
      id: table.id,
      code: table.table_code,
      capacity: table.capacity,
      occupied: Boolean(table.occupied),
    })),
    customers,
    taxRates: taxRates.map((rate) => ({
      id: rate.id,
      name: rate.name,
      rateBasisPoints: rate.rate_basis_points,
    })),
    discountPresets,
    drafts,
    finalizedOrders: finalizedOrders.map((order) => ({ ...order, invoice_snapshot: null })),
    kitchenPrintJobs,
    pendingSync: pending[0]?.count ?? 0,
  };
}

export async function searchCustomers(
  grant: OfflineGrant,
  query: string,
  accessToken: string | null = null,
) {
  assertPermission(grant, 'pos.order.create');
  if (navigator.onLine && accessToken) {
    try {
      const response = await fetch(
        `${apiUrl}/api/pos/customers/search?q=${encodeURIComponent(query.trim())}`,
        { headers: { authorization: `Bearer ${accessToken}` } },
      );
      const result = (await response.json().catch(() => null)) as {
        customers?: PosCustomer[];
        error?: { message?: string };
      } | null;
      if (!response.ok)
        throw new Error(result?.error?.message ?? `Customer search failed (${response.status}).`);
      if (!Array.isArray(result?.customers))
        throw new Error('The API returned an invalid customer search result.');
      return result.customers;
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
    }
  }
  const database = await initializeLocalDatabase();
  return database.select<PosCustomer[]>(
    `SELECT id,name,phone,email FROM customers WHERE organization_id=? AND
     (name LIKE ? OR phone LIKE ? OR email LIKE ?) ORDER BY name LIMIT 20`,
    [grant.organizationId, `%${query}%`, `%${query}%`, `%${query}%`],
  );
}

export async function createCustomer(
  grant: OfflineGrant,
  input: { name: string; phone: string; email: string },
  accessToken: string | null = null,
) {
  assertPermission(grant, 'customers.create');
  const name = input.name.trim();
  const phone = input.phone.trim();
  if (!name || name.length > 191 || !phone || phone.length > 50 || input.email.length > 191)
    throw new Error('Customer name and phone number are required. Enter valid contact details.');
  const email = input.email.trim();
  if (navigator.onLine && accessToken) {
    try {
      const response = await fetch(`${apiUrl}/api/pos/customers`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name, phone: phone || null, email: email || null }),
      });
      const result = (await response.json().catch(() => null)) as {
        customer?: PosCustomer;
        error?: { message?: string };
      } | null;
      if (!response.ok) throw new Error(result?.error?.message ?? 'Customer could not be saved.');
      if (!result?.customer?.id) throw new Error('The API returned an invalid customer record.');
      return result.customer;
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
    }
  }
  const database = await initializeLocalDatabase();
  const customer = { id: id(), name, phone: phone || null, email: email || null };
  const at = now();
  await database.execute(
    'INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
    [
      id(),
      JSON.stringify({
        operation: 'create',
        customerId: customer.id,
        organizationId: grant.organizationId,
        deviceId: getPairedDeviceId(),
        userId: grant.userId,
        code: `POS-${customer.id.slice(0, 8)}`,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
        outboxId: id(),
      }),
      at,
    ],
  );
  return customer;
}

export async function updateCustomer(
  grant: OfflineGrant,
  input: PosCustomer,
  accessToken: string | null = null,
) {
  assertPermission(grant, 'customers.update');
  if (
    !input.name.trim() ||
    input.name.length > 191 ||
    (input.phone?.length ?? 0) > 50 ||
    (input.email?.length ?? 0) > 191
  )
    throw new Error('Enter a valid customer name and contact details.');
  const name = input.name.trim();
  const phone = input.phone?.trim() || null;
  const email = input.email?.trim() || null;
  if (navigator.onLine && accessToken) {
    try {
      const response = await fetch(`${apiUrl}/api/pos/customers/${encodeURIComponent(input.id)}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name, phone, email }),
      });
      const result = (await response.json().catch(() => null)) as {
        customer?: PosCustomer;
        error?: { message?: string };
      } | null;
      if (!response.ok) throw new Error(result?.error?.message ?? 'Customer could not be updated.');
      if (!result?.customer?.id) throw new Error('The API returned an invalid customer record.');
      return result.customer;
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
    }
  }
  const database = await initializeLocalDatabase();
  await database.execute(
    'INSERT INTO pos_customer_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
    [
      id(),
      JSON.stringify({
        operation: 'update',
        customerId: input.id,
        organizationId: grant.organizationId,
        deviceId: getPairedDeviceId(),
        userId: grant.userId,
        name,
        phone,
        email,
        outboxId: id(),
      }),
      now(),
    ],
  );
  return { ...input, name, phone, email };
}

export const OFFLINE_DELIVERY_KITCHEN_UNSAVED = 'OFFLINE_DELIVERY_KITCHEN_UNSAVED';

export async function saveDraftOrder(
  grant: OfflineGrant,
  input: DraftInput,
  accessToken: string | null = null,
  options?: { purpose?: 'kitchen_print' },
) {
  assertPermission(grant, 'pos.order.create');
  if (input.discountMinor > 0n) assertPermission(grant, 'pos.discount.apply');
  const effectiveDeliveryFeeMinor = input.orderType === 'delivery' ? input.deliveryFeeMinor : 0n;
  const effectiveDeliveryRecipient = input.orderType === 'delivery' ? input.deliveryRecipient : '';
  const effectiveDeliveryPhone = input.orderType === 'delivery' ? input.deliveryPhone : '';
  const effectiveDeliveryAddress = input.orderType === 'delivery' ? input.deliveryAddress : '';
  if (navigator.onLine && accessToken) {
    const requestedOrderId = input.orderId ?? id();
    const response = await fetch(`${apiUrl}/api/pos/drafts`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        orderId: requestedOrderId,
        orderType: input.orderType,
        tableId: input.orderType === 'dine_in' ? input.tableId : null,
        customerId: input.customer?.id ?? null,
        deliveryRecipient: effectiveDeliveryRecipient,
        deliveryPhone: effectiveDeliveryPhone,
        deliveryAddress: effectiveDeliveryAddress,
        deliveryFeeMinor: safeInteger(effectiveDeliveryFeeMinor, 'Delivery fee'),
        discountMinor: safeInteger(input.discountMinor, 'Discount'),
        ...(options?.purpose ? { purpose: options.purpose } : {}),
        items: input.lines.map((line) => ({
          id: line.id,
          variantId: line.variantId,
          quantity: line.quantity,
          unitPriceMinor: safeInteger(line.unitPriceMinor, 'Unit price'),
          taxRateName: line.taxRateName,
          taxRateBasisPoints: line.taxRateBasisPoints,
          notes: line.notes,
          modifiers: line.modifiers.map((modifier) => ({
            id: modifier.id,
            ...(modifier.modifierId ? { modifierId: modifier.modifierId } : {}),
            name: modifier.name,
            priceDeltaMinor: safeInteger(modifier.priceDeltaMinor, 'Modifier price'),
          })),
        })),
      }),
    }).catch(() => null);
    if (response) {
      const result = (await response.json().catch(() => null)) as {
        orderId?: string;
        orderNumber?: string;
        savedAt?: string;
        totals?: {
          subtotalMinor: number;
          discountMinor: number;
          taxMinor: number;
          totalMinor: number;
        };
        error?: { message?: string };
      } | null;
      if (!response.ok)
        throw new Error(result?.error?.message ?? `Cloud order save failed (${response.status}).`);
      if (!result?.orderId || !result.orderNumber || !result.savedAt || !result.totals)
        throw new Error('Cloud order save returned an incomplete response.');
      return {
        orderId: result.orderId,
        orderNumber: result.orderNumber,
        savedAt: result.savedAt,
        source: 'cloud' as const,
        totals: {
          subtotalMinor: BigInt(result.totals.subtotalMinor),
          discountMinor: BigInt(result.totals.discountMinor),
          taxMinor: BigInt(result.totals.taxMinor),
          totalMinor: BigInt(result.totals.totalMinor),
          lines: [],
        },
      };
    }
    // Fetch rejection means network is unavailable; local SQLite remains the offline store.
  }
  const database = await initializeLocalDatabase();
  const context = await database.select<
    { branch_id: string; branch_code: string; stock_location_id: string }[]
  >(
    `SELECT b.id branch_id,b.code branch_code,l.id stock_location_id FROM branches b
     JOIN devices d ON d.organization_id=b.organization_id AND d.branch_id=b.id
     JOIN stock_locations l ON l.organization_id=b.organization_id AND l.branch_id=b.id AND l.location_type='branch' AND l.status='active'
     WHERE b.organization_id=? AND b.id=? AND d.id=? AND d.status='active' AND b.status='active' LIMIT 2`,
    [grant.organizationId, grant.branchId, getPairedDeviceId()],
  );
  if (context.length !== 1) throw new Error('This branch and device are not provisioned locally.');
  const totals = calculatePosTotals(input.lines, input.discountMinor, effectiveDeliveryFeeMinor);
  const at = now();
  const orderId = input.orderId ?? id();
  const sequence = await database.select<{ count: number }[]>(
    'SELECT COUNT(*) count FROM orders WHERE branch_id=? AND date(created_at)=date(?)',
    [grant.branchId, at],
  );
  const orderNumber =
    input.orderNumber ??
    `${context[0]!.branch_code}-${at.slice(2, 10).replaceAll('-', '')}-${String((sequence[0]?.count ?? 0) + 1).padStart(3, '0')}`;
  const deliveryId = id();
  const payload = {
    orderId,
    organizationId: grant.organizationId,
    branchId: grant.branchId,
    deviceId: getPairedDeviceId(),
    userId: grant.userId,
    operation: input.orderId ? 'updated' : 'created',
    orderNumber,
    idempotencyKey: id(),
    orderType: input.orderType,
    tableId: input.orderType === 'dine_in' ? input.tableId : null,
    customerId: input.customer?.id ?? null,
    customerName: input.customer?.name ?? null,
    customerPhone:
      input.orderType === 'delivery'
        ? effectiveDeliveryPhone.trim()
        : (input.customer?.phone ?? null),
    deliveryAddress: input.orderType === 'delivery' ? effectiveDeliveryAddress.trim() : null,
    deliveryRecipient:
      input.orderType === 'delivery'
        ? effectiveDeliveryRecipient.trim() || input.customer?.name
        : null,
    deliveryFeeMinor: safeInteger(effectiveDeliveryFeeMinor, 'Delivery fee'),
    discountMinor: safeInteger(totals.discountMinor, 'Discount'),
    subtotalMinor: safeInteger(totals.subtotalMinor, 'Subtotal'),
    taxMinor: safeInteger(totals.taxMinor, 'Tax'),
    totalMinor: safeInteger(totals.totalMinor, 'Total'),
    stockLocationId: context[0]!.stock_location_id,
    outboxId: id(),
    deliveryId,
    items: totals.lines.map((line) => {
      return {
        id: line.id,
        variantId: line.variantId,
        quantity: line.quantity,
        unitPriceMinor: safeInteger(line.unitPriceMinor, 'Unit price'),
        lineTotalMinor: safeInteger(line.totalMinor, 'Line total'),
        productName: line.productName,
        variantName: line.variantName,
        notes: line.notes?.trim() || null,
        discountMinor: safeInteger(line.discountMinor, 'Line discount'),
        taxMinor: safeInteger(line.taxMinor, 'Line tax'),
        taxRateName: line.taxRateName,
        taxRateBasisPoints: line.taxRateBasisPoints,
        modifiers: (line.modifiers ?? []).map((modifier) => ({
          id: modifier.id,
          modifierId: modifier.modifierId ?? null,
          name: modifier.name,
          priceDeltaMinor: safeInteger(modifier.priceDeltaMinor, 'Modifier price'),
        })),
      };
    }),
  };
  if (
    input.orderType === 'delivery' &&
    (!payload.deliveryAddress || !payload.deliveryRecipient || !payload.customerPhone)
  ) {
    if (options?.purpose === 'kitchen_print') throw new Error(OFFLINE_DELIVERY_KITCHEN_UNSAVED);
    throw new Error('Delivery requires a recipient name, phone number, and address.');
  }
  if (input.orderType === 'dine_in' && !input.tableId) throw new Error('Select a dining table.');
  await database.execute(
    'INSERT INTO order_draft_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
    [id(), JSON.stringify(payload), at],
  );
  return { orderId, orderNumber, savedAt: at, totals, source: 'local' as const };
}

export async function loadDraft(
  grant: OfflineGrant,
  orderId: string,
  accessToken: string | null = null,
) {
  assertPermission(grant, 'pos.order.create');
  if (navigator.onLine && accessToken) {
    const response = await fetch(`${apiUrl}/api/pos/drafts/${encodeURIComponent(orderId)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    }).catch(() => null);
    if (response) {
      const result = (await response.json().catch(() => null)) as {
        savedAt?: string;
        input?: Omit<DraftInput, 'deliveryFeeMinor' | 'discountMinor' | 'lines'> & {
          deliveryFeeMinor: number;
          discountMinor: number;
          lines: Array<
            Omit<PosDraftLine, 'unitPriceMinor' | 'modifiers'> & {
              unitPriceMinor: number;
              modifiers: Array<{
                id: string;
                modifierId?: string | null;
                name: string;
                priceDeltaMinor: number;
              }>;
            }
          >;
        };
        error?: { message?: string };
      } | null;
      if (!response.ok)
        throw new Error(result?.error?.message ?? 'Cloud draft could not be loaded.');
      if (!result?.input || !result.savedAt)
        throw new Error('Cloud draft response was incomplete.');
      return {
        savedAt: result.savedAt,
        input: {
          ...result.input,
          deliveryFeeMinor: BigInt(result.input.deliveryFeeMinor),
          discountMinor: BigInt(result.input.discountMinor),
          lines: result.input.lines.map((line) => ({
            ...line,
            unitPriceMinor: BigInt(line.unitPriceMinor),
            modifiers: line.modifiers.map((modifier) => ({
              ...modifier,
              priceDeltaMinor: BigInt(modifier.priceDeltaMinor),
            })),
          })),
        } satisfies DraftInput,
      };
    }
  }
  const database = await initializeLocalDatabase();
  const orders = await database.select<
    {
      id: string;
      order_number: string;
      order_type: DraftInput['orderType'];
      updated_at: string;
      dining_table_id: string | null;
      customer_id: string | null;
      customer_name_snapshot: string | null;
      customer_phone_snapshot: string | null;
      delivery_address_snapshot: string | null;
      delivery_fee_minor: number;
      discount_minor: number;
    }[]
  >(
    `SELECT id,order_number,order_type,dining_table_id,customer_id,customer_name_snapshot,customer_phone_snapshot,updated_at,
      delivery_address_snapshot,delivery_fee_minor,discount_minor FROM orders
     WHERE organization_id=? AND branch_id=? AND status='draft' AND id=?`,
    [grant.organizationId, grant.branchId, orderId],
  );
  const order = orders[0];
  if (!order) throw new Error('Draft order was not found in this branch.');
  const customer = order.customer_id
    ? ((
        await database.select<PosCustomer[]>(
          'SELECT id,name,phone,email FROM customers WHERE organization_id=? AND id=?',
          [grant.organizationId, order.customer_id],
        )
      )[0] ?? null)
    : null;
  const delivery =
    order.order_type === 'delivery'
      ? (
          await database.select<
            { recipient_name: string; recipient_phone: string; address: string }[]
          >(
            'SELECT recipient_name,recipient_phone,address FROM delivery_details WHERE order_id=?',
            [order.id],
          )
        )[0]
      : null;
  const rows = await database.select<
    {
      id: string;
      product_variant_id: string;
      product_name_snapshot: string;
      variant_name_snapshot: string;
      quantity: number;
      unit_price_minor: number;
      notes: string | null;
      tax_rate_basis_points: number;
      tax_rate_name_snapshot: string | null;
    }[]
  >(
    'SELECT id,product_variant_id,product_name_snapshot,variant_name_snapshot,quantity,unit_price_minor,notes,tax_rate_basis_points,tax_rate_name_snapshot FROM order_items WHERE organization_id=? AND order_id=? ORDER BY created_at,id',
    [grant.organizationId, order.id],
  );
  const modCols = await database.select<{ name: string }[]>(
    'PRAGMA table_info(order_item_modifiers)',
  );
  const hasModId = modCols.some((col) => col.name === 'modifier_id');
  const lines: PosDraftLine[] = [];
  for (const row of rows) {
    const modifiers = await database.select<
      {
        id: string;
        modifier_id?: string | null;
        name_snapshot: string;
        price_delta_minor: number;
      }[]
    >(
      hasModId
        ? 'SELECT id,modifier_id,name_snapshot,price_delta_minor FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?'
        : 'SELECT id,name_snapshot,price_delta_minor FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
      [grant.organizationId, row.id],
    );
    lines.push({
      id: row.id,
      variantId: row.product_variant_id,
      productName: row.product_name_snapshot,
      variantName: row.variant_name_snapshot,
      quantity: row.quantity,
      unitPriceMinor: BigInt(row.unit_price_minor),
      taxRateBasisPoints: row.tax_rate_basis_points,
      taxRateName: row.tax_rate_name_snapshot,
      notes: row.notes ?? '',
      modifiers: modifiers.map((modifier) => ({
        id: modifier.id,
        modifierId: hasModId ? (modifier.modifier_id ?? null) : null,
        name: modifier.name_snapshot,
        priceDeltaMinor: BigInt(modifier.price_delta_minor),
      })),
    });
  }
  return {
    savedAt: order.updated_at,
    input: {
      orderId: order.id,
      orderNumber: order.order_number,
      orderType: order.order_type,
      tableId: order.dining_table_id,
      customer,
      deliveryRecipient: delivery?.recipient_name ?? '',
      deliveryPhone: delivery?.recipient_phone ?? order.customer_phone_snapshot ?? '',
      deliveryAddress: delivery?.address ?? order.delivery_address_snapshot ?? '',
      deliveryFeeMinor: BigInt(order.delivery_fee_minor),
      discountMinor: BigInt(order.discount_minor),
      taxRate: null,
      lines,
    } satisfies DraftInput,
  };
}

export async function loadOrderDetail(
  grant: OfflineGrant,
  orderId: string,
  accessToken: string | null = null,
): Promise<
  | {
      kind: 'finalized';
      status: 'finalized' | 'completed' | 'voided';
      paymentStatus: string;
      invoiceId: string;
      invoiceNumber: string;
      snapshot: unknown;
      completedByUserId: string | null;
      completedByName: string | null;
    }
  | {
      kind: 'order';
      status: 'finalized' | 'completed' | 'voided';
      paymentStatus: string;
      completedByUserId: string | null;
      completedByName: string | null;
    }
  | null
> {
  assertPermission(grant, 'pos.access');
  if (navigator.onLine && accessToken) {
    const response = await fetch(`${apiUrl}/api/pos/orders/${encodeURIComponent(orderId)}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    }).catch(() => null);
    if (response?.ok) {
      const body = (await response.json().catch(() => null)) as {
        kind?: string;
        status?: 'finalized' | 'completed' | 'voided';
        paymentStatus?: string;
        invoiceId?: string;
        invoiceNumber?: string;
        snapshot?: unknown;
        completedByUserId?: string | null;
        completedByName?: string | null;
      } | null;
      if (body?.kind === 'finalized' && body.invoiceId && body.invoiceNumber) {
        return {
          kind: 'finalized',
          status: body.status ?? 'completed',
          paymentStatus: body.paymentStatus ?? 'paid',
          invoiceId: body.invoiceId,
          invoiceNumber: body.invoiceNumber,
          snapshot: body.snapshot,
          completedByUserId: body.completedByUserId ?? null,
          completedByName: body.completedByName ?? null,
        };
      }
      if (body?.kind === 'order' && body.status) {
        return {
          kind: 'order',
          status: body.status,
          paymentStatus: body.paymentStatus ?? 'paid',
          completedByUserId: body.completedByUserId ?? null,
          completedByName: body.completedByName ?? null,
        };
      }
      return null;
    }
  }
  const database = await initializeLocalDatabase();
  const rows = await database.select<
    {
      status: 'finalized' | 'completed' | 'voided';
      payment_status: string;
      invoice_id: string | null;
      invoice_number: string | null;
      invoice_snapshot: string | null;
    }[]
  >(
    `SELECT o.status,o.payment_status,i.id invoice_id,i.invoice_number,i.invoice_snapshot
     FROM orders o
     LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id AND i.order_id=o.id
     WHERE o.organization_id=? AND o.branch_id=? AND o.id=? AND o.status IN ('finalized','completed','voided')`,
    [grant.organizationId, grant.branchId, orderId],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.invoice_id && row.invoice_number) {
    return {
      kind: 'finalized',
      status: row.status,
      paymentStatus: row.payment_status,
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      snapshot: row.invoice_snapshot ? JSON.parse(row.invoice_snapshot) : null,
      completedByUserId: null,
      completedByName: null,
    };
  }
  return {
    kind: 'order',
    status: row.status,
    paymentStatus: row.payment_status,
    completedByUserId: null,
    completedByName: null,
  };
}

export async function loadPaidOrderLocal(grant: OfflineGrant, orderId: string) {
  assertPermission(grant, 'pos.access');
  const database = await initializeLocalDatabase();
  const orders = await database.select<
    {
      id: string;
      order_number: string;
      order_type: DraftInput['orderType'];
      dining_table_id: string | null;
      customer_id: string | null;
      customer_name_snapshot: string | null;
      customer_phone_snapshot: string | null;
      delivery_address_snapshot: string | null;
      delivery_fee_minor: number;
      discount_minor: number;
      subtotal_minor: number;
      tax_minor: number;
      total_minor: number;
      updated_at: string;
    }[]
  >(
    `SELECT id,order_number,order_type,dining_table_id,customer_id,customer_name_snapshot,customer_phone_snapshot,
      delivery_address_snapshot,delivery_fee_minor,discount_minor,subtotal_minor,tax_minor,total_minor,updated_at FROM orders
     WHERE organization_id=? AND branch_id=? AND id=? AND status IN ('finalized','completed','voided') AND payment_status IN ('paid','refunded')`,
    [grant.organizationId, grant.branchId, orderId],
  );
  const order = orders[0];
  if (!order) throw new Error('Paid order was not found in this branch.');
  const customer = order.customer_id
    ? ((
        await database.select<PosCustomer[]>(
          'SELECT id,name,phone,email FROM customers WHERE organization_id=? AND id=?',
          [grant.organizationId, order.customer_id],
        )
      )[0] ?? null)
    : order.customer_name_snapshot
      ? {
          id: '',
          name: order.customer_name_snapshot,
          phone: order.customer_phone_snapshot,
          email: null,
        }
      : null;
  const rows = await database.select<
    {
      id: string;
      product_variant_id: string;
      product_name_snapshot: string;
      variant_name_snapshot: string;
      quantity: number;
      unit_price_minor: number;
      line_total_minor: number;
      notes: string | null;
      tax_rate_basis_points: number;
      tax_rate_name_snapshot: string | null;
    }[]
  >(
    `SELECT id,product_variant_id,product_name_snapshot,variant_name_snapshot,quantity,unit_price_minor,line_total_minor,notes,tax_rate_basis_points,tax_rate_name_snapshot
     FROM order_items WHERE organization_id=? AND order_id=? ORDER BY created_at,id`,
    [grant.organizationId, orderId],
  );
  const modCols = await database.select<{ name: string }[]>(
    'PRAGMA table_info(order_item_modifiers)',
  );
  const hasModId = modCols.some((col) => col.name === 'modifier_id');
  const lines: PosDraftLine[] = [];
  for (const row of rows) {
    const modifiers = await database.select<
      {
        id: string;
        modifier_id?: string | null;
        name_snapshot: string;
        price_delta_minor: number;
      }[]
    >(
      hasModId
        ? 'SELECT id,modifier_id,name_snapshot,price_delta_minor FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?'
        : 'SELECT id,name_snapshot,price_delta_minor FROM order_item_modifiers WHERE organization_id=? AND order_item_id=?',
      [grant.organizationId, row.id],
    );
    lines.push({
      id: row.id,
      variantId: row.product_variant_id,
      productName: row.product_name_snapshot,
      variantName: row.variant_name_snapshot,
      quantity: row.quantity,
      unitPriceMinor: BigInt(row.unit_price_minor),
      taxRateBasisPoints: row.tax_rate_basis_points,
      taxRateName: row.tax_rate_name_snapshot,
      notes: row.notes ?? '',
      modifiers: modifiers.map((modifier) => ({
        id: modifier.id,
        modifierId: hasModId ? (modifier.modifier_id ?? null) : null,
        name: modifier.name_snapshot,
        priceDeltaMinor: BigInt(modifier.price_delta_minor),
      })),
    });
  }
  return {
    savedAt: order.updated_at,
    subtotalMinor: order.subtotal_minor,
    taxMinor: order.tax_minor,
    totalMinor: order.total_minor,
    lineTotalsMinor: rows.map((row) => row.line_total_minor),
    input: {
      orderId: order.id,
      orderNumber: order.order_number,
      orderType: order.order_type,
      tableId: order.dining_table_id,
      customer,
      deliveryRecipient: '',
      deliveryPhone: order.customer_phone_snapshot ?? '',
      deliveryAddress: order.delivery_address_snapshot ?? '',
      deliveryFeeMinor: BigInt(order.delivery_fee_minor),
      discountMinor: BigInt(order.discount_minor),
      taxRate: null,
      lines,
    } satisfies DraftInput,
  };
}

export async function findInsufficientIngredients(grant: OfflineGrant, orderId: string) {
  const database = await initializeLocalDatabase();
  return database.select<
    { ingredient_id: string; name: string; required: number; available: number }[]
  >(
    `SELECT req.ingredient_id,i.name,SUM(req.quantity_scaled) required,COALESCE(MAX(b.quantity_scaled),0) available
     FROM pos_order_requirements req JOIN ingredients i ON i.organization_id=req.organization_id AND i.id=req.ingredient_id
     LEFT JOIN inventory_balances b ON b.organization_id=req.organization_id AND b.location_id=req.stock_location_id AND b.ingredient_id=req.ingredient_id
     WHERE req.organization_id=? AND req.order_id=? GROUP BY req.ingredient_id,i.name
     HAVING SUM(req.quantity_scaled)>COALESCE(MAX(b.quantity_scaled),0)`,
    [grant.organizationId, orderId],
  );
}

export async function finalizeOrder(
  grant: OfflineGrant,
  orderId: string,
  totalMinor: bigint,
  payments: CheckoutPayment[],
  accessToken: string | null = null,
) {
  assertPermission(grant, 'pos.order.finalize');
  const validated = validatePosPayments(totalMinor, payments);
  if (navigator.onLine && accessToken) {
    const response = await fetch(
      `${apiUrl}/api/pos/orders/${encodeURIComponent(orderId)}/finalize`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          payments: validated.map((payment) => ({
            id: id(),
            method: payment.method,
            amountMinor: safeInteger(payment.amountMinor, 'Payment'),
            tenderedMinor: safeInteger(payment.tenderedMinor, 'Cash tender'),
          })),
        }),
      },
    ).catch(() => null);
    if (response) {
      const result = (await response.json().catch(() => null)) as {
        invoiceId?: string;
        invoiceNumber?: string;
        snapshot?: Record<string, unknown>;
        alreadyFinalized?: boolean;
        error?: { message?: string };
      } | null;
      if (!response.ok)
        throw new Error(result?.error?.message ?? `Cloud checkout failed (${response.status}).`);
      if (!result?.invoiceId || !result.invoiceNumber)
        throw new Error('Cloud checkout response was incomplete.');
      let snapshot: CustomerInvoiceSnapshot | undefined;
      if (result.snapshot) {
        const raw = result.snapshot;
        const minor = (value: unknown) => {
          const parsed =
            typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
          if (!Number.isSafeInteger(parsed) || parsed < 0)
            throw new Error('Cloud invoice snapshot contains an invalid amount.');
          return parsed;
        };
        snapshot = {
          restaurantName: String(raw.restaurantName ?? ''),
          branchName: String(raw.branchName ?? ''),
          branchAddress: raw.branchAddress == null ? null : String(raw.branchAddress),
          branchPhone: raw.branchPhone == null ? null : String(raw.branchPhone),
          invoiceNumber: String(raw.invoiceNumber ?? result.invoiceNumber),
          orderNumber: String(raw.orderNumber ?? ''),
          issuedAt: String(raw.issuedAt ?? ''),
          orderType: String(raw.orderType ?? ''),
          tableCode: raw.tableCode == null ? null : String(raw.tableCode),
          customerName:
            raw.customer && typeof raw.customer === 'object' && 'name' in raw.customer
              ? String((raw.customer as { name: unknown }).name ?? '')
              : null,
          customerPhone:
            raw.customer && typeof raw.customer === 'object' && 'phone' in raw.customer
              ? String((raw.customer as { phone: unknown }).phone ?? '')
              : null,
          cashierName: String(raw.cashierName ?? ''),
          currencyCode: String(raw.currencyCode ?? 'PKR'),
          lines: Array.isArray(raw.items)
            ? raw.items.map((item) => {
                const row = item as Record<string, unknown>;
                return {
                  productName: String(row.productName ?? ''),
                  variantName: String(row.variantName ?? ''),
                  quantity: Number(row.quantity),
                  unitPriceMinor: minor(row.unitPriceMinor),
                  lineTotalMinor: minor(row.lineTotalMinor),
                  discountMinor: minor(row.discountMinor),
                  taxMinor: minor(row.taxMinor),
                  taxName: row.taxRateName == null ? null : String(row.taxRateName),
                  ...(Array.isArray(row.modifiers) && row.modifiers.length
                    ? {
                        modifiers: row.modifiers.map((mod) => {
                          const entry = mod as Record<string, unknown>;
                          return {
                            name: String(entry.name ?? entry.nameSnapshot ?? ''),
                            ...(entry.priceDeltaMinor != null
                              ? { priceDeltaMinor: minor(entry.priceDeltaMinor) }
                              : {}),
                          };
                        }),
                      }
                    : {}),
                };
              })
            : [],
          subtotalMinor: minor(raw.subtotalMinor),
          discountMinor: minor(raw.discountMinor),
          taxMinor: minor(raw.taxMinor),
          deliveryFeeMinor: minor(raw.deliveryFeeMinor),
          totalMinor: minor(raw.totalMinor),
          payments: Array.isArray(raw.payments)
            ? raw.payments.map((payment) => {
                const row = payment as Record<string, unknown>;
                return {
                  method: String(row.method ?? ''),
                  amountMinor: minor(row.amountMinor),
                  tenderedMinor: minor(row.tenderedMinor),
                  changeMinor: minor(row.changeMinor),
                };
              })
            : [],
          paidMinor: minor(raw.paidMinor),
          outstandingMinor: minor(raw.outstandingMinor),
          changeMinor: minor(raw.changeMinor),
          footer: raw.footer == null ? null : String(raw.footer),
          paperWidthMm: 80,
        };
      }
      return {
        invoiceId: result.invoiceId,
        invoiceNumber: result.invoiceNumber,
        snapshot,
        alreadyFinalized: result.alreadyFinalized === true,
      };
    }
    // If the network drops, the existing local transaction remains the offline checkout path.
  }
  const database = await initializeLocalDatabase();
  const orderRows = await database.select<
    {
      order_type: string;
      delivery_recipient_name: string | null;
      customer_phone_snapshot: string | null;
      delivery_address_snapshot: string | null;
    }[]
  >(
    `SELECT order_type,delivery_recipient_name,customer_phone_snapshot,delivery_address_snapshot
     FROM orders WHERE organization_id=? AND branch_id=? AND id=? LIMIT 1`,
    [grant.organizationId, grant.branchId, orderId],
  );
  const localOrder = orderRows[0];
  if (
    localOrder &&
    localOrder.order_type === 'delivery' &&
    (!localOrder.delivery_recipient_name?.trim() ||
      !localOrder.customer_phone_snapshot?.trim() ||
      !localOrder.delivery_address_snapshot?.trim())
  ) {
    throw new Error(
      'Delivery requires recipient, phone and address before finalizing and issuing an invoice.',
    );
  }
  const shortages = await findInsufficientIngredients(grant, orderId);
  if (shortages.length) {
    const details = shortages
      .map(
        (row) =>
          `${row.name}: need ${formatScaledDecimal(BigInt(row.required))} · have ${formatScaledDecimal(BigInt(row.available))}`,
      )
      .join('; ');
    throw new Error(`Insufficient ingredient stock — ${details}`);
  }
  const at = now();
  try {
    await database.execute(
      'INSERT INTO order_checkout_requests(id,organization_id,order_id,user_id,payments_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        id(),
        grant.organizationId,
        orderId,
        grant.userId,
        JSON.stringify(
          validated.map((payment) => ({
            id: id(),
            method: payment.method,
            amountMinor: safeInteger(payment.amountMinor, 'Payment'),
            tenderedMinor: safeInteger(payment.tenderedMinor, 'Cash tender'),
          })),
        ),
        at,
      ],
    );
    const invoice = await database.select<{ id: string; invoice_number: string }[]>(
      'SELECT id,invoice_number FROM customer_invoices WHERE organization_id=? AND order_id=?',
      [grant.organizationId, orderId],
    );
    if (!invoice[0]) throw new Error('Order finalized but the local invoice record is missing.');
    return { invoiceId: invoice[0].id, invoiceNumber: invoice[0].invoice_number };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Checkout failed.';
    if (message.includes('INSUFFICIENT_STOCK')) {
      const currentShortages = await findInsufficientIngredients(grant, orderId);
      if (currentShortages.length)
        throw new Error(
          `Insufficient ingredient stock — ${currentShortages.map((row) => `${row.name}: need ${formatScaledDecimal(BigInt(row.required))} · have ${formatScaledDecimal(BigInt(row.available))}`).join('; ')}`,
        );
    }
    if (message.includes('PAYMENT_TOTAL_MISMATCH'))
      throw new Error('Payment amounts no longer match the order total.');
    if (message.includes('ORDER_NOT_DRAFT')) {
      const existing = await database.select<{ id: string; invoice_number: string }[]>(
        'SELECT id,invoice_number FROM customer_invoices WHERE organization_id=? AND order_id=?',
        [grant.organizationId, orderId],
      );
      if (existing[0])
        return {
          invoiceId: existing[0].id,
          invoiceNumber: existing[0].invoice_number,
          alreadyFinalized: true,
        };
      throw new Error('This order has already been finalized or changed.');
    }
    throw error;
  }
}

export async function completeOrder(grant: OfflineGrant, orderId: string) {
  assertPermission(grant, 'pos.order.complete');
  const database = await initializeLocalDatabase();
  const result = await database.execute(
    `UPDATE orders SET status='completed',last_actor_user_id=?,updated_at=?
     WHERE organization_id=? AND branch_id=? AND device_id=? AND id=? AND status='finalized'`,
    [grant.userId, now(), grant.organizationId, grant.branchId, getPairedDeviceId(), orderId],
  );
  if (result.rowsAffected !== 1)
    throw new Error('Only a finalized order on this POS can be completed.');
}

/** Marks a just-paid checkout complete. Online checkout completes inside the API transaction. */
export async function completePaidOrder(
  grant: OfflineGrant,
  orderId: string,
  accessToken: string | null = null,
) {
  assertPermission(grant, 'pos.order.finalize');
  if (navigator.onLine && accessToken) {
    const response = await fetch(
      `${apiUrl}/api/pos/orders/${encodeURIComponent(orderId)}/complete`,
      { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } },
    ).catch(() => null);
    if (response) {
      if (!response.ok) throw new Error('Paid order could not be marked completed in the cloud.');
      return;
    }
    // The API may have completed checkout just before connectivity dropped; retry later is safe.
  }
  const database = await initializeLocalDatabase();
  const result = await database.execute(
    `UPDATE orders SET status='completed',last_actor_user_id=?,updated_at=?
     WHERE organization_id=? AND branch_id=? AND device_id=? AND id=?
       AND status='finalized' AND payment_status='paid'`,
    [grant.userId, now(), grant.organizationId, grant.branchId, getPairedDeviceId(), orderId],
  );
  if (result.rowsAffected !== 1) {
    const completed = await database.select<{ id: string }[]>(
      `SELECT id FROM orders WHERE organization_id=? AND branch_id=? AND device_id=?
       AND id=? AND status='completed' AND payment_status='paid'`,
      [grant.organizationId, grant.branchId, getPairedDeviceId(), orderId],
    );
    if (!completed.length) throw new Error('Only a paid order on this POS can be completed.');
  }
}

export async function voidOrder(grant: OfflineGrant, orderId: string, reason = '') {
  assertPermission(grant, 'pos.order.void');
  const trimmedReason = reason.trim().slice(0, 500);
  if (!trimmedReason) throw new Error('A void / refund reason is required.');
  const database = await initializeLocalDatabase();
  const orders = await database.select<{ id: string }[]>(
    `SELECT id FROM orders WHERE organization_id=? AND branch_id=? AND device_id=? AND id=? AND status IN ('finalized','completed') AND payment_status='paid'`,
    [grant.organizationId, grant.branchId, getPairedDeviceId(), orderId],
  );
  if (!orders.length)
    throw new Error('Only a paid, finalized or completed order on this POS can be voided.');
  const payments = await database.select<{ id: string; amount_minor: number; method: string }[]>(
    `SELECT id,amount_minor,method FROM order_payments WHERE organization_id=? AND order_id=? AND status='paid' ORDER BY id`,
    [grant.organizationId, orderId],
  );
  if (!payments.length) throw new Error('The order has no refundable payment records.');
  const at = now();
  const auditId = id();
  await database.execute(
    `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
     VALUES(?,?,?,'order.voided','order',?,?,?,?,?)`,
    [auditId, grant.organizationId, grant.userId, orderId, trimmedReason, at, at, at],
  );
  try {
    await database.execute(
      'INSERT INTO order_void_requests(id,organization_id,order_id,user_id,refunds_json,created_at) VALUES(?,?,?,?,?,?)',
      [
        id(),
        grant.organizationId,
        orderId,
        grant.userId,
        JSON.stringify(
          payments.map((payment) => ({
            id: id(),
            paymentId: payment.id,
            amountMinor: payment.amount_minor,
            method: payment.method,
          })),
        ),
        at,
      ],
    );
  } catch (error) {
    await database.execute('DELETE FROM audit_logs WHERE id=?', [auditId]).catch(() => undefined);
    if (error instanceof Error && error.message.includes('ORDER_NOT_VOIDABLE'))
      throw new Error('This order is no longer eligible for a void.');
    throw error;
  }
}

export async function voidCloudOrder(
  grant: OfflineGrant,
  accessToken: string,
  orderId: string,
  reason: string,
) {
  assertPermission(grant, 'pos.order.void');
  const trimmedReason = reason.trim().slice(0, 500);
  if (!trimmedReason) throw new Error('A void / refund reason is required.');
  const response = await fetch(`${apiUrl}/api/pos/orders/${encodeURIComponent(orderId)}/void`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ branchId: grant.branchId, reason: trimmedReason }),
  });
  const body = (await response.json().catch(() => null)) as {
    alreadyVoided?: boolean;
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(body?.error?.message ?? 'Order could not be voided in the cloud.');
  }
  return body;
}

export function calculateDraftTotals(input: DraftInput) {
  return calculatePosTotals(input.lines, input.discountMinor, input.deliveryFeeMinor);
}

export function customerFromDraft(input: {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
}): PosCustomer {
  return input;
}
