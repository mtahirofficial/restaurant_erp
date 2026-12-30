import { createHash, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { processSyncEvent } from './materialize.js';

export const DEFAULT_CRON_BATCH_SIZE = 20;
export const MAX_CRON_BATCH_SIZE = 50;
export const MAX_CRON_ATTEMPTS = 10;
export const RETRY_BACKOFF_BASE_SECONDS = 30;
export const RETRY_BACKOFF_MAX_SECONDS = 3600;
export const STALE_CLAIM_SECONDS = 300;
export const MIN_CRON_SECRET_LENGTH = 32;
const ADVISORY_LOCK_NAME = 'restaurant_erp_sync_cron_sweep';

export interface SyncInboxRetryCandidate {
  status: string;
  attempt_count: number;
  updated_at: Date | string;
  claimed_at?: Date | string | null;
}

export interface SyncCronSweepResult {
  skipped: boolean;
  reason?: 'already_running';
  examined: number;
  processed: number;
  applied: number;
  pending: number;
  retryableFailure: number;
  conflict: number;
  permanentlyFailed: number;
  skippedClaimed: number;
  exhaustedSkipped: number;
  events: Array<{ id: string; status: string; code?: string }>;
}

function digestSecret(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time validation for cron bearer/header secrets. Fails closed when unset or weak. */
export function isAuthorizedCronSecret(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected || expected.trim().length < MIN_CRON_SECRET_LENGTH) return false;
  if (!provided || !provided.trim()) return false;
  return timingSafeEqual(digestSecret(provided.trim()), digestSecret(expected.trim()));
}

export function extractCronSecretHeader(headers: {
  authorization?: string | undefined;
  'x-sync-cron-secret'?: string | undefined;
}): string | undefined {
  const explicit = headers['x-sync-cron-secret'];
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  return undefined;
}

export function retryBackoffMs(attemptCount: number): number {
  const exponent = Math.max(0, Math.min(20, Math.floor(attemptCount) - 1));
  return Math.min(RETRY_BACKOFF_MAX_SECONDS, RETRY_BACKOFF_BASE_SECONDS * 2 ** exponent) * 1000;
}

export function isRetryEligible(row: SyncInboxRetryCandidate, nowMs: number): boolean {
  const status = String(row.status);
  if (
    status !== 'received' &&
    status !== 'validated' &&
    status !== 'pending_application' &&
    status !== 'retryable_failure'
  ) {
    return false;
  }
  if (row.claimed_at) {
    const claimedMs = new Date(row.claimed_at).getTime();
    if (Number.isFinite(claimedMs) && nowMs - claimedMs < STALE_CLAIM_SECONDS * 1000) {
      return false;
    }
  }
  if (status === 'retryable_failure') {
    const attempts = Number(row.attempt_count ?? 0);
    if (attempts >= MAX_CRON_ATTEMPTS) return false;
    const updatedMs = new Date(row.updated_at).getTime();
    if (!Number.isFinite(updatedMs)) return false;
    return nowMs - updatedMs >= retryBackoffMs(attempts);
  }
  return true;
}

export function clampCronBatchSize(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CRON_BATCH_SIZE;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CRON_BATCH_SIZE) {
    throw new RangeError(`Batch limit must be an integer between 1 and ${MAX_CRON_BATCH_SIZE}.`);
  }
  return parsed;
}

/**
 * Bounded, idempotent, concurrency-safe recovery sweep for stuck sync_inbox rows.
 * Suitable for Hostinger Business cron jobs (CLI or secret-authenticated HTTP).
 */
export async function sweepPendingSyncInbox(
  pool: Pool,
  options?: {
    limit?: number | undefined;
    organizationId?: string | undefined;
    workerId?: string | undefined;
    now?: Date | undefined;
    processEvent?: typeof processSyncEvent | undefined;
  },
): Promise<SyncCronSweepResult> {
  const limit = clampCronBatchSize(options?.limit);
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const staleBefore = new Date(nowMs - STALE_CLAIM_SECONDS * 1000);
  const workerId = (options?.workerId ?? `cron:${process.pid}:${nowMs}`).slice(0, 191);
  const processEvent = options?.processEvent ?? processSyncEvent;
  const result: SyncCronSweepResult = {
    skipped: false,
    examined: 0,
    processed: 0,
    applied: 0,
    pending: 0,
    retryableFailure: 0,
    conflict: 0,
    permanentlyFailed: 0,
    skippedClaimed: 0,
    exhaustedSkipped: 0,
    events: [],
  };

  let lockConn: PoolConnection | null = null;
  let lockAcquired = false;
  try {
    lockConn = await pool.getConnection();
    const [lockRows] = await lockConn.query<RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS acquired', [
      ADVISORY_LOCK_NAME,
    ]);
    lockAcquired = Number(lockRows[0]?.acquired ?? 0) === 1;
    if (!lockAcquired) {
      return { ...result, skipped: true, reason: 'already_running' };
    }

    const params: unknown[] = [staleBefore, MAX_CRON_ATTEMPTS];
    let orgFilter = '';
    if (options?.organizationId) {
      orgFilter = ' AND i.organization_id=?';
      params.push(options.organizationId);
    }
    const candidateLimit = Math.min(200, limit * 4);
    params.push(candidateLimit);

    // Count exhausted rows separately so old exhausted rows can never starve newer eligible events.
    const exhaustedParams: unknown[] = [MAX_CRON_ATTEMPTS];
    let exhaustedOrgFilter = '';
    if (options?.organizationId) {
      exhaustedOrgFilter = ' AND organization_id=?';
      exhaustedParams.push(options.organizationId);
    }
    const [exhaustedRows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count
       FROM sync_inbox
       WHERE status='retryable_failure' AND attempt_count>=?${exhaustedOrgFilter}`,
      exhaustedParams,
    );
    result.exhaustedSkipped = Number(exhaustedRows[0]?.count ?? 0);

    const [candidates] = await pool.query<RowDataPacket[]>(
      `SELECT i.organization_id, i.device_id, i.event_id, i.status, i.attempt_count, i.updated_at, i.claimed_at
       FROM sync_inbox i
       WHERE i.status IN ('received','validated','pending_application','retryable_failure')
         AND (i.claimed_at IS NULL OR i.claimed_at < ?)
         AND (i.status <> 'retryable_failure' OR i.attempt_count < ?)${orgFilter}
       ORDER BY i.updated_at ASC, i.received_at ASC, i.sequence_no ASC
       LIMIT ?`,
      params,
    );

    const eligible: RowDataPacket[] = [];
    for (const row of candidates) {
      result.examined += 1;
      if (!isRetryEligible(row as unknown as SyncInboxRetryCandidate, nowMs)) {
        continue;
      }
      eligible.push(row);
      if (eligible.length >= limit) break;
    }

    for (const row of eligible) {
      const org = String(row.organization_id);
      const device = String(row.device_id);
      const eventId = String(row.event_id);
      const claimAt = new Date();
      const [claimRes] = await pool.query(
        `UPDATE sync_inbox
         SET claimed_at=?, claimed_by=?
         WHERE organization_id=? AND device_id=? AND event_id=?
           AND status IN ('received','validated','pending_application','retryable_failure')
           AND (claimed_at IS NULL OR claimed_at < ?)`,
        [claimAt, workerId, org, device, eventId, staleBefore],
      );
      if ((claimRes as { affectedRows: number }).affectedRows !== 1) {
        result.skippedClaimed += 1;
        continue;
      }
      try {
        const outcome = await processEvent(pool, org, device, eventId);
        result.processed += 1;
        const entry: { id: string; status: string; code?: string } = {
          id: eventId,
          status: String(outcome.status),
        };
        if ('code' in outcome && typeof outcome.code === 'string') entry.code = outcome.code;
        result.events.push(entry);
        if (outcome.status === 'applied') result.applied += 1;
        else if (outcome.status === 'pending_application') result.pending += 1;
        else if (outcome.status === 'retryable_failure') result.retryableFailure += 1;
        else if (outcome.status === 'conflict') result.conflict += 1;
        else if (outcome.status === 'permanently_failed') result.permanentlyFailed += 1;
      } finally {
        await pool
          .query(
            'UPDATE sync_inbox SET claimed_at=NULL, claimed_by=NULL WHERE organization_id=? AND device_id=? AND event_id=? AND claimed_by=?',
            [org, device, eventId, workerId],
          )
          .catch(() => undefined);
      }
    }
    return result;
  } finally {
    if (lockConn) {
      if (lockAcquired) {
        await lockConn.query('SELECT RELEASE_LOCK(?)', [ADVISORY_LOCK_NAME]).catch(() => undefined);
      }
      lockConn.release();
    }
  }
}
