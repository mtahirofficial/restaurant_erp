'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';

const URL_TAB_CHANGE_EVENT = 'restaurant:url-tab-change';

function readParamFromLocation(paramName: string, fallback: string | null): string | null {
  if (typeof window === 'undefined') return fallback;
  return new URLSearchParams(window.location.search).get(paramName);
}

/**
 * Controls a page or panel tab via a URL query parameter while keeping React state
 * immediately synchronized with the URL on tab clicks, browser Back/Forward,
 * direct navigation, page refresh, and Next.js soft link navigation.
 * Preserves all other query parameters (filters, search, pagination, dates, hash).
 */
export function useUrlTab<T extends string>(
  paramName: string,
  allowedValues: readonly T[],
  defaultValue: T,
): [T, (next: T, options?: { replace?: boolean }) => void] {
  const searchParams = useSearchParams();
  const [rawValue, setRawValue] = useState<string | null>(() =>
    readParamFromLocation(paramName, searchParams.get(paramName)),
  );

  // Sync on Next.js soft navigation (e.g. clicking a sidebar <Link>), always reading
  // window.location.search as authoritative so stale searchParams can never revert a tab.
  useEffect(() => {
    setRawValue(readParamFromLocation(paramName, searchParams.get(paramName)));
  }, [searchParams, paramName]);

  // Sync immediately on browser Back/Forward (popstate) and same-page tab updates.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => {
      setRawValue(new URLSearchParams(window.location.search).get(paramName));
    };
    window.addEventListener('popstate', sync);
    window.addEventListener(URL_TAB_CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(URL_TAB_CHANGE_EVENT, sync);
    };
  }, [paramName]);

  const allowedKey = allowedValues.join('\0');
  const activeTab = useMemo<T>(() => {
    const allowed = allowedKey ? (allowedKey.split('\0') as T[]) : [];
    if (rawValue && allowed.includes(rawValue as T)) {
      return rawValue as T;
    }
    return defaultValue;
  }, [rawValue, allowedKey, defaultValue]);

  const setTab = useCallback(
    (next: T, options?: { replace?: boolean }) => {
      if (typeof window === 'undefined') return;
      const allowed = allowedKey ? (allowedKey.split('\0') as T[]) : [];
      if (!allowed.includes(next)) return;
      const params = new URLSearchParams(window.location.search);
      const changed = params.get(paramName) !== next;
      if (changed) {
        params.set(paramName, next);
        const query = params.toString();
        const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
        if (options?.replace) {
          window.history.replaceState(null, '', nextUrl);
        } else {
          window.history.pushState(null, '', nextUrl);
        }
      }
      setRawValue(next);
      if (changed) {
        window.dispatchEvent(new Event(URL_TAB_CHANGE_EVENT));
      }
    },
    [allowedKey, paramName],
  );

  return [activeTab, setTab];
}
