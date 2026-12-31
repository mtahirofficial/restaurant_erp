'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import {
  buildLoginUrl,
  currentReturnPath,
  isAuthStatusError,
  type AuthFailureReason,
} from './auth-redirect';
import { csrfToken, fetchCurrentSession, workspaceRequest } from './workspace-data';
import { PosWorkspace, type PosCatalog } from './pos-workspace';

export function PosMenu() {
  const router = useRouter();
  const [catalog, setCatalog] = React.useState<PosCatalog | null>(null);
  const [branch, setBranch] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [authFailure, setAuthFailure] = React.useState<AuthFailureReason | null>(null);
  const [initialOrder, setInitialOrder] = React.useState('');
  const [ready, setReady] = React.useState(false);
  const loadedBranchRef = React.useRef('');

  React.useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    setInitialOrder(query.get('orderId') ?? '');
    setBranch(query.get('branchId') ?? '');
    setReady(true);
  }, []);
  React.useEffect(() => {
    const onSynced = () => setRevision((value) => value + 1);
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, []);

  React.useEffect(() => {
    if (!ready) return;
    let current = true;
    if (loadedBranchRef.current !== branch) setLoading(true);
    setError('');
    setAuthFailure(null);
    void (async () => {
      const session = await fetchCurrentSession();
      if (!current) return;
      if (session.status !== 'authenticated') {
        const reason: AuthFailureReason = session.reason;
        setCatalog(null);
        setAuthFailure(reason);
        setError(
          reason === 'expired'
            ? 'Your session has expired. Please sign in again.'
            : 'Authentication required',
        );
        if (reason === 'expired') {
          router.replace(buildLoginUrl(currentReturnPath(), reason));
        }
        return;
      }
      const data = await workspaceRequest(
        'management/workspace/catalog' + (branch ? '?branchId=' + encodeURIComponent(branch) : ''),
      );
      let bootstrap = null;
      if (data.posContextAvailable) {
        try {
          bootstrap = await workspaceRequest('pos/bootstrap');
        } catch (cause) {
          if (isAuthStatusError(cause)) throw cause;
          if (current)
            setError(cause instanceof Error ? cause.message : 'Could not load the POS session.');
        }
      }
      if (!current) return;
      const products =
        bootstrap?.products ??
        (data.rows ?? []).map((row: Record<string, unknown>) => ({
          id: String(row.id),
          categoryId: row.category_id == null ? null : String(row.category_id),
          categoryName: String(row.category_name ?? 'Uncategorized'),
          code: String(row.code ?? ''),
          name: String(row.variant_name ?? ''),
          productName: String(row.product_name ?? ''),
          priceMinor: String(row.price_minor ?? '0'),
          kitchenPrintEnabled: Boolean(row.kitchenPrintEnabled),
          available: typeof row.available === 'boolean' ? row.available : null,
          modifierGroups: Array.isArray(row.modifierGroups) ? row.modifierGroups : [],
        }));
      loadedBranchRef.current = branch;
      setCatalog({
        products,
        tables: (data.tables ?? []).map((row: Record<string, unknown>) => ({
          id: String(row.id),
          code: String(row.code),
          capacity: Number(row.capacity),
          occupied: Number(row.occupied) === 1,
        })),
        taxRates: (data.taxRates ?? []).map((row: Record<string, unknown>) => ({
          id: String(row.id),
          name: String(row.name),
          rateBasisPoints: Number(row.rate_basis_points),
        })),
        discountPresets: Array.isArray(data.discountPresets)
          ? (data.discountPresets as NonNullable<PosCatalog['discountPresets']>)
          : [],
        branches: data.branches ?? [],
        branchId: data.branchId ?? '',
        currency: String(data.currency ?? 'PKR'),
        permissions: data.permissions ?? [],
        canCheckout: Boolean(data.branchId),
        checkoutLocationCount:
          typeof data.checkoutLocationCount === 'number' ? data.checkoutLocationCount : null,
        devicePosAvailable: Boolean(bootstrap),
        checkoutActorId: String(data.checkoutActorId ?? ''),
        drafts: bootstrap?.drafts ?? data.drafts ?? [],
        kitchenPrintJobs: bootstrap?.kitchenPrintJobs ?? data.kitchenPrintJobs ?? [],
      });
    })()
      .catch((cause: unknown) => {
        if (!current) return;
        if (isAuthStatusError(cause)) {
          const reason: AuthFailureReason = csrfToken() ? 'expired' : 'required';
          setCatalog(null);
          setAuthFailure(reason);
          setError(
            reason === 'expired'
              ? 'Your session has expired. Please sign in again.'
              : 'Authentication required',
          );
          if (reason === 'expired') {
            router.replace(buildLoginUrl(currentReturnPath(), reason));
          }
          return;
        }
        setError(cause instanceof Error ? cause.message : 'Could not load the menu.');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [branch, revision, ready, router]);

  const refresh = () => setRevision((value) => value + 1);
  const handleRetry = () => {
    if (authFailure) {
      router.replace(buildLoginUrl(currentReturnPath(), authFailure));
      return;
    }
    refresh();
  };
  if (!catalog) {
    return (
      <main className="web-pos-loading">
        {loading ? (
          <p role="status">Loading menu…</p>
        ) : (
          <>
            <p role="alert">{error}</p>
            <button type="button" onClick={handleRetry}>
              Try again
            </button>
          </>
        )}
      </main>
    );
  }
  return (
    <PosWorkspace
      key={catalog.branchId}
      catalog={catalog}
      initialOrderId={initialOrder}
      loading={loading}
      error={error}
      onRefresh={refresh}
      onBranchChange={(id) => {
        setInitialOrder('');
        window.history.replaceState(null, '', '/areas/pos');
        setBranch(id);
      }}
    />
  );
}
