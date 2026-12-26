const AUTH_ROUTES = ['/login', '/forgot-password', '/reset-password'];

export type AuthFailureReason = 'required' | 'expired';

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates an in-app relative return URL so login redirects cannot become open redirects or loops. */
export function safeReturnPath(
  candidate: string | null | undefined,
  fallback = '/dashboard',
): string {
  if (typeof candidate !== 'string') return fallback;
  const trimmed = candidate.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasControlCharacter(trimmed)
  ) {
    return fallback;
  }
  const pathname = trimmed.split(/[?#]/, 1)[0]?.replace(/\/+$/, '') || '/';
  if (AUTH_ROUTES.includes(pathname)) return fallback;
  return trimmed;
}

export function buildLoginUrl(destination?: string | null, reason?: AuthFailureReason): string {
  const params = new URLSearchParams();
  const next = safeReturnPath(destination, '');
  if (next) params.set('next', next);
  if (reason === 'expired' || reason === 'required') params.set('reason', reason);
  const query = params.toString();
  return query ? `/login?${query}` : '/login';
}

export function isAuthStatusError(cause: unknown): cause is { status: 401 } {
  return Boolean(
    cause &&
    typeof cause === 'object' &&
    'status' in cause &&
    (cause as { status?: unknown }).status === 401,
  );
}

export function currentReturnPath(): string {
  if (typeof window === 'undefined') return '/dashboard';
  return safeReturnPath(window.location.pathname + window.location.search);
}
