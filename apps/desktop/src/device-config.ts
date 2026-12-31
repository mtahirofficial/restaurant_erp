export const PAIRED_DEVICE_STORAGE_KEY = 'restaurant_pos_paired_device_id';
export const PAIRING_STATE_STORAGE_KEY = 'restaurant_pos_device_pairing_state';
export const PAIRING_TOKEN_STORAGE_KEY = 'restaurant_pos_device_pairing_token';
export const PAIRING_ORG_CODE_STORAGE_KEY = 'restaurant_pos_device_pairing_org_code';
export const PAIRING_NAME_STORAGE_KEY = 'restaurant_pos_device_pairing_name';
export const PAIRING_REJECT_REASON_STORAGE_KEY = 'restaurant_pos_device_pairing_reject_reason';

export type DevicePairingState = 'unpaired' | 'pending' | 'approved' | 'rejected';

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

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Returns the persistent UUID for this Desktop installation, generating one automatically
 * on first launch. Staff never have to type or manage a Device ID manually.
 */
export function getOrCreateDeviceId(): string {
  const store = storage();
  const stored = store?.getItem(PAIRED_DEVICE_STORAGE_KEY)?.trim() ?? '';
  if (stored && isValidDeviceId(stored)) return stored.toLowerCase();
  const envFallback = readEnvFallbackDeviceId();
  if (envFallback && isValidDeviceId(envFallback)) return envFallback.toLowerCase();
  const generated = crypto.randomUUID().toLowerCase();
  store?.setItem(PAIRED_DEVICE_STORAGE_KEY, generated);
  if (!store?.getItem(PAIRING_STATE_STORAGE_KEY)) {
    store?.setItem(PAIRING_STATE_STORAGE_KEY, 'unpaired');
  }
  return generated;
}

/**
 * Determines whether this terminal is already approved (including legacy paired terminals
 * that predate the approval workflow), waiting for Owner approval, rejected, or unpaired.
 */
export function getDevicePairingState(): DevicePairingState {
  const store = storage();
  const explicit = store?.getItem(PAIRING_STATE_STORAGE_KEY)?.trim();
  if (
    explicit === 'unpaired' ||
    explicit === 'pending' ||
    explicit === 'approved' ||
    explicit === 'rejected'
  ) {
    return explicit;
  }
  const storedId = store?.getItem(PAIRED_DEVICE_STORAGE_KEY)?.trim() ?? '';
  const envFallback = readEnvFallbackDeviceId();
  // Preserve backward compatibility for already-paired devices (no re-pairing required).
  if ((storedId && isValidDeviceId(storedId)) || (envFallback && isValidDeviceId(envFallback))) {
    return 'approved';
  }
  return 'unpaired';
}

export function getPairedDeviceId(): string {
  if (getDevicePairingState() !== 'approved') return '';
  const store = storage();
  const stored = store?.getItem(PAIRED_DEVICE_STORAGE_KEY)?.trim() ?? '';
  if (stored && isValidDeviceId(stored)) return stored.toLowerCase();
  return readEnvFallbackDeviceId();
}

export function setPairedDeviceId(deviceId: string): string {
  const normalized = deviceId.trim().toLowerCase();
  if (!isValidDeviceId(normalized)) {
    throw new Error('Enter a valid registered Device ID (UUID format).');
  }
  const store = storage();
  store?.setItem(PAIRED_DEVICE_STORAGE_KEY, normalized);
  store?.setItem(PAIRING_STATE_STORAGE_KEY, 'approved');
  store?.removeItem(PAIRING_TOKEN_STORAGE_KEY);
  store?.removeItem(PAIRING_REJECT_REASON_STORAGE_KEY);
  return normalized;
}

export function savePendingPairing(input: {
  deviceId: string;
  organizationCode: string;
  deviceName: string;
  requestToken?: string | undefined;
  status: 'pending' | 'approved' | 'rejected';
  rejectionReason?: string | null | undefined;
}): void {
  const store = storage();
  if (!store) return;
  store.setItem(PAIRED_DEVICE_STORAGE_KEY, input.deviceId.trim().toLowerCase());
  store.setItem(PAIRING_STATE_STORAGE_KEY, input.status);
  store.setItem(PAIRING_ORG_CODE_STORAGE_KEY, input.organizationCode.trim());
  store.setItem(PAIRING_NAME_STORAGE_KEY, input.deviceName.trim());
  if (input.status === 'approved') {
    store.removeItem(PAIRING_TOKEN_STORAGE_KEY);
    store.removeItem(PAIRING_REJECT_REASON_STORAGE_KEY);
  } else if (input.requestToken) {
    store.setItem(PAIRING_TOKEN_STORAGE_KEY, input.requestToken);
  }
  if (input.status === 'rejected' && input.rejectionReason) {
    store.setItem(PAIRING_REJECT_REASON_STORAGE_KEY, input.rejectionReason);
  } else if (input.status !== 'rejected') {
    store.removeItem(PAIRING_REJECT_REASON_STORAGE_KEY);
  }
}

export function getPairingMetadata() {
  const store = storage();
  return {
    deviceId: getOrCreateDeviceId(),
    state: getDevicePairingState(),
    requestToken: store?.getItem(PAIRING_TOKEN_STORAGE_KEY) ?? '',
    organizationCode: store?.getItem(PAIRING_ORG_CODE_STORAGE_KEY) ?? '',
    deviceName: store?.getItem(PAIRING_NAME_STORAGE_KEY) ?? '',
    rejectionReason: store?.getItem(PAIRING_REJECT_REASON_STORAGE_KEY) ?? '',
  };
}

export function resetPairingToUnpaired(): void {
  const store = storage();
  if (!store) return;
  // Keep the auto-generated UUID stable so Owner requests reference the same terminal.
  store.setItem(PAIRING_STATE_STORAGE_KEY, 'unpaired');
  store.removeItem(PAIRING_TOKEN_STORAGE_KEY);
  store.removeItem(PAIRING_REJECT_REASON_STORAGE_KEY);
}

export function clearPairedDeviceId(): void {
  const store = storage();
  store?.removeItem(PAIRED_DEVICE_STORAGE_KEY);
  store?.removeItem(PAIRING_STATE_STORAGE_KEY);
  store?.removeItem(PAIRING_TOKEN_STORAGE_KEY);
  store?.removeItem(PAIRING_ORG_CODE_STORAGE_KEY);
  store?.removeItem(PAIRING_NAME_STORAGE_KEY);
  store?.removeItem(PAIRING_REJECT_REASON_STORAGE_KEY);
}

export function shortDeviceLabel(deviceId: string): string {
  const normalized = deviceId.trim();
  return normalized.length >= 8 ? normalized.slice(0, 8).toUpperCase() : normalized.toUpperCase();
}
