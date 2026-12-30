import { invoke } from '@tauri-apps/api/core';
import {
  closeLocalDatabaseForProvisioning,
  initializeLocalDatabase,
  resumeLocalDatabaseAfterProvisioning,
} from './database';
import { getPairedDeviceId } from './device-config';

const apiUrl = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
interface SnapshotManifest {
  snapshotId: string;
  snapshotVersion: string;
  schemaVersion: number;
  organizationId: string;
  branchId: string;
  deviceId: string;
  syncCursor: string;
  snapshotDigest: string;
  chunkCount: number;
  totalBytes: number;
  expiresAt: string;
}
interface SnapshotChunk extends Omit<SnapshotManifest, 'snapshotDigest' | 'expiresAt'> {
  expiresAt: string;
  snapshotDigest: string;
  sequence: number;
  chunkDigest: string;
  byteLength: number;
  payloadBase64: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    // Keep this byte-for-byte compatible with API and native Rust canonical JSON.
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

async function digest(bytes: Uint8Array) {
  const input = new Uint8Array(bytes.byteLength);
  input.set(bytes);
  const value = await crypto.subtle.digest('SHA-256', input.buffer);
  return [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function requestJson<T>(url: string, accessToken: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${accessToken}`);
  const response = await fetch(url, { ...init, headers, credentials: 'include' });
  const body = (await response.json().catch(() => null)) as
    T | { error?: { message?: string } } | null;
  if (!response.ok)
    throw new Error(
      (body as { error?: { message?: string } } | null)?.error?.message ??
        `Provisioning request failed (${response.status}).`,
    );
  return body as T;
}

function base64Bytes(value: string) {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function collectSnapshot(
  manifest: SnapshotManifest,
  accessToken: string,
): Promise<Record<string, unknown>> {
  if (
    !Number.isFinite(Date.parse(manifest.expiresAt)) ||
    Date.parse(manifest.expiresAt) <= Date.now()
  )
    throw new Error('Provisioning snapshot manifest has expired. Request a new snapshot.');
  if (
    manifest.chunkCount < 1 ||
    manifest.chunkCount > 512 ||
    manifest.totalBytes < 1 ||
    manifest.totalBytes > 64 * 1024 * 1024
  )
    throw new Error('Snapshot manifest exceeds the supported transfer limits.');
  const chunks: Uint8Array[] = [];
  const seen = new Set<number>();
  let receivedBytes = 0;
  for (let sequence = 0; sequence < manifest.chunkCount; sequence++) {
    const chunk = await requestJson<SnapshotChunk>(
      `${apiUrl}/api/sync/provisioning/snapshot/${encodeURIComponent(manifest.snapshotId)}/chunks/${sequence}`,
      accessToken,
      { method: 'GET' },
    );
    if (
      chunk.snapshotId !== manifest.snapshotId ||
      chunk.snapshotVersion !== manifest.snapshotVersion ||
      chunk.schemaVersion !== manifest.schemaVersion ||
      chunk.organizationId !== manifest.organizationId ||
      chunk.branchId !== manifest.branchId ||
      chunk.deviceId !== manifest.deviceId ||
      chunk.syncCursor !== manifest.syncCursor ||
      chunk.snapshotDigest !== manifest.snapshotDigest ||
      chunk.chunkCount !== manifest.chunkCount ||
      chunk.totalBytes !== manifest.totalBytes ||
      chunk.expiresAt !== manifest.expiresAt ||
      Date.parse(chunk.expiresAt) <= Date.now() ||
      chunk.sequence !== sequence ||
      seen.has(chunk.sequence)
    )
      throw new Error('Provisioning chunks are mixed, missing, duplicated or out of order.');
    const bytes = base64Bytes(chunk.payloadBase64);
    if (bytes.byteLength !== chunk.byteLength || (await digest(bytes)) !== chunk.chunkDigest)
      throw new Error(`Provisioning chunk ${sequence} failed its integrity check.`);
    seen.add(sequence);
    chunks.push(bytes);
    receivedBytes += bytes.byteLength;
  }
  if (seen.size !== manifest.chunkCount || receivedBytes !== manifest.totalBytes)
    throw new Error('Provisioning snapshot is incomplete.');
  const serialized = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    serialized.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(serialized);
  const snapshot = JSON.parse(text) as Record<string, unknown>;
  const integrity = snapshot.integrity as { algorithm?: string; digest?: string } | undefined;
  const body = { ...snapshot };
  delete body.integrity;
  if (
    integrity?.algorithm !== 'sha256' ||
    integrity.digest !== manifest.snapshotDigest ||
    (await digest(new TextEncoder().encode(canonicalJson(body)))) !== manifest.snapshotDigest
  )
    throw new Error('The complete provisioning snapshot failed its SHA-256 verification.');
  if (
    snapshot.snapshotId !== manifest.snapshotId ||
    snapshot.snapshotVersion !== manifest.snapshotVersion ||
    snapshot.organizationId !== manifest.organizationId ||
    snapshot.branchId !== manifest.branchId ||
    snapshot.deviceId !== manifest.deviceId
  )
    throw new Error('Provisioning snapshot identity does not match its manifest.');
  return snapshot;
}

export async function provisionLocalDevice(input: {
  organizationId: string;
  branchId: string;
  csrfToken: string;
  accessToken: string;
  mode: 'fresh' | 'replacement';
}) {
  const deviceId = getPairedDeviceId();
  if (!navigator.onLine) throw new Error('Connect this device to the ERP API to provision it.');
  if (!deviceId) throw new Error('Pair this POS device before provisioning.');
  const manifest = await requestJson<SnapshotManifest>(
    `${apiUrl}/api/sync/provisioning/snapshot`,
    input.accessToken,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': input.csrfToken },
      body: JSON.stringify({}),
    },
  );
  if (
    manifest.organizationId !== input.organizationId ||
    manifest.branchId !== input.branchId ||
    manifest.deviceId !== deviceId
  )
    throw new Error('The API returned a snapshot outside this authenticated device scope.');
  const snapshot = await collectSnapshot(manifest, input.accessToken);
  await initializeLocalDatabase();
  await closeLocalDatabaseForProvisioning();
  try {
    const result = await invoke<string>('install_provisioning_snapshot', {
      snapshot,
      organizationId: input.organizationId,
      branchId: input.branchId,
      deviceId,
      mode: input.mode,
    });
    return result;
  } finally {
    resumeLocalDatabaseAfterProvisioning();
    await initializeLocalDatabase();
  }
}

/**
 * Automatically installs the initial cloud snapshot on a fresh, unprovisioned Desktop POS.
 * Never overwrites an already-provisioned database or a database containing local orders/outbox data.
 */
export async function ensureDeviceProvisioned(input: {
  organizationId: string;
  branchId: string;
  csrfToken: string;
  accessToken: string;
}): Promise<'already_installed' | 'installed' | 'skipped'> {
  const deviceId = getPairedDeviceId();
  if (!navigator.onLine || !deviceId || !input.branchId || !input.accessToken || !input.csrfToken) {
    return 'skipped';
  }
  const db = await initializeLocalDatabase();
  const existing = await db.select<{ count: number }[]>(
    `SELECT COUNT(*) count FROM provisioning_state
     WHERE organization_id=? AND branch_id=? AND device_id=? AND install_status='installed'`,
    [input.organizationId, input.branchId, deviceId],
  );
  if (Number(existing[0]?.count ?? 0) > 0) return 'already_installed';

  const [orders, outbox, otherState] = await Promise.all([
    db.select<{ count: number }[]>('SELECT COUNT(*) count FROM orders'),
    db.select<{ count: number }[]>('SELECT COUNT(*) count FROM sync_outbox'),
    db.select<{ count: number }[]>('SELECT COUNT(*) count FROM provisioning_state'),
  ]);
  if (
    Number(otherState[0]?.count ?? 0) > 0 ||
    Number(orders[0]?.count ?? 0) > 0 ||
    Number(outbox[0]?.count ?? 0) > 0
  ) {
    throw new Error(
      'Local database contains unprovisioned or different-device data; automatic provisioning was stopped to protect local records.',
    );
  }
  await provisionLocalDevice({ ...input, mode: 'fresh' });
  return 'installed';
}
