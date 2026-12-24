import { initializeLocalDatabase } from '../database';
import { createRecordId } from './runtime-id';
import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';

const id = createRecordId,
  now = () => new Date().toISOString();
function authorize(grant: OfflineGrant, permission: string) {
  if (!grant.permissions.includes(permission)) throw new Error(`Missing ${permission} permission.`);
  if (!grant.branchId || !grant.branches.some((x) => x.id === grant.branchId))
    throw new Error('No authorized branch is assigned to this session.');
}
function minor(value: string) {
  if (!value.trim()) return 0n;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) throw new Error('Enter a valid PKR amount with up to two decimals.');
  return BigInt(m[1]!) * 100n + BigInt(((m[2] ?? '') + '00').slice(0, 2));
}
function safe(value: bigint) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Amount exceeds supported local integer range.');
  return Number(value);
}
export interface Supplier {
  id: string;
  code: string;
  name: string;
  category: string | null;
  contact_person: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  tax_registration: string | null;
  notes: string | null;
  payment_terms_days: number;
  status: string;
}
export interface PurchaseLocation {
  id: string;
  name: string;
  location_type: string;
  branch_id: string | null;
}
export async function loadPurchasing(grant: OfflineGrant, selectedLocationId?: string) {
  authorize(grant, 'purchases.view');
  const db = await initializeLocalDatabase();
  const owner = grant.permissions.includes('purchases.warehouse') ? 1 : 0;
  const locations = await db.select<PurchaseLocation[]>(
    `SELECT id,name,location_type,branch_id FROM stock_locations WHERE organization_id=? AND status='active' AND (branch_id=? OR (?=1 AND location_type='warehouse')) ORDER BY location_type,name`,
    [grant.organizationId, grant.branchId, owner],
  );
  const suppliers = await db.select<Supplier[]>(
    'SELECT id,code,name,category,contact_person,phone,email,address,tax_registration,notes,payment_terms_days,status FROM suppliers WHERE organization_id=? ORDER BY name',
    [grant.organizationId],
  );
  const selectedLocation = locations.some((l) => l.id === selectedLocationId)
    ? selectedLocationId
    : (locations.find((l) => l.branch_id === grant.branchId)?.id ?? locations[0]?.id ?? '');
  const ingredients = await db.select<
    {
      id: string;
      code: string;
      name: string;
      base_unit_id: string;
      base_unit_name: string;
      purchase_unit_id: string | null;
      purchase_unit_name: string | null;
      conversion_factor_scaled: number | null;
      average_cost_scaled: number;
    }[]
  >(
    `SELECT i.id,i.code,i.name,i.base_unit_id,bu.name base_unit_name,i.purchase_unit_id,pu.name purchase_unit_name,uc.factor_scaled conversion_factor_scaled,COALESCE(c.average_cost_scaled,0) average_cost_scaled FROM ingredients i JOIN units bu ON bu.organization_id=i.organization_id AND bu.id=i.base_unit_id LEFT JOIN units pu ON pu.organization_id=i.organization_id AND pu.id=i.purchase_unit_id LEFT JOIN unit_conversions uc ON uc.organization_id=i.organization_id AND uc.from_unit_id=i.purchase_unit_id AND uc.to_unit_id=i.base_unit_id LEFT JOIN inventory_costs c ON c.organization_id=i.organization_id AND c.location_id=? AND c.ingredient_id=i.id WHERE i.organization_id=? AND i.is_active=1 ORDER BY i.name`,
    [selectedLocation, grant.organizationId],
  );
  const orders = await db.select<Record<string, unknown>[]>(
    `SELECT po.id,po.order_number,po.status,po.ordered_at,po.expected_at,po.destination_location_id,l.name location_name,s.name supplier_name FROM purchase_orders po JOIN stock_locations l ON l.id=po.destination_location_id JOIN suppliers s ON s.id=po.supplier_id WHERE po.organization_id=? AND (l.branch_id=? OR (?=1 AND l.location_type='warehouse')) ORDER BY po.ordered_at DESC LIMIT 100`,
    [grant.organizationId, grant.branchId, owner],
  );
  const invoices = await db.select<Record<string, unknown>[]>(
    `SELECT pi.id,pi.supplier_id,pi.destination_location_id,pi.invoice_number,pi.total_minor,pi.status,pi.invoiced_at,s.name supplier_name,l.name location_name,COALESCE((SELECT SUM(sp.amount_minor) FROM supplier_payments sp WHERE sp.purchase_invoice_id=pi.id),0) paid_minor,COALESCE((SELECT SUM(sr.credit_minor) FROM supplier_returns sr WHERE sr.purchase_invoice_id=pi.id),0) credit_minor FROM purchase_invoices pi JOIN suppliers s ON s.id=pi.supplier_id JOIN stock_locations l ON l.id=pi.destination_location_id WHERE pi.organization_id=? AND (l.branch_id=? OR (?=1 AND l.location_type='warehouse')) ORDER BY pi.invoiced_at DESC LIMIT 100`,
    [grant.organizationId, grant.branchId, owner],
  );
  const payments = await db.select<Record<string, unknown>[]>(
    `SELECT sp.id,sp.amount_minor,sp.method,sp.paid_at,sp.reference,s.name supplier_name,pi.invoice_number FROM supplier_payments sp JOIN suppliers s ON s.id=sp.supplier_id LEFT JOIN purchase_invoices pi ON pi.id=sp.purchase_invoice_id WHERE sp.organization_id=? ORDER BY sp.paid_at DESC LIMIT 100`,
    [grant.organizationId],
  );
  const pending = await db.select<{ n: number }[]>(
    `SELECT COUNT(*) n FROM sync_outbox WHERE organization_id=? AND device_id=? AND synced_at IS NULL`,
    [grant.organizationId, grant.deviceId],
  );
  return {
    locations,
    suppliers,
    ingredients,
    orders,
    invoices,
    payments,
    pending: pending[0]?.n ?? 0,
  };
}

async function verifyUnits(
  grant: OfflineGrant,
  db: Awaited<ReturnType<typeof initializeLocalDatabase>>,
  items: Array<{
    ingredientId: string;
    purchaseUnitId: string | null;
    conversionFactorScaled: number;
  }>,
) {
  for (const item of items) {
    const rows = await db.select<{ base_unit_id: string; purchase_unit_id: string | null }[]>(
      'SELECT base_unit_id,purchase_unit_id FROM ingredients WHERE organization_id=? AND id=? AND is_active=1',
      [grant.organizationId, item.ingredientId],
    );
    const ingredient = rows[0];
    if (!ingredient) throw new Error('Ingredient is not active in this organization.');
    const purchaseUnit =
      item.purchaseUnitId ?? ingredient.purchase_unit_id ?? ingredient.base_unit_id;
    if (purchaseUnit === ingredient.base_unit_id) {
      if (item.conversionFactorScaled !== 1_000_000)
        throw new Error('Base unit conversion must be exactly one.');
      continue;
    }
    if (purchaseUnit !== ingredient.purchase_unit_id)
      throw new Error('Purchase unit does not match ingredient setup.');
    const conversions = await db.select<{ factor_scaled: number }[]>(
      'SELECT factor_scaled FROM unit_conversions WHERE organization_id=? AND from_unit_id=? AND to_unit_id=?',
      [grant.organizationId, purchaseUnit, ingredient.base_unit_id],
    );
    if (!conversions.length || conversions[0]!.factor_scaled !== item.conversionFactorScaled)
      throw new Error('Purchase unit conversion is missing or outdated.');
  }
}

export async function saveSupplier(
  grant: OfflineGrant,
  input: Omit<Supplier, 'status'> & { status?: string },
) {
  authorize(grant, input.id ? 'suppliers.update' : 'suppliers.create');
  const name = input.name.trim(),
    code = input.code.trim().toUpperCase();
  if (!name || !code) throw new Error('Supplier name and code are required.');
  const db = await initializeLocalDatabase(),
    at = now(),
    supplierId = input.id || id();
  await db.execute(
    'INSERT INTO supplier_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        supplierId,
        eventId: id(),
        code,
        name,
        category: input.category,
        contactPerson: input.contact_person,
        phone: input.phone,
        email: input.email,
        address: input.address,
        taxRegistration: input.tax_registration,
        notes: input.notes,
        paymentTermsDays: input.payment_terms_days,
        status: input.status ?? 'active',
      }),
      at,
    ],
  );
}
export async function savePurchaseOrder(
  grant: OfflineGrant,
  input: {
    supplierId: string;
    locationId: string;
    expectedAt: string;
    notes: string;
    items: Array<{
      ingredientId: string;
      purchaseQuantity: string;
      conversionFactorScaled: number;
      purchaseUnitId: string | null;
      unitCost: string;
    }>;
  },
) {
  authorize(grant, 'purchases.create');
  const db = await initializeLocalDatabase(),
    at = now(),
    orderId = id();
  await verifyUnits(grant, db, input.items);
  const items = input.items.map((x) => {
    const purchaseQty = parseScaledDecimal(x.purchaseQuantity),
      factor = BigInt(x.conversionFactorScaled);
    if (purchaseQty <= 0n || factor <= 0n)
      throw new Error('Purchase quantity and unit conversion must be positive.');
    const quantity = roundHalfUp(purchaseQty * factor, 1_000_000n),
      cost = minor(x.unitCost);
    if (quantity <= 0n) throw new Error('Converted base quantity must be positive.');
    return {
      id: id(),
      ingredientId: x.ingredientId,
      purchaseQuantityScaled: safe(purchaseQty),
      quantityScaled: safe(quantity),
      purchaseUnitId: x.purchaseUnitId,
      conversionFactorScaled: x.conversionFactorScaled,
      unitCostScaled: safe(roundHalfUp(cost * 1_000_000_000_000n, factor)),
    };
  });
  if (new Set(items.map((x) => x.ingredientId)).size !== items.length)
    throw new Error('A purchase order can list each ingredient only once.');
  await db.execute(
    'INSERT INTO purchase_order_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        orderId,
        eventId: id(),
        orderNumber: `PO-${orderId.slice(0, 8).toUpperCase()}`,
        supplierId: input.supplierId,
        locationId: input.locationId,
        expectedAt: input.expectedAt || null,
        notes: input.notes,
        items,
      }),
      at,
    ],
  );
}
export async function approvePurchaseOrder(grant: OfflineGrant, orderId: string) {
  authorize(grant, 'purchases.approve');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO purchase_approval_requests(id,organization_id,order_id,user_id,device_id,created_at) VALUES(?,?,?,?,?,?)',
    [id(), grant.organizationId, orderId, grant.userId, grant.deviceId, now()],
  );
}

export async function receivePurchase(
  grant: OfflineGrant,
  input: {
    supplierId: string;
    locationId: string;
    purchaseOrderId: string | null;
    invoiceNumber: string;
    invoicedAt: string;
    invoiceDiscount: string;
    tax: string;
    charges: string;
    items: Array<{
      ingredientId: string;
      purchaseQuantity: string;
      conversionFactorScaled: number;
      purchaseUnitId: string | null;
      unitPrice: string;
      lineDiscount: string;
    }>;
  },
) {
  authorize(grant, 'purchases.receive');
  const db = await initializeLocalDatabase();
  const location = await db.select<
    { id: string; branch_id: string | null; location_type: string }[]
  >(
    `SELECT id,branch_id,location_type FROM stock_locations WHERE organization_id=? AND id=? AND status='active'`,
    [grant.organizationId, input.locationId],
  );
  const target = location[0];
  if (
    !target ||
    (target.branch_id !== grant.branchId &&
      !(target.location_type === 'warehouse' && grant.permissions.includes('purchases.warehouse')))
  )
    throw new Error('You cannot receive stock at that location.');
  await verifyUnits(grant, db, input.items);
  const items = input.items.map((x) => {
    const purchaseQty = parseScaledDecimal(x.purchaseQuantity),
      factor = BigInt(x.conversionFactorScaled);
    if (purchaseQty <= 0n || factor <= 0n)
      throw new Error('Received quantity and conversion must be positive.');
    const quantity = roundHalfUp(purchaseQty * factor, 1_000_000n),
      gross = roundHalfUp(purchaseQty * minor(x.unitPrice), 1_000_000n),
      discount = minor(x.lineDiscount);
    if (quantity <= 0n || discount > gross)
      throw new Error('Line discount cannot exceed the line amount.');
    return {
      id: id(),
      movementId: id(),
      ingredientId: x.ingredientId,
      purchaseQuantityScaled: safe(purchaseQty),
      quantityScaled: safe(quantity),
      purchaseUnitId: x.purchaseUnitId,
      conversionFactorScaled: x.conversionFactorScaled,
      purchaseUnitPriceMinor: safe(minor(x.unitPrice)),
      lineDiscountMinor: safe(discount),
      netLineMinor: safe(gross - discount),
      netMinor: gross - discount,
    };
  });
  if (!items.length || new Set(items.map((x) => x.ingredientId)).size !== items.length)
    throw new Error('Add at least one line and list each ingredient once.');
  const net = items.reduce((s, x) => s + x.netMinor, 0n),
    invoiceDiscount = minor(input.invoiceDiscount),
    tax = minor(input.tax),
    charges = minor(input.charges);
  if (invoiceDiscount > net) throw new Error('Invoice discount cannot exceed the line subtotal.');
  const total = net - invoiceDiscount + tax + charges;
  if (total < 0n) throw new Error('Invoice total is invalid.');
  let allocated = 0n;
  const payloadItems = items.map((x, index) => {
    let landed: bigint;
    if (index === items.length - 1) landed = total - allocated;
    else {
      landed =
        net === 0n ? 0n : roundHalfUp(x.netMinor * (net - invoiceDiscount + tax + charges), net);
      allocated += landed;
    }
    const unitCost = roundHalfUp(landed * 1_000_000_000_000n, BigInt(x.quantityScaled));
    return {
      id: x.id,
      movementId: x.movementId,
      ingredientId: x.ingredientId,
      purchaseQuantityScaled: x.purchaseQuantityScaled,
      quantityScaled: x.quantityScaled,
      purchaseUnitId: x.purchaseUnitId,
      conversionFactorScaled: x.conversionFactorScaled,
      purchaseUnitPriceMinor: x.purchaseUnitPriceMinor,
      lineDiscountMinor: x.lineDiscountMinor,
      netLineMinor: x.netLineMinor,
      unitCostScaled: safe(unitCost),
      lineTotalMinor: safe(landed),
    };
  });
  const invoiceId = id(),
    at = now();
  await db.execute(
    'INSERT INTO purchase_write_requests(id,organization_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        invoiceId,
        eventId: id(),
        supplierId: input.supplierId,
        locationId: input.locationId,
        purchaseOrderId: input.purchaseOrderId,
        invoiceNumber: input.invoiceNumber.trim(),
        invoicedAt: input.invoicedAt || at,
        totalMinor: safe(total),
        discountMinor: safe(invoiceDiscount),
        taxMinor: safe(tax),
        chargesMinor: safe(charges),
        items: payloadItems,
      }),
      at,
    ],
  );
  return invoiceId;
}

export async function paySupplier(
  grant: OfflineGrant,
  input: {
    supplierId: string;
    invoiceId: string | null;
    amount: string;
    method: string;
    paidAt: string;
    reference: string;
    notes: string;
  },
) {
  authorize(grant, 'purchases.payment.create');
  const amount = safe(minor(input.amount));
  const db = await initializeLocalDatabase(),
    paymentId = id(),
    at = now();
  await db.execute(
    'INSERT INTO supplier_payment_write_requests(id,organization_id,supplier_id,invoice_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      input.supplierId,
      input.invoiceId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        paymentId,
        eventId: id(),
        amountMinor: amount,
        method: input.method,
        paidAt: input.paidAt || at,
        reference: input.reference,
        notes: input.notes,
      }),
      at,
    ],
  );
}

export async function returnSupplierGoods(
  grant: OfflineGrant,
  input: {
    supplierId: string;
    invoiceId: string;
    locationId: string;
    reason: string;
    notes: string;
    items: Array<{ invoiceItemId: string; ingredientId: string; quantity: string }>;
  },
) {
  authorize(grant, 'purchases.return.create');
  const db = await initializeLocalDatabase();
  if (!input.items.length) throw new Error('Select at least one item to return.');
  if (new Set(input.items.map((x) => x.ingredientId)).size !== input.items.length)
    throw new Error('Each ingredient may be returned once per return.');
  let credit = 0n;
  const items = [];
  for (const line of input.items) {
    const q = parseScaledDecimal(line.quantity);
    if (q <= 0n) throw new Error('Return quantities must be positive.');
    const source = await db.select<
      {
        ingredient_id: string;
        unit_cost_scaled: number;
        purchase_unit_id: string | null;
        purchase_quantity_scaled: number;
        conversion_factor_scaled: number;
        quantity_scaled: number;
        return_qty: number;
      }[]
    >(
      `SELECT pii.ingredient_id,pii.unit_cost_scaled,pii.purchase_unit_id,pii.purchase_quantity_scaled,pii.conversion_factor_scaled,pii.quantity_scaled,COALESCE((SELECT SUM(quantity_scaled) FROM supplier_return_items WHERE purchase_invoice_item_id=pii.id),0) return_qty FROM purchase_invoice_items pii WHERE pii.organization_id=? AND pii.purchase_invoice_id=? AND pii.id=?`,
      [grant.organizationId, input.invoiceId, line.invoiceItemId],
    );
    const row = source[0];
    if (!row || row.ingredient_id !== line.ingredientId)
      throw new Error('Return item does not belong to the selected invoice.');
    const qn = safe(q);
    if (qn > row.quantity_scaled - row.return_qty)
      throw new Error('Return exceeds unreturned received quantity.');
    const bal = await db.select<{ quantity_scaled: number }[]>(
      `SELECT quantity_scaled FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?`,
      [grant.organizationId, input.locationId, line.ingredientId],
    );
    if (qn > (bal[0]?.quantity_scaled ?? 0)) throw new Error('Return exceeds available stock.');
    const thisCredit = roundHalfUp(q * BigInt(row.unit_cost_scaled), 1_000_000_000_000n);
    credit += thisCredit;
    items.push({
      id: id(),
      movementId: id(),
      invoiceItemId: line.invoiceItemId,
      ingredientId: line.ingredientId,
      quantityScaled: qn,
      sourceUnitCostScaled: row.unit_cost_scaled,
      purchaseUnitId: row.purchase_unit_id,
      purchaseQuantityScaled: safe(
        roundHalfUp(q * BigInt(row.purchase_quantity_scaled), BigInt(row.quantity_scaled)),
      ),
      creditMinor: safe(thisCredit),
    });
  }
  const returnId = id(),
    at = now();
  await db.execute(
    'INSERT INTO supplier_return_write_requests(id,organization_id,supplier_id,location_id,user_id,device_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      input.supplierId,
      input.locationId,
      grant.userId,
      grant.deviceId,
      JSON.stringify({
        returnId,
        eventId: id(),
        invoiceId: input.invoiceId,
        returnNumber: `RET-${returnId.slice(0, 8).toUpperCase()}`,
        reason: input.reason,
        notes: input.notes,
        creditMinor: safe(credit),
        items,
      }),
      at,
    ],
  );
}
