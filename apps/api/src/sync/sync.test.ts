import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canViewWebSyncEvent,
  permittedWebSyncEventTypes,
  requiredEventPermission,
  syncRateLimitKey,
  validateSyncEvent,
} from './routes.js';
import {
  clampCronBatchSize,
  extractCronSecretHeader,
  isAuthorizedCronSecret,
  isRetryEligible,
  MAX_CRON_ATTEMPTS,
  retryBackoffMs,
  STALE_CLAIM_SECONDS,
} from './cron-recovery.js';
import { validateSyncPayloadContract } from '@restaurant/validation';
import {
  canonicalJson,
  createProvisioningSnapshot,
  splitProvisioningSnapshot,
  verifyProvisioningChunks,
  verifyProvisioningSnapshot,
} from './provisioning.js';

const valid = () => ({
  id: '6b99c47d-7624-4a43-9aef-f8d6c53c48a4',
  idempotencyKey: '6b99c47d-7624-4a43-9aef-f8d6c53c48a4',
  sequence: 1,
  eventType: 'order.finalized',
  aggregateType: 'order',
  aggregateId: 'b222ed76-3661-4f56-8fb2-a4ee83e58c42',
  payloadVersion: 1,
  occurredAt: '2026-12-12T12:00:00.000Z',
  payload: { orderId: 'b222ed76-3661-4f56-8fb2-a4ee83e58c42', totalMinor: 2000 },
});

test('sync validator accepts a versioned event and hashes canonical payload content', () => {
  const first = validateSyncEvent(valid());
  assert.equal(first.error, null);
  assert.equal(first.event?.payloadVersion, 1);
  const changedKeyOrder = validateSyncEvent({
    ...valid(),
    payload: { totalMinor: 2000, orderId: 'b222ed76-3661-4f56-8fb2-a4ee83e58c42' },
  });
  assert.equal(changedKeyOrder.event?.payloadHash, first.event?.payloadHash);
});

test('sync validator rejects unknown versions, unapproved event types, malformed payloads and secrets', () => {
  assert.match(validateSyncEvent({ ...valid(), payloadVersion: 3 }).error ?? '', /version/);
  assert.match(validateSyncEvent({ ...valid(), payloadVersion: 2 }).error ?? '', /contractVersion/);
  assert.match(
    validateSyncEvent({ ...valid(), eventType: 'auth.session.created' }).error ?? '',
    /event type/,
  );
  assert.match(
    validateSyncEvent({ ...valid(), payload: { nested: { refreshToken: 'never' } } }).error ?? '',
    /Sensitive/,
  );
  assert.match(validateSyncEvent({ ...valid(), payload: 'not-object' }).error ?? '', /JSON object/);
});

test('v2 sale contract requires immutable snapshots, payments, committed recipes and stock movements', () => {
  const payload = {
    contractVersion: 2,
    organizationId: '10000000-0000-4000-8000-000000000001',
    branchId: '10000000-0000-4000-8000-000000000002',
    deviceId: '10000000-0000-4000-8000-000000000003',
    sourceTransactionId: '10000000-0000-4000-8000-000000000004',
    finalizedAt: '2026-12-12T09:00:00.000Z',
    orderNumber: 'A-001',
    orderType: 'takeaway',
    stockLocationId: '10000000-0000-4000-8000-000000000005',
    customerId: null,
    tableId: null,
    subtotalMinor: 1000,
    discountMinor: 0,
    taxMinor: 0,
    deliveryFeeMinor: 0,
    totalMinor: 1000,
    serviceChargeMinor: 0,
    currencyCode: 'PKR',
    paymentStatus: 'paid',
    items: [
      {
        id: '10000000-0000-4000-8000-000000000006',
        productVariantId: '10000000-0000-4000-8000-000000000007',
        skuSnapshot: 'BURG-REG',
        productNameSnapshot: 'Burger',
        variantNameSnapshot: 'Regular',
        quantity: 1,
        unitPriceMinor: 1000,
        lineTotalMinor: 1000,
        discountMinor: 0,
        taxMinor: 0,
        taxRateBasisPoints: 0,
        notes: null,
        modifiers: [],
      },
    ],
    payments: [
      {
        id: '10000000-0000-4000-8000-000000000008',
        amountMinor: 1000,
        method: 'cash',
        status: 'paid',
        paidAt: '2026-12-12T09:00:00.000Z',
        tenderedMinor: 1000,
        changeMinor: 0,
      },
    ],
    recipeSnapshots: [],
    inventoryMovements: [],
    inventoryResults: [],
    invoice: {
      id: '10000000-0000-4000-8000-000000000009',
      invoiceNumber: 'INV-A-000001',
      totalMinor: 1000,
      issuedAt: '2026-12-12T09:00:00.000Z',
    },
    delivery: null,
  };
  assert.deepEqual(validateSyncPayloadContract('order.finalized', 2, payload), {
    valid: true,
    error: null,
    materializationReady: true,
  });
  const older = validateSyncPayloadContract('order.finalized', 2, {
    ...payload,
    inventoryResults: undefined,
  });
  assert.equal(older.valid, true);
  assert.equal(older.materializationReady, false);
  assert.equal(
    validateSyncPayloadContract('order.finalized', 2, { ...payload, totalMinor: 1000.5 }).valid,
    false,
  );
  assert.equal(
    validateSyncPayloadContract('order.finalized', 2, { ...payload, inventoryMovements: undefined })
      .valid,
    false,
  );
});

test('purchase and transfer contracts reject missing committed cost and dispatch dependencies', () => {
  const scope = {
    contractVersion: 2,
    organizationId: '10000000-0000-4000-8000-000000000001',
    branchId: '10000000-0000-4000-8000-000000000002',
    deviceId: '10000000-0000-4000-8000-000000000003',
    sourceTransactionId: '10000000-0000-4000-8000-000000000004',
  };
  assert.equal(
    validateSyncPayloadContract('purchase.received', 2, {
      ...scope,
      lines: [{ quantityScaled: 1 }],
    }).valid,
    false,
  );
  assert.equal(
    validateSyncPayloadContract('transfer.receipt.created', 2, {
      ...scope,
      transferId: scope.sourceTransactionId,
      lines: [],
    }).valid,
    false,
  );
});

test('sync validator rejects oversized payloads and invalid ordering metadata', () => {
  assert.match(
    validateSyncEvent({ ...valid(), payload: { data: 'x'.repeat(65 * 1024) } }).error ?? '',
    /64 KiB/,
  );
  assert.match(validateSyncEvent({ ...valid(), sequence: 0 }).error ?? '', /sequence/);
});

test('sync event families map to business permissions instead of role-name bypasses', () => {
  assert.equal(requiredEventPermission('order.finalized'), 'pos.order.finalize');
  assert.equal(requiredEventPermission('customer.create'), 'customers.create');
  assert.equal(requiredEventPermission('customer.update'), 'customers.update');
  assert.equal(requiredEventPermission('order.draft.saved'), 'pos.order.create');
  assert.equal(requiredEventPermission('recipe.version.created'), 'recipes.create');
  assert.equal(requiredEventPermission('unit_conversion.updated'), 'ingredients.update');
  assert.equal(requiredEventPermission('transfer.receipt.created'), 'transfers.receive');
  assert.equal(requiredEventPermission('purchase.received'), 'purchases.receive');
  assert.equal(requiredEventPermission('printing.kitchen.failed'), 'printing.kitchen');
  assert.equal(requiredEventPermission('unknown.domain.event'), null);
});

test('printing v2 contracts bind one item or immutable invoice and never claim physical output', () => {
  const id = '6b99c47d-7624-4a43-9aef-f8d6c53c48a4';
  const orderId = 'b222ed76-3661-4f56-8fb2-a4ee83e58c42';
  const payload = {
    contractVersion: 2,
    organizationId: id,
    branchId: id,
    deviceId: id,
    sourceTransactionId: id,
    eventId: id,
    idempotencyKey: id,
    occurredAt: '2026-12-12T12:00:00.000Z',
    printJobId: id,
    printAttemptId: null,
    printType: 'kitchen_item',
    operation: 'requested',
    attemptNumber: 0,
    previousPrintJobId: null,
    previousAttemptId: null,
    reprintReason: null,
    jobStatus: 'pending',
    attemptStatus: null,
    physicalOutputConfirmed: false,
    printerSnapshot: {
      printerId: id,
      label: 'Kitchen',
      connectionType: 'os_dialog',
      printerRole: 'kitchen',
      paperWidthMm: 80,
    },
    orderId,
    orderNumber: 'A-1',
    orderItemId: id,
    itemSnapshot: { orderItemId: id, productName: 'Burger', quantity: 2 },
    invoiceId: null,
    invoiceNumber: null,
    invoiceSnapshot: null,
    errorCode: null,
    errorDetails: null,
    actorUserId: id,
    auditId: id,
    dependencyEventIds: [],
  };
  assert.equal(validateSyncPayloadContract('printing.kitchen.queued', 2, payload).valid, true);
  assert.equal(
    validateSyncPayloadContract('printing.kitchen.queued', 2, {
      ...payload,
      itemSnapshot: { orderItemId: orderId },
    }).valid,
    false,
  );
  assert.equal(
    validateSyncPayloadContract('printing.kitchen.queued', 2, {
      ...payload,
      printerSnapshot: { ...payload.printerSnapshot, printerName: 'secret queue' },
    }).valid,
    false,
  );
  assert.deepEqual(validateSyncPayloadContract('printing.kitchen.queued', 1, { legacy: true }), {
    valid: true,
    error: null,
    materializationReady: false,
  });
});

test('provisioning envelope binds scope, row count and snapshot contents to an integrity digest', () => {
  const scope = {
    organizationId: '10000000-0000-4000-8000-000000000001',
    branchId: '10000000-0000-4000-8000-000000000002',
    deviceId: '10000000-0000-4000-8000-000000000003',
  };
  const snapshot = createProvisioningSnapshot({
    ...scope,
    snapshotId: '10000000-0000-4000-8000-000000000004',
    snapshotVersion: '2026-12-12T09:00:00.000Z',
    schemaVersion: 1,
    syncCursor: '0',
    rowCount: 2,
    data: { branches: [{ id: scope.branchId }], products: [{ id: 'p1' }] },
  });
  assert.equal(verifyProvisioningSnapshot(snapshot, scope), true);
  assert.equal(verifyProvisioningSnapshot(snapshot, { ...scope, branchId: 'other' }), false);
  assert.equal(
    verifyProvisioningSnapshot({ ...snapshot, data: { ...snapshot.data, products: [] } }, scope),
    false,
  );
  assert.equal(verifyProvisioningSnapshot({ ...snapshot, rowCount: 3 }, scope), false);
  const secretBearing = createProvisioningSnapshot({
    ...scope,
    snapshotId: '10000000-0000-4000-8000-000000000005',
    snapshotVersion: '2026-12-12T09:00:00.000Z',
    schemaVersion: 1,
    syncCursor: '0',
    rowCount: 1,
    data: { users: [{ id: 'user', passwordHash: 'must-not-be-provisioned' }] },
  });
  assert.equal(verifyProvisioningSnapshot(secretBearing, scope), false);
});

test('provisioning canonical JSON uses locale-independent key ordering for native parity', () => {
  assert.equal(canonicalJson({ a: 3, _: 2, A: 1 }), '{"A":1,"_":2,"a":3}');
});

test('provisioning chunks are bounded, ordered, individually verified and reassembled as one snapshot', () => {
  const scope = {
    organizationId: '10000000-0000-4000-8000-000000000001',
    branchId: '10000000-0000-4000-8000-000000000002',
    deviceId: '10000000-0000-4000-8000-000000000003',
  };
  const snapshot = createProvisioningSnapshot({
    ...scope,
    snapshotId: '10000000-0000-4000-8000-000000000006',
    snapshotVersion: '2026-12-13T09:00:00.000Z',
    schemaVersion: 1,
    syncCursor: '4',
    rowCount: 1,
    data: { records: [{ content: 'x'.repeat(600_000) }] },
  });
  const chunks = splitProvisioningSnapshot(snapshot);
  const manifest = {
    ...scope,
    snapshotId: snapshot.snapshotId,
    snapshotVersion: snapshot.snapshotVersion,
    snapshotDigest: snapshot.integrity.digest,
    chunkCount: chunks.length,
    totalBytes: chunks.reduce((size, chunk) => size + chunk.payload.length, 0),
  };
  assert.ok(chunks.length > 1);
  assert.equal(
    verifyProvisioningChunks(manifest, [...chunks].reverse()).snapshotId,
    snapshot.snapshotId,
  );
  assert.throws(() => verifyProvisioningChunks(manifest, chunks.slice(1)), /missing or duplicate/);
  assert.throws(
    () => verifyProvisioningChunks(manifest, [chunks[0]!, chunks[0]!, ...chunks.slice(2)]),
    /duplicated/,
  );
  assert.throws(
    () => verifyProvisioningChunks({ ...manifest, snapshotVersion: 'another-version' }, chunks),
    /another snapshot version/,
  );
  const tampered = chunks.map((chunk) => ({ ...chunk }));
  tampered[0]!.payload = Buffer.from('tampered');
  assert.throws(() => verifyProvisioningChunks(manifest, tampered), /failed integrity/);
});

test('syncRateLimitKey isolates authenticated users and devices behind the same NAT IP', () => {
  const natIp = '203.0.113.10';
  const deviceA = syncRateLimitKey({
    ip: natIp,
    auth: { org: 'org-1', sub: 'user-1', device: 'dev-a' },
  } as never);
  const deviceB = syncRateLimitKey({
    ip: natIp,
    auth: { org: 'org-1', sub: 'user-1', device: 'dev-b' },
  } as never);
  const webUser = syncRateLimitKey({
    ip: natIp,
    auth: { org: 'org-1', sub: 'user-2', device: null },
  } as never);
  const otherOrg = syncRateLimitKey({
    ip: natIp,
    auth: { org: 'org-2', sub: 'user-2', device: null },
  } as never);
  const anon = syncRateLimitKey({ ip: natIp } as never);
  const anonIpv6 = syncRateLimitKey({ ip: '2001:db8::1' } as never);

  assert.equal(new Set([deviceA, deviceB, webUser, otherOrg, anon]).size, 5);
  assert.match(deviceA, /^sync:org:org-1:device:dev-a:user:user-1$/);
  assert.match(webUser, /^sync:org:org-1:user:user-2$/);
  assert.match(anon, /^sync:ip:/);
  assert.match(anonIpv6, /^sync:ip:/);
});

test('canViewWebSyncEvent enforces domain permissions and denies unknown events', () => {
  const cashierPerms = ['pos.access', 'pos.order.create', 'printing.kitchen', 'customers.create'];
  assert.equal(canViewWebSyncEvent(cashierPerms, 'order.completed'), true);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'invoice.issued'), true);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'customer.create'), true);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'printing.kitchen.queued'), true);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'purchase.received'), false);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'supplier_payment.created'), false);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'transfer.dispatched'), false);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'inventory.adjustment'), false);
  assert.equal(canViewWebSyncEvent(cashierPerms, 'unknown.future.event'), false);

  const inventoryPerms = ['inventory.view', 'inventory.transfer.receive'];
  assert.equal(canViewWebSyncEvent(inventoryPerms, 'inventory.adjustment'), true);
  assert.equal(canViewWebSyncEvent(inventoryPerms, 'transfer.dispatched'), true);
  assert.equal(canViewWebSyncEvent(inventoryPerms, 'order.completed'), false);
  assert.equal(canViewWebSyncEvent(inventoryPerms, 'purchase.received'), false);

  assert.deepEqual(permittedWebSyncEventTypes([]), []);
  assert.ok(permittedWebSyncEventTypes(['purchases.view']).includes('purchase.received'));
  assert.ok(!permittedWebSyncEventTypes(['purchases.view']).includes('order.completed'));
});

test('cron recovery secret check fails closed and retry eligibility honors backoff and caps', () => {
  const strong = 's'.repeat(32);
  assert.equal(isAuthorizedCronSecret(strong, undefined), false);
  assert.equal(isAuthorizedCronSecret('short', 'short'), false);
  assert.equal(isAuthorizedCronSecret('wrong'.padEnd(32, 'x'), strong), false);
  assert.equal(isAuthorizedCronSecret(strong, strong), true);
  assert.equal(extractCronSecretHeader({ authorization: `Bearer ${strong}` }), strong);
  assert.equal(
    extractCronSecretHeader({ 'x-sync-cron-secret': strong, authorization: 'Bearer ignored' }),
    strong,
  );

  assert.equal(retryBackoffMs(1), 30_000);
  assert.equal(retryBackoffMs(2), 60_000);
  assert.equal(retryBackoffMs(20), 3_600_000);
  assert.equal(clampCronBatchSize(undefined), 20);
  assert.equal(clampCronBatchSize(50), 50);
  assert.throws(() => clampCronBatchSize(0), RangeError);
  assert.throws(() => clampCronBatchSize(51), RangeError);

  const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const old = new Date(nowMs - 120_000);
  const recent = new Date(nowMs - 5_000);
  assert.equal(
    isRetryEligible({ status: 'received', attempt_count: 0, updated_at: recent }, nowMs),
    true,
  );
  assert.equal(
    isRetryEligible({ status: 'pending_application', attempt_count: 1, updated_at: recent }, nowMs),
    true,
  );
  assert.equal(
    isRetryEligible({ status: 'retryable_failure', attempt_count: 1, updated_at: recent }, nowMs),
    false,
  );
  assert.equal(
    isRetryEligible({ status: 'retryable_failure', attempt_count: 1, updated_at: old }, nowMs),
    true,
  );
  assert.equal(
    isRetryEligible(
      { status: 'retryable_failure', attempt_count: MAX_CRON_ATTEMPTS, updated_at: old },
      nowMs,
    ),
    false,
  );
  assert.equal(
    isRetryEligible(
      {
        status: 'received',
        attempt_count: 0,
        updated_at: old,
        claimed_at: new Date(nowMs - 10_000),
      },
      nowMs,
    ),
    false,
  );
  assert.equal(
    isRetryEligible(
      {
        status: 'received',
        attempt_count: 0,
        updated_at: old,
        claimed_at: new Date(nowMs - (STALE_CLAIM_SECONDS + 10) * 1000),
      },
      nowMs,
    ),
    true,
  );
  assert.equal(
    isRetryEligible({ status: 'permanently_failed', attempt_count: 1, updated_at: old }, nowMs),
    false,
  );
  assert.equal(
    isRetryEligible({ status: 'conflict', attempt_count: 1, updated_at: old }, nowMs),
    false,
  );
  assert.equal(
    isRetryEligible({ status: 'applied', attempt_count: 1, updated_at: old }, nowMs),
    false,
  );
});
