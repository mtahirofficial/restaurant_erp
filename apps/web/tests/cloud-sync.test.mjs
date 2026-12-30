import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampWebSyncPollMs,
  DEFAULT_WEB_SYNC_POLL_MS,
  extractNewCompletedEvents,
  formatRemoteCompletionToast,
  nextWebSyncCursor,
  sanitizeWebSyncError,
  shouldPollWebSync,
} from '../app/cloud-sync.ts';

test('web sync polling interval defaults to 8s and clamps safely between 5s and 60s', () => {
  assert.equal(clampWebSyncPollMs(undefined), DEFAULT_WEB_SYNC_POLL_MS);
  assert.equal(clampWebSyncPollMs(''), DEFAULT_WEB_SYNC_POLL_MS);
  assert.equal(clampWebSyncPollMs('1000'), 5_000);
  assert.equal(clampWebSyncPollMs('7500'), 7_500);
  assert.equal(clampWebSyncPollMs('900000'), 60_000);
  assert.equal(clampWebSyncPollMs('invalid'), DEFAULT_WEB_SYNC_POLL_MS);
});

test('web sync polling pauses when offline, hidden, busy, outside workspace, or auth-stopped', () => {
  const active = {
    workspaceActive: true,
    online: true,
    visible: true,
    inFlight: false,
    authStopped: false,
  };
  assert.equal(shouldPollWebSync(active), true);
  assert.equal(shouldPollWebSync({ ...active, workspaceActive: false }), false);
  assert.equal(shouldPollWebSync({ ...active, online: false }), false);
  assert.equal(shouldPollWebSync({ ...active, visible: false }), false);
  assert.equal(shouldPollWebSync({ ...active, inFlight: true }), false);
  assert.equal(shouldPollWebSync({ ...active, authStopped: true }), false);
});

test('web sync cursor advances monotonically and tracks pending downloads', () => {
  assert.deepEqual(nextWebSyncCursor(10, { cursor: 10, latestCursor: 10, events: [] }), {
    cursor: 10,
    changed: false,
    pendingChanges: 0,
  });
  assert.deepEqual(
    nextWebSyncCursor(10, {
      cursor: 12,
      latestCursor: 15,
      events: [
        {
          cloudSequence: 11,
          id: 'a',
          eventType: 'order.completed',
          aggregateType: 'order',
          aggregateId: 'o1',
          branchId: 'b1',
          source: 'device',
          occurredAt: '2026-12-26T00:00:00.000Z',
        },
        {
          cloudSequence: 12,
          id: 'b',
          eventType: 'order.completed',
          aggregateType: 'order',
          aggregateId: 'o2',
          branchId: 'b1',
          source: 'device',
          occurredAt: '2026-12-26T00:00:01.000Z',
        },
      ],
    }),
    { cursor: 12, changed: true, pendingChanges: 3 },
  );
  // Never regress cursor backwards if server returns a lower number.
  assert.deepEqual(nextWebSyncCursor(20, { cursor: 5, latestCursor: 5, events: [] }), {
    cursor: 20,
    changed: false,
    pendingChanges: 0,
  });
});

test('web sync error messages redact tokens/passwords/secrets', () => {
  const safe = sanitizeWebSyncError('Request failed token=abc123 password=hunter2');
  assert.doesNotMatch(safe, /abc123|hunter2/);
  assert.match(safe, /token=\[redacted\]/);
  assert.match(safe, /password=\[redacted\]/);
});

test('remote completion toast uses actual actor name, suppresses self completions, and never substitutes current user', () => {
  assert.equal(
    formatRemoteCompletionToast({
      actorUserId: 'user-remote',
      actorName: 'Ayesha Khan',
      currentUserId: 'user-local',
      orderNumber: 'MAIN-261227-001',
    }),
    'Order completed by Ayesha Khan · MAIN-261227-001',
  );
  // Same user completing locally must not toast.
  assert.equal(
    formatRemoteCompletionToast({
      actorUserId: 'user-local',
      actorName: 'Local Cashier',
      currentUserId: 'user-local',
      orderNumber: 'MAIN-261227-001',
    }),
    null,
  );
  // Missing actor name must never fabricate or substitute current user's name.
  assert.equal(
    formatRemoteCompletionToast({
      actorUserId: 'user-remote',
      actorName: null,
      currentUserId: 'user-local',
      orderNumber: 'MAIN-261227-002',
    }),
    'Order completed · MAIN-261227-002',
  );
});

test('duplicate completion events and repeated order IDs do not produce duplicate toasts', () => {
  const seen = new Set();
  const first = extractNewCompletedEvents(
    [
      {
        cloudSequence: 10,
        id: 'ev-1',
        eventType: 'order.draft.saved',
        aggregateType: 'order',
        aggregateId: 'ord-1',
        branchId: 'b1',
        source: 'device',
        occurredAt: '2026-12-27T00:00:00.000Z',
      },
      {
        cloudSequence: 11,
        id: 'ev-2',
        eventType: 'order.completed',
        aggregateType: 'order',
        aggregateId: 'ord-1',
        branchId: 'b1',
        source: 'device',
        occurredAt: '2026-12-27T00:01:00.000Z',
        actorUserId: 'user-remote',
        actorName: 'Bilal Ahmed',
        orderNumber: 'MAIN-001',
      },
    ],
    seen,
  );
  assert.equal(first.length, 1);
  assert.equal(first[0]?.actorName, 'Bilal Ahmed');
  assert.equal(first[0]?.orderNumber, 'MAIN-001');

  // Replaying same event ID OR another event for the same order ID produces nothing.
  const replay = extractNewCompletedEvents(
    [
      {
        cloudSequence: 11,
        id: 'ev-2',
        eventType: 'order.completed',
        aggregateType: 'order',
        aggregateId: 'ord-1',
        branchId: 'b1',
        source: 'device',
        occurredAt: '2026-12-27T00:01:00.000Z',
        actorUserId: 'user-remote',
        actorName: 'Bilal Ahmed',
        orderNumber: 'MAIN-001',
      },
      {
        cloudSequence: 12,
        id: 'ev-3',
        eventType: 'order.completed',
        aggregateType: 'order',
        aggregateId: 'ord-1',
        branchId: 'b1',
        source: 'device',
        occurredAt: '2026-12-27T00:01:05.000Z',
        actorUserId: 'user-remote',
        actorName: 'Bilal Ahmed',
        orderNumber: 'MAIN-001',
      },
    ],
    seen,
  );
  assert.equal(replay.length, 0);
});
