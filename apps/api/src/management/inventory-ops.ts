import { Router, type NextFunction, type Request, type Response } from 'express';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  formatScaledDecimal,
  parseScaledDecimal,
  roundHalfUp,
  weightedAverageCost,
} from '@restaurant/business-logic';
import { assertBranchAccess, requirePermission, sendError } from '../auth/middleware.js';
import { uuid } from '../auth/security.js';
import { getMysqlPool } from '../db/mysql.js';
import {
  publishWebSyncEvent,
  resolveWebEventBranchId,
  webOriginDeviceId,
} from '../sync/web-publish.js';

export const inventoryOpsRouter = Router();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const decimal6Pattern = /^\d{1,12}(\.\d{1,6})?$/;

const isOwner = (roles: string[]) => roles.some((r) => r.toLowerCase() === 'owner');
const paisaValue = (quantityMicros: bigint, costMicros: bigint) =>
  roundHalfUp(quantityMicros * costMicros, 1_000_000_000_000n);

function safeInt(value: bigint, label: string): number {
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds the supported safe integer range.`);
  }
  return Number(value);
}

function normalizeUuid(value: unknown): string | null {
  return typeof value === 'string' && uuidPattern.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function parsePositiveDecimal6(value: unknown): bigint | null {
  if (typeof value !== 'string' || !decimal6Pattern.test(value.trim())) return null;
  const scaled = parseScaledDecimal(value.trim());
  return scaled > 0n ? scaled : null;
}

function parseNonNegativeDecimal6(value: unknown): bigint | null {
  if (typeof value !== 'string' || !decimal6Pattern.test(value.trim())) return null;
  const scaled = parseScaledDecimal(value.trim());
  return scaled >= 0n ? scaled : null;
}

function requireAnyPermission(...codes: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const granted = req.auth?.permissions ?? [];
    if (codes.some((code) => granted.includes(code))) return next();
    return sendError(res, 403, 'FORBIDDEN', 'Permission denied.');
  };
}

class InventoryOpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function resolveAuthorizedLocation(
  connection: PoolConnection,
  req: Request,
  rawLocationId: unknown,
  rawBranchId: unknown,
  options: { allowWarehouse?: boolean; warehousePermission?: string } = {},
): Promise<{
  id: string;
  name: string;
  branchId: string | null;
  eventBranchId: string;
  locationType: string;
}> {
  const auth = req.auth!;
  const requestedLoc = normalizeUuid(rawLocationId);
  const requestedBranch = normalizeUuid(rawBranchId) ?? auth.branch ?? null;
  let row: RowDataPacket | undefined;

  if (requestedLoc) {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT id,name,branch_id,location_type,status FROM stock_locations WHERE organization_id=? AND id=? FOR UPDATE',
      [auth.org, requestedLoc],
    );
    row = rows[0];
  } else if (requestedBranch) {
    const [rows] = await connection.query<RowDataPacket[]>(
      "SELECT id,name,branch_id,location_type,status FROM stock_locations WHERE organization_id=? AND branch_id=? AND location_type='branch' AND status='active' LIMIT 2 FOR UPDATE",
      [auth.org, requestedBranch],
    );
    if (rows.length > 1) {
      throw new InventoryOpError(
        400,
        'LOCATION_REQUIRED',
        'Select an explicit stock location for this branch.',
      );
    }
    row = rows[0];
  } else {
    throw new InventoryOpError(400, 'LOCATION_REQUIRED', 'Specify a locationId or branchId.');
  }

  if (!row || String(row.status) !== 'active') {
    throw new InventoryOpError(404, 'LOCATION_NOT_FOUND', 'Active stock location was not found.');
  }

  const locationType = String(row.location_type);
  const branchId = row.branch_id ? String(row.branch_id) : null;

  if (locationType === 'transit') {
    throw new InventoryOpError(
      403,
      'LOCATION_DENIED',
      'Transit locations cannot be modified directly.',
    );
  }
  if (locationType === 'warehouse' || branchId === null) {
    const canWarehouse =
      options.allowWarehouse &&
      (isOwner(auth.roles) ||
        Boolean(
          options.warehousePermission && auth.permissions.includes(options.warehousePermission),
        ));
    if (!canWarehouse) {
      throw new InventoryOpError(403, 'LOCATION_DENIED', 'Warehouse access is denied.');
    }
    const eventBranchId = await resolveWebEventBranchId(connection, auth.org, auth.branch);
    if (!eventBranchId) {
      throw new InventoryOpError(
        409,
        'BRANCH_MISSING',
        'Create an active branch before publishing warehouse inventory events.',
      );
    }
    return {
      id: String(row.id),
      name: String(row.name),
      branchId: null,
      eventBranchId,
      locationType,
    };
  }

  if (!(await assertBranchAccess(auth, branchId))) {
    throw new InventoryOpError(403, 'BRANCH_DENIED', 'Branch access denied.');
  }
  return {
    id: String(row.id),
    name: String(row.name),
    branchId,
    eventBranchId: branchId,
    locationType,
  };
}

async function listAuthorizedBranchIds(req: Request): Promise<string[]> {
  const auth = req.auth!;
  const [branches] = await getMysqlPool().query<RowDataPacket[]>(
    "SELECT id FROM branches WHERE organization_id=? AND status='active'",
    [auth.org],
  );
  const checks = await Promise.all(
    branches.map(async (b) =>
      (await assertBranchAccess(auth, String(b.id))) ? String(b.id) : null,
    ),
  );
  return checks.filter((id): id is string => id !== null);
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
  if (!rows[0]) throw new InventoryOpError(500, 'BALANCE_INIT_FAILED', 'Balance init failed.');
  return {
    quantity: parseScaledDecimal(String(rows[0].quantity)),
    wac: parseScaledDecimal(String(rows[0].average_cost_paisa)),
    valueMinor: BigInt(String(rows[0].inventory_value_minor)),
  };
}

// --- Units & Unit Conversions ---

inventoryOpsRouter.get(
  '/units',
  requireAnyPermission('inventory.view', 'ingredients.view'),
  async (req, res, next) => {
    try {
      const [units] = await getMysqlPool().query<RowDataPacket[]>(
        'SELECT id,code,name,dimension FROM units WHERE organization_id=? ORDER BY dimension,name',
        [req.auth!.org],
      );
      return res.json({ units });
    } catch (error) {
      return next(error);
    }
  },
);

inventoryOpsRouter.get(
  '/unit-conversions',
  requireAnyPermission('inventory.view', 'ingredients.view'),
  async (req, res, next) => {
    try {
      const [conversions] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT c.id,c.from_unit_id,fu.code from_code,fu.name from_name,fu.dimension,
          c.to_unit_id,tu.code to_code,tu.name to_name,c.factor,c.updated_at
         FROM unit_conversions c
         JOIN units fu ON fu.organization_id=c.organization_id AND fu.id=c.from_unit_id
         JOIN units tu ON tu.organization_id=c.organization_id AND tu.id=c.to_unit_id
         WHERE c.organization_id=? ORDER BY fu.dimension,fu.code,tu.code`,
        [req.auth!.org],
      );
      return res.json({ conversions });
    } catch (error) {
      return next(error);
    }
  },
);

inventoryOpsRouter.post(
  '/unit-conversions',
  requirePermission('ingredients.update'),
  async (req, res, next) => {
    const fromUnitId = normalizeUuid(req.body?.fromUnitId);
    const toUnitId = normalizeUuid(req.body?.toUnitId);
    const factorScaled = parsePositiveDecimal6(req.body?.factor);
    if (!fromUnitId || !toUnitId || !factorScaled) {
      return sendError(
        res,
        400,
        'INVALID_CONVERSION',
        'Provide valid fromUnitId, toUnitId, and a positive factor (up to 6 decimals).',
      );
    }
    if (fromUnitId === toUnitId) {
      return sendError(
        res,
        400,
        'INVALID_CONVERSION',
        'Source and target units must be different.',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const [unitRows] = await connection.query<RowDataPacket[]>(
        'SELECT id,dimension FROM units WHERE organization_id=? AND id IN (?,?)',
        [req.auth!.org, fromUnitId, toUnitId],
      );
      const fromUnit = unitRows.find((u) => String(u.id).toLowerCase() === fromUnitId);
      const toUnit = unitRows.find((u) => String(u.id).toLowerCase() === toUnitId);
      if (!fromUnit || !toUnit) {
        await connection.rollback();
        return sendError(res, 400, 'UNIT_INVALID', 'Both units must belong to this organization.');
      }
      if (String(fromUnit.dimension) !== String(toUnit.dimension)) {
        await connection.rollback();
        return sendError(
          res,
          400,
          'UNIT_DIMENSION_MISMATCH',
          'Cannot convert between units of different dimensions.',
        );
      }

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,factor FROM unit_conversions WHERE organization_id=? AND from_unit_id=? AND to_unit_id=? FOR UPDATE',
        [req.auth!.org, fromUnitId, toUnitId],
      );
      const at = new Date();
      const factorText = formatScaledDecimal(factorScaled);
      let conversionId: string;
      let created = false;
      if (existing[0]) {
        conversionId = String(existing[0].id);
        await connection.query(
          'UPDATE unit_conversions SET factor=?,updated_at=? WHERE organization_id=? AND id=?',
          [factorText, at, req.auth!.org, conversionId],
        );
      } else {
        conversionId = uuid();
        created = true;
        await connection.query(
          'INSERT INTO unit_conversions(id,organization_id,from_unit_id,to_unit_id,factor,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
          [conversionId, req.auth!.org, fromUnitId, toUnitId, factorText, at, at],
        );
      }
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'unit_conversion.updated','unit_conversion',?,?,?,?,?)`,
        [
          auditId,
          req.auth!.org,
          req.auth!.sub,
          conversionId,
          JSON.stringify({ fromUnitId, toUnitId, factor: factorText, created }),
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
          eventType: 'unit_conversion.updated',
          aggregateType: 'unit_conversion',
          aggregateId: conversionId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: req.auth!.org,
            branchId,
            deviceId: webOriginDeviceId(req.auth!.org, branchId),
            sourceTransactionId: conversionId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: at.toISOString(),
            entityType: 'unit_conversion',
            entityId: conversionId,
            operation: 'updated',
            actorUserId: req.auth!.sub,
            auditId,
            dependsOnEventIds: [],
            snapshot: {
              conversions: [
                {
                  id: conversionId,
                  fromUnitId,
                  toUnitId,
                  factorScaled: safeInt(factorScaled, 'Conversion factor'),
                },
              ],
            },
          },
        });
      }
      await connection.commit();
      return res.status(created ? 201 : 200).json({
        id: conversionId,
        fromUnitId,
        toUnitId,
        factor: factorText,
        created,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Locations list ---

inventoryOpsRouter.get(
  '/inventory/locations',
  requirePermission('inventory.view'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const allowed = await listAuthorizedBranchIds(req);
      const includeWarehouses =
        isOwner(auth.roles) || auth.permissions.includes('transfers.warehouse');
      const cond = includeWarehouses
        ? allowed.length
          ? `(branch_id IN (${allowed.map(() => '?').join(',')}) OR (branch_id IS NULL AND location_type='warehouse'))`
          : "(branch_id IS NULL AND location_type='warehouse')"
        : allowed.length
          ? `branch_id IN (${allowed.map(() => '?').join(',')})`
          : '1=0';
      const [locations] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,code,name,branch_id,location_type,status FROM stock_locations
       WHERE organization_id=? AND status='active' AND location_type<>'transit' AND ${cond}
       ORDER BY location_type DESC,name`,
        [auth.org, ...allowed],
      );
      return res.json({ locations });
    } catch (error) {
      return next(error);
    }
  },
);

// --- Stock Adjustments (Web/cloud, no Desktop device required) ---

inventoryOpsRouter.get(
  '/inventory/adjustments',
  requirePermission('inventory.view'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const allowed = await listAuthorizedBranchIds(req);
      const includeWarehouses = isOwner(auth.roles);
      if (!allowed.length && !includeWarehouses) return res.json({ adjustments: [] });
      const cond = includeWarehouses
        ? allowed.length
          ? `(l.branch_id IN (${allowed.map(() => '?').join(',')}) OR l.branch_id IS NULL)`
          : 'l.branch_id IS NULL'
        : `l.branch_id IN (${allowed.map(() => '?').join(',')})`;
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT a.id,a.adjustment_number,a.location_id,l.name location_name,a.reason,a.status,
          a.inventory_count_id,a.created_by,a.created_at,
          ai.ingredient_id,i.name ingredient_name,ai.quantity_delta,ai.unit_cost_paisa
         FROM stock_adjustments a
         JOIN stock_locations l ON l.organization_id=a.organization_id AND l.id=a.location_id
         LEFT JOIN stock_adjustment_items ai ON ai.organization_id=a.organization_id AND ai.stock_adjustment_id=a.id
         LEFT JOIN ingredients i ON i.organization_id=a.organization_id AND i.id=ai.ingredient_id
         WHERE a.organization_id=? AND ${cond}
         ORDER BY a.created_at DESC,a.id DESC LIMIT 200`,
        [auth.org, ...allowed],
      );
      return res.json({ adjustments: rows });
    } catch (error) {
      return next(error);
    }
  },
);

inventoryOpsRouter.post(
  '/inventory/adjustments',
  requirePermission('stock.adjust'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ingredientId = normalizeUuid(body.ingredientId);
    const quantity = parsePositiveDecimal6(body.quantity);
    const direction = String(body.direction ?? '');
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 191) : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '';
    const providedOpId = body.operationId !== undefined ? normalizeUuid(body.operationId) : null;
    if (body.operationId !== undefined && !providedOpId) {
      return sendError(res, 400, 'INVALID_OPERATION_ID', 'operationId must be a valid UUID.');
    }
    if (!ingredientId || !quantity || !['increase', 'decrease'].includes(direction) || !reason) {
      return sendError(
        res,
        400,
        'INVALID_ADJUSTMENT',
        'Provide ingredientId, positive quantity, direction (increase/decrease), and reason.',
      );
    }
    let incomingCost = 0n;
    if (direction === 'increase') {
      const parsed = parseNonNegativeDecimal6(body.unitCostPaisa);
      if (parsed === null) {
        return sendError(
          res,
          400,
          'INVALID_UNIT_COST',
          'Provide a non-negative unitCostPaisa for stock increases.',
        );
      }
      incomingCost = parsed;
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const loc = await resolveAuthorizedLocation(connection, req, body.locationId, body.branchId, {
        allowWarehouse: true,
        warehousePermission: 'transfers.warehouse',
      });
      const operationId = providedOpId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        `SELECT a.id,a.adjustment_number,a.location_id,ai.ingredient_id,ai.quantity_delta,ai.unit_cost_paisa
         FROM stock_adjustments a
         LEFT JOIN stock_adjustment_items ai ON ai.organization_id=a.organization_id AND ai.stock_adjustment_id=a.id
         WHERE a.organization_id=? AND a.id=? LIMIT 1`,
        [auth.org, operationId],
      );
      if (existing[0]) {
        if (String(existing[0].location_id).toLowerCase() !== loc.id.toLowerCase()) {
          throw new InventoryOpError(
            409,
            'OPERATION_ID_CONFLICT',
            'operationId already belongs to another location.',
          );
        }
        await connection.commit();
        return res.json({
          adjustmentId: String(existing[0].id),
          adjustmentNumber: String(existing[0].adjustment_number),
          ingredientId: String(existing[0].ingredient_id),
          quantityDelta: String(existing[0].quantity_delta),
          unitCostPaisa: String(existing[0].unit_cost_paisa),
          alreadyApplied: true,
        });
      }

      const [ingRows] = await connection.query<RowDataPacket[]>(
        'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, ingredientId],
      );
      const ingredient = ingRows[0];
      if (!ingredient || Number(ingredient.is_active) !== 1) {
        throw new InventoryOpError(400, 'INGREDIENT_INVALID', 'Active ingredient not found.');
      }

      const at = new Date();
      const bal = await ensureBalanceRows(connection, auth.org, loc.id, ingredientId, at);
      const delta = direction === 'increase' ? quantity : -quantity;
      if (delta < 0n && quantity > bal.quantity) {
        throw new InventoryOpError(
          409,
          'INSUFFICIENT_STOCK',
          'This stock decrease would make inventory negative.',
        );
      }
      const movementCost = delta > 0n ? incomingCost : bal.wac;
      const valueDelta = paisaValue(quantity, movementCost);
      const nextQty = bal.quantity + delta;
      const nextVal = delta > 0n ? bal.valueMinor + valueDelta : bal.valueMinor - valueDelta;
      if (nextVal < 0n) {
        throw new InventoryOpError(
          409,
          'INVENTORY_VALUE_MISMATCH',
          'Inventory value would become negative; review costing first.',
        );
      }
      const nextWac =
        nextQty === 0n
          ? 0n
          : delta > 0n
            ? weightedAverageCost(bal.quantity, bal.wac, quantity, incomingCost)
            : bal.wac;
      const valueChange = delta > 0n ? valueDelta : -valueDelta;
      const movementId = uuid();
      const adjustmentItemId = uuid();
      const adjustmentNumber = `ADJ-${operationId}`;

      await connection.query(
        `INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,created_at,updated_at)
         VALUES(?,?,?,?,?,'finalized',?,?,?)`,
        [operationId, auth.org, loc.id, adjustmentNumber, reason, auth.sub, at, at],
      );
      await connection.query(
        `INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta,unit_cost_paisa,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [
          adjustmentItemId,
          auth.org,
          operationId,
          ingredientId,
          formatScaledDecimal(delta),
          formatScaledDecimal(movementCost),
          at,
          at,
        ],
      );
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [formatScaledDecimal(nextQty), at, auth.org, loc.id, ingredientId],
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
          ingredientId,
        ],
      );
      await connection.query(
        `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
          source_type,source_id,occurred_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'adjustment',?,?,?,?)`,
        [
          movementId,
          auth.org,
          loc.id,
          ingredientId,
          formatScaledDecimal(delta),
          formatScaledDecimal(movementCost),
          operationId,
          at,
          at,
          at,
        ],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'stock.adjustment','stock_adjustment',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          operationId,
          JSON.stringify({
            locationId: loc.id,
            ingredientId,
            quantityDelta: formatScaledDecimal(delta),
            unitCostPaisa: formatScaledDecimal(movementCost),
            reason,
            notes: notes || null,
          }),
          at,
          at,
          at,
        ],
      );
      await publishWebSyncEvent(connection, {
        id: operationId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'inventory.adjustment',
        aggregateType: 'stock_adjustment',
        aggregateId: operationId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: operationId,
          eventId: operationId,
          idempotencyKey: operationId,
          occurredAt: at.toISOString(),
          operationId,
          operationType: 'adjustment',
          stockLocationId: loc.id,
          ingredientId,
          baseUnitId: String(ingredient.base_unit_id),
          direction: direction as 'increase' | 'decrease',
          quantityBeforeScaled: safeInt(bal.quantity, 'Quantity before'),
          requestedQuantityDeltaScaled: safeInt(delta, 'Requested delta'),
          quantityDeltaScaled: safeInt(delta, 'Quantity delta'),
          quantityAfterScaled: safeInt(nextQty, 'Quantity after'),
          quantityScaled: safeInt(quantity, 'Quantity'),
          unitCostScaled: safeInt(movementCost, 'Unit cost'),
          inventoryValueBeforeMinor: safeInt(bal.valueMinor, 'Value before'),
          inventoryValueAfterMinor: safeInt(nextVal, 'Value after'),
          inventoryValueChangeMinor: safeInt(valueChange, 'Value change'),
          wacBeforeScaled: safeInt(bal.wac, 'WAC before'),
          wacAfterScaled: safeInt(nextWac, 'WAC after'),
          movementId,
          reason,
          notes: notes || null,
          actorUserId: auth.sub,
          auditId,
          dependsOnEventId: null,
        },
      });
      await connection.commit();
      return res.status(201).json({
        adjustmentId: operationId,
        adjustmentNumber,
        movementId,
        locationId: loc.id,
        ingredientId,
        quantityBefore: formatScaledDecimal(bal.quantity),
        quantityDelta: formatScaledDecimal(delta),
        quantityAfter: formatScaledDecimal(nextQty),
        unitCostPaisa: formatScaledDecimal(movementCost),
        averageCostPaisa: formatScaledDecimal(nextWac),
        inventoryValueMinor: nextVal.toString(),
        alreadyApplied: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof InventoryOpError) {
        return sendError(res, error.status, error.code, error.message);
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

// --- Stock Wastage ---

inventoryOpsRouter.get(
  '/inventory/wastage',
  requirePermission('inventory.view'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const allowed = await listAuthorizedBranchIds(req);
      const includeWarehouses = isOwner(auth.roles);
      if (!allowed.length && !includeWarehouses) return res.json({ wastage: [] });
      const cond = includeWarehouses
        ? allowed.length
          ? `(l.branch_id IN (${allowed.map(() => '?').join(',')}) OR l.branch_id IS NULL)`
          : 'l.branch_id IS NULL'
        : `l.branch_id IN (${allowed.map(() => '?').join(',')})`;
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT w.id,w.wastage_number,w.location_id,l.name location_name,w.reason,w.status,w.created_at,
          wi.ingredient_id,i.name ingredient_name,wi.quantity,wi.unit_cost_paisa
         FROM stock_wastage w
         JOIN stock_locations l ON l.organization_id=w.organization_id AND l.id=w.location_id
         LEFT JOIN stock_wastage_items wi ON wi.organization_id=w.organization_id AND wi.stock_wastage_id=w.id
         LEFT JOIN ingredients i ON i.organization_id=w.organization_id AND i.id=wi.ingredient_id
         WHERE w.organization_id=? AND ${cond}
         ORDER BY w.created_at DESC,w.id DESC LIMIT 200`,
        [auth.org, ...allowed],
      );
      return res.json({ wastage: rows });
    } catch (error) {
      return next(error);
    }
  },
);

inventoryOpsRouter.post(
  '/inventory/wastage',
  requirePermission('stock.wastage.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ingredientId = normalizeUuid(body.ingredientId);
    const quantity = parsePositiveDecimal6(body.quantity);
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 191) : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '';
    const providedOpId = body.operationId !== undefined ? normalizeUuid(body.operationId) : null;
    if (body.operationId !== undefined && !providedOpId) {
      return sendError(res, 400, 'INVALID_OPERATION_ID', 'operationId must be a valid UUID.');
    }
    if (!ingredientId || !quantity || !reason) {
      return sendError(
        res,
        400,
        'INVALID_WASTAGE',
        'Provide ingredientId, positive quantity, and reason.',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const loc = await resolveAuthorizedLocation(connection, req, body.locationId, body.branchId, {
        allowWarehouse: true,
        warehousePermission: 'transfers.warehouse',
      });
      const operationId = providedOpId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        `SELECT w.id,w.wastage_number,w.location_id,wi.ingredient_id,wi.quantity,wi.unit_cost_paisa
         FROM stock_wastage w
         LEFT JOIN stock_wastage_items wi ON wi.organization_id=w.organization_id AND wi.stock_wastage_id=w.id
         WHERE w.organization_id=? AND w.id=? LIMIT 1`,
        [auth.org, operationId],
      );
      if (existing[0]) {
        if (String(existing[0].location_id).toLowerCase() !== loc.id.toLowerCase()) {
          throw new InventoryOpError(
            409,
            'OPERATION_ID_CONFLICT',
            'operationId already belongs to another location.',
          );
        }
        await connection.commit();
        return res.json({
          wastageId: String(existing[0].id),
          wastageNumber: String(existing[0].wastage_number),
          ingredientId: String(existing[0].ingredient_id),
          quantity: String(existing[0].quantity),
          unitCostPaisa: String(existing[0].unit_cost_paisa),
          alreadyApplied: true,
        });
      }

      const [ingRows] = await connection.query<RowDataPacket[]>(
        'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, ingredientId],
      );
      const ingredient = ingRows[0];
      if (!ingredient || Number(ingredient.is_active) !== 1) {
        throw new InventoryOpError(400, 'INGREDIENT_INVALID', 'Active ingredient not found.');
      }

      const at = new Date();
      const bal = await ensureBalanceRows(connection, auth.org, loc.id, ingredientId, at);
      if (quantity > bal.quantity) {
        throw new InventoryOpError(
          409,
          'INSUFFICIENT_STOCK',
          'Wastage quantity exceeds available stock.',
        );
      }
      const valueDelta = paisaValue(quantity, bal.wac);
      const nextQty = bal.quantity - quantity;
      const nextVal = bal.valueMinor - valueDelta;
      if (nextVal < 0n) {
        throw new InventoryOpError(
          409,
          'INVENTORY_VALUE_MISMATCH',
          'Inventory value would become negative; review costing first.',
        );
      }
      const nextWac = nextQty === 0n ? 0n : bal.wac;
      const movementId = uuid();
      const wastageNumber = `WST-${operationId}`;

      await connection.query(
        `INSERT INTO stock_wastage(id,organization_id,location_id,wastage_number,reason,status,created_at,updated_at)
         VALUES(?,?,?,?,?,'finalized',?,?)`,
        [operationId, auth.org, loc.id, wastageNumber, reason, at, at],
      );
      await connection.query(
        `INSERT INTO stock_wastage_items(id,organization_id,stock_wastage_id,ingredient_id,quantity,unit_cost_paisa,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [
          uuid(),
          auth.org,
          operationId,
          ingredientId,
          formatScaledDecimal(quantity),
          formatScaledDecimal(bal.wac),
          at,
          at,
        ],
      );
      await connection.query(
        'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
        [formatScaledDecimal(nextQty), at, auth.org, loc.id, ingredientId],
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
          ingredientId,
        ],
      );
      await connection.query(
        `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
          source_type,source_id,occurred_at,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'wastage',?,?,?,?)`,
        [
          movementId,
          auth.org,
          loc.id,
          ingredientId,
          formatScaledDecimal(-quantity),
          formatScaledDecimal(bal.wac),
          operationId,
          at,
          at,
          at,
        ],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'stock.wastage.create','stock_wastage',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          operationId,
          JSON.stringify({
            locationId: loc.id,
            ingredientId,
            quantity: formatScaledDecimal(quantity),
            unitCostPaisa: formatScaledDecimal(bal.wac),
            reason,
            notes: notes || null,
          }),
          at,
          at,
          at,
        ],
      );
      await publishWebSyncEvent(connection, {
        id: operationId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'inventory.wastage',
        aggregateType: 'stock_wastage',
        aggregateId: operationId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: operationId,
          eventId: operationId,
          idempotencyKey: operationId,
          occurredAt: at.toISOString(),
          operationId,
          operationType: 'wastage',
          stockLocationId: loc.id,
          ingredientId,
          baseUnitId: String(ingredient.base_unit_id),
          direction: 'decrease',
          quantityBeforeScaled: safeInt(bal.quantity, 'Quantity before'),
          requestedQuantityDeltaScaled: safeInt(-quantity, 'Requested delta'),
          quantityDeltaScaled: safeInt(-quantity, 'Quantity delta'),
          quantityAfterScaled: safeInt(nextQty, 'Quantity after'),
          quantityScaled: safeInt(quantity, 'Quantity'),
          unitCostScaled: safeInt(bal.wac, 'Unit cost'),
          inventoryValueBeforeMinor: safeInt(bal.valueMinor, 'Value before'),
          inventoryValueAfterMinor: safeInt(nextVal, 'Value after'),
          inventoryValueChangeMinor: safeInt(-valueDelta, 'Value change'),
          wacBeforeScaled: safeInt(bal.wac, 'WAC before'),
          wacAfterScaled: safeInt(nextWac, 'WAC after'),
          movementId,
          reason,
          notes: notes || null,
          actorUserId: auth.sub,
          auditId,
          dependsOnEventId: null,
        },
      });
      await connection.commit();
      return res.status(201).json({
        wastageId: operationId,
        wastageNumber,
        movementId,
        locationId: loc.id,
        ingredientId,
        quantityBefore: formatScaledDecimal(bal.quantity),
        quantity: formatScaledDecimal(quantity),
        quantityAfter: formatScaledDecimal(nextQty),
        unitCostPaisa: formatScaledDecimal(bal.wac),
        wastageValueMinor: valueDelta.toString(),
        alreadyApplied: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof InventoryOpError) {
        return sendError(res, error.status, error.code, error.message);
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

// --- Physical Stock Counts ---

inventoryOpsRouter.get(
  '/inventory/counts',
  requirePermission('inventory.view'),
  async (req, res, next) => {
    try {
      const auth = req.auth!;
      const allowed = await listAuthorizedBranchIds(req);
      const includeWarehouses = isOwner(auth.roles);
      if (!allowed.length && !includeWarehouses) return res.json({ counts: [] });
      const cond = includeWarehouses
        ? allowed.length
          ? `(l.branch_id IN (${allowed.map(() => '?').join(',')}) OR l.branch_id IS NULL)`
          : 'l.branch_id IS NULL'
        : `l.branch_id IN (${allowed.map(() => '?').join(',')})`;
      const [counts] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT c.id,c.location_id,l.name location_name,c.count_number,c.status,c.started_at,c.completed_at
         FROM inventory_counts c
         JOIN stock_locations l ON l.organization_id=c.organization_id AND l.id=c.location_id
         WHERE c.organization_id=? AND ${cond}
         ORDER BY c.started_at DESC,c.id DESC LIMIT 100`,
        [auth.org, ...allowed],
      );
      if (!counts.length) return res.json({ counts: [] });
      const ids = counts.map((c) => String(c.id));
      const [items] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT ci.id,ci.inventory_count_id,ci.ingredient_id,i.code ingredient_code,i.name ingredient_name,
          u.code unit_code,ci.expected_quantity,ci.counted_quantity
         FROM inventory_count_items ci
         JOIN ingredients i ON i.organization_id=ci.organization_id AND i.id=ci.ingredient_id
         JOIN units u ON u.organization_id=i.organization_id AND u.id=i.base_unit_id
         WHERE ci.organization_id=? AND ci.inventory_count_id IN (${ids.map(() => '?').join(',')})
         ORDER BY i.name`,
        [auth.org, ...ids],
      );
      return res.json({
        counts: counts.map((c) => ({
          ...c,
          items: items.filter((item) => item.inventory_count_id === c.id),
        })),
      });
    } catch (error) {
      return next(error);
    }
  },
);

inventoryOpsRouter.post(
  '/inventory/counts',
  requirePermission('stock.count.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedId = body.countId !== undefined ? normalizeUuid(body.countId) : null;
    if (body.countId !== undefined && !providedId) {
      return sendError(res, 400, 'INVALID_COUNT_ID', 'countId must be a valid UUID.');
    }
    const rawIds = body.ingredientIds;
    let requestedIngredientIds: string[] | null = null;
    if (rawIds !== undefined) {
      if (!Array.isArray(rawIds) || !rawIds.length || rawIds.length > 500) {
        return sendError(
          res,
          400,
          'INVALID_INGREDIENTS',
          'ingredientIds must be a non-empty array of up to 500 UUIDs.',
        );
      }
      const parsed = rawIds.map(normalizeUuid);
      if (parsed.some((id) => id === null) || new Set(parsed).size !== parsed.length) {
        return sendError(res, 400, 'INVALID_INGREDIENTS', 'ingredientIds must be unique UUIDs.');
      }
      requestedIngredientIds = parsed as string[];
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const loc = await resolveAuthorizedLocation(connection, req, body.locationId, body.branchId, {
        allowWarehouse: true,
        warehousePermission: 'transfers.warehouse',
      });
      const countId = providedId ?? uuid();

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,count_number,status,location_id FROM inventory_counts WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, countId],
      );
      if (existing[0]) {
        if (String(existing[0].location_id).toLowerCase() !== loc.id.toLowerCase()) {
          throw new InventoryOpError(
            409,
            'COUNT_ID_CONFLICT',
            'countId already belongs to another location.',
          );
        }
        await connection.commit();
        return res.json({
          countId: String(existing[0].id),
          countNumber: String(existing[0].count_number),
          status: String(existing[0].status),
          alreadyCreated: true,
        });
      }

      const [ingredients] = requestedIngredientIds
        ? await connection.query<RowDataPacket[]>(
            `SELECT i.id,i.base_unit_id,COALESCE(b.quantity,0) expected_quantity
             FROM ingredients i
             LEFT JOIN inventory_balances b
               ON b.organization_id=i.organization_id AND b.location_id=? AND b.ingredient_id=i.id
             WHERE i.organization_id=? AND i.is_active=1 AND i.id IN (${requestedIngredientIds.map(() => '?').join(',')})
             ORDER BY i.id FOR UPDATE`,
            [loc.id, auth.org, ...requestedIngredientIds],
          )
        : await connection.query<RowDataPacket[]>(
            `SELECT i.id,i.base_unit_id,COALESCE(b.quantity,0) expected_quantity
             FROM ingredients i
             LEFT JOIN inventory_balances b
               ON b.organization_id=i.organization_id AND b.location_id=? AND b.ingredient_id=i.id
             WHERE i.organization_id=? AND i.is_active=1
             ORDER BY i.id FOR UPDATE`,
            [loc.id, auth.org],
          );
      if (!ingredients.length) {
        throw new InventoryOpError(400, 'NO_INGREDIENTS', 'No active ingredients available.');
      }
      if (requestedIngredientIds && ingredients.length !== requestedIngredientIds.length) {
        throw new InventoryOpError(
          400,
          'INVALID_INGREDIENTS',
          'One or more requested ingredients were not found or inactive.',
        );
      }

      const at = new Date();
      const countNumber =
        typeof body.countNumber === 'string' && body.countNumber.trim()
          ? body.countNumber.trim().slice(0, 64)
          : `CNT-${countId.slice(0, 8).toUpperCase()}`;
      await connection.query(
        `INSERT INTO inventory_counts(id,organization_id,location_id,count_number,status,started_at,completed_at,created_at,updated_at)
         VALUES(?,?,?,?,'in_progress',?,NULL,?,?)`,
        [countId, auth.org, loc.id, countNumber, at, at, at],
      );
      const items = [];
      for (const ing of ingredients) {
        const lineId = uuid();
        const expected = formatScaledDecimal(parseScaledDecimal(String(ing.expected_quantity)));
        await connection.query(
          `INSERT INTO inventory_count_items(id,organization_id,inventory_count_id,ingredient_id,expected_quantity,counted_quantity,created_at,updated_at)
           VALUES(?,?,?,?,?,NULL,?,?)`,
          [lineId, auth.org, countId, String(ing.id), expected, at, at],
        );
        items.push({ id: lineId, ingredientId: String(ing.id), expectedQuantity: expected });
      }
      await connection.commit();
      return res.status(201).json({
        countId,
        countNumber,
        locationId: loc.id,
        status: 'in_progress',
        items,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof InventoryOpError) {
        return sendError(res, error.status, error.code, error.message);
      }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        return sendError(res, 409, 'DUPLICATE_COUNT', 'Count number already exists.');
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

inventoryOpsRouter.post(
  '/inventory/counts/:id/finalize',
  requirePermission('stock.count.finalize'),
  async (req, res, next) => {
    const countId = normalizeUuid(req.params.id);
    if (!countId) return sendError(res, 400, 'INVALID_COUNT_ID', 'Invalid count ID.');
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 500) {
      return sendError(res, 400, 'INVALID_ITEMS', 'Provide countedQuantity for each count item.');
    }
    const parsedItems = new Map<string, bigint>();
    for (const raw of rawItems as Array<Record<string, unknown>>) {
      const ingId = normalizeUuid(raw?.ingredientId);
      const qty = parseNonNegativeDecimal6(raw?.countedQuantity);
      if (!ingId || qty === null || parsedItems.has(ingId)) {
        return sendError(
          res,
          400,
          'INVALID_ITEMS',
          'Each item must have a unique ingredientId and non-negative countedQuantity.',
        );
      }
      parsedItems.set(ingId, qty);
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const [countRows] = await connection.query<RowDataPacket[]>(
        'SELECT id,location_id,count_number,status,started_at,completed_at FROM inventory_counts WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, countId],
      );
      const count = countRows[0];
      if (!count) {
        throw new InventoryOpError(404, 'COUNT_NOT_FOUND', 'Inventory count was not found.');
      }
      const loc = await resolveAuthorizedLocation(
        connection,
        req,
        String(count.location_id),
        null,
        { allowWarehouse: true, warehousePermission: 'transfers.warehouse' },
      );

      if (String(count.status) === 'finalized') {
        await connection.commit();
        return res.json({
          countId,
          countNumber: String(count.count_number),
          status: 'finalized',
          alreadyFinalized: true,
        });
      }
      if (String(count.status) !== 'in_progress') {
        throw new InventoryOpError(409, 'COUNT_STATE', 'Inventory count cannot be finalized.');
      }

      const [lineRows] = await connection.query<RowDataPacket[]>(
        `SELECT ci.id,ci.ingredient_id,ci.expected_quantity,i.base_unit_id
         FROM inventory_count_items ci
         JOIN ingredients i ON i.organization_id=ci.organization_id AND i.id=ci.ingredient_id
         WHERE ci.organization_id=? AND ci.inventory_count_id=?
         ORDER BY ci.ingredient_id FOR UPDATE`,
        [auth.org, countId],
      );
      if (lineRows.length !== parsedItems.size) {
        throw new InventoryOpError(
          400,
          'COUNT_ITEMS_MISMATCH',
          'Submit counted quantities for every ingredient in this count.',
        );
      }
      for (const line of lineRows) {
        if (!parsedItems.has(String(line.ingredient_id).toLowerCase())) {
          throw new InventoryOpError(
            400,
            'COUNT_ITEMS_MISMATCH',
            'Submitted items do not match the ingredients in this count.',
          );
        }
      }

      const at = new Date();
      const atIso = at.toISOString();
      const syncLines: Array<Record<string, unknown>> = [];
      const movementReferences: Array<Record<string, unknown>> = [];
      const adjustmentIds: string[] = [];

      // Verify zero concurrent drift before modifying any row.
      const balancesByIng = new Map<
        string,
        { quantity: bigint; wac: bigint; valueMinor: bigint }
      >();
      for (const line of lineRows) {
        const ingId = String(line.ingredient_id);
        const bal = await ensureBalanceRows(connection, auth.org, loc.id, ingId, at);
        const expected = parseScaledDecimal(String(line.expected_quantity));
        if (bal.quantity !== expected) {
          throw new InventoryOpError(
            409,
            'INVENTORY_CHANGED',
            'Stock changed while this count was in progress. Start a new count before finalizing.',
          );
        }
        balancesByIng.set(ingId, bal);
      }

      for (const line of lineRows) {
        const ingId = String(line.ingredient_id);
        const lineId = String(line.id);
        const baseUnitId = String(line.base_unit_id);
        const expected = parseScaledDecimal(String(line.expected_quantity));
        const counted = parsedItems.get(ingId.toLowerCase())!;
        const variance = counted - expected;
        const bal = balancesByIng.get(ingId)!;

        await connection.query(
          'UPDATE inventory_count_items SET counted_quantity=?,updated_at=? WHERE organization_id=? AND id=?',
          [formatScaledDecimal(counted), at, auth.org, lineId],
        );

        let movementId: string | null = null;
        let movementUnitCostScaled: number | null = null;
        let valueChange = 0n;
        let nextVal = bal.valueMinor;
        let nextWac = bal.wac;

        if (variance !== 0n) {
          const absVar = variance > 0n ? variance : -variance;
          const unitCost = bal.wac;
          const deltaVal = paisaValue(absVar, unitCost);
          valueChange = variance > 0n ? deltaVal : -deltaVal;
          nextVal = bal.valueMinor + valueChange;
          if (nextVal < 0n) {
            throw new InventoryOpError(
              409,
              'INVENTORY_VALUE_MISMATCH',
              'Inventory value would become negative; review costing first.',
            );
          }
          nextWac = counted === 0n ? 0n : bal.wac;
          const adjustmentId = uuid();
          adjustmentIds.push(adjustmentId);
          movementId = uuid();
          movementUnitCostScaled = safeInt(unitCost, 'Unit cost');

          await connection.query(
            `INSERT INTO stock_adjustments(id,organization_id,location_id,adjustment_number,reason,status,created_by,inventory_count_id,created_at,updated_at)
             VALUES(?,?,?,?,?,'finalized',?,?,?,?)`,
            [
              adjustmentId,
              auth.org,
              loc.id,
              `ADJ-${adjustmentId}`,
              `Stock count ${String(count.count_number)}`,
              auth.sub,
              countId,
              at,
              at,
            ],
          );
          await connection.query(
            `INSERT INTO stock_adjustment_items(id,organization_id,stock_adjustment_id,ingredient_id,quantity_delta,unit_cost_paisa,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?)`,
            [
              uuid(),
              auth.org,
              adjustmentId,
              ingId,
              formatScaledDecimal(variance),
              formatScaledDecimal(unitCost),
              at,
              at,
            ],
          );
          await connection.query(
            'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
            [formatScaledDecimal(counted), at, auth.org, loc.id, ingId],
          );
          await connection.query(
            'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
            [
              formatScaledDecimal(counted),
              formatScaledDecimal(nextWac),
              nextVal.toString(),
              at,
              auth.org,
              loc.id,
              ingId,
            ],
          );
          await connection.query(
            `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
              source_type,source_id,occurred_at,created_at,updated_at)
             VALUES(?,?,?,?,?,?,'adjustment',?,?,?,?)`,
            [
              movementId,
              auth.org,
              loc.id,
              ingId,
              formatScaledDecimal(variance),
              formatScaledDecimal(unitCost),
              adjustmentId,
              at,
              at,
              at,
            ],
          );
          const adjAuditId = uuid();
          await connection.query(
            `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
             VALUES(?,?,?,'stock.adjustment','stock_adjustment',?,?,?,?,?)`,
            [
              adjAuditId,
              auth.org,
              auth.sub,
              adjustmentId,
              JSON.stringify({
                countId,
                ingredientId: ingId,
                variance: formatScaledDecimal(variance),
              }),
              at,
              at,
              at,
            ],
          );
          // Emit each variance adjustment BEFORE inventory_count.finalized (matches materialize-inventory).
          await publishWebSyncEvent(connection, {
            id: adjustmentId,
            organizationId: auth.org,
            branchId: loc.eventBranchId,
            actorUserId: auth.sub,
            eventType: 'inventory.adjustment',
            aggregateType: 'stock_adjustment',
            aggregateId: adjustmentId,
            occurredAt: at,
            payload: {
              contractVersion: 2,
              organizationId: auth.org,
              branchId: loc.eventBranchId,
              deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
              sourceTransactionId: adjustmentId,
              eventId: adjustmentId,
              idempotencyKey: adjustmentId,
              occurredAt: atIso,
              operationId: adjustmentId,
              operationType: 'adjustment',
              stockLocationId: loc.id,
              ingredientId: ingId,
              baseUnitId,
              direction: variance > 0n ? 'increase' : 'decrease',
              quantityBeforeScaled: safeInt(bal.quantity, 'Quantity before'),
              requestedQuantityDeltaScaled: safeInt(variance, 'Requested delta'),
              quantityDeltaScaled: safeInt(variance, 'Quantity delta'),
              quantityAfterScaled: safeInt(counted, 'Quantity after'),
              quantityScaled: safeInt(absVar, 'Quantity'),
              unitCostScaled: safeInt(unitCost, 'Unit cost'),
              inventoryValueBeforeMinor: safeInt(bal.valueMinor, 'Value before'),
              inventoryValueAfterMinor: safeInt(nextVal, 'Value after'),
              inventoryValueChangeMinor: safeInt(valueChange, 'Value change'),
              wacBeforeScaled: safeInt(bal.wac, 'WAC before'),
              wacAfterScaled: safeInt(nextWac, 'WAC after'),
              movementId,
              reason: `Stock count ${String(count.count_number)}`,
              notes: null,
              actorUserId: auth.sub,
              auditId: adjAuditId,
              dependsOnEventId: null,
            },
          });
          movementReferences.push({
            movementId,
            stockLocationId: loc.id,
            ingredientId: ingId,
            quantityDeltaScaled: safeInt(variance, 'Variance'),
            unitCostScaled: movementUnitCostScaled,
            sourceType: 'adjustment',
            sourceId: adjustmentId,
            occurredAt: atIso,
          });
        }

        syncLines.push({
          countLineId: lineId,
          ingredientId: ingId,
          baseUnitId,
          systemQuantityScaled: safeInt(expected, 'Expected qty'),
          countedQuantityScaled: safeInt(counted, 'Counted qty'),
          varianceScaled: safeInt(variance, 'Variance'),
          movementId,
          movementUnitCostScaled,
          inventoryValueChangeMinor: safeInt(valueChange, 'Value change'),
          quantityAfterScaled: safeInt(counted, 'Quantity after'),
          wacAfterScaled: safeInt(nextWac, 'WAC after'),
          inventoryValueAfterMinor: safeInt(nextVal, 'Value after'),
        });
      }

      await connection.query(
        "UPDATE inventory_counts SET status='finalized',completed_at=?,updated_at=? WHERE organization_id=? AND id=?",
        [at, at, auth.org, countId],
      );
      const countAuditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'stock.count.finalize','inventory_count',?,?,?,?,?)`,
        [
          countAuditId,
          auth.org,
          auth.sub,
          countId,
          JSON.stringify({ locationId: loc.id, adjustments: adjustmentIds.length }),
          at,
          at,
          at,
        ],
      );
      await publishWebSyncEvent(connection, {
        id: countId,
        organizationId: auth.org,
        branchId: loc.eventBranchId,
        actorUserId: auth.sub,
        eventType: 'inventory_count.finalized',
        aggregateType: 'inventory_count',
        aggregateId: countId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: loc.eventBranchId,
          deviceId: webOriginDeviceId(auth.org, loc.eventBranchId),
          sourceTransactionId: countId,
          eventId: countId,
          idempotencyKey: countId,
          occurredAt: atIso,
          countId,
          countNumber: String(count.count_number),
          stockLocationId: loc.id,
          status: 'finalized',
          startedAt: new Date(count.started_at as string | Date).toISOString(),
          finalizedAt: atIso,
          finalizedBy: auth.sub,
          auditId: countAuditId,
          dependsOnEventId: null,
          lines: syncLines,
          movementReferences,
        },
      });
      await connection.commit();
      return res.json({
        countId,
        countNumber: String(count.count_number),
        status: 'finalized',
        adjustmentsCreated: adjustmentIds.length,
        adjustmentIds,
        alreadyFinalized: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof InventoryOpError) {
        return sendError(res, error.status, error.code, error.message);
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
