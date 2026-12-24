import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

export type IssueKind = 'pending' | 'conflict' | 'permanent' | 'retryable';

export class MaterializationIssue extends Error {
  constructor(
    public readonly kind: IssueKind,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const idPattern = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;

/** Only declared event references are edges. Entity IDs are not event IDs. */
export function eventDependencies(payload: Record<string, unknown>, eventType?: string): string[] {
  const values: unknown[] = [];
  for (const key of ['dependsOnEventId', 'previousReceiptEventId', 'approvedEventId'])
    if (payload[key] != null) values.push(payload[key]);
  for (const key of ['dependsOnEventIds', 'dependencyEventIds']) {
    if (payload[key] == null) continue;
    if (!Array.isArray(payload[key]))
      throw new MaterializationIssue('permanent', 'INVALID_DEPENDENCY', 'Invalid dependency list.');
    values.push(...payload[key]);
  }
  // Migration 017 posts each count variance as its own adjustment event.
  // Its outbox ID is the adjustment source ID recorded in movementReferences.
  if (eventType === 'inventory_count.finalized' && Array.isArray(payload.movementReferences))
    for (const movement of payload.movementReferences)
      values.push(
        movement && typeof movement === 'object'
          ? (movement as Record<string, unknown>).sourceId
          : null,
      );
  if (values.some((id) => typeof id !== 'string' || !idPattern.test(id)))
    throw new MaterializationIssue('permanent', 'INVALID_DEPENDENCY', 'Invalid dependency ID.');
  return [...new Set(values as string[])].sort();
}

export async function recordDependencies(
  connection: PoolConnection,
  organizationId: string,
  eventId: string,
  payload: Record<string, unknown>,
  eventType?: string,
) {
  for (const parent of eventDependencies(payload, eventType))
    await connection.query(
      'INSERT IGNORE INTO sync_event_dependencies(organization_id,event_id,depends_on_event_id) VALUES(?,?,?)',
      [organizationId, eventId, parent],
    );
}

/** Walk persisted payloads too, so events uploaded before this migration work without rewriting them. */
export async function checkDependencies(
  connection: PoolConnection,
  organizationId: string,
  root: string,
) {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const waiting = new Set<string>();
  const failed = new Set<string>();
  async function visit(id: string, isRoot: boolean) {
    if (visiting.has(id))
      throw new MaterializationIssue(
        'permanent',
        'DEPENDENCY_CYCLE',
        'The event dependency graph contains a cycle.',
      );
    if (visited.has(id)) return;
    if (visited.size + visiting.size >= 256)
      throw new MaterializationIssue(
        'permanent',
        'DEPENDENCY_LIMIT',
        'The dependency graph exceeds the processing limit.',
      );
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT e.payload,e.payload_version,e.event_type,i.status FROM sync_events e JOIN sync_inbox i
       ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id
       WHERE e.organization_id=? AND e.id=?`,
      [organizationId, id],
    );
    const row = rows[0];
    if (!row) {
      waiting.add(id);
      return;
    }
    if (!isRoot && ['permanently_failed', 'rejected', 'conflict'].includes(String(row.status)))
      failed.add(id);
    visiting.add(id);
    if (Number(row.payload_version) === 2) {
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      await recordDependencies(connection, organizationId, id, payload, String(row.event_type));
      for (const parent of eventDependencies(payload, String(row.event_type)))
        await visit(parent, false);
    }
    visiting.delete(id);
    visited.add(id);
    if (!isRoot && row.status !== 'applied') waiting.add(id);
  }
  await visit(root, true);
  if (failed.size)
    throw new MaterializationIssue(
      'conflict',
      'DEPENDENCY_FAILED',
      `Prerequisite ${[...failed][0]} requires review.`,
    );
  if (waiting.size)
    throw new MaterializationIssue(
      'pending',
      'DEPENDENCY_PENDING',
      `Waiting for prerequisite ${[...waiting][0]}.`,
    );
}
