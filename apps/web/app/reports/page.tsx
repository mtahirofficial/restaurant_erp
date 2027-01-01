'use client';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useUrlTab } from '../use-url-tab';
import { ProfitReportView, type ReportQuery } from '../../../../packages/ui/src/ProfitReport';
import type { ProfitReport } from '@restaurant/types';
import { resolveApiBaseUrl } from '../api-base';
import { buildLoginUrl, currentReturnPath } from '../auth-redirect';
import { csrfToken, fetchCurrentSession, tryRefreshSession } from '../workspace-data';
import { BackofficeReportsPanel, type BackofficeReportId } from '../backoffice-reports-panel';

type ReportTab = 'profit' | BackofficeReportId;

const TABS: Array<{ id: ReportTab; label: string; perms: string[] }> = [
  { id: 'sales-summary', label: 'Sales summary', perms: ['reports.view'] },
  { id: 'sales-by-order-type', label: 'Order types', perms: ['reports.view'] },
  { id: 'payment-methods', label: 'Payments', perms: ['reports.view'] },
  { id: 'expenses', label: 'Expenses', perms: ['reports.view'] },
  { id: 'profit', label: 'Profit', perms: ['reports.view', 'inventory.cost.view'] },
  { id: 'product-sales', label: 'Product sales', perms: ['reports.view', 'inventory.cost.view'] },
  {
    id: 'inventory-valuation',
    label: 'Inventory value',
    perms: ['reports.view', 'inventory.cost.view'],
  },
  {
    id: 'stock-movements',
    label: 'Stock movements',
    perms: ['reports.view', 'inventory.cost.view'],
  },
  {
    id: 'purchasing',
    label: 'Purchasing',
    perms: ['reports.view', 'inventory.cost.view', 'purchases.reports.view'],
  },
  {
    id: 'branch-comparison',
    label: 'Branch comparison',
    perms: ['reports.view', 'inventory.cost.view'],
  },
];

function ReportsPageContent() {
  const router = useRouter();
  const [syncVersion, setSyncVersion] = useState(0);
  const [perms, setPerms] = useState<string[] | null>(null);

  const visible = perms ? TABS.filter((t) => t.perms.every((p) => perms.includes(p))) : [];
  const allowedIds = visible.map((t) => t.id);
  const defaultTab = visible.find((t) => t.id === 'profit')?.id ?? visible[0]?.id ?? 'profit';
  const [active, setActive] = useUrlTab<ReportTab>('tab', allowedIds, defaultTab);

  useEffect(() => {
    let live = true;
    void fetchCurrentSession()
      .then((res) => {
        if (!live) return;
        if (res.status !== 'authenticated') {
          router.replace(buildLoginUrl(currentReturnPath(), res.reason));
          return;
        }
        const granted = (res.user.permissions ?? []) as string[];
        setPerms(granted);
      })
      .catch(() => {
        if (live) setPerms([]);
      });
    return () => {
      live = false;
    };
  }, [router]);

  useEffect(() => {
    const onSynced = () => setSyncVersion((n) => n + 1);
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, []);

  const load = useCallback(
    async (query: ReportQuery): Promise<ProfitReport> => {
      void syncVersion;
      const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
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
    [router, syncVersion],
  );

  if (perms === null) {
    return (
      <main className="dashboard">
        <section>
          <p role="status">Loading reports…</p>
        </section>
      </main>
    );
  }
  if (!visible.length) {
    return (
      <main className="dashboard">
        <section>
          <p role="alert" className="form-error">
            Access denied.
          </p>
        </section>
      </main>
    );
  }
  return (
    <>
      <div className="report-tabs" role="tablist" aria-label="Reports">
        {visible.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            className="subtab"
            aria-selected={active === t.id}
            onClick={() => setActive(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {active === 'profit' ? (
        <ProfitReportView load={load} />
      ) : (
        <BackofficeReportsPanel key={active} reportId={active} />
      )}
    </>
  );
}

export default function ReportsPage() {
  return (
    <Suspense
      fallback={
        <main className="dashboard">
          <section>
            <p role="status">Loading reports…</p>
          </section>
        </main>
      }
    >
      <ReportsPageContent />
    </Suspense>
  );
}
