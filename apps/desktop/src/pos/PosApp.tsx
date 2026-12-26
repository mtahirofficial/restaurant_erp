import { PosIcon as Icon } from '../../../../packages/ui/src/PosIcon';
import React from 'react';
import {
  calculateDraftTotals,
  completePaidOrder,
  createCustomer,
  finalizeOrder,
  loadDraft,
  loadPaidOrderLocal,
  loadPosData,
  OFFLINE_DELIVERY_KITCHEN_UNSAVED,
  searchCustomers,
  saveDraftOrder,
  updateCustomer,
  type DraftInput,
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
import { syncSummary, synchronizeOutbox, type LocalSyncSummary } from '../sync-client';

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
    snapshot?: CustomerInvoiceSnapshot;
    lineTotalsMinor: number[];
    subtotalMinor: number;
    taxMinor: number;
    deliveryFeeMinor: number;
    totalMinor: number;
  } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [paymentOpen, setPaymentOpen] = React.useState(false);
  const [payments, setPayments] = React.useState<PaymentEntry[]>([]);
  const [clock, setClock] = React.useState(new Date());
  const draftSignatureRef = React.useRef('');
  const autoSaveFailureSignatureRef = React.useRef('');
  const [inventoryOpen, setInventoryOpen] = React.useState(false);
  const [printingOpen, setPrintingOpen] = React.useState(false);
  const [managementPage, setManagementPage] = React.useState<ManagementPageName | null>(null);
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
    failed: 0,
    lastSuccessAt: null,
    busy: false,
    message: '',
  });
  const searchRef = React.useRef<HTMLInputElement>(null);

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
  React.useEffect(() => {
    if (data?.dataSource !== 'cloud') return;
    const timer = window.setInterval(() => {
      if (navigator.onLine) void refresh();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [data?.dataSource, refresh]);
  const runSync = React.useCallback(async () => {
    if (!grant.permissions.includes('sync.upload') || !navigator.onLine || syncState.busy) return;
    setSyncState((current) => ({ ...current, busy: true, message: 'Uploading pending events…' }));
    try {
      const summary = await synchronizeOutbox({
        organizationId: grant.organizationId,
        branchId: grant.branchId ?? '',
        userId: grant.userId,
        csrfToken,
        accessToken: accessToken ?? '',
        canPull: grant.permissions.includes('sync.pull'),
      });
      setSyncState(summary);
      if (
        summary.message?.includes('acknowledged') ||
        summary.message === 'No pending local events.'
      )
        await refresh();
    } catch (cause) {
      setSyncState({
        ...(await syncSummary()),
        message: cause instanceof Error ? cause.message : 'Synchronization failed.',
      });
    }
  }, [accessToken, csrfToken, grant, syncState.busy]);
  React.useEffect(() => {
    void syncSummary()
      .then(setSyncState)
      .catch(() => undefined);
    if (!grant.permissions.includes('sync.upload')) return;
    const timer = window.setInterval(() => void runSync(), 30_000);
    return () => window.clearInterval(timer);
  }, [grant.permissions, runSync]);
  React.useEffect(() => {
    const up = () => {
      void refresh();
      void runSync();
    };
    window.addEventListener('online', up);
    return () => {
      window.removeEventListener('online', up);
    };
  }, [refresh, runSync]);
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
        await submitPrintDocument(printWindow, job.html, `Invoice-${job.snapshot.invoiceNumber}`);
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
    order: Omit<PosOrderSummary, 'status'> & { status: 'finalized' | 'completed' },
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
            modifiers: [],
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
        ...persistedTotals,
        ...(snapshot ? { snapshot } : {}),
      });
      setNotice('Paid order opened in view-only mode.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Paid order could not be opened.');
    } finally {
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
    setInventoryOpen(page === 'inventory');
    setPrintingOpen(page === 'printing');
    setManagementPage(page === 'inventory' || page === 'printing' ? null : page);
  };
  const header = (
    <header className="topbar">
      <button
        className="brand-lockup brand-home"
        title="POS home"
        aria-label="POS home"
        aria-current={!inventoryOpen && !printingOpen && !managementPage ? 'page' : undefined}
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
        className="header-icon-button"
        title="POS"
        aria-label="POS"
        aria-current={!inventoryOpen && !printingOpen && !managementPage ? 'page' : undefined}
        onClick={() => navigate(null)}
      >
        <NavigationIcon name="pos" />
      </button>
      <button
        className="header-icon-button"
        title="Orders"
        aria-label="Orders"
        aria-current={managementPage === 'orders' ? 'page' : undefined}
        onClick={() => navigate('orders')}
      >
        <NavigationIcon name="orders" />
      </button>
      {grant.permissions.includes('inventory.view') && (
        <button
          className="header-icon-button"
          title="Inventory"
          aria-label="Inventory"
          aria-current={inventoryOpen ? 'page' : undefined}
          onClick={() => navigate('inventory')}
        >
          <NavigationIcon name="inventory" />
        </button>
      )}
      {grant.permissions.includes('reports.view') &&
        grant.permissions.includes('inventory.cost.view') && (
          <button
            className="header-icon-button"
            title="Reports"
            aria-label="Reports"
            aria-current={managementPage === 'reports' ? 'page' : undefined}
            onClick={() => navigate('reports')}
          >
            <NavigationIcon name="reports" />
          </button>
        )}
      {grant.permissions.includes('expenses.view') && (
        <button
          className="header-icon-button"
          title="Expenses"
          aria-label="Expenses"
          aria-current={managementPage === 'expenses' ? 'page' : undefined}
          onClick={() => navigate('expenses')}
        >
          <NavigationIcon name="expenses" />
        </button>
      )}
      {grant.permissions.includes('branches.assign') && (
        <button
          className="header-icon-button"
          title="Branches"
          aria-label="Branches"
          aria-current={managementPage === 'branches' ? 'page' : undefined}
          onClick={() => navigate('branches')}
        >
          <NavigationIcon name="branch" />
        </button>
      )}
      {grant.permissions.includes('users.view') && (
        <button
          className="header-icon-button"
          title="Users"
          aria-label="Users"
          aria-current={managementPage === 'users' ? 'page' : undefined}
          onClick={() => navigate('users')}
        >
          <NavigationIcon name="users" />
        </button>
      )}
      {grant.permissions.includes('recipes.view') && (
        <button
          className="header-icon-button"
          title="Recipes"
          aria-label="Recipes"
          aria-current={managementPage === 'recipes' ? 'page' : undefined}
          onClick={() => navigate('recipes')}
        >
          <NavigationIcon name="recipes" />
        </button>
      )}
      {(grant.permissions.includes('printing.settings') ||
        grant.permissions.includes('printing.history.view')) && (
        <button
          className="header-icon-button"
          title="Printing"
          aria-label="Printing"
          aria-current={printingOpen ? 'page' : undefined}
          onClick={() => navigate('printing')}
        >
          <NavigationIcon name="printer" />
        </button>
      )}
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
          onOpen={(order) => {
            setManagementPage(null);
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
            {viewingPaidOrder && <div className="read-only-banner">Paid order · View only</div>}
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
                          return print ? (
                            <small className={`kitchen-print-status ${print.status}`}>
                              {print.status === 'submitted'
                                ? 'Submitted · output unconfirmed'
                                : print.status === 'failed'
                                  ? `Failed · ${print.error_details ?? 'retry available'}`
                                  : print.status}
                            </small>
                          ) : (
                            <small className="kitchen-print-status">Not printed</small>
                          );
                        })()}
                        {line.modifiers.map((modifier) => (
                          <small className="modifier-label" key={modifier.id}>
                            + {modifier.name}
                          </small>
                        ))}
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
                        {grant.permissions.includes('printing.kitchen') && (
                          <button
                            className="kitchen-print-button"
                            disabled={busy || !!viewingPaidOrder}
                            onClick={() => void printKitchenItem(line.id)}
                            title="Kitchen print"
                            aria-label={`Kitchen print ${line.productName}`}
                          >
                            <Icon name="printer" />
                          </button>
                        )}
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
                  <button
                    className="button button-primary checkout-button"
                    disabled={busy || !grant.permissions.includes('printing.invoice')}
                    onClick={() =>
                      void printInvoice(viewingPaidOrder.invoiceId, viewingPaidOrder.snapshot)
                    }
                  >
                    <span>Print invoice</span>
                  </button>
                ) : (
                  <>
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
      {renderScreen()}
    </div>
  );
}
