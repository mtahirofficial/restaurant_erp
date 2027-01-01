import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { RowDataPacket } from 'mysql2/promise';
import { getMysqlPool } from '../db/mysql.js';
import {
  assertBranchAccess,
  assertStockLocationAccess,
  authenticate,
  requirePermission,
  sendError,
} from '../auth/middleware.js';
import { uuid } from '../auth/security.js';
import {
  isSupportedSyncEventType,
  SYNC_EVENT_TYPES,
  validateSyncPayloadContract,
} from '@restaurant/validation';
import { isValidConfigVersion, loadCloudConfigSnapshot } from './config-sync.js';
import {
  clampCronBatchSize,
  extractCronSecretHeader,
  isAuthorizedCronSecret,
  MIN_CRON_SECRET_LENGTH,
  sweepPendingSyncInbox,
} from './cron-recovery.js';
import { recordDependencies } from './dependencies.js';
import { processSyncEvent } from './materialize.js';
import {
  createProvisioningSnapshot,
  PROVISIONING_MAX_ROWS_PER_COLLECTION,
  splitProvisioningSnapshot,
  verifyProvisioningSnapshot,
} from './provisioning.js';

export const syncRouter = Router();
const batchLimit = 20;
const eventByteLimit = 64 * 1024;

function rateLimitHandler(_request: Request, response: Response) {
  return sendError(
    response,
    429,
    'RATE_LIMITED',
    'Too many synchronization requests; retry shortly.',
  );
}

/**
 * Scope sync throttling by authenticated organization/device/user so multiple
 * devices or tabs behind a single restaurant Wi-Fi NAT IP do not starve each other.
 * Unauthenticated calls still fall back to normalized IP throttling.
 */
export function syncRateLimitKey(request: Request): string {
  const auth = request.auth;
  if (auth?.org && auth?.sub) {
    return auth.device
      ? `sync:org:${auth.org}:device:${auth.device}:user:${auth.sub}`
      : `sync:org:${auth.org}:user:${auth.sub}`;
  }
  return `sync:ip:${ipKeyGenerator(request.ip ?? '127.0.0.1')}`;
}

const syncPollLimiter = rateLimit({
  windowMs: 60_000,
  limit: 180,
  keyGenerator: syncRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const syncWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: syncRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const syncProvisionSnapshotLimiter = rateLimit({
  windowMs: 60_000,
  limit: 15,
  keyGenerator: syncRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const syncProvisionChunkLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  keyGenerator: syncRateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const syncCronLimiter = rateLimit({
  windowMs: 60_000,
  limit: 12,
  keyGenerator: (request: Request) => `sync:cron:${ipKeyGenerator(request.ip ?? '127.0.0.1')}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f\d-]{32,36}$/i.test(value);
const validEventType = (value: unknown): value is string => isSupportedSyncEventType(value);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function hasSecretKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSecretKey);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) =>
      /(password|token|secret|authorization|cookie|credential|private.?key|refresh)/i.test(key) ||
      hasSecretKey(child),
  );
}
function csrf(request: Request, response: Response, next: NextFunction) {
  if (!(request.cookies?.access_token || request.cookies?.refresh_token)) return next();
  const cookie = request.cookies?.csrf_token,
    header = request.get('x-csrf-token');
  if (
    typeof cookie === 'string' &&
    typeof header === 'string' &&
    Buffer.byteLength(cookie) === Buffer.byteLength(header) &&
    timingSafeEqual(Buffer.from(cookie), Buffer.from(header))
  )
    return next();
  return sendError(response, 403, 'CSRF_INVALID', 'CSRF token is invalid');
}
async function deviceContext(request: Request, response: Response) {
  const auth = request.auth!;
  if (!auth.device || !auth.branch) {
    sendError(
      response,
      403,
      'DEVICE_SESSION_REQUIRED',
      'A branch-bound registered device session is required',
    );
    return null;
  }
  const [rows] = await getMysqlPool().query<RowDataPacket[]>(
    'SELECT id,organization_id,branch_id,status FROM devices WHERE id=? AND organization_id=?',
    [auth.device, auth.org],
  );
  const row = rows[0];
  if (
    !row ||
    row.status !== 'active' ||
    String(row.branch_id) !== auth.branch ||
    !(await assertBranchAccess(auth, auth.branch))
  ) {
    sendError(
      response,
      403,
      'DEVICE_SCOPE_INVALID',
      'The registered device or branch is not authorized',
    );
    return null;
  }
  return {
    organizationId: auth.org,
    branchId: auth.branch,
    deviceId: auth.device,
    userId: auth.sub,
  };
}
function validateEvent(input: unknown): { event: SyncEvent | null; error: string | null } {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { event: null, error: 'Event must be an object' };
  const value = input as Record<string, unknown>;
  if (!validId(value.id) || !validId(value.idempotencyKey))
    return { event: null, error: 'Event and idempotency IDs must be UUID-shaped' };
  if (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1)
    return { event: null, error: 'Event sequence is invalid' };
  if (value.payloadVersion !== 1 && value.payloadVersion !== 2)
    return { event: null, error: 'Unsupported payload version' };
  if (!validEventType(value.eventType)) return { event: null, error: 'Unsupported event type' };
  if (
    typeof value.aggregateType !== 'string' ||
    !/^[a-z][a-z0-9_]{1,63}$/.test(value.aggregateType) ||
    typeof value.aggregateId !== 'string' ||
    value.aggregateId.length < 1 ||
    value.aggregateId.length > 191
  )
    return { event: null, error: 'Aggregate identity is invalid' };
  if (typeof value.occurredAt !== 'string' || !Number.isFinite(Date.parse(value.occurredAt)))
    return { event: null, error: 'Event timestamp is invalid' };
  if (!value.payload || typeof value.payload !== 'object' || Array.isArray(value.payload))
    return { event: null, error: 'Event payload must be a JSON object' };
  const contract = validateSyncPayloadContract(
    value.eventType,
    value.payloadVersion,
    value.payload,
  );
  if (!contract.valid) return { event: null, error: contract.error };
  if (hasSecretKey(value.payload))
    return { event: null, error: 'Sensitive credentials are not permitted in sync payloads' };
  const serialized = canonical(value.payload);
  if (Buffer.byteLength(serialized) > eventByteLimit)
    return { event: null, error: 'Event payload exceeds 64 KiB' };
  return {
    event: {
      id: value.id,
      idempotencyKey: value.idempotencyKey,
      sequence: Number(value.sequence),
      eventType: value.eventType,
      aggregateType: value.aggregateType,
      aggregateId: value.aggregateId,
      payloadVersion: value.payloadVersion,
      occurredAt: new Date(value.occurredAt).toISOString(),
      payload: value.payload as Record<string, unknown>,
      serialized,
      payloadHash: createHash('sha256').update(serialized).digest('hex'),
    },
    error: null,
  };
}
export const validateSyncEvent = validateEvent;
export function requiredEventPermission(type: string): string | string[] | null {
  if (type === 'order.finalized' || type === 'invoice.issued') return 'pos.order.finalize';
  if (type === 'order.voided') return 'pos.order.void';
  if (type === 'order.completed') return 'pos.order.complete';
  if (type === 'order.draft.saved') return 'pos.order.create';
  if (type === 'customer.create') return 'customers.create';
  if (type === 'customer.update') return 'customers.update';
  if (type === 'ingredient.created') return 'ingredients.create';
  if (type.startsWith('ingredient.')) return 'ingredients.update';
  if (type === 'recipe.version.created') return 'recipes.create';
  if (type.startsWith('recipe.')) return 'recipes.update';
  if (type.startsWith('unit_conversion.')) return 'ingredients.update';
  if (type === 'inventory_count.finalized') return 'stock.count.finalize';
  if (type.startsWith('inventory_count.')) return 'stock.count.create';
  if (type.startsWith('inventory.'))
    return type.includes('wastage') ? 'stock.wastage.create' : 'stock.adjust';
  if (type === 'supplier.saved') return ['suppliers.create', 'suppliers.update'];
  if (type.startsWith('purchase_order.'))
    return type.endsWith('.approved') ? 'purchases.approve' : 'purchases.create';
  if (type.startsWith('purchase.')) return 'purchases.receive';
  if (type.startsWith('supplier_payment.')) return 'purchases.payment.create';
  if (type.startsWith('supplier_return.')) return 'purchases.return.create';
  if (type === 'transfer.created') return 'transfers.create';
  if (type === 'transfer.submitted') return 'transfers.submit';
  if (type === 'transfer.approved') return 'transfers.approve';
  if (type === 'transfer.dispatched') return 'transfers.dispatch';
  if (type === 'transfer.receipt.created') return 'transfers.receive';
  if (type.startsWith('transfer.discrepancy')) return 'transfers.discrepancy.resolve';
  if (type === 'transfer.cancelled') return 'transfers.cancel';
  if (type.startsWith('stock_transfer.')) return 'transfers.dispatch';
  if (type.startsWith('printing.kitchen.')) return 'printing.kitchen';
  if (type.startsWith('printing.invoice.')) return 'printing.invoice';
  if (type === 'printer.configured') return 'printing.settings';
  if (type === 'product.created') return 'products.create';
  if (type === 'recipe.status.updated') return 'recipes.update';
  if (type === 'branch.saved') return 'branches.assign';
  return null;
}
interface SyncEvent {
  id: string;
  idempotencyKey: string;
  sequence: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payloadVersion: 1 | 2;
  occurredAt: string;
  payload: Record<string, unknown>;
  serialized: string;
  payloadHash: string;
}
async function writeError(
  scope: { organizationId: string; branchId: string; deviceId: string },
  eventId: string,
  code: string,
  message: string,
) {
  const at = new Date();
  await getMysqlPool().query(
    `INSERT INTO sync_errors(id,organization_id,device_id,event_id,error_code,message,retry_count,created_at,updated_at)
    VALUES(?,?,?,?,?,?,1,?,?) ON DUPLICATE KEY UPDATE retry_count=retry_count+1,message=VALUES(message),updated_at=VALUES(updated_at)`,
    [uuid(), scope.organizationId, scope.deviceId, eventId, code, message, at, at],
  );
}
export async function acceptEvent(
  scope: { organizationId: string; branchId: string; deviceId: string; userId: string },
  event: SyncEvent,
) {
  const connection = await getMysqlPool().getConnection();
  try {
    await connection.beginTransaction();
    const [duplicates] = await connection.query<RowDataPacket[]>(
      `SELECT i.event_id,i.payload_hash,i.status,i.result_json,e.event_type,e.aggregate_type,e.aggregate_id,e.sequence_no,e.payload_version,e.idempotency_key
       FROM sync_inbox i JOIN sync_events e ON e.id=i.event_id AND e.organization_id=i.organization_id AND e.device_id=i.device_id
       WHERE i.organization_id=? AND i.device_id=? AND i.event_id=? FOR UPDATE`,
      [scope.organizationId, scope.deviceId, event.id],
    );
    if (duplicates[0]) {
      const prior = duplicates[0];
      if (
        String(prior.payload_hash) !== event.payloadHash ||
        prior.event_type !== event.eventType ||
        prior.aggregate_type !== event.aggregateType ||
        prior.aggregate_id !== event.aggregateId ||
        Number(prior.sequence_no) !== event.sequence ||
        Number(prior.payload_version) !== event.payloadVersion ||
        prior.idempotency_key !== event.idempotencyKey
      )
        throw Object.assign(new Error('An event ID was reused with different content'), {
          code: 'EVENT_ID_REUSE',
          permanent: true,
        });
      await connection.commit();
      return {
        id: event.id,
        status: String(duplicates[0].status) === 'applied' ? 'applied' : 'received',
        processingState: String(duplicates[0].status),
        duplicate: true,
        result: duplicates[0].result_json ?? null,
      };
    }
    const [idemRows] = await connection.query<RowDataPacket[]>(
      'SELECT event_id,payload_hash FROM sync_inbox WHERE organization_id=? AND device_id=? AND idempotency_key=? FOR UPDATE',
      [scope.organizationId, scope.deviceId, event.idempotencyKey],
    );
    if (idemRows[0]) {
      if (String(idemRows[0].payload_hash) !== event.payloadHash)
        throw Object.assign(new Error('Idempotency key was reused with different content'), {
          code: 'IDEMPOTENCY_REUSE',
          permanent: true,
        });
      throw Object.assign(new Error('Event content already exists under a different event ID'), {
        code: 'IDEMPOTENCY_REUSE',
        permanent: true,
      });
    }
    await connection.query(
      `INSERT INTO sync_device_state(organization_id,branch_id,device_id,last_accepted_sequence,created_at,updated_at)
      VALUES(?,?,?,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE branch_id=VALUES(branch_id)`,
      [scope.organizationId, scope.branchId, scope.deviceId],
    );
    const [stateRows] = await connection.query<RowDataPacket[]>(
      'SELECT last_accepted_sequence FROM sync_device_state WHERE organization_id=? AND device_id=? FOR UPDATE',
      [scope.organizationId, scope.deviceId],
    );
    const watermark = Number(stateRows[0]?.last_accepted_sequence ?? 0);
    // A rejected event can leave a permanent sequence gap. Keep the contiguous
    // watermark for reporting, and bound new arrivals against the highest
    // retained sequence so unrelated aggregates can continue to upload.
    const [highRows] = await connection.query<RowDataPacket[]>(
      'SELECT sequence_no FROM sync_inbox WHERE organization_id=? AND device_id=? ORDER BY sequence_no DESC LIMIT 1',
      [scope.organizationId, scope.deviceId],
    );
    const highest = Math.max(watermark, Number(highRows[0]?.sequence_no ?? 0));
    if (event.sequence <= watermark || event.sequence > highest + 10000)
      throw Object.assign(new Error('Device sequence is outside the accepted range'), {
        code: 'SEQUENCE_INVALID',
        permanent: true,
      });
    const [sequenceRows] = await connection.query<RowDataPacket[]>(
      'SELECT event_id FROM sync_inbox WHERE organization_id=? AND device_id=? AND sequence_no=? FOR UPDATE',
      [scope.organizationId, scope.deviceId, event.sequence],
    );
    if (sequenceRows.length)
      throw Object.assign(new Error('Device sequence is already assigned'), {
        code: 'SEQUENCE_REUSE',
        permanent: true,
      });
    const at = new Date();
    const result = JSON.stringify({ received: true, eventId: event.id, sequence: event.sequence });
    await connection.query(
      `INSERT INTO sync_inbox(id,organization_id,device_id,event_id,idempotency_key,payload_hash,event_type,sequence_no,payload_version,status,result_json,received_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'received',?,?,?,?)`,
      [
        uuid(),
        scope.organizationId,
        scope.deviceId,
        event.id,
        event.idempotencyKey,
        event.payloadHash,
        event.eventType,
        event.sequence,
        event.payloadVersion,
        result,
        at,
        at,
        at,
      ],
    );
    for (const state of ['received', 'validated', 'pending_application']) {
      await connection.query(
        `INSERT INTO sync_event_state_history(organization_id,device_id,event_id,state,occurred_at) VALUES(?,?,?,?,?)`,
        [scope.organizationId, scope.deviceId, event.id, state, at],
      );
      await connection.query(
        `UPDATE sync_inbox SET status=?,validated_at=IF(?='validated',?,validated_at),updated_at=? WHERE organization_id=? AND device_id=? AND event_id=?`,
        [state, state, at, at, scope.organizationId, scope.deviceId, event.id],
      );
    }
    await connection.query(
      `INSERT INTO sync_events(id,organization_id,device_id,event_type,payload,occurred_at,created_at,updated_at,branch_id,aggregate_type,aggregate_id,sequence_no,payload_version,idempotency_key,payload_hash,actor_user_id,materialization_status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_application')`,
      [
        event.id,
        scope.organizationId,
        scope.deviceId,
        event.eventType,
        event.serialized,
        new Date(event.occurredAt),
        at,
        at,
        scope.branchId,
        event.aggregateType,
        event.aggregateId,
        event.sequence,
        event.payloadVersion,
        event.idempotencyKey,
        event.payloadHash,
        scope.userId,
      ],
    );
    if (event.payloadVersion === 2)
      await recordDependencies(
        connection,
        scope.organizationId,
        event.id,
        event.payload,
        event.eventType,
      );
    const [following] = await connection.query<RowDataPacket[]>(
      'SELECT sequence_no FROM sync_events WHERE organization_id=? AND device_id=? AND sequence_no>? ORDER BY sequence_no LIMIT 10000',
      [scope.organizationId, scope.deviceId, watermark],
    );
    let contiguous = watermark;
    for (const row of following) {
      if (Number(row.sequence_no) !== contiguous + 1) break;
      contiguous++;
    }
    await connection.query(
      `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [
        uuid(),
        scope.organizationId,
        scope.userId,
        'sync.event.accepted',
        'sync_event',
        event.id,
        JSON.stringify({
          eventType: event.eventType,
          aggregateType: event.aggregateType,
          sequence: event.sequence,
        }),
        at,
        at,
        at,
      ],
    );
    await connection.query(
      `UPDATE sync_device_state SET last_accepted_sequence=?,last_successful_sync_at=?,last_uploaded_transaction_at=GREATEST(COALESCE(last_uploaded_transaction_at,?),?),updated_at=? WHERE organization_id=? AND device_id=?`,
      [
        contiguous,
        at,
        new Date(event.occurredAt),
        new Date(event.occurredAt),
        at,
        scope.organizationId,
        scope.deviceId,
      ],
    );
    await connection.commit();
    return {
      id: event.id,
      status: 'received',
      processingState: 'pending_application',
      duplicate: false,
      result: JSON.parse(result),
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

syncRouter.post(
  '/events',
  authenticate,
  requirePermission('sync.upload'),
  csrf,
  syncWriteLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const body = request.body as { events?: unknown };
      if (!Array.isArray(body?.events) || body.events.length < 1 || body.events.length > batchLimit)
        return sendError(
          response,
          400,
          'BATCH_INVALID',
          `Submit between 1 and ${batchLimit} events`,
        );
      const acknowledgements: Array<Record<string, unknown>> = [];
      for (const raw of body.events) {
        const validated = validateEvent(raw);
        const rawId =
          raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string'
            ? raw.id
            : 'invalid-event';
        if (!validated.event) {
          await writeError(
            scope,
            rawId.slice(0, 191),
            'VALIDATION_ERROR',
            validated.error ?? 'Invalid event',
          );
          acknowledgements.push({
            id: rawId,
            status: 'permanent_error',
            code: 'VALIDATION_ERROR',
            message: validated.error,
          });
          continue;
        }
        const payload = validated.event.payload;
        if (
          validated.event.payloadVersion === 2 &&
          ((payload.eventId !== undefined && payload.eventId !== validated.event.id) ||
            (payload.idempotencyKey !== undefined &&
              payload.idempotencyKey !== validated.event.idempotencyKey))
        ) {
          acknowledgements.push({
            id: validated.event.id,
            status: 'permanent_error',
            code: 'EVENT_IDENTITY_MISMATCH',
            message: 'The payload identity differs from the event envelope.',
          });
          continue;
        }
        const destinationTransfer =
          ['transfer.receipt.created', 'transfer.discrepancy.resolved'].includes(
            validated.event.eventType,
          ) &&
          payload.destinationBranchId === scope.branchId &&
          payload.branchId === payload.sourceBranchId;
        const claimedScope = [
          ['organizationId', scope.organizationId],
          ['organization_id', scope.organizationId],
          ...(!destinationTransfer ? [['branchId', scope.branchId] as const] : []),
          ['branch_id', scope.branchId],
          ['deviceId', scope.deviceId],
          ['device_id', scope.deviceId],
        ] as const;
        const mismatched = claimedScope.find(
          ([key, value]) => payload[key] !== undefined && payload[key] !== value,
        );
        if (mismatched) {
          const code = 'EVENT_SCOPE_MISMATCH',
            message = `${mismatched[0]} does not match the authenticated device scope`;
          await writeError(scope, validated.event.id, code, message);
          acknowledgements.push({
            id: validated.event.id,
            status: 'permanent_error',
            code,
            message,
          });
          continue;
        }
        const eventPermission = requiredEventPermission(validated.event.eventType);
        const permissionAllowed = Array.isArray(eventPermission)
          ? eventPermission.some((permission) => request.auth!.permissions.includes(permission))
          : !eventPermission || request.auth!.permissions.includes(eventPermission);
        if (!permissionAllowed) {
          const code = 'EVENT_PERMISSION_DENIED',
            message = `The authenticated user lacks the permission required for ${validated.event.eventType}`;
          await writeError(scope, validated.event.id, code, message);
          acknowledgements.push({
            id: validated.event.id,
            status: 'permanent_error',
            code,
            message,
          });
          continue;
        }
        let relationshipDenied = false;
        for (const key of ['sourceBranchId', 'destinationBranchId']) {
          if (destinationTransfer && key === 'sourceBranchId') continue;
          const branch = payload[key];
          if (typeof branch === 'string' && !(await assertBranchAccess(request.auth!, branch)))
            relationshipDenied = true;
        }
        for (const key of [
          'stockLocationId',
          'locationId',
          'sourceLocationId',
          'destinationLocationId',
        ]) {
          if (destinationTransfer && key === 'sourceLocationId') continue;
          const location = payload[key];
          if (
            typeof location === 'string' &&
            !(await assertStockLocationAccess(request.auth!, location))
          )
            relationshipDenied = true;
        }
        if (relationshipDenied) {
          const code = 'EVENT_LOCATION_DENIED',
            message =
              'The authenticated user is not authorized for a branch or stock location referenced by this event';
          await writeError(scope, validated.event.id, code, message);
          acknowledgements.push({
            id: validated.event.id,
            status: 'permanent_error',
            code,
            message,
          });
          continue;
        }
        try {
          acknowledgements.push(await acceptEvent(scope, validated.event));
        } catch (error) {
          const code =
            error instanceof Error && 'code' in error ? String(error.code) : 'SYNC_RETRYABLE';
          const permanent = Boolean(
            error && typeof error === 'object' && 'permanent' in error && error.permanent,
          );
          const message = error instanceof Error ? error.message : 'Event could not be accepted';
          await writeError(scope, validated.event.id, code, message);
          acknowledgements.push({
            id: validated.event.id,
            status: permanent ? 'permanent_error' : 'retryable_error',
            code,
            message,
          });
          if (!permanent) break;
        }
      }
      response.json({ acknowledgements, serverTime: new Date().toISOString() });
    } catch (error) {
      return next(error);
    }
  },
);

syncRouter.get(
  '/status',
  authenticate,
  requirePermission('sync.upload'),
  syncPollLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT s.last_accepted_sequence,s.last_successful_sync_at,s.last_uploaded_transaction_at,
      (SELECT COUNT(*) FROM sync_errors e WHERE e.organization_id=s.organization_id AND e.device_id=s.device_id AND e.resolved_at IS NULL) failed_count
      FROM sync_device_state s WHERE s.organization_id=? AND s.device_id=?`,
        [scope.organizationId, scope.deviceId],
      );
      const state = rows[0] ?? {
        last_accepted_sequence: 0,
        last_successful_sync_at: null,
        last_uploaded_transaction_at: null,
        failed_count: 0,
      };
      const [processingRows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT
          SUM(status IN ('received','validated','pending_application')) pending_materialization,
          SUM(status='applied') applied_count,
          SUM(status='conflict') conflict_count,
          SUM(status IN ('retryable_failure','permanently_failed','rejected')) failed_events
         FROM sync_inbox WHERE organization_id=? AND device_id=?`,
        [scope.organizationId, scope.deviceId],
      );
      const processing = processingRows[0] as RowDataPacket | undefined;
      response.json({
        status: 'ok',
        deviceId: scope.deviceId,
        branchId: scope.branchId,
        lastReceivedSequence: Number(state.last_accepted_sequence),
        lastSuccessfulUploadAt: state.last_successful_sync_at,
        lastUploadedTransactionAt: state.last_uploaded_transaction_at,
        failedCount: Number(state.failed_count),
        pendingMaterializationCount: Number(processing?.pending_materialization ?? 0),
        appliedCount: Number(processing?.applied_count ?? 0),
        conflictCount: Number(processing?.conflict_count ?? 0),
        failedEventCount: Number(processing?.failed_events ?? 0),
        materializationAvailable: true,
      });
    } catch (error) {
      return next(error);
    }
  },
);

// Processing is bounded and request driven for shared hosting. A blocked event
// does not prevent unrelated aggregates from being processed in the same batch.
syncRouter.post(
  '/process',
  authenticate,
  requirePermission('sync.upload'),
  csrf,
  syncWriteLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const ids = (request.body as { eventIds?: unknown } | undefined)?.eventIds ?? [];
      if (!Array.isArray(ids) || ids.length > 100 || !ids.every(validId))
        return sendError(response, 400, 'EVENT_IDS_INVALID', 'Provide at most 100 event IDs.');
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT event_id FROM sync_inbox WHERE organization_id=? AND device_id=?
         AND status IN ('received','validated','pending_application','retryable_failure')
         ORDER BY updated_at,sequence_no LIMIT 20`,
        [scope.organizationId, scope.deviceId],
      );
      const events = [];
      for (const row of rows)
        events.push(
          await processSyncEvent(
            getMysqlPool(),
            scope.organizationId,
            scope.deviceId,
            String(row.event_id),
          ),
        );
      let states: RowDataPacket[] = [];
      if (ids.length) {
        [states] = await getMysqlPool().query<RowDataPacket[]>(
          `SELECT event_id id,status,failure_code code FROM sync_inbox WHERE organization_id=? AND device_id=? AND event_id IN (${ids.map(() => '?').join(',')})`,
          [scope.organizationId, scope.deviceId, ...ids],
        );
      }
      response.json({ events, states });
    } catch (error) {
      return next(error);
    }
  },
);

// Hostinger-compatible cron recovery endpoint protected by a dedicated secret header.
// Fails closed when SYNC_CRON_SECRET is unset or weaker than MIN_CRON_SECRET_LENGTH.
syncRouter.post('/cron/process', syncCronLimiter, async (request, response, next) => {
  try {
    const expected = process.env.SYNC_CRON_SECRET;
    if (!expected || expected.trim().length < MIN_CRON_SECRET_LENGTH) {
      return sendError(
        response,
        503,
        'CRON_NOT_CONFIGURED',
        'Sync recovery cron secret is not configured.',
      );
    }
    const provided = extractCronSecretHeader({
      authorization: request.get('authorization'),
      'x-sync-cron-secret': request.get('x-sync-cron-secret'),
    });
    if (!isAuthorizedCronSecret(provided, expected)) {
      return sendError(response, 401, 'CRON_UNAUTHORIZED', 'Invalid sync recovery credentials.');
    }
    const body = (request.body ?? {}) as { limit?: unknown; organizationId?: unknown };
    let limit: number;
    try {
      limit = clampCronBatchSize(body.limit);
    } catch (err) {
      return sendError(
        response,
        400,
        'CRON_LIMIT_INVALID',
        err instanceof Error ? err.message : 'Invalid batch limit.',
      );
    }
    const organizationId =
      body.organizationId === undefined ||
      body.organizationId === null ||
      body.organizationId === ''
        ? undefined
        : validId(body.organizationId)
          ? body.organizationId
          : null;
    if (organizationId === null) {
      return sendError(
        response,
        400,
        'CRON_ORGANIZATION_INVALID',
        'Organization ID must be a valid UUID.',
      );
    }
    const summary = await sweepPendingSyncInbox(getMysqlPool(), {
      limit,
      organizationId,
      workerId: `cron-http:${process.pid}:${Date.now()}`,
    });
    return response.json({
      status: summary.skipped ? 'skipped' : 'ok',
      reason: summary.reason ?? null,
      examined: summary.examined,
      processed: summary.processed,
      applied: summary.applied,
      pending: summary.pending,
      retryableFailure: summary.retryableFailure,
      conflict: summary.conflict,
      permanentlyFailed: summary.permanentlyFailed,
      skippedClaimed: summary.skippedClaimed,
      exhaustedSkipped: summary.exhaustedSkipped,
    });
  } catch (error) {
    return next(error);
  }
});

syncRouter.get(
  '/changes',
  authenticate,
  requirePermission('sync.pull'),
  syncPollLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const after = Number(request.query.after ?? 0),
        limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 50)));
      if (!Number.isSafeInteger(after) || after < 0)
        return sendError(
          response,
          400,
          'CURSOR_INVALID',
          'Cloud cursor must be a non-negative integer',
        );
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT a.change_sequence cloud_sequence,e.id,e.event_type,e.aggregate_type,e.aggregate_id,e.sequence_no,e.payload_version,e.payload,e.occurred_at,
        COALESCE(e.device_id,JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.deviceId'))) device_id
      FROM sync_applied_changes a JOIN sync_events e ON e.organization_id=a.organization_id AND e.id=a.event_id
      LEFT JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
      WHERE e.organization_id=? AND (e.branch_id=? OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.sourceBranchId'))=? OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.destinationBranchId'))=? OR e.event_type IN ('customer.create','customer.update','ingredient.created','ingredient.updated','recipe.version.created','recipe.status.updated','unit_conversion.updated','supplier.saved','product.created','branch.saved')) AND NOT (e.event_type IN ('inventory.adjustment','inventory.wastage','inventory_count.finalized') AND JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.stockLocationId')) IN (SELECT id FROM stock_locations WHERE organization_id=e.organization_id AND branch_id IS NULL)) AND (e.device_id IS NULL OR e.device_id<>?) AND a.change_sequence>? AND (i.status='applied' OR (e.device_id IS NULL AND e.materialization_status='applied')) ORDER BY a.change_sequence LIMIT ?`,
        [
          scope.organizationId,
          scope.branchId,
          scope.branchId,
          scope.branchId,
          scope.deviceId,
          after,
          limit,
        ],
      );
      response.json({
        events: rows.map((row) => ({
          ...row,
          payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
        })),
        nextCursor: rows.at(-1)?.cloud_sequence ?? after,
        applied: true,
      });
    } catch (error) {
      return next(error);
    }
  },
);

syncRouter.get(
  '/config',
  authenticate,
  requirePermission('sync.pull'),
  syncPollLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const queryVersion =
        typeof request.query.version === 'string' ? request.query.version.trim().toLowerCase() : '';
      const headerEtag =
        typeof request.headers['if-none-match'] === 'string'
          ? request.headers['if-none-match']
              .replace(/^W\//, '')
              .replace(/"/g, '')
              .trim()
              .toLowerCase()
          : '';
      const requestedVersion = isValidConfigVersion(queryVersion)
        ? queryVersion
        : isValidConfigVersion(headerEtag)
          ? headerEtag
          : '';
      const { version, config } = await loadCloudConfigSnapshot(
        getMysqlPool(),
        scope.organizationId,
        scope.branchId,
      );
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('ETag', `"${version}"`);
      if (requestedVersion && requestedVersion === version) {
        return response.json({ changed: false, version });
      }
      return response.json({
        changed: true,
        version,
        ...config,
      });
    } catch (error) {
      return next(error);
    }
  },
);

const ORG_WIDE_SYNC_TYPES = [
  'customer.create',
  'customer.update',
  'ingredient.created',
  'ingredient.updated',
  'recipe.version.created',
  'recipe.status.updated',
  'unit_conversion.updated',
  'supplier.saved',
  'product.created',
  'branch.saved',
] as const;

function syncDomainForEvent(eventType: string): string {
  if (eventType.startsWith('order.') || eventType === 'invoice.issued') return 'orders';
  if (eventType.startsWith('customer.')) return 'customers';
  if (eventType === 'product.created') return 'catalog';
  if (eventType.startsWith('recipe.')) return 'recipes';
  if (eventType.startsWith('ingredient.') || eventType.startsWith('unit_conversion.'))
    return 'inventory';
  if (eventType.startsWith('inventory')) return 'inventory';
  if (eventType.startsWith('supplier') || eventType.startsWith('purchase')) return 'purchases';
  if (eventType.startsWith('transfer.')) return 'inventory';
  if (eventType === 'branch.saved') return 'branches';
  if (eventType.startsWith('printing.') || eventType === 'printer.configured') return 'printing';
  return 'general';
}

async function allowedWebBranches(auth: NonNullable<Request['auth']>): Promise<string[]> {
  const [branches] = await getMysqlPool().query<RowDataPacket[]>(
    "SELECT id FROM branches WHERE organization_id=? AND status='active'",
    [auth.org],
  );
  const allowed = await Promise.all(
    branches.map(async (b) =>
      (await assertBranchAccess(auth, String(b.id))) ? String(b.id) : null,
    ),
  );
  return allowed.filter((id): id is string => id !== null);
}

function hasAnyPermission(granted: ReadonlySet<string>, required: readonly string[]): boolean {
  return required.some((code) => granted.has(code));
}

export function canViewWebSyncEvent(permissions: readonly string[], eventType: string): boolean {
  const granted = new Set(permissions);
  if (eventType.startsWith('order.') || eventType === 'invoice.issued') {
    return hasAnyPermission(granted, [
      'pos.access',
      'pos.order.create',
      'pos.order.finalize',
      'pos.order.complete',
      'reports.view',
      'printing.invoice',
      'printing.kitchen',
    ]);
  }
  if (eventType.startsWith('customer.')) {
    return hasAnyPermission(granted, ['pos.access', 'customers.create', 'customers.update']);
  }
  if (eventType === 'product.created') {
    return hasAnyPermission(granted, [
      'pos.access',
      'products.create',
      'recipes.view',
      'recipes.create',
    ]);
  }
  if (eventType.startsWith('recipe.')) {
    return hasAnyPermission(granted, [
      'pos.access',
      'recipes.view',
      'recipes.create',
      'recipes.update',
    ]);
  }
  if (eventType.startsWith('ingredient.') || eventType.startsWith('unit_conversion.')) {
    return hasAnyPermission(granted, [
      'inventory.view',
      'ingredients.view',
      'ingredients.create',
      'ingredients.update',
      'recipes.view',
      'recipes.create',
      'purchases.view',
    ]);
  }
  if (eventType.startsWith('inventory')) {
    return hasAnyPermission(granted, [
      'inventory.view',
      'inventory.adjust',
      'inventory.wastage.create',
      'inventory.cost.view',
      'reports.view',
    ]);
  }
  if (eventType.startsWith('transfer.')) {
    return hasAnyPermission(granted, [
      'inventory.view',
      'inventory.transfer.create',
      'inventory.transfer.receive',
      'inventory.locations.assign',
    ]);
  }
  if (eventType.startsWith('supplier') || eventType.startsWith('purchase')) {
    return hasAnyPermission(granted, [
      'purchases.view',
      'purchases.create',
      'purchases.approve',
      'purchases.receive',
      'purchases.payment.create',
      'purchases.return.create',
      'purchases.reports.view',
    ]);
  }
  if (eventType === 'branch.saved') {
    return hasAnyPermission(granted, [
      'branches.assign',
      'roles.view',
      'roles.manage',
      'users.view',
      'pos.access',
    ]);
  }
  if (eventType.startsWith('printing.') || eventType === 'printer.configured') {
    return hasAnyPermission(granted, [
      'printing.kitchen',
      'printing.kitchen.reprint',
      'printing.invoice',
      'printing.invoice.reprint',
      'printing.history.view',
      'printing.settings',
    ]);
  }
  return false;
}

export function permittedWebSyncEventTypes(permissions: readonly string[]): string[] {
  return SYNC_EVENT_TYPES.filter((type) => canViewWebSyncEvent(permissions, type));
}

// Web-independent applied-change feed: uses normal authenticated Web session + branch access
// + per-event RBAC filtering with zero dependency on any registered Desktop POS device.
syncRouter.get('/web/changes', authenticate, syncPollLimiter, async (request, response, next) => {
  try {
    const auth = request.auth!;
    const after = Number(request.query.after ?? 0);
    const limit = Math.min(50, Math.max(1, Number(request.query.limit ?? 50)));
    if (!Number.isSafeInteger(after) || after < 0)
      return sendError(
        response,
        400,
        'CURSOR_INVALID',
        'Cloud cursor must be a non-negative integer',
      );
    const requestedBranch =
      typeof request.query.branchId === 'string' && request.query.branchId.trim()
        ? request.query.branchId.trim()
        : '';
    const allowed = await allowedWebBranches(auth);
    if (requestedBranch && !allowed.includes(requestedBranch))
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    const scopeBranches = requestedBranch ? [requestedBranch] : allowed;
    const permittedTypes = permittedWebSyncEventTypes(auth.permissions);
    if (!scopeBranches.length || !permittedTypes.length) {
      return response.json({
        cursor: after,
        latestCursor: after,
        events: [],
        domains: [],
        hasMore: false,
        latestOccurredAt: null,
        serverTime: new Date().toISOString(),
      });
    }
    const permittedOrgWideTypes = ORG_WIDE_SYNC_TYPES.filter((type) =>
      permittedTypes.includes(type),
    );
    const branchSlots = scopeBranches.map(() => '?').join(',');
    const permittedSlots = permittedTypes.map(() => '?').join(',');
    const orgWideClause = permittedOrgWideTypes.length
      ? ` OR e.event_type IN (${permittedOrgWideTypes.map(() => '?').join(',')})`
      : '';
    const pool = getMysqlPool();
    const scopeArgs = [
      auth.org,
      ...permittedTypes,
      ...scopeBranches,
      ...scopeBranches,
      ...scopeBranches,
      ...permittedOrgWideTypes,
    ];
    const [latestRows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(MAX(a.change_sequence), 0) latest_cursor
       FROM sync_applied_changes a
       JOIN sync_events e ON e.organization_id=a.organization_id AND e.id=a.event_id
       LEFT JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
       WHERE e.organization_id=?
         AND e.event_type IN (${permittedSlots})
         AND (e.branch_id IN (${branchSlots})
           OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.sourceBranchId')) IN (${branchSlots})
           OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.destinationBranchId')) IN (${branchSlots})${orgWideClause})
         AND (i.status='applied' OR (e.device_id IS NULL AND e.materialization_status='applied'))`,
      scopeArgs,
    );
    const latestCursor = Number(latestRows[0]?.latest_cursor ?? 0);
    if (after >= latestCursor) {
      return response.json({
        cursor: after,
        latestCursor,
        events: [],
        domains: [],
        hasMore: false,
        latestOccurredAt: null,
        serverTime: new Date().toISOString(),
      });
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT a.change_sequence cloud_sequence,e.id,e.event_type,e.aggregate_type,e.aggregate_id,e.branch_id,e.occurred_at,e.device_id,
        COALESCE(e.actor_user_id, NULLIF(JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.actorUserId')),'null')) actor_user_id,
        u.display_name actor_name,
        CASE WHEN e.event_type LIKE 'order.%'
          THEN COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.orderNumber')),'null'),
            (SELECT o.order_number FROM orders o WHERE o.organization_id=e.organization_id AND o.id=e.aggregate_id LIMIT 1))
          ELSE NULL END order_number
       FROM sync_applied_changes a
       JOIN sync_events e ON e.organization_id=a.organization_id AND e.id=a.event_id
       LEFT JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
       LEFT JOIN users u ON u.organization_id=e.organization_id
         AND u.id=COALESCE(e.actor_user_id, NULLIF(JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.actorUserId')),'null'))
       WHERE e.organization_id=?
         AND e.event_type IN (${permittedSlots})
         AND (e.branch_id IN (${branchSlots})
           OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.sourceBranchId')) IN (${branchSlots})
           OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.destinationBranchId')) IN (${branchSlots})${orgWideClause})
         AND a.change_sequence>?
         AND (i.status='applied' OR (e.device_id IS NULL AND e.materialization_status='applied'))
       ORDER BY a.change_sequence ASC LIMIT ?`,
      [...scopeArgs, after, limit],
    );
    const nextCursor = rows.length ? Number(rows.at(-1)!.cloud_sequence) : after;
    const domains = [...new Set(rows.map((r) => syncDomainForEvent(String(r.event_type))))];
    return response.json({
      cursor: nextCursor,
      latestCursor,
      events: rows.map((row) => ({
        cloudSequence: Number(row.cloud_sequence),
        id: String(row.id),
        eventType: String(row.event_type),
        aggregateType: row.aggregate_type ? String(row.aggregate_type) : null,
        aggregateId: row.aggregate_id ? String(row.aggregate_id) : null,
        branchId: row.branch_id ? String(row.branch_id) : null,
        source: row.device_id ? 'device' : 'web',
        occurredAt: row.occurred_at,
        actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
        actorName: row.actor_name ? String(row.actor_name) : null,
        orderNumber: row.order_number ? String(row.order_number) : null,
      })),
      domains,
      hasMore: nextCursor < latestCursor,
      latestOccurredAt: rows.at(-1)?.occurred_at ?? null,
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
});

syncRouter.get('/web/status', authenticate, syncPollLimiter, async (request, response, next) => {
  try {
    const auth = request.auth!;
    const allowed = await allowedWebBranches(auth);
    const pool = getMysqlPool();
    if (!allowed.length) {
      return response.json({
        status: 'ok',
        latestCursor: 0,
        pendingMaterializationCount: 0,
        conflictCount: 0,
        failedEventCount: 0,
        recentErrors: [],
        serverTime: new Date().toISOString(),
      });
    }
    const slots = allowed.map(() => '?').join(',');
    const [latestRows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(MAX(a.change_sequence), 0) latest_cursor
       FROM sync_applied_changes a
       JOIN sync_events e ON e.organization_id=a.organization_id AND e.id=a.event_id
       WHERE e.organization_id=? AND e.branch_id IN (${slots})`,
      [auth.org, ...allowed],
    );
    const [counts] = await pool.query<RowDataPacket[]>(
      `SELECT
        SUM(i.status IN ('received','validated','pending_application')) pending_materialization,
        SUM(i.status='conflict') conflict_count,
        SUM(i.status IN ('retryable_failure','permanently_failed','rejected')) failed_events
       FROM sync_inbox i
       JOIN sync_events e ON e.organization_id=i.organization_id AND e.id=i.event_id
       WHERE i.organization_id=? AND e.branch_id IN (${slots})`,
      [auth.org, ...allowed],
    );
    const canSeeErrors =
      auth.permissions.includes('sync.upload') ||
      auth.permissions.includes('sync.pull') ||
      auth.permissions.includes('roles.manage');
    const [recentErrors] = canSeeErrors
      ? await pool.query<RowDataPacket[]>(
          `SELECT err.event_id,err.error_code,err.message,err.retry_count,err.created_at,
            i.status processing_state,i.event_type
           FROM sync_errors err
           JOIN sync_events ev ON ev.organization_id=err.organization_id AND ev.id=err.event_id
           LEFT JOIN sync_inbox i ON i.organization_id=err.organization_id AND i.device_id=err.device_id AND i.event_id=err.event_id
           WHERE err.organization_id=? AND ev.branch_id IN (${slots}) AND err.resolved_at IS NULL
           ORDER BY err.created_at DESC LIMIT 20`,
          [auth.org, ...allowed],
        )
      : [[] as RowDataPacket[]];
    return response.json({
      status: 'ok',
      latestCursor: Number(latestRows[0]?.latest_cursor ?? 0),
      pendingMaterializationCount: Number(counts[0]?.pending_materialization ?? 0),
      conflictCount: Number(counts[0]?.conflict_count ?? 0),
      failedEventCount: Number(counts[0]?.failed_events ?? 0),
      recentErrors: recentErrors.map((r) => ({
        eventId: String(r.event_id),
        errorCode: String(r.error_code),
        message: String(r.message).slice(0, 300),
        retryCount: Number(r.retry_count ?? 0),
        processingState: r.processing_state ? String(r.processing_state) : null,
        eventType: r.event_type ? String(r.event_type) : null,
        createdAt: r.created_at,
      })),
      serverTime: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
});

function canReadWebSyncIssues(permissions: readonly string[]): boolean {
  return (
    permissions.includes('sync.upload') ||
    permissions.includes('sync.pull') ||
    permissions.includes('roles.manage')
  );
}

function canManageWebSyncIssues(permissions: readonly string[]): boolean {
  return permissions.includes('sync.upload') || permissions.includes('roles.manage');
}

syncRouter.get('/web/conflicts', authenticate, syncPollLimiter, async (request, response, next) => {
  try {
    const auth = request.auth!;
    if (!canReadWebSyncIssues(auth.permissions)) {
      return sendError(response, 403, 'FORBIDDEN', 'Sync issue access permission is required.');
    }
    const requestedBranch =
      typeof request.query.branchId === 'string' && request.query.branchId.trim()
        ? request.query.branchId.trim()
        : '';
    const allowed = await allowedWebBranches(auth);
    if (requestedBranch && !allowed.includes(requestedBranch)) {
      return sendError(response, 403, 'BRANCH_DENIED', 'This branch is unavailable.');
    }
    const scopeBranches = requestedBranch ? [requestedBranch] : allowed;
    const includeResolved = request.query.includeResolved === 'true';
    const canManage = canManageWebSyncIssues(auth.permissions);
    if (!scopeBranches.length) {
      return response.json({
        issues: [],
        summary: {
          pending: 0,
          conflict: 0,
          retryableFailure: 0,
          permanentlyFailed: 0,
          unresolvedErrors: 0,
        },
        canManage,
      });
    }
    const pool = getMysqlPool();
    const slots = scopeBranches.map(() => '?').join(',');
    const [summaryRows] = await pool.query<RowDataPacket[]>(
      `SELECT
        SUM(i.status IN ('received','validated','pending_application')) pending_count,
        SUM(i.status='conflict') conflict_count,
        SUM(i.status='retryable_failure') retryable_count,
        SUM(i.status IN ('permanently_failed','rejected')) permanent_count
       FROM sync_inbox i
       JOIN sync_events e ON e.organization_id=i.organization_id AND e.id=i.event_id
       WHERE i.organization_id=? AND e.branch_id IN (${slots})`,
      [auth.org, ...scopeBranches],
    );
    const [errCountRows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) unresolved_errors
       FROM sync_errors err
       JOIN sync_events e ON e.organization_id=err.organization_id AND e.id=err.event_id
       WHERE err.organization_id=? AND e.branch_id IN (${slots}) AND err.resolved_at IS NULL`,
      [auth.org, ...scopeBranches],
    );
    const filterSql = includeResolved
      ? `(i.status IN ('pending_application','retryable_failure','permanently_failed','rejected','conflict') OR err.id IS NOT NULL)`
      : `((i.status IN ('pending_application','retryable_failure','permanently_failed','rejected','conflict') AND (err.id IS NULL OR err.resolved_at IS NULL)) OR (err.id IS NOT NULL AND err.resolved_at IS NULL))`;
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT e.id event_id,e.event_type,e.aggregate_type,e.aggregate_id,e.branch_id,b.name branch_name,
        COALESCE(i.device_id,err.device_id,e.device_id) device_id,
        COALESCE(i.status,e.materialization_status) processing_state,
        i.failure_code,i.failure_class,COALESCE(i.attempt_count,0) attempt_count,
        err.error_code,err.message,COALESCE(err.retry_count,0) retry_count,err.resolved_at,
        e.occurred_at,COALESCE(err.updated_at,i.updated_at,e.updated_at) updated_at
       FROM sync_events e
       LEFT JOIN branches b ON b.organization_id=e.organization_id AND b.id=e.branch_id
       LEFT JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
       LEFT JOIN sync_errors err ON err.organization_id=e.organization_id AND err.event_id=e.id
         AND (err.device_id=e.device_id OR e.device_id IS NULL)
       WHERE e.organization_id=? AND e.branch_id IN (${slots}) AND ${filterSql}
       ORDER BY updated_at DESC, e.id DESC LIMIT 200`,
      [auth.org, ...scopeBranches],
    );
    return response.json({
      issues: rows.map((r) => ({
        eventId: String(r.event_id),
        eventType: String(r.event_type),
        aggregateType: r.aggregate_type ? String(r.aggregate_type) : null,
        aggregateId: r.aggregate_id ? String(r.aggregate_id) : null,
        branchId: r.branch_id ? String(r.branch_id) : null,
        branchName: r.branch_name ? String(r.branch_name) : null,
        deviceId: r.device_id ? String(r.device_id) : null,
        processingState: r.processing_state ? String(r.processing_state) : null,
        failureCode: r.failure_code ? String(r.failure_code) : null,
        failureClass: r.failure_class ? String(r.failure_class) : null,
        errorCode: r.error_code ? String(r.error_code) : null,
        message: r.message ? String(r.message).slice(0, 300) : null,
        retryCount: Number(r.retry_count ?? 0),
        attemptCount: Number(r.attempt_count ?? 0),
        occurredAt: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
        resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      })),
      summary: {
        pending: Number(summaryRows[0]?.pending_count ?? 0),
        conflict: Number(summaryRows[0]?.conflict_count ?? 0),
        retryableFailure: Number(summaryRows[0]?.retryable_count ?? 0),
        permanentlyFailed: Number(summaryRows[0]?.permanent_count ?? 0),
        unresolvedErrors: Number(errCountRows[0]?.unresolved_errors ?? 0),
      },
      canManage,
    });
  } catch (error) {
    return next(error);
  }
});

syncRouter.post(
  '/web/events/:eventId/retry',
  authenticate,
  csrf,
  syncWriteLimiter,
  async (request, response, next) => {
    try {
      const auth = request.auth!;
      if (!canManageWebSyncIssues(auth.permissions)) {
        return sendError(response, 403, 'FORBIDDEN', 'Sync management permission is required.');
      }
      const eventId = String(request.params.eventId ?? '');
      if (!validId(eventId)) {
        return sendError(response, 400, 'EVENT_ID_INVALID', 'Event ID must be a UUID.');
      }
      const allowed = await allowedWebBranches(auth);
      if (!allowed.length) {
        return sendError(response, 404, 'SYNC_EVENT_NOT_FOUND', 'Sync event was not found.');
      }
      const slots = allowed.map(() => '?').join(',');
      const pool = getMysqlPool();
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT e.id,e.branch_id,i.device_id,i.status
         FROM sync_events e
         JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
         WHERE e.organization_id=? AND e.id=? AND e.branch_id IN (${slots}) LIMIT 1`,
        [auth.org, eventId, ...allowed],
      );
      const row = rows[0];
      if (!row || !row.device_id) {
        return sendError(response, 404, 'SYNC_EVENT_NOT_FOUND', 'Sync event was not found.');
      }
      const previousState = String(row.status);
      if (previousState === 'applied') {
        return sendError(response, 409, 'EVENT_ALREADY_APPLIED', 'This event is already applied.');
      }
      if (['conflict', 'permanently_failed', 'rejected'].includes(previousState)) {
        return sendError(
          response,
          409,
          'EVENT_NOT_RETRYABLE',
          'Conflicted or permanently failed events must be reviewed and marked resolved instead of blindly retried.',
        );
      }
      const result = await processSyncEvent(pool, auth.org, String(row.device_id), eventId);
      const at = new Date();
      await pool.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'sync.event.web_retried','sync_event',?,?,?,?,?)`,
        [
          uuid(),
          auth.org,
          auth.sub,
          eventId,
          JSON.stringify({
            source: 'web',
            branchId: String(row.branch_id),
            deviceId: String(row.device_id),
            previousState,
            nextState: result.status,
          }),
          at,
          at,
          at,
        ],
      );
      return response.json({ eventId, previousState, status: result.status });
    } catch (error) {
      return next(error);
    }
  },
);

syncRouter.post(
  '/web/events/:eventId/resolve',
  authenticate,
  csrf,
  syncWriteLimiter,
  async (request, response, next) => {
    const auth = request.auth!;
    if (!canManageWebSyncIssues(auth.permissions)) {
      return sendError(response, 403, 'FORBIDDEN', 'Sync management permission is required.');
    }
    const eventId = String(request.params.eventId ?? '');
    if (!validId(eventId)) {
      return sendError(response, 400, 'EVENT_ID_INVALID', 'Event ID must be a UUID.');
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const resolutionNotes =
      typeof body.resolutionNotes === 'string' ? body.resolutionNotes.trim().slice(0, 500) : '';
    if (resolutionNotes.length < 5) {
      return sendError(
        response,
        400,
        'RESOLUTION_NOTES_REQUIRED',
        'Provide at least 5 characters explaining how this sync issue was resolved.',
      );
    }
    const connection = await getMysqlPool().getConnection();
    try {
      const allowed = await allowedWebBranches(auth);
      if (!allowed.length) {
        return sendError(response, 404, 'SYNC_EVENT_NOT_FOUND', 'Sync event was not found.');
      }
      const slots = allowed.map(() => '?').join(',');
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT e.id,e.branch_id,i.device_id,i.status,i.failure_code
         FROM sync_events e
         JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
         WHERE e.organization_id=? AND e.id=? AND e.branch_id IN (${slots}) FOR UPDATE`,
        [auth.org, eventId, ...allowed],
      );
      const row = rows[0];
      if (!row || !row.device_id) {
        await connection.rollback();
        return sendError(response, 404, 'SYNC_EVENT_NOT_FOUND', 'Sync event was not found.');
      }
      const previousState = String(row.status);
      if (previousState === 'applied') {
        await connection.rollback();
        return sendError(
          response,
          409,
          'EVENT_ALREADY_APPLIED',
          'Applied events cannot be resolved.',
        );
      }
      const at = new Date();
      const deviceId = String(row.device_id);
      const [updateResult] = await connection.query(
        `UPDATE sync_errors SET resolved_at=?,updated_at=?
         WHERE organization_id=? AND device_id=? AND event_id=? AND resolved_at IS NULL`,
        [at, at, auth.org, deviceId, eventId],
      );
      const affected = Number((updateResult as { affectedRows?: number }).affectedRows ?? 0);
      if (affected === 0) {
        await connection.query(
          `INSERT INTO sync_errors(id,organization_id,device_id,event_id,error_code,message,retry_count,resolved_at,created_at,updated_at)
           VALUES(?,?,?,?,?,?,0,?,?,?)`,
          [
            uuid(),
            auth.org,
            deviceId,
            eventId,
            String(row.failure_code || previousState.toUpperCase()).slice(0, 64),
            resolutionNotes,
            at,
            at,
            at,
          ],
        );
      }
      await connection.query(
        `INSERT INTO audit_logs(id,organization_id,actor_user_id,action,entity_type,entity_id,detail,occurred_at,created_at,updated_at)
         VALUES(?,?,?,'sync.error.resolved','sync_event',?,?,?,?,?)`,
        [
          uuid(),
          auth.org,
          auth.sub,
          eventId,
          JSON.stringify({
            source: 'web',
            branchId: String(row.branch_id),
            deviceId,
            previousState,
            resolutionNotes,
          }),
          at,
          at,
          at,
        ],
      );
      await connection.commit();
      return response.json({
        eventId,
        status: previousState,
        resolvedAt: at.toISOString(),
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      return next(error);
    } finally {
      connection.release();
    }
  },
);

syncRouter.get(
  '/errors',
  authenticate,
  requirePermission('sync.upload'),
  syncPollLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT e.event_id,e.error_code,e.message,e.retry_count,e.resolved_at,e.created_at,
          i.status processing_state,i.event_type
         FROM sync_errors e LEFT JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.event_id
         WHERE e.organization_id=? AND e.device_id=? ORDER BY e.created_at DESC LIMIT 100`,
        [scope.organizationId, scope.deviceId],
      );
      response.json({ errors: rows });
    } catch (error) {
      return next(error);
    }
  },
);

syncRouter.post(
  '/provisioning/snapshot',
  authenticate,
  requirePermission('sync.provision'),
  csrf,
  syncProvisionSnapshotLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const connection = await getMysqlPool().getConnection();
      try {
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.beginTransaction();
        const tables: Record<string, string> = {
          organization:
            'SELECT id,name,code,currency_code,status,created_at,updated_at FROM organizations WHERE id=?',
          branch:
            'SELECT id,organization_id,code,name,timezone,status,created_at,updated_at FROM branches WHERE organization_id=? AND id=?',
          stockLocations:
            "SELECT id,organization_id,branch_id,code,name,location_type,status,created_at,updated_at FROM stock_locations WHERE organization_id=? AND branch_id=? AND status='active'",
          categories:
            'SELECT id,organization_id,parent_id,name,sort_order,created_at,updated_at FROM product_categories WHERE organization_id=?',
          products:
            'SELECT id,organization_id,category_id,code,name,product_type,is_active,created_at,updated_at FROM products WHERE organization_id=? AND is_active=1',
          variants:
            'SELECT id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at FROM product_variants WHERE organization_id=? AND is_active=1',
          units:
            'SELECT id,organization_id,code,name,dimension,created_at,updated_at FROM units WHERE organization_id=?',
          ingredients:
            'SELECT id,organization_id,code,name,base_unit_id,purchase_unit_id,description,minimum_stock,reorder_level,is_active,created_at,updated_at FROM ingredients WHERE organization_id=?',
          unitConversions:
            'SELECT id,organization_id,from_unit_id,to_unit_id,factor,updated_at FROM unit_conversions WHERE organization_id=?',
          recipes:
            'SELECT id,organization_id,product_variant_id,version,yield_quantity,effective_at,status,created_at,updated_at FROM recipes WHERE organization_id=?',
          recipeItems:
            'SELECT id,organization_id,recipe_id,ingredient_id,quantity,created_at,updated_at FROM recipe_items WHERE organization_id=?',
          taxRates:
            'SELECT id,organization_id,name,rate_basis_points,created_at,updated_at FROM tax_rates WHERE organization_id=?',
          customers:
            'SELECT id,organization_id,code,name,phone,email,created_at,updated_at FROM customers WHERE organization_id=?',
          suppliers:
            "SELECT id,organization_id,code,name,category,contact_person,phone,email,address,tax_registration,notes,payment_terms_days,is_active,status,created_at,updated_at FROM suppliers WHERE organization_id=? AND is_active=1 AND status='active'",
          diningTables:
            "SELECT id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at FROM dining_tables WHERE organization_id=? AND branch_id=? AND status='active'",
          inventoryBalances:
            'SELECT b.organization_id,b.ingredient_id,b.location_id,b.quantity,c.average_cost_paisa,c.inventory_value_minor,b.updated_at FROM inventory_balances b JOIN inventory_costs c ON c.organization_id=b.organization_id AND c.location_id=b.location_id AND c.ingredient_id=b.ingredient_id WHERE b.organization_id=? AND b.location_id IN (SELECT id FROM stock_locations WHERE organization_id=? AND branch_id=?)',
          authorizedUsers:
            "SELECT DISTINCT u.id,u.organization_id,u.email,u.username,u.display_name,u.status,u.created_at,u.updated_at FROM users u JOIN user_branch_access a ON a.organization_id=u.organization_id AND a.user_id=u.id WHERE u.organization_id=? AND a.branch_id=? AND u.status='active'",
          userRoles:
            'SELECT ur.user_id,r.id role_id,r.name role_name,p.code permission_code FROM user_roles ur JOIN roles r ON r.organization_id=ur.organization_id AND r.id=ur.role_id JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id WHERE ur.organization_id=? AND ur.user_id IN (SELECT user_id FROM user_branch_access WHERE organization_id=? AND branch_id=?)',
          userRoleAssignments:
            'SELECT ur.id,ur.organization_id,ur.user_id,ur.role_id,ur.created_at,ur.updated_at FROM user_roles ur JOIN user_branch_access a ON a.organization_id=ur.organization_id AND a.user_id=ur.user_id WHERE ur.organization_id=? AND a.branch_id=?',
          rolePermissions:
            'SELECT DISTINCT rp.id,rp.role_id,rp.permission_id,rp.created_at,rp.updated_at FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN user_roles ur ON ur.organization_id=r.organization_id AND ur.role_id=r.id JOIN user_branch_access a ON a.organization_id=ur.organization_id AND a.user_id=ur.user_id WHERE r.organization_id=? AND a.branch_id=?',
          roles:
            'SELECT DISTINCT r.id,r.organization_id,r.name,r.description,r.created_at,r.updated_at FROM roles r JOIN user_roles ur ON ur.organization_id=r.organization_id AND ur.role_id=r.id JOIN user_branch_access a ON a.organization_id=ur.organization_id AND a.user_id=ur.user_id WHERE r.organization_id=? AND a.branch_id=?',
          permissions:
            'SELECT DISTINCT p.id,p.code,p.description,p.created_at,p.updated_at FROM permissions p JOIN role_permissions rp ON rp.permission_id=p.id JOIN user_roles ur ON ur.role_id=rp.role_id JOIN user_branch_access a ON a.organization_id=ur.organization_id AND a.user_id=ur.user_id WHERE ur.organization_id=? AND a.branch_id=?',
          userBranchAccess:
            "SELECT a.id,a.organization_id,a.user_id,a.branch_id,a.created_at,a.updated_at FROM user_branch_access a JOIN users u ON u.organization_id=a.organization_id AND u.id=a.user_id WHERE a.organization_id=? AND a.branch_id=? AND u.status='active'",
          branchSettings:
            "SELECT id,organization_id,branch_id,setting_key,value,created_at,updated_at FROM branch_settings WHERE organization_id=? AND branch_id=? AND setting_key IN ('business_name','restaurant_name','address','phone','invoice_footer','tax_inclusive','discount_policy','delivery_enabled','delivery_fee_minor','service_charge_basis_points','currency_code')",
          systemSettings:
            "SELECT id,organization_id,setting_key,value,created_at,updated_at FROM system_settings WHERE organization_id=? AND setting_key IN ('business_name','currency','tax_inclusive','discount_policy','delivery_enabled','delivery_fee_minor')",
          printerConfigurations:
            "SELECT id,organization_id,branch_id,device_id,name,connection_type,address,status,created_at,updated_at FROM printer_devices WHERE organization_id=? AND branch_id=? AND (device_id IS NULL OR device_id=?) AND status='active'",
        };
        const snapshot: Record<string, unknown[]> = {};
        for (const [key, sql] of Object.entries(tables)) {
          const args =
            key === 'printerConfigurations'
              ? [scope.organizationId, scope.branchId, scope.deviceId]
              : key === 'organization'
                ? [scope.organizationId]
                : [
                      'branch',
                      'stockLocations',
                      'diningTables',
                      'authorizedUsers',
                      'branchSettings',
                      'roles',
                      'permissions',
                      'userBranchAccess',
                      'userRoleAssignments',
                      'rolePermissions',
                      'printerConfigurations',
                    ].includes(key)
                  ? [scope.organizationId, scope.branchId]
                  : ['inventoryBalances', 'userRoles'].includes(key)
                    ? [scope.organizationId, scope.organizationId, scope.branchId]
                    : [scope.organizationId];
          const [rows] = await connection.query<RowDataPacket[]>(
            `${sql} LIMIT ${PROVISIONING_MAX_ROWS_PER_COLLECTION + 1}`,
            args,
          );
          if (rows.length > PROVISIONING_MAX_ROWS_PER_COLLECTION) {
            await connection.rollback();
            response.status(413).json({
              error: {
                code: 'PROVISIONING_COLLECTION_TOO_LARGE',
                message: `Snapshot collection ${key} exceeds the safe per-collection limit`,
              },
            });
            return;
          }
          snapshot[key] = rows;
        }
        const [deviceRows] = await connection.query<RowDataPacket[]>(
          'SELECT id,organization_id,branch_id,device_code,name,device_type,last_seen_at,status,created_at,updated_at FROM devices WHERE id=? AND organization_id=?',
          [scope.deviceId, scope.organizationId],
        );
        snapshot.device = deviceRows;
        const [cursorRows] = await connection.query<RowDataPacket[]>(
          `SELECT COALESCE(MAX(a.change_sequence),0) sync_cursor FROM sync_applied_changes a
           JOIN sync_events e ON e.organization_id=a.organization_id AND e.id=a.event_id
           WHERE e.organization_id=? AND (e.branch_id=? OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.sourceBranchId'))=? OR JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.destinationBranchId'))=? OR e.event_type IN ('customer.create','customer.update','ingredient.created','ingredient.updated','recipe.version.created','unit_conversion.updated','supplier.saved'))`,
          [scope.organizationId, scope.branchId, scope.branchId, scope.branchId],
        );
        const rowCount = Object.values(snapshot).reduce((total, rows) => total + rows.length, 0);
        let envelope;
        try {
          envelope = createProvisioningSnapshot({
            snapshotId: uuid(),
            snapshotVersion: new Date().toISOString(),
            schemaVersion: 1,
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            deviceId: scope.deviceId,
            syncCursor: String(cursorRows[0]?.sync_cursor ?? 0),
            rowCount,
            data: snapshot,
          });
        } catch (error) {
          if (error instanceof RangeError) {
            await connection.rollback();
            response.status(413).json({
              error: { code: 'PROVISIONING_SNAPSHOT_TOO_LARGE', message: error.message },
            });
            return;
          }
          throw error;
        }
        if (
          !verifyProvisioningSnapshot(envelope, {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            deviceId: scope.deviceId,
          })
        )
          throw new Error(
            'Generated provisioning snapshot failed scope or sensitive-data validation',
          );
        const chunks = splitProvisioningSnapshot(envelope);
        const totalBytes = chunks.reduce((total, chunk) => total + chunk.payload.length, 0);
        const expiresAt = new Date(Date.now() + 30 * 60_000);
        await connection.query(
          'DELETE FROM sync_provisioning_snapshots WHERE expires_at < UTC_TIMESTAMP(3)',
        );
        await connection.execute(
          `INSERT INTO sync_provisioning_snapshots(snapshot_id,organization_id,branch_id,device_id,snapshot_version,schema_version,sync_cursor,snapshot_digest,chunk_count,total_bytes,expires_at,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,
          [
            envelope.snapshotId,
            scope.organizationId,
            scope.branchId,
            scope.deviceId,
            envelope.snapshotVersion,
            envelope.schemaVersion,
            envelope.syncCursor,
            envelope.integrity.digest,
            chunks.length,
            totalBytes,
            expiresAt,
          ],
        );
        for (const chunk of chunks) {
          await connection.execute(
            `INSERT INTO sync_provisioning_chunks(snapshot_id,sequence_no,chunk_digest,payload,byte_length,created_at)
             VALUES(?,?,?,?,?,UTC_TIMESTAMP(3))`,
            [
              envelope.snapshotId,
              chunk.sequence,
              chunk.digest,
              chunk.payload,
              chunk.payload.length,
            ],
          );
        }
        await connection.commit();
        response.json({
          snapshotId: envelope.snapshotId,
          snapshotVersion: envelope.snapshotVersion,
          schemaVersion: envelope.schemaVersion,
          organizationId: envelope.organizationId,
          branchId: envelope.branchId,
          deviceId: envelope.deviceId,
          syncCursor: envelope.syncCursor,
          snapshotDigest: envelope.integrity.digest,
          chunkCount: chunks.length,
          totalBytes,
          expiresAt: expiresAt.toISOString(),
        });
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    } catch (error) {
      return next(error);
    }
  },
);

syncRouter.get(
  '/provisioning/snapshot/:snapshotId/chunks/:sequence',
  authenticate,
  requirePermission('sync.provision'),
  syncProvisionChunkLimiter,
  async (request, response, next) => {
    try {
      const scope = await deviceContext(request, response);
      if (!scope) return;
      const snapshotId = request.params.snapshotId;
      const sequence = Number(request.params.sequence);
      if (!validId(snapshotId) || !Number.isSafeInteger(sequence) || sequence < 0)
        return sendError(
          response,
          400,
          'PROVISIONING_CHUNK_INVALID',
          'Invalid snapshot or chunk ID',
        );
      const [rows] = await getMysqlPool().query<RowDataPacket[]>(
        `SELECT s.organization_id,s.branch_id,s.device_id,s.sync_cursor,
          s.snapshot_version,s.schema_version,s.snapshot_digest,s.chunk_count,s.total_bytes,s.expires_at,
          c.sequence_no,c.chunk_digest,c.payload,c.byte_length
         FROM sync_provisioning_snapshots s
         JOIN sync_provisioning_chunks c ON c.snapshot_id=s.snapshot_id
         WHERE s.snapshot_id=? AND s.organization_id=? AND s.branch_id=? AND s.device_id=?
           AND s.expires_at>UTC_TIMESTAMP(3) AND c.sequence_no=?`,
        [snapshotId, scope.organizationId, scope.branchId, scope.deviceId, sequence],
      );
      const row = rows[0];
      if (!row)
        return sendError(
          response,
          404,
          'PROVISIONING_CHUNK_NOT_FOUND',
          'Snapshot chunk is missing, expired or outside this device scope',
        );
      const bytes = Buffer.from(row.payload as Buffer);
      if (
        bytes.length !== Number(row.byte_length) ||
        createHash('sha256').update(bytes).digest('hex') !== row.chunk_digest
      )
        return sendError(
          response,
          500,
          'PROVISIONING_CHUNK_CORRUPT',
          'Stored snapshot chunk failed integrity verification',
        );
      response.json({
        snapshotId,
        snapshotVersion: row.snapshot_version,
        schemaVersion: Number(row.schema_version),
        organizationId: String(row.organization_id),
        branchId: String(row.branch_id),
        deviceId: String(row.device_id),
        syncCursor: String(row.sync_cursor),
        snapshotDigest: row.snapshot_digest,
        chunkCount: Number(row.chunk_count),
        totalBytes: Number(row.total_bytes),
        sequence: Number(row.sequence_no),
        chunkDigest: row.chunk_digest,
        byteLength: bytes.length,
        payloadBase64: bytes.toString('base64'),
        expiresAt: new Date(row.expires_at as string | Date).toISOString(),
      });
    } catch (error) {
      return next(error);
    }
  },
);
