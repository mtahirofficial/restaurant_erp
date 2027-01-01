'use client';

import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';

/**
 * Controls a page or panel tab strictly via a URL query parameter while preserving
 * all other query parameters (filters, search, pagination, dates, hashes).
 * Uses History API pushState so Browser Back/Forward restores prior tabs cleanly
 * without triggering unnecessary server round-trips.
 */
export function useUrlTab<T extends string>(
  paramName: string,
  allowedValues: readonly T[],
  defaultValue: T,
): [T, (next: T, options?: { replace?: boolean }) => void] {
  const searchParams = useSearchParams();
  const raw = searchParams.get(paramName);

  const allowedKey = allowedValues.join('\0');
  const activeTab = useMemo<T>(() => {
    const allowed = allowedKey ? (allowedKey.split('\0') as T[]) : [];
    if (raw && allowed.includes(raw as T)) {
      return raw as T;
    }
    return defaultValue;
  }, [raw, allowedKey, defaultValue]);

  const setTab = useCallback(
    (next: T, options?: { replace?: boolean }) => {
      if (typeof window === 'undefined') return;
      const allowed = allowedKey ? (allowedKey.split('\0') as T[]) : [];
      if (!allowed.includes(next)) return;
      const params = new URLSearchParams(window.location.search);
      if (params.get(paramName) === next) return;
      params.set(paramName, next);
      const query = params.toString();
      const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
      if (options?.replace) {
        window.history.replaceState(window.history.state, '', nextUrl);
      } else {
        window.history.pushState(window.history.state, '', nextUrl);
      }
    },
    [allowedKey, paramName],
  );

  return [activeTab, setTab];
}
