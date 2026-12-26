import { createHash } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { validateSyncPayloadContract } from '@restaurant/validation';
import type { SyncEventType } from '@restaurant/types';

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

function deterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest();
  // Set RFC 4122 version 5 and variant bits so UUID parsers accept it everywhere.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic UUID per (organization, branch) identifying Web/cloud-origin events.
 * Desktop receivers create an inactive metadata stub for this ID without needing
 * a registered POS device on the cloud server.
 */
export function webOriginDeviceId(organizationId: string, branchId: string): string {
  return deterministicUuid(
    `restaurant:web-origin:${organizationId.toLowerCase()}:${branchId.toLowerCase()}`,
  );
}

/** Deterministic UUID for browser print dialog jobs when no branch printer row exists. */
export function webBrowserPrinterId(organizationId: string, branchId: string): string {
  return deterministicUuid(
    `restaurant:web-browser-printer:${organizationId.toLowerCase()}:${branchId.toLowerCase()}`,
  );
}

/** Deterministic event ID for publishing a printer configuration once without churn. */
export function webPrinterConfiguredEventId(printerId: string): string {
  return deterministicUuid(`restaurant:web-printer-configured:${printerId.toLowerCase()}`);
}

/** Resolves an origin branch UUID for org-wide Web master-data events (owners have no branch). */
export async function resolveWebEventBranchId(
  connection: PoolConnection,
  organizationId: string,
  preferredBranchId?: string | null,
): Promise<string | null> {
  if (preferredBranchId) {
    const [found] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM branches WHERE organization_id=? AND id=? AND status='active' LIMIT 1",
      [organizationId, preferredBranchId],
    );
    if (found[0]) return String(found[0].id);
  }
  const [fallback] = await connection.query<RowDataPacket[]>(
    "SELECT id FROM branches WHERE organization_id=? AND status='active' ORDER BY created_at,id LIMIT 1",
    [organizationId],
  );
  return fallback[0] ? String(fallback[0].id) : null;
}

/** Checks whether the active MySQL database supports migration 024+ Web-origin publishing. */
export async function canPublishWebSyncEvents(connection: PoolConnection): Promise<boolean> {
  const [cols] = await connection.query<RowDataPacket[]>(
    `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sync_events' AND COLUMN_NAME='device_id' LIMIT 1`,
  );
  if (String(cols[0]?.IS_NULLABLE ?? 'NO').toUpperCase() !== 'YES') return false;
  const [tables] = await connection.query<RowDataPacket[]>(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('sync_applied_changes','sync_change_feed_lock')`,
  );
  return tables.length === 2;
}

export interface WebSyncEventInput {
  id: string;
  organizationId: string;
  branchId: string;
  actorUserId: string;
  eventType: SyncEventType;
  aggregateType: string;
  aggregateId: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
}

/**
 * Publishes a v2 Web-origin event inside the caller's database transaction so rolled-back
 * operations never emit events and change_sequence reflects commit order.
 */
export async function publishWebSyncEvent(
  connection: PoolConnection,
  event: WebSyncEventInput,
): Promise<{ published: boolean; skipped?: string }> {
  if (!(await canPublishWebSyncEvents(connection))) {
    return { published: false, skipped: 'schema_pre_024' };
  }
  const validation = validateSyncPayloadContract(event.eventType, 2, event.payload);
  if (!validation.valid || !validation.materializationReady) {
    throw new Error(
      `Invalid Web sync payload for ${event.eventType}: ${validation.error ?? 'not materialization-ready'}`,
    );
  }
  const serialized = canonicalJson(event.payload);
  const payloadHash = createHash('sha256').update(serialized).digest('hex');

  // Match cloud materialization commit ordering so Desktop cursors never miss events.
  await connection.query('SELECT id FROM sync_change_feed_lock WHERE id=1 FOR UPDATE');

  const [existing] = await connection.query<RowDataPacket[]>(
    'SELECT id,payload_hash FROM sync_events WHERE organization_id=? AND id=? LIMIT 1',
    [event.organizationId, event.id],
  );
  if (existing[0]) {
    if (String(existing[0].payload_hash ?? '') !== payloadHash) {
      throw new Error(`Web sync event identity ${event.id} reused with different payload`);
    }
    return { published: false, skipped: 'duplicate' };
  }

  await connection.query(
    `INSERT INTO sync_events(id,organization_id,device_id,event_type,payload,occurred_at,created_at,updated_at,
     branch_id,aggregate_type,aggregate_id,sequence_no,payload_version,idempotency_key,payload_hash,
     actor_user_id,materialization_status,materialized_at)
     VALUES(?,?,NULL,?,?,?,?,?,?,?,?,NULL,2,?,?,?,'applied',?)`,
    [
      event.id,
      event.organizationId,
      event.eventType,
      serialized,
      event.occurredAt,
      event.occurredAt,
      event.occurredAt,
      event.branchId,
      event.aggregateType,
      event.aggregateId,
      event.id,
      payloadHash,
      event.actorUserId,
      event.occurredAt,
    ],
  );
  await connection.query(
    'INSERT IGNORE INTO sync_applied_changes(organization_id,event_id) VALUES(?,?)',
    [event.organizationId, event.id],
  );
  return { published: true };
}
