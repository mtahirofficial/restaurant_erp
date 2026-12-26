import { validateSyncPayloadContract } from '@restaurant/validation';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { createRecordId } from '../db/ids.js';
import { checkDependencies, MaterializationIssue } from './dependencies.js';
import {
  insert,
  issue,
  record,
  verifyActor,
  type MaterializationContext,
} from './materialize-db.js';
import { materializeMaster } from './materialize-master.js';
import { materializeInventory } from './materialize-inventory.js';
import { materializePurchasing } from './materialize-purchasing.js';
import { materializeSale } from './materialize-sale.js';
import { materializeTransfer } from './materialize-transfer.js';
import { materializePrinting } from './materialize-printing.js';

type State =
  'pending_application' | 'applied' | 'conflict' | 'retryable_failure' | 'permanently_failed';

function expectedAggregate(type: string, p: Record<string, unknown>): unknown {
  if (type === 'transfer.discrepancy.resolved') return p.discrepancyId;
  if (type.startsWith('transfer.')) return p.transferId;
  if (type.startsWith('printing.')) return p.printJobId;
  if (type === 'printer.configured') return p.printerId;
  if (type === 'invoice.issued') return p.invoiceId;
  if (type === 'purchase.received') return p.receiptId;
  if (type.startsWith('purchase_order.')) return p.purchaseOrderId;
  if (type === 'supplier_payment.created') return p.paymentId;
  if (type === 'supplier_return.finalized') return p.returnId;
  if (type === 'supplier.saved') return p.supplierId;
  if (type === 'inventory_count.finalized') return p.countId;
  if (type.startsWith('inventory.')) return p.operationId;
  if (type === 'order.draft.saved' || type === 'order.completed') return p.orderId;
  if (type === 'order.finalized' || type === 'order.voided') return p.sourceTransactionId;
  return p.entityId;
}

async function recordState(
  c: PoolConnection,
  org: string,
  device: string,
  id: string,
  state: State,
  code: string | null,
  message: string | null,
  result: object | null,
) {
  const at = new Date();
  await c.query(
    "UPDATE sync_inbox SET status=?,failure_code=?,failure_class=?,result_json=?,attempt_count=attempt_count+1,applied_at=IF(?='applied',?,applied_at),updated_at=? WHERE organization_id=? AND device_id=? AND event_id=?",
    [
      state,
      code,
      state === 'permanently_failed'
        ? 'permanent'
        : state === 'retryable_failure'
          ? 'retryable'
          : null,
      result ? JSON.stringify(result) : null,
      state,
      at,
      at,
      org,
      device,
      id,
    ],
  );
  await c.query(
    "UPDATE sync_events SET materialization_status=?,materialized_at=IF(?='applied',?,materialized_at),updated_at=? WHERE organization_id=? AND id=?",
    [state, state, at, at, org, id],
  );
  await c.query(
    'INSERT INTO sync_materialization_results(inbox_id,event_id,organization_id,device_id,status,result_json,error_code,error_message,attempts,applied_at,created_at,updated_at) ' +
      "SELECT id,event_id,organization_id,device_id,?,?,?, ?,1,IF(?='applied',?,NULL),?,? FROM sync_inbox WHERE organization_id=? AND device_id=? AND event_id=? " +
      'ON DUPLICATE KEY UPDATE status=VALUES(status),result_json=VALUES(result_json),error_code=VALUES(error_code),error_message=VALUES(error_message),attempts=attempts+1,applied_at=VALUES(applied_at),updated_at=VALUES(updated_at)',
    [
      state,
      result ? JSON.stringify(result) : null,
      code,
      message,
      state,
      at,
      at,
      at,
      org,
      device,
      id,
    ],
  );
  await c.query(
    'INSERT INTO sync_event_state_history(organization_id,device_id,event_id,state,detail_json,occurred_at) VALUES(?,?,?,?,?,?)',
    [org, device, id, state, JSON.stringify({ code }), at],
  );
}

async function lockedEvent(c: PoolConnection, org: string, device: string, id: string) {
  const [rows] = await c.query<RowDataPacket[]>(
    'SELECT e.*,i.status,i.id inbox_id FROM sync_events e JOIN sync_inbox i ON i.organization_id=e.organization_id AND i.device_id=e.device_id AND i.event_id=e.id WHERE e.organization_id=? AND e.device_id=? AND e.id=? FOR UPDATE',
    [org, device, id],
  );
  return rows[0];
}

/** One transaction owns the event lock, all canonical writes, and the applied feed entry. */
export async function processSyncEvent(pool: Pool, org: string, device: string, id: string) {
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const e = await lockedEvent(c, org, device, id);
    if (!e) {
      await c.rollback();
      return { id, status: 'not_found' };
    }
    if (['applied', 'permanently_failed', 'rejected', 'conflict'].includes(String(e.status))) {
      await c.commit();
      return { id, status: String(e.status) };
    }
    const payload = record(typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload);
    if (Number(e.payload_version) !== 2)
      issue(
        'permanent',
        'LEGACY_EVENT',
        'Legacy events are retained for review and cannot be materialized automatically.',
      );
    const contract = validateSyncPayloadContract(
      String(e.event_type),
      Number(e.payload_version),
      payload,
    );
    if (!contract.valid)
      issue('permanent', 'INVALID_CONTRACT', 'The stored event does not satisfy its contract.');
    if (!contract.materializationReady)
      issue(
        'permanent',
        'INVENTORY_SNAPSHOT_MISSING',
        'The event lacks committed inventory results needed for safe application.',
      );
    if (
      expectedAggregate(String(e.event_type), payload) !== e.aggregate_id ||
      (payload.eventId != null && payload.eventId !== id)
    )
      issue(
        'permanent',
        'AGGREGATE_IDENTITY',
        'The event and committed aggregate identities differ.',
      );
    const [devices] = await c.query<RowDataPacket[]>(
      "SELECT id FROM devices WHERE organization_id=? AND branch_id=? AND id=? AND status='active'",
      [org, e.branch_id, device],
    );
    if (!devices.length || payload.organizationId !== org || payload.deviceId !== device)
      issue('conflict', 'SCOPE_MISMATCH', 'The event scope is no longer available.');
    const crossBranch =
      ['transfer.receipt.created', 'transfer.discrepancy.resolved'].includes(
        String(e.event_type),
      ) &&
      payload.destinationBranchId === e.branch_id &&
      payload.branchId === payload.sourceBranchId;
    if (payload.branchId !== e.branch_id && !crossBranch)
      issue('conflict', 'BRANCH_MISMATCH', 'The event does not belong to the device branch.');
    if (!e.actor_user_id)
      issue('conflict', 'ACTOR_MISSING', 'The recorded event actor is unavailable.');
    const ctx: MaterializationContext = {
      connection: c,
      organizationId: org,
      branchId: String(e.branch_id),
      deviceId: device,
      actorId: String(e.actor_user_id),
      eventId: id,
      aggregateId: String(e.aggregate_id),
      eventType: String(e.event_type),
      occurredAt: new Date(e.occurred_at).toISOString(),
    };
    await verifyActor(ctx, ctx.actorId);
    const actor =
      payload.actorUserId ??
      payload.voidedBy ??
      payload.finalizedBy ??
      payload.dispatchedBy ??
      payload.receivedBy ??
      payload.resolvedBy ??
      payload.changedBy ??
      payload.createdBy;
    if (typeof actor === 'string' && actor !== ctx.actorId) await verifyActor(ctx, actor);
    await checkDependencies(c, org, id);
    const [earlier] = await c.query<RowDataPacket[]>(
      `SELECT i.status FROM sync_events p JOIN sync_inbox i ON i.organization_id=p.organization_id AND i.device_id=p.device_id AND i.event_id=p.id
       WHERE p.organization_id=? AND p.device_id=? AND p.aggregate_type=? AND p.aggregate_id=? AND p.sequence_no<? AND i.status<>'applied'
         AND NOT EXISTS(SELECT 1 FROM sync_event_dependencies d WHERE d.organization_id=p.organization_id AND d.event_id=p.id AND d.depends_on_event_id=?)
       ORDER BY p.sequence_no LIMIT 1`,
      [org, device, e.aggregate_type, e.aggregate_id, e.sequence_no, id],
    );
    if (earlier.length) {
      if (['permanently_failed', 'conflict', 'rejected'].includes(String(earlier[0]?.status)))
        issue(
          'conflict',
          'AGGREGATE_FAILED',
          'An earlier event for this aggregate requires review.',
        );
      issue('pending', 'AGGREGATE_PENDING', 'An earlier event for this aggregate is pending.');
    }
    const handled =
      (await materializeMaster(ctx, payload)) ||
      (await materializeInventory(ctx, payload)) ||
      (await materializePurchasing(ctx, payload)) ||
      (await materializeSale(ctx, payload)) ||
      (await materializeTransfer(ctx, payload)) ||
      (await materializePrinting(ctx, payload));
    if (!handled)
      issue(
        'permanent',
        'UNSUPPORTED_EVENT',
        'No safe canonical materializer is available for this event type.',
      );
    const result = { eventId: id, aggregateId: ctx.aggregateId, applied: true };
    await insert(ctx, 'audit_logs', {
      id: createRecordId(),
      organization_id: org,
      actor_user_id: ctx.actorId,
      action: 'sync.event.applied',
      entity_type: String(e.aggregate_type),
      entity_id: ctx.aggregateId,
      detail: JSON.stringify({
        eventId: id,
        eventType: ctx.eventType,
        sourceAuditId: payload.auditId ?? null,
      }),
      occurred_at: new Date(),
      created_at: new Date(),
      updated_at: new Date(),
    });
    await c.query('SELECT id FROM sync_change_feed_lock WHERE id=1 FOR UPDATE');
    await c.query('INSERT INTO sync_applied_changes(organization_id,event_id) VALUES(?,?)', [
      org,
      id,
    ]);
    await recordState(c, org, device, id, 'applied', null, null, result);
    await c.query(
      'UPDATE sync_errors SET resolved_at=?,updated_at=? WHERE organization_id=? AND device_id=? AND event_id=? AND resolved_at IS NULL',
      [new Date(), new Date(), org, device, id],
    );
    await c.commit();
    return { id, status: 'applied' };
  } catch (error) {
    await c.rollback();
    const problem =
      error instanceof MaterializationIssue
        ? error
        : new MaterializationIssue(
            typeof error === 'object' && error && 'code' in error && error.code === 'ER_DUP_ENTRY'
              ? 'conflict'
              : 'retryable',
            'DATABASE_APPLY_FAILED',
            'Canonical application could not be completed.',
          );
    const state: State =
      problem.kind === 'pending'
        ? 'pending_application'
        : problem.kind === 'conflict'
          ? 'conflict'
          : problem.kind === 'permanent'
            ? 'permanently_failed'
            : 'retryable_failure';
    try {
      await c.beginTransaction();
      const e = await lockedEvent(c, org, device, id);
      if (!e) {
        await c.rollback();
        return { id, status: 'not_found' };
      }
      if (['applied', 'permanently_failed', 'rejected', 'conflict'].includes(String(e.status))) {
        await c.commit();
        return { id, status: String(e.status) };
      }
      await recordState(c, org, device, id, state, problem.code, problem.message, null);
      if (state === 'conflict') {
        await c.query(
          "INSERT INTO sync_conflicts(id,organization_id,branch_id,device_id,aggregate_type,aggregate_id,event_id,cloud_payload,local_payload,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,JSON_OBJECT(),?,'open',?,?)",
          [
            createRecordId(),
            org,
            e.branch_id,
            device,
            e.aggregate_type,
            e.aggregate_id,
            id,
            typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload),
            new Date(),
            new Date(),
          ],
        );
      }
      await c.commit();
      return { id, status: state, code: problem.code, message: problem.message };
    } catch (failure) {
      await c.rollback();
      throw failure;
    }
  } finally {
    c.release();
  }
}
