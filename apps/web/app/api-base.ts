export function resolveApiBaseUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return 'http://localhost:4000';
  if (value === 'same-origin' || value === '/') return '';
  return value.replace(/\/+$/, '');
}
