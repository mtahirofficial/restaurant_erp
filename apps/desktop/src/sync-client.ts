import { initializeLocalDatabase } from './database';
import { pullCloudConfig } from './config-sync';
import { getPairedDeviceId } from './device-config';
import { invoke } from '@tauri-apps/api/core';
import { validateSyncPayloadContract } from '@restaurant/validation';

const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
const batchSize = 20;
const pullBatchLimit = 50;
const maxPullBatchesPerTick = 5;
function clampPollMs(raw: unknown, fallback = 8_000): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(60_000, Math.max(5_000, Math.round(parsed)));
}
export const DESKTOP_SYNC_INTERVAL_MS = clampPollMs(import.meta.env.VITE_SYNC_POLL_MS);
const now = () => new Date().toISOString();
export interface CompletedOrderNotice {
  eventId: string;
  orderId: string;
  orderNumber: string | null;
  actorUserId: string | null;
  actorName: string | null;
}
export function formatRemoteCompletionToast(input: {
  actorUserId: string | null | undefined;
  actorName: string | null | undefined;
  currentUserId: string | null | undefined;
  orderNumber: string | null | undefined;
}): string | null {
  const actorId = input.actorUserId?.trim() || '';
  const currentId = input.currentUserId?.trim() || '';
  if (actorId && currentId && actorId === currentId) return null;
  const actorName = input.actorName?.trim() || '';
  const base = actorName ? `Order completed by ${actorName}` : 'Order completed';
  const orderRef = input.orderNumber?.trim() || '';
  return orderRef ? `${base} · ${orderRef}` : base;
}
export function extractNewCompletedEvents(
  events:
    | Array<{
        id: string;
        eventType: string;
        aggregateId: string | null;
        orderNumber?: string | null;
        actorUserId?: string | null;
        actorName?: string | null;
      }>
    | undefined,
  seenKeys: Set<string>,
): CompletedOrderNotice[] {
  if (!Array.isArray(events) || !events.length) return [];
  const fresh: CompletedOrderNotice[] = [];
  for (const event of events) {
    if (event.eventType !== 'order.completed' || !event.aggregateId) continue;
    const eventKey = `event:${event.id}`;
    const orderKey = `order:${event.aggregateId}`;
    if (seenKeys.has(eventKey) || seenKeys.has(orderKey)) continue;
    seenKeys.add(eventKey);
    seenKeys.add(orderKey);
    fresh.push({
      eventId: event.id,
      orderId: event.aggregateId,
      orderNumber: event.orderNumber ?? null,
      actorUserId: event.actorUserId ?? null,
      actorName: event.actorName ?? null,
    });
  }
  return fresh;
}
export interface LocalSyncSummary {
  pending: number;
  pendingMaterialization: number;
  pendingDownload: number;
  appliedInboundCount: number;
  configUpdated: boolean;
  completedOrders: CompletedOrderNotice[];
  failed: number;
  offline: boolean;
  lastSuccessAt: string | null;
  lastPullAt: string | null;
  lastError: string | null;
  busy: boolean;
  message: string;
}
export interface LocalSyncError {
  event_id: string;
  error_code: string;
  message: string;
  retry_count: number;
  created_at: string;
}
export function syncDomainForEvent(eventType: string): string {
  if (eventType.startsWith('order.') || eventType === 'invoice.issued') return 'orders';
  if (eventType.startsWith('customer.')) return 'customers';
  if (eventType === 'product.created') return 'catalog';
  if (eventType.startsWith('recipe.')) return 'recipes';
  if (
    eventType.startsWith('ingredient.') ||
    eventType.startsWith('unit_conversion.') ||
    eventType.startsWith('inventory') ||
    eventType.startsWith('transfer.')
  )
    return 'inventory';
  if (eventType.startsWith('supplier') || eventType.startsWith('purchase')) return 'purchases';
  if (eventType === 'branch.saved') return 'branches';
  if (eventType.startsWith('printing.') || eventType === 'printer.configured') return 'printing';
  return 'general';
}
export async function loadLocalSyncErrors(): Promise<LocalSyncError[]> {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return [];
  const db = await initializeLocalDatabase();
  return db.select<LocalSyncError[]>(
    `SELECT event_id,error_code,message,retry_count,created_at FROM sync_errors
    WHERE device_id=? AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 100`,
    [deviceId],
  );
}
async function recordLocalSyncError(
  organizationId: string,
  eventId: string,
  errorCode: string,
  message: string,
) {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return;
  const db = await initializeLocalDatabase();
  const safeMsg = message
    .replace(/(password|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .slice(0, 1000);
  const at = now();
  const existing = await db.select<{ id: string }[]>(
    `SELECT id FROM sync_errors WHERE device_id=? AND event_id=? AND resolved_at IS NULL LIMIT 1`,
    [deviceId, eventId],
  );
  if (existing[0]) {
    await db.execute(
      `UPDATE sync_errors SET error_code=?,message=?,retry_count=retry_count+1,updated_at=? WHERE id=?`,
      [errorCode, safeMsg, at, existing[0].id],
    );
    return;
  }
  await db.execute(
    `INSERT INTO sync_errors(id,organization_id,device_id,event_id,error_code,message,retry_count,created_at,updated_at)
     VALUES(?,?,?,?,?,?,1,?,?)`,
    [crypto.randomUUID(), organizationId, deviceId, eventId, errorCode, safeMsg, at, at],
  );
}
async function resolveLocalSyncError(eventId: string) {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return;
  const db = await initializeLocalDatabase();
  const at = now();
  await db.execute(
    `UPDATE sync_errors SET resolved_at=?,updated_at=? WHERE device_id=? AND event_id=? AND resolved_at IS NULL`,
    [at, at, deviceId, eventId],
  );
}
interface LocalEvent {
  id: string;
  organization_id: string;
  branch_id: string;
  device_id: string;
  aggregate_type: string;
  aggregate_id: string;
  sequence_no: number;
  event_type: string;
  payload: string;
  occurred_at: string;
  payload_version: number;
  retry_count: number;
  last_attempt_at: string | null;
  sync_status: string;
  idempotency_key: string;
}
export async function syncSummary(): Promise<LocalSyncSummary> {
  const deviceId = getPairedDeviceId();
  const db = await initializeLocalDatabase();
  const rows = await db.select<
    { pending: number; materialization: number; failed: number; last_success: string | null }[]
  >(
    `SELECT
    SUM(CASE WHEN sync_status IN ('pending','in_flight','retryable_error') THEN 1 ELSE 0 END) pending,
    SUM(CASE WHEN synced_at IS NOT NULL AND cloud_status IN ('received','validated','pending_application','retryable_failure') THEN 1 ELSE 0 END) materialization,
    SUM(CASE WHEN sync_status='permanent_error' OR cloud_status IN ('rejected','conflict','permanently_failed') THEN 1 ELSE 0 END) failed,
    MAX(cloud_applied_at) last_success FROM sync_outbox WHERE device_id=?`,
    [deviceId],
  );
  const pullRows = await db
    .select<{ last_pull: string | null }[]>(
      `SELECT MAX(updated_at) last_pull FROM sync_download_state WHERE device_id=?`,
      [deviceId],
    )
    .catch(() => []);
  const errRows = await db
    .select<{ cnt: number; msg: string | null }[]>(
      `SELECT COUNT(*) cnt, (SELECT message FROM sync_errors WHERE device_id=? AND resolved_at IS NULL ORDER BY updated_at DESC LIMIT 1) msg
       FROM sync_errors WHERE device_id=? AND resolved_at IS NULL`,
      [deviceId, deviceId],
    )
    .catch(() => []);
  const uploadSuccess = rows[0]?.last_success ?? null;
  const pullSuccess = pullRows[0]?.last_pull ?? null;
  const lastSuccessAt =
    uploadSuccess && pullSuccess
      ? uploadSuccess > pullSuccess
        ? uploadSuccess
        : pullSuccess
      : (uploadSuccess ?? pullSuccess);
  return {
    pending: Number(rows[0]?.pending ?? 0),
    pendingMaterialization: Number(rows[0]?.materialization ?? 0),
    pendingDownload: 0,
    appliedInboundCount: 0,
    configUpdated: false,
    completedOrders: [],
    failed: Math.max(Number(rows[0]?.failed ?? 0), Number(errRows[0]?.cnt ?? 0)),
    offline: !navigator.onLine,
    lastSuccessAt,
    lastPullAt: pullSuccess,
    lastError: errRows[0]?.msg ?? null,
    busy: false,
    message: '',
  };
}
function retryWait(retryCount: number) {
  return Math.min(300_000, 1_000 * 2 ** Math.min(Math.max(retryCount - 1, 0), 8));
}
type SyncInput = {
  organizationId: string;
  branchId: string;
  userId: string;
  csrfToken: string;
  accessToken: string;
  canPull?: boolean;
  manual?: boolean;
};

async function uploadOutbox(
  input: SyncInput,
): Promise<{ uploaded: number; message: string; error: string | null }> {
  const deviceId = getPairedDeviceId();
  if (!navigator.onLine)
    return { uploaded: 0, message: 'Offline; local events remain queued.', error: null };
  if (!deviceId)
    return {
      uploaded: 0,
      message: 'Device sync ID is not configured.',
      error: 'Pair this POS device before synchronizing.',
    };
  const db = await initializeLocalDatabase();
  const events = await db.select<LocalEvent[]>(
    `SELECT id,organization_id,branch_id,device_id,aggregate_type,aggregate_id,sequence_no,event_type,payload,occurred_at,payload_version,retry_count,last_attempt_at,sync_status,idempotency_key
    FROM sync_outbox WHERE organization_id=? AND device_id=? AND synced_at IS NULL AND sync_status<>'permanent_error' ORDER BY sequence_no LIMIT ?`,
    [input.organizationId, deviceId, batchSize],
  );
  if (!events.length) return { uploaded: 0, message: 'No pending local events.', error: null };
  const first = events[0]!;
  if (
    !input.manual &&
    first.last_attempt_at &&
    Date.now() - Date.parse(first.last_attempt_at) < retryWait(first.retry_count)
  )
    return {
      uploaded: 0,
      message: 'Retry backoff is active; pending events have been retained.',
      error: null,
    };
  const at = now();
  for (const event of events)
    await db.execute(
      `UPDATE sync_outbox SET sync_status='in_flight',retry_count=retry_count+1,last_attempt_at=?,last_error=NULL,updated_at=? WHERE id=? AND synced_at IS NULL`,
      [at, at, event.id],
    );
  const payload = events.map((event) => ({
    id: event.id,
    idempotencyKey: event.idempotency_key,
    sequence: event.sequence_no,
    eventType: event.event_type,
    aggregateType: event.aggregate_type,
    aggregateId: event.aggregate_id,
    payloadVersion: event.payload_version,
    occurredAt: event.occurred_at,
    payload: JSON.parse(event.payload) as Record<string, unknown>,
  }));
  let acknowledgements: Array<{ id: string; status: string; code?: string; message?: string }>;
  try {
    const response = await fetch(`${apiUrl}/api/sync/events`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': input.csrfToken,
        authorization: `Bearer ${input.accessToken}`,
      },
      body: JSON.stringify({ events: payload }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      throw new Error(body?.error?.message ?? `Sync API returned ${response.status}.`);
    }
    acknowledgements =
      ((await response.json()) as { acknowledgements?: typeof acknowledgements })
        .acknowledgements ?? [];
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Sync request failed.';
    for (const event of events) {
      await db.execute(
        `UPDATE sync_outbox SET sync_status='retryable_error',last_error=?,updated_at=? WHERE id=?`,
        [message.slice(0, 1000), now(), event.id],
      );
      await recordLocalSyncError(input.organizationId, event.id, 'NETWORK_RETRY', message);
    }
    return {
      uploaded: 0,
      message: 'API did not acknowledge the batch. Events remain queued for retry.',
      error: message,
    };
  }
  let uploaded = 0;
  const byId = new Map(acknowledgements.map((ack) => [ack.id, ack]));
  for (const event of events) {
    const ack = byId.get(event.id);
    if (ack?.status === 'received' || ack?.status === 'applied') {
      uploaded++;
      await db.execute(
        `UPDATE sync_outbox SET sync_status='acknowledged',cloud_status=?,cloud_applied_at=CASE WHEN ?='applied' THEN ? ELSE cloud_applied_at END,synced_at=COALESCE(synced_at,?),last_error=NULL,updated_at=? WHERE id=?`,
        [
          ack.status === 'applied' ? 'applied' : 'received',
          ack.status,
          now(),
          now(),
          now(),
          event.id,
        ],
      );
      await resolveLocalSyncError(event.id);
      continue;
    }
    const status = ack?.status === 'permanent_error' ? 'permanent_error' : 'retryable_error';
    const cloudStatus = status === 'permanent_error' ? 'permanently_failed' : 'retryable_failure';
    const code = ack?.code ?? 'ACK_MISSING';
    const message = ack?.message ?? 'The server did not acknowledge this event.';
    await db.execute(
      'UPDATE sync_outbox SET sync_status=?,cloud_status=?,last_error=?,updated_at=? WHERE id=?',
      [status, cloudStatus, message.slice(0, 1000), now(), event.id],
    );
    await recordLocalSyncError(input.organizationId, event.id, code, message);
  }
  return {
    uploaded,
    message: uploaded ? `${uploaded} event(s) acknowledged.` : 'No events acknowledged.',
    error: null,
  };
}

async function processUploaded(input: SyncInput) {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return;
  const db = await initializeLocalDatabase();
  const rows = await db.select<{ id: string }[]>(
    `SELECT id FROM sync_outbox WHERE organization_id=? AND device_id=? AND synced_at IS NOT NULL
     AND cloud_status IN ('received','validated','pending_application','retryable_failure')
     ORDER BY COALESCE(cloud_checked_at,''),sequence_no LIMIT 100`,
    [input.organizationId, deviceId],
  );
  if (!rows.length) return;
  const response = await fetch(`${apiUrl}/api/sync/process`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': input.csrfToken,
      authorization: `Bearer ${input.accessToken}`,
    },
    body: JSON.stringify({ eventIds: rows.map((row) => row.id) }),
  });
  if (!response.ok)
    throw new Error(`Cloud processing returned ${response.status}; events remain queued.`);
  const body = (await response.json()) as {
    states: { id: string; status: string; code?: string | null }[];
  };
  const allowed = new Set([
    'received',
    'validated',
    'pending_application',
    'applied',
    'rejected',
    'conflict',
    'retryable_failure',
    'permanently_failed',
  ]);
  const requested = new Set(rows.map((row) => row.id));
  for (const state of body.states) {
    if (!requested.has(state.id) || !allowed.has(state.status)) continue;
    const at = now();
    await db.execute(
      `UPDATE sync_outbox SET cloud_status=?,cloud_checked_at=?,cloud_error=?,
       cloud_applied_at=CASE WHEN ?='applied' THEN COALESCE(cloud_applied_at,?) ELSE cloud_applied_at END,
       updated_at=? WHERE organization_id=? AND device_id=? AND id=? AND synced_at IS NOT NULL`,
      [
        state.status,
        at,
        state.code ?? null,
        state.status,
        at,
        at,
        input.organizationId,
        deviceId,
        state.id,
      ],
    );
  }
}

async function pullApplied(input: SyncInput): Promise<{
  appliedCount: number;
  pendingDownload: number;
  domains: string[];
  completedOrders: CompletedOrderNotice[];
}> {
  const deviceId = getPairedDeviceId();
  if (!deviceId) return { appliedCount: 0, pendingDownload: 0, domains: [], completedOrders: [] };
  const db = await initializeLocalDatabase();
  const rows = await db.select<{ cursor: string }[]>(
    `SELECT CAST(d.cloud_cursor AS TEXT) cursor FROM sync_download_state d
     JOIN provisioning_state p ON p.organization_id=d.organization_id AND p.branch_id=d.branch_id AND p.device_id=d.device_id
     WHERE d.organization_id=? AND d.branch_id=? AND d.device_id=? AND p.install_status='installed'`,
    [input.organizationId, input.branchId, deviceId],
  );
  let cursor = rows[0]?.cursor;
  if (cursor === undefined)
    return { appliedCount: 0, pendingDownload: 0, domains: [], completedOrders: [] };
  let appliedCount = 0;
  let pendingDownload = 0;
  const domains = new Set<string>();
  const completedOrders: CompletedOrderNotice[] = [];
  for (let batch = 0; batch < maxPullBatchesPerTick; batch++) {
    const response = await fetch(
      `${apiUrl}/api/sync/changes?after=${encodeURIComponent(cursor)}&limit=${pullBatchLimit}`,
      {
        credentials: 'include',
        headers: { authorization: `Bearer ${input.accessToken}` },
      },
    );
    if (!response.ok)
      throw new Error(`Cloud changes returned ${response.status}; the local cursor was kept.`);
    const body = (await response.json()) as { applied: boolean; events: Record<string, unknown>[] };
    if (!body.applied || !Array.isArray(body.events))
      throw new Error('Invalid cloud changes response.');
    if (!body.events.length) break;
    for (let idx = 0; idx < body.events.length; idx++) {
      const event = body.events[idx]!;
      const eventId = String(event.id ?? '');
      const eventType = String(event.event_type ?? '');
      const contract = validateSyncPayloadContract(
        eventType,
        Number(event.payload_version),
        event.payload,
      );
      if (!contract.valid || !contract.materializationReady) {
        pendingDownload = body.events.length - idx;
        if (eventId)
          await recordLocalSyncError(
            input.organizationId,
            eventId,
            'INBOUND_UNSUPPORTED',
            `Unsupported cloud change (${eventType}); local cursor preserved.`,
          );
        throw new Error('Unsupported cloud change contract; the local cursor was kept.');
      }
      try {
        await invoke('apply_cloud_change', {
          organizationId: input.organizationId,
          branchId: input.branchId,
          deviceId,
          previousCursor: cursor,
          event,
        });
      } catch (cause) {
        pendingDownload = body.events.length - idx;
        const msg = cause instanceof Error ? cause.message : 'Inbound change failed to apply.';
        if (eventId)
          await recordLocalSyncError(input.organizationId, eventId, 'INBOUND_APPLY', msg);
        throw new Error(msg);
      }
      if (eventId) await resolveLocalSyncError(eventId);
      cursor = String(event.cloud_sequence);
      appliedCount++;
      domains.add(syncDomainForEvent(eventType));
      if (eventType === 'order.completed') {
        const payloadObj =
          event.payload && typeof event.payload === 'object'
            ? (event.payload as Record<string, unknown>)
            : {};
        const orderId = String(payloadObj.orderId ?? event.aggregate_id ?? '');
        const actorUserId =
          typeof payloadObj.actorUserId === 'string' ? payloadObj.actorUserId : null;
        let actorName: string | null = null;
        if (actorUserId) {
          const actorRows = await db
            .select<{ display_name: string }[]>(
              'SELECT display_name FROM users WHERE organization_id=? AND id=? LIMIT 1',
              [input.organizationId, actorUserId],
            )
            .catch(() => []);
          actorName = actorRows[0]?.display_name ?? null;
        }
        if (orderId) {
          completedOrders.push({
            eventId,
            orderId,
            orderNumber: typeof payloadObj.orderNumber === 'string' ? payloadObj.orderNumber : null,
            actorUserId,
            actorName,
          });
        }
      }
    }
    if (body.events.length < pullBatchLimit) break;
    pendingDownload = batch === maxPullBatchesPerTick - 1 ? 1 : 0;
  }
  if (appliedCount > 0 && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('desktop-sync-applied', {
        detail: { appliedCount, domains: [...domains], completedOrders },
      }),
    );
  }
  return { appliedCount, pendingDownload, domains: [...domains], completedOrders };
}

let syncInProgress: Promise<LocalSyncSummary> | undefined;
export function synchronizeOutbox(input: SyncInput): Promise<LocalSyncSummary> {
  if (syncInProgress) return syncInProgress;
  syncInProgress = (async () => {
    const errors: string[] = [];
    const upload = await uploadOutbox(input);
    if (upload.error) errors.push(upload.error);
    let appliedInboundCount = 0;
    let configUpdated = false;
    let pendingDownload = 0;
    let completedOrders: CompletedOrderNotice[] = [];
    if (navigator.onLine && getPairedDeviceId()) {
      try {
        await processUploaded(input);
      } catch (cause) {
        errors.push(cause instanceof Error ? cause.message : 'Cloud processing failed.');
      }
      if (input.canPull) {
        try {
          const pulled = await pullApplied(input);
          appliedInboundCount = pulled.appliedCount;
          pendingDownload = pulled.pendingDownload;
          completedOrders = pulled.completedOrders;
        } catch (cause) {
          errors.push(cause instanceof Error ? cause.message : 'Inbound sync failed.');
        }
        try {
          const cfg = await pullCloudConfig({
            organizationId: input.organizationId,
            branchId: input.branchId,
            accessToken: input.accessToken,
          });
          configUpdated = cfg.updated;
          if (cfg.updated && typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('desktop-sync-applied', {
                detail: {
                  appliedCount: 1,
                  domains: ['catalog', 'settings'],
                  completedOrders: [],
                },
              }),
            );
          }
        } catch (cause) {
          errors.push(cause instanceof Error ? cause.message : 'Configuration sync failed.');
        }
      }
    }
    const base = await syncSummary();
    const parts: string[] = [];
    if (!navigator.onLine) parts.push('Offline; local events remain queued.');
    else if (errors.length) parts.push(errors[0]!);
    else if (appliedInboundCount > 0 && upload.uploaded > 0)
      parts.push(`Uploaded ${upload.uploaded}, received ${appliedInboundCount} update(s).`);
    else if (appliedInboundCount > 0) parts.push(`Received ${appliedInboundCount} update(s).`);
    else if (configUpdated) parts.push('Configuration updated.');
    else if (upload.uploaded > 0) parts.push(`Uploaded ${upload.uploaded} event(s).`);
    else parts.push('Up to date.');
    return {
      ...base,
      appliedInboundCount,
      configUpdated,
      pendingDownload,
      completedOrders,
      lastError: errors[0] ?? base.lastError,
      message: parts.join(' '),
    };
  })().finally(() => {
    syncInProgress = undefined;
  });
  return syncInProgress;
}
