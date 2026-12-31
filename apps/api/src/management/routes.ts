import { Router } from 'express';
import type { RowDataPacket } from 'mysql2';
import { parseScaledDecimal, formatScaledDecimal } from '@restaurant/business-logic';
import {
  assertBranchAccess,
  authenticate,
  requirePermission,
  sendError,
} from '../auth/middleware.js';
import { csrfGuard } from '../auth/routes.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import { isPosProductAvailable, loadPosRequirements } from '../pos/catalog-availability.js';
import { loadPosDraft } from '../pos/load-draft.js';
import { loadModifierGroupsForProducts } from '../pos/modifiers.js';
import { printingSettingsRouter } from './printing-settings.js';
import { inventoryOpsRouter } from './inventory-ops.js';
import { purchasingOpsRouter } from './purchasing-ops.js';
import { transferOpsRouter } from './transfer-ops.js';
import { catalogConfigRouter } from './catalog-config.js';
import {
  publishWebSyncEvent,
  resolveWebEventBranchId,
  webOriginDeviceId,
} from '../sync/web-publish.js';

export const managementRouter = Router();
managementRouter.use(authenticate, csrfGuard);
managementRouter.use('/printing-settings', printingSettingsRouter);
managementRouter.use(inventoryOpsRouter);
managementRouter.use(purchasingOpsRouter);
managementRouter.use(transferOpsRouter);
managementRouter.use(catalogConfigRouter);

managementRouter.get('/branding', async (req, res, next) => {
  try {
    const auth = req.auth!;
    const pool = getMysqlPool();
    let branch = auth.branch ?? null;
    if (!branch) {
      const [branches] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM branches WHERE organization_id=? AND status='active' LIMIT 2",
        [auth.org],
      );
      if (branches.length === 1) branch = String(branches[0]!.id);
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(
       (SELECT NULLIF(s.value,'') FROM branch_settings s WHERE s.organization_id=o.id AND s.branch_id=? AND s.setting_key='business_name' LIMIT 1),
       (SELECT NULLIF(s.value,'') FROM system_settings s WHERE s.organization_id=o.id AND s.setting_key='business_name' LIMIT 1),
       (SELECT NULLIF(s.value,'') FROM branch_settings s WHERE s.organization_id=o.id AND s.branch_id=? AND s.setting_key='restaurant_name' LIMIT 1),
       o.name) restaurant_name
       FROM organizations o WHERE o.id=?`,
      [branch, branch, auth.org],
    );
    return res.json({ restaurantName: rows[0]?.restaurant_name ?? null });
  } catch (error) {
    return next(error);
  }
});

// Web administration reads are scoped to the caller's authorized branches.
managementRouter.get('/workspace/:area', async (req, res, next) => {
  const area = String(req.params.area);
  const permission: Record<string, string> = {
    inventory: 'inventory.view',
    purchases: 'purchases.view',
    pos: 'pos.access',
    catalog: 'pos.access',
    'customer-search': 'pos.order.create',
    printing: 'printing.history.view',
  };
  if (!permission[area] || !req.auth!.permissions.includes(permission[area]!))
    return sendError(res, 403, 'FORBIDDEN', 'Area access denied.');
  try {
    const pool = getMysqlPool(),
      auth = req.auth!;
    if (area === 'customer-search') {
      const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!query || query.length > 100) return res.json({ customers: [] });
      const pattern = `%${query}%`;
      const [customers] = await pool.query<RowDataPacket[]>(
        `SELECT id,name,phone,email FROM customers WHERE organization_id=?
         AND (name LIKE ? OR phone LIKE ? OR email LIKE ?) ORDER BY name LIMIT 20`,
        [auth.org, pattern, pattern, pattern],
      );
      return res.json({ customers });
    }
    const [branches] = await pool.query<RowDataPacket[]>(
      "SELECT id,name FROM branches WHERE organization_id=? AND status='active'",
      [auth.org],
    );
    const allowed = (
      await Promise.all(
        branches.map(async (b) =>
          (await assertBranchAccess(auth, String(b.id))) ? String(b.id) : null,
        ),
      )
    ).filter((id): id is string => id !== null);
    if (area === 'catalog') {
      const requested = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      if (requested && !allowed.includes(requested))
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      const branchId =
        requested ||
        (auth.branch && allowed.includes(auth.branch) ? auth.branch : (allowed[0] ?? null));
      const [[rows], [tables], [taxRates], [organizations], [locations], [drafts], [printJobs]] =
        await Promise.all([
          pool.query<RowDataPacket[]>(
            `SELECT v.id,v.product_id,v.name variant_name,v.code,CAST(v.price_minor AS CHAR) price_minor,
           p.name product_name,p.product_type,p.kitchen_print_enabled,c.name category_name,c.id category_id
           FROM product_variants v JOIN products p ON p.organization_id=v.organization_id AND p.id=v.product_id
           LEFT JOIN product_categories c ON c.organization_id=p.organization_id AND c.id=p.category_id
           WHERE v.organization_id=? AND v.is_active=1 AND p.is_active=1
           ORDER BY c.sort_order,c.name,p.name,v.name`,
            [auth.org],
          ),
          pool.query<RowDataPacket[]>(
            `SELECT t.id,t.table_code code,t.capacity,EXISTS(SELECT 1 FROM orders o
           WHERE o.organization_id=t.organization_id AND o.branch_id=t.branch_id AND o.dining_table_id=t.id
           AND o.status IN ('draft','finalized','preparing','ready')) occupied
           FROM dining_tables t WHERE t.organization_id=? AND t.branch_id=? AND t.status='active' ORDER BY t.table_code`,
            [auth.org, branchId ?? null],
          ),
          pool.query<RowDataPacket[]>(
            'SELECT id,name,rate_basis_points FROM tax_rates WHERE organization_id=? ORDER BY name',
            [auth.org],
          ),
          pool.query<RowDataPacket[]>('SELECT currency_code FROM organizations WHERE id=?', [
            auth.org,
          ]),
          pool.query<RowDataPacket[]>(
            "SELECT id FROM stock_locations WHERE organization_id=? AND branch_id=? AND location_type='branch' AND status='active' LIMIT 2",
            [auth.org, branchId],
          ),
          pool.query<RowDataPacket[]>(
            `SELECT id,order_number,order_type,dining_table_id,customer_name_snapshot,
           CAST(total_minor AS CHAR) total_minor,updated_at FROM orders
           WHERE organization_id=? AND branch_id=? AND status='draft'
           ORDER BY updated_at DESC LIMIT 20`,
            [auth.org, branchId],
          ),
          branchId &&
          (auth.permissions.includes('printing.kitchen') ||
            auth.permissions.includes('printing.history.view'))
            ? pool.query<RowDataPacket[]>(
                `SELECT j.id,j.order_item_id,j.status,j.created_at,j.error_details,j.attempt_count
               FROM kitchen_print_jobs j WHERE j.organization_id=? AND j.branch_id=?
               ORDER BY j.created_at DESC LIMIT 300`,
                [auth.org, branchId],
              )
            : Promise.resolve([[] as RowDataPacket[], []]),
        ]);
      const requirements =
        locations.length === 1
          ? await loadPosRequirements(pool, auth.org, String(locations[0]!.id))
          : null;
      const modifierGroupsByProduct = await loadModifierGroupsForProducts(
        pool,
        auth.org,
        rows.map((row) => String(row.product_id)),
      );
      let discountPresets: RowDataPacket[] = [];
      try {
        const [presetRows] = await pool.query<RowDataPacket[]>(
          `SELECT id,code,name,discount_type,CAST(value AS CHAR) value,
            CASE WHEN max_discount_minor IS NULL THEN NULL ELSE CAST(max_discount_minor AS CHAR) END max_discount_minor
           FROM discount_presets WHERE organization_id=? AND is_active=1 ORDER BY name`,
          [auth.org],
        );
        discountPresets = presetRows;
      } catch (err) {
        if (!(
          err &&
          typeof err === 'object' &&
          'code' in err &&
          (err as { code?: string }).code === 'ER_NO_SUCH_TABLE'
        )) {
          throw err;
        }
      }
      return res.json({
        rows: rows.map((row) => ({
          ...row,
          kitchenPrintEnabled: Number(row.kitchen_print_enabled ?? 0) === 1,
          available: requirements
            ? isPosProductAvailable(String(row.product_type), String(row.id), requirements)
            : null,
          modifierGroups: modifierGroupsByProduct.get(String(row.product_id).toLowerCase()) ?? [],
        })),
        tables,
        taxRates,
        discountPresets: discountPresets.map((p) => ({
          id: String(p.id),
          code: String(p.code),
          name: String(p.name),
          discountType: String(p.discount_type),
          value: String(p.value),
          maxDiscountMinor: p.max_discount_minor == null ? null : String(p.max_discount_minor),
        })),
        drafts,
        kitchenPrintJobs: printJobs.map((row) => ({
          id: String(row.id),
          order_item_id: row.order_item_id ? String(row.order_item_id) : '',
          status: String(row.status),
          created_at: row.created_at,
          error_details: row.error_details ?? null,
          attempt_count: Number(row.attempt_count ?? 0),
        })),
        branches: branches.filter((b) => allowed.includes(String(b.id))),
        branchId: branchId ?? null,
        checkoutLocationCount: locations.length,
        currency: organizations[0]?.currency_code ?? 'PKR',
        checkoutActorId: auth.sub,
        posContextAvailable: Boolean(auth.device && auth.branch && auth.branch === branchId),
        permissions: auth.permissions,
      });
    }
    const slots = allowed.map(() => '?').join(',') || "''";
    const isOwner = owner(auth.roles);
    let rows: RowDataPacket[];
    if (area === 'printing') {
      [rows] = await pool.query<RowDataPacket[]>(
        `SELECT print_history_rows.* FROM (
          SELECT j.id,'Kitchen' print_type,o.order_number document_reference,j.status,j.created_at,b.name branch
          FROM kitchen_print_jobs j
          JOIN orders o ON o.organization_id=j.organization_id AND o.id=j.order_id
          JOIN branches b ON b.organization_id=j.organization_id AND b.id=j.branch_id
          WHERE j.organization_id=? AND j.branch_id IN (${slots})
          UNION ALL
          SELECT j.id,'Invoice' print_type,i.invoice_number document_reference,j.status,j.created_at,b.name branch
          FROM invoice_print_jobs j
          JOIN customer_invoices i ON i.organization_id=j.organization_id AND i.id=j.invoice_id
          JOIN branches b ON b.organization_id=i.organization_id AND b.id=i.branch_id
          WHERE j.organization_id=? AND i.branch_id IN (${slots})
        ) print_history_rows ORDER BY print_history_rows.created_at DESC LIMIT 200`,
        [auth.org, ...allowed, auth.org, ...allowed],
      );
    } else if (area === 'inventory') {
      [rows] = await pool.query<RowDataPacket[]>(
        `SELECT i.id,i.code,i.name,u.name unit,l.name location,b.quantity FROM inventory_balances b JOIN ingredients i ON i.id=b.ingredient_id AND i.organization_id=b.organization_id JOIN units u ON u.id=i.base_unit_id AND u.organization_id=i.organization_id JOIN stock_locations l ON l.id=b.location_id AND l.organization_id=b.organization_id WHERE b.organization_id=? AND (l.branch_id IN (${slots}) OR (?=1 AND l.branch_id IS NULL)) ORDER BY i.name,l.name LIMIT 1000`,
        [auth.org, ...allowed, isOwner ? 1 : 0],
      );
    } else if (area === 'purchases') {
      [rows] = await pool.query<RowDataPacket[]>(
        `SELECT p.id,p.invoice_number,s.name supplier,l.name location,p.total_minor,p.status,p.invoiced_at FROM purchase_invoices p JOIN suppliers s ON s.id=p.supplier_id AND s.organization_id=p.organization_id JOIN stock_locations l ON l.id=p.destination_location_id AND l.organization_id=p.organization_id WHERE p.organization_id=? AND (l.branch_id IN (${slots}) OR (?=1 AND l.branch_id IS NULL)) ORDER BY p.invoiced_at DESC LIMIT 500`,
        [auth.org, ...allowed, isOwner ? 1 : 0],
      );
    } else {
      [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.id,o.branch_id,o.order_number,o.order_type,o.status,o.payment_status,o.total_minor,o.created_at,b.name branch FROM orders o JOIN branches b ON b.id=o.branch_id AND b.organization_id=o.organization_id WHERE o.organization_id=? AND o.branch_id IN (${slots}) ORDER BY o.created_at DESC LIMIT 500`,
        [auth.org, ...allowed],
      );
    }
    const [orgs] = await pool.query<RowDataPacket[]>(
      'SELECT currency_code FROM organizations WHERE id=?',
      [auth.org],
    );
    let suppliers: RowDataPacket[] = [],
      units: RowDataPacket[] = [];
    if (area === 'inventory' && auth.permissions.includes('ingredients.create'))
      [units] = await pool.query<RowDataPacket[]>(
        'SELECT id,name FROM units WHERE organization_id=? ORDER BY name',
        [auth.org],
      );
    if (area === 'purchases' && auth.permissions.includes('suppliers.view'))
      [suppliers] = await pool.query<RowDataPacket[]>(
        'SELECT id,code,name,phone,email,status FROM suppliers WHERE organization_id=? ORDER BY name',
        [auth.org],
      );
    return res.json({ rows, suppliers, units, currency: orgs[0]?.currency_code ?? 'PKR' });
  } catch (error) {
    return next(error);
  }
});

const validOrderId = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

managementRouter.get(
  '/workspace/orders/:orderId',
  requirePermission('pos.access'),
  async (req, res, next) => {
    try {
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      if (!branchId || !(await assertBranchAccess(req.auth!, branchId)))
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      const pool = getMysqlPool();
      const orderId = String(req.params.orderId);
      if (!validOrderId(orderId))
        return sendError(res, 400, 'ORDER_ID_INVALID', 'Order ID must be a UUID.');
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT o.status,o.payment_status,i.id invoice_id,i.invoice_number,i.invoice_snapshot,
          (SELECT h.changed_by FROM order_status_history h
           WHERE h.organization_id=o.organization_id AND h.order_id=o.id AND h.to_status='completed'
           ORDER BY h.changed_at DESC LIMIT 1) completed_by_user_id,
          (SELECT u.display_name FROM order_status_history h
           JOIN users u ON u.organization_id=h.organization_id AND u.id=h.changed_by
           WHERE h.organization_id=o.organization_id AND h.order_id=o.id AND h.to_status='completed'
           ORDER BY h.changed_at DESC LIMIT 1) completed_by_name
       FROM orders o LEFT JOIN customer_invoices i ON i.organization_id=o.organization_id
       AND i.branch_id=o.branch_id AND i.order_id=o.id
       WHERE o.organization_id=? AND o.branch_id=? AND o.id=?`,
        [req.auth!.org, branchId, orderId],
      );
      const order = rows[0];
      if (!order) return sendError(res, 404, 'ORDER_NOT_FOUND', 'Order was not found.');
      if (order.status === 'draft') {
        const draft = await loadPosDraft(pool, {
          organizationId: req.auth!.org,
          branchId,
          deviceId: null,
          orderId,
        });
        if (!draft) return sendError(res, 404, 'DRAFT_NOT_FOUND', 'Draft was not found.');
        return res.json({ kind: 'draft', ...draft });
      }
      if (!order.invoice_id || !order.invoice_snapshot) {
        const saved = await loadPosDraft(pool, {
          organizationId: req.auth!.org,
          branchId,
          deviceId: null,
          orderId,
          allowFinalizedRead: true,
        });
        if (!saved) return sendError(res, 404, 'ORDER_NOT_FOUND', 'Order was not found.');
        return res.json({
          kind: 'order',
          completedByUserId: order.completed_by_user_id ? String(order.completed_by_user_id) : null,
          completedByName: order.completed_by_name ? String(order.completed_by_name) : null,
          ...saved,
        });
      }
      return res.json({
        kind: 'finalized',
        status: order.status,
        paymentStatus: order.payment_status,
        invoiceId: order.invoice_id,
        invoiceNumber: order.invoice_number,
        snapshot: order.invoice_snapshot,
        completedByUserId: order.completed_by_user_id ? String(order.completed_by_user_id) : null,
        completedByName: order.completed_by_name ? String(order.completed_by_name) : null,
      });
    } catch (error) {
      return next(error);
    }
  },
);

managementRouter.get(
  '/workspace/pos-drafts/:orderId',
  requirePermission('pos.order.create'),
  async (req, res, next) => {
    try {
      const branchId = typeof req.query.branchId === 'string' ? req.query.branchId : '';
      if (!branchId || !(await assertBranchAccess(req.auth!, branchId)))
        return sendError(res, 403, 'BRANCH_DENIED', 'Branch is unavailable.');
      const orderId = String(req.params.orderId);
      if (!validOrderId(orderId))
        return sendError(res, 400, 'ORDER_ID_INVALID', 'Order ID must be a UUID.');
      const draft = await loadPosDraft(getMysqlPool(), {
        organizationId: req.auth!.org,
        branchId,
        deviceId: null,
        orderId,
      });
      if (!draft) return sendError(res, 404, 'DRAFT_NOT_FOUND', 'Draft order was not found.');
      return res.json(draft);
    } catch (error) {
      return next(error);
    }
  },
);

managementRouter.post(
  '/ingredients',
  requirePermission('ingredients.create'),
  async (req, res, next) => {
    const { name, code, unitId } = req.body ?? {};
    if (!validName(name) || !validCode(code) || typeof unitId !== 'string')
      return sendError(res, 400, 'INVALID_INGREDIENT', 'Enter a name, code and existing unit.');
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [units] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM units WHERE organization_id=? AND id=?',
        [req.auth!.org, unitId],
      );
      if (!units.length) {
        await connection.rollback();
        return sendError(res, 400, 'UNIT_INVALID', 'Select a unit in this organization.');
      }
      const id = uuid(),
        at = new Date();
      await connection.query(
        'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,purchase_unit_id,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)',
        [id, req.auth!.org, code.toUpperCase(), name.trim(), unitId, unitId, at, at],
      );
      const auditId = uuid();
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          'ingredient.created',
          'ingredient',
          id,
          JSON.stringify({ unitId }),
          at,
          at,
          at,
        ],
      );
      const branchId = await resolveWebEventBranchId(connection, req.auth!.org, req.auth!.branch);
      if (branchId) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: req.auth!.org,
          branchId,
          actorUserId: req.auth!.sub,
          eventType: 'ingredient.created',
          aggregateType: 'ingredient',
          aggregateId: id,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: id,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'ingredient',
            entityId: id,
            operation: 'created',
            actorUserId: req.auth!.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id,
              code: code.toUpperCase(),
              name: name.trim(),
              baseUnitId: unitId,
              purchaseUnitId: unitId,
              description: null,
              minimumStockScaled: 0,
              reorderLevelScaled: 0,
              active: true,
              createdAt: atIso,
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return res.status(201).json({ id });
    } catch (error) {
      await connection.rollback();
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
        return sendError(res, 409, 'DUPLICATE_INGREDIENT', 'Ingredient code already exists.');
      return next(error);
    } finally {
      connection.release();
    }
  },
);

managementRouter.post(
  '/suppliers',
  requirePermission('suppliers.create'),
  async (req, res, next) => {
    const { name, code, phone = null, email = null } = req.body ?? {};
    if (
      !validName(name) ||
      !validCode(code) ||
      (phone !== null && (typeof phone !== 'string' || phone.length > 191)) ||
      (email !== null && (typeof email !== 'string' || email.length > 191))
    )
      return sendError(res, 400, 'INVALID_SUPPLIER', 'Enter a valid supplier name and code.');
    const connection = await getMysqlPool().getConnection();
    try {
      const id = uuid(),
        auditId = uuid(),
        at = new Date(),
        normalizedCode = code.toUpperCase(),
        trimmedName = name.trim();
      await connection.beginTransaction();
      await connection.query(
        "INSERT INTO suppliers(id,organization_id,code,name,phone,email,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',?,?)",
        [id, req.auth!.org, normalizedCode, trimmedName, phone || null, email || null, at, at],
      );
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          'suppliers.created',
          'supplier',
          id,
          '{}',
          at,
          at,
          at,
        ],
      );
      const branchId = await resolveWebEventBranchId(connection, req.auth!.org, req.auth!.branch);
      if (branchId) {
        const eventId = uuid();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: req.auth!.org,
          branchId,
          actorUserId: req.auth!.sub,
          eventType: 'supplier.saved',
          aggregateType: 'supplier',
          aggregateId: id,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: id,
            eventId,
            idempotencyKey: eventId,
            occurredAt: at.toISOString(),
            supplierId: id,
            changeType: 'created',
            code: normalizedCode,
            name: trimmedName,
            status: 'active',
            category: null,
            contactPerson: null,
            phone: phone || null,
            email: email || null,
            address: null,
            taxRegistration: null,
            notes: null,
            paymentTermsDays: 0,
            actorUserId: req.auth!.sub,
            auditId,
          },
        });
      }
      await connection.commit();
      return res.status(201).json({ id });
    } catch (error) {
      await connection.rollback();
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
        return sendError(res, 409, 'DUPLICATE_SUPPLIER', 'Supplier code already exists.');
      return next(error);
    } finally {
      connection.release();
    }
  },
);
const owner = (roles: string[]) => roles.some((role) => role.toLowerCase() === 'owner');
const validName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 191;
const validCode = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value);

managementRouter.get('/branches', requirePermission('branches.assign'), async (req, res, next) => {
  try {
    const auth = req.auth!;
    const [rows] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT b.id,b.code,b.name,b.timezone,b.status FROM branches b
       WHERE b.organization_id=? AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a
       WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?)) ORDER BY b.name`,
      [auth.org, owner(auth.roles) ? 1 : 0, auth.sub],
    );
    res.json({ branches: rows, canManage: owner(auth.roles) });
  } catch (error) {
    next(error);
  }
});
managementRouter.post('/branches', requirePermission('branches.assign'), async (req, res, next) => {
  const auth = req.auth!;
  if (!owner(auth.roles))
    return sendError(res, 403, 'FORBIDDEN', 'Only an owner can create branches');
  const { name, code, timezone = 'Asia/Karachi' } = req.body ?? {};
  if (!validName(name) || !validCode(code) || !validName(timezone))
    return sendError(res, 400, 'INVALID_BRANCH', 'Enter a branch name, code and timezone');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    return sendError(res, 400, 'INVALID_TIMEZONE', 'Enter a valid timezone');
  }
  const connection = await getMysqlPool().getConnection();
  const id = uuid(),
    stockLocationId = uuid(),
    at = new Date(),
    normalizedCode = code.toUpperCase();
  try {
    await connection.beginTransaction();
    await connection.query(
      'INSERT INTO branches(id,organization_id,code,name,timezone,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [id, auth.org, normalizedCode, name.trim(), timezone, 'active', at, at],
    );
    await connection.query(
      'INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [stockLocationId, auth.org, id, normalizedCode, name.trim(), 'branch', 'active', at, at],
    );
    await connection.query(
      'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      [uuid(), auth.org, auth.sub, id, at, at],
    );
    const auditId = uuid();
    await connection.query(
      'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [auditId, auth.org, auth.sub, 'branches.created', 'branch', id, '{}', at, at, at],
    );
    const eventId = uuid();
    const atIso = at.toISOString();
    await publishWebSyncEvent(connection, {
      id: eventId,
      organizationId: auth.org,
      branchId: id,
      actorUserId: auth.sub,
      eventType: 'branch.saved',
      aggregateType: 'branch',
      aggregateId: id,
      occurredAt: at,
      payload: {
        contractVersion: 2,
        organizationId: auth.org,
        branchId: id,
        deviceId: webOriginDeviceId(auth.org, id),
        sourceTransactionId: id,
        eventId,
        idempotencyKey: eventId,
        occurredAt: atIso,
        entityType: 'branch',
        entityId: id,
        operation: 'created',
        actorUserId: auth.sub,
        auditId,
        dependsOnEventIds: [],
        snapshot: {
          id,
          code: normalizedCode,
          name: name.trim(),
          timezone,
          status: 'active',
          stockLocationId,
          createdAt: atIso,
          updatedAt: atIso,
        },
      },
    });
    await connection.commit();
    return res.status(201).json({
      branch: { id, code: normalizedCode, name: name.trim(), timezone, status: 'active' },
    });
  } catch (error) {
    await connection.rollback();
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
      return sendError(
        res,
        409,
        'DUPLICATE_BRANCH',
        'Branch or stock location code already exists',
      );
    return next(error);
  } finally {
    connection.release();
  }
});
managementRouter.patch(
  '/branches/:id',
  requirePermission('branches.assign'),
  async (req, res, next) => {
    const auth = req.auth!;
    if (!owner(auth.roles))
      return sendError(res, 403, 'FORBIDDEN', 'Only an owner can edit branches');
    const { name, timezone, status } = req.body ?? {};
    if (!validName(name) || !validName(timezone) || !['active', 'inactive'].includes(status))
      return sendError(res, 400, 'INVALID_BRANCH', 'Enter a name, timezone and status');
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      return sendError(res, 400, 'INVALID_TIMEZONE', 'Enter a valid timezone');
    }
    const connection = await getMysqlPool().getConnection();
    try {
      const at = new Date();
      await connection.beginTransaction();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,code,created_at FROM branches WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, req.params.id],
      );
      if (!existing[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Branch not found');
      }
      await connection.query(
        'UPDATE branches SET name=?,timezone=?,status=?,updated_at=? WHERE organization_id=? AND id=?',
        [name.trim(), timezone, status, at, auth.org, req.params.id],
      );
      const auditId = uuid();
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          auditId,
          auth.org,
          auth.sub,
          'branches.updated',
          'branch',
          String(req.params.id),
          '{}',
          at,
          at,
          at,
        ],
      );
      const branchId = String(existing[0].id);
      const eventId = uuid();
      const atIso = at.toISOString();
      const createdAtIso = new Date(existing[0].created_at as string | Date).toISOString();
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId,
        actorUserId: auth.sub,
        eventType: 'branch.saved',
        aggregateType: 'branch',
        aggregateId: branchId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId,
          deviceId: webOriginDeviceId(auth.org, branchId),
          sourceTransactionId: branchId,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          entityType: 'branch',
          entityId: branchId,
          operation: 'updated',
          actorUserId: auth.sub,
          auditId,
          dependsOnEventIds: [],
          snapshot: {
            id: branchId,
            code: String(existing[0].code),
            name: name.trim(),
            timezone,
            status: status as 'active' | 'inactive',
            stockLocationId: null,
            createdAt: createdAtIso,
            updatedAt: atIso,
          },
        },
      });
      await connection.commit();
      return res.json({ ok: true });
    } catch (error) {
      await connection.rollback();
      return next(error);
    } finally {
      connection.release();
    }
  },
);

managementRouter.get('/recipes', requirePermission('recipes.view'), async (req, res, next) => {
  try {
    const org = req.auth!.org,
      pool = getMysqlPool();
    const [[recipes], [items], [variants], [ingredients], [categories]] = await Promise.all([
      pool.query<RowDataPacket[]>(
        `SELECT r.id,r.product_variant_id,r.version,r.yield_quantity,r.effective_at,r.status,
         p.name product_name,v.name variant_name FROM recipes r
         JOIN product_variants v ON v.organization_id=r.organization_id AND v.id=r.product_variant_id
         JOIN products p ON p.organization_id=v.organization_id AND p.id=v.product_id
         WHERE r.organization_id=? ORDER BY p.name,v.name,r.version DESC`,
        [org],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT i.recipe_id,i.ingredient_id,i.quantity,g.name,u.name unit_name FROM recipe_items i
         JOIN ingredients g ON g.organization_id=i.organization_id AND g.id=i.ingredient_id
         JOIN units u ON u.organization_id=g.organization_id AND u.id=g.base_unit_id
         WHERE i.organization_id=? ORDER BY g.name`,
        [org],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT v.id,v.name,v.code,(v.created_at >= UTC_TIMESTAMP() - INTERVAL 7 DAY) is_new,p.name product_name FROM product_variants v JOIN products p
         ON p.organization_id=v.organization_id AND p.id=v.product_id
         WHERE v.organization_id=? AND v.is_active=1 AND p.is_active=1 ORDER BY p.name,v.name`,
        [org],
      ),
      pool.query<RowDataPacket[]>(
        `SELECT g.id,g.name,u.name unit_name FROM ingredients g JOIN units u
         ON u.organization_id=g.organization_id AND u.id=g.base_unit_id
         WHERE g.organization_id=? AND g.is_active=1 ORDER BY g.name`,
        [org],
      ),
      pool.query<RowDataPacket[]>(
        'SELECT id,name FROM product_categories WHERE organization_id=? ORDER BY name',
        [org],
      ),
    ]);
    res.json({
      recipes: recipes.map((r) => ({ ...r, items: items.filter((i) => i.recipe_id === r.id) })),
      variants,
      ingredients,
      categories,
    });
  } catch (error) {
    next(error);
  }
});
managementRouter.post('/products', requirePermission('products.create'), async (req, res, next) => {
  const {
    name,
    code,
    variantName = 'Regular',
    priceMinor,
    categoryId = null,
    categoryName = '',
    kitchenPrintEnabled = false,
  } = req.body ?? {};
  if (
    !validName(name) ||
    !validCode(code) ||
    !validName(variantName) ||
    typeof priceMinor !== 'string' ||
    !/^\d{1,14}$/.test(priceMinor) ||
    typeof kitchenPrintEnabled !== 'boolean' ||
    (categoryId !== null && typeof categoryId !== 'string') ||
    (categoryName !== '' && !validName(categoryName)) ||
    (categoryId && categoryName)
  )
    return sendError(res, 400, 'INVALID_PRODUCT', 'Enter a product name, code and valid price');
  const connection = await getMysqlPool().getConnection();
  const auth = req.auth!,
    id = uuid(),
    variantId = uuid(),
    at = new Date();
  try {
    await connection.beginTransaction();
    let selectedCategory = categoryId;
    let categorySnapshot: {
      id: string;
      name: string;
      sortOrder: number;
      createdAt: string;
      updatedAt: string;
    } | null = null;
    if (selectedCategory) {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,sort_order,created_at,updated_at FROM product_categories WHERE organization_id=? AND id=?',
        [auth.org, selectedCategory],
      );
      if (!rows.length) {
        await connection.rollback();
        return sendError(
          res,
          400,
          'INVALID_CATEGORY',
          'Category does not belong to this organization',
        );
      }
      categorySnapshot = {
        id: String(rows[0]!.id),
        name: String(rows[0]!.name),
        sortOrder: Number(rows[0]!.sort_order ?? 0),
        createdAt: new Date(rows[0]!.created_at as string | Date).toISOString(),
        updatedAt: new Date(rows[0]!.updated_at as string | Date).toISOString(),
      };
    } else if (categoryName) {
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT id,name,sort_order,created_at,updated_at FROM product_categories WHERE organization_id=? AND name=? FOR UPDATE',
        [auth.org, categoryName.trim()],
      );
      selectedCategory = rows[0]?.id ?? uuid();
      if (!rows.length) {
        await connection.query(
          'INSERT INTO product_categories(id,organization_id,parent_id,name,sort_order,created_at,updated_at) VALUES(?,?,NULL,?,0,?,?)',
          [selectedCategory, auth.org, categoryName.trim(), at, at],
        );
        categorySnapshot = {
          id: selectedCategory,
          name: categoryName.trim(),
          sortOrder: 0,
          createdAt: at.toISOString(),
          updatedAt: at.toISOString(),
        };
      } else {
        categorySnapshot = {
          id: String(rows[0]!.id),
          name: String(rows[0]!.name),
          sortOrder: Number(rows[0]!.sort_order ?? 0),
          createdAt: new Date(rows[0]!.created_at as string | Date).toISOString(),
          updatedAt: new Date(rows[0]!.updated_at as string | Date).toISOString(),
        };
      }
    }
    const productCode = code.trim().toUpperCase();
    const variantCode = `${productCode}-REG`;
    await connection.query(
      "INSERT INTO products(id,organization_id,category_id,code,name,product_type,is_active,kitchen_print_enabled,created_at,updated_at) VALUES(?,?,?,?,?,'prepared',1,?,?,?)",
      [
        id,
        auth.org,
        selectedCategory,
        productCode,
        name.trim(),
        kitchenPrintEnabled ? 1 : 0,
        at,
        at,
      ],
    );
    await connection.query(
      'INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)',
      [variantId, auth.org, id, variantCode, variantName.trim(), priceMinor, at, at],
    );
    const auditId = uuid();
    await connection.query(
      'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        auditId,
        auth.org,
        auth.sub,
        'products.created',
        'product',
        id,
        JSON.stringify({ variantId }),
        at,
        at,
        at,
      ],
    );
    const eventBranchId = await resolveWebEventBranchId(connection, auth.org, auth.branch);
    if (eventBranchId) {
      const eventId = uuid();
      const atIso = at.toISOString();
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId: eventBranchId,
        actorUserId: auth.sub,
        eventType: 'product.created',
        aggregateType: 'product',
        aggregateId: id,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: eventBranchId,
          deviceId: webOriginDeviceId(auth.org, eventBranchId),
          sourceTransactionId: id,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          entityType: 'product',
          entityId: id,
          operation: 'created',
          actorUserId: auth.sub,
          auditId,
          dependsOnEventIds: [],
          snapshot: {
            id,
            code: productCode,
            name: name.trim(),
            productType: 'prepared',
            isActive: true,
            category: categorySnapshot,
            variant: {
              id: variantId,
              code: variantCode,
              name: variantName.trim(),
              priceMinor: Number(priceMinor),
              isActive: true,
            },
            createdAt: atIso,
            updatedAt: atIso,
          },
        },
      });
    }
    await connection.commit();
    return res.status(201).json({ id, variantId });
  } catch (error) {
    await connection.rollback();
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
      return sendError(
        res,
        409,
        'DUPLICATE_PRODUCT',
        'Product code or category already exists. Refresh and retry.',
      );
    return next(error);
  } finally {
    connection.release();
  }
});
managementRouter.post('/recipes', requirePermission('recipes.create'), async (req, res, next) => {
  const { variantId, items } = req.body ?? {};
  if (
    typeof variantId !== 'string' ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > 200 ||
    items.some(
      (i: { ingredientId?: unknown; quantity?: unknown }) =>
        !i ||
        typeof i.ingredientId !== 'string' ||
        typeof i.quantity !== 'string' ||
        !/^\d{1,12}(\.\d{1,6})?$/.test(i.quantity) ||
        parseScaledDecimal(i.quantity) <= 0n,
    ) ||
    new Set(items.map((i: { ingredientId: string }) => i.ingredientId)).size !== items.length
  )
    return sendError(
      res,
      400,
      'INVALID_RECIPE',
      'Select a variant and unique ingredients with positive quantities',
    );
  const auth = req.auth!,
    connection = await getMysqlPool().getConnection(),
    id = uuid(),
    at = new Date();
  try {
    await connection.beginTransaction();
    const [variants] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM product_variants WHERE organization_id=? AND id=? AND is_active=1 FOR UPDATE',
      [auth.org, variantId],
    );
    if (!variants.length) {
      await connection.rollback();
      return sendError(res, 400, 'INVALID_VARIANT', 'Product variant is unavailable');
    }
    const [versions] = await connection.query<RowDataPacket[]>(
      'SELECT COALESCE(MAX(version),0) version FROM recipes WHERE organization_id=? AND product_variant_id=?',
      [auth.org, variantId],
    );
    const version = Number(versions[0]!.version) + 1;
    const recipeSyncItems: Array<{
      id: string;
      ingredientId: string;
      baseUnitId: string;
      quantityScaled: number;
    }> = [];
    for (const item of items as { ingredientId: string; quantity: string }[]) {
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id,base_unit_id FROM ingredients WHERE organization_id=? AND id=? AND is_active=1',
        [auth.org, item.ingredientId],
      );
      if (!found.length) {
        await connection.rollback();
        return sendError(res, 400, 'INVALID_INGREDIENT', 'An ingredient is unavailable');
      }
      recipeSyncItems.push({
        id: uuid(),
        ingredientId: item.ingredientId,
        baseUnitId: String(found[0]!.base_unit_id),
        quantityScaled: Number(parseScaledDecimal(item.quantity)),
      });
    }
    await connection.query(
      'INSERT INTO recipes(id,organization_id,product_variant_id,version,yield_quantity,effective_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [id, auth.org, variantId, version, '1', at, 'active', at, at],
    );
    for (const item of recipeSyncItems)
      await connection.query(
        'INSERT INTO recipe_items(id,organization_id,recipe_id,ingredient_id,quantity,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [
          item.id,
          auth.org,
          id,
          item.ingredientId,
          formatScaledDecimal(BigInt(item.quantityScaled)),
          at,
          at,
        ],
      );
    const auditId = uuid();
    await connection.query(
      'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        auditId,
        auth.org,
        auth.sub,
        'recipes.created',
        'recipe',
        id,
        JSON.stringify({ version }),
        at,
        at,
        at,
      ],
    );
    const branchId = await resolveWebEventBranchId(connection, auth.org, auth.branch);
    if (branchId) {
      const eventId = uuid();
      const atIso = at.toISOString();
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId,
        actorUserId: auth.sub,
        eventType: 'recipe.version.created',
        aggregateType: 'recipe',
        aggregateId: id,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId,
          deviceId: webOriginDeviceId(auth.org, branchId),
          sourceTransactionId: id,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          entityType: 'recipe',
          entityId: id,
          operation: 'version_created',
          actorUserId: auth.sub,
          auditId,
          dependsOnEventIds: [],
          snapshot: {
            id,
            productVariantId: variantId,
            version,
            status: 'active',
            yieldQuantityScaled: 1_000_000,
            effectiveAt: atIso,
            items: recipeSyncItems,
          },
        },
      });
    }
    await connection.commit();
    return res.status(201).json({ id, version });
  } catch (error) {
    await connection.rollback();
    return next(error);
  } finally {
    connection.release();
  }
});
managementRouter.patch(
  '/recipes/:id',
  requirePermission('recipes.update'),
  async (req, res, next) => {
    const { status } = req.body ?? {};
    if (!['active', 'inactive'].includes(status))
      return sendError(res, 400, 'INVALID_STATUS', 'Invalid recipe status');
    const connection = await getMysqlPool().getConnection();
    try {
      const at = new Date();
      await connection.beginTransaction();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM recipes WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, req.params.id],
      );
      if (!existing[0]) {
        await connection.rollback();
        return sendError(res, 404, 'NOT_FOUND', 'Recipe not found');
      }
      await connection.query(
        'UPDATE recipes SET status=?,updated_at=? WHERE organization_id=? AND id=?',
        [status, at, req.auth!.org, req.params.id],
      );
      const recipeId = String(existing[0].id);
      const auditId = uuid();
      await connection.query(
        'INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          'recipes.status.changed',
          'recipe',
          recipeId,
          JSON.stringify({ status }),
          at,
          at,
          at,
        ],
      );
      const branchId = await resolveWebEventBranchId(connection, req.auth!.org, req.auth!.branch);
      if (branchId) {
        const eventId = uuid();
        const atIso = at.toISOString();
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: req.auth!.org,
          branchId,
          actorUserId: req.auth!.sub,
          eventType: 'recipe.status.updated',
          aggregateType: 'recipe',
          aggregateId: recipeId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: recipeId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: atIso,
            entityType: 'recipe',
            entityId: recipeId,
            operation: 'status_updated',
            actorUserId: req.auth!.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              id: recipeId,
              status: status as 'active' | 'inactive',
              updatedAt: atIso,
            },
          },
        });
      }
      await connection.commit();
      return res.json({ ok: true });
    } catch (error) {
      await connection.rollback();
      return next(error);
    } finally {
      connection.release();
    }
  },
);
