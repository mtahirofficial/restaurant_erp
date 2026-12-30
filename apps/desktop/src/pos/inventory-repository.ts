import { initializeLocalDatabase } from '../database';
import { getPairedDeviceId } from '../device-config';
import { createRecordId } from './runtime-id';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  parseUnitConversionFactor,
  roundHalfUp,
} from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';

const id = createRecordId;
const now = () => new Date().toISOString();
// The UI accepts rupees. Inventory costs are stored as decimal paisa per base unit.
function rupeesToPaisa(text: string): string {
  const scaled = parseScaledDecimal(text.trim() || '0', 100_000_000n);
  if (scaled < 0n) throw new Error('Unit cost cannot be negative.');
  return formatScaledDecimal(scaled, 1_000_000n);
}
function authorize(grant: OfflineGrant, permission: string) {
  if (!grant.permissions.includes(permission)) throw new Error(`Missing ${permission} permission.`);
  if (!grant.branchId || !grant.branches.some((branch) => branch.id === grant.branchId))
    throw new Error('No authorized branch is assigned to this session.');
}
function quantity(text: string) {
  const value = parseScaledDecimal(text);
  if (value <= 0n) throw new Error('Quantity must be greater than zero.');
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Quantity exceeds the local storage range.');
  return Number(value);
}
export interface InventoryLocation {
  id: string;
  name: string;
  branch_id: string | null;
  location_type: string;
}
export interface IngredientRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  base_unit_id: string;
  unit_code: string;
  unit_name: string;
  minimum_stock_scaled: number;
  reorder_level_scaled: number;
  is_active: number;
  purchase_unit_id: string | null;
  quantity_scaled: number;
  average_cost_scaled: number;
  inventory_value_minor: number;
  location_id: string;
  location_name: string;
}

export async function loadInventory(
  grant: OfflineGrant,
  locationId?: string,
  accessToken: string | null = null,
) {
  authorize(grant, 'inventory.view');
  if (navigator.onLine && accessToken) {
    const url = new URL(
      `${import.meta.env.VITE_API_URL ?? 'http://localhost:4000'}/api/pos/inventory`,
    );
    if (locationId) url.searchParams.set('locationId', locationId);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}` },
    }).catch(() => null);
    if (response) {
      const body = (await response.json().catch(() => null)) as
        | (Omit<Awaited<ReturnType<typeof loadInventoryLocal>>, 'dataSource'> & {
            dataSource: 'cloud';
          })
        | { error?: { message?: string } }
        | null;
      if (!response.ok)
        throw new Error(
          body && 'error' in body
            ? (body.error?.message ?? 'Cloud inventory could not be loaded.')
            : 'Cloud inventory could not be loaded.',
        );
      if (!body || !('dataSource' in body) || body.dataSource !== 'cloud')
        throw new Error('Cloud inventory response was incomplete.');
      return body;
    }
  }
  return loadInventoryLocal(grant, locationId);
}

async function loadInventoryLocal(grant: OfflineGrant, locationId?: string) {
  const db = await initializeLocalDatabase();
  const locations = await db.select<InventoryLocation[]>(
    `SELECT id,name,branch_id,location_type FROM stock_locations WHERE organization_id=? AND status='active'
      AND (branch_id=? OR (?=1 AND location_type='warehouse')) ORDER BY location_type,name`,
    [
      grant.organizationId,
      grant.branchId,
      grant.roles.some((r) => r.toLowerCase() === 'owner') ? 1 : 0,
    ],
  );
  const authorized = locations.filter((location) =>
    location.branch_id
      ? grant.branches.some((branch) => branch.id === location.branch_id)
      : grant.roles.some((r) => r.toLowerCase() === 'owner'),
  );
  const selected = authorized.some((location) => location.id === locationId)
    ? locationId
    : authorized[0]?.id;
  if (!selected) throw new Error('No authorized active stock location is available offline.');
  const ingredients = await db.select<IngredientRow[]>(
    `SELECT i.id,i.code,i.name,i.description,i.base_unit_id,u.code unit_code,u.name unit_name,
      i.minimum_stock_scaled,i.reorder_level_scaled,i.is_active,i.purchase_unit_id,
      COALESCE(b.quantity_scaled,0) quantity_scaled,COALESCE(c.average_cost_scaled,0) average_cost_scaled,
      COALESCE(c.inventory_value_minor,0) inventory_value_minor,l.id location_id,l.name location_name
     FROM ingredients i JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
     JOIN stock_locations l ON l.organization_id=i.organization_id AND l.id=?
     LEFT JOIN inventory_balances b ON b.organization_id=i.organization_id AND b.location_id=l.id AND b.ingredient_id=i.id
     LEFT JOIN inventory_costs c ON c.organization_id=i.organization_id AND c.location_id=l.id AND c.ingredient_id=i.id
     WHERE i.organization_id=? ORDER BY i.name`,
    [selected, grant.organizationId],
  );
  const movements = await db.select<Record<string, unknown>[]>(
    `SELECT m.id,m.ingredient_id,i.name ingredient_name,m.quantity_delta_scaled,m.unit_cost_scaled,m.source_type,m.source_id,m.occurred_at
     FROM stock_movements m JOIN ingredients i ON i.organization_id=m.organization_id AND i.id=m.ingredient_id
     WHERE m.organization_id=? AND m.location_id=? ORDER BY m.occurred_at DESC LIMIT 30`,
    [grant.organizationId, selected],
  );
  const purchases = await db.select<Record<string, unknown>[]>(
    `SELECT pi.id,pi.invoice_number,pi.invoiced_at,pi.status FROM purchase_invoices pi WHERE pi.organization_id=? AND pi.destination_location_id=? ORDER BY pi.invoiced_at DESC LIMIT 10`,
    [grant.organizationId, selected],
  );
  const wastage = await db.select<Record<string, unknown>[]>(
    `SELECT w.id,w.wastage_number,w.reason,w.created_at FROM stock_wastage w WHERE w.organization_id=? AND w.location_id=? ORDER BY w.created_at DESC LIMIT 10`,
    [grant.organizationId, selected],
  );
  const adjustments = await db.select<Record<string, unknown>[]>(
    `SELECT a.id,a.adjustment_number,a.reason,a.created_at FROM stock_adjustments a WHERE a.organization_id=? AND a.location_id=? ORDER BY a.created_at DESC LIMIT 10`,
    [grant.organizationId, selected],
  );
  const units = await db.select<{ id: string; code: string; name: string; dimension: string }[]>(
    'SELECT id,code,name,dimension FROM units WHERE organization_id=? ORDER BY name',
    [grant.organizationId],
  );
  return {
    dataSource: 'offline' as const,
    locations: authorized,
    locationId: selected,
    ingredients,
    movements,
    purchases,
    wastage,
    adjustments,
    units,
  };
}

export async function saveIngredient(
  grant: OfflineGrant,
  input: {
    id?: string;
    code: string;
    name: string;
    description: string;
    unitId: string;
    purchaseUnitId: string;
    minimum: string;
    reorder: string;
  },
) {
  authorize(grant, input.id ? 'ingredients.update' : 'ingredients.create');
  const code = input.code.trim().toUpperCase(),
    name = input.name.trim();
  if (!code || !name || code.length > 64 || name.length > 191)
    throw new Error('Enter an ingredient code and name.');
  const min = input.minimum.trim() ? parseScaledDecimal(input.minimum) : 0n;
  const reorder = input.reorder.trim() ? parseScaledDecimal(input.reorder) : 0n;
  if (
    min < 0n ||
    reorder < min ||
    min > BigInt(Number.MAX_SAFE_INTEGER) ||
    reorder > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error('Reorder level must be at least the nonnegative minimum stock level.');
  const db = await initializeLocalDatabase(),
    at = now(),
    ingredientId = input.id ?? id();
  const units = await db.select<{ id: string }[]>(
    'SELECT id FROM units WHERE organization_id=? AND id IN (?,?)',
    [grant.organizationId, input.unitId, input.purchaseUnitId || input.unitId],
  );
  if (units.length !== (input.purchaseUnitId && input.purchaseUnitId !== input.unitId ? 2 : 1))
    throw new Error('Select valid units from this organization.');
  if (input.id) {
    const current = await db.select<{ base_unit_id: string }[]>(
      `SELECT base_unit_id FROM ingredients WHERE organization_id=? AND id=?`,
      [grant.organizationId, ingredientId],
    );
    if (!current.length) throw new Error('Ingredient does not exist in this organization.');
    if (current[0]!.base_unit_id !== input.unitId) {
      const balance = await db.select<{ quantity_scaled: number }[]>(
        `SELECT COALESCE(SUM(quantity_scaled),0) quantity_scaled FROM inventory_balances WHERE organization_id=? AND ingredient_id=?`,
        [grant.organizationId, ingredientId],
      );
      if ((balance[0]?.quantity_scaled ?? 0) !== 0)
        throw new Error('Base unit cannot change while this ingredient has stock.');
    }
    await db.execute(
      "UPDATE ingredients SET code=?,name=?,description=?,base_unit_id=?,purchase_unit_id=?,minimum_stock_scaled=?,reorder_level_scaled=?,updated_at=?,last_changed_by=?,last_changed_device_id=?,last_changed_operation='updated' WHERE organization_id=? AND id=?",
      [
        code,
        name,
        input.description.trim() || null,
        input.unitId,
        input.purchaseUnitId || input.unitId,
        Number(min),
        Number(reorder),
        at,
        grant.userId,
        getPairedDeviceId(),
        grant.organizationId,
        ingredientId,
      ],
    );
  } else {
    await db.execute(
      'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,is_active,created_at,updated_at,description,minimum_stock_scaled,reorder_level_scaled,purchase_unit_id,last_changed_by,last_changed_device_id,last_changed_operation) VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?,?)',
      [
        ingredientId,
        grant.organizationId,
        code,
        name,
        input.unitId,
        at,
        at,
        input.description.trim() || null,
        Number(min),
        Number(reorder),
        input.purchaseUnitId || input.unitId,
        grant.userId,
        getPairedDeviceId(),
        'created',
      ],
    );
  }
  return ingredientId;
}

export async function createStockIngredient(
  grant: OfflineGrant,
  input: { name: string; code: string; unitId: string; standardUnit?: string },
  accessToken: string | null,
) {
  authorize(grant, 'ingredients.create');
  if (navigator.onLine && accessToken) {
    const response = await fetch(
      `${import.meta.env.VITE_API_URL ?? 'http://localhost:4000'}/api/pos/inventory/ingredients`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    const body = (await response.json().catch(() => null)) as {
      ingredient?: { id: string; unitId: string };
      error?: { message?: string };
    } | null;
    if (!response.ok || !body?.ingredient?.id)
      throw new Error(body?.error?.message ?? 'Ingredient could not be saved online.');
    return body.ingredient;
  }
  if (!input.unitId) throw new Error('Select an existing unit while offline.');
  const id = await saveIngredient(grant, {
    ...input,
    description: '',
    purchaseUnitId: '',
    minimum: '',
    reorder: '',
  });
  return { id, unitId: input.unitId };
}

export async function saveUnitConversion(
  grant: OfflineGrant,
  fromUnitId: string,
  toUnitId: string,
  factorText: string,
) {
  authorize(grant, 'ingredients.update');
  if (fromUnitId === toUnitId) throw new Error('Choose different units for a conversion.');
  const factor = parseUnitConversionFactor(factorText),
    db = await initializeLocalDatabase();
  const units = await db.select<{ id: string; dimension: string }[]>(
    'SELECT id,dimension FROM units WHERE organization_id=? AND id IN (?,?)',
    [grant.organizationId, fromUnitId, toUnitId],
  );
  if (units.length !== 2 || units[0]!.dimension !== units[1]!.dimension)
    throw new Error('Conversions require units in the same physical dimension.');
  const reverse = roundHalfUp(1_000_000_000_000n, factor);
  if (factor > BigInt(Number.MAX_SAFE_INTEGER) || reverse > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Conversion factor exceeds the supported local precision.');
  const at = now();
  const requestId = id();
  await db.execute(
    'INSERT INTO unit_conversion_write_requests(id,payload_json,created_at) VALUES(?,?,?)',
    [
      requestId,
      JSON.stringify({
        id: id(),
        reverseId: id(),
        outboxId: requestId,
        organizationId: grant.organizationId,
        deviceId: getPairedDeviceId(),
        actorUserId: grant.userId,
        fromUnitId,
        toUnitId,
        factorScaled: Number(factor),
        reverseScaled: Number(reverse),
        factorText: formatScaledDecimal(factor),
        reverseText: formatScaledDecimal(reverse),
      }),
      at,
    ],
  );
}

export async function setIngredientActive(
  grant: OfflineGrant,
  ingredientId: string,
  active: boolean,
) {
  authorize(grant, 'ingredients.delete');
  const db = await initializeLocalDatabase();
  const result = await db.execute(
    'UPDATE ingredients SET is_active=?,updated_at=?,last_changed_by=?,last_changed_device_id=?,last_changed_operation=? WHERE organization_id=? AND id=?',
    [
      active ? 1 : 0,
      now(),
      grant.userId,
      getPairedDeviceId(),
      active ? 'activated' : 'deactivated',
      grant.organizationId,
      ingredientId,
    ],
  );
  if (result.rowsAffected !== 1) throw new Error('Ingredient is unavailable in this organization.');
}

export async function recordInventoryOperation(
  grant: OfflineGrant,
  input: {
    locationId: string;
    ingredientId: string;
    quantity: string;
    type: 'adjustment' | 'wastage';
    direction?: 'increase' | 'decrease';
    unitCost?: string;
    reason: string;
    notes: string;
  },
  accessToken: string | null = null,
) {
  authorize(grant, input.type === 'adjustment' ? 'stock.adjust' : 'stock.wastage.create');
  const costPaisa = input.type === 'adjustment' ? rupeesToPaisa(input.unitCost ?? '') : '0';
  if (input.type === 'adjustment' && navigator.onLine && accessToken) {
    let response: Response | null = null;
    try {
      response = await fetch(
        `${import.meta.env.VITE_API_URL ?? 'http://localhost:4000'}/api/pos/inventory/adjustments`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            ingredientId: input.ingredientId,
            quantity: input.quantity.trim(),
            direction: input.direction ?? 'increase',
            unitCostPaisa: costPaisa,
            reason: input.reason.trim(),
            notes: input.notes.trim(),
          }),
        },
      );
    } catch (error) {
      if (!(error instanceof TypeError) || navigator.onLine) throw error;
    }
    if (response) {
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
        adjustment?: unknown;
      } | null;
      if (!response.ok)
        throw new Error(body?.error?.message ?? 'Stock adjustment could not be saved online.');
      if (!body?.adjustment) throw new Error('The cloud did not confirm the stock adjustment.');
      return;
    }
  }
  const db = await initializeLocalDatabase();
  const locations = await db.select<{ id: string }[]>(
    "SELECT id FROM stock_locations WHERE organization_id=? AND id=? AND branch_id=? AND status='active'",
    [grant.organizationId, input.locationId, grant.branchId],
  );
  if (!locations.length) throw new Error('This location is outside the active authorized branch.');
  const q = quantity(input.quantity),
    delta = input.type === 'wastage' || input.direction === 'decrease' ? -q : q;
  const unitCost = input.type === 'wastage' ? null : Number(parseScaledDecimal(costPaisa));
  await db.execute(
    'INSERT INTO inventory_operation_requests(id,organization_id,location_id,user_id,operation,ingredient_id,quantity_delta_scaled,unit_cost_scaled,reason,notes,occurred_at,device_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      id(),
      grant.organizationId,
      input.locationId,
      grant.userId,
      input.type,
      input.ingredientId,
      delta,
      unitCost,
      input.reason.trim(),
      input.notes.trim() || null,
      now(),
      grant.deviceId,
    ],
  );
}

export async function createCount(grant: OfflineGrant, locationId: string) {
  authorize(grant, 'stock.count.create');
  const db = await initializeLocalDatabase();
  const items = await db.select<{ id: string }[]>(
    'SELECT i.id FROM ingredients i WHERE i.organization_id=? AND i.is_active=1 ORDER BY i.name',
    [grant.organizationId],
  );
  const countId = id(),
    at = now();
  await db.execute(
    "INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,created_at,updated_at) SELECT ?,?,?,?, 'draft',?,?,? WHERE EXISTS(SELECT 1 FROM stock_locations WHERE organization_id=? AND id=? AND branch_id=? AND status='active')",
    [
      countId,
      grant.organizationId,
      locationId,
      `CNT-${countId.slice(0, 8)}`,
      at,
      at,
      at,
      grant.organizationId,
      locationId,
      grant.branchId,
    ],
  );
  const count = await db.select<{ id: string }[]>('SELECT id FROM inventory_counts WHERE id=?', [
    countId,
  ]);
  if (!count.length) throw new Error('Location is not authorized.');
  for (const item of items)
    await db.execute(
      'INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity_scaled,counted_quantity_scaled,created_at,updated_at) SELECT ?,?,?,?,COALESCE((SELECT quantity_scaled FROM inventory_balances WHERE organization_id=? AND location_id=? AND ingredient_id=?),0),NULL,?,?',
      [
        id(),
        grant.organizationId,
        countId,
        item.id,
        grant.organizationId,
        locationId,
        item.id,
        at,
        at,
      ],
    );
  return countId;
}
export async function saveCountLine(
  grant: OfflineGrant,
  countId: string,
  ingredientId: string,
  counted: string,
) {
  authorize(grant, 'stock.count.create');
  const db = await initializeLocalDatabase(),
    q = parseScaledDecimal(counted);
  if (q < 0n || q > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Count must be a nonnegative quantity.');
  const result = await db.execute(
    "UPDATE inventory_count_items SET counted_quantity_scaled=?,updated_at=? WHERE organization_id=? AND inventory_count_id=? AND ingredient_id=? AND EXISTS(SELECT 1 FROM inventory_counts c WHERE c.id=inventory_count_id AND c.status='draft' AND c.location_id IN (SELECT id FROM stock_locations WHERE branch_id=?))",
    [Number(q), now(), grant.organizationId, countId, ingredientId, grant.branchId],
  );
  if (result.rowsAffected !== 1)
    throw new Error('Count is no longer editable or outside your branch.');
}
export async function finalizeCount(grant: OfflineGrant, countId: string) {
  authorize(grant, 'stock.count.finalize');
  const db = await initializeLocalDatabase();
  await db.execute(
    'INSERT INTO inventory_count_finalize_requests(id,organization_id,count_id,user_id,occurred_at,device_id) VALUES(?,?,?,?,?,?)',
    [id(), grant.organizationId, countId, grant.userId, now(), grant.deviceId],
  );
}
export function formatQuantity(value: number) {
  return formatScaledDecimal(BigInt(value));
}
