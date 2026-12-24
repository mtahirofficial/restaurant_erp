import { createHash } from 'node:crypto';

export const PROVISIONING_SCHEMA_VERSION = 1;
export const PROVISIONING_MAX_ROWS_PER_COLLECTION = 5_000;
export const PROVISIONING_MAX_BYTES = 64 * 1024 * 1024;
export const PROVISIONING_CHUNK_BYTES = 256 * 1024;

export interface ProvisioningChunkBytes {
  sequence: number;
  digest: string;
  payload: Buffer;
}

export interface ProvisioningSnapshot {
  snapshotId: string;
  snapshotVersion: string;
  schemaVersion: number;
  organizationId: string;
  branchId: string;
  deviceId: string;
  syncCursor: string;
  rowCount: number;
  integrity: { algorithm: 'sha256'; digest: string };
  data: Record<string, unknown[]>;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      // Match Rust's Unicode scalar lexicographic ordering exactly. localeCompare
      // is locale-dependent and can produce a different signed snapshot digest.
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function includesSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(includesSecret);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(
    ([key, child]) =>
      /(password|token|secret|authorization|cookie|credential|private.?key|refresh)/i.test(key) ||
      (key === 'address' &&
        typeof child === 'string' &&
        /(?:[a-z][\w+.-]*:\/\/[^/@:\s]+:[^/@\s]+@)|(?:password|token|secret|api[_-]?key)=/i.test(
          child,
        )) ||
      includesSecret(child),
  );
}

function snapshotBody(snapshot: Omit<ProvisioningSnapshot, 'integrity'>) {
  return {
    snapshotVersion: snapshot.snapshotVersion,
    snapshotId: snapshot.snapshotId,
    schemaVersion: snapshot.schemaVersion,
    organizationId: snapshot.organizationId,
    branchId: snapshot.branchId,
    deviceId: snapshot.deviceId,
    syncCursor: snapshot.syncCursor,
    rowCount: snapshot.rowCount,
    data: snapshot.data,
  };
}

export function createProvisioningSnapshot(
  input: Omit<ProvisioningSnapshot, 'integrity'>,
): ProvisioningSnapshot {
  const normalize = (value: unknown): unknown => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [
          key,
          normalize(child),
        ]),
      );
    return value;
  };
  const body = snapshotBody({
    ...input,
    data: normalize(input.data) as Record<string, unknown[]>,
  });
  const encoded = canonicalJson(body);
  if (Buffer.byteLength(encoded, 'utf8') > PROVISIONING_MAX_BYTES)
    throw new RangeError('Provisioning snapshot exceeds the 64 MiB transfer limit');
  return {
    ...body,
    integrity: {
      algorithm: 'sha256',
      digest: createHash('sha256').update(encoded).digest('hex'),
    },
  };
}

export function splitProvisioningSnapshot(
  snapshot: ProvisioningSnapshot,
): ProvisioningChunkBytes[] {
  const bytes = Buffer.from(canonicalJson(snapshot), 'utf8');
  if (bytes.length > PROVISIONING_MAX_BYTES)
    throw new RangeError('Provisioning snapshot exceeds the 64 MiB transfer limit');
  const chunks: ProvisioningChunkBytes[] = [];
  for (let offset = 0; offset < bytes.length; offset += PROVISIONING_CHUNK_BYTES) {
    const payload = bytes.subarray(offset, offset + PROVISIONING_CHUNK_BYTES);
    chunks.push({
      sequence: chunks.length,
      digest: createHash('sha256').update(payload).digest('hex'),
      payload,
    });
  }
  return chunks;
}

export function verifyProvisioningChunks(
  input: {
    snapshotId: string;
    snapshotVersion: string;
    organizationId: string;
    branchId: string;
    deviceId: string;
    snapshotDigest: string;
    chunkCount: number;
    totalBytes: number;
  },
  chunks: ProvisioningChunkBytes[],
): ProvisioningSnapshot {
  if (
    !Number.isSafeInteger(input.chunkCount) ||
    input.chunkCount < 1 ||
    chunks.length !== input.chunkCount
  )
    throw new Error('Provisioning snapshot has missing or duplicate chunks');
  const ordered = [...chunks].sort((a, b) => a.sequence - b.sequence);
  const seen = new Set<number>();
  for (let i = 0; i < ordered.length; i++) {
    const chunk = ordered[i]!;
    if (chunk.sequence !== i || seen.has(chunk.sequence))
      throw new Error('Provisioning chunk sequence is missing or duplicated');
    seen.add(chunk.sequence);
    if (createHash('sha256').update(chunk.payload).digest('hex') !== chunk.digest)
      throw new Error(`Provisioning chunk ${i} failed integrity verification`);
  }
  const bytes = Buffer.concat(ordered.map((chunk) => chunk.payload));
  if (bytes.length !== input.totalBytes || bytes.length > PROVISIONING_MAX_BYTES)
    throw new Error('Provisioning snapshot byte count is incomplete or exceeds its limit');
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('Provisioning snapshot chunks do not contain valid JSON');
  }
  if (!verifyProvisioningSnapshot(snapshot, input))
    throw new Error('Reassembled provisioning snapshot failed scope or final integrity validation');
  const value = snapshot as ProvisioningSnapshot;
  if (
    value.snapshotId !== input.snapshotId ||
    value.snapshotVersion !== input.snapshotVersion ||
    value.integrity.digest !== input.snapshotDigest
  )
    throw new Error('Provisioning chunks belong to another snapshot version');
  return value;
}

export function verifyProvisioningSnapshot(
  value: unknown,
  expected: { organizationId: string; branchId: string; deviceId: string },
): value is ProvisioningSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Partial<ProvisioningSnapshot>;
  if (
    snapshot.schemaVersion !== PROVISIONING_SCHEMA_VERSION ||
    !snapshot.snapshotId ||
    !snapshot.snapshotVersion ||
    snapshot.organizationId !== expected.organizationId ||
    snapshot.branchId !== expected.branchId ||
    snapshot.deviceId !== expected.deviceId ||
    !snapshot.syncCursor ||
    !Number.isSafeInteger(snapshot.rowCount) ||
    !snapshot.integrity ||
    snapshot.integrity.algorithm !== 'sha256' ||
    !/^[a-f\d]{64}$/.test(snapshot.integrity.digest ?? '') ||
    !snapshot.data ||
    typeof snapshot.data !== 'object' ||
    Array.isArray(snapshot.data)
  )
    return false;
  const data = snapshot.data as Record<string, unknown>;
  if (Object.values(data).some((rows) => !Array.isArray(rows)) || includesSecret(data))
    return false;
  const rowCount = Object.values(data).reduce<number>(
    (sum, rows) => sum + (rows as unknown[]).length,
    0,
  );
  if (rowCount !== snapshot.rowCount) return false;
  const { integrity, ...body } = snapshot as ProvisioningSnapshot;
  const expectedDigest = createHash('sha256')
    .update(canonicalJson(snapshotBody(body)))
    .digest('hex');
  const a = Buffer.from(expectedDigest, 'hex');
  const b = Buffer.from(integrity.digest, 'hex');
  return a.length === b.length && a.equals(b);
}
