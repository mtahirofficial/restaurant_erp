import { Router, type Request } from 'express';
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

export const transferOpsRouter = Router();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const decimal6Pattern = /^\d{1,12}(\.\d{1,6})?$/;
const isOwner = (roles: string[]) => roles.some((r) => r.toLowerCase() === 'owner');
const paisaValue = (quantityMicros: bigint, costMicros: bigint) =>
  roundHalfUp(quantityMicros * costMicros, 1_000_000_000_000n);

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
function safeInt(value: bigint, label: string): number {
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label} exceeds the supported safe integer range.`);
  }
  return Number(value);
}

class TransferError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface TransferLoc {
  id: string;
  branchId: string | null;
  locationType: string;
}

async function loadActiveLoc(
  connection: PoolConnection,
  orgId: string,
  id: string,
): Promise<TransferLoc> {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT id,branch_id,location_type,status FROM stock_locations WHERE organization_id=? AND id=? FOR UPDATE',
    [orgId, id],
  );
  const row = rows[0];
  if (!row || String(row.status) !== 'active' || String(row.location_type) === 'transit') {
    throw new TransferError(404, 'LOCATION_NOT_FOUND', 'Active stock location not found.');
  }
  return {
    id: String(row.id),
    branchId: row.branch_id ? String(row.branch_id) : null,
    locationType: String(row.location_type),
  };
}

function assertTransferDirectionPermission(req: Request, source: TransferLoc, dest: TransferLoc) {
  const auth = req.auth!;
  if (isOwner(auth.roles)) return;
  const has = (p: string) => auth.permissions.includes(p);
  if (source.locationType === 'warehouse' || dest.locationType === 'warehouse') {
    if (!has('transfers.warehouse')) {
      throw new TransferError(403, 'FORBIDDEN', 'Warehouse transfer permission required.');
    }
  }
  if (source.locationType === 'branch' && dest.locationType === 'branch') {
    if (!has('transfers.branch_to_branch')) {
      throw new TransferError(403, 'FORBIDDEN', 'Branch-to-branch transfer permission required.');
    }
  }
  if (source.locationType === 'branch' && dest.locationType === 'warehouse') {
    if (!has('transfers.branch_to_warehouse')) {
      throw new TransferError(
        403,
        'FORBIDDEN',
        'Branch-to-warehouse transfer permission required.',
      );
    }
  }
}

async function assertCanAccessLoc(req: Request, loc: TransferLoc) {
  const auth = req.auth!;
  if (loc.locationType === 'warehouse' || loc.branchId === null) {
    if (!isOwner(auth.roles) && !auth.permissions.includes('transfers.warehouse')) {
      throw new TransferError(403, 'LOCATION_DENIED', 'Warehouse access denied.');
    }
    return;
  }
  if (!(await assertBranchAccess(auth, loc.branchId))) {
    throw new TransferError(403, 'BRANCH_DENIED', 'Branch access denied.');
  }
}

async function resolveEventBranch(
  connection: PoolConnection,
  req: Request,
  preferred: string | null,
  fallback: string | null,
): Promise<string> {
  const candidate = await resolveWebEventBranchId(
    connection,
    req.auth!.org,
    preferred ?? fallback ?? req.auth!.branch,
  );
  if (!candidate) {
    throw new TransferError(409, 'BRANCH_MISSING', 'No active branch found for sync event.');
  }
  return candidate;
}

async function latestEventId(
  connection: PoolConnection,
  orgId: string,
  transferId: string,
  eventType: string,
): Promise<string | null> {
  const [rows] = await connection.query<RowDataPacket[]>(
    'SELECT id FROM sync_events WHERE organization_id=? AND aggregate_id=? AND event_type=? ORDER BY occurred_at DESC LIMIT 1',
    [orgId, transferId, eventType],
  );
  return rows[0] ? String(rows[0].id) : null;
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
    `SELECT b.quantity,c.average_cost_paisa,c.inventory_value_minor
     FROM inventory_balances b JOIN inventory_costs c
       ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id
     WHERE b.organization_id=? AND b.location_id=? AND b.ingredient_id=? FOR UPDATE`,
    [orgId, locationId, ingredientId],
  );
  return {
    quantity: parseScaledDecimal(String(rows[0]!.quantity)),
    wac: parseScaledDecimal(String(rows[0]!.average_cost_paisa)),
    valueMinor: BigInt(String(rows[0]!.inventory_value_minor)),
  };
}

// --- List Transfers ---

transferOpsRouter.get('/transfers', requirePermission('transfers.view'), async (req, res, next) => {
  try {
    const auth = req.auth!;
    const [branches] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT b.id FROM branches b WHERE b.organization_id=? AND b.status='active'
       AND (?=1 OR EXISTS(SELECT 1 FROM user_branch_access a WHERE a.organization_id=b.organization_id AND a.branch_id=b.id AND a.user_id=?))`,
      [auth.org, isOwner(auth.roles) ? 1 : 0, auth.sub],
    );
    const branchIds = branches.map((b) => String(b.id));
    const includeWarehouses =
      isOwner(auth.roles) || auth.permissions.includes('transfers.warehouse');
    if (!branchIds.length && !includeWarehouses) return res.json({ transfers: [] });
    const locMatch = (alias: string) =>
      includeWarehouses
        ? branchIds.length
          ? `(${alias}.branch_id IN (${branchIds.map(() => '?').join(',')}) OR ${alias}.branch_id IS NULL)`
          : `${alias}.branch_id IS NULL`
        : `${alias}.branch_id IN (${branchIds.map(() => '?').join(',')})`;
    const [transfers] = await getMysqlPool().query<RowDataPacket[]>(
      `SELECT t.id,t.transfer_number,t.source_location_id,sl.name source_name,sl.branch_id source_branch_id,
        t.destination_location_id,dl.name destination_name,dl.branch_id destination_branch_id,
        t.transit_location_id,t.status,t.notes,t.created_by,t.approved_by,t.dispatched_by,t.received_by,
        t.submitted_at,t.shipped_at,t.completed_at,t.created_at
       FROM stock_transfers t
       JOIN stock_locations sl ON sl.organization_id=t.organization_id AND sl.id=t.source_location_id
       JOIN stock_locations dl ON dl.organization_id=t.organization_id AND dl.id=t.destination_location_id
       WHERE t.organization_id=? AND (${locMatch('sl')} OR ${locMatch('dl')})
       ORDER BY t.created_at DESC,t.id DESC LIMIT 200`,
      [auth.org, ...branchIds, ...branchIds],
    );
    if (!transfers.length) return res.json({ transfers: [] });
    const ids = transfers.map((t) => String(t.id));
    const slots = ids.map(() => '?').join(',');
    const [[items], [discrepancies]] = await Promise.all([
      getMysqlPool().query<RowDataPacket[]>(
        `SELECT ti.id,ti.stock_transfer_id,ti.ingredient_id,i.name ingredient_name,
          ti.shipped_quantity,ti.source_cost_paisa,
          (SELECT COALESCE(SUM(ri.received_quantity+ri.missing_quantity),0) FROM stock_transfer_receipt_items ri WHERE ri.organization_id=ti.organization_id AND ri.stock_transfer_item_id=ti.id)
          + (SELECT COALESCE(SUM(rm.missing_quantity),0) FROM stock_transfer_receipt_missing_items rm WHERE rm.organization_id=ti.organization_id AND rm.stock_transfer_item_id=ti.id) accounted_quantity
         FROM stock_transfer_items ti
         JOIN ingredients i ON i.organization_id=ti.organization_id AND i.id=ti.ingredient_id
         WHERE ti.organization_id=? AND ti.stock_transfer_id IN (${slots}) ORDER BY i.name`,
        [auth.org, ...ids],
      ),
      getMysqlPool().query<RowDataPacket[]>(
        `SELECT id,stock_transfer_id,stock_transfer_item_id,discrepancy_type,quantity,estimated_cost_minor,status,resolution_notes
         FROM stock_transfer_discrepancies WHERE organization_id=? AND stock_transfer_id IN (${slots})`,
        [auth.org, ...ids],
      ),
    ]);
    return res.json({
      transfers: transfers.map((t) => ({
        ...t,
        items: items.filter((item) => item.stock_transfer_id === t.id),
        discrepancies: discrepancies.filter((d) => d.stock_transfer_id === t.id),
      })),
    });
  } catch (error) {
    return next(error);
  }
});

// --- Create Transfer (draft) ---

transferOpsRouter.post(
  '/transfers',
  requirePermission('transfers.create'),
  async (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedId = body.transferId !== undefined ? normalizeUuid(body.transferId) : null;
    if (body.transferId !== undefined && !providedId) {
      return sendError(res, 400, 'INVALID_TRANSFER_ID', 'transferId must be a valid UUID.');
    }
    const sourceLocationId = normalizeUuid(body.sourceLocationId);
    const destinationLocationId = normalizeUuid(body.destinationLocationId);
    const rawLines = body.lines;
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) || null : null;
    if (
      !sourceLocationId ||
      !destinationLocationId ||
      sourceLocationId === destinationLocationId ||
      !Array.isArray(rawLines) ||
      !rawLines.length ||
      rawLines.length > 200
    ) {
      return sendError(
        res,
        400,
        'INVALID_TRANSFER',
        'Provide distinct sourceLocationId, destinationLocationId, and 1–200 lines.',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const transferId = providedId ?? uuid();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,transfer_number,status,transit_location_id FROM stock_transfers WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, transferId],
      );
      if (existing[0]) {
        await connection.commit();
        return res.json({
          transferId: String(existing[0].id),
          transferNumber: String(existing[0].transfer_number),
          transitLocationId: String(existing[0].transit_location_id),
          status: String(existing[0].status),
          alreadyCreated: true,
        });
      }

      const source = await loadActiveLoc(connection, auth.org, sourceLocationId);
      const dest = await loadActiveLoc(connection, auth.org, destinationLocationId);
      await assertCanAccessLoc(req, source);
      assertTransferDirectionPermission(req, source, dest);

      const seen = new Set<string>();
      const prepared: Array<{
        transferItemId: string;
        ingredientId: string;
        baseUnitId: string;
        requestedQuantityScaled: bigint;
      }> = [];
      for (const raw of rawLines as Array<Record<string, unknown>>) {
        const ingredientId = normalizeUuid(raw?.ingredientId);
        const qty = parsePosDec6(raw?.quantity ?? raw?.requestedQuantity);
        if (!ingredientId || !qty || seen.has(ingredientId)) {
          throw new TransferError(
            400,
            'INVALID_TRANSFER_LINE',
            'Each line needs a unique ingredientId and positive quantity.',
          );
        }
        seen.add(ingredientId);
        const [ingRows] = await connection.query<RowDataPacket[]>(
          'SELECT id,base_unit_id,is_active FROM ingredients WHERE organization_id=? AND id=? FOR UPDATE',
          [auth.org, ingredientId],
        );
        if (!ingRows[0] || Number(ingRows[0].is_active) !== 1) {
          throw new TransferError(400, 'INGREDIENT_INVALID', 'Active ingredient not found.');
        }
        prepared.push({
          transferItemId: uuid(),
          ingredientId,
          baseUnitId: String(ingRows[0].base_unit_id),
          requestedQuantityScaled: qty,
        });
      }

      const at = new Date();
      const transitLocationId = uuid();
      const transferNumber =
        typeof body.transferNumber === 'string' && body.transferNumber.trim()
          ? body.transferNumber.trim().slice(0, 64)
          : `TRF-${transferId.slice(0, 8).toUpperCase()}`;

      await connection.query(
        `INSERT INTO stock_locations(id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at)
         VALUES(?,?,NULL,?,?,'transit','active',?,?)`,
        [
          transitLocationId,
          auth.org,
          `TRANSIT-${transferId.slice(0, 8)}`,
          `In transit ${transferNumber}`,
          at,
          at,
        ],
      );
      await connection.query(
        `INSERT INTO stock_transfers(id,organization_id,source_location_id,destination_location_id,
          transit_location_id,transfer_number,status,created_by,device_id,notes,idempotency_key,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'draft',?,NULL,?,?,?,?)`,
        [
          transferId,
          auth.org,
          source.id,
          dest.id,
          transitLocationId,
          transferNumber,
          auth.sub,
          notes,
          transferId,
          at,
          at,
        ],
      );
      for (const line of prepared) {
        await connection.query(
          `INSERT INTO stock_transfer_items(id,organization_id,stock_transfer_id,ingredient_id,shipped_quantity,source_cost_paisa,created_at,updated_at)
           VALUES(?,?,?,?,?,0,?,?)`,
          [
            line.transferItemId,
            auth.org,
            transferId,
            line.ingredientId,
            formatScaledDecimal(line.requestedQuantityScaled),
            at,
            at,
          ],
        );
      }
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'transfers.create','stock_transfer',?,?,?,?,?)`,
        [auditId, auth.org, auth.sub, transferId, JSON.stringify({ transferNumber }), at, at, at],
      );
      const eventBranchId = await resolveEventBranch(
        connection,
        req,
        source.branchId,
        dest.branchId,
      );
      await publishWebSyncEvent(connection, {
        id: transferId,
        organizationId: auth.org,
        branchId: eventBranchId,
        actorUserId: auth.sub,
        eventType: 'transfer.created',
        aggregateType: 'stock_transfer',
        aggregateId: transferId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: eventBranchId,
          deviceId: webOriginDeviceId(auth.org, eventBranchId),
          sourceTransactionId: transferId,
          eventId: transferId,
          idempotencyKey: transferId,
          occurredAt: at.toISOString(),
          transferId,
          transferNumber,
          sourceLocationId: source.id,
          destinationLocationId: dest.id,
          transitLocationId,
          sourceBranchId: source.branchId,
          destinationBranchId: dest.branchId,
          status: 'draft',
          createdBy: auth.sub,
          notes,
          auditId,
          dependsOnEventId: null,
          lines: prepared.map((l) => ({
            transferItemId: l.transferItemId,
            ingredientId: l.ingredientId,
            requestedQuantityScaled: safeInt(l.requestedQuantityScaled, 'Requested quantity'),
            baseUnitId: l.baseUnitId,
          })),
        },
      });
      await connection.commit();
      return res.status(201).json({
        transferId,
        transferNumber,
        transitLocationId,
        status: 'draft',
        items: prepared.map((l) => ({
          id: l.transferItemId,
          ingredientId: l.ingredientId,
          requestedQuantity: formatScaledDecimal(l.requestedQuantityScaled),
        })),
        alreadyCreated: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof TransferError) {
        return sendError(res, error.status, error.code, error.message);
      }
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
        return sendError(res, 409, 'DUPLICATE_TRANSFER', 'Transfer number already exists.');
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);

// --- Lifecycle transitions: submit / approve / cancel ---

for (const action of ['submit', 'approve', 'cancel'] as const) {
  const permission =
    action === 'submit'
      ? 'transfers.submit'
      : action === 'approve'
        ? 'transfers.approve'
        : 'transfers.cancel';
  transferOpsRouter.post(
    `/transfers/:id/${action}`,
    requirePermission(permission),
    async (req, res, next) => {
      const transferId = normalizeUuid(req.params.id);
      if (!transferId) return sendError(res, 400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
      const connection = await getMysqlPool().getConnection();
      try {
        await connection.beginTransaction();
        const auth = req.auth!;
        const [rows] = await connection.query<RowDataPacket[]>(
          'SELECT * FROM stock_transfers WHERE organization_id=? AND id=? FOR UPDATE',
          [auth.org, transferId],
        );
        const row = rows[0];
        if (!row) throw new TransferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
        const source = await loadActiveLoc(connection, auth.org, String(row.source_location_id));
        const dest = await loadActiveLoc(connection, auth.org, String(row.destination_location_id));
        await assertCanAccessLoc(req, source);
        assertTransferDirectionPermission(req, source, dest);

        const prevStatus = String(row.status);
        const nextStatus =
          action === 'submit' ? 'submitted' : action === 'approve' ? 'approved' : 'cancelled';
        if (prevStatus === nextStatus) {
          await connection.commit();
          return res.json({ transferId, status: nextStatus, alreadyInState: true });
        }
        if (
          (action === 'submit' && prevStatus !== 'draft') ||
          (action === 'approve' && prevStatus !== 'submitted') ||
          (action === 'cancel' &&
            (!['draft', 'submitted', 'approved'].includes(prevStatus) || row.shipped_at !== null))
        ) {
          throw new TransferError(
            409,
            'TRANSFER_STATE',
            `Cannot ${action} a transfer in status '${prevStatus}'.`,
          );
        }

        const cancellationReason =
          action === 'cancel'
            ? typeof req.body?.reason === 'string' && req.body.reason.trim()
              ? req.body.reason.trim().slice(0, 500)
              : 'Cancelled before dispatch'
            : null;
        const at = new Date();
        await connection.query(
          `UPDATE stock_transfers SET status=?,updated_at=?
           ${action === 'submit' ? ',submitted_at=?' : ''}
           ${action === 'approve' ? ',approved_by=?' : ''}
           WHERE organization_id=? AND id=?`,
          [
            nextStatus,
            at,
            ...(action === 'submit' ? [at] : []),
            ...(action === 'approve' ? [auth.sub] : []),
            auth.org,
            transferId,
          ],
        );
        const auditId = uuid();
        await connection.query(
          `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,'stock_transfer',?,?,?,?,?)`,
          [
            auditId,
            auth.org,
            auth.sub,
            permission,
            transferId,
            JSON.stringify({ previousStatus: prevStatus, status: nextStatus, cancellationReason }),
            at,
            at,
            at,
          ],
        );
        const dependsEventType =
          action === 'submit'
            ? 'transfer.created'
            : action === 'approve'
              ? 'transfer.submitted'
              : prevStatus === 'approved'
                ? 'transfer.approved'
                : prevStatus === 'submitted'
                  ? 'transfer.submitted'
                  : 'transfer.created';
        const dependsOnEventId =
          (await latestEventId(connection, auth.org, transferId, dependsEventType)) ?? transferId;
        const eventBranchId = await resolveEventBranch(
          connection,
          req,
          source.branchId,
          dest.branchId,
        );
        const eventId = uuid();
        const eventType =
          action === 'submit'
            ? 'transfer.submitted'
            : action === 'approve'
              ? 'transfer.approved'
              : 'transfer.cancelled';
        await publishWebSyncEvent(connection, {
          id: eventId,
          organizationId: auth.org,
          branchId: eventBranchId,
          actorUserId: auth.sub,
          eventType,
          aggregateType: 'stock_transfer',
          aggregateId: transferId,
          occurredAt: at,
          payload: {
            contractVersion: 2,
            organizationId: auth.org,
            branchId: eventBranchId,
            deviceId: webOriginDeviceId(auth.org, eventBranchId),
            sourceTransactionId: transferId,
            eventId,
            idempotencyKey: eventId,
            occurredAt: at.toISOString(),
            transferId,
            transferNumber: String(row.transfer_number),
            sourceLocationId: source.id,
            destinationLocationId: dest.id,
            transitLocationId: String(row.transit_location_id),
            sourceBranchId: source.branchId,
            destinationBranchId: dest.branchId,
            previousStatus: prevStatus,
            status: nextStatus,
            changedBy: auth.sub,
            auditId,
            dependsOnEventId,
            ...(action === 'cancel' ? { dispatched: false, cancellationReason } : {}),
          },
        });
        await connection.commit();
        return res.json({ transferId, status: nextStatus, alreadyInState: false });
      } catch (error) {
        await connection.rollback().catch(() => undefined);
        if (error instanceof TransferError) {
          return sendError(res, error.status, error.code, error.message);
        }
        return next(error);
      } finally {
        connection.release();
      }
    },
  );
}

// --- Dispatch ---

transferOpsRouter.post(
  '/transfers/:id/dispatch',
  requirePermission('transfers.dispatch'),
  async (req, res, next) => {
    const transferId = normalizeUuid(req.params.id);
    if (!transferId) return sendError(res, 400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM stock_transfers WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, transferId],
      );
      const row = rows[0];
      if (!row) throw new TransferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
      const source = await loadActiveLoc(connection, auth.org, String(row.source_location_id));
      const dest = await loadActiveLoc(connection, auth.org, String(row.destination_location_id));
      await assertCanAccessLoc(req, source);
      assertTransferDirectionPermission(req, source, dest);

      if (String(row.status) === 'in_transit' && row.shipped_at !== null) {
        await connection.commit();
        return res.json({ transferId, status: 'in_transit', alreadyDispatched: true });
      }
      if (String(row.status) !== 'approved' || row.shipped_at !== null) {
        throw new TransferError(
          409,
          'TRANSFER_STATE',
          'Only an approved undispatched transfer can be dispatched.',
        );
      }

      const [items] = await connection.query<RowDataPacket[]>(
        `SELECT ti.id,ti.ingredient_id,ti.shipped_quantity,i.base_unit_id
         FROM stock_transfer_items ti
         JOIN ingredients i ON i.organization_id=ti.organization_id AND i.id=ti.ingredient_id
         WHERE ti.organization_id=? AND ti.stock_transfer_id=? ORDER BY ti.ingredient_id FOR UPDATE`,
        [auth.org, transferId],
      );
      if (!items.length) throw new TransferError(409, 'EMPTY_TRANSFER', 'Transfer has no items.');

      const at = new Date();
      const atIso = at.toISOString();
      const eventId = uuid();
      const transitId = String(row.transit_location_id);
      const syncLines: Array<Record<string, unknown>> = [];
      const movementReferences: Array<Record<string, unknown>> = [];

      for (const item of items) {
        const ingId = String(item.ingredient_id);
        const qty = parseScaledDecimal(String(item.shipped_quantity));
        const srcBal = await ensureBalanceRows(connection, auth.org, source.id, ingId, at);
        const trBal = await ensureBalanceRows(connection, auth.org, transitId, ingId, at);
        if (srcBal.quantity < qty) {
          throw new TransferError(
            409,
            'INSUFFICIENT_STOCK',
            `Insufficient stock at source for ingredient ${ingId}.`,
          );
        }
        const cost = srcBal.wac;
        const dispatchVal = paisaValue(qty, cost);
        if (srcBal.valueMinor < dispatchVal) {
          throw new TransferError(
            409,
            'INVENTORY_VALUE_MISMATCH',
            'Source inventory value is below dispatch cost.',
          );
        }
        const srcAfter = srcBal.quantity - qty;
        const srcValAfter = srcBal.valueMinor - dispatchVal;
        const trAfter = trBal.quantity + qty;
        const trValAfter = trBal.valueMinor + dispatchVal;
        const outMoveId = uuid();
        const inMoveId = uuid();

        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(srcAfter), at, auth.org, source.id, ingId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [
            formatScaledDecimal(srcAfter),
            formatScaledDecimal(srcAfter === 0n ? 0n : cost),
            srcValAfter.toString(),
            at,
            auth.org,
            source.id,
            ingId,
          ],
        );
        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(trAfter), at, auth.org, transitId, ingId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [
            formatScaledDecimal(trAfter),
            formatScaledDecimal(cost),
            trValAfter.toString(),
            at,
            auth.org,
            transitId,
            ingId,
          ],
        );
        await connection.query(
          'UPDATE stock_transfer_items SET source_cost_paisa=?,updated_at=? WHERE organization_id=? AND id=?',
          [formatScaledDecimal(cost), at, auth.org, String(item.id)],
        );
        await connection.query(
          `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
            source_type,source_id,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'transfer_dispatch',?,?,?,?)`,
          [
            outMoveId,
            auth.org,
            source.id,
            ingId,
            formatScaledDecimal(-qty),
            formatScaledDecimal(cost),
            transferId,
            at,
            at,
            at,
          ],
        );
        await connection.query(
          `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
            source_type,source_id,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'transfer_dispatch',?,?,?,?)`,
          [
            inMoveId,
            auth.org,
            transitId,
            ingId,
            formatScaledDecimal(qty),
            formatScaledDecimal(cost),
            transferId,
            at,
            at,
            at,
          ],
        );
        syncLines.push({
          transferItemId: String(item.id),
          ingredientId: ingId,
          requestedQuantityScaled: safeInt(qty, 'Requested qty'),
          dispatchedQuantityScaled: safeInt(qty, 'Dispatched qty'),
          sourceQuantityBeforeScaled: safeInt(srcBal.quantity, 'Source before'),
          sourceQuantityAfterScaled: safeInt(srcAfter, 'Source after'),
          sourceCostScaled: safeInt(cost, 'Source cost'),
          dispatchedValueMinor: safeInt(dispatchVal, 'Dispatched value'),
          inTransitQuantityScaled: safeInt(trAfter, 'In transit qty'),
          inTransitValueMinor: safeInt(trValAfter, 'In transit value'),
          baseUnitId: String(item.base_unit_id),
        });
        movementReferences.push(
          {
            movementId: outMoveId,
            locationId: source.id,
            ingredientId: ingId,
            quantityDeltaScaled: safeInt(-qty, 'Out delta'),
            unitCostScaled: safeInt(cost, 'Cost'),
            sourceType: 'transfer_dispatch',
            sourceId: transferId,
            occurredAt: atIso,
            syncEventId: eventId,
          },
          {
            movementId: inMoveId,
            locationId: transitId,
            ingredientId: ingId,
            quantityDeltaScaled: safeInt(qty, 'In delta'),
            unitCostScaled: safeInt(cost, 'Cost'),
            sourceType: 'transfer_dispatch',
            sourceId: transferId,
            occurredAt: atIso,
            syncEventId: eventId,
          },
        );
      }

      await connection.query(
        "UPDATE stock_transfers SET status='in_transit',shipped_at=?,dispatched_by=?,updated_at=? WHERE organization_id=? AND id=?",
        [at, auth.sub, at, auth.org, transferId],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'transfers.dispatch','stock_transfer',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          transferId,
          JSON.stringify({ lineCount: syncLines.length }),
          at,
          at,
          at,
        ],
      );
      const approvedEventId =
        (await latestEventId(connection, auth.org, transferId, 'transfer.approved')) ?? transferId;
      const eventBranchId = await resolveEventBranch(
        connection,
        req,
        source.branchId,
        dest.branchId,
      );
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId: eventBranchId,
        actorUserId: auth.sub,
        eventType: 'transfer.dispatched',
        aggregateType: 'stock_transfer',
        aggregateId: transferId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: eventBranchId,
          deviceId: webOriginDeviceId(auth.org, eventBranchId),
          sourceTransactionId: transferId,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          transferId,
          transferNumber: String(row.transfer_number),
          transitLocationId: transitId,
          sourceLocationId: source.id,
          destinationLocationId: dest.id,
          approvedEventId,
          sourceBranchId: source.branchId,
          destinationBranchId: dest.branchId,
          dispatchedAt: atIso,
          dispatchedBy: auth.sub,
          auditId,
          dependsOnEventId: approvedEventId,
          status: 'in_transit',
          lines: syncLines,
          movementReferences,
        },
      });
      await connection.commit();
      return res.json({
        transferId,
        status: 'in_transit',
        lineCount: syncLines.length,
        alreadyDispatched: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof TransferError) {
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

// --- Receive (partial or final, usable / damaged / missing) ---

transferOpsRouter.post(
  '/transfers/:id/receive',
  requirePermission('transfers.receive'),
  async (req, res, next) => {
    const transferId = normalizeUuid(req.params.id);
    if (!transferId) return sendError(res, 400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const providedReceiptId = body.receiptId !== undefined ? normalizeUuid(body.receiptId) : null;
    if (body.receiptId !== undefined && !providedReceiptId) {
      return sendError(res, 400, 'INVALID_RECEIPT_ID', 'receiptId must be a valid UUID.');
    }
    const rawLines = body.lines;
    if (!Array.isArray(rawLines) || !rawLines.length || rawLines.length > 200) {
      return sendError(res, 400, 'INVALID_RECEIPT', 'Provide 1–200 receipt lines.');
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM stock_transfers WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, transferId],
      );
      const row = rows[0];
      if (!row) throw new TransferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
      const source = await loadActiveLoc(connection, auth.org, String(row.source_location_id));
      const dest = await loadActiveLoc(connection, auth.org, String(row.destination_location_id));
      await assertCanAccessLoc(req, dest);
      assertTransferDirectionPermission(req, source, dest);

      const receiptId = providedReceiptId ?? uuid();
      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id,receipt_number FROM stock_transfer_receipts WHERE organization_id=? AND id=? LIMIT 1',
        [auth.org, receiptId],
      );
      if (existing[0]) {
        await connection.commit();
        return res.json({
          receiptId: String(existing[0].id),
          receiptNumber: String(existing[0].receipt_number),
          status: String(row.status),
          alreadyReceived: true,
        });
      }
      if (
        !['in_transit', 'dispatched', 'partially_received', 'discrepancy_review'].includes(
          String(row.status),
        )
      ) {
        throw new TransferError(
          409,
          'TRANSFER_STATE',
          `Transfer in status '${String(row.status)}' cannot receive stock.`,
        );
      }

      const transitId = String(row.transit_location_id);
      const at = new Date();
      const atIso = at.toISOString();
      const receiptNumber =
        typeof body.receiptNumber === 'string' && body.receiptNumber.trim()
          ? body.receiptNumber.trim().slice(0, 64)
          : `TRR-${receiptId.slice(0, 8).toUpperCase()}`;

      await connection.query(
        `INSERT INTO stock_transfer_receipts(id,organization_id,stock_transfer_id,receipt_number,received_at,received_by,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [receiptId, auth.org, transferId, receiptNumber, at, auth.sub, at, at],
      );

      const seen = new Set<string>();
      const syncLines: Array<Record<string, unknown>> = [];
      const discrepancies: Array<Record<string, unknown>> = [];
      const movementReferences: Array<Record<string, unknown>> = [];
      const eventId = uuid();

      for (const raw of rawLines as Array<Record<string, unknown>>) {
        const transferItemId = normalizeUuid(raw?.transferItemId);
        const usable = parseNonNegDec6(raw?.usableQuantity ?? '0');
        const damaged = parseNonNegDec6(raw?.damagedQuantity ?? '0');
        const missing = parseNonNegDec6(raw?.missingQuantity ?? '0');
        if (
          !transferItemId ||
          usable === null ||
          damaged === null ||
          missing === null ||
          seen.has(transferItemId)
        ) {
          throw new TransferError(
            400,
            'INVALID_RECEIPT_LINE',
            'Each line needs a unique transferItemId and valid usable/damaged/missing quantities.',
          );
        }
        seen.add(transferItemId);
        const physicallyReceived = usable + damaged;
        const accounted = physicallyReceived + missing;
        if (accounted <= 0n) {
          throw new TransferError(
            400,
            'INVALID_RECEIPT_LINE',
            'Accounted quantity (usable + damaged + missing) must be positive.',
          );
        }

        const [itemRows] = await connection.query<RowDataPacket[]>(
          `SELECT ti.id,ti.ingredient_id,ti.shipped_quantity,ti.source_cost_paisa,i.base_unit_id
           FROM stock_transfer_items ti
           JOIN ingredients i ON i.organization_id=ti.organization_id AND i.id=ti.ingredient_id
           WHERE ti.organization_id=? AND ti.id=? AND ti.stock_transfer_id=? FOR UPDATE`,
          [auth.org, transferItemId, transferId],
        );
        const item = itemRows[0];
        if (!item) {
          throw new TransferError(404, 'TRANSFER_LINE_NOT_FOUND', 'Transfer item not found.');
        }
        const [priorRows] = await connection.query<RowDataPacket[]>(
          `SELECT (SELECT COALESCE(SUM(received_quantity+missing_quantity),0) FROM stock_transfer_receipt_items WHERE organization_id=? AND stock_transfer_item_id=?)
                + (SELECT COALESCE(SUM(missing_quantity),0) FROM stock_transfer_receipt_missing_items WHERE organization_id=? AND stock_transfer_item_id=?) total`,
          [auth.org, transferItemId, auth.org, transferItemId],
        );
        const shipped = parseScaledDecimal(String(item.shipped_quantity));
        const prior = parseScaledDecimal(String(priorRows[0]?.total ?? '0'));
        if (prior + accounted > shipped) {
          throw new TransferError(
            409,
            'OVER_RECEIPT',
            'Accounted quantity exceeds remaining dispatched quantity.',
          );
        }

        const ingId = String(item.ingredient_id);
        const sourceCost = parseScaledDecimal(String(item.source_cost_paisa));
        const trBal = await ensureBalanceRows(connection, auth.org, transitId, ingId, at);
        const destBal = await ensureBalanceRows(connection, auth.org, dest.id, ingId, at);
        if (trBal.quantity < accounted) {
          throw new TransferError(409, 'TRANSIT_STOCK_MISMATCH', 'Insufficient in-transit stock.');
        }

        const accountedVal = paisaValue(accounted, sourceCost);
        const usableVal = paisaValue(usable, sourceCost);
        const trAfter = trBal.quantity - accounted;
        const trValAfter = trBal.valueMinor - accountedVal;
        if (trValAfter < 0n) {
          throw new TransferError(409, 'TRANSIT_VALUE_MISMATCH', 'In-transit value mismatch.');
        }

        const destAfter = destBal.quantity + usable;
        const destWacAfter =
          usable > 0n
            ? weightedAverageCost(destBal.quantity, destBal.wac, usable, sourceCost)
            : destBal.wac;
        const destValAfter = destBal.valueMinor + usableVal;

        const notes =
          typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 1000) || null : null;
        const discrepancyReason =
          typeof raw.discrepancyReason === 'string'
            ? raw.discrepancyReason.trim().slice(0, 1000) || null
            : null;
        const evidenceReference =
          typeof raw.evidenceReference === 'string'
            ? raw.evidenceReference.trim().slice(0, 1000) || null
            : null;
        const receiptItemId = uuid();

        if (physicallyReceived > 0n) {
          await connection.query(
            `INSERT INTO stock_transfer_receipt_items(id,organization_id,stock_transfer_receipt_id,
              stock_transfer_item_id,received_quantity,inventory_value_minor,damaged_quantity,missing_quantity,
              notes,discrepancy_reason,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              receiptItemId,
              auth.org,
              receiptId,
              transferItemId,
              formatScaledDecimal(physicallyReceived),
              usableVal.toString(),
              formatScaledDecimal(damaged),
              formatScaledDecimal(missing),
              notes,
              discrepancyReason,
              at,
              at,
            ],
          );
        } else {
          await connection.query(
            `INSERT INTO stock_transfer_receipt_missing_items(id,organization_id,stock_transfer_receipt_id,
              stock_transfer_item_id,missing_quantity,notes,discrepancy_reason,created_at)
             VALUES(?,?,?,?,?,?,?,?)`,
            [
              receiptItemId,
              auth.org,
              receiptId,
              transferItemId,
              formatScaledDecimal(missing),
              notes,
              discrepancyReason,
              at,
            ],
          );
        }

        await connection.query(
          'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(trAfter), at, auth.org, transitId, ingId],
        );
        await connection.query(
          'UPDATE inventory_costs SET quantity=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
          [formatScaledDecimal(trAfter), trValAfter.toString(), at, auth.org, transitId, ingId],
        );
        const outMoveId = uuid();
        await connection.query(
          `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
            source_type,source_id,occurred_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,'transfer_receipt',?,?,?,?)`,
          [
            outMoveId,
            auth.org,
            transitId,
            ingId,
            formatScaledDecimal(-accounted),
            formatScaledDecimal(sourceCost),
            transferId,
            at,
            at,
            at,
          ],
        );
        movementReferences.push({
          movementId: outMoveId,
          locationId: transitId,
          ingredientId: ingId,
          quantityDeltaScaled: safeInt(-accounted, 'Transit out delta'),
          unitCostScaled: safeInt(sourceCost, 'Source cost'),
          sourceType: 'transfer_receipt',
          sourceId: transferId,
          occurredAt: atIso,
          syncEventId: eventId,
        });

        if (usable > 0n) {
          await connection.query(
            'UPDATE inventory_balances SET quantity=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
            [formatScaledDecimal(destAfter), at, auth.org, dest.id, ingId],
          );
          await connection.query(
            'UPDATE inventory_costs SET quantity=?,average_cost_paisa=?,inventory_value_minor=?,updated_at=? WHERE organization_id=? AND location_id=? AND ingredient_id=?',
            [
              formatScaledDecimal(destAfter),
              formatScaledDecimal(destWacAfter),
              destValAfter.toString(),
              at,
              auth.org,
              dest.id,
              ingId,
            ],
          );
          const inMoveId = uuid();
          await connection.query(
            `INSERT INTO stock_movements(id,organization_id,location_id,ingredient_id,quantity_delta,unit_cost_paisa,
              source_type,source_id,occurred_at,created_at,updated_at)
             VALUES(?,?,?,?,?,?,'transfer_receipt',?,?,?,?)`,
            [
              inMoveId,
              auth.org,
              dest.id,
              ingId,
              formatScaledDecimal(usable),
              formatScaledDecimal(sourceCost),
              transferId,
              at,
              at,
              at,
            ],
          );
          movementReferences.push({
            movementId: inMoveId,
            locationId: dest.id,
            ingredientId: ingId,
            quantityDeltaScaled: safeInt(usable, 'Dest in delta'),
            unitCostScaled: safeInt(sourceCost, 'Source cost'),
            sourceType: 'transfer_receipt',
            sourceId: transferId,
            occurredAt: atIso,
            syncEventId: eventId,
          });
        }

        for (const [discType, discQty] of [
          ['damaged', damaged],
          ['missing', missing],
        ] as const) {
          if (discQty <= 0n) continue;
          const discId = uuid();
          const estCost = paisaValue(discQty, sourceCost);
          await connection.query(
            `INSERT INTO stock_transfer_discrepancies(id,organization_id,stock_transfer_id,stock_transfer_item_id,
              stock_transfer_receipt_id,discrepancy_type,quantity,estimated_cost_minor,notes,evidence_reference,
              status,reported_by,reported_at,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?)`,
            [
              discId,
              auth.org,
              transferId,
              transferItemId,
              receiptId,
              discType,
              formatScaledDecimal(discQty),
              estCost.toString(),
              notes ?? discrepancyReason,
              evidenceReference,
              auth.sub,
              at,
              at,
              at,
            ],
          );
          discrepancies.push({
            id: discId,
            transferItemId,
            discrepancyType: discType,
            quantityScaled: safeInt(discQty, 'Discrepancy qty'),
            estimatedCostMinor: safeInt(estCost, 'Discrepancy cost'),
            notes: notes ?? discrepancyReason,
            evidenceReference,
            status: 'open',
            reportedBy: auth.sub,
            reportedAt: atIso,
          });
        }

        syncLines.push({
          receiptItemId,
          transferItemId,
          ingredientId: ingId,
          physicallyReceivedQuantityScaled: safeInt(physicallyReceived, 'Physically received'),
          usableQuantityScaled: safeInt(usable, 'Usable'),
          damagedQuantityScaled: safeInt(damaged, 'Damaged'),
          missingQuantityScaled: safeInt(missing, 'Missing'),
          accountedQuantityScaled: safeInt(accounted, 'Accounted'),
          sourceCostScaled: safeInt(sourceCost, 'Source cost'),
          sourceValueMinor: safeInt(accountedVal, 'Source value'),
          inventoryValueMinor: safeInt(usableVal, 'Inventory value'),
          destinationQuantityBeforeScaled: safeInt(destBal.quantity, 'Dest before'),
          destinationQuantityAfterScaled: safeInt(destAfter, 'Dest after'),
          destinationWacAfterScaled: safeInt(destWacAfter, 'Dest WAC'),
          destinationInventoryValueAfterMinor: safeInt(destValAfter, 'Dest value after'),
          notes,
          discrepancyReason,
          baseUnitId: String(item.base_unit_id),
        });
      }

      const [totalsRows] = await connection.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(ti.shipped_quantity),0) shipped,
          ((SELECT COALESCE(SUM(ri.received_quantity+ri.missing_quantity),0) FROM stock_transfer_receipt_items ri
            JOIN stock_transfer_items ti2 ON ti2.organization_id=ri.organization_id AND ti2.id=ri.stock_transfer_item_id
            WHERE ti2.organization_id=? AND ti2.stock_transfer_id=?)
          + (SELECT COALESCE(SUM(rm.missing_quantity),0) FROM stock_transfer_receipt_missing_items rm
            JOIN stock_transfer_items ti3 ON ti3.organization_id=rm.organization_id AND ti3.id=rm.stock_transfer_item_id
            WHERE ti3.organization_id=? AND ti3.stock_transfer_id=?)) accounted
         FROM stock_transfer_items ti WHERE ti.organization_id=? AND ti.stock_transfer_id=?`,
        [auth.org, transferId, auth.org, transferId, auth.org, transferId],
      );
      const [openDiscRows] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) c FROM stock_transfer_discrepancies WHERE organization_id=? AND stock_transfer_id=? AND status='open'",
        [auth.org, transferId],
      );
      const allAccounted =
        parseScaledDecimal(String(totalsRows[0]?.accounted ?? '0')) ===
        parseScaledDecimal(String(totalsRows[0]?.shipped ?? '0'));
      const hasOpenDisc = Number(openDiscRows[0]?.c ?? 0) > 0;
      const resultingStatus = hasOpenDisc
        ? 'discrepancy_review'
        : allAccounted
          ? 'received'
          : 'partially_received';
      const isFinalReceipt = allAccounted && !hasOpenDisc;

      await connection.query(
        'UPDATE stock_transfers SET status=?,received_by=?,completed_at=?,updated_at=? WHERE organization_id=? AND id=?',
        [resultingStatus, auth.sub, isFinalReceipt ? at : null, at, auth.org, transferId],
      );
      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'transfers.receive','stock_transfer_receipt',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          receiptId,
          JSON.stringify({ transferId, resultingStatus, discrepancyCount: discrepancies.length }),
          at,
          at,
          at,
        ],
      );
      const dispatchedEventId =
        (await latestEventId(connection, auth.org, transferId, 'transfer.dispatched')) ??
        transferId;
      const previousReceiptEventId = await latestEventId(
        connection,
        auth.org,
        transferId,
        'transfer.receipt.created',
      );
      const eventBranchId = await resolveEventBranch(
        connection,
        req,
        dest.branchId,
        source.branchId,
      );
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId: eventBranchId,
        actorUserId: auth.sub,
        eventType: 'transfer.receipt.created',
        aggregateType: 'stock_transfer',
        aggregateId: transferId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: eventBranchId,
          deviceId: webOriginDeviceId(auth.org, eventBranchId),
          sourceTransactionId: receiptId,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          receiptId,
          receiptNumber,
          transferId,
          transferNumber: String(row.transfer_number),
          sourceLocationId: source.id,
          destinationLocationId: dest.id,
          sourceBranchId: source.branchId,
          destinationBranchId: dest.branchId,
          receivedAt: atIso,
          receivedBy: auth.sub,
          auditId,
          dependsOnEventId: dispatchedEventId,
          previousReceiptEventId,
          resultingStatus,
          isFinalReceipt,
          lines: syncLines,
          discrepancies,
          movementReferences,
        },
      });
      await connection.commit();
      return res.status(201).json({
        receiptId,
        receiptNumber,
        transferId,
        status: resultingStatus,
        isFinalReceipt,
        discrepancyIds: discrepancies.map((d) => String(d.id)),
        alreadyReceived: false,
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof TransferError) {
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

// --- Resolve discrepancy ---

transferOpsRouter.post(
  '/transfers/:id/discrepancies/:discrepancyId/resolve',
  requirePermission('transfers.discrepancy.resolve'),
  async (req, res, next) => {
    const transferId = normalizeUuid(req.params.id);
    const discrepancyId = normalizeUuid(req.params.discrepancyId);
    const resolutionNotes =
      typeof req.body?.resolutionNotes === 'string'
        ? req.body.resolutionNotes.trim().slice(0, 1000)
        : '';
    if (!transferId || !discrepancyId || !resolutionNotes) {
      return sendError(
        res,
        400,
        'INVALID_RESOLUTION',
        'Provide valid transferId, discrepancyId, and resolutionNotes.',
      );
    }

    const connection = await getMysqlPool().getConnection();
    try {
      await connection.beginTransaction();
      const auth = req.auth!;
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT * FROM stock_transfers WHERE organization_id=? AND id=? FOR UPDATE',
        [auth.org, transferId],
      );
      const row = rows[0];
      if (!row) throw new TransferError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
      const source = await loadActiveLoc(connection, auth.org, String(row.source_location_id));
      const dest = await loadActiveLoc(connection, auth.org, String(row.destination_location_id));
      await assertCanAccessLoc(req, dest);
      assertTransferDirectionPermission(req, source, dest);

      const [discRows] = await connection.query<RowDataPacket[]>(
        `SELECT d.*,ti.ingredient_id,ti.shipped_quantity
         FROM stock_transfer_discrepancies d
         JOIN stock_transfer_items ti ON ti.organization_id=d.organization_id AND ti.id=d.stock_transfer_item_id
         WHERE d.organization_id=? AND d.id=? AND d.stock_transfer_id=? FOR UPDATE`,
        [auth.org, discrepancyId, transferId],
      );
      const disc = discRows[0];
      if (!disc) throw new TransferError(404, 'DISCREPANCY_NOT_FOUND', 'Discrepancy not found.');
      if (String(disc.status) === 'resolved') {
        await connection.commit();
        return res.json({ discrepancyId, status: String(row.status), alreadyResolved: true });
      }

      const at = new Date();
      const atIso = at.toISOString();
      await connection.query(
        "UPDATE stock_transfer_discrepancies SET status='resolved',resolution_notes=?,resolved_by=?,resolved_at=?,updated_at=? WHERE organization_id=? AND id=?",
        [resolutionNotes, auth.sub, at, at, auth.org, discrepancyId],
      );

      const [openRows] = await connection.query<RowDataPacket[]>(
        "SELECT COUNT(*) c FROM stock_transfer_discrepancies WHERE organization_id=? AND stock_transfer_id=? AND status='open'",
        [auth.org, transferId],
      );
      const [totalsRows] = await connection.query<RowDataPacket[]>(
        `SELECT COALESCE(SUM(ti.shipped_quantity),0) shipped,
          ((SELECT COALESCE(SUM(ri.received_quantity+ri.missing_quantity),0) FROM stock_transfer_receipt_items ri
            JOIN stock_transfer_items ti2 ON ti2.organization_id=ri.organization_id AND ti2.id=ri.stock_transfer_item_id
            WHERE ti2.organization_id=? AND ti2.stock_transfer_id=?)
          + (SELECT COALESCE(SUM(rm.missing_quantity),0) FROM stock_transfer_receipt_missing_items rm
            JOIN stock_transfer_items ti3 ON ti3.organization_id=rm.organization_id AND ti3.id=rm.stock_transfer_item_id
            WHERE ti3.organization_id=? AND ti3.stock_transfer_id=?)) accounted
         FROM stock_transfer_items ti WHERE ti.organization_id=? AND ti.stock_transfer_id=?`,
        [auth.org, transferId, auth.org, transferId, auth.org, transferId],
      );
      const allAccounted =
        parseScaledDecimal(String(totalsRows[0]?.accounted ?? '0')) ===
        parseScaledDecimal(String(totalsRows[0]?.shipped ?? '0'));
      const nextStatus =
        Number(openRows[0]?.c ?? 0) > 0
          ? 'discrepancy_review'
          : allAccounted
            ? 'received'
            : 'partially_received';
      await connection.query(
        'UPDATE stock_transfers SET status=?,completed_at=?,updated_at=? WHERE organization_id=? AND id=?',
        [nextStatus, nextStatus === 'received' ? at : null, at, auth.org, transferId],
      );

      const [itemAcc] = await connection.query<RowDataPacket[]>(
        `SELECT (SELECT COALESCE(SUM(received_quantity+missing_quantity),0) FROM stock_transfer_receipt_items WHERE organization_id=? AND stock_transfer_item_id=?)
              + (SELECT COALESCE(SUM(missing_quantity),0) FROM stock_transfer_receipt_missing_items WHERE organization_id=? AND stock_transfer_item_id=?) total`,
        [
          auth.org,
          String(disc.stock_transfer_item_id),
          auth.org,
          String(disc.stock_transfer_item_id),
        ],
      );

      const auditId = uuid();
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'transfers.discrepancy.resolve','stock_transfer_discrepancy',?,?,?,?,?)`,
        [
          auditId,
          auth.org,
          auth.sub,
          discrepancyId,
          JSON.stringify({ transferId, nextStatus }),
          at,
          at,
          at,
        ],
      );
      const dependsOnEventId =
        (await latestEventId(connection, auth.org, transferId, 'transfer.receipt.created')) ??
        transferId;
      const eventBranchId = await resolveEventBranch(
        connection,
        req,
        dest.branchId,
        source.branchId,
      );
      const eventId = uuid();
      await publishWebSyncEvent(connection, {
        id: eventId,
        organizationId: auth.org,
        branchId: eventBranchId,
        actorUserId: auth.sub,
        eventType: 'transfer.discrepancy.resolved',
        aggregateType: 'stock_transfer',
        aggregateId: transferId,
        occurredAt: at,
        payload: {
          contractVersion: 2,
          organizationId: auth.org,
          branchId: eventBranchId,
          deviceId: webOriginDeviceId(auth.org, eventBranchId),
          sourceTransactionId: discrepancyId,
          eventId,
          idempotencyKey: eventId,
          occurredAt: atIso,
          transferId,
          transferNumber: String(row.transfer_number),
          sourceLocationId: source.id,
          destinationLocationId: dest.id,
          transitLocationId: String(row.transit_location_id),
          sourceBranchId: source.branchId,
          destinationBranchId: dest.branchId,
          status: nextStatus,
          discrepancyId,
          transferItemId: String(disc.stock_transfer_item_id),
          ingredientId: String(disc.ingredient_id),
          discrepancyType: String(disc.discrepancy_type),
          quantityScaled: safeInt(parseScaledDecimal(String(disc.quantity)), 'Disc qty'),
          expectedQuantityScaled: safeInt(
            parseScaledDecimal(String(disc.shipped_quantity)),
            'Expected qty',
          ),
          accountedQuantityScaled: safeInt(
            parseScaledDecimal(String(itemAcc[0]?.total ?? '0')),
            'Accounted qty',
          ),
          evidenceReference: disc.evidence_reference ? String(disc.evidence_reference) : null,
          resolutionStatus: 'resolved',
          resolutionNotes,
          resolvedBy: auth.sub,
          resolvedAt: atIso,
          auditId,
          dependsOnEventId,
          correctionMovementIds: [],
        },
      });
      await connection.commit();
      return res.json({ discrepancyId, transferId, status: nextStatus, alreadyResolved: false });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if (error instanceof TransferError) {
        return sendError(res, error.status, error.code, error.message);
      }
      return next(error);
    } finally {
      connection.release();
    }
  },
);
