import { createHash } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';

const SENSITIVE_SETTING_KEY = /secret|token|password|private|api_?key|credential|hash|smtp/i;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return new Date(0).toISOString();
}

function isMissingTable(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: string }).code === 'ER_NO_SUCH_TABLE',
  );
}

function isMissingColumn(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: string }).code === 'ER_BAD_FIELD_ERROR',
  );
}

export function isValidConfigVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export interface CloudConfigSnapshot {
  organization: {
    id: string;
    name: string;
    code: string;
    currencyCode: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  };
  branch: {
    id: string;
    code: string;
    name: string;
    timezone: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  };
  systemSettings: Array<{
    id: string;
    settingKey: string;
    value: string;
    createdAt: string;
    updatedAt: string;
  }>;
  branchSettings: Array<{
    id: string;
    branchId: string;
    settingKey: string;
    value: string;
    createdAt: string;
    updatedAt: string;
  }>;
  categories: Array<{
    id: string;
    parentId: string | null;
    name: string;
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
  }>;
  products: Array<{
    id: string;
    categoryId: string | null;
    code: string;
    name: string;
    productType: string;
    kitchenPrintEnabled: boolean;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  variants: Array<{
    id: string;
    productId: string;
    code: string;
    name: string;
    priceMinor: number;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  modifierGroups: Array<{
    id: string;
    name: string;
    minSelect: number;
    maxSelect: number | null;
    isRequired: boolean;
    sortOrder: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  modifiers: Array<{
    id: string;
    modifierGroupId: string;
    name: string;
    priceDeltaMinor: number;
    sortOrder: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  productModifierGroups: Array<{
    id: string;
    productId: string;
    modifierGroupId: string;
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
  }>;
  taxRates: Array<{
    id: string;
    name: string;
    rateBasisPoints: number;
    createdAt: string;
    updatedAt: string;
  }>;
  discountPresets: Array<{
    id: string;
    code: string;
    name: string;
    discountType: 'fixed' | 'percent';
    value: number;
    maxDiscountMinor: number | null;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  tables: Array<{
    id: string;
    branchId: string;
    tableCode: string;
    capacity: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  printerDevices: Array<{
    id: string;
    branchId: string;
    deviceId: string | null;
    name: string;
    connectionType: string;
    address: string;
    printerRole: string;
    paperWidthMm: number;
    isDefault: boolean;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
}

export async function loadCloudConfigSnapshot(
  pool: Pool,
  organizationId: string,
  branchId: string,
): Promise<{ version: string; config: CloudConfigSnapshot }> {
  const [
    [orgRows],
    [branchRows],
    [sysRows],
    [branchSettingRows],
    [categoryRows],
    [variantRows],
    [taxRows],
    [tableRows],
    [printerRows],
  ] = await Promise.all([
    pool.query<RowDataPacket[]>(
      `SELECT id,name,code,currency_code,status,created_at,updated_at
       FROM organizations WHERE id=? LIMIT 1`,
      [organizationId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,code,name,timezone,status,created_at,updated_at
       FROM branches WHERE organization_id=? AND id=? LIMIT 1`,
      [organizationId, branchId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,setting_key,value,created_at,updated_at
       FROM system_settings WHERE organization_id=? ORDER BY setting_key,id`,
      [organizationId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,branch_id,setting_key,value,created_at,updated_at
       FROM branch_settings WHERE organization_id=? AND branch_id=? ORDER BY setting_key,id`,
      [organizationId, branchId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,parent_id,name,sort_order,created_at,updated_at
       FROM product_categories WHERE organization_id=? ORDER BY id`,
      [organizationId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,product_id,code,name,price_minor,is_active,created_at,updated_at
       FROM product_variants WHERE organization_id=? ORDER BY id`,
      [organizationId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,name,rate_basis_points,created_at,updated_at
       FROM tax_rates WHERE organization_id=? ORDER BY id`,
      [organizationId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,branch_id,table_code,capacity,status,created_at,updated_at
       FROM dining_tables WHERE organization_id=? AND branch_id=? ORDER BY id`,
      [organizationId, branchId],
    ),
    pool.query<RowDataPacket[]>(
      `SELECT id,branch_id,device_id,name,connection_type,address,printer_role,paper_width_mm,is_default,status,created_at,updated_at
       FROM printer_devices WHERE organization_id=? AND branch_id=? ORDER BY id`,
      [organizationId, branchId],
    ),
  ]);

  if (!orgRows[0] || !branchRows[0]) {
    throw new Error('Organization or branch scope was not found.');
  }

  let productRows: RowDataPacket[];
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id,category_id,code,name,product_type,kitchen_print_enabled,is_active,created_at,updated_at
       FROM products WHERE organization_id=? ORDER BY id`,
      [organizationId],
    );
    productRows = rows;
  } catch (err) {
    if (!isMissingColumn(err)) throw err;
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id,category_id,code,name,product_type,0 kitchen_print_enabled,is_active,created_at,updated_at
       FROM products WHERE organization_id=? ORDER BY id`,
      [organizationId],
    );
    productRows = rows;
  }

  let modifierGroupRows: RowDataPacket[] = [];
  let modifierRows: RowDataPacket[] = [];
  let productModifierGroupRows: RowDataPacket[] = [];
  try {
    const [[groups], [options], [links]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT id,name,min_select,max_select,is_required,sort_order,status,created_at,updated_at
         FROM modifier_groups WHERE organization_id=? ORDER BY id`,
        [organizationId],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT id,modifier_group_id,name,price_delta_minor,sort_order,status,created_at,updated_at
         FROM modifiers WHERE organization_id=? ORDER BY id`,
        [organizationId],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT id,product_id,modifier_group_id,sort_order,created_at,updated_at
         FROM product_modifier_groups WHERE organization_id=? ORDER BY id`,
        [organizationId],
      ),
    ]);
    modifierGroupRows = groups;
    modifierRows = options;
    productModifierGroupRows = links;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }

  let discountRows: RowDataPacket[] = [];
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id,code,name,discount_type,value,max_discount_minor,is_active,created_at,updated_at
       FROM discount_presets WHERE organization_id=? ORDER BY id`,
      [organizationId],
    );
    discountRows = rows;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }

  const org = orgRows[0];
  const br = branchRows[0];
  const config: CloudConfigSnapshot = {
    organization: {
      id: String(org.id),
      name: String(org.name),
      code: String(org.code),
      currencyCode: String(org.currency_code ?? 'PKR'),
      status: String(org.status ?? 'active'),
      createdAt: iso(org.created_at),
      updatedAt: iso(org.updated_at),
    },
    branch: {
      id: String(br.id),
      code: String(br.code),
      name: String(br.name),
      timezone: String(br.timezone ?? 'Asia/Karachi'),
      status: String(br.status ?? 'active'),
      createdAt: iso(br.created_at),
      updatedAt: iso(br.updated_at),
    },
    systemSettings: sysRows
      .filter((row) => !SENSITIVE_SETTING_KEY.test(String(row.setting_key)))
      .map((row) => ({
        id: String(row.id),
        settingKey: String(row.setting_key),
        value: String(row.value),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
    branchSettings: branchSettingRows
      .filter((row) => !SENSITIVE_SETTING_KEY.test(String(row.setting_key)))
      .map((row) => ({
        id: String(row.id),
        branchId: String(row.branch_id),
        settingKey: String(row.setting_key),
        value: String(row.value),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
      })),
    categories: categoryRows.map((row) => ({
      id: String(row.id),
      parentId: row.parent_id ? String(row.parent_id) : null,
      name: String(row.name),
      sortOrder: Number(row.sort_order ?? 0),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    products: productRows.map((row) => ({
      id: String(row.id),
      categoryId: row.category_id ? String(row.category_id) : null,
      code: String(row.code),
      name: String(row.name),
      productType: String(row.product_type ?? 'prepared'),
      kitchenPrintEnabled: Number(row.kitchen_print_enabled ?? 0) === 1,
      isActive: Number(row.is_active ?? 1) === 1,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    variants: variantRows.map((row) => ({
      id: String(row.id),
      productId: String(row.product_id),
      code: String(row.code),
      name: String(row.name),
      priceMinor: Number(row.price_minor ?? 0),
      isActive: Number(row.is_active ?? 1) === 1,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    modifierGroups: modifierGroupRows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      minSelect: Number(row.min_select ?? 0),
      maxSelect:
        row.max_select === null || row.max_select === undefined ? null : Number(row.max_select),
      isRequired: Number(row.is_required ?? 0) === 1,
      sortOrder: Number(row.sort_order ?? 0),
      status: String(row.status ?? 'active'),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    modifiers: modifierRows.map((row) => ({
      id: String(row.id),
      modifierGroupId: String(row.modifier_group_id),
      name: String(row.name),
      priceDeltaMinor: Number(row.price_delta_minor ?? 0),
      sortOrder: Number(row.sort_order ?? 0),
      status: String(row.status ?? 'active'),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    productModifierGroups: productModifierGroupRows.map((row) => ({
      id: String(row.id),
      productId: String(row.product_id),
      modifierGroupId: String(row.modifier_group_id),
      sortOrder: Number(row.sort_order ?? 0),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    taxRates: taxRows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      rateBasisPoints: Number(row.rate_basis_points ?? 0),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    discountPresets: discountRows.map((row) => ({
      id: String(row.id),
      code: String(row.code),
      name: String(row.name),
      discountType: String(row.discount_type) === 'fixed' ? 'fixed' : 'percent',
      value: Number(row.value ?? 0),
      maxDiscountMinor:
        row.max_discount_minor === null || row.max_discount_minor === undefined
          ? null
          : Number(row.max_discount_minor),
      isActive: Number(row.is_active ?? 1) === 1,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    tables: tableRows.map((row) => ({
      id: String(row.id),
      branchId: String(row.branch_id),
      tableCode: String(row.table_code),
      capacity: Number(row.capacity ?? 1),
      status: String(row.status ?? 'active'),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    printerDevices: printerRows.map((row) => ({
      id: String(row.id),
      branchId: String(row.branch_id),
      deviceId: row.device_id ? String(row.device_id) : null,
      name: String(row.name),
      connectionType: String(row.connection_type ?? 'browser'),
      address: String(row.address ?? ''),
      printerRole: String(row.printer_role ?? 'both'),
      paperWidthMm: Number(row.paper_width_mm ?? 80) === 58 ? 58 : 80,
      isDefault: Number(row.is_default ?? 0) === 1,
      status: String(row.status ?? 'active'),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
  };

  const version = createHash('sha256').update(canonicalJson(config)).digest('hex');
  return { version, config };
}
