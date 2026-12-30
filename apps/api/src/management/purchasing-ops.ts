import { Router, type Request } from 'express';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { requirePermission, sendError } from '../auth/middleware.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import {
  publishWebSyncEvent,
  resolveWebEventBranchId,
  webOriginDeviceId,
} from '../sync/web-publish.js';
import { resolveAuthorizedLocation } from './inventory-ops.js';

export const purchasingOpsRouter = Router();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const decimal6Pattern = /^\d{1,12}(\.\d{1,6})?$/;
const uintMinorPattern = /^\d{1,15}$/;
const SCALE = 1_000_000n;
const isOwner = (roles: string[]) => roles.some((r) => r.toLowerCase() === 'owner');

function normalizeUuid(value: unknown): string | null {
  return typeof value === 'string' && uuidPattern.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}
function parsePosDec6(value: unknown): bigint | null {
  if (typeof value !== 'string' || !decimal6Pattern.test(value.trim())) return null;
  const v = parseScaledDecimal(value.trim());
  return v > 0n ? v : null;
}
function parseNonNegDec6(value: unknown): bigint | null {
  if (typeof value !== 'string' || !decimal6Pattern.test(value.trim())) return null;
  const v = parseScaledDecimal(value.trim());
  return v >= 0n ? v : null;
}
function parseMinor(value: unknown): bigint | null {
  if (typeof value === 'string' && uintMinorPattern.test(value.trim())) {
    return BigInt(value.trim());
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  return null;
}
function parseMysqlDecimal6(raw: unknown): bigint {
  const s = String(raw ?? '0').trim();
  const normalized = s.includes('.') ? s.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') : s;
  return parseScaledDecimal(normalized);
}
function safeInt(value: bigint, label: string): number {
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds the supported safe integer range.`);
  }
  return Number(value);
}

class PurchasingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function ensureBalanceRows(
  connection: PoolConnection,
  orgId: string,
  locationId: string,
  ingredientId: string,
  at: Date,
) {
  await connection.query(
    `INSERT IGNORE INTO inventory_balances(id,organization_id,location_id,ingredient_id,quantity,updated_at)
     VALUES(?,?,?,?,0,?)`,
    [uuid(), orgId, locationId, ingredientId, at],
  );
  await connection.query(
    `INSERT IGNORE INTO inventory_costs(id,organization_id,location_id,ingredient_id,quantity,average_cost_paisa,inventory_value_minor,updated_at)
     VALUES(?,?,?,?,0,0,0,?)`,
    [uuid(), orgId, locationId, ingredientId, at],
  );
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT b.quantity, c.average_cost_paisa, c.inventory_value_minor
     FROM inventory_balances b
     JOIN inventory_costs c
       ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
     WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
    [orgId, locationId, ingredientId],
  );
  if (!rows[0]) throw new PurchasingError(500, 'BALANCE_INIT_FAILED', 'Balance init failed.');
  return {
    quantity: parseScaledDecimal(String(rows[0].quantity)),
    wac: parseScaledDecimal(String(rows[0].average_cost_paisa)),
    valueMinor: BigInt(String(rows[0].inventory_value_minor)),
  };
}

async function allowedLocationFilter(req: Request) {
  const auth = req.auth!;
  const [branches] = await getMysqlPool().query<RowDataPacket[]>(
    `SELECT b.id FROM branches b WHERE b.organization_id=? AND b.status='active'
     AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?))`,
    [auth.org, isOwner(auth.roles) ? 1 : 0, auth.sub],
  );
  const branchIds = branches.map((b) => String(b.id));
  const includeWarehouses = isOwner(auth.roles) || auth.permissions.includes('purchases.warehouse');
  if (!branchIds.length && !includeWarehouses) return null;
  const sql = includeWarehouses
    ? branchIds.length
      ? `(l.branch_id IN (${branchIds.map(() => '?').join(',')}) OR l.branch_id IS NULL)`
      : 'l.branch_id IS NULL'
    : `l.branch_id IN (${branchIds.map(() => '?').join(',')})`;
  return { sql, params: branchIds };
}

async function resolveConversionFactor(
  connection: PoolConnection,
  orgId: string,
  baseUnitId: string,
  purchaseUnitId: string | null,
  explicitFactor: unknown,
): Promise<bigint> {
  if (!purchaseUnitId || purchaseUnitId === baseUnitId) {
    if (explicitFactor !== undefined && explicitFactor !== null) {
      const f = parsePosDec6(explicitFactor);
      if (f !== SCALE) {
        throw new PurchasingError(
          400,
          'INVALID_CONVERSION',
          'Base unit receipts must use conversionFactor 1.',
        );
      }
    }
    return SCALE;
  }
  const [units] = await connection.query<RowDataPacket[]>(
    'SELECT id FROM units WHERE organization_id=? AND id=?',
    [orgId, purchaseUnitId],
  );
  if (!units.length) {
    throw new PurchasingError(400, 'UNIT_INVALID', 'Purchase unit not found in organization.');
  }
  if (explicitFactor !== undefined && explicitFactor !== null) {
    const f = parsePosDec6(explicitFactor);
    if (!f) {
      throw new PurchasingError(
        400,
        'INVALID_CONVERSION',
        'conversionFactor must be a positive decimal (up to 6 decimals).',
      );
    }
    return f;
  }
  const [conv] = await connection.query<RowDataPacket[]>(
    'SELECT factor FROM unit_conversions WHERE organization_id=? AND from_unit_id=? AND to_unit_id=? LIMIT 1',
    [orgId, purchaseUnitId, baseUnitId],
  );
  if (!conv[0]) {
    throw new PurchasingError(
      400,
      'CONVERSION_REQUIRED',
      'Configure a unit conversion or pass conversionFactor for this purchase unit.',
    );
  }
  return parseMysqlDecimal6(conv[0].factor);
}

async function latestEventId(
  connection: PoolConnection,
  orgId: string,
  aggregateId: string,
  eventType: string,
): Promise<string | null> {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT id FROM sync_events WHERE organization_id=? AND aggregate_id=? AND event_type=? ORDER BY occurred_at DESC LIMIT 1',
    [orgId, aggregateId, eventType],
  );
  return rows[0] ? String(rows[0].id) : null;
}

// --- Suppliers ---

purchasingOpsRouter.get(
  '/suppliers',
  requirePermission('suppliers.view'),
  async (req, res, next) => {
    try {
      const [suppliers] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,code,name,status,category,contact_person,phone,email,address,tax_registration,
        notes,payment_terms_days,is_active,created_at,updated_at
       FROM suppliers WHERE organization_id=? ORDER BY name`,
        [req.auth!.org],
      );
      return res.json({ suppliers });
    } catch (error) {
      return next(error);
    }
  },
);

purchasingOpsRouter.patch(
  '/suppliers/:id',
  requirePermission('suppliers.update'),
  async (req, res, next) => {
    const supplierId = normalizeUuid(req.params.id);
    if (!supplierId) return sendError(res, 400, 'INVALID_SUPPLIER_ID', 'Invalid supplier ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM suppliers WHERE organization_id=? AND id=? FOR UPDATE',
        [req.auth!.org, supplierId],
      );
      const current = rows[0];
      if (!current) {
        throw new PurchasingError(404, 'SUPPLIER_NOT_FOUND', 'Supplier not found.');
      }
      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 191)
          : String(current.name);
      const status =
        body.status === 'active' || body.status === 'inactive'
          ? String(body.status)
          : String(current.status);
      const optStr = (key: string, prev: unknown, max = 191) => {
        if (!(key in body)) return prev === null || prev === undefined ? null : String(prev);
        if (body[key] === null || body[key] === '') return null;
        return typeof body[key] === 'string' ? body[key].trim().slice(0, max) || null : null;
      };
      const category = optStr('category', current.category);
      const contactPerson = optStr('contactPerson', current.contact_person);
      const phone = optStr('phone', current.phone);
      const email = optStr('email', current.email);
      const address = optStr('address', current.address, 2000);
      const taxRegistration = optStr('taxRegistration', current.tax_registration);
      const notes = optStr('notes', current.notes, 2000);
      const paymentTermsDays =
        'paymentTermsDays' in body
          ? Number.isInteger(body.paymentTermsDays) && Number(body.paymentTermsDays) >= 0
            ? Number(body.paymentTermsDays)
            : -1
          : Number(current.payment_terms_days ?? 0);
      if (paymentTermsDays < 0) {
        throw new PurchasingError(
          400,
          'INVALID_PAYMENT_TERMS',
          'paymentTermsDays must be a non-negative integer.',
        );
      }

      const at = new Date();
      await connection.query(
        `UPDATE suppliers SET name=?,status=?,is_active=?,category=?,contact_person=?,phone=?,email=?,
          address=?,tax_registration=?,notes=?,payment_terms_days=?,updated_at=?
         WHERE organization_id=? AND id=?`,
        [
          name,
          status,
          status === 'active' ? 1 : 0,
          category,
          contactPerson,
          phone,
          email,
          address,
          taxRegistration,
          notes,
          paymentTermsDays,
          at,
          req.auth!.org,
          supplierId,
        ],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'suppliers.updated','supplier',?,?,?,?,?)`,
        [auditId, req.auth!.org, req.auth!.sub, supplierId, JSON.stringify({ status }), at, at, at],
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
          aggregateId: supplierId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: supplierId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: at.toISOString(),
            supplierId,
            changeType: 'updated',
            code: String(current.code),
            name,
            status,
            category,
            contactPerson,
            phone,
            email,
            address,
            taxRegistration,
            notes,
            paymentTermsDays,
            actorUserId: req.auth!.sub,
            auditId,
          },
        });
      }
      await connection.commit();
      return res.json({ id: supplierId, status, name });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Purchase Orders ---

purchasingOpsRouter.get(
  '/purchase-orders',
  requirePermission('purchases.view'),
  async (req, res, next) => {
    try {
      const filter = await allowedLocationFilter(req);
      if (!filter) return res.json({ purchaseOrders: [] });
      const [orders] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT po.id,po.order_number,po.supplier_id,s.name supplier_name,po.destination_location_id,
          l.name location_name,po.status,po.ordered_at,po.expected_at,po.notes,po.currency_code,
          po.created_by,po.approved_by
         FROM purchase_orders po
         JOIN suppliers s ON s.organization_id=po.organization_id AND s.id=po.supplier_id
         JOIN stock_locations l ON l.organization_id=po.organization_id AND l.id=po.destination_location_id
         WHERE po.organization_id=? AND ${filter.sql}
         ORDER BY po.ordered_at DESC,po.id DESC LIMIT 200`,
        [req.auth!.org, ...filter.params],
      );
      if (!orders.length) return res.json({ purchaseOrders: [] });
      const ids = orders.map((o) => String(o.id));
      const [items] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT poi.id,poi.purchase_order_id,poi.ingredient_id,i.name ingredient_name,
          poi.quantity,poi.received_quantity,poi.purchase_quantity,poi.purchase_unit_id,
          poi.base_unit_id,poi.conversion_factor,poi.unit_cost_paisa
         FROM purchase_order_items poi
         JOIN ingredients i ON i.organization_id=poi.organization_id AND i.id=poi.ingredient_id
         WHERE poi.organization_id=? AND poi.purchase_order_id IN (${ids.map(() => '?').join(',')})
         ORDER BY i.name`,
        [req.auth!.org, ...ids],
      );
      return res.json({
        purchaseOrders: orders.map((o) => ({
          ...o,
          items: items.filter((item) => item.purchase_order_id === o.id),
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

purchasingOpsRouter.post(
  '/purchase-orders',
  requirePermission('purchases.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedPoId =
      body.purchaseOrderId !== undefined ? normalizeUuid(body.purchaseOrderId) : null;
    if (body.purchaseOrderId !== undefined && !providedPoId) {
      return sendError(res, 400, 'INVALID_PO_ID', 'purchaseOrderId must be a valid UUID.');
    }
    const supplierId = normalizeUuid(body.supplierId);
    const rawLines = body.lines;
    if (!supplierId || !Array.isArray(rawLines) || !rawLines.length || rawLines.length > 200) {
      return sendError(res, 400, 'INVALID_PO', 'Provide a valid supplierId and 1–200 order lines.');
    }
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) || null : null;
    const expectedAt =
      typeof body.expectedAt === 'string' && body.expectedAt.trim()
        ? new Date(body.expectedAt)
        : null;
    if (expectedAt && !Number.isFinite(expectedAt.getTime())) {
      return sendError(res, 400, 'INVALID_EXPECTED_DATE', 'Invalid expectedAt timestamp.');
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const loc = await resolveAuthorizedLocation(connection, req, body.locationId, body.branchId, {
        allowWarehouse: true,
        warehousePermission: 'purchases.warehouse',
      });
      const poId = providedPoId ?? uuid();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,order_number,status,destination_location_id FROM purchase_orders WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, poId],
      );
      if (existing[0]) {
        await connection.commit();
        return res.json({
          purchaseOrderId: String(existing[0].id),
          orderNumber: String(existing[0].order_number),
          status: String(existing[0].status),
          alreadyCreated: true,
        });
      }

      const [suppliers] = await connection.query<RowDataPacket[]>(
        "SELECT id,status FROM suppliers WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
        [auth.org, supplierId],
      );
      if (!suppliers.length) {
        throw new PurchasingError(400, 'SUPPLIER_INVALID', 'Active supplier not found.');
      }
      const [orgs] = await connection.query<RowDataPacket[]>(
        'SELECT currency_code FROM organizations WHERE id=?',
        [auth.org],
      );
      const currencyCode = String(orgs[0]?.currency_code ?? 'PKR');
      const at = new Date();
      const orderNumber =
        typeof body.orderNumber === 'string' && body.orderNumber.trim()
          ? body.orderNumber.trim().slice(0, 64)
          : `PO-${poId.slice(0, 8).toUpperCase()}`;

      const seen = new Set<string>();
      const prepared: Array<{
        id: string;
        ingredientId: string;
        baseUnitId: string;
        orderedQuantityScaled: bigint;
        purchaseQuantityScaled: bigint;
        purchaseUnitId: string | null;
        conversionFactorScaled: bigint;
        unitCostScaled: bigint;
      }> = [];
      for (const raw of rawLines as Array<Record<string, unknown>>) {
        const ingredientId = normalizeUuid(raw?.ingredientId);
        const purchaseQty = parsePosDec6(raw?.purchaseQuantity ?? raw?.quantity);
        const unitCost = parseNonNegDec6(raw?.unitCostPaisa ?? '0');
        const purchaseUnitId =
          raw?.purchaseUnitId !== undefined && raw.purchaseUnitId !== null
            ? normalizeUuid(raw.purchaseUnitId)
            : null;
        if (!ingredientId || !purchaseQty || unitCost === null || seen.has(ingredientId)) {
          throw new PurchasingError(
            400,
            'INVALID_PO_LINE',
            'Each line needs a unique ingredientId, positive quantity, and non-negative unitCostPaisa.',
          );
        }
        seen.add(ingredientId);
        const [ingRows] = await connection.query<RowDataPacket[]>(
          'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
          [auth.org, ingredientId],
        );
        if (!ingRows[0] || Number(ingRows[0].is_active) !== 1) {
          throw new PurchasingError(400, 'INGREDIENT_INVALID', 'Active ingredient not found.');
        }
        const baseUnitId = String(ingRows[0].base_unit_id);
        const factor = await resolveConversionFactor(
          connection,
          auth.org,
          baseUnitId,
          purchaseUnitId,
          raw.conversionFactor,
        );
        const orderedQty = roundHalfUp(purchaseQty * factor, SCALE);
        if (orderedQty <= 0n) {
          throw new PurchasingError(400, 'INVALID_PO_LINE', 'Converted quantity must be positive.');
        }
        prepared.push({
          id: uuid(),
          ingredientId,
          baseUnitId,
          orderedQuantityScaled: orderedQty,
          purchaseQuantityScaled: purchaseQty,
          purchaseUnitId,
          conversionFactorScaled: factor,
          unitCostScaled: unitCost,
        });
      }

      await connection.query(
        `INSERT INTO purchase_orders(id,organization_id,supplier_id,destination_location_id,order_number,
          status,ordered_at,expected_at,notes,currency_code,created_by,device_id,created_at,updated_at)
         VALUES(?,?,?,?,?,'draft',?,?,?,?,?,NULL,?,?)`,
        [
          poId,
          auth.org,
          supplierId,
          loc.id,
          orderNumber,
          at,
          expectedAt,
          notes,
          currencyCode,
          auth.sub,
          at,
          at,
        ],
      );
      for (const line of prepared) {
        await connection.query(
          `INSERT INTO purchase_order_items(id,organization_id,purchase_order_id,ingredient_id,quantity,
            received_quantity,purchase_quantity,purchase_unit_id,base_unit_id,conversion_factor,unit_cost_paisa,created_at,updated_at)
           VALUES(?,?,?,?,?,0,?,?,?,?,?,?,?)`,
          [
            line.id,
            auth.org,
            poId,
            line.ingredientId,
            formatScaledDecimal(line.orderedQuantityScaled),
            formatScaledDecimal(line.purchaseQuantityScaled),
            line.purchaseUnitId,
            line.baseUnitId,
            formatScaledDecimal(line.conversionFactorScaled),
            formatScaledDecimal(line.unitCostScaled),
            at,
            at,
          ],
        );
      }
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'purchases.create','purchase_order',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          poId,
          JSON.stringify({ orderNumber, lineCount: prepared.length }),
          at,
          at,
          at,
        ],
      );
      await publishWebSyncEvent(connection, {
        id: poId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'purchase_order.created',
        aggregateType: 'purchase_order',
        aggregateId: poId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: poId,
          eventId: poId,
          idempotencyKey: poId,
          occurredAt: at.toISOString(),
          purchaseOrderId: poId,
          orderNumber,
          supplierId,
          stockLocationId: loc.id,
          expectedAt: expectedAt ? expectedAt.toISOString() : null,
          notes,
          status: 'draft',
          currencyCode,
          createdBy: auth.sub,
          auditId,
          dependsOnEventId: null,
          lines: prepared.map((l) => ({
            id: l.id,
            ingredientId: l.ingredientId,
            baseUnitId: l.baseUnitId,
            orderedQuantityScaled: safeInt(l.orderedQuantityScaled, 'Ordered quantity'),
            purchaseQuantityScaled: safeInt(l.purchaseQuantityScaled, 'Purchase quantity'),
            purchaseUnitId: l.purchaseUnitId,
            conversionFactorScaled: safeInt(l.conversionFactorScaled, 'Conversion factor'),
            unitCostScaled: safeInt(l.unitCostScaled, 'Unit cost'),
          })),
        },
      });
      await connection.commit();
      return res.status(201).json({
        purchaseOrderId: poId,
        orderNumber,
        status: 'draft',
        locationId: loc.id,
        lineCount: prepared.length,
        alreadyCreated: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        return sendError(res, 409, 'DUPLICATE_PO', 'Purchase order number already exists.');
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

purchasingOpsRouter.post(
  '/purchase-orders/:id/approve',
  requirePermission('purchases.approve'),
  async (req, res, next) => {
    const poId = normalizeUuid(req.params.id);
    if (!poId) return sendError(res, 400, 'INVALID_PO_ID', 'Invalid purchase order ID.');
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM purchase_orders WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, poId],
      );
      const po = rows[0];
      if (!po) throw new PurchasingError(404, 'PO_NOT_FOUND', 'Purchase order not found.');
      const loc = await resolveAuthorizedLocation(
        connection,
        req,
        String(po.destination_location_id),
        null,
        { allowWarehouse: true, warehousePermission: 'purchases.warehouse' },
      );
      if (String(po.status) === 'approved') {
        await connection.commit();
        return res.json({ purchaseOrderId: poId, status: 'approved', alreadyApproved: true });
      }
      if (String(po.status) !== 'draft') {
        throw new PurchasingError(409, 'PO_STATE', 'Only draft purchase orders can be approved.');
      }
      const at = new Date();
      await connection.query(
        "UPDATE purchase_orders SET status='approved',approved_by=?,updated_at=? WHERE organization_id=? AND id=?",
        [auth.sub, at, auth.org, poId],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'purchases.approve','purchase_order',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          poId,
          JSON.stringify({ orderNumber: po.order_number }),
          at,
          at,
          at,
        ],
      );
      const createdEventId =
        (await latestEventId(connection, auth.org, poId, 'purchase_order.created')) ?? poId;
      const eventId = uuid();
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'purchase_order.approved',
        aggregateType: 'purchase_order',
        aggregateId: poId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: poId,
          eventId,
          idempotencyKey: eventId,
          occurredAt: at.toISOString(),
          purchaseOrderId: poId,
          orderNumber: String(po.order_number),
          supplierId: String(po.supplier_id),
          stockLocationId: loc.id,
          previousStatus: 'draft',
          status: 'approved',
          approvedBy: auth.sub,
          auditId,
          dependsOnEventId: createdEventId,
        },
      });
      await connection.commit();
      return res.json({ purchaseOrderId: poId, status: 'approved', alreadyApproved: false });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Purchase Receiving ---

purchasingOpsRouter.get(
  '/purchases',
  requirePermission('purchases.view'),
  async (req, res, next) => {
    try {
      const filter = await allowedLocationFilter(req);
      if (!filter) return res.json({ purchases: [] });
      const [invoices] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT pi.id,pi.invoice_number,pi.supplier_id,s.name supplier_name,pi.destination_location_id,
        l.name location_name,pi.purchase_order_id,pi.discount_minor,pi.tax_minor,pi.charges_minor,
        pi.total_minor,pi.currency_code,pi.status,pi.invoiced_at
       FROM purchase_invoices pi
       JOIN suppliers s ON s.organization_id=pi.organization_id AND s.id=pi.supplier_id
       JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
       WHERE pi.organization_id=? AND ${filter.sql}
       ORDER BY pi.invoiced_at DESC,pi.id DESC LIMIT 200`,
        [req.auth!.org, ...filter.params],
      );
      if (!invoices.length) return res.json({ purchases: [] });
      const ids = invoices.map((i) => String(i.id));
      const [items] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT pii.id,pii.purchase_invoice_id,pii.ingredient_id,i.name ingredient_name,
        pii.quantity,pii.unit_cost_paisa,pii.line_total_minor,pii.purchase_quantity,
        pii.purchase_unit_id,pii.conversion_factor,pii.movement_id
       FROM purchase_invoice_items pii
       JOIN ingredients i ON i.organization_id=pii.organization_id AND i.id=pii.ingredient_id
       WHERE pii.organization_id=? AND pii.purchase_invoice_id IN (${ids.map(() => '?').join(',')})
       ORDER BY i.name`,
        [req.auth!.org, ...ids],
      );
      return res.json({
        purchases: invoices.map((inv) => ({
          ...inv,
          items: items.filter((item) => item.purchase_invoice_id === inv.id),
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

purchasingOpsRouter.post(
  '/purchases/receive',
  requirePermission('purchases.receive'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedReceiptId = body.receiptId !== undefined ? normalizeUuid(body.receiptId) : null;
    if (body.receiptId !== undefined && !providedReceiptId) {
      return sendError(res, 400, 'INVALID_RECEIPT_ID', 'receiptId must be a valid UUID.');
    }
    const supplierId = normalizeUuid(body.supplierId);
    const purchaseOrderId =
      body.purchaseOrderId !== undefined && body.purchaseOrderId !== null
        ? normalizeUuid(body.purchaseOrderId)
        : null;
    if (body.purchaseOrderId !== undefined && body.purchaseOrderId !== null && !purchaseOrderId) {
      return sendError(res, 400, 'INVALID_PO_ID', 'purchaseOrderId must be a valid UUID.');
    }
    const invoiceNumber =
      typeof body.invoiceNumber === 'string' ? body.invoiceNumber.trim().slice(0, 128) : '';
    const discountMinor = parseMinor(body.discountMinor ?? '0');
    const taxMinor = parseMinor(body.taxMinor ?? '0');
    const chargesMinor = parseMinor(body.additionalChargesMinor ?? '0');
    const rawLines = body.lines;
    if (
      !supplierId ||
      !invoiceNumber ||
      discountMinor === null ||
      taxMinor === null ||
      chargesMinor === null ||
      !Array.isArray(rawLines) ||
      !rawLines.length ||
      rawLines.length > 200
    ) {
      return sendError(
        res,
        400,
        'INVALID_RECEIPT',
        'Provide supplierId, invoiceNumber, valid minor amounts, and 1–200 lines.',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const loc = await resolveAuthorizedLocation(connection, req, body.locationId, body.branchId, {
        allowWarehouse: true,
        warehousePermission: 'purchases.warehouse',
      });
      const receiptId = providedReceiptId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,invoice_number,total_minor,destination_location_id,supplier_id FROM purchase_invoices WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, receiptId],
      );
      if (existing[0]) {
        if (
          String(existing[0].destination_location_id).toLowerCase() !== loc.id.toLowerCase() ||
          String(existing[0].supplier_id).toLowerCase() !== supplierId
        ) {
          throw new PurchasingError(
            409,
            'RECEIPT_ID_CONFLICT',
            'receiptId already belongs to another supplier or location.',
          );
        }
        await connection.commit();
        return res.json({
          receiptId: String(existing[0].id),
          invoiceNumber: String(existing[0].invoice_number),
          totalMinor: String(existing[0].total_minor),
          alreadyReceived: true,
        });
      }

      const [suppliers] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM suppliers WHERE organization_id=? AND id=? AND status='active' FOR UPDATE",
        [auth.org, supplierId],
      );
      if (!suppliers.length) {
        throw new PurchasingError(400, 'SUPPLIER_INVALID', 'Active supplier not found.');
      }

      let poRow: RowDataPacket | null = null;
      if (purchaseOrderId) {
        const [poRows] = await connection.query<RowDataPacket[]>(
          'SELECT * FROM purchase_orders WHERE organization_id=? AND id=? FOR UPDATE',
          [auth.org, purchaseOrderId],
        );
        poRow = poRows[0] ?? null;
        if (!poRow) {
          throw new PurchasingError(404, 'PO_NOT_FOUND', 'Purchase order not found.');
        }
        if (
          !['approved', 'partially_received'].includes(String(poRow.status)) ||
          String(poRow.supplier_id).toLowerCase() !== supplierId ||
          String(poRow.destination_location_id).toLowerCase() !== loc.id.toLowerCase()
        ) {
          throw new PurchasingError(
            409,
            'PO_STATE',
            'Purchase order must be approved/partially_received for the same supplier and location.',
          );
        }
      }

      const [orgs] = await connection.query<RowDataPacket[]>(
        'SELECT currency_code FROM organizations WHERE id=?',
        [auth.org],
      );
      const currencyCode = String(orgs[0]?.currency_code ?? 'PKR');

      const seen = new Set<string>();
      const rawPrepared: Array<{
        id: string;
        movementId: string;
        ingredientId: string;
        baseUnitId: string;
        receivedQty: bigint;
        purchaseQty: bigint;
        purchaseUnitId: string | null;
        factor: bigint;
        purchaseUnitPriceMinor: bigint;
        lineDiscountMinor: bigint;
        netLineMinor: bigint;
        poItemId: string | null;
        poNewReceived: bigint | null;
      }> = [];
      let sumNetLines = 0n;

      for (const raw of rawLines as Array<Record<string, unknown>>) {
        const ingredientId = normalizeUuid(raw?.ingredientId);
        const purchaseQty = parsePosDec6(raw?.purchaseQuantity ?? raw?.quantity);
        const purchaseUnitPriceMinor = parseMinor(raw?.purchaseUnitPriceMinor);
        const lineDiscountMinor = parseMinor(raw?.lineDiscountMinor ?? '0');
        const purchaseUnitId =
          raw?.purchaseUnitId !== undefined && raw.purchaseUnitId !== null
            ? normalizeUuid(raw.purchaseUnitId)
            : null;
        if (
          !ingredientId ||
          !purchaseQty ||
          purchaseUnitPriceMinor === null ||
          lineDiscountMinor === null ||
          seen.has(ingredientId)
        ) {
          throw new PurchasingError(
            400,
            'INVALID_RECEIPT_LINE',
            'Each line requires a unique ingredientId, positive quantity, and valid price/discount.',
          );
        }
        seen.add(ingredientId);
        const [ingRows] = await connection.query<RowDataPacket[]>(
          'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
          [auth.org, ingredientId],
        );
        if (!ingRows[0] || Number(ingRows[0].is_active) !== 1) {
          throw new PurchasingError(400, 'INGREDIENT_INVALID', 'Active ingredient not found.');
        }
        const baseUnitId = String(ingRows[0].base_unit_id);
        const factor = await resolveConversionFactor(
          connection,
          auth.org,
          baseUnitId,
          purchaseUnitId,
          raw.conversionFactor,
        );
        const receivedQty = roundHalfUp(purchaseQty * factor, SCALE);
        if (receivedQty <= 0n) {
          throw new PurchasingError(400, 'INVALID_RECEIPT_LINE', 'Received quantity must be > 0.');
        }
        const grossLine = roundHalfUp(purchaseQty * purchaseUnitPriceMinor, SCALE);
        if (lineDiscountMinor > grossLine) {
          throw new PurchasingError(
            400,
            'INVALID_LINE_DISCOUNT',
            'Line discount exceeds line gross amount.',
          );
        }
        const netLineMinor = grossLine - lineDiscountMinor;
        sumNetLines += netLineMinor;

        let poItemId: string | null = null;
        let poNewReceived: bigint | null = null;
        if (poRow) {
          const [poItems] = await connection.query<RowDataPacket[]>(
            'SELECT id,quantity,received_quantity FROM purchase_order_items WHERE organization_id=? AND purchase_order_id=? AND ingredient_id=? FOR UPDATE',
            [auth.org, String(poRow.id), ingredientId],
          );
          if (poItems.length !== 1) {
            throw new PurchasingError(
              409,
              'PO_LINE_MISSING',
              'Received ingredient is not a unique line on the referenced purchase order.',
            );
          }
          const ordered = parseScaledDecimal(String(poItems[0]!.quantity));
          const prior = parseScaledDecimal(String(poItems[0]!.received_quantity));
          if (prior + receivedQty > ordered) {
            throw new PurchasingError(
              409,
              'OVER_RECEIPT',
              'Received quantity exceeds remaining ordered quantity on the purchase order.',
            );
          }
          poItemId = String(poItems[0]!.id);
          poNewReceived = prior + receivedQty;
        }

        rawPrepared.push({
          id: uuid(),
          movementId: uuid(),
          ingredientId,
          baseUnitId,
          receivedQty,
          purchaseQty,
          purchaseUnitId,
          factor,
          purchaseUnitPriceMinor,
          lineDiscountMinor,
          netLineMinor,
          poItemId,
          poNewReceived,
        });
      }

      if (discountMinor > sumNetLines) {
        throw new PurchasingError(
          400,
          'INVALID_DISCOUNT',
          'Invoice discount exceeds sum of net line amounts.',
        );
      }
      const landedPool = sumNetLines - discountMinor + chargesMinor;
      const totalMinor = landedPool + taxMinor;

      // Allocate invoice discount + additional charges proportionally by netLineMinor (or receivedQty if all zero).
      const weightSum =
        sumNetLines > 0n ? sumNetLines : rawPrepared.reduce((sum, l) => sum + l.receivedQty, 0n);
      let allocatedSoFar = 0n;
      const lines = rawPrepared.map((line, index) => {
        const isLast = index === rawPrepared.length - 1;
        const weight = sumNetLines > 0n ? line.netLineMinor : line.receivedQty;
        const landedCostMinor = isLast
          ? landedPool - allocatedSoFar
          : roundHalfUp(landedPool * weight, weightSum);
        allocatedSoFar += landedCostMinor;
        const unitCostScaled = roundHalfUp(landedCostMinor * 1_000_000_000_000n, line.receivedQty);
        return { ...line, landedCostMinor, unitCostScaled };
      });

      const at = new Date();
      const atIso = at.toISOString();
      await connection.query(
        `INSERT INTO purchase_invoices(id,organization_id,supplier_id,destination_location_id,invoice_number,
          total_minor,status,invoiced_at,created_at,updated_at,purchase_order_id,discount_minor,tax_minor,
          charges_minor,created_by,device_id,currency_code)
         VALUES(?,?,?,?,?,?,'received',?,?,?,?,?,?,?,?,NULL,?)`,
        [
          receiptId,
          auth.org,
          supplierId,
          loc.id,
          invoiceNumber,
          totalMinor.toString(),
          at,
          at,
          at,
          purchaseOrderId,
          discountMinor.toString(),
          taxMinor.toString(),
          chargesMinor.toString(),
          auth.sub,
          currencyCode,
        ],
      );

      const syncLines: Array<Record<string, unknown>> = [];
      const inventoryResults: Array<Record<string, unknown>> = [];

      for (const line of lines) {
        if (line.poItemId && line.poNewReceived !== null) {
          await connection.query(
            'UPDATE purchase_order_items SET received_quantity=?,updated_at=? WHERE organization_id=? AND id=?',
            [formatScaledDecimal(line.poNewReceived), at, auth.org, line.poItemId],
          );
        }
        await connection.query(
          `INSERT INTO purchase_invoice_items(id,organization_id,purchase_invoice_id,ingredient_id,quantity,
            unit_cost_paisa,line_total_minor,purchase_quantity,purchase_unit_id,conversion_factor,base_unit_id,
            purchase_unit_price_minor,line_discount_minor,net_line_minor,movement_id,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            line.id,
            auth.org,
            receiptId,
            line.ingredientId,
            formatScaledDecimal(line.receivedQty),
            formatScaledDecimal(line.unitCostScaled),
            line.landedCostMinor.toString(),
            formatScaledDecimal(line.purchaseQty),
            line.purchaseUnitId,
            formatScaledDecimal(line.factor),
            line.baseUnitId,
            line.purchaseUnitPriceMinor.toString(),
            line.lineDiscountMinor.toString(),
            line.netLineMinor.toString(),
            line.movementId,
            at,
            at,
          ],
        );

        const bal = await ensureBalanceRows(connection, auth.org, loc.id, line.ingredientId, at);
        const nextQty = bal.quantity + line.receivedQty;
        const nextVal = bal.valueMinor + line.landedCostMinor;
        const nextWac = weightedAverageCost(
          bal.quantity,
          bal.wac,
          line.receivedQty,
          line.unitCostScaled,
        );
        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(nextQty), at, auth.org, loc.id, line.ingredientId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [
            formatScaledDecimal(nextQty),
            formatScaledDecimal(nextWac),
            nextVal.toString(),
            at,
            auth.org,
            loc.id,
            line.ingredientId,
          ],
        );
        await connection.query(
          `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
            source_type,source_id,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'purchase_receipt',?,?,?,?)`,
          [
            line.movementId,
            auth.org,
            loc.id,
            line.ingredientId,
            formatScaledDecimal(line.receivedQty),
            formatScaledDecimal(line.unitCostScaled),
            receiptId,
            at,
            at,
            at,
          ],
        );

        syncLines.push({
          id: line.id,
          movementId: line.movementId,
          ingredientId: line.ingredientId,
          receivedQuantityScaled: safeInt(line.receivedQty, 'Received quantity'),
          baseUnitId: line.baseUnitId,
          purchaseQuantityScaled: safeInt(line.purchaseQty, 'Purchase quantity'),
          purchaseUnitId: line.purchaseUnitId,
          conversionFactorScaled: safeInt(line.factor, 'Conversion factor'),
          purchaseUnitPriceMinor: safeInt(line.purchaseUnitPriceMinor, 'Unit price'),
          lineDiscountMinor: safeInt(line.lineDiscountMinor, 'Line discount'),
          netLineMinor: safeInt(line.netLineMinor, 'Net line minor'),
          landedCostMinor: safeInt(line.landedCostMinor, 'Landed cost'),
          unitCostScaled: safeInt(line.unitCostScaled, 'Unit cost'),
          movementQuantityDeltaScaled: safeInt(line.receivedQty, 'Movement delta'),
          movementUnitCostScaled: safeInt(line.unitCostScaled, 'Movement cost'),
        });
        inventoryResults.push({
          movementId: line.movementId,
          stockLocationId: loc.id,
          ingredientId: line.ingredientId,
          quantityAfterScaled: safeInt(nextQty, 'Quantity after'),
          wacAfterScaled: safeInt(nextWac, 'WAC after'),
          inventoryValueAfterMinor: safeInt(nextVal, 'Value after'),
        });
      }

      if (poRow) {
        const [remaining] = await connection.query<RowDataPacket[]>(
          'SELECT id FROM purchase_order_items WHERE organization_id=? AND purchase_order_id=? AND received_quantity<quantity LIMIT 1',
          [auth.org, String(poRow.id)],
        );
        await connection.query(
          'UPDATE purchase_orders SET status=?,updated_at=? WHERE organization_id=? AND id=?',
          [remaining.length ? 'partially_received' : 'received', at, auth.org, String(poRow.id)],
        );
      }

      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'purchases.receive','purchase_invoice',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          receiptId,
          JSON.stringify({
            invoiceNumber,
            totalMinor: totalMinor.toString(),
            lineCount: lines.length,
          }),
          at,
          at,
          at,
        ],
      );
      await publishWebSyncEvent(connection, {
        id: receiptId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'purchase.received',
        aggregateType: 'purchase_invoice',
        aggregateId: receiptId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: receiptId,
          receiptId,
          receiptAt: atIso,
          supplierId,
          purchaseOrderId,
          stockLocationId: loc.id,
          invoiceNumber,
          currencyCode,
          discountMinor: safeInt(discountMinor, 'Discount'),
          taxMinor: safeInt(taxMinor, 'Tax'),
          additionalChargesMinor: safeInt(chargesMinor, 'Charges'),
          totalMinor: safeInt(totalMinor, 'Total'),
          lines: syncLines,
          inventoryResults,
        },
      });
      await connection.commit();
      return res.status(201).json({
        receiptId,
        invoiceNumber,
        locationId: loc.id,
        totalMinor: totalMinor.toString(),
        landedPoolMinor: landedPool.toString(),
        lines: syncLines.map((l) => ({
          id: l.id,
          ingredientId: l.ingredientId,
          landedCostMinor: String(l.landedCostMinor),
          unitCostScaled: l.unitCostScaled,
          movementId: l.movementId,
        })),
        alreadyReceived: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        return sendError(
          res,
          409,
          'DUPLICATE_INVOICE',
          'Invoice number already exists for this supplier.',
        );
      }
      if (error instanceof RangeError) {
        return sendError(res, 400, 'INVALID_RANGE', error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Supplier Payments ---

purchasingOpsRouter.get(
  '/supplier-payments',
  requirePermission('purchases.view'),
  async (req, res, next) => {
    try {
      const filter = await allowedLocationFilter(req);
      if (!filter) return res.json({ payments: [] });
      const [payments] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT DISTINCT sp.id,sp.supplier_id,s.name supplier_name,sp.purchase_invoice_id,
          pi.invoice_number,sp.amount_minor,sp.currency_code,sp.method,sp.paid_at,sp.reference,sp.notes
         FROM supplier_payments sp
         JOIN suppliers s ON s.organization_id=sp.organization_id AND s.id=sp.supplier_id
         JOIN purchase_invoices pi ON pi.organization_id=sp.organization_id AND pi.id=sp.purchase_invoice_id
         JOIN stock_locations l ON l.organization_id=pi.organization_id AND l.id=pi.destination_location_id
         WHERE sp.organization_id=? AND ${filter.sql}
         ORDER BY sp.paid_at DESC,sp.id DESC LIMIT 200`,
        [req.auth!.org, ...filter.params],
      );
      return res.json({ payments });
    } catch (error) {
      return next(error);
    }
  },
);

purchasingOpsRouter.post(
  '/supplier-payments',
  requirePermission('purchases.payment.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedId = body.paymentId !== undefined ? normalizeUuid(body.paymentId) : null;
    if (body.paymentId !== undefined && !providedId) {
      return sendError(res, 400, 'INVALID_PAYMENT_ID', 'paymentId must be a valid UUID.');
    }
    const purchaseInvoiceId = normalizeUuid(body.purchaseInvoiceId);
    const amountMinor = parseMinor(body.amountMinor);
    const method = String(body.method ?? '');
    const reference =
      typeof body.reference === 'string' ? body.reference.trim().slice(0, 191) || null : null;
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) || null : null;
    if (
      !purchaseInvoiceId ||
      !amountMinor ||
      amountMinor <= 0n ||
      !['cash', 'bank_transfer', 'card', 'other'].includes(method)
    ) {
      return sendError(
        res,
        400,
        'INVALID_PAYMENT',
        'Provide purchaseInvoiceId, positive amountMinor, and method (cash/bank_transfer/card/other).',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const paymentId = providedId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,purchase_invoice_id,amount_minor,method FROM supplier_payments WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, paymentId],
      );
      if (existing[0]) {
        await connection.commit();
        return res.json({
          paymentId: String(existing[0].id),
          purchaseInvoiceId: String(existing[0].purchase_invoice_id),
          amountMinor: String(existing[0].amount_minor),
          method: String(existing[0].method),
          alreadyRecorded: true,
        });
      }

      const [invRows] = await connection.query<RowDataPacket[]>(
        'SELECT id,supplier_id,destination_location_id,total_minor,currency_code FROM purchase_invoices WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, purchaseInvoiceId],
      );
      const invoice = invRows[0];
      if (!invoice) {
        throw new PurchasingError(404, 'INVOICE_NOT_FOUND', 'Purchase invoice not found.');
      }
      const loc = await resolveAuthorizedLocation(
        connection,
        req,
        String(invoice.destination_location_id),
        null,
        { allowWarehouse: true, warehousePermission: 'purchases.warehouse' },
      );
      const supplierId = String(invoice.supplier_id);
      if (
        body.supplierId !== undefined &&
        normalizeUuid(body.supplierId) !== supplierId.toLowerCase()
      ) {
        throw new PurchasingError(
          400,
          'SUPPLIER_MISMATCH',
          'supplierId does not match the purchase invoice supplier.',
        );
      }

      const [paidRows] = await connection.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(p.allocated_minor),0) AS paid_minor FROM (
           SELECT spa.amount_minor AS allocated_minor
           FROM supplier_payment_allocations spa
           WHERE spa.organization_id=? AND spa.purchase_invoice_id=?
           UNION ALL
           SELECT sp.amount_minor AS allocated_minor
           FROM supplier_payments sp
           WHERE sp.organization_id=? AND sp.purchase_invoice_id=?
             AND NOT EXISTS (
               SELECT 1 FROM supplier_payment_allocations spa
               WHERE spa.organization_id=sp.organization_id AND spa.payment_id=sp.id
             )
         ) p`,
        [auth.org, purchaseInvoiceId, auth.org, purchaseInvoiceId],
      );
      const [retRows] = await connection.query<RowDataPacket[]>(
        "SELECT COALESCE(SUM(credit_minor),0) AS returned_minor FROM supplier_returns WHERE organization_id=? AND purchase_invoice_id=? AND status='finalized'",
        [auth.org, purchaseInvoiceId],
      );
      const invTotal = BigInt(String(invoice.total_minor));
      const paidSoFar = BigInt(String(paidRows[0]?.paid_minor ?? 0));
      const returnedSoFar = BigInt(String(retRows[0]?.returned_minor ?? 0));
      const outstanding = invTotal - paidSoFar - returnedSoFar;
      if (amountMinor > outstanding) {
        throw new PurchasingError(
          409,
          'OVER_PAYMENT',
          `Payment exceeds invoice outstanding balance (${outstanding.toString()} minor units).`,
        );
      }

      const at = new Date();
      const atIso = at.toISOString();
      const currencyCode = String(invoice.currency_code ?? 'PKR');
      await connection.query(
        `INSERT INTO supplier_payments(id,organization_id,supplier_id,purchase_invoice_id,amount_minor,
          currency_code,method,paid_at,reference,notes,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          paymentId,
          auth.org,
          supplierId,
          purchaseInvoiceId,
          amountMinor.toString(),
          currencyCode,
          method,
          at,
          reference,
          notes,
          at,
          at,
        ],
      );
      await connection.query(
        'INSERT INTO supplier_payment_allocations(payment_id,purchase_invoice_id,organization_id,amount_minor) VALUES(?,?,?,?)',
        [paymentId, purchaseInvoiceId, auth.org, amountMinor.toString()],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'purchases.payment.create','supplier_payment',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          paymentId,
          JSON.stringify({ purchaseInvoiceId, amountMinor: amountMinor.toString(), method }),
          at,
          at,
          at,
        ],
      );
      const dependsOnEventId = await latestEventId(
        connection,
        auth.org,
        purchaseInvoiceId,
        'purchase.received',
      );
      await publishWebSyncEvent(connection, {
        id: paymentId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'supplier_payment.created',
        aggregateType: 'supplier_payment',
        aggregateId: paymentId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: paymentId,
          eventId: paymentId,
          idempotencyKey: paymentId,
          occurredAt: atIso,
          paymentId,
          supplierId,
          purchaseInvoiceId,
          amountMinor: safeInt(amountMinor, 'Payment amount'),
          currencyCode,
          method,
          paidAt: atIso,
          reference,
          notes,
          allocations: [{ purchaseInvoiceId, amountMinor: safeInt(amountMinor, 'Allocation') }],
          actorUserId: auth.sub,
          auditId,
          dependsOnEventId,
        },
      });
      await connection.commit();
      return res.status(201).json({
        paymentId,
        purchaseInvoiceId,
        supplierId,
        amountMinor: amountMinor.toString(),
        outstandingAfterMinor: (outstanding - amountMinor).toString(),
        alreadyRecorded: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Supplier Returns ---

purchasingOpsRouter.get(
  '/supplier-returns',
  requirePermission('purchases.view'),
  async (req, res, next) => {
    try {
      const filter = await allowedLocationFilter(req);
      if (!filter) return res.json({ returns: [] });
      const [returns] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT sr.id,sr.return_number,sr.supplier_id,s.name supplier_name,sr.source_location_id,
          l.name location_name,sr.purchase_invoice_id,sr.status,sr.reason,sr.notes,sr.credit_minor,
          sr.currency_code,sr.returned_at
         FROM supplier_returns sr
         JOIN suppliers s ON s.organization_id=sr.organization_id AND s.id=sr.supplier_id
         JOIN stock_locations l ON l.organization_id=sr.organization_id AND l.id=sr.source_location_id
         WHERE sr.organization_id=? AND ${filter.sql}
         ORDER BY sr.returned_at DESC,sr.id DESC LIMIT 200`,
        [req.auth!.org, ...filter.params],
      );
      return res.json({ returns });
    } catch (error) {
      return next(error);
    }
  },
);

purchasingOpsRouter.post(
  '/supplier-returns',
  requirePermission('purchases.return.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedId = body.returnId !== undefined ? normalizeUuid(body.returnId) : null;
    if (body.returnId !== undefined && !providedId) {
      return sendError(res, 400, 'INVALID_RETURN_ID', 'returnId must be a valid UUID.');
    }
    const purchaseInvoiceId = normalizeUuid(body.purchaseInvoiceId);
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 191) : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) || null : null;
    const rawLines = body.lines;
    if (
      !purchaseInvoiceId ||
      !reason ||
      !Array.isArray(rawLines) ||
      !rawLines.length ||
      rawLines.length > 200
    ) {
      return sendError(
        res,
        400,
        'INVALID_RETURN',
        'Provide purchaseInvoiceId, reason, and 1–200 return lines.',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const returnId = providedId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,return_number,credit_minor,status FROM supplier_returns WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, returnId],
      );
      if (existing[0]) {
        await connection.commit();
        return res.json({
          returnId: String(existing[0].id),
          returnNumber: String(existing[0].return_number),
          creditMinor: String(existing[0].credit_minor),
          status: String(existing[0].status),
          alreadyReturned: true,
        });
      }

      const [invRows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM purchase_invoices WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, purchaseInvoiceId],
      );
      const invoice = invRows[0];
      if (!invoice) {
        throw new PurchasingError(404, 'INVOICE_NOT_FOUND', 'Purchase invoice not found.');
      }
      const loc = await resolveAuthorizedLocation(
        connection,
        req,
        String(invoice.destination_location_id),
        null,
        { allowWarehouse: true, warehousePermission: 'purchases.warehouse' },
      );

      const seen = new Set<string>();
      const prepared: Array<{
        id: string;
        purchaseInvoiceItemId: string;
        ingredientId: string;
        baseUnitId: string;
        returnedQty: bigint;
        purchaseQty: bigint;
        purchaseUnitId: string | null;
        factor: bigint;
        sourcePurchaseUnitPriceMinor: number | null;
        sourceLineDiscountMinor: number | null;
        sourceLandedCostMinor: bigint;
        historicalUnitCostScaled: bigint;
        lineCreditMinor: bigint;
        movementId: string;
      }> = [];
      let totalCredit = 0n;

      for (const raw of rawLines as Array<Record<string, unknown>>) {
        const itemId = normalizeUuid(raw?.purchaseInvoiceItemId);
        const returnedQty = parsePosDec6(raw?.returnedQuantity ?? raw?.quantity);
        if (!itemId || !returnedQty || seen.has(itemId)) {
          throw new PurchasingError(
            400,
            'INVALID_RETURN_LINE',
            'Each line needs a unique purchaseInvoiceItemId and positive returnedQuantity.',
          );
        }
        seen.add(itemId);
        const [origRows] = await connection.query<RowDataPacket[]>(
          `SELECT pii.*, i.base_unit_id AS ing_base_unit_id
           FROM purchase_invoice_items pii
           JOIN ingredients i ON i.organization_id=pii.organization_id AND i.id=pii.ingredient_id
           WHERE pii.organization_id=? AND pii.id=? AND pii.purchase_invoice_id=? FOR UPDATE`,
          [auth.org, itemId, purchaseInvoiceId],
        );
        const orig = origRows[0];
        if (!orig) {
          throw new PurchasingError(
            404,
            'INVOICE_LINE_NOT_FOUND',
            'Purchase invoice line not found.',
          );
        }
        const [priorRows] = await connection.query<RowDataPacket[]>(
          'SELECT COALESCE(SUM(quantity),0) returned, COALESCE(SUM(COALESCE(line_credit_minor,0)),0) credited FROM supplier_return_items WHERE organization_id=? AND purchase_invoice_item_id=?',
          [auth.org, itemId],
        );
        const origQty = parseScaledDecimal(String(orig.quantity));
        const priorReturned = parseScaledDecimal(String(priorRows[0]?.returned ?? '0'));
        const priorCredited = BigInt(String(priorRows[0]?.credited ?? 0));
        if (priorReturned + returnedQty > origQty) {
          throw new PurchasingError(
            409,
            'OVER_RETURN',
            'Returned quantity exceeds remaining returnable quantity on this invoice line.',
          );
        }
        const origLanded = BigInt(String(orig.line_total_minor));
        const lineCredit =
          priorReturned + returnedQty === origQty
            ? origLanded - priorCredited
            : roundHalfUp(origLanded * returnedQty, origQty);
        totalCredit += lineCredit;
        const factor = parseMysqlDecimal6(orig.conversion_factor ?? '1');
        const purchaseQty = factor > 0n ? roundHalfUp(returnedQty * SCALE, factor) : returnedQty;
        const histCost = parseScaledDecimal(String(orig.unit_cost_paisa));
        prepared.push({
          id: uuid(),
          purchaseInvoiceItemId: itemId,
          ingredientId: String(orig.ingredient_id),
          baseUnitId: String(orig.base_unit_id ?? orig.ing_base_unit_id),
          returnedQty,
          purchaseQty: purchaseQty > 0n ? purchaseQty : returnedQty,
          purchaseUnitId: orig.purchase_unit_id ? String(orig.purchase_unit_id) : null,
          factor: factor > 0n ? factor : SCALE,
          sourcePurchaseUnitPriceMinor:
            orig.purchase_unit_price_minor !== null && orig.purchase_unit_price_minor !== undefined
              ? safeInt(BigInt(String(orig.purchase_unit_price_minor)), 'Source unit price')
              : null,
          sourceLineDiscountMinor:
            orig.line_discount_minor !== null && orig.line_discount_minor !== undefined
              ? safeInt(BigInt(String(orig.line_discount_minor)), 'Source line discount')
              : null,
          sourceLandedCostMinor: origLanded,
          historicalUnitCostScaled: histCost,
          lineCreditMinor: lineCredit,
          movementId: uuid(),
        });
      }

      const at = new Date();
      const atIso = at.toISOString();
      const returnNumber =
        typeof body.returnNumber === 'string' && body.returnNumber.trim()
          ? body.returnNumber.trim().slice(0, 64)
          : `RET-${returnId.slice(0, 8).toUpperCase()}`;
      const currencyCode = String(invoice.currency_code ?? 'PKR');

      await connection.query(
        `INSERT INTO supplier_returns(id,organization_id,supplier_id,source_location_id,return_number,
          status,returned_at,purchase_invoice_id,purchase_order_id,currency_code,reason,notes,credit_minor,
          created_by,created_at,updated_at)
         VALUES(?,?,?,?,?,'finalized',?,?,?,?,?,?,?,?,?,?)`,
        [
          returnId,
          auth.org,
          String(invoice.supplier_id),
          loc.id,
          returnNumber,
          at,
          purchaseInvoiceId,
          invoice.purchase_order_id ? String(invoice.purchase_order_id) : null,
          currencyCode,
          reason,
          notes,
          totalCredit.toString(),
          auth.sub,
          at,
          at,
        ],
      );

      const syncLines: Array<Record<string, unknown>> = [];
      for (const line of prepared) {
        const bal = await ensureBalanceRows(connection, auth.org, loc.id, line.ingredientId, at);
        if (line.returnedQty > bal.quantity) {
          throw new PurchasingError(
            409,
            'INSUFFICIENT_STOCK',
            'Available stock is less than the return quantity.',
          );
        }
        const nextQty = bal.quantity - line.returnedQty;
        const nextVal = bal.valueMinor - line.lineCreditMinor;
        if (nextVal < 0n) {
          throw new PurchasingError(
            409,
            'INVENTORY_VALUE_MISMATCH',
            'Returning at historical cost would make inventory value negative; review costing first.',
          );
        }
        const nextWac = nextQty === 0n ? 0n : roundHalfUp(nextVal * 1_000_000_000_000n, nextQty);
        const valueChange = nextVal - bal.valueMinor;

        await connection.query(
          `INSERT INTO supplier_return_items(id,organization_id,supplier_return_id,ingredient_id,quantity,
            unit_cost_paisa,historical_unit_cost_paisa,purchase_invoice_item_id,purchase_unit_id,
            purchase_quantity,source_cost_minor,source_line_discount_minor,source_landed_cost_minor,
            line_credit_minor,movement_id,created_at,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            line.id,
            auth.org,
            returnId,
            line.ingredientId,
            formatScaledDecimal(line.returnedQty),
            formatScaledDecimal(line.historicalUnitCostScaled),
            formatScaledDecimal(line.historicalUnitCostScaled),
            line.purchaseInvoiceItemId,
            line.purchaseUnitId,
            formatScaledDecimal(line.purchaseQty),
            line.lineCreditMinor.toString(),
            line.sourceLineDiscountMinor !== null ? String(line.sourceLineDiscountMinor) : null,
            line.sourceLandedCostMinor.toString(),
            line.lineCreditMinor.toString(),
            line.movementId,
            at,
            at,
          ],
        );
        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(nextQty), at, auth.org, loc.id, line.ingredientId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [
            formatScaledDecimal(nextQty),
            formatScaledDecimal(nextWac),
            nextVal.toString(),
            at,
            auth.org,
            loc.id,
            line.ingredientId,
          ],
        );
        await connection.query(
          `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
            source_type,source_id,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'supplier_return',?,?,?,?)`,
          [
            line.movementId,
            auth.org,
            loc.id,
            line.ingredientId,
            formatScaledDecimal(-line.returnedQty),
            formatScaledDecimal(line.historicalUnitCostScaled),
            returnId,
            at,
            at,
            at,
          ],
        );
        syncLines.push({
          id: line.id,
          purchaseInvoiceItemId: line.purchaseInvoiceItemId,
          ingredientId: line.ingredientId,
          baseUnitId: line.baseUnitId,
          returnedQuantityScaled: safeInt(line.returnedQty, 'Returned qty'),
          purchaseQuantityScaled: safeInt(line.purchaseQty, 'Purchase qty'),
          purchaseUnitId: line.purchaseUnitId,
          conversionFactorScaled: safeInt(line.factor, 'Factor'),
          sourcePurchaseUnitPriceMinor: line.sourcePurchaseUnitPriceMinor,
          sourceLineDiscountMinor: line.sourceLineDiscountMinor,
          sourceLandedCostMinor: safeInt(line.sourceLandedCostMinor, 'Source landed cost'),
          historicalUnitCostScaled: safeInt(line.historicalUnitCostScaled, 'Historical unit cost'),
          lineCreditMinor: safeInt(line.lineCreditMinor, 'Line credit'),
          movementId: line.movementId,
          movementQuantityDeltaScaled: safeInt(-line.returnedQty, 'Movement delta'),
          movementUnitCostScaled: safeInt(line.historicalUnitCostScaled, 'Movement unit cost'),
          quantityBeforeScaled: safeInt(bal.quantity, 'Qty before'),
          quantityAfterScaled: safeInt(nextQty, 'Qty after'),
          inventoryValueBeforeMinor: safeInt(bal.valueMinor, 'Val before'),
          inventoryValueAfterMinor: safeInt(nextVal, 'Val after'),
          inventoryValueChangeMinor: safeInt(valueChange, 'Val change'),
        });
      }

      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'purchases.return.create','supplier_return',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          returnId,
          JSON.stringify({ purchaseInvoiceId, creditMinor: totalCredit.toString() }),
          at,
          at,
          at,
        ],
      );
      const dependsOnEventId = await latestEventId(
        connection,
        auth.org,
        purchaseInvoiceId,
        'purchase.received',
      );
      await publishWebSyncEvent(connection, {
        id: returnId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'supplier_return.finalized',
        aggregateType: 'supplier_return',
        aggregateId: returnId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: returnId,
          eventId: returnId,
          idempotencyKey: returnId,
          occurredAt: atIso,
          returnId,
          returnNumber,
          supplierId: String(invoice.supplier_id),
          purchaseInvoiceId,
          invoiceNumber: String(invoice.invoice_number),
          purchaseOrderId: invoice.purchase_order_id ? String(invoice.purchase_order_id) : null,
          stockLocationId: loc.id,
          currencyCode,
          status: 'finalized',
          reason,
          notes,
          creditMinor: safeInt(totalCredit, 'Credit minor'),
          createdBy: auth.sub,
          auditId,
          dependsOnEventId,
          lines: syncLines,
        },
      });
      await connection.commit();
      return res.status(201).json({
        returnId,
        returnNumber,
        creditMinor: totalCredit.toString(),
        status: 'finalized',
        lines: syncLines.map((l) => ({
          id: l.id,
          ingredientId: l.ingredientId,
          lineCreditMinor: String(l.lineCreditMinor),
          movementId: l.movementId,
        })),
        alreadyReturned: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof PurchasingError) {
        return sendError(res, error.status, error.code, error.message);
      }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        return sendError(res, 409, 'DUPLICATE_RETURN', 'Return number already exists.');
      }
      if (error instanceof RangeError) {
        return sendError(res, 400, 'INVALID_RANGE', error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);
