'use client';
import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ProfitReportView, type ReportQuery } from '../../../../packages/ui/src/ProfitReport';
import type { ProfitReport } from '@restaurant/types';
import { buildLoginUrl, currentReturnPath } from '../auth-redirect';
import { csrfToken, tryRefreshSession } from '../workspace-data';

export default function ReportsPage() {
  const router = useRouter();
  const load = useCallback(
    async (query: ReportQuery): Promise<ProfitReport> => {
      const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
      const hadSession = Boolean(csrfToken());
      let response = await fetch(`${api}/api/reports/profit?${new URLSearchParams(query)}`, {
        credentials: 'include',
      });
      if (response.status === 401 && hadSession) {
        const refreshed = await tryRefreshSession();
        if (refreshed) {
          response = await fetch(`${api}/api/reports/profit?${new URLSearchParams(query)}`, {
            credentials: 'include',
          });
        }
      }
      if (response.status === 401) {
        router.replace(buildLoginUrl(currentReturnPath(), hadSession ? 'expired' : 'required'));
        throw new Error(
          hadSession
            ? 'Your session has expired. Please sign in again.'
            : 'Authentication required',
        );
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Report could not be loaded.');
      return result as ProfitReport;
    },
    [router],
  );
  return <ProfitReportView load={load} />;
}
