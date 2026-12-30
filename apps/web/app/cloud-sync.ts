export const DEFAULT_WEB_SYNC_POLL_MS = 8_000;

export function clampWebSyncPollMs(raw: unknown, fallback = DEFAULT_WEB_SYNC_POLL_MS): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(60_000, Math.max(5_000, Math.round(parsed)));
}

export interface WebSyncChangeEvent {
  cloudSequence: number;
  id: string;
  eventType: string;
  aggregateType: string | null;
  aggregateId: string | null;
  branchId: string | null;
  source: 'device' | 'web';
  occurredAt: string;
  actorUserId?: string | null;
  actorName?: string | null;
  orderNumber?: string | null;
}

export interface RemoteCompletionNotice {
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
  events: WebSyncChangeEvent[] | undefined,
  seenKeys: Set<string>,
): RemoteCompletionNotice[] {
  if (!Array.isArray(events) || !events.length) return [];
  const fresh: RemoteCompletionNotice[] = [];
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

export interface WebSyncChangeResponse {
  cursor: number;
  latestCursor: number;
  events: WebSyncChangeEvent[];
  domains: string[];
  hasMore: boolean;
  latestOccurredAt: string | null;
  serverTime: string;
}

export interface WebSyncStatus {
  online: boolean;
  syncing: boolean;
  cursor: number;
  latestCursor: number;
  pendingChanges: number;
  pendingMaterialization: number;
  conflictCount: number;
  failedEventCount: number;
  lastSyncAt: string | null;
  error: string | null;
}

export function shouldPollWebSync(state: {
  workspaceActive: boolean;
  online: boolean;
  visible: boolean;
  inFlight: boolean;
  authStopped: boolean;
}): boolean {
  return (
    state.workspaceActive && state.online && state.visible && !state.inFlight && !state.authStopped
  );
}

export function nextWebSyncCursor(
  currentCursor: number,
  response: Pick<WebSyncChangeResponse, 'cursor' | 'latestCursor' | 'events'>,
): { cursor: number; changed: boolean; pendingChanges: number } {
  const safeCurrent = Number.isSafeInteger(currentCursor) && currentCursor >= 0 ? currentCursor : 0;
  const serverCursor =
    Number.isSafeInteger(response.cursor) && response.cursor >= safeCurrent
      ? response.cursor
      : safeCurrent;
  const latest =
    Number.isSafeInteger(response.latestCursor) && response.latestCursor >= serverCursor
      ? response.latestCursor
      : serverCursor;
  const changed =
    Array.isArray(response.events) && response.events.length > 0 && serverCursor > safeCurrent;
  return {
    cursor: serverCursor,
    changed,
    pendingChanges: Math.max(0, latest - serverCursor),
  };
}

export function sanitizeWebSyncError(message: string): string {
  return (
    message
      .replace(/(password|token|secret|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
      .trim()
      .slice(0, 240) || 'Synchronization failed. Please retry.'
  );
}
