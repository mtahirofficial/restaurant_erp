import 'dotenv/config';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { sweepPendingSyncInbox } from './cron-recovery.js';

async function main() {
  const limitArg = process.argv.find((arg) => arg.startsWith('--limit='));
  const orgArg = process.argv.find((arg) => arg.startsWith('--org='));
  const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : undefined;
  const organizationId = orgArg ? orgArg.slice('--org='.length).trim() || undefined : undefined;
  const summary = await sweepPendingSyncInbox(getMysqlPool(), {
    limit,
    organizationId,
    workerId: `cron-cli:${process.pid}:${Date.now()}`,
  });
  console.log(
    JSON.stringify({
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
    }),
  );
}

main()
  .catch((error: unknown) => {
    console.error('Sync cron sweep failed', error instanceof Error ? error.name : 'UnknownError');
    process.exitCode = 1;
  })
  .finally(() => closeMysqlPool());
