import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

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

export interface ResolvedModifier {
  modifierId: string;
  name: string;
  priceDeltaMinor: bigint;
}

export class ModifierValidationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Queryable = Pick<Pool | PoolConnection, 'query'>;

function isMissingCatalogTable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  return (
    code === 'ER_NO_SUCH_TABLE' ||
    /no such table:\s*(modifier_groups|modifiers|product_modifier_groups)/i.test(message)
  );
}

function isMissingModifierIdColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  return code === 'ER_BAD_FIELD_ERROR' || /no such column:\s*(m\.)?modifier_id/i.test(message);
}

/**
 * Load active modifier groups and options attached to the given products.
 * Returns an empty map cleanly on pre-026 schemas where the catalog tables do not exist yet.
 */
export async function loadModifierGroupsForProducts(
  db: Queryable,
  organizationId: string,
  productIds: string[],
): Promise<Map<string, ModifierGroupCatalog[]>> {
  const uniqueIds = [...new Set(productIds.filter(Boolean).map((id) => id.toLowerCase()))];
  const byProduct = new Map<string, ModifierGroupCatalog[]>();
  if (!uniqueIds.length) return byProduct;

  let groupRows: RowDataPacket[];
  try {
    const slots = uniqueIds.map(() => '?').join(',');
    [groupRows] = await db.query<RowDataPacket[]>(
      `SELECT pmg.product_id, g.id group_id, g.name group_name, g.min_select, g.max_select,
        g.is_required, g.sort_order group_sort_order, pmg.sort_order link_sort_order
       FROM product_modifier_groups pmg
       JOIN modifier_groups g ON g.organization_id=pmg.organization_id AND g.id=pmg.modifier_group_id
       WHERE pmg.organization_id=? AND pmg.product_id IN (${slots}) AND g.status='active'
       ORDER BY pmg.sort_order, g.sort_order, g.name`,
      [organizationId, ...uniqueIds],
    );
  } catch (error) {
    if (isMissingCatalogTable(error)) return byProduct;
    throw error;
  }

  if (!groupRows.length) return byProduct;
  const groupIds = [...new Set(groupRows.map((row) => String(row.group_id)))];
  const gSlots = groupIds.map(() => '?').join(',');
  const [optionRows] = await db.query<RowDataPacket[]>(
    `SELECT id, modifier_group_id, name, price_delta_minor, sort_order
     FROM modifiers
     WHERE organization_id=? AND modifier_group_id IN (${gSlots}) AND status='active'
     ORDER BY sort_order, name`,
    [organizationId, ...groupIds],
  );

  const optionsByGroup = new Map<string, ModifierOptionCatalog[]>();
  for (const opt of optionRows) {
    const key = String(opt.modifier_group_id).toLowerCase();
    const list = optionsByGroup.get(key) ?? [];
    list.push({
      id: String(opt.id),
      modifierGroupId: String(opt.modifier_group_id),
      name: String(opt.name),
      priceDeltaMinor: Number(BigInt(String(opt.price_delta_minor ?? 0))),
      sortOrder: Number(opt.sort_order ?? 0),
    });
    optionsByGroup.set(key, list);
  }

  for (const row of groupRows) {
    const productKey = String(row.product_id).toLowerCase();
    const groupId = String(row.group_id);
    const list = byProduct.get(productKey) ?? [];
    list.push({
      id: groupId,
      name: String(row.group_name),
      minSelect: Number(row.min_select ?? 0),
      maxSelect: row.max_select == null ? null : Number(row.max_select),
      isRequired: Number(row.is_required ?? 0) === 1,
      sortOrder: Number(row.link_sort_order ?? row.group_sort_order ?? 0),
      modifiers: optionsByGroup.get(groupId.toLowerCase()) ?? [],
    });
    byProduct.set(productKey, list);
  }
  return byProduct;
}

/**
 * Validate selected catalog modifier IDs against the product's active modifier groups.
 * Returns canonical server-side names and prices; never trusts client prices/labels.
 */
export function validateSelectedModifiers(
  groups: ModifierGroupCatalog[] | undefined,
  selectedModifierIds: string[],
): ResolvedModifier[] {
  const activeGroups = groups ?? [];
  const lowerIds = selectedModifierIds.map((id) => id.toLowerCase());
  if (new Set(lowerIds).size !== lowerIds.length) {
    throw new ModifierValidationError(
      400,
      'MODIFIER_INVALID',
      'Duplicate modifier selections are not allowed on the same item.',
    );
  }
  if (!activeGroups.length) {
    if (selectedModifierIds.length > 0) {
      throw new ModifierValidationError(
        400,
        'MODIFIERS_NOT_CONFIGURED',
        'Product modifiers are not configured for editing in this POS.',
      );
    }
    return [];
  }

  const optionById = new Map<
    string,
    { option: ModifierOptionCatalog; group: ModifierGroupCatalog }
  >();
  for (const group of activeGroups) {
    for (const option of group.modifiers) {
      optionById.set(option.id.toLowerCase(), { option, group });
    }
  }

  const selectedCountByGroup = new Map<string, number>();
  const resolved: ResolvedModifier[] = [];
  for (const rawId of selectedModifierIds) {
    const match = optionById.get(rawId.toLowerCase());
    if (!match) {
      throw new ModifierValidationError(
        400,
        'MODIFIER_NOT_ALLOWED',
        'One or more selected modifiers are invalid, inactive, or not allowed for this product.',
      );
    }
    const groupKey = match.group.id.toLowerCase();
    selectedCountByGroup.set(groupKey, (selectedCountByGroup.get(groupKey) ?? 0) + 1);
    resolved.push({
      modifierId: match.option.id,
      name: match.option.name,
      priceDeltaMinor: BigInt(match.option.priceDeltaMinor),
    });
  }

  for (const group of activeGroups) {
    const count = selectedCountByGroup.get(group.id.toLowerCase()) ?? 0;
    const requiredMin = Math.max(group.minSelect, group.isRequired ? 1 : 0);
    if (count < requiredMin) {
      throw new ModifierValidationError(
        400,
        'MODIFIER_REQUIRED',
        `Select at least ${requiredMin} option(s) for ${group.name}.`,
      );
    }
    if (group.maxSelect !== null && count > group.maxSelect) {
      throw new ModifierValidationError(
        400,
        'MODIFIER_LIMIT_EXCEEDED',
        `Select at most ${group.maxSelect} option(s) for ${group.name}.`,
      );
    }
  }

  return resolved;
}

export async function hasOrderItemModifierIdColumn(db: Queryable): Promise<boolean> {
  try {
    await db.query('SELECT modifier_id FROM order_item_modifiers LIMIT 0');
    return true;
  } catch (error) {
    if (isMissingModifierIdColumn(error)) return false;
    throw error;
  }
}
