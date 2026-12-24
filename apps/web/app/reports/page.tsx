'use client';
import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ProfitReportView, type ReportQuery } from '../../../../packages/ui/src/ProfitReport';
import type { ProfitReport } from '@restaurant/types';

export default function ReportsPage() {
  const router = useRouter();
  const load = useCallback(
    async (query: ReportQuery): Promise<ProfitReport> => {
      const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
      const response = await fetch(`${api}/api/reports/profit?${new URLSearchParams(query)}`, {
        credentials: 'include',
      });
      if (response.status === 401) {
        router.replace('/login');
        throw new Error('Please sign in again.');
      }
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Report could not be loaded.');
      return result as ProfitReport;
    },
    [router],
  );
  return <ProfitReportView load={load} />;
}
