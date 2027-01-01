import { PosIcon as Icon } from '../../../../packages/ui/src/PosIcon';
import React from 'react';
import {
  calculateDraftTotals,
  completePaidOrder,
  createCustomer,
  finalizeOrder,
  loadDraft,
  loadOrderDetail,
  loadPaidOrderLocal,
  loadPosData,
  OFFLINE_DELIVERY_KITCHEN_UNSAVED,
  searchCustomers,
  saveDraftOrder,
  updateCustomer,
  voidCloudOrder,
  voidOrder,
  type DraftInput,
  type ModifierGroupCatalog,
  type PosCustomer,
  type PosDraftLine,
  type PosOrderSummary,
  type PosTaxRate,
  type PosVariant,
} from './repository';
import { buildCustomerInvoiceHtml, buildKitchenTicketHtml } from '@restaurant/business-logic';
import { cloudInvoicePrintSnapshot } from '@restaurant/business-logic';
import type { CustomerInvoiceSnapshot } from '@restaurant/business-logic';
import {
  addOrIncrementCartLine,
  currencyToMinorUnits,
  updateCartLineQuantity,
} from '@restaurant/business-logic';
import type { OfflineGrant } from '../auth';
import { InventoryApp } from './InventoryApp';
import {
  buildDraftKitchenTicketSnapshot,
  createKitchenPrintJob,
  createInvoicePrintJob,
  loadCloudKitchenTicketSnapshot,
  loadKitchenTicketSnapshot,
  InvoicePrinterConfigurationError,
  recordKitchenPrintAttempt,
  recordInvoicePrintAttempt,
} from './printing-repository';
import { openPrintWindow, submitPrintDocument, type PrintTarget } from './print-window';
import { PrintingApp } from './PrintingApp';
import { ProfitReportView, type ReportQuery } from '../../../../packages/ui/src/ProfitReport';
import { ExpensesPanel } from './ReportsPage';
import type { ProfitReport } from '@restaurant/types';
import {
  ManagementPage,
  NavigationIcon,
  orderTitle,
  OrdersPage,
  type ManagementPageName,
} from './ManagementPages';
import { ensureDeviceProvisioned } from '../provisioning-client';
import {
  DESKTOP_SYNC_INTERVAL_MS,
  extractNewCompletedEvents,
  formatRemoteCompletionToast,
  loadLocalSyncErrors,
  syncSummary,
  synchronizeOutbox,
  type LocalSyncError,
  type LocalSyncSummary,
} from '../sync-client';

const money = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
function formatMoney(minor: bigint | number) {
  const value = typeof minor === 'bigint' ? minor : BigInt(Math.trunc(minor));
  const sign = value < 0n ? '−' : '';
  const absolute = value < 0n ? -value : value;
  return `PKR ${sign}${money.format(absolute / 100n)}.${(absolute % 100n).toString().padStart(2, '0')}`;
}

function readableError(cause: unknown, fallback: string) {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === 'string' && cause.trim()) return cause;
  if (cause && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}
function formatLocalTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'saved time unavailable';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function minorInput(value: string) {
  if (!value.trim()) return 0n;
  return currencyToMinorUnits(value);
}
function decimalInput(value: bigint) {
  const sign = value < 0n ? '-' : '';
  const absolute = value < 0n ? -value : value;
  return `${sign}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, '0')}`;
}
interface Props {
  grant: OfflineGrant;
  csrfToken: string;
  accessToken: string | null;
  onLogout: () => void;
}
interface PaymentEntry {
  method: 'cash' | 'card' | 'bank_transfer' | 'other';
  amount: string;
  tendered: string;
}

export function PosApp({ grant, csrfToken, accessToken, onLogout }: Props) {
  const [data, setData] = React.useState<Awaited<ReturnType<typeof loadPosData>> | null>(null);
  const [loadError, setLoadError] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const hasLoadedData = React.useRef(false);
  const [orderType, setOrderType] = React.useState<DraftInput['orderType']>('dine_in');
  const [tableId, setTableId] = React.useState('');
  const [customer, setCustomer] = React.useState<PosCustomer | null>(null);
  const [customerSearch, setCustomerSearch] = React.useState('');
  const [customerMatches, setCustomerMatches] = React.useState<PosCustomer[]>([]);
  const [newCustomerOpen, setNewCustomerOpen] = React.useState(false);
  const [editingCustomer, setEditingCustomer] = React.useState(false);
  const [deliveryRecipient, setDeliveryRecipient] = React.useState('');
  const [deliveryAddress, setDeliveryAddress] = React.useState('');
  const [deliveryPhone, setDeliveryPhone] = React.useState('');
  const [deliveryFee, setDeliveryFee] = React.useState('');
  const [discount, setDiscount] = React.useState('');
  const [taxRateId, setTaxRateId] = React.useState('');
  const [activeCategory, setActiveCategory] = React.useState('all');
  const [search, setSearch] = React.useState('');
  const [lines, setLines] = React.useState<PosDraftLine[]>([]);
  const [draftId, setDraftId] = React.useState<string | null>(null);
  const [orderNumber, setOrderNumber] = React.useState<string | undefined>();
  const [savedAt, setSavedAt] = React.useState<string | null>(null);
  const [viewingPaidOrder, setViewingPaidOrder] = React.useState<{
    invoiceId: string;
    status?: 'finalized' | 'completed' | 'voided';
    snapshot?: CustomerInvoiceSnapshot;
    lineTotalsMinor: number[];
    subtotalMinor: number;
    taxMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
  } | null>(null);
  const [voidModalOpen, setVoidModalOpen] = React.useState(false);
  const [voidReason, setVoidReason] = React.useState('');
  const [voidError, setVoidError] = React.useState('');
  const voidInFlightRef = React.useRef(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [paymentOpen, setPaymentOpen] = React.useState(false);
  const [modifierPicker, setModifierPicker] = React.useState<{
    product: PosVariant;
    lineId: string | null;
    selectedIds: string[];
    error: string;
  } | null>(null);
  const [payments, setPayments] = React.useState<PaymentEntry[]>([]);
  const [clock, setClock] = React.useState(new Date());
  const draftSignatureRef = React.useRef('');
  const autoSaveFailureSignatureRef = React.useRef('');
  const [inventoryOpen, setInventoryOpen] = React.useState(false);
  const [printingOpen, setPrintingOpen] = React.useState(false);
  const [managementPage, setManagementPage] = React.useState<ManagementPageName | null>(null);
  const [dashboardOpen, setDashboardOpen] = React.useState(false);
  const [ordersRefreshKey, setOrdersRefreshKey] = React.useState(0);
  const dataSourceRef = React.useRef<'cloud' | 'offline' | null>(null);
  dataSourceRef.current = data?.dataSource ?? null;
  const loadProfitReport = React.useCallback(
    async (query: ReportQuery): Promise<ProfitReport> => {
      if (!accessToken || !navigator.onLine)
        throw new Error('Connect to the ERP to view cloud reports.');
      const params = new URLSearchParams(query);
      const response = await fetch(
        `${import.meta.env.VITE_API_URL ?? 'http://localhost:4000'}/api/reports/profit?${params}`,
        {
          credentials: 'omit',
          headers: { authorization: `Bearer ${accessToken}` },
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? 'Report could not be loaded.');
      return result as ProfitReport;
    },
    [accessToken],
  );
  const [syncState, setSyncState] = React.useState<LocalSyncSummary>({
    pending: 0,
    pendingMaterialization: 0,
    pendingDownload: 0,
    appliedInboundCount: 0,
    configUpdated: false,
    completedOrders: [],
    failed: 0,
    offline: !navigator.onLine,
    lastSuccessAt: null,
    lastPullAt: null,
    lastError: null,
    busy: false,
    message: '',
  });
  const [syncPanelOpen, setSyncPanelOpen] = React.useState(false);
  const [syncErrors, setSyncErrors] = React.useState<LocalSyncError[]>([]);
  const [toasts, setToasts] = React.useState<Array<{ id: string; message: string }>>([]);
  const syncBusyRef = React.useRef(false);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const draftIdRef = React.useRef<string | null>(null);
  draftIdRef.current = draftId;
  const viewingPaidRef = React.useRef(false);
  viewingPaidRef.current = Boolean(viewingPaidOrder);
  const checkoutInFlightRef = React.useRef(false);
  const webFeedCursorRef = React.useRef<number | null>(null);
  const seenCompletedRef = React.useRef<Set<string>>(new Set());
  const toastTimersRef = React.useRef<Map<string, number>>(new Map());

  const dismissToast = React.useCallback((toastId: string) => {
    const timer = toastTimersRef.current.get(toastId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(toastId);
    }
    setToasts((current) => current.filter((item) => item.id !== toastId));
  }, []);

  const pushToast = React.useCallback(
    (toastId: string, message: string) => {
      setToasts((current) =>
        current.some((item) => item.id === toastId)
          ? current
          : [...current.slice(-3), { id: toastId, message }],
      );
      const existing = toastTimersRef.current.get(toastId);
      if (existing !== undefined) window.clearTimeout(existing);
      toastTimersRef.current.set(
        toastId,
        window.setTimeout(() => dismissToast(toastId), 8_000),
      );
    },
    [dismissToast],
  );

  React.useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const switchOpenOrderToCompleted = React.useCallback(
    async (completedOrderId: string) => {
      if (draftIdRef.current !== completedOrderId || viewingPaidRef.current) return;
      if (checkoutInFlightRef.current) return;
      const detail = await loadOrderDetail(grant, completedOrderId, accessToken).catch(() => null);
      if (
        !detail ||
        draftIdRef.current !== completedOrderId ||
        viewingPaidRef.current ||
        checkoutInFlightRef.current
      )
        return;
      if (detail.kind === 'finalized' && detail.snapshot) {
        try {
          const snapshot = cloudInvoicePrintSnapshot(detail.snapshot);
          const raw =
            typeof detail.snapshot === 'string'
              ? (JSON.parse(detail.snapshot) as Record<string, unknown>)
              : (detail.snapshot as Record<string, unknown>);
          const savedItems = Array.isArray(raw.items) ? raw.items : [];
          setPaymentOpen(false);
          setDraftId(completedOrderId);
          setOrderNumber(snapshot.orderNumber);
          if (['dine_in', 'takeaway', 'delivery'].includes(snapshot.orderType))
            setOrderType(snapshot.orderType as DraftInput['orderType']);
          setCustomer(
            snapshot.customerName
              ? {
                  id: '',
                  name: snapshot.customerName,
                  phone: snapshot.customerPhone ?? null,
                  email: null,
                }
              : null,
          );
          setDeliveryFee(decimalInput(BigInt(snapshot.deliveryFeeMinor)));
          setDiscount(decimalInput(BigInt(snapshot.discountMinor)));
          setLines(
            snapshot.lines.map((line, index) => ({
              id: String(
                (savedItems[index] as Record<string, unknown> | undefined)?.id ??
                  crypto.randomUUID(),
              ),
              variantId: String(
                (savedItems[index] as Record<string, unknown> | undefined)?.productVariantId ?? '',
              ),
              productName: line.productName,
              variantName: line.variantName,
              quantity: line.quantity,
              unitPriceMinor: BigInt(line.unitPriceMinor),
              taxRateBasisPoints: 0,
              taxRateName: line.taxName ?? null,
              notes: String(
                (savedItems[index] as Record<string, unknown> | undefined)?.notes ?? '',
              ),
              modifiers: (line.modifiers ?? []).map((mod, modIndex) => ({
                id: `${String((savedItems[index] as Record<string, unknown> | undefined)?.id ?? index)}-mod-${modIndex}`,
                name: mod.name,
                priceDeltaMinor: BigInt(mod.priceDeltaMinor ?? 0),
              })),
            })),
          );
          setTaxRateId('');
          setSavedAt(formatLocalTime(snapshot.issuedAt));
          setViewingPaidOrder({
            invoiceId: detail.invoiceId,
            status: detail.status === 'completed' ? 'completed' : 'finalized',
            snapshot,
            lineTotalsMinor: snapshot.lines.map((line) => line.lineTotalMinor),
            subtotalMinor: snapshot.subtotalMinor,
            taxMinor: snapshot.taxMinor,
            deliveryFeeMinor: snapshot.deliveryFeeMinor,
            totalMinor: snapshot.totalMinor,
          });
          setNotice(
            detail.completedByName
              ? `Order completed by ${detail.completedByName} · Invoice ${detail.invoiceNumber}`
              : `Order completed · Invoice ${detail.invoiceNumber}`,
          );
        } catch {
          // If snapshot parsing fails, still leave the order safely blocked via refresh.
        }
      } else if (detail.kind === 'finalized') {
        const local = await loadPaidOrderLocal(grant, completedOrderId).catch(() => null);
        if (!local) return;
        setPaymentOpen(false);
        setViewingPaidOrder({
          invoiceId: detail.invoiceId,
          status: detail.status === 'completed' ? 'completed' : 'finalized',
          lineTotalsMinor: local.lineTotalsMinor,
          subtotalMinor: local.subtotalMinor,
          taxMinor: local.taxMinor,
          deliveryFeeMinor: Number(local.input.deliveryFeeMinor),
          totalMinor: local.totalMinor,
        });
        setNotice(`Order completed · Invoice ${detail.invoiceNumber}`);
      }
    },
    [accessToken, grant],
  );

  const refresh = React.useCallback(async () => {
    if (!hasLoadedData.current) setLoading(true);
    setLoadError('');
    try {
      setData(await loadPosData(grant, accessToken));
      hasLoadedData.current = true;
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : 'Local POS data could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [accessToken, grant]);
  React.useEffect(() => {
    void refresh();
  }, [refresh]);
  React.useEffect(() => {
    if (!loadError || !navigator.onLine) return;
    const timer = window.setTimeout(() => void refresh(), 15_000);
    return () => window.clearTimeout(timer);
  }, [loadError, refresh]);
  React.useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const runSync = React.useCallback(
    async (options?: { manual?: boolean }) => {
      if (syncBusyRef.current) return;
      if (!navigator.onLine) {
        const base = await syncSummary().catch(() => null);
        setSyncState((current) => ({
          ...(base ?? current),
          offline: true,
          busy: false,
          message: 'Offline; local changes stay queued.',
        }));
        return;
      }
      syncBusyRef.current = true;
      setSyncState((current) => ({
        ...current,
        offline: false,
        busy: true,
        message: options?.manual ? 'Refreshing…' : 'Syncing…',
      }));
      try {
        let freshlyProvisioned = false;
        if (grant.permissions.includes('sync.provision') && grant.branchId && accessToken) {
          const provisionStatus = await ensureDeviceProvisioned({
            organizationId: grant.organizationId,
            branchId: grant.branchId,
            csrfToken,
            accessToken,
          });
          freshlyProvisioned = provisionStatus === 'installed';
        }
        if (freshlyProvisioned) {
          await refresh();
          setOrdersRefreshKey((current) => current + 1);
        }
        if (grant.permissions.includes('sync.upload') || grant.permissions.includes('sync.pull')) {
          const summary = await synchronizeOutbox({
            organizationId: grant.organizationId,
            branchId: grant.branchId ?? '',
            userId: grant.userId,
            csrfToken,
            accessToken: accessToken ?? '',
            canPull: grant.permissions.includes('sync.pull'),
            manual: Boolean(options?.manual),
          });
          setSyncState(summary);
          const newlyCompleted = extractNewCompletedEvents(
            (summary.completedOrders ?? []).map((item) => ({
              id: item.eventId,
              eventType: 'order.completed',
              aggregateId: item.orderId,
              orderNumber: item.orderNumber,
              actorUserId: item.actorUserId,
              actorName: item.actorName,
            })),
            seenCompletedRef.current,
          );
          if (accessToken && navigator.onLine) {
            const after = webFeedCursorRef.current ?? 0;
            const feedRes = await fetch(
              `${import.meta.env.VITE_API_URL ?? 'http://localhost:4000'}/api/sync/web/changes?after=${encodeURIComponent(String(after))}&limit=50`,
              { headers: { authorization: `Bearer ${accessToken}` } },
            ).catch(() => null);
            if (feedRes?.ok) {
              const feed = (await feedRes.json().catch(() => null)) as {
                cursor?: number;
                latestCursor?: number;
                events?: Array<{
                  id: string;
                  eventType: string;
                  aggregateId: string | null;
                  orderNumber?: string | null;
                  actorUserId?: string | null;
                  actorName?: string | null;
                }>;
              } | null;
              if (feed) {
                if (webFeedCursorRef.current === null) {
                  webFeedCursorRef.current = Number(feed.latestCursor ?? 0);
                } else {
                  webFeedCursorRef.current = Math.max(
                    webFeedCursorRef.current,
                    Number(feed.cursor ?? webFeedCursorRef.current),
                  );
                  newlyCompleted.push(
                    ...extractNewCompletedEvents(feed.events, seenCompletedRef.current),
                  );
                }
              }
            }
          }
          if (
            summary.appliedInboundCount > 0 ||
            summary.configUpdated ||
            newlyCompleted.length > 0 ||
            options?.manual ||
            dataSourceRef.current === 'cloud'
          ) {
            await refresh();
            setOrdersRefreshKey((current) => current + 1);
          }
          for (const item of newlyCompleted) {
            const msg = formatRemoteCompletionToast({
              actorUserId: item.actorUserId,
              actorName: item.actorName,
              currentUserId: grant.userId,
              orderNumber: item.orderNumber,
            });
            if (msg) pushToast(item.eventId, msg);
            if (draftIdRef.current === item.orderId) {
              void switchOpenOrderToCompleted(item.orderId);
            }
          }
          if (syncPanelOpen) {
            setSyncErrors(await loadLocalSyncErrors().catch(() => []));
          }
        } else {
          await refresh();
          setOrdersRefreshKey((current) => current + 1);
          setSyncState((current) => ({
            ...current,
            offline: false,
            lastSuccessAt: new Date().toISOString(),
            busy: false,
            message: 'Up to date.',
          }));
        }
      } catch (cause) {
        const base = await syncSummary().catch(() => null);
        const msg = cause instanceof Error ? cause.message : 'Synchronization failed.';
        setSyncState((current) => ({
          ...(base ?? current),
          offline: !navigator.onLine,
          lastError: msg,
          busy: false,
          message: msg,
        }));
      } finally {
        syncBusyRef.current = false;
      }
    },
    [accessToken, csrfToken, grant, pushToast, refresh, switchOpenOrderToCompleted, syncPanelOpen],
  );
  React.useEffect(() => {
    void syncSummary()
      .then(setSyncState)
      .catch(() => undefined);
    if (navigator.onLine) void runSync();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden' || !navigator.onLine) return;
      void runSync();
    }, DESKTOP_SYNC_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) void runSync();
    };
    const onUp = () => {
      void refresh();
      void runSync({ manual: true });
    };
    const onDown = () => {
      setSyncState((current) => ({
        ...current,
        offline: true,
        busy: false,
        message: 'Offline; local changes stay queued.',
      }));
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onUp);
    window.addEventListener('offline', onDown);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onUp);
      window.removeEventListener('offline', onDown);
    };
  }, [refresh, runSync]);
  React.useEffect(() => {
    if (!syncPanelOpen) return;
    void loadLocalSyncErrors()
      .then(setSyncErrors)
      .catch(() => setSyncErrors([]));
  }, [syncPanelOpen]);
  React.useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.key === '/' &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === 'Enter' &&
        lines.length &&
        !busy &&
        !viewingPaidOrder
      ) {
        event.preventDefault();
        void beginCheckout();
      }
      if (event.key === 'Escape' && paymentOpen) setPaymentOpen(false);
      if (event.key === 'Escape' && modifierPicker) setModifierPicker(null);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });

  const selectedTax: PosTaxRate | null =
    data?.taxRates.find((rate) => rate.id === taxRateId) ?? null;
  const discountMinor = React.useMemo(() => {
    try {
      return minorInput(discount);
    } catch {
      return -1n;
    }
  }, [discount]);
  const rawDeliveryMinor = React.useMemo(() => {
    try {
      return minorInput(deliveryFee);
    } catch {
      return -1n;
    }
  }, [deliveryFee]);
  const deliveryMinor = orderType === 'delivery' ? rawDeliveryMinor : 0n;
  const totals = React.useMemo(() => {
    if (discountMinor < 0n || deliveryMinor < 0n || lines.length === 0) return null;
    try {
      return calculateDraftTotals({
        orderId: draftId,
        ...(orderNumber ? { orderNumber } : {}),
        orderType,
        tableId: tableId || null,
        customer,
        deliveryRecipient,
        deliveryPhone,
        deliveryAddress,
        deliveryFeeMinor: deliveryMinor,
        discountMinor,
        taxRate: selectedTax,
        lines,
      });
    } catch {
      return null;
    }
  }, [
    lines,
    discountMinor,
    deliveryMinor,
    draftId,
    orderNumber,
    orderType,
    tableId,
    customer,
    deliveryRecipient,
    deliveryPhone,
    deliveryAddress,
    selectedTax,
  ]);
  const draftSignature = React.useMemo(
    () =>
      JSON.stringify({
        orderType,
        tableId: tableId || null,
        customer: customer
          ? { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email }
          : null,
        deliveryRecipient,
        deliveryPhone,
        deliveryAddress,
        deliveryFeeMinor: deliveryMinor.toString(),
        discountMinor: discountMinor.toString(),
        taxRateId,
        lines: lines.map((line) => ({
          id: line.id,
          variantId: line.variantId,
          productName: line.productName,
          variantName: line.variantName,
          quantity: line.quantity,
          unitPriceMinor: line.unitPriceMinor.toString(),
          taxRateBasisPoints: line.taxRateBasisPoints,
          taxRateName: line.taxRateName,
          notes: line.notes,
          modifiers: line.modifiers.map((modifier) => ({
            id: modifier.id,
            modifierId: modifier.modifierId ?? null,
            name: modifier.name,
            priceDeltaMinor: modifier.priceDeltaMinor.toString(),
          })),
        })),
      }),
    [
      customer,
      deliveryAddress,
      deliveryMinor,
      deliveryPhone,
      deliveryRecipient,
      discountMinor,
      lines,
      orderType,
      tableId,
      taxRateId,
    ],
  );
  draftSignatureRef.current = draftSignature;

  const filteredProducts = React.useMemo(
    () =>
      data?.products.filter(
        (product) =>
          (activeCategory === 'all' || product.categoryId === activeCategory) &&
          `${product.productName} ${product.name} ${product.code}`
            .toLowerCase()
            .includes(search.trim().toLowerCase()),
      ) ?? [],
    [data, activeCategory, search],
  );
  const canDiscount = grant.permissions.includes('pos.discount.apply');
  const canCreate = grant.permissions.includes('pos.order.create');
  const canFinalize = grant.permissions.includes('pos.order.finalize');

  function selectProduct(product: PosVariant) {
    if (viewingPaidOrder) return;
    if (!product.available) {
      setError(`${product.productName} is unavailable because recipe stock is insufficient.`);
      return;
    }
    const groups = product.modifierGroups ?? [];
    if (groups.length > 0) {
      const existing = lines.find((line) => line.variantId === product.id);
      const existingPrinted =
        existing && data?.kitchenPrintJobs.some((job) => job.order_item_id === existing.id);
      if (existing && existingPrinted) {
        setError('');
        setNotice('');
        setSavedAt(null);
        setLines((current) =>
          current.map((line) =>
            line.id === existing.id ? { ...line, quantity: line.quantity + 1 } : line,
          ),
        );
        return;
      }
      setModifierPicker({
        product,
        lineId: existing?.id ?? null,
        selectedIds: existing
          ? existing.modifiers
              .map((mod) => mod.modifierId)
              .filter((id): id is string => Boolean(id))
          : [],
        error: '',
      });
      return;
    }
    setError('');
    setNotice('');
    setSavedAt(null);
    setLines((current) =>
      addOrIncrementCartLine(current, {
        id: crypto.randomUUID(),
        variantId: product.id,
        productName: product.productName,
        variantName: product.name,
        quantity: 1,
        unitPriceMinor: BigInt(product.priceMinor),
        taxRateBasisPoints: selectedTax?.rateBasisPoints ?? 0,
        taxRateName: selectedTax?.name ?? null,
        notes: '',
        modifiers: [],
      }),
    );
  }
  function openLineModifiers(line: PosDraftLine) {
    const product = data?.products.find((p) => p.id === line.variantId);
    if (!product || !(product.modifierGroups?.length ?? 0)) return;
    if (data?.kitchenPrintJobs.some((job) => job.order_item_id === line.id)) {
      setError('Modifiers on an already printed item cannot be changed.');
      return;
    }
    setModifierPicker({
      product,
      lineId: line.id,
      selectedIds: line.modifiers
        .map((mod) => mod.modifierId)
        .filter((id): id is string => Boolean(id)),
      error: '',
    });
  }
  function togglePickerModifier(group: ModifierGroupCatalog, modifierId: string) {
    setModifierPicker((current) => {
      if (!current) return current;
      const groupIds = new Set(group.modifiers.map((m) => m.id));
      const already = current.selectedIds.includes(modifierId);
      let next: string[];
      if (group.maxSelect === 1) {
        next = already
          ? current.selectedIds.filter((id) => id !== modifierId)
          : [...current.selectedIds.filter((id) => !groupIds.has(id)), modifierId];
      } else if (already) {
        next = current.selectedIds.filter((id) => id !== modifierId);
      } else {
        const currentInGroup = current.selectedIds.filter((id) => groupIds.has(id)).length;
        if (group.maxSelect !== null && currentInGroup >= group.maxSelect) {
          return {
            ...current,
            error: `Select at most ${group.maxSelect} option(s) for ${group.name}.`,
          };
        }
        next = [...current.selectedIds, modifierId];
      }
      return { ...current, selectedIds: next, error: '' };
    });
  }
  function confirmModifiers(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!modifierPicker) return;
    const { product, lineId, selectedIds } = modifierPicker;
    const groups = product.modifierGroups ?? [];
    for (const group of groups) {
      const groupIds = new Set(group.modifiers.map((m) => m.id));
      const count = selectedIds.filter((id) => groupIds.has(id)).length;
      const requiredMin = Math.max(group.minSelect, group.isRequired ? 1 : 0);
      if (count < requiredMin) {
        setModifierPicker({
          ...modifierPicker,
          error: `Select at least ${requiredMin} option(s) for ${group.name}.`,
        });
        return;
      }
      if (group.maxSelect !== null && count > group.maxSelect) {
        setModifierPicker({
          ...modifierPicker,
          error: `Select at most ${group.maxSelect} option(s) for ${group.name}.`,
        });
        return;
      }
    }
    const existingLine = lineId ? lines.find((line) => line.id === lineId) : undefined;
    const priorByCatalogId = new Map(
      (existingLine?.modifiers ?? [])
        .filter((mod) => mod.modifierId)
        .map((mod) => [mod.modifierId!, mod]),
    );
    const chosen: PosDraftLine['modifiers'] = [];
    for (const group of groups) {
      for (const option of group.modifiers) {
        if (selectedIds.includes(option.id)) {
          const prior = priorByCatalogId.get(option.id);
          chosen.push({
            id: prior?.id ?? crypto.randomUUID(),
            modifierId: option.id,
            name: option.name,
            priceDeltaMinor: BigInt(option.priceDeltaMinor),
          });
        }
      }
    }
    setError('');
    setNotice('');
    setSavedAt(null);
    setLines((current) =>
      existingLine
        ? current.map((line) =>
            line.id === existingLine.id ? { ...line, modifiers: chosen } : line,
          )
        : [
            ...current,
            {
              id: crypto.randomUUID(),
              variantId: product.id,
              productName: product.productName,
              variantName: product.name,
              quantity: 1,
              unitPriceMinor: BigInt(product.priceMinor),
              taxRateBasisPoints: selectedTax?.rateBasisPoints ?? 0,
              taxRateName: selectedTax?.name ?? null,
              notes: '',
              modifiers: chosen,
            },
          ],
    );
    setModifierPicker(null);
  }

  function quantity(id: string, amount: number) {
    if (viewingPaidOrder) return;
    setLines((current) => updateCartLineQuantity(current, id, amount));
    setSavedAt(null);
  }
  function updateNote(id: string, notes: string) {
    if (viewingPaidOrder) return;
    setLines((current) => current.map((line) => (line.id === id ? { ...line, notes } : line)));
    setSavedAt(null);
  }
  function currentDraftInput(): DraftInput {
    if (viewingPaidOrder) throw new Error('Paid orders are view-only.');
    if (!data) throw new Error('POS local data is not ready.');
    if (!totals) throw new Error('Enter valid quantities, tax, discount, and delivery amounts.');
    return {
      orderId: draftId,
      ...(orderNumber ? { orderNumber } : {}),
      orderType,
      tableId: tableId || null,
      customer,
      deliveryRecipient: deliveryRecipient || customer?.name || '',
      deliveryPhone,
      deliveryAddress,
      deliveryFeeMinor: deliveryMinor,
      discountMinor,
      taxRate: selectedTax,
      lines,
    };
  }

  function changeOrderType(next: DraftInput['orderType']) {
    if (viewingPaidOrder || next === orderType) return;
    setOrderType(next);
    if (next !== 'delivery') {
      setDeliveryFee('');
      setDeliveryRecipient('');
      setDeliveryPhone('');
      setDeliveryAddress('');
    }
    if (next !== 'dine_in') {
      setTableId('');
    }
    autoSaveFailureSignatureRef.current = '';
    setSavedAt(null);
    setError('');
  }

  function startNewOrder() {
    const hasUnsavedChanges =
      savedAt === null &&
      (draftId !== null ||
        lines.length > 0 ||
        customer !== null ||
        tableId !== '' ||
        discount.trim() !== '' ||
        deliveryFee.trim() !== '' ||
        deliveryAddress.trim() !== '' ||
        deliveryRecipient.trim() !== '' ||
        deliveryPhone.trim() !== '' ||
        taxRateId !== '');
    if (
      hasUnsavedChanges &&
      !window.confirm(
        'Start a fresh order? Unsaved changes will be cleared. Saved drafts remain in Active orders.',
      )
    )
      return;

    setDraftId(null);
    setViewingPaidOrder(null);
    setOrderNumber(undefined);
    setOrderType('dine_in');
    setTableId('');
    setCustomer(null);
    setCustomerSearch('');
    setCustomerMatches([]);
    setNewCustomerOpen(false);
    setEditingCustomer(false);
    setDeliveryRecipient('');
    setDeliveryAddress('');
    setDeliveryPhone('');
    setDeliveryFee('');
    setDiscount('');
    setTaxRateId('');
    setLines([]);
    setPayments([]);
    setPaymentOpen(false);
    autoSaveFailureSignatureRef.current = '';
    setSavedAt(null);
    setError('');
    setNotice('');
  }

  async function saveDraft(quiet = false, options?: { purpose?: 'kitchen_print' }) {
    if (!canCreate)
      throw new Error('Your offline authorization does not include pos.order.create.');
    const signatureAtSave = draftSignatureRef.current;
    setBusy(true);
    if (!quiet) {
      setError('');
      setNotice('');
    }
    try {
      const result = await saveDraftOrder(grant, currentDraftInput(), accessToken, options);
      setDraftId(result.orderId);
      setOrderNumber(result.orderNumber);
      if (draftSignatureRef.current === signatureAtSave) {
        autoSaveFailureSignatureRef.current = '';
        setSavedAt(formatLocalTime(result.savedAt));
      } else {
        setSavedAt(null);
      }
      await refresh();
      if (!quiet)
        setNotice(
          `Draft ${result.orderNumber} saved ${result.source === 'cloud' ? 'to the ERP' : 'locally'}.`,
        );
      return result;
    } finally {
      setBusy(false);
    }
  }

  const saveDraftRef = React.useRef(saveDraft);
  saveDraftRef.current = saveDraft;

  React.useEffect(() => {
    if (
      !data ||
      viewingPaidOrder ||
      !canCreate ||
      busy ||
      savedAt !== null ||
      !lines.length ||
      !totals ||
      (orderType === 'dine_in' && !tableId) ||
      (orderType === 'delivery' &&
        (!deliveryRecipient.trim() || !deliveryPhone.trim() || !deliveryAddress.trim())) ||
      autoSaveFailureSignatureRef.current === draftSignature
    )
      return;

    const scheduledSignature = draftSignature;
    const timer = window.setTimeout(() => {
      if (draftSignatureRef.current !== scheduledSignature) return;
      void saveDraftRef.current(true).catch((cause) => {
        autoSaveFailureSignatureRef.current = scheduledSignature;
        setError(readableError(cause, 'Order could not be saved automatically.'));
      });
    }, 700);
    return () => window.clearTimeout(timer);
  }, [
    accessToken,
    busy,
    canCreate,
    data,
    deliveryAddress,
    deliveryPhone,
    deliveryRecipient,
    draftSignature,
    lines.length,
    orderType,
    refresh,
    savedAt,
    tableId,
    totals,
    viewingPaidOrder,
  ]);

  async function beginCheckout() {
    try {
      const result = await saveDraft();
      const initial = result.totals.totalMinor;
      setPayments([
        { method: 'cash', amount: decimalInput(initial), tendered: decimalInput(initial) },
      ]);
      setPaymentOpen(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Draft could not be saved.');
    }
  }

  function paymentAmountSum(entries: PaymentEntry[]) {
    try {
      return entries.reduce((sum, entry) => sum + minorInput(entry.amount), 0n);
    } catch {
      return -1n;
    }
  }

  async function submitPayment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draftId || !totals || !canFinalize) return;
    let invoiceWindow: PrintTarget | null = null;
    if (grant.permissions.includes('printing.invoice')) {
      try {
        invoiceWindow = openPrintWindow();
      } catch {
        // Checkout must continue even if the OS print window cannot be opened.
      }
    }
    checkoutInFlightRef.current = true;
    setBusy(true);
    setError('');
    try {
      const parsed = payments.map((payment) => ({
        method: payment.method,
        amountMinor: minorInput(payment.amount),
        tenderedMinor: minorInput(payment.tendered),
      }));
      const invoice = await finalizeOrder(grant, draftId, totals.totalMinor, parsed, accessToken);
      await completePaidOrder(grant, draftId, accessToken);
      seenCompletedRef.current.add(`order:${draftId}`);
      setPaymentOpen(false);
      setNotice(`Order ${orderNumber ?? ''} completed. Preparing invoice…`);
      setLines([]);
      setDraftId(null);
      setOrderNumber(undefined);
      setSavedAt(null);
      setDiscount('');
      setDeliveryFee('');
      setDeliveryAddress('');
      setDeliveryRecipient('');
      setDeliveryPhone('');
      await refresh();
      if (invoice.alreadyFinalized) {
        invoiceWindow?.close();
        setNotice(
          `Order ${orderNumber ?? ''} is already complete; invoice was not automatically reprinted.`,
        );
      } else if (grant.permissions.includes('printing.invoice')) {
        await printInvoice(invoice.invoiceId, invoice.snapshot, invoiceWindow);
      } else {
        invoiceWindow?.close();
        setNotice('Order completed. Invoice was issued, but this account cannot print invoices.');
      }
    } catch (cause) {
      invoiceWindow?.close();
      setError(cause instanceof Error ? cause.message : 'Order finalization failed.');
    } finally {
      checkoutInFlightRef.current = false;
      setBusy(false);
    }
  }

  function confirmKitchenReprint(itemId: string) {
    const previous = data?.kitchenPrintJobs.some((job) => job.order_item_id === itemId);
    if (!previous) return undefined;
    if (!grant.permissions.includes('printing.kitchen.reprint'))
      throw new Error('Missing printing.kitchen.reprint permission.');
    if (
      !window.confirm(
        'This item was already sent to the kitchen. A duplicate may be prepared. Print it again?',
      )
    )
      throw new Error('Reprint cancelled.');
    const reason = window.prompt('Reason for reprinting this kitchen item?')?.trim();
    if (!reason) throw new Error('A reprint reason is required.');
    return reason;
  }

  async function printKitchenItem(itemId: string, savedOrderId?: string, reportToCaller = false) {
    if (!grant.permissions.includes('printing.kitchen')) {
      if (reportToCaller) throw new Error('Kitchen printing is not authorized for this user.');
      return setError('Kitchen printing is not authorized for this user.');
    }
    let printWindow: PrintTarget | null = null;
    let windowError: Error | null = null;
    try {
      printWindow = openPrintWindow();
    } catch (cause) {
      windowError = cause instanceof Error ? cause : new Error('Print window could not be opened.');
    }
    setBusy(true);
    setError('');
    try {
      let saved: { orderId: string };
      try {
        saved = savedOrderId
          ? { orderId: savedOrderId }
          : draftId && savedAt !== null
            ? { orderId: draftId }
            : await saveDraft(true, { purpose: 'kitchen_print' });
      } catch (cause) {
        if (cause instanceof Error && cause.message === OFFLINE_DELIVERY_KITCHEN_UNSAVED) {
          const ticket = await buildDraftKitchenTicketSnapshot(grant, currentDraftInput(), itemId);
          confirmKitchenReprint(itemId);
          if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
          await submitPrintDocument(
            printWindow,
            buildKitchenTicketHtml(ticket),
            `Kitchen-${ticket.orderNumber}-${ticket.productName}`,
            ticket.paperWidthMm,
          );
          setNotice(
            'Kitchen ticket opened in the Windows print dialog without requiring a customer address. This unsaved offline delivery print is not in app print history yet; add delivery details to save or invoice the order.',
          );
          return;
        }
        throw cause;
      }
      if (data?.dataSource === 'cloud') {
        if (!accessToken) throw new Error('Sign in online again to print this kitchen item.');
        const ticket = await loadCloudKitchenTicketSnapshot(accessToken, saved.orderId, itemId);
        confirmKitchenReprint(itemId);
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          buildKitchenTicketHtml(ticket),
          `Kitchen-${ticket.orderNumber}-${ticket.productName}`,
          ticket.paperWidthMm,
        );
        setNotice(
          'Kitchen ticket was submitted to the system print dialog. Physical printing is not confirmed, and cloud print history is not recorded yet.',
        );
        await refresh();
        return;
      }
      let job;
      try {
        job = await createKitchenPrintJob(grant, saved.orderId, itemId);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : '';
        const noPrinter = message.startsWith('Configure an active kitchen printer');
        if (noPrinter) {
          const ticket = await loadKitchenTicketSnapshot(grant, saved.orderId, itemId);
          confirmKitchenReprint(itemId);
          if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
          await submitPrintDocument(
            printWindow,
            buildKitchenTicketHtml(ticket),
            `Kitchen-${ticket.orderNumber}-${ticket.productName}`,
            ticket.paperWidthMm,
          );
          setNotice(
            'Kitchen ticket opened in the Windows print dialog. Choose an installed printer there; this print is not in app print history because no printer is configured.',
          );
          await refresh();
          return;
        }
        if (!(cause instanceof Error) || cause.message !== 'KITCHEN_REPRINT_CONFIRM_REQUIRED')
          throw cause;
        if (
          !window.confirm(
            'This item was already sent to the kitchen. A duplicate may be prepared. Reprint it?',
          )
        )
          throw new Error('Reprint cancelled.');
        const reason = window.prompt('Reason for reprinting this kitchen item?')?.trim() ?? '';
        if (!reason) throw new Error('A reprint reason is required.');
        job = await createKitchenPrintJob(grant, saved.orderId, itemId, reason);
      }
      try {
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          job.html,
          `Kitchen-${job.ticket.orderNumber}-${job.ticket.productName}`,
          job.ticket.paperWidthMm,
        );
        await recordKitchenPrintAttempt(grant, job.jobId, { status: 'submitted' });
        setNotice(
          'Kitchen ticket submitted to the system print dialog; paper output is not confirmed.',
        );
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Native print submission failed.';
        await recordKitchenPrintAttempt(grant, job.jobId, {
          status: 'failed',
          error: message,
          errorCode: 'os_submission_failed',
        });
        throw cause;
      }
      await refresh();
    } catch (cause) {
      printWindow?.close();
      if (reportToCaller) throw cause;
      setError(cause instanceof Error ? cause.message : 'Kitchen printing failed.');
    } finally {
      setBusy(false);
    }
  }

  async function printKitchenOrder() {
    if (!grant.permissions.includes('printing.kitchen')) {
      return setError('Kitchen printing is not authorized for this user.');
    }
    if (!data) return;
    const variantById = new Map(data.products.map((product) => [product.id, product]));
    const eligibleLines = lines.filter(
      (line) => variantById.get(line.variantId)?.kitchenPrintEnabled === true,
    );
    if (!eligibleLines.length) {
      setNotice('No items in this order have Kitchen Print enabled.');
      return;
    }
    const printedIds = new Set(data.kitchenPrintJobs.map((job) => job.order_item_id));
    const unprintedLines = eligibleLines.filter((line) => !printedIds.has(line.id));
    const targetLines = unprintedLines.length > 0 ? unprintedLines : eligibleLines;
    const isReprint = unprintedLines.length === 0;
    let reason = '';
    if (isReprint) {
      if (!grant.permissions.includes('printing.kitchen.reprint')) {
        return setError('Missing printing.kitchen.reprint permission to reprint kitchen items.');
      }
      if (
        !window.confirm('All kitchen items in this order were already sent. Reprint them together?')
      )
        return;
      reason = window.prompt('Reason for reprinting kitchen ticket?')?.trim() ?? '';
      if (!reason) return setError('A reprint reason is required.');
    }
    let printWindow: PrintTarget | null = null;
    let windowError: Error | null = null;
    try {
      printWindow = openPrintWindow();
    } catch (cause) {
      windowError = cause instanceof Error ? cause : new Error('Print window could not be opened.');
    }
    setBusy(true);
    setError('');
    try {
      let saved: { orderId: string };
      try {
        saved =
          draftId && savedAt !== null
            ? { orderId: draftId }
            : await saveDraft(true, { purpose: 'kitchen_print' });
      } catch (cause) {
        if (cause instanceof Error && cause.message === OFFLINE_DELIVERY_KITCHEN_UNSAVED) {
          const snapshots: Array<Awaited<ReturnType<typeof buildDraftKitchenTicketSnapshot>>> = [];
          for (const line of targetLines) {
            snapshots.push(
              await buildDraftKitchenTicketSnapshot(grant, currentDraftInput(), line.id),
            );
          }
          const combined = {
            ...snapshots[0]!,
            items: snapshots.map((t) => ({
              productName: t.productName,
              variantName: t.variantName,
              quantity: t.quantity,
              notes: t.notes ?? null,
              modifiers: t.modifiers,
            })),
          };
          if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
          await submitPrintDocument(
            printWindow,
            buildKitchenTicketHtml(combined),
            `Kitchen-${combined.orderNumber}`,
            combined.paperWidthMm,
          );
          setNotice(
            `${snapshots.length} kitchen item(s) opened together in the Windows print dialog without requiring a customer address.`,
          );
          return;
        }
        throw cause;
      }
      if (data.dataSource === 'cloud') {
        if (!accessToken) throw new Error('Sign in online again to print kitchen items.');
        const snapshots = [];
        for (const line of targetLines) {
          snapshots.push(await loadCloudKitchenTicketSnapshot(accessToken, saved.orderId, line.id));
        }
        const combined = {
          ...snapshots[0]!,
          items: snapshots.map((t) => ({
            productName: t.productName,
            variantName: t.variantName,
            quantity: t.quantity,
            notes: t.notes ?? null,
            modifiers: t.modifiers,
          })),
        };
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          buildKitchenTicketHtml(combined),
          `Kitchen-${combined.orderNumber}`,
          combined.paperWidthMm,
        );
        setNotice(
          `${snapshots.length} kitchen item(s) submitted together to the system print dialog.`,
        );
        await refresh();
        return;
      }
      const jobs: Array<Awaited<ReturnType<typeof createKitchenPrintJob>>> = [];
      let directSnapshots: Awaited<ReturnType<typeof loadKitchenTicketSnapshot>>[] | null = null;
      for (const line of targetLines) {
        try {
          jobs.push(
            await createKitchenPrintJob(grant, saved.orderId, line.id, reason || undefined),
          );
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : '';
          if (message.startsWith('Configure an active kitchen printer')) {
            directSnapshots = [];
            break;
          }
          if (cause instanceof Error && cause.message === 'KITCHEN_REPRINT_CONFIRM_REQUIRED') {
            if (!reason) {
              if (!window.confirm('Some items were already sent. Reprint them together?'))
                throw new Error('Reprint cancelled.');
              reason = window.prompt('Reason for reprinting kitchen ticket?')?.trim() ?? '';
              if (!reason) throw new Error('A reprint reason is required.');
            }
            jobs.push(await createKitchenPrintJob(grant, saved.orderId, line.id, reason));
          } else {
            throw cause;
          }
        }
      }
      if (directSnapshots !== null) {
        for (const line of targetLines) {
          directSnapshots.push(await loadKitchenTicketSnapshot(grant, saved.orderId, line.id));
        }
        const combined = {
          ...directSnapshots[0]!,
          items: directSnapshots.map((t) => ({
            productName: t.productName,
            variantName: t.variantName,
            quantity: t.quantity,
            notes: t.notes ?? null,
            modifiers: t.modifiers,
          })),
        };
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          buildKitchenTicketHtml(combined),
          `Kitchen-${combined.orderNumber}`,
          combined.paperWidthMm,
        );
        setNotice(
          `${directSnapshots.length} kitchen item(s) opened together in the Windows print dialog.`,
        );
        await refresh();
        return;
      }
      const combined = {
        ...jobs[0]!.ticket,
        items: jobs.map((job) => ({
          productName: job.ticket.productName,
          variantName: job.ticket.variantName,
          quantity: job.ticket.quantity,
          notes: job.ticket.notes ?? null,
          modifiers: job.ticket.modifiers,
        })),
      };
      try {
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          buildKitchenTicketHtml(combined),
          `Kitchen-${combined.orderNumber}`,
          combined.paperWidthMm,
        );
        for (const job of jobs) {
          await recordKitchenPrintAttempt(grant, job.jobId, { status: 'submitted' });
        }
        setNotice(`${jobs.length} kitchen item(s) submitted together to the system print dialog.`);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Native print submission failed.';
        for (const job of jobs) {
          await recordKitchenPrintAttempt(grant, job.jobId, {
            status: 'failed',
            error: message,
            errorCode: 'os_submission_failed',
          }).catch(() => undefined);
        }
        throw cause;
      }
      await refresh();
    } catch (cause) {
      printWindow?.close();
      setError(cause instanceof Error ? cause.message : 'Kitchen printing failed.');
    } finally {
      setBusy(false);
    }
  }

  async function printInvoice(
    invoiceId: string,
    cloudSnapshot?: CustomerInvoiceSnapshot,
    preopenedWindow?: PrintTarget | null,
    reportToCaller = false,
  ) {
    if (!grant.permissions.includes('printing.invoice')) {
      if (reportToCaller) throw new Error('Invoice printing is not authorized for this user.');
      return setError('Invoice printing is not authorized for this user.');
    }
    let printWindow: PrintTarget | null = preopenedWindow ?? null;
    let windowError: Error | null = null;
    if (!printWindow) {
      try {
        printWindow = openPrintWindow();
      } catch (cause) {
        windowError =
          cause instanceof Error ? cause : new Error('Print window could not be opened.');
      }
    }
    setBusy(true);
    setError('');
    try {
      if (cloudSnapshot && data?.dataSource === 'cloud') {
        const target = printWindow ?? openPrintWindow();
        await submitPrintDocument(
          target,
          buildCustomerInvoiceHtml(cloudSnapshot),
          `Invoice-${cloudSnapshot.invoiceNumber}`,
          cloudSnapshot.paperWidthMm,
        );
        setNotice('Invoice opened in the Windows print dialog. Choose an installed printer there.');
        return;
      }
      let job;
      try {
        job = await createInvoicePrintJob(grant, invoiceId);
      } catch (cause) {
        if (cause instanceof InvoicePrinterConfigurationError) {
          if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
          await submitPrintDocument(
            printWindow,
            buildCustomerInvoiceHtml(cause.snapshot),
            `Invoice-${cause.snapshot.invoiceNumber}`,
            cause.snapshot.paperWidthMm,
          );
          setNotice(
            'Invoice opened in the Windows print dialog. Choose an installed printer there; this print is not in app print history because no printer is configured.',
          );
          return;
        }
        if (!(cause instanceof Error) || cause.message !== 'INVOICE_REPRINT_CONFIRM_REQUIRED')
          throw cause;
        if (
          !window.confirm(
            'This invoice was already printed. Reprinting may create a duplicate customer copy. Continue?',
          )
        )
          throw new Error('Reprint cancelled.');
        const reason = window.prompt('Reason for reprinting this invoice?')?.trim() ?? '';
        if (!reason) throw new Error('A reprint reason is required.');
        job = await createInvoicePrintJob(grant, invoiceId, reason);
      }
      try {
        if (!printWindow) throw windowError ?? new Error('Print window could not be opened.');
        await submitPrintDocument(
          printWindow,
          job.html,
          `Invoice-${job.snapshot.invoiceNumber}`,
          job.snapshot.paperWidthMm,
        );
        await recordInvoicePrintAttempt(grant, job.jobId, { status: 'submitted' });
        setNotice('Invoice submitted to the system print dialog; paper output is not confirmed.');
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Native print submission failed.';
        await recordInvoicePrintAttempt(grant, job.jobId, {
          status: 'failed',
          error: message,
          errorCode: 'os_submission_failed',
        });
        throw cause;
      }
      await refresh();
    } catch (cause) {
      printWindow?.close();
      if (reportToCaller) throw cause;
      setError(cause instanceof Error ? cause.message : 'Invoice printing failed.');
    } finally {
      setBusy(false);
    }
  }

  async function reopenDraft(orderId: string) {
    setBusy(true);
    setError('');
    setNotice('Loading selected order…');
    try {
      if (data?.dataSource === 'cloud' && (!navigator.onLine || !accessToken))
        throw new Error('Reconnect to the ERP to open this cloud order.');
      const { input, savedAt: actualSavedAt } = await loadDraft(grant, orderId, accessToken);
      setViewingPaidOrder(null);
      setDraftId(input.orderId);
      setOrderNumber(input.orderNumber);
      setOrderType(input.orderType);
      setTableId(input.orderType === 'dine_in' ? (input.tableId ?? '') : '');
      setCustomer(input.customer);
      setCustomerSearch(input.customer?.name ?? '');
      setCustomerMatches([]);
      setDeliveryRecipient(input.orderType === 'delivery' ? input.deliveryRecipient : '');
      setDeliveryPhone(input.orderType === 'delivery' ? input.deliveryPhone : '');
      setDeliveryAddress(input.orderType === 'delivery' ? input.deliveryAddress : '');
      setDeliveryFee(
        input.orderType === 'delivery' && input.deliveryFeeMinor > 0n
          ? decimalInput(input.deliveryFeeMinor)
          : '',
      );
      setDiscount(decimalInput(input.discountMinor));
      autoSaveFailureSignatureRef.current = '';
      setLines(input.lines);
      const savedTax = input.lines[0];
      if (savedTax) {
        const matchedTax = data?.taxRates.find(
          (rate) =>
            rate.name === savedTax.taxRateName &&
            rate.rateBasisPoints === savedTax.taxRateBasisPoints,
        );
        setTaxRateId(matchedTax?.id ?? '');
      }
      setSavedAt(formatLocalTime(actualSavedAt));
      setNotice(`Draft ${input.orderNumber} reopened.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Draft could not be opened.');
    } finally {
      setBusy(false);
    }
  }

  async function openPaidOrder(
    order: Omit<PosOrderSummary, 'status'> & { status: 'finalized' | 'completed' | 'voided' },
  ) {
    if (!data) return;
    setBusy(true);
    setError('');
    setNotice('Loading paid order…');
    try {
      let input: DraftInput;
      let snapshot: CustomerInvoiceSnapshot | undefined;
      let persistedTotals: {
        lineTotalsMinor: number[];
        subtotalMinor: number;
        taxMinor: number;
        deliveryFeeMinor: number;
        totalMinor: number;
      };
      if (data.dataSource === 'cloud') {
        if (!order.invoice_id || !order.invoice_snapshot)
          throw new Error('This cloud invoice has no saved snapshot to display.');
        snapshot = cloudInvoicePrintSnapshot(order.invoice_snapshot);
        persistedTotals = {
          lineTotalsMinor: snapshot.lines.map((line) => line.lineTotalMinor),
          subtotalMinor: snapshot.subtotalMinor,
          taxMinor: snapshot.taxMinor,
          deliveryFeeMinor: snapshot.deliveryFeeMinor,
          totalMinor: snapshot.totalMinor,
        };
        const savedSnapshot =
          typeof order.invoice_snapshot === 'string'
            ? (JSON.parse(order.invoice_snapshot) as Record<string, unknown>)
            : (order.invoice_snapshot as Record<string, unknown>);
        const savedItems = Array.isArray(savedSnapshot.items) ? savedSnapshot.items : [];
        input = {
          orderId: order.id,
          orderNumber: snapshot.orderNumber,
          orderType: snapshot.orderType as DraftInput['orderType'],
          tableId: data.tables.find((table) => table.code === snapshot!.tableCode)?.id ?? null,
          customer: snapshot.customerName
            ? {
                id: '',
                name: snapshot.customerName,
                phone: snapshot.customerPhone ?? null,
                email: null,
              }
            : null,
          deliveryRecipient: '',
          deliveryPhone: snapshot.customerPhone ?? '',
          deliveryAddress: '',
          deliveryFeeMinor: BigInt(snapshot.deliveryFeeMinor),
          discountMinor: BigInt(snapshot.discountMinor),
          taxRate: null,
          lines: snapshot.lines.map((line, index) => ({
            id: crypto.randomUUID(),
            variantId: '',
            productName: line.productName,
            variantName: line.variantName,
            quantity: line.quantity,
            unitPriceMinor: BigInt(line.unitPriceMinor),
            taxRateBasisPoints: 0,
            taxRateName: line.taxName ?? null,
            notes: String((savedItems[index] as Record<string, unknown> | undefined)?.notes ?? ''),
            modifiers: (line.modifiers ?? []).map((mod, modIndex) => ({
              id: `${order.id}-${index}-mod-${modIndex}`,
              name: mod.name,
              priceDeltaMinor: BigInt(mod.priceDeltaMinor ?? 0),
            })),
          })),
        };
      } else {
        if (!order.invoice_id) throw new Error('The paid order has no invoice yet.');
        const loaded = await loadPaidOrderLocal(grant, order.id);
        input = loaded.input;
        persistedTotals = {
          lineTotalsMinor: loaded.lineTotalsMinor,
          subtotalMinor: loaded.subtotalMinor,
          taxMinor: loaded.taxMinor,
          deliveryFeeMinor: Number(loaded.input.deliveryFeeMinor),
          totalMinor: loaded.totalMinor,
        };
      }
      setDraftId(input.orderId);
      setOrderNumber(input.orderNumber);
      setOrderType(input.orderType);
      setTableId(input.tableId ?? '');
      setCustomer(input.customer);
      setDeliveryRecipient(input.deliveryRecipient);
      setDeliveryPhone(input.deliveryPhone);
      setDeliveryAddress(input.deliveryAddress);
      setDeliveryFee(decimalInput(input.deliveryFeeMinor));
      setDiscount(decimalInput(input.discountMinor));
      setLines(input.lines);
      setTaxRateId('');
      setSavedAt(snapshot ? formatLocalTime(snapshot.issuedAt) : 'Paid order');
      setViewingPaidOrder({
        invoiceId: order.invoice_id!,
        status: order.status,
        ...persistedTotals,
        ...(snapshot ? { snapshot } : {}),
      });
      setNotice(
        order.status === 'voided'
          ? 'Voided & refunded order opened in view-only mode.'
          : order.status === 'completed'
            ? 'Completed order opened in view-only mode.'
            : 'Paid order opened in view-only mode.',
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Paid order could not be opened.');
    } finally {
      setBusy(false);
    }
  }

  async function submitVoidOrder(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!viewingPaidOrder || !draftId || voidInFlightRef.current) return;
    if (viewingPaidOrder.status === 'voided') return;
    if (!grant.permissions.includes('pos.order.void')) {
      setVoidError('You do not have permission to void orders.');
      return;
    }
    const trimmed = voidReason.trim();
    if (!trimmed) {
      setVoidError('Enter a reason before voiding and refunding this order.');
      return;
    }
    voidInFlightRef.current = true;
    setBusy(true);
    setVoidError('');
    setError('');
    try {
      if (data?.dataSource === 'cloud') {
        if (!navigator.onLine || !accessToken) {
          throw new Error('Reconnect to the ERP to void this cloud order.');
        }
        await voidCloudOrder(grant, accessToken, draftId, trimmed);
        setNotice(
          `Order ${orderNumber ?? ''} voided and refunded in the cloud; stock movements reversed.`,
        );
      } else {
        await voidOrder(grant, draftId, trimmed);
        setNotice(
          navigator.onLine
            ? `Order ${orderNumber ?? ''} voided and refunded locally; stock reversed and queued to sync.`
            : `Order ${orderNumber ?? ''} voided and refunded offline; stock reversed and queued for sync.`,
        );
      }
      setViewingPaidOrder((current) => (current ? { ...current, status: 'voided' } : current));
      setVoidModalOpen(false);
      setVoidReason('');
      setOrdersRefreshKey((k) => k + 1);
      await refresh();
      if (data?.dataSource !== 'cloud' && navigator.onLine) {
        void runSync();
      }
    } catch (cause) {
      setVoidError(readableError(cause, 'Order could not be voided.'));
    } finally {
      voidInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function submitCustomer(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data) return;
    const values = new FormData(event.currentTarget);
    try {
      const details = {
        name: String(values.get('name')),
        phone: String(values.get('phone')),
        email: String(values.get('email')),
      };
      let saved: PosCustomer;
      if (editingCustomer && customer) {
        saved = {
          ...customer,
          ...details,
          phone: details.phone || null,
          email: details.email || null,
        };
        await updateCustomer(grant, saved, accessToken);
      } else saved = await createCustomer(grant, details, accessToken);
      setCustomer(saved);
      setSavedAt(null);
      setCustomerSearch(saved.name);
      setNewCustomerOpen(false);
      setEditingCustomer(false);
      await refresh();
    } catch (cause) {
      setError(readableError(cause, 'Customer could not be saved.'));
    }
  }

  function chooseCustomer(next: PosCustomer) {
    setSavedAt(null);
    setNotice('');
    setCustomer(next);
    setCustomerSearch(next.name);
    setCustomerMatches([]);
    if (orderType === 'delivery') {
      setDeliveryRecipient(next.name);
      setDeliveryPhone(next.phone ?? '');
    }
  }

  async function searchForCustomer(value: string) {
    setSavedAt(null);
    setCustomerSearch(value);
    setCustomer(null);
    if (!value.trim()) {
      setCustomerMatches([]);
      return;
    }
    try {
      setCustomerMatches(await searchCustomers(grant, value, accessToken));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Customer lookup failed.');
    }
  }

  if (loading)
    return (
      <div className="state-shell">
        <div className="loading-spinner" />
        <h2>Loading your branch</h2>
        <p>Connecting to the ERP and loading branch data…</p>
      </div>
    );
  if (loadError && !data)
    return (
      <div className="state-shell">
        <div className="loading-spinner" />
        <h2>{navigator.onLine ? 'Connecting to the ERP' : 'Waiting for connection'}</h2>
        <p>
          {navigator.onLine
            ? 'Branch data will load automatically.'
            : 'The POS will reconnect automatically.'}
        </p>
      </div>
    );
  if (!data)
    return (
      <div className="state-shell">
        <div className="loading-spinner" />
        <h2>Loading your branch</h2>
        <p>Branch data will load automatically.</p>
      </div>
    );
  if (!grant.permissions.includes('pos.access'))
    return (
      <div className="state-shell state-error">
        <p className="eyebrow">ACCESS DENIED</p>
        <h1>POS permission required</h1>
        <p>
          Your signed authorization does not include <code>pos.access</code>.
        </p>
        <button className="button button-secondary" onClick={onLogout}>
          Sign out
        </button>
      </div>
    );

  const navigate = (page: ManagementPageName | 'inventory' | 'printing' | null) => {
    setDashboardOpen(page !== null);
    setInventoryOpen(page === 'inventory');
    setPrintingOpen(page === 'printing');
    setManagementPage(page === 'inventory' || page === 'printing' ? null : page);
  };
  const dashboardItems: Array<{
    id: ManagementPageName | 'inventory' | 'printing';
    label: string;
    icon: Parameters<typeof NavigationIcon>[0]['name'];
    visible: boolean;
  }> = [
    { id: 'orders', label: 'Orders', icon: 'orders', visible: true },
    {
      id: 'inventory',
      label: 'Inventory',
      icon: 'inventory',
      visible: grant.permissions.includes('inventory.view'),
    },
    {
      id: 'reports',
      label: 'Reports',
      icon: 'reports',
      visible:
        grant.permissions.includes('reports.view') &&
        grant.permissions.includes('inventory.cost.view'),
    },
    {
      id: 'expenses',
      label: 'Expenses',
      icon: 'expenses',
      visible: grant.permissions.includes('expenses.view'),
    },
    {
      id: 'branches',
      label: 'Branches',
      icon: 'branch',
      visible: grant.permissions.includes('branches.assign'),
    },
    {
      id: 'users',
      label: 'Users',
      icon: 'users',
      visible: grant.permissions.includes('users.view'),
    },
    {
      id: 'recipes',
      label: 'Recipes',
      icon: 'recipes',
      visible: grant.permissions.includes('recipes.view'),
    },
    {
      id: 'printing',
      label: 'Printing',
      icon: 'printer',
      visible:
        grant.permissions.includes('printing.settings') ||
        grant.permissions.includes('printing.history.view'),
    },
  ];
  const visibleDashboardItems = dashboardItems.filter((item) => item.visible);
  const activeDashboardId: ManagementPageName | 'inventory' | 'printing' | null = inventoryOpen
    ? 'inventory'
    : printingOpen
      ? 'printing'
      : managementPage;
  const header = (
    <header className="topbar">
      <button
        className="brand-lockup brand-home"
        title="POS home"
        aria-label="POS home"
        aria-current={!dashboardOpen ? 'page' : undefined}
        onClick={() => navigate(null)}
      >
        <div className="restaurant-logo" aria-hidden="true">
          <NavigationIcon name="logo" />
        </div>
        <strong title={data.context.restaurant_name}>{data.context.restaurant_name}</strong>
      </button>
      <div className="branch-pill">
        <strong>
          {grant.branches.find((branch) => branch.id === grant.branchId)?.name ??
            data.context.branch_code}
        </strong>
      </div>
      <div className="topbar-spacer" />
      <button
        type="button"
        className="header-dashboard-button"
        aria-current={dashboardOpen ? 'page' : undefined}
        onClick={() =>
          dashboardOpen ? navigate(null) : navigate(visibleDashboardItems[0]?.id ?? 'orders')
        }
      >
        <NavigationIcon name={dashboardOpen ? 'pos' : 'orders'} />
        <span>{dashboardOpen ? 'POS' : 'Dashboard'}</span>
      </button>
      <div className="sync-control">
        <div className="sync-pill-shell">
          <button
            type="button"
            className="sync-status-pill"
            aria-expanded={syncPanelOpen}
            aria-live="polite"
            title={syncState.lastError || syncState.message || 'Synchronization status'}
            onClick={() => setSyncPanelOpen((open) => !open)}
          >
            <span
              className={
                syncState.offline
                  ? 'status-dot offline'
                  : syncState.failed > 0
                    ? 'status-dot warn'
                    : 'status-dot online'
              }
            />
            <span className="sync-status-label">
              {syncState.busy
                ? 'Syncing…'
                : syncState.offline
                  ? 'Offline'
                  : syncState.lastSuccessAt
                    ? `Synced ${new Date(syncState.lastSuccessAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : 'Ready'}
            </span>
            {(syncState.pending > 0 || syncState.pendingMaterialization > 0) && (
              <small className="sync-badge">
                ↑{syncState.pending + syncState.pendingMaterialization}
              </small>
            )}
            {syncState.pendingDownload > 0 && (
              <small className="sync-badge">↓{syncState.pendingDownload}</small>
            )}
            {syncState.failed > 0 && (
              <small className="sync-badge sync-badge-error">!{syncState.failed}</small>
            )}
          </button>
          <button
            type="button"
            className="sync-refresh-icon"
            disabled={syncState.busy}
            title="Refresh sync"
            aria-label="Refresh sync"
            onClick={() => void runSync({ manual: true })}
          >
            <svg
              className={syncState.busy ? 'spin' : undefined}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
          </button>
        </div>
        {syncPanelOpen && (
          <div className="sync-popover" role="region" aria-label="Sync details">
            <div className="sync-popover-row">
              <strong>Sync status</strong>
              <button
                type="button"
                className="sync-popover-close"
                aria-label="Close sync details"
                onClick={() => setSyncPanelOpen(false)}
              >
                ×
              </button>
            </div>
            <p className="sync-popover-msg">
              {syncState.message || (syncState.offline ? 'Offline' : 'Up to date.')}
            </p>
            <dl className="sync-popover-stats">
              <div>
                <dt>Pending upload</dt>
                <dd>{syncState.pending}</dd>
              </div>
              <div>
                <dt>Awaiting cloud apply</dt>
                <dd>{syncState.pendingMaterialization}</dd>
              </div>
              <div>
                <dt>Pending download</dt>
                <dd>{syncState.pendingDownload}</dd>
              </div>
              <div>
                <dt>Unresolved errors</dt>
                <dd>{syncState.failed}</dd>
              </div>
            </dl>
            {syncErrors.length > 0 && (
              <ul className="sync-error-list">
                {syncErrors.slice(0, 5).map((item) => (
                  <li key={item.event_id + item.error_code}>
                    <strong>{item.error_code}</strong>: {item.message}
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              className="button button-secondary button-wide"
              disabled={syncState.busy || syncState.offline}
              onClick={() => void runSync({ manual: true })}
            >
              {syncState.busy ? 'Syncing…' : 'Retry sync'}
            </button>
          </div>
        )}
      </div>
      <div className="clock-block">
        <strong>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>
        <span>
          {clock.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}
        </span>
      </div>
      <div className="user-chip">
        <div>
          <strong>{grant.name}</strong>
          <small>{grant.roles.join(', ') || 'POS User'}</small>
        </div>
      </div>
      <button
        className="header-icon-button"
        title="Sign out"
        aria-label="Sign out"
        onClick={onLogout}
      >
        <Icon name="logout" />
      </button>
    </header>
  );
  const renderScreen = () => {
    if (inventoryOpen) return <InventoryApp grant={grant} accessToken={accessToken} />;
    if (printingOpen) {
      const cloudInvoices =
        data?.dataSource === 'cloud'
          ? data.finalizedOrders.flatMap((order) => {
              if (!order.invoice_id || !order.invoice_snapshot) return [];
              try {
                const snapshot = cloudInvoicePrintSnapshot(order.invoice_snapshot);
                return [
                  {
                    id: order.invoice_id,
                    invoice_number: snapshot.invoiceNumber,
                    order_number: snapshot.orderNumber,
                    issued_at: snapshot.issuedAt,
                  },
                ];
              } catch {
                return [];
              }
            })
          : undefined;
      return (
        <PrintingApp
          grant={grant}
          cloudInvoices={cloudInvoices}
          onPrintInvoice={(id) => {
            const order =
              data?.dataSource === 'cloud'
                ? data.finalizedOrders.find((entry) => entry.invoice_id === id)
                : undefined;
            if (data?.dataSource === 'cloud' && !order?.invoice_snapshot)
              return Promise.reject(new Error('The cloud invoice snapshot is unavailable.'));
            return printInvoice(
              id,
              order ? cloudInvoicePrintSnapshot(order.invoice_snapshot) : undefined,
              undefined,
              true,
            );
          }}
          onPrintKitchen={(orderId, itemId) => printKitchenItem(itemId, orderId, true)}
        />
      );
    }
    if (managementPage === 'reports') return <ProfitReportView load={loadProfitReport} />;
    if (managementPage === 'expenses')
      return (
        <ExpensesPanel
          token={accessToken}
          canCreate={grant.permissions.includes('expenses.create')}
        />
      );
    if (managementPage === 'branches' || managementPage === 'users' || managementPage === 'recipes')
      return (
        <ManagementPage
          key={managementPage}
          page={managementPage}
          grant={grant}
          token={accessToken}
        />
      );
    if (managementPage === 'orders')
      return (
        <OrdersPage
          grant={grant}
          token={accessToken}
          tables={data.tables}
          refreshKey={ordersRefreshKey}
          onOpen={(order) => {
            navigate(null);
            if (order.status === 'draft') void reopenDraft(order.id);
            else void openPaidOrder({ ...order, status: order.status });
          }}
        />
      );
    return (
      <>
        <div className="order-toolbar">
          <div className="order-type-switch" aria-label="Order type">
            {(
              [
                ['dine_in', 'Dine in', 'utensils'],
                ['takeaway', 'Takeaway', 'bag'],
                ['delivery', 'Delivery', 'bike'],
              ] as const
            ).map(([type, label, icon]) => (
              <button
                key={type}
                className={orderType === type ? 'selected' : ''}
                disabled={!!viewingPaidOrder}
                onClick={() => changeOrderType(type)}
              >
                <Icon name={icon} />
                {label}
              </button>
            ))}
          </div>
          {orderType === 'dine_in' && (
            <label className="table-select">
              <Icon name="table" />
              <select
                value={tableId}
                disabled={!!viewingPaidOrder}
                onChange={(event) => {
                  setTableId(event.target.value);
                  setSavedAt(null);
                }}
              >
                <option value="">Select table</option>
                {data.tables.map((table) => (
                  <option
                    key={table.id}
                    value={table.id}
                    disabled={table.occupied && table.id !== tableId}
                  >
                    {table.code} · {table.capacity} seats{table.occupied ? ' · occupied' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            className="button button-secondary new-order-button"
            disabled={busy || paymentOpen}
            onClick={startNewOrder}
          >
            <Icon name="plus" />
            New order
          </button>
          <div className="toolbar-status">
            <span className="order-number-label">
              {orderNumber ? `Order ${orderNumber}` : 'New order'}
            </span>
            <span className={savedAt ? 'saved-tag' : 'unsaved-tag'}>
              {busy && lines.length ? 'Saving…' : savedAt ? `Saved ${savedAt}` : 'Unsaved changes'}
            </span>
          </div>
        </div>

        <main className="pos-workspace">
          <section className="menu-panel">
            <div className="menu-heading">
              <div>
                <p className="eyebrow">BRANCH MENU</p>
                <h1>Choose items</h1>
              </div>
              <button
                className="icon-button refresh-button"
                onClick={() => void refresh()}
                title="Refresh local catalog"
              >
                <Icon name="refresh" />
              </button>
            </div>
            <div className="menu-tools">
              <label className="search-field">
                <Icon name="search" />
                <input
                  ref={searchRef}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search menu items…"
                />
                <kbd>/</kbd>
              </label>
            </div>
            <nav className="category-strip" aria-label="Product categories">
              <button
                className={activeCategory === 'all' ? 'active' : ''}
                onClick={() => setActiveCategory('all')}
              >
                All items
              </button>
              {data.categories.map((category) => (
                <button
                  className={activeCategory === category.id ? 'active' : ''}
                  key={category.id}
                  onClick={() => setActiveCategory(category.id)}
                >
                  {category.name}
                </button>
              ))}
            </nav>
            {filteredProducts.length ? (
              <div className="product-grid">
                {filteredProducts.map((product) => (
                  <button
                    key={product.id}
                    className={`product-card ${!product.available ? 'unavailable' : ''}`}
                    disabled={!product.available || busy || !canCreate || !!viewingPaidOrder}
                    onClick={() => selectProduct(product)}
                  >
                    <span className="product-art">
                      <span>{product.productName.slice(0, 1).toUpperCase()}</span>
                      {product.available ? (
                        <i className="available-indicator" />
                      ) : (
                        <em>Out of stock</em>
                      )}
                    </span>
                    <span className="product-category">{product.categoryName}</span>
                    <strong>{product.productName}</strong>
                    <small>{product.name}</small>
                    {!!product.modifierGroups?.length && (
                      <small className="product-mod-hint">Options available</small>
                    )}
                    <span className="product-price">{formatMoney(product.priceMinor)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="empty-menu">
                <div className="empty-menu-icon">
                  <Icon name="search" />
                </div>
                <h3>{data.products.length ? 'No matching items' : 'No menu configured'}</h3>
                <p>
                  {data.products.length
                    ? 'Try another search or category.'
                    : data.dataSource === 'cloud'
                      ? 'The cloud database has no active products for this organization yet.'
                      : 'No products are available in the local offline data.'}
                </p>
              </div>
            )}
            <div className="drafts-panel">
              <div className="drafts-heading">
                <h3>Active orders</h3>
                <span>{data.drafts.length}</span>
              </div>
              {data.drafts.length ? (
                <div className="draft-list">
                  {data.drafts.map((draft) => (
                    <button
                      type="button"
                      key={draft.id}
                      onClick={() => void reopenDraft(draft.id)}
                      disabled={busy}
                      className={draft.id === draftId ? 'current' : ''}
                    >
                      <span>
                        <strong>
                          {orderTitle(
                            draft.customer_name_snapshot,
                            data.tables.find((table) => table.id === draft.dining_table_id)?.code,
                            draft.order_type.replace('_', ' '),
                          )}
                        </strong>
                        <small>
                          {draft.order_number}
                          {' · '}
                          {new Date(draft.updated_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </small>
                      </span>
                      <b>{formatMoney(draft.total_minor)}</b>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="empty-drafts">Saved active orders appear here.</p>
              )}
            </div>
          </section>

          <aside className={`ticket-panel ${viewingPaidOrder ? 'paid-order-view' : ''}`}>
            {viewingPaidOrder && (
              <div className="read-only-banner">
                {viewingPaidOrder.status === 'voided'
                  ? 'Voided & refunded · View only'
                  : viewingPaidOrder.status === 'completed'
                    ? 'Completed order · View only'
                    : 'Paid order · View only'}
              </div>
            )}
            <div className="ticket-meta">
              <div className="meta-control customer-control">
                <span className="customer-avatar">
                  {customer?.name.slice(0, 1).toUpperCase() ?? '＋'}
                </span>
                <input
                  value={viewingPaidOrder ? (customer?.name ?? '') : customerSearch}
                  disabled={!!viewingPaidOrder}
                  onChange={(event) => void searchForCustomer(event.target.value)}
                  placeholder="Add customer (optional)"
                  aria-label="Search customer"
                />
                {customer && grant.permissions.includes('customers.update') && (
                  <button
                    className="edit-customer-link"
                    disabled={!!viewingPaidOrder}
                    onClick={() => {
                      setEditingCustomer(true);
                      setNewCustomerOpen(true);
                    }}
                  >
                    Edit
                  </button>
                )}
                {customer && (
                  <button
                    className="clear-customer"
                    disabled={!!viewingPaidOrder}
                    onClick={() => {
                      setSavedAt(null);
                      setCustomer(null);
                      setCustomerSearch('');
                    }}
                  >
                    ×
                  </button>
                )}
                {customerMatches.length > 0 && (
                  <div className="customer-popover">
                    {customerMatches.map((match) => (
                      <button key={match.id} onClick={() => chooseCustomer(match)}>
                        <strong>{match.name}</strong>
                        <small>{match.phone || match.email}</small>
                      </button>
                    ))}
                  </div>
                )}
                {customerSearch.trim() && !customer && (
                  <button
                    className="add-customer-link"
                    disabled={!!viewingPaidOrder}
                    onClick={() => setNewCustomerOpen(true)}
                  >
                    Create new
                  </button>
                )}
              </div>
            </div>
            {orderType === 'delivery' && (
              <div className="delivery-fields">
                <label>
                  Recipient
                  <input
                    disabled={!!viewingPaidOrder}
                    value={deliveryRecipient}
                    onChange={(event) => {
                      setDeliveryRecipient(event.target.value);
                      setSavedAt(null);
                    }}
                    placeholder="Recipient name"
                  />
                </label>
                <label>
                  Phone
                  <input
                    disabled={!!viewingPaidOrder}
                    value={deliveryPhone}
                    onChange={(event) => {
                      setDeliveryPhone(event.target.value);
                      setSavedAt(null);
                    }}
                    placeholder="Phone number"
                  />
                </label>
                <label className="address-field">
                  Delivery address
                  <textarea
                    readOnly={!!viewingPaidOrder}
                    value={deliveryAddress}
                    onChange={(event) => {
                      setDeliveryAddress(event.target.value);
                      setSavedAt(null);
                    }}
                    placeholder="Street, area, city"
                    rows={2}
                  />
                </label>
                <label>
                  Delivery fee
                  <input
                    disabled={!!viewingPaidOrder}
                    value={deliveryFee}
                    onChange={(event) => {
                      setDeliveryFee(event.target.value);
                      setSavedAt(null);
                    }}
                    inputMode="decimal"
                    placeholder="0.00"
                  />
                </label>
              </div>
            )}
            <div className="ticket-columns">
              <span>Item</span>
              <span>Qty</span>
              <span>Total</span>
            </div>
            <div className="ticket-lines">
              {lines.length ? (
                lines.map((line, index) => {
                  const lineTotal =
                    (viewingPaidOrder
                      ? BigInt(viewingPaidOrder.lineTotalsMinor[index] ?? 0)
                      : totals?.lines.find((candidate) => candidate.id === line.id)?.totalMinor) ??
                    0n;
                  return (
                    <article className="ticket-line" key={line.id}>
                      <div className="line-main">
                        <strong>{line.productName}</strong>
                        <small>
                          {line.variantName} · {formatMoney(line.unitPriceMinor)}
                        </small>
                        {(() => {
                          const print = data.kitchenPrintJobs.find(
                            (job) => job.order_item_id === line.id,
                          );
                          const kitchenEnabled =
                            data.products.find((p) => p.id === line.variantId)
                              ?.kitchenPrintEnabled === true;
                          return print ? (
                            <small className={`kitchen-print-status ${print.status}`}>
                              {print.status === 'submitted'
                                ? 'Submitted · output unconfirmed'
                                : print.status === 'failed'
                                  ? `Failed · ${print.error_details ?? 'retry available'}`
                                  : print.status}
                            </small>
                          ) : (
                            <small
                              className={`kitchen-print-status${kitchenEnabled ? ' enabled' : ''}`}
                            >
                              {kitchenEnabled
                                ? 'Not printed · Kitchen print'
                                : 'Not printed · Kitchen print off'}
                            </small>
                          );
                        })()}
                        {line.modifiers.map((modifier) => (
                          <small className="modifier-label" key={modifier.id}>
                            + {modifier.name}
                            {modifier.priceDeltaMinor !== 0n
                              ? ` (+${formatMoney(modifier.priceDeltaMinor)})`
                              : ''}
                          </small>
                        ))}
                        {!viewingPaidOrder &&
                          !data.kitchenPrintJobs.some((job) => job.order_item_id === line.id) &&
                          Boolean(
                            data.products.find((p) => p.id === line.variantId)?.modifierGroups
                              ?.length,
                          ) && (
                            <button
                              type="button"
                              className="modifier-edit-button"
                              onClick={() => openLineModifiers(line)}
                            >
                              Edit modifiers
                            </button>
                          )}
                        <textarea
                          value={line.notes}
                          readOnly={!!viewingPaidOrder}
                          onChange={(event) => updateNote(line.id, event.target.value)}
                          rows={1}
                          placeholder="Add item note"
                          aria-label={`Note for ${line.productName}`}
                        />
                      </div>
                      <div className="quantity-control">
                        <button
                          disabled={line.quantity <= 1 || !!viewingPaidOrder}
                          onClick={() => quantity(line.id, -1)}
                          aria-label="Decrease quantity"
                        >
                          <Icon name="minus" />
                        </button>
                        <span>{line.quantity}</span>
                        <button
                          disabled={!!viewingPaidOrder}
                          onClick={() => quantity(line.id, 1)}
                          aria-label="Increase quantity"
                        >
                          <Icon name="plus" />
                        </button>
                      </div>
                      <div className="line-price">
                        <strong>{formatMoney(lineTotal)}</strong>
                        <button
                          className="remove-line"
                          disabled={!!viewingPaidOrder}
                          onClick={() => quantity(line.id, -line.quantity)}
                          aria-label={`Remove ${line.productName}`}
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    </article>
                  );
                })
              ) : (
                <div className="empty-ticket">
                  <div className="empty-ticket-icon">
                    <Icon name="bag" />
                  </div>
                  <strong>Your ticket is empty</strong>
                  <span>Choose menu items to start an order.</span>
                </div>
              )}
            </div>
            <div className="ticket-summary">
              <label className="tax-picker">
                <span>Tax rate</span>
                <select
                  value={taxRateId}
                  disabled={!!viewingPaidOrder}
                  onChange={(event) => {
                    const rate =
                      data.taxRates.find((entry) => entry.id === event.target.value) ?? null;
                    setTaxRateId(event.target.value);
                    setLines((current) =>
                      current.map((line) => ({
                        ...line,
                        taxRateBasisPoints: rate?.rateBasisPoints ?? 0,
                        taxRateName: rate?.name ?? null,
                      })),
                    );
                    setSavedAt(null);
                  }}
                >
                  <option value="">No tax</option>
                  {data.taxRates.map((rate) => (
                    <option key={rate.id} value={rate.id}>
                      {rate.name} · {(rate.rateBasisPoints / 100).toFixed(2)}%
                    </option>
                  ))}
                </select>
              </label>
              {canDiscount && (data.discountPresets?.length ?? 0) > 0 && (
                <label className="tax-picker">
                  <span>Discount preset</span>
                  <select
                    aria-label="Discount preset"
                    defaultValue=""
                    disabled={!!viewingPaidOrder || !lines.length}
                    onChange={(event) => {
                      const preset = data.discountPresets?.find(
                        (entry) => entry.id === event.target.value,
                      );
                      if (!preset || !totals) return;
                      let computed =
                        preset.discountType === 'fixed'
                          ? BigInt(preset.value)
                          : (totals.subtotalMinor * BigInt(preset.value) + 5000n) / 10000n;
                      if (preset.maxDiscountMinor && computed > BigInt(preset.maxDiscountMinor)) {
                        computed = BigInt(preset.maxDiscountMinor);
                      }
                      if (computed > totals.subtotalMinor) computed = totals.subtotalMinor;
                      setDiscount(decimalInput(computed));
                      setSavedAt(null);
                    }}
                  >
                    <option value="">Custom / none</option>
                    {data.discountPresets!.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name} (
                        {preset.discountType === 'percent'
                          ? `${(Number(preset.value) / 100).toFixed(2)}%`
                          : formatMoney(BigInt(preset.value))}
                        )
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className={`discount-control ${canDiscount ? '' : 'disabled'}`}>
                <span>Discount</span>
                <span className="currency-input">
                  PKR{' '}
                  <input
                    aria-label="Order discount amount"
                    disabled={!canDiscount || !!viewingPaidOrder}
                    value={discount}
                    onChange={(event) => {
                      setDiscount(event.target.value);
                      setSavedAt(null);
                    }}
                    inputMode="decimal"
                    placeholder="0.00"
                  />
                </span>
              </label>
              <div className="summary-row">
                <span>Subtotal</span>
                <strong>
                  {formatMoney(
                    viewingPaidOrder
                      ? BigInt(viewingPaidOrder.subtotalMinor)
                      : (totals?.subtotalMinor ?? 0n),
                  )}
                </strong>
              </div>
              {discountMinor > 0n && (
                <div className="summary-row discount-row">
                  <span>Discount</span>
                  <strong>− {formatMoney(discountMinor)}</strong>
                </div>
              )}
              <div className="summary-row">
                <span>Tax</span>
                <strong>
                  {formatMoney(
                    viewingPaidOrder ? BigInt(viewingPaidOrder.taxMinor) : (totals?.taxMinor ?? 0n),
                  )}
                </strong>
              </div>
              {orderType === 'delivery' && (
                <div className="summary-row">
                  <span>Delivery</span>
                  <strong>
                    {formatMoney(
                      viewingPaidOrder
                        ? BigInt(viewingPaidOrder.deliveryFeeMinor)
                        : deliveryMinor >= 0n
                          ? deliveryMinor
                          : 0n,
                    )}
                  </strong>
                </div>
              )}
              <div className="summary-total">
                <span>{viewingPaidOrder ? 'Total' : 'Total due'}</span>
                <div className="summary-total-amount">
                  <strong>
                    {formatMoney(
                      viewingPaidOrder
                        ? BigInt(viewingPaidOrder.totalMinor)
                        : (totals?.totalMinor ?? 0n),
                    )}
                  </strong>
                  <span className="summary-item-count">
                    {lines.reduce((count, line) => count + line.quantity, 0)} items
                  </span>
                </div>
              </div>
              {error && (
                <p className="error-banner compact" role="alert">
                  {error}
                </p>
              )}
              {notice && !error && (
                <p className="success-note" role="status">
                  {notice}
                </p>
              )}
              {totals === null && lines.length > 0 && (
                <p className="error-banner compact" role="alert">
                  Check the discount, tax, and delivery amounts.
                </p>
              )}
              <div className="ticket-actions">
                {viewingPaidOrder ? (
                  <div className="paid-order-actions">
                    <button
                      className="button button-primary checkout-button"
                      disabled={busy || !grant.permissions.includes('printing.invoice')}
                      onClick={() =>
                        void printInvoice(viewingPaidOrder.invoiceId, viewingPaidOrder.snapshot)
                      }
                    >
                      <span>Print invoice</span>
                    </button>
                    {viewingPaidOrder.status !== 'voided' &&
                      grant.permissions.includes('pos.order.void') && (
                        <button
                          type="button"
                          className="button button-danger"
                          disabled={busy}
                          onClick={() => {
                            setVoidReason('');
                            setVoidError('');
                            setVoidModalOpen(true);
                          }}
                        >
                          Void / Refund
                        </button>
                      )}
                  </div>
                ) : (
                  <>
                    {grant.permissions.includes('printing.kitchen') &&
                      lines.length > 0 &&
                      (() => {
                        const variantById = new Map(data.products.map((p) => [p.id, p]));
                        const eligible = lines.filter(
                          (line) => variantById.get(line.variantId)?.kitchenPrintEnabled === true,
                        );
                        const printedIds = new Set(
                          data.kitchenPrintJobs.map((job) => job.order_item_id),
                        );
                        const unprintedCount = eligible.filter(
                          (line) => !printedIds.has(line.id),
                        ).length;
                        return (
                          <button
                            type="button"
                            className="button button-secondary button-wide"
                            disabled={busy || eligible.length === 0}
                            title={
                              eligible.length === 0
                                ? 'No items in this order have Kitchen Print enabled'
                                : unprintedCount > 0
                                  ? `Print ${unprintedCount} new kitchen item(s) together`
                                  : 'Reprint all kitchen items together'
                            }
                            onClick={() => void printKitchenOrder()}
                          >
                            <Icon name="printer" />{' '}
                            {eligible.length === 0
                              ? 'Kitchen print'
                              : unprintedCount > 0
                                ? `Kitchen print (${unprintedCount})`
                                : 'Reprint kitchen'}
                          </button>
                        );
                      })()}
                    <button
                      className="button button-primary checkout-button"
                      disabled={busy || !lines.length || !canFinalize || !totals}
                      onClick={() => void beginCheckout()}
                    >
                      <span>Take payment</span>
                      <strong>{formatMoney(totals?.totalMinor ?? 0n)}</strong>
                    </button>
                  </>
                )}
              </div>
              <p className="shortcut-hint">
                Ctrl + Enter to take payment <kbd>⌘ Enter</kbd>
              </p>
            </div>
          </aside>
        </main>

        {modifierPicker && (
          <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setModifierPicker(null);
            }}
          >
            <form
              className="customer-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`Modifiers for ${modifierPicker.product.productName}`}
              onSubmit={confirmModifiers}
            >
              <div className="modal-header">
                <div>
                  <p className="eyebrow">MODIFIERS</p>
                  <h2>{modifierPicker.product.productName}</h2>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close modifier picker"
                  onClick={() => setModifierPicker(null)}
                >
                  <Icon name="close" />
                </button>
              </div>
              <p className="modifier-price-preview">
                {modifierPicker.product.name} ·{' '}
                <strong>
                  {formatMoney(
                    BigInt(modifierPicker.product.priceMinor) +
                      (modifierPicker.product.modifierGroups ?? []).reduce(
                        (sum, group) =>
                          sum +
                          group.modifiers
                            .filter((opt) => modifierPicker.selectedIds.includes(opt.id))
                            .reduce((acc, opt) => acc + BigInt(opt.priceDeltaMinor), 0n),
                        0n,
                      ),
                  )}
                </strong>
              </p>
              {(modifierPicker.product.modifierGroups ?? []).map((group) => {
                const requiredMin = Math.max(group.minSelect, group.isRequired ? 1 : 0);
                const ruleLabel = [
                  requiredMin > 0 ? `Required (min ${requiredMin})` : 'Optional',
                  group.maxSelect !== null ? `max ${group.maxSelect}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <fieldset className="modifier-group" key={group.id}>
                    <legend>
                      {group.name} · {ruleLabel}
                    </legend>
                    {group.modifiers.map((option) => {
                      const checked = modifierPicker.selectedIds.includes(option.id);
                      const isSingleRequired = group.maxSelect === 1 && requiredMin === 1;
                      return (
                        <label className="modifier-option" key={option.id}>
                          <span>
                            <input
                              type={isSingleRequired ? 'radio' : 'checkbox'}
                              name={`mod-group-${group.id}`}
                              checked={checked}
                              onChange={() => togglePickerModifier(group, option.id)}
                            />
                            <span>{option.name}</span>
                          </span>
                          <b>
                            {option.priceDeltaMinor
                              ? `+${formatMoney(option.priceDeltaMinor)}`
                              : 'Included'}
                          </b>
                        </label>
                      );
                    })}
                  </fieldset>
                );
              })}
              {modifierPicker.error && (
                <p className="error-banner compact" role="alert">
                  {modifierPicker.error}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => setModifierPicker(null)}
                >
                  Cancel
                </button>
                <button type="submit" className="button button-primary">
                  {modifierPicker.lineId ? 'Update item' : 'Add to order'}
                </button>
              </div>
            </form>
          </div>
        )}
        {paymentOpen && totals && (
          <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !busy) setPaymentOpen(false);
            }}
          >
            <form className="payment-modal" onSubmit={submitPayment}>
              <div className="modal-header">
                <div>
                  <p className="eyebrow">ORDER CHECKOUT</p>
                  <h2>Take payment</h2>
                </div>
                <button type="button" className="icon-button" onClick={() => setPaymentOpen(false)}>
                  <Icon name="close" />
                </button>
              </div>
              <div className="payment-total">
                <span>Amount due</span>
                <strong>{formatMoney(totals.totalMinor)}</strong>
              </div>
              <div className="payment-entries">
                {payments.map((payment, index) => (
                  <div className="payment-entry" key={index}>
                    <label>
                      Method
                      <select
                        value={payment.method}
                        onChange={(event) =>
                          setPayments((current) =>
                            current.map((entry, i) =>
                              i === index
                                ? { ...entry, method: event.target.value as PaymentEntry['method'] }
                                : entry,
                            ),
                          )
                        }
                      >
                        <option value="cash">Cash</option>
                        <option value="card">Card</option>
                        <option value="bank_transfer">Bank transfer</option>
                        <option value="other">Other</option>
                      </select>
                    </label>
                    <label>
                      Applied amount
                      <input
                        inputMode="decimal"
                        value={payment.amount}
                        onChange={(event) =>
                          setPayments((current) =>
                            current.map((entry, i) =>
                              i === index ? { ...entry, amount: event.target.value } : entry,
                            ),
                          )
                        }
                      />
                    </label>
                    <label>
                      {payment.method === 'cash' ? 'Cash tendered' : 'Received amount'}
                      <input
                        inputMode="decimal"
                        value={payment.tendered}
                        onChange={(event) =>
                          setPayments((current) =>
                            current.map((entry, i) =>
                              i === index ? { ...entry, tendered: event.target.value } : entry,
                            ),
                          )
                        }
                      />
                    </label>
                    {payments.length > 1 && (
                      <button
                        type="button"
                        className="remove-payment"
                        onClick={() =>
                          setPayments((current) => current.filter((_, i) => i !== index))
                        }
                      >
                        <Icon name="trash" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="add-payment"
                onClick={() => {
                  const paid = paymentAmountSum(payments);
                  const remaining = totals.totalMinor - (paid > 0n ? paid : 0n);
                  const text = decimalInput(remaining > 0n ? remaining : 0n);
                  setPayments((current) => [
                    ...current,
                    { method: 'card', amount: text, tendered: text },
                  ]);
                }}
              >
                + Add split payment
              </button>
              <div className="payment-check">
                <span>Applied</span>
                <strong>
                  {formatMoney(paymentAmountSum(payments) < 0n ? 0n : paymentAmountSum(payments))}
                </strong>
                <span>Change</span>
                <strong>
                  {formatMoney(
                    payments.reduce((sum, entry) => {
                      try {
                        return (
                          sum +
                          (entry.method === 'cash'
                            ? minorInput(entry.tendered) - minorInput(entry.amount)
                            : 0n)
                        );
                      } catch {
                        return sum;
                      }
                    }, 0n),
                  )}
                </strong>
              </div>
              {error && (
                <p className="error-banner compact" role="alert">
                  {error}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={busy}
                  onClick={() => setPaymentOpen(false)}
                >
                  Back to ticket
                </button>
                <button
                  className="button button-primary"
                  disabled={busy || paymentAmountSum(payments) !== totals.totalMinor}
                >
                  {busy ? 'Finalizing…' : 'Confirm and finalize'}
                </button>
              </div>
              <p className="modal-footnote">
                Payment, ingredient deduction, recipe snapshots, and sync event commit in one local
                SQLite operation.
              </p>
            </form>
          </div>
        )}

        {voidModalOpen && viewingPaidOrder && (
          <div
            className="modal-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !busy) setVoidModalOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !busy) setVoidModalOpen(false);
            }}
          >
            <form
              className="customer-modal void-modal"
              role="dialog"
              aria-modal="true"
              aria-label="Void and refund order"
              onSubmit={(event) => void submitVoidOrder(event)}
            >
              <div className="modal-header">
                <div>
                  <p className="eyebrow">ORDER REVERSAL</p>
                  <h2>Void &amp; refund order</h2>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close void dialog"
                  disabled={busy}
                  onClick={() => setVoidModalOpen(false)}
                >
                  <Icon name="close" />
                </button>
              </div>
              <p className="void-warning">
                Order <strong>{orderNumber ?? draftId}</strong> (
                <strong>{formatMoney(viewingPaidOrder.totalMinor)}</strong>) will be marked voided
                and refunded. Original sale stock movements will be reversed atomically. This action
                cannot be undone.
              </p>
              <label>
                Reason
                <textarea
                  required
                  maxLength={500}
                  rows={3}
                  autoFocus
                  value={voidReason}
                  disabled={busy}
                  placeholder="Enter why this order is being voided and refunded"
                  onChange={(event) => {
                    setVoidReason(event.target.value);
                    if (voidError) setVoidError('');
                  }}
                />
              </label>
              {voidError && (
                <p className="error-banner compact" role="alert">
                  {voidError}
                </p>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={busy}
                  onClick={() => setVoidModalOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="button button-danger"
                  disabled={busy || !voidReason.trim()}
                >
                  {busy ? 'Voiding…' : 'Confirm void & refund'}
                </button>
              </div>
            </form>
          </div>
        )}

        {newCustomerOpen && (
          <div className="modal-backdrop">
            <form className="customer-modal" onSubmit={submitCustomer}>
              <div className="modal-header">
                <div>
                  <p className="eyebrow">LOCAL CUSTOMER</p>
                  <h2>{editingCustomer ? 'Edit customer' : 'New customer'}</h2>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => {
                    setNewCustomerOpen(false);
                    setEditingCustomer(false);
                  }}
                >
                  <Icon name="close" />
                </button>
              </div>
              <label>
                Name
                <input
                  name="name"
                  required
                  maxLength={191}
                  defaultValue={editingCustomer ? customer?.name : customerSearch.trim()}
                />
              </label>
              <label>
                Phone{editingCustomer ? '' : ' *'}
                <input
                  name="phone"
                  type="tel"
                  required={!editingCustomer}
                  maxLength={50}
                  defaultValue={editingCustomer ? (customer?.phone ?? '') : deliveryPhone}
                />
              </label>
              <label>
                Email
                <input
                  name="email"
                  type="email"
                  maxLength={191}
                  defaultValue={editingCustomer ? (customer?.email ?? '') : ''}
                />
              </label>
              <div className="modal-actions">
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => {
                    setNewCustomerOpen(false);
                    setEditingCustomer(false);
                  }}
                >
                  Cancel
                </button>
                <button className="button button-primary">
                  {editingCustomer ? 'Save changes' : 'Save customer'}
                </button>
              </div>
              <p className="modal-footnote">
                Customer details are stored locally and included in future sync events.
              </p>
            </form>
          </div>
        )}
      </>
    );
  };
  return (
    <div className="pos-app">
      {header}
      {dashboardOpen ? (
        <div className="desktop-dashboard-layout">
          <aside className="desktop-dashboard-sidebar" aria-label="Dashboard menu">
            {visibleDashboardItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="desktop-sidebar-link"
                aria-current={activeDashboardId === item.id ? 'page' : undefined}
                onClick={() => navigate(item.id)}
              >
                <NavigationIcon name={item.icon} />
                <span>{item.label}</span>
              </button>
            ))}
          </aside>
          <div className="desktop-dashboard-main">{renderScreen()}</div>
        </div>
      ) : (
        renderScreen()
      )}
      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite" aria-atomic="false">
          {toasts.map((toast) => (
            <div className="toast-item" role="status" key={toast.id}>
              <span>{toast.message}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(toast.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
