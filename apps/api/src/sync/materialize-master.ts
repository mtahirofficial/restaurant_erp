import {
  decimal,
  find,
  insert,
  integer,
  issue,
  nullable,
  record,
  records,
  reference,
  str,
  timestamp,
  update,
  type Data,
  type MaterializationContext,
} from './materialize-db.js';

async function ensureFresh(
  ctx: MaterializationContext,
  table: string,
  id: string,
  at: Date,
  creating: boolean,
) {
  const existing = await find(ctx, table, id, true);
  if (creating && existing) issue('conflict', 'ENTITY_EXISTS', 'The entity already exists.');
  if (!creating && !existing)
    issue('pending', 'ENTITY_MISSING', 'The entity to update has not arrived.');
  if (existing && new Date(existing.updated_at).getTime() >= at.getTime())
    issue('conflict', 'STALE_VERSION', 'A newer or equally dated entity already exists.');
}

/** Master snapshots are applied using their original identifiers and recorded timestamps. */
export async function materializeMaster(ctx: MaterializationContext, p: Data): Promise<boolean> {
  const t = ctx.eventType;
  if (
    ![
      'customer.create',
      'customer.update',
      'ingredient.created',
      'ingredient.updated',
      'recipe.version.created',
      'unit_conversion.updated',
      'supplier.saved',
      'printer.configured',
      'product.created',
      'recipe.status.updated',
      'branch.saved',
    ].includes(t)
  )
    return false;
  if (t === 'supplier.saved') {
    const id = str(p.supplierId),
      at = timestamp(p.occurredAt);
    const creating = p.changeType === 'created';
    await ensureFresh(ctx, 'suppliers', id, at, creating);
    const values = {
      code: str(p.code),
      name: str(p.name),
      status: str(p.status),
      is_active: p.status === 'active' ? 1 : 0,
      category: nullable(p.category),
      contact_person: nullable(p.contactPerson),
      phone: nullable(p.phone),
      email: nullable(p.email),
      address: nullable(p.address),
      tax_registration: nullable(p.taxRegistration),
      notes: nullable(p.notes),
      payment_terms_days: integer(p.paymentTermsDays).toString(),
      updated_at: at,
    };
    if (creating)
      await insert(ctx, 'suppliers', {
        id,
        organization_id: ctx.organizationId,
        ...values,
        created_at: at,
      });
    else await update(ctx, 'suppliers', id, values);
    return true;
  }
  if (t === 'printer.configured') {
    const id = str(p.printerId),
      at = timestamp(p.occurredAt);
    const existing = await find(ctx, 'printer_devices', id, true);
    if (existing && (existing.branch_id !== ctx.branchId || existing.device_id !== ctx.deviceId))
      issue('conflict', 'PRINTER_SCOPE', 'The printer belongs to another device.');
    if (existing && new Date(existing.updated_at).getTime() >= at.getTime())
      issue('conflict', 'STALE_VERSION', 'A newer printer configuration exists.');
    // The contract intentionally excludes connection addresses. An OS-local printer reference is sufficient.
    const values = {
      name: str(p.label),
      status: str(p.status),
      printer_role: str(p.printerRole),
      paper_width_mm: integer(p.paperWidthMm).toString(),
      is_default: p.isDefault ? 1 : 0,
      updated_by: str(p.actorUserId),
      updated_at: at,
    };
    if (existing) await update(ctx, 'printer_devices', id, values);
    else
      await insert(ctx, 'printer_devices', {
        id,
        organization_id: ctx.organizationId,
        branch_id: ctx.branchId,
        device_id: ctx.deviceId,
        connection_type: 'os_dialog',
        address: null,
        created_by: str(p.actorUserId),
        created_at: at,
        ...values,
      });
    return true;
  }
  const s = record(p.snapshot);
  if (t === 'product.created') {
    const id = str(p.entityId);
    if (s.id !== id || p.sourceTransactionId !== id)
      issue('permanent', 'ENTITY_ID', 'Product snapshot identity differs from the event.');
    const at = timestamp(s.updatedAt),
      created = timestamp(s.createdAt);
    await ensureFresh(ctx, 'products', id, at, true);
    let categoryId: string | null = null;
    if (s.category !== null && s.category !== undefined) {
      const cat = record(s.category);
      categoryId = str(cat.id);
      const existingCat = await find(ctx, 'product_categories', categoryId, true);
      if (!existingCat) {
        await insert(ctx, 'product_categories', {
          id: categoryId,
          organization_id: ctx.organizationId,
          parent_id: null,
          name: str(cat.name),
          sort_order: integer(cat.sortOrder).toString(),
          created_at: timestamp(cat.createdAt),
          updated_at: timestamp(cat.updatedAt),
        });
      }
    }
    await insert(ctx, 'products', {
      id,
      organization_id: ctx.organizationId,
      category_id: categoryId,
      code: str(s.code),
      name: str(s.name),
      product_type: str(s.productType),
      is_active: s.isActive ? 1 : 0,
      created_at: created,
      updated_at: at,
    });
    const variant = record(s.variant);
    const variantId = str(variant.id);
    if (!(await find(ctx, 'product_variants', variantId, true))) {
      await insert(ctx, 'product_variants', {
        id: variantId,
        organization_id: ctx.organizationId,
        product_id: id,
        code: str(variant.code),
        name: str(variant.name),
        price_minor: integer(variant.priceMinor).toString(),
        is_active: variant.isActive ? 1 : 0,
        created_at: created,
        updated_at: at,
      });
    }
    return true;
  }
  if (t === 'recipe.status.updated') {
    const id = str(p.entityId);
    if (s.id !== id || p.sourceTransactionId !== id)
      issue('permanent', 'ENTITY_ID', 'Recipe snapshot identity differs from the event.');
    const at = timestamp(s.updatedAt);
    await ensureFresh(ctx, 'recipes', id, at, false);
    await update(ctx, 'recipes', id, { status: str(s.status), updated_at: at });
    return true;
  }
  if (t === 'branch.saved') {
    const id = str(p.entityId);
    if (s.id !== id || p.sourceTransactionId !== id)
      issue('permanent', 'ENTITY_ID', 'Branch snapshot identity differs from the event.');
    const creating = p.operation === 'created';
    const at = timestamp(s.updatedAt),
      created = timestamp(s.createdAt);
    await ensureFresh(ctx, 'branches', id, at, creating);
    const values = {
      code: str(s.code),
      name: str(s.name),
      timezone: str(s.timezone),
      status: str(s.status),
      updated_at: at,
    };
    if (creating) {
      await insert(ctx, 'branches', {
        id,
        organization_id: ctx.organizationId,
        ...values,
        created_at: created,
      });
      if (s.stockLocationId != null) {
        const locationId = str(s.stockLocationId);
        if (!(await find(ctx, 'stock_locations', locationId, true))) {
          await insert(ctx, 'stock_locations', {
            id: locationId,
            organization_id: ctx.organizationId,
            branch_id: id,
            code: str(s.code),
            name: str(s.name),
            location_type: 'branch',
            status: str(s.status),
            created_at: created,
            updated_at: at,
          });
        }
      }
    } else {
      await update(ctx, 'branches', id, values);
    }
    return true;
  }
  if (t === 'unit_conversion.updated') {
    const conversions = records(s.conversions);
    if (!conversions.length || !conversions.some((x) => x.id === p.entityId))
      issue('permanent', 'CONVERSION_ID', 'The primary conversion is missing.');
    const at = timestamp(p.occurredAt);
    for (const x of conversions) {
      const id = str(x.id);
      await reference(ctx, 'units', x.fromUnitId);
      await reference(ctx, 'units', x.toUnitId);
      const existing = await find(ctx, 'unit_conversions', id, true);
      if (
        existing &&
        (existing.from_unit_id !== x.fromUnitId || existing.to_unit_id !== x.toUnitId)
      )
        issue('conflict', 'CONVERSION_IDENTITY', 'Conversion endpoints differ.');
      if (existing && new Date(existing.updated_at).getTime() >= at.getTime())
        issue('conflict', 'STALE_VERSION', 'A newer conversion exists.');
      const values = {
        from_unit_id: str(x.fromUnitId),
        to_unit_id: str(x.toUnitId),
        factor: decimal(x.factorScaled),
        updated_at: at,
      };
      if (existing) await update(ctx, 'unit_conversions', id, values);
      else
        await insert(ctx, 'unit_conversions', {
          id,
          organization_id: ctx.organizationId,
          ...values,
          created_at: at,
        });
    }
    return true;
  }
  const id = str(p.entityId);
  if (s.id !== id || p.sourceTransactionId !== id)
    issue('permanent', 'ENTITY_ID', 'Snapshot identity differs from the event.');
  if (t === 'recipe.version.created') {
    await reference(ctx, 'product_variants', s.productVariantId);
    if (await find(ctx, 'recipes', id, true))
      issue('conflict', 'RECIPE_EXISTS', 'The recipe version already exists.');
    const at = timestamp(p.occurredAt);
    await insert(ctx, 'recipes', {
      id,
      organization_id: ctx.organizationId,
      product_variant_id: str(s.productVariantId),
      version: integer(s.version).toString(),
      yield_quantity: decimal(s.yieldQuantityScaled),
      status: str(s.status),
      effective_at: timestamp(s.effectiveAt),
      created_at: at,
      updated_at: at,
    });
    for (const item of records(s.items)) {
      const ingredient = await reference(ctx, 'ingredients', item.ingredientId);
      if (ingredient.base_unit_id !== item.baseUnitId)
        issue(
          'conflict',
          'UNIT_MISMATCH',
          'The recipe unit differs from the ingredient base unit.',
        );
      await insert(ctx, 'recipe_items', {
        id: str(item.id),
        organization_id: ctx.organizationId,
        recipe_id: id,
        ingredient_id: str(item.ingredientId),
        quantity: decimal(item.quantityScaled),
        created_at: at,
        updated_at: at,
      });
    }
    return true;
  }
  const at = timestamp(s.updatedAt),
    created = timestamp(s.createdAt);
  if (t.startsWith('customer.')) {
    const creating = t === 'customer.create';
    await ensureFresh(ctx, 'customers', id, at, creating);
    const values = {
      code: str(s.code),
      name: str(s.name),
      phone: nullable(s.phone),
      email: nullable(s.email),
      updated_at: at,
    };
    if (creating)
      await insert(ctx, 'customers', {
        id,
        organization_id: ctx.organizationId,
        ...values,
        created_at: created,
      });
    else await update(ctx, 'customers', id, values);
  } else {
    const creating = t === 'ingredient.created';
    await ensureFresh(ctx, 'ingredients', id, at, creating);
    await reference(ctx, 'units', s.baseUnitId);
    if (s.purchaseUnitId != null) await reference(ctx, 'units', s.purchaseUnitId);
    const values = {
      code: str(s.code),
      name: str(s.name),
      base_unit_id: str(s.baseUnitId),
      purchase_unit_id: nullable(s.purchaseUnitId),
      description: nullable(s.description),
      minimum_stock: decimal(s.minimumStockScaled),
      reorder_level: decimal(s.reorderLevelScaled),
      is_active: s.active ? 1 : 0,
      updated_at: at,
    };
    if (creating)
      await insert(ctx, 'ingredients', {
        id,
        organization_id: ctx.organizationId,
        ...values,
        created_at: created,
      });
    else await update(ctx, 'ingredients', id, values);
  }
  return true;
}
