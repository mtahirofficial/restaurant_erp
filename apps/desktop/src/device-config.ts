export const PAIRED_DEVICE_STORAGE_KEY = 'restaurant_pos_paired_device_id';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidDeviceId(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

function readEnvFallbackDeviceId(): string {
  const raw =
    typeof import.meta.env?.VITE_POS_DEVICE_ID === 'string'
      ? import.meta.env.VITE_POS_DEVICE_ID.trim()
      : '';
  return raw;
}

export function getPairedDeviceId(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(PAIRED_DEVICE_STORAGE_KEY)?.trim() ?? '';
      if (stored && isValidDeviceId(stored)) return stored.toLowerCase();
    }
  } catch {
    // Ignore storage access errors and fall back to build configuration if present.
  }
  return readEnvFallbackDeviceId();
}

export function setPairedDeviceId(deviceId: string): string {
  const normalized = deviceId.trim().toLowerCase();
  if (!isValidDeviceId(normalized)) {
    throw new Error('Enter a valid registered Device ID (UUID format).');
  }
  window.localStorage.setItem(PAIRED_DEVICE_STORAGE_KEY, normalized);
  return normalized;
}

export function clearPairedDeviceId(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(PAIRED_DEVICE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
}

export function shortDeviceLabel(deviceId: string): string {
  const normalized = deviceId.trim();
  return normalized.length >= 8 ? normalized.slice(0, 8).toUpperCase() : normalized.toUpperCase();
}
