import { initializeLocalDatabase } from './database';
import { getPairedDeviceId } from './device-config';

const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';

export interface CloudConfigResponse {
  changed: boolean;
  version: string;
  organization?: {
    id: string;
    name: string;
    code: string;
    currencyCode: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  };
  branch?: {
    id: string;
    code: string;
    name: string;
    timezone: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  };
  systemSettings?: Array<{
    id: string;
    settingKey: string;
    value: string;
    createdAt: string;
    updatedAt: string;
  }>;
  branchSettings?: Array<{
    id: string;
    branchId: string;
    settingKey: string;
    value: string;
    createdAt: string;
    updatedAt: string;
  }>;
  categories?: Array<{
    id: string;
    parentId: string | null;
    name: string;
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
  }>;
  products?: Array<{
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
  variants?: Array<{
    id: string;
    productId: string;
    code: string;
    name: string;
    priceMinor: number;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  modifierGroups?: Array<{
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
  modifiers?: Array<{
    id: string;
    modifierGroupId: string;
    name: string;
    priceDeltaMinor: number;
    sortOrder: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  productModifierGroups?: Array<{
    id: string;
    productId: string;
    modifierGroupId: string;
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
  }>;
  taxRates?: Array<{
    id: string;
    name: string;
    rateBasisPoints: number;
    createdAt: string;
    updatedAt: string;
  }>;
  discountPresets?: Array<{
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
  tables?: Array<{
    id: string;
    branchId: string;
    tableCode: string;
    capacity: number;
    status: string;
    createdAt: string;
    updatedAt: string;
  }>;
  printerDevices?: Array<{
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

function sortCategoriesParentFirst(
  categories: NonNullable<CloudConfigResponse['categories']>,
): NonNullable<CloudConfigResponse['categories']> {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const ordered: NonNullable<CloudConfigResponse['categories']> = [];
  const added = new Set<string>();
  const remaining = new Map(byId);
  for (let pass = 0; pass <= categories.length && remaining.size > 0; pass++) {
    let progressed = false;
    for (const [id, item] of [...remaining.entries()]) {
      if (!item.parentId || added.has(item.parentId) || !byId.has(item.parentId)) {
        ordered.push(item);
        added.add(id);
        remaining.delete(id);
        progressed = true;
      }
    }
    if (!progressed) {
      ordered.push(...remaining.values());
      break;
    }
  }
  return ordered;
}

function isMissingColumnError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /no such column|has no column named/i.test(msg);
}

function isMissingTableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /no such table/i.test(msg);
}

/**
 * Pulls authoritative cloud configuration for this paired device's organization and branch.
 * Uses SHA-256 versioning so unchanged ticks download ~95 bytes only.
 * Never touches orders, order_items, print history, invoices, payments, stock movements, or outbox.
 */
export async function pullCloudConfig(input: {
  organizationId: string;
  branchId: string;
  accessToken: string;
}): Promise<{ updated: boolean; version: string | null }> {
  const deviceId = getPairedDeviceId();
  if (!navigator.onLine || !deviceId || !input.accessToken || !input.branchId) {
    return { updated: false, version: null };
  }
  const db = await initializeLocalDatabase();
  let currentVersion = '';
  try {
    const stateRows = await db.select<{ config_version: string }[]>(
      `SELECT config_version FROM config_sync_state WHERE organization_id=? AND device_id=? LIMIT 1`,
      [input.organizationId, deviceId],
    );
    currentVersion = stateRows[0]?.config_version ?? '';
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  const query = currentVersion ? `?version=${encodeURIComponent(currentVersion)}` : '';
  const response = await fetch(`${apiUrl}/api/sync/config${query}`, {
    credentials: 'include',
    headers: { authorization: `Bearer ${input.accessToken}` },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    throw new Error(body?.error?.message ?? `Configuration sync returned ${response.status}.`);
  }
  const body = (await response.json()) as CloudConfigResponse;
  if (!body || typeof body.version !== 'string' || !body.version) {
    throw new Error('Invalid configuration sync response.');
  }
  if (!body.changed) {
    return { updated: false, version: body.version };
  }
  if (
    !body.organization ||
    body.organization.id !== input.organizationId ||
    !body.branch ||
    body.branch.id !== input.branchId
  ) {
    throw new Error('Configuration response scope did not match the paired device.');
  }

  const orgId = input.organizationId;
  const branchId = input.branchId;
  const at = new Date().toISOString();

  // 1. Organization & branch metadata
  await db.execute(
    `INSERT INTO organizations(id,name,code,currency_code,status,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       name=excluded.name,code=excluded.code,currency_code=excluded.currency_code,
       status=excluded.status,updated_at=excluded.updated_at`,
    [
      body.organization.id,
      body.organization.name,
      body.organization.code,
      body.organization.currencyCode,
      body.organization.status,
      body.organization.createdAt,
      body.organization.updatedAt,
    ],
  );

  await db.execute(
    `INSERT INTO branches(id,organization_id,code,name,timezone,status,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       code=excluded.code,name=excluded.name,timezone=excluded.timezone,
       status=excluded.status,updated_at=excluded.updated_at`,
    [
      body.branch.id,
      orgId,
      body.branch.code,
      body.branch.name,
      body.branch.timezone,
      body.branch.status,
      body.branch.createdAt,
      body.branch.updatedAt,
    ],
  );

  // 2. Organization & branch settings
  for (const row of body.systemSettings ?? []) {
    await db.execute(
      `INSERT INTO system_settings(id,organization_id,setting_key,value,created_at,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(organization_id,setting_key) DO UPDATE SET
         value=excluded.value,updated_at=excluded.updated_at`,
      [row.id, orgId, row.settingKey, row.value, row.createdAt, row.updatedAt],
    );
  }
  for (const row of body.branchSettings ?? []) {
    if (row.branchId !== branchId) continue;
    await db.execute(
      `INSERT INTO branch_settings(id,organization_id,branch_id,setting_key,value,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(branch_id,setting_key) DO UPDATE SET
         value=excluded.value,updated_at=excluded.updated_at`,
      [row.id, orgId, branchId, row.settingKey, row.value, row.createdAt, row.updatedAt],
    );
  }

  // 3. Categories (parent-first so self-referencing FK never fails)
  for (const cat of sortCategoriesParentFirst(body.categories ?? [])) {
    await db.execute(
      `INSERT INTO product_categories(id,organization_id,parent_id,name,sort_order,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         parent_id=excluded.parent_id,name=excluded.name,
         sort_order=excluded.sort_order,updated_at=excluded.updated_at`,
      [cat.id, orgId, cat.parentId, cat.name, cat.sortOrder, cat.createdAt, cat.updatedAt],
    );
  }

  // 4. Products (includes active + inactive + kitchen_print_enabled)
  for (const product of body.products ?? []) {
    try {
      await db.execute(
        `INSERT INTO products(id,organization_id,category_id,code,name,product_type,kitchen_print_enabled,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           category_id=excluded.category_id,code=excluded.code,name=excluded.name,
           product_type=excluded.product_type,kitchen_print_enabled=excluded.kitchen_print_enabled,
           is_active=excluded.is_active,updated_at=excluded.updated_at`,
        [
          product.id,
          orgId,
          product.categoryId,
          product.code,
          product.name,
          product.productType,
          product.kitchenPrintEnabled ? 1 : 0,
          product.isActive ? 1 : 0,
          product.createdAt,
          product.updatedAt,
        ],
      );
    } catch (error) {
      if (!isMissingColumnError(error)) throw error;
      await db.execute(
        `INSERT INTO products(id,organization_id,category_id,code,name,product_type,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           category_id=excluded.category_id,code=excluded.code,name=excluded.name,
           product_type=excluded.product_type,is_active=excluded.is_active,updated_at=excluded.updated_at`,
        [
          product.id,
          orgId,
          product.categoryId,
          product.code,
          product.name,
          product.productType,
          product.isActive ? 1 : 0,
          product.createdAt,
          product.updatedAt,
        ],
      );
    }
  }

  // 5. Product variants (active + inactive)
  for (const variant of body.variants ?? []) {
    await db.execute(
      `INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         product_id=excluded.product_id,code=excluded.code,name=excluded.name,
         price_minor=excluded.price_minor,is_active=excluded.is_active,updated_at=excluded.updated_at`,
      [
        variant.id,
        orgId,
        variant.productId,
        variant.code,
        variant.name,
        variant.priceMinor,
        variant.isActive ? 1 : 0,
        variant.createdAt,
        variant.updatedAt,
      ],
    );
  }

  // 6. Modifiers (groups, options, product assignments)
  try {
    for (const group of body.modifierGroups ?? []) {
      await db.execute(
        `INSERT INTO modifier_groups(id,organization_id,name,min_select,max_select,is_required,sort_order,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,min_select=excluded.min_select,max_select=excluded.max_select,
           is_required=excluded.is_required,sort_order=excluded.sort_order,status=excluded.status,
           updated_at=excluded.updated_at`,
        [
          group.id,
          orgId,
          group.name,
          group.minSelect,
          group.maxSelect,
          group.isRequired ? 1 : 0,
          group.sortOrder,
          group.status,
          group.createdAt,
          group.updatedAt,
        ],
      );
    }
    for (const opt of body.modifiers ?? []) {
      await db.execute(
        `INSERT INTO modifiers(id,organization_id,modifier_group_id,name,price_delta_minor,sort_order,status,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           modifier_group_id=excluded.modifier_group_id,name=excluded.name,
           price_delta_minor=excluded.price_delta_minor,sort_order=excluded.sort_order,
           status=excluded.status,updated_at=excluded.updated_at`,
        [
          opt.id,
          orgId,
          opt.modifierGroupId,
          opt.name,
          opt.priceDeltaMinor,
          opt.sortOrder,
          opt.status,
          opt.createdAt,
          opt.updatedAt,
        ],
      );
    }
    await db.execute('DELETE FROM product_modifier_groups WHERE organization_id=?', [orgId]);
    for (const link of body.productModifierGroups ?? []) {
      await db.execute(
        `INSERT OR REPLACE INTO product_modifier_groups(id,organization_id,product_id,modifier_group_id,sort_order,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?)`,
        [
          link.id,
          orgId,
          link.productId,
          link.modifierGroupId,
          link.sortOrder,
          link.createdAt,
          link.updatedAt,
        ],
      );
    }
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  // 7. Tax rates (upsert + prune removed rates)
  const serverTaxIds = new Set((body.taxRates ?? []).map((t) => t.id));
  for (const tax of body.taxRates ?? []) {
    await db.execute(
      `INSERT INTO tax_rates(id,organization_id,name,rate_basis_points,created_at,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name,rate_basis_points=excluded.rate_basis_points,updated_at=excluded.updated_at`,
      [tax.id, orgId, tax.name, tax.rateBasisPoints, tax.createdAt, tax.updatedAt],
    );
  }
  const existingTaxes = await db.select<{ id: string }[]>(
    'SELECT id FROM tax_rates WHERE organization_id=?',
    [orgId],
  );
  for (const row of existingTaxes) {
    if (!serverTaxIds.has(row.id)) {
      await db
        .execute('DELETE FROM tax_rates WHERE organization_id=? AND id=?', [orgId, row.id])
        .catch(() => undefined);
    }
  }

  // 8. Discount presets (replace exact org set so deactivated/deleted presets disappear cleanly)
  try {
    await db.execute('DELETE FROM discount_presets WHERE organization_id=?', [orgId]);
    for (const preset of body.discountPresets ?? []) {
      await db.execute(
        `INSERT OR REPLACE INTO discount_presets
         (id,organization_id,code,name,discount_type,value,max_discount_minor,is_active,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [
          preset.id,
          orgId,
          preset.code,
          preset.name,
          preset.discountType,
          preset.value,
          preset.maxDiscountMinor,
          preset.isActive ? 1 : 0,
          preset.createdAt,
          preset.updatedAt,
        ],
      );
    }
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  // 9. Dining tables for this branch (soft-deactivate absent tables to preserve order history FKs)
  const serverTableIds = new Set((body.tables ?? []).map((t) => t.id));
  for (const table of body.tables ?? []) {
    if (table.branchId !== branchId) continue;
    await db.execute(
      `INSERT INTO dining_tables(id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         table_code=excluded.table_code,capacity=excluded.capacity,
         status=excluded.status,updated_at=excluded.updated_at`,
      [
        table.id,
        orgId,
        branchId,
        table.tableCode,
        table.capacity,
        table.status,
        table.createdAt,
        table.updatedAt,
      ],
    );
  }
  const existingTables = await db.select<{ id: string }[]>(
    'SELECT id FROM dining_tables WHERE organization_id=? AND branch_id=?',
    [orgId, branchId],
  );
  for (const row of existingTables) {
    if (!serverTableIds.has(row.id)) {
      await db.execute(
        `UPDATE dining_tables SET status='inactive',updated_at=? WHERE organization_id=? AND branch_id=? AND id=?`,
        [at, orgId, branchId, row.id],
      );
    }
  }

  // 10. Branch printers (keep device_id null if owned by another device not stored locally)
  const knownDevices = await db
    .select<{ id: string }[]>('SELECT id FROM devices WHERE organization_id=? AND branch_id=?', [
      orgId,
      branchId,
    ])
    .catch(() => []);
  const knownDeviceIds = new Set(knownDevices.map((d) => d.id));
  for (const printer of body.printerDevices ?? []) {
    if (printer.branchId !== branchId) continue;
    const safeDeviceId =
      printer.deviceId && knownDeviceIds.has(printer.deviceId) ? printer.deviceId : null;
    await db.execute(
      `INSERT INTO printer_devices
       (id,organization_id,branch_id,device_id,name,connection_type,address,status,is_default,paper_width_mm,printer_role,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         device_id=excluded.device_id,name=excluded.name,connection_type=excluded.connection_type,
         address=excluded.address,status=excluded.status,is_default=excluded.is_default,
         paper_width_mm=excluded.paper_width_mm,printer_role=excluded.printer_role,updated_at=excluded.updated_at`,
      [
        printer.id,
        orgId,
        branchId,
        safeDeviceId,
        printer.name,
        printer.connectionType,
        printer.address ?? '',
        printer.status,
        printer.isDefault ? 1 : 0,
        printer.paperWidthMm,
        printer.printerRole,
        printer.createdAt,
        printer.updatedAt,
      ],
    );
  }

  // Advance the stored version strictly after all configuration writes succeed.
  try {
    await db.execute(
      `INSERT INTO config_sync_state(organization_id,branch_id,device_id,config_version,synced_at,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(organization_id,device_id) DO UPDATE SET
         branch_id=excluded.branch_id,config_version=excluded.config_version,
         synced_at=excluded.synced_at,updated_at=excluded.updated_at`,
      [orgId, branchId, deviceId, body.version, at, at],
    );
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  return { updated: true, version: body.version };
}
