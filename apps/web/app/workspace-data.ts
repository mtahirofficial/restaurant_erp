export type WorkspaceRow = Record<string, unknown>;

export class WorkspaceRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function csrfToken() {
  return decodeURIComponent(
    document.cookie
      .split('; ')
      .find((value) => value.startsWith('csrf_token='))
      ?.split('=')
      .slice(1)
      .join('=') ?? '',
  );
}

export async function workspaceRequest(path: string, method = 'GET', body?: unknown) {
  const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
  const response = await fetch(`${api}/api/${path}`, {
    method,
    credentials: 'include',
    headers: {
      ...(method !== 'GET' ? { 'x-csrf-token': csrfToken() } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return {};
  const result = await response.json();
  if (!response.ok)
    throw new WorkspaceRequestError(
      result.error?.message ?? 'Request failed.',
      response.status,
      result.error?.code,
    );
  return result;
}

export function parseMinorUnits(value: string) {
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(value))
    throw new Error('Enter a valid amount with up to two decimal places.');
  const [whole = '0', fraction = ''] = value.split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}

export function formatMinor(value: unknown, currency: string) {
  const amount = BigInt(String(value ?? 0));
  const absolute = amount < 0n ? -amount : amount;
  return `${currency} ${amount < 0n ? '−' : ''}${(absolute / 100n).toLocaleString()}.${String(absolute % 100n).padStart(2, '0')}`;
}
