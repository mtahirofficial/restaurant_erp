'use client';

import React from 'react';
import { PosIcon } from '../../../packages/ui/src/PosIcon';
import { preferredPaperWidth, printHtml } from './browser-print';
import {
  buildWebCheckoutRequest,
  getWebCheckoutGuidance,
  isKitchenPrintOrderReady,
  type ModifierGroupCatalog,
} from './web-checkout';
import {
  buildCustomerInvoiceHtml,
  buildKitchenTicketHtml,
  calculatePosTotals,
  cloudInvoicePrintSnapshot,
  updateCartLineQuantity,
  validatePosPayments,
  type KitchenTicketSnapshot,
  type PosPaymentInput,
} from '@restaurant/business-logic';
import {
  formatMinor,
  parseMinorUnits,
  workspaceRequest,
  WorkspaceRequestError,
} from './workspace-data';

type OrderType = 'dine_in' | 'takeaway' | 'delivery';
type Product = {
  id: string;
  categoryId: string | null;
  categoryName: string;
  code: string;
  name: string;
  productName: string;
  priceMinor: string;
  kitchenPrintEnabled?: boolean;
  available: boolean | null;
  modifierGroups?: ModifierGroupCatalog[];
};
type Table = { id: string; code: string; capacity: number; occupied: boolean };
type Customer = { id: string; name: string; phone: string | null; email: string | null };
type TaxRate = { id: string; name: string; rateBasisPoints: number };
type Draft = {
  id: string;
  order_number: string;
  order_type: string;
  dining_table_id: string | null;
  customer_name_snapshot: string | null;
  total_minor: string;
  updated_at: string;
};
type LineModifier = {
  id: string;
  modifierId?: string | null;
  name: string;
  priceDeltaMinor: number;
};
type Line = {
  id: string;
  variantId: string;
  quantity: number;
  notes: string;
  product: Product;
  savedTotalMinor?: string;
  modifiers?: LineModifier[];
};
type SavedTotals = {
  subtotalMinor: bigint;
  discountMinor: bigint;
  taxMinor: bigint;
  deliveryFeeMinor: bigint;
  totalMinor: bigint;
};
export type PosCatalog = {
  products: Product[];
  tables: Table[];
  taxRates: TaxRate[];
  discountPresets?: Array<{
    id: string;
    code: string;
    name: string;
    discountType: 'fixed' | 'percent';
    value: string;
    maxDiscountMinor: string | null;
  }>;
  branches: Array<{ id: string; name: string }>;
  branchId: string;
  currency: string;
  permissions: string[];
  canCheckout: boolean;
  checkoutLocationCount: number | null;
  devicePosAvailable: boolean;
  checkoutActorId: string;
  drafts: Draft[];
  kitchenPrintJobs: Array<{
    id?: string;
    order_item_id: string;
    status: string;
    error_details?: string | null;
    attempt_count?: number;
    reprint_reason?: string | null;
  }>;
};

function newId() {
  return crypto.randomUUID();
}
function amount(value: string): bigint | null {
  if (!value.trim()) return 0n;
  try {
    return BigInt(parseMinorUnits(value));
  } catch {
    return null;
  }
}
function decimal(value: bigint) {
  return (value / 100n).toString() + '.' + (value % 100n).toString().padStart(2, '0');
}
function apiMinor(value: bigint) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Amount exceeds the supported range.');
  return Number(value);
}
function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}
export function PosWorkspace({
  catalog,
  loading,
  error: loadError,
  onRefresh,
  onBranchChange,
  initialOrderId,
}: {
  catalog: PosCatalog;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onBranchChange: (id: string) => void;
  initialOrderId?: string;
}) {
  const [orderType, setOrderType] = React.useState<OrderType>('dine_in');
  const [tableId, setTableId] = React.useState('');
  const [lines, setLines] = React.useState<Line[]>([]);
  const [search, setSearch] = React.useState('');
  const [category, setCategory] = React.useState('all');
  const [taxId, setTaxId] = React.useState('');
  const [discount, setDiscount] = React.useState('');
  const [customer, setCustomer] = React.useState<Customer | null>(null);
  const [customerSearch, setCustomerSearch] = React.useState('');
  const [matches, setMatches] = React.useState<Customer[]>([]);
  const [customerForm, setCustomerForm] = React.useState(false);
  const [modifierPicker, setModifierPicker] = React.useState<{
    product: Product;
    lineId: string | null;
    selectedIds: string[];
    error: string;
  } | null>(null);
  const [customerName, setCustomerName] = React.useState('');
  const [customerPhone, setCustomerPhone] = React.useState('');
  const [deliveryRecipient, setDeliveryRecipient] = React.useState('');
  const [deliveryPhone, setDeliveryPhone] = React.useState('');
  const [deliveryAddress, setDeliveryAddress] = React.useState('');
  const [deliveryFee, setDeliveryFee] = React.useState('');
  const [drafts, setDrafts] = React.useState(catalog.drafts);
  const [orderNumber, setOrderNumber] = React.useState('');
  const [viewOnly, setViewOnly] = React.useState(false);
  const [payableDraft, setPayableDraft] = React.useState(false);
  const [paidView, setPaidView] = React.useState(false);
  const [lockedDraftReason, setLockedDraftReason] = React.useState('');
  const [printedItemIds, setPrintedItemIds] = React.useState<string[]>([]);
  const [savedPayment, setSavedPayment] = React.useState<{
    status: string;
    currency: string;
    tableCode: string | null;
    paid: number | null;
    change: number | null;
    outstanding: number | null;
    methods: string[];
  } | null>(null);
  const [printWidths, setPrintWidths] = React.useState<{ invoice: 58 | 80; kitchen: 58 | 80 }>({
    invoice: 80,
    kitchen: 80,
  });
  const [savedTotals, setSavedTotals] = React.useState<SavedTotals | null>(null);
  const [savedAt, setSavedAt] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [paymentOpen, setPaymentOpen] = React.useState(false);
  const [paymentPending, setPaymentPending] = React.useState(false);
  const [paymentRows, setPaymentRows] = React.useState<
    Array<{ id: string; method: PosPaymentInput['method']; amount: string; tendered: string }>
  >([]);
  const [lastInvoice, setLastInvoice] = React.useState<{
    id?: string;
    snapshot: unknown;
    number: string;
  } | null>(null);
  const [printed, setPrinted] = React.useState<Record<string, string>>({});
  const [printJobs, setPrintJobs] = React.useState(catalog.kitchenPrintJobs);
  const orderId = React.useRef('');
  const generation = React.useRef(0);
  const queue = React.useRef<Promise<unknown>>(Promise.resolve());
  const lastSignature = React.useRef('');
  const skipSaveSignature = React.useRef<string | null>(null);
  const checkoutAttempt = React.useRef<Record<string, unknown> | null>(null);
  const paymentInFlight = React.useRef(false);
  const paidViewRef = React.useRef(false);
  paidViewRef.current = paidView;
  const openDraftRef = React.useRef<
    (
      id: string,
      loaded?: Awaited<ReturnType<typeof workspaceRequest>>,
    ) => Promise<boolean | undefined>
  >(async () => false);
  const attemptStorageKey =
    'restaurant:web-checkout:' + catalog.checkoutActorId + ':' + catalog.branchId;
  const searchRef = React.useRef<HTMLInputElement>(null);
  const tableRef = React.useRef<HTMLSelectElement>(null);
  const recipientRef = React.useRef<HTMLInputElement>(null);
  const discountRef = React.useRef<HTMLInputElement>(null);
  const taxRef = React.useRef<HTMLSelectElement>(null);
  const openedFromList = React.useRef('');
  const canCreate = catalog.permissions.includes('pos.order.create');
  const canDiscount = catalog.permissions.includes('pos.discount.apply');
  React.useEffect(() => {
    if (!catalog.checkoutActorId || !catalog.branchId) return;
    try {
      const saved = window.sessionStorage.getItem(attemptStorageKey);
      if (saved) {
        const attempt = JSON.parse(saved) as Record<string, unknown>;
        if (attempt.checkoutKey && attempt.branchId === catalog.branchId) {
          checkoutAttempt.current = attempt;
          setPaymentPending(true);
          setPaymentOpen(true);
          setError('A previous payment needs confirmation. Retry to retrieve its result.');
        }
      }
    } catch {
      // The current checkout remains available if browser storage is disabled.
    }
  }, [attemptStorageKey, catalog.checkoutActorId, catalog.branchId]);
  React.useEffect(() => {
    setDrafts(catalog.drafts);
  }, [catalog.drafts]);
  React.useEffect(() => {
    setPrintJobs(catalog.kitchenPrintJobs);
  }, [catalog.kitchenPrintJobs]);
  React.useEffect(() => {
    let live = true;
    setPrintWidths({ invoice: 80, kitchen: 80 });
    if (
      !catalog.branchId ||
      !catalog.permissions.some((p) =>
        [
          'printing.settings',
          'printing.invoice',
          'printing.invoice.reprint',
          'printing.kitchen',
        ].includes(p),
      )
    )
      return;
    void workspaceRequest(
      'management/printing-settings?branchId=' + encodeURIComponent(catalog.branchId),
    )
      .then((result) => {
        if (!live) return;
        const printers = result.printers as Array<{
          printer_role: string;
          paper_width_mm: number;
          is_default: number;
          status: string;
        }>;
        setPrintWidths({
          invoice: preferredPaperWidth(printers, 'invoice'),
          kitchen: preferredPaperWidth(printers, 'kitchen'),
        });
      })
      .catch(() => {
        /* Keep the standard paper width if preferences are unavailable. */
      });
    return () => {
      live = false;
    };
  }, [catalog.branchId, catalog.permissions]);
  const hasLegacyModifiers = lines.some((line) =>
    (line.modifiers ?? []).some((mod) => !mod.modifierId),
  );
  const tax = catalog.taxRates.find((rate) => rate.id === taxId);
  const discountMinor = amount(discount);
  const deliveryMinor = orderType === 'delivery' ? amount(deliveryFee) : 0n;
  let totals: ReturnType<typeof calculatePosTotals> | null = null;
  if (lines.length && discountMinor !== null && deliveryMinor !== null) {
    try {
      totals = calculatePosTotals(
        lines.map((line) => ({
          id: line.id,
          quantity: line.quantity,
          unitPriceMinor: BigInt(line.product.priceMinor),
          taxRateBasisPoints: tax?.rateBasisPoints ?? 0,
          modifiers: (line.modifiers ?? []).map((mod) => ({
            id: mod.id,
            name: mod.name,
            priceDeltaMinor: BigInt(mod.priceDeltaMinor),
          })),
        })),
        discountMinor,
        deliveryMinor,
      );
    } catch {
      /* Invalid totals remain unavailable until corrected. */
    }
  }
  const validKitchenOrderDetails = isKitchenPrintOrderReady(orderType, tableId);
  const validDetails =
    orderType === 'dine_in'
      ? !!tableId
      : orderType === 'delivery'
        ? !!(deliveryRecipient.trim() && deliveryPhone.trim() && deliveryAddress.trim())
        : true;
  const checkoutGuidance = getWebCheckoutGuidance({
    branchId: catalog.branchId,
    locationCount: catalog.checkoutLocationCount,
    canCreate,
    canFinalize: catalog.permissions.includes('pos.order.finalize'),
    discountNeedsPermission: Boolean(discountMinor && !canDiscount),
    itemCount: lines.length,
    orderType,
    tableId,
    deliveryComplete: Boolean(
      deliveryRecipient.trim() && deliveryPhone.trim() && deliveryAddress.trim(),
    ),
    supportedTax: taxId !== '__saved__' && (!taxId || Boolean(tax)),
    validTotal: Boolean(totals && totals.totalMinor > 0n),
    hasLegacyModifiers,
  });
  const kitchenSignature =
    !viewOnly && taxId !== '__saved__' && totals && validKitchenOrderDetails
      ? JSON.stringify({
          branchId: catalog.branchId,
          orderType,
          tableId: orderType === 'dine_in' ? tableId : null,
          customerId: customer?.id ?? null,
          deliveryRecipient: orderType === 'delivery' ? deliveryRecipient : '',
          deliveryPhone: orderType === 'delivery' ? deliveryPhone : '',
          deliveryAddress: orderType === 'delivery' ? deliveryAddress : '',
          deliveryFeeMinor: apiMinor(deliveryMinor ?? 0n),
          discountMinor: apiMinor(discountMinor ?? 0n),
          items: lines.map((line) => ({
            id: line.id,
            variantId: line.variantId,
            quantity: line.quantity,
            unitPriceMinor: apiMinor(BigInt(line.product.priceMinor)),
            taxRateName: tax?.name ?? null,
            taxRateBasisPoints: tax?.rateBasisPoints ?? 0,
            notes: line.notes,
            modifiers: line.modifiers ?? [],
          })),
        })
      : '';
  const signature = validDetails ? kitchenSignature : '';
  const currentSignature = React.useRef(signature);
  currentSignature.current = signature;

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (
        event.key === '/' &&
        !(
          event.target instanceof HTMLElement &&
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)
        )
      ) {
        event.preventDefault();
        searchRef.current?.focus();
      }
      if (event.key === 'Escape' && !busy && !paymentPending) {
        setPaymentOpen(false);
        setCustomerForm(false);
        setModifierPicker(null);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [busy, paymentPending]);

  React.useEffect(() => {
    const query = customerSearch.trim();
    if (!query || customer || !catalog.permissions.includes('pos.order.create')) {
      setMatches([]);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      void workspaceRequest('management/workspace/customer-search?q=' + encodeURIComponent(query))
        .then((result) => {
          if (live) setMatches(result.customers ?? []);
        })
        .catch((cause: unknown) => {
          if (live) setError(message(cause, 'Customer search failed.'));
        });
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [customerSearch, customer, catalog.permissions]);

  const persist = React.useCallback(
    (
      payload: string,
      options?: { purpose?: 'kitchen_print' },
    ): Promise<{ orderId: string; orderNumber: string; savedAt: string }> => {
      const epoch = generation.current;
      const operation = queue.current
        .catch(() => undefined)
        .then(async () => {
          if (epoch !== generation.current) throw new Error('Order changed before saving.');
          if (lastSignature.current === payload && orderId.current)
            return { orderId: orderId.current, orderNumber: '', savedAt: '' };
          if (!orderId.current) orderId.current = newId();
          setSaving(true);
          try {
            const result = await workspaceRequest('pos/drafts', 'POST', {
              ...JSON.parse(payload),
              orderId: orderId.current,
              ...(options?.purpose ? { purpose: options.purpose } : {}),
            });
            if (epoch !== generation.current) throw new Error('Order changed while saving.');
            lastSignature.current = payload;
            setOrderNumber(result.orderNumber);
            if (currentSignature.current === payload || options?.purpose === 'kitchen_print') {
              setSavedAt(result.savedAt);
            }
            setError('');
            const body = JSON.parse(payload) as { orderType: string; tableId: string | null };
            const updated: Draft = {
              id: result.orderId,
              order_number: result.orderNumber,
              order_type: body.orderType,
              dining_table_id: body.tableId,
              customer_name_snapshot: null,
              total_minor: String(result.totals.totalMinor),
              updated_at: result.savedAt,
            };
            setDrafts((previous) => [
              updated,
              ...previous.filter((draft) => draft.id !== updated.id),
            ]);
            return result;
          } finally {
            if (epoch === generation.current) setSaving(false);
          }
        });
      queue.current = operation;
      return operation;
    },
    [],
  );

  React.useEffect(() => {
    if (skipSaveSignature.current === '__pending__' && kitchenSignature) {
      skipSaveSignature.current = null;
      lastSignature.current = kitchenSignature;
      return;
    }
    if (!canCreate || viewOnly || !signature || lastSignature.current === signature || paymentOpen)
      return;
    const timer = window.setTimeout(() => {
      if (currentSignature.current !== signature) return;
      void persist(signature).catch((cause: unknown) =>
        setError(message(cause, 'Could not save the order.')),
      );
    }, 700);
    return () => window.clearTimeout(timer);
  }, [signature, canCreate, viewOnly, paymentOpen, persist]);

  function changed() {
    setSavedAt('');
    setError('');
    setNotice('');
  }
  function addProduct(product: Product) {
    const groups = product.modifierGroups ?? [];
    if (groups.length > 0) {
      const existing = lines.find((line) => line.variantId === product.id);
      if (existing && printedItemIds.includes(existing.id)) {
        changed();
        setLines((old) =>
          old.map((line) =>
            line.id === existing.id
              ? { ...line, quantity: Math.min(999, line.quantity + 1) }
              : line,
          ),
        );
        return;
      }
      setModifierPicker({
        product,
        lineId: existing?.id ?? null,
        selectedIds: existing
          ? (existing.modifiers ?? [])
              .map((mod) => mod.modifierId)
              .filter((id): id is string => Boolean(id))
          : [],
        error: '',
      });
      return;
    }
    changed();
    setLines((old) => {
      const existing = old.find((line) => line.variantId === product.id);
      return existing
        ? old.map((line) =>
            line.id === existing.id
              ? { ...line, quantity: Math.min(999, line.quantity + 1) }
              : line,
          )
        : [...old, { id: newId(), variantId: product.id, quantity: 1, notes: '', product }];
    });
  }
  function openLineModifiers(line: Line) {
    const product = catalog.products.find((p) => p.id === line.variantId) ?? line.product;
    if (!(product.modifierGroups?.length ?? 0)) return;
    if (printedItemIds.includes(line.id)) {
      setError('Modifiers on an already printed item cannot be changed.');
      return;
    }
    setModifierPicker({
      product,
      lineId: line.id,
      selectedIds: (line.modifiers ?? [])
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
    const existingModsByCatalogId = new Map(
      (existingLine?.modifiers ?? [])
        .filter((mod) => mod.modifierId)
        .map((mod) => [mod.modifierId!, mod]),
    );
    const chosen: LineModifier[] = [];
    for (const group of groups) {
      for (const option of group.modifiers) {
        if (selectedIds.includes(option.id)) {
          const prior = existingModsByCatalogId.get(option.id);
          chosen.push({
            id: prior?.id ?? newId(),
            modifierId: option.id,
            name: option.name,
            priceDeltaMinor: option.priceDeltaMinor,
          });
        }
      }
    }
    changed();
    setLines((old) =>
      existingLine
        ? old.map((line) => (line.id === existingLine.id ? { ...line, modifiers: chosen } : line))
        : [
            ...old,
            {
              id: newId(),
              variantId: product.id,
              quantity: 1,
              notes: '',
              product,
              modifiers: chosen,
            },
          ],
    );
    setModifierPicker(null);
  }
  function quantity(id: string, delta: number) {
    const line = lines.find((entry) => entry.id === id);
    if (!line) return;
    if (delta <= -line.quantity && printedItemIds.includes(id)) {
      setError('Items with kitchen print history cannot be removed.');
      return;
    }
    if (lines.length === 1 && delta <= -line.quantity && lastSignature.current) {
      if (!window.confirm('Clear this ticket? The saved draft will remain in Active orders.'))
        return;
      reset();
      setNotice('The saved draft remains in Active orders.');
      return;
    }
    changed();
    setLines((old) =>
      updateCartLineQuantity(old, id, delta).map((line) => ({
        ...line,
        quantity: Math.min(999, line.quantity),
      })),
    );
  }
  function reset() {
    generation.current += 1;
    orderId.current = '';
    lastSignature.current = '';
    checkoutAttempt.current = null;
    skipSaveSignature.current = null;
    setOrderType('dine_in');
    setTableId('');
    setLines([]);
    setTaxId('');
    setDiscount('');
    setCustomer(null);
    setCustomerSearch('');
    setMatches([]);
    setDeliveryRecipient('');
    setDeliveryPhone('');
    setDeliveryAddress('');
    setDeliveryFee('');
    setOrderNumber('');
    setViewOnly(false);
    setPayableDraft(false);
    setPaidView(false);
    setLockedDraftReason('');
    setPrintedItemIds([]);
    setSavedPayment(null);
    setSavedTotals(null);
    setSavedAt('');
    setError('');
    setNotice('');
    setPaymentOpen(false);
    setPaymentPending(false);
    setPrinted({});
    setLastInvoice(null);
  }
  function newOrder() {
    if (
      !viewOnly &&
      (lines.length || customer || tableId) &&
      (!savedAt || lastSignature.current !== signature) &&
      !window.confirm('Start a new order? Unsaved changes will be cleared.')
    )
      return;
    reset();
    if (window.location.search) window.history.replaceState(null, '', '/areas/pos');
  }
  async function openDraft(id: string, loaded?: Awaited<ReturnType<typeof workspaceRequest>>) {
    if (id === orderId.current) return;
    if (
      !viewOnly &&
      lines.length &&
      lastSignature.current !== signature &&
      !window.confirm('Open another order? Unsaved changes will be cleared.')
    )
      return;
    setBusy(true);
    setError('');
    try {
      await queue.current.catch(() => undefined);
      const result =
        loaded ??
        (await workspaceRequest(
          catalog.devicePosAvailable
            ? 'pos/drafts/' + encodeURIComponent(id)
            : 'management/workspace/pos-drafts/' +
                encodeURIComponent(id) +
                '?branchId=' +
                encodeURIComponent(catalog.branchId),
        ));
      const input = result.input;
      const restored: Line[] = input.lines.map(
        (line: {
          id: string;
          variantId: string;
          productName: string;
          variantName: string;
          quantity: number;
          unitPriceMinor: number;
          lineTotalMinor: number;
          notes: string;
          modifiers?: LineModifier[];
        }) => {
          const product = catalog.products.find((p) => p.id === line.variantId);
          return {
            id: line.id,
            variantId: line.variantId,
            quantity: line.quantity,
            notes: line.notes ?? '',
            savedTotalMinor: String(line.lineTotalMinor),
            modifiers: Array.isArray(line.modifiers) ? line.modifiers : [],
            product: {
              id: line.variantId,
              categoryId: product?.categoryId ?? null,
              categoryName: product?.categoryName ?? 'Uncategorized',
              code: product?.code ?? '',
              productName: line.productName,
              name: line.variantName,
              priceMinor: String(line.unitPriceMinor),
              available: product?.available ?? null,
              ...(product?.modifierGroups ? { modifierGroups: product.modifierGroups } : {}),
            },
          };
        },
      );
      const isFinalizedOrder = loaded?.kind === 'order';
      const isDraftEditable = !isFinalizedOrder && result.editable !== false && canCreate;
      reset();
      orderId.current = id;
      skipSaveSignature.current = isDraftEditable ? '__pending__' : null;
      setViewOnly(!isDraftEditable);
      setLockedDraftReason(
        isFinalizedOrder
          ? ''
          : !canCreate
            ? 'Draft · View only (order creation permission required)'
            : result.editable === false
              ? 'Draft · View only (existing payment or invoice recorded)'
              : '',
      );
      setPrintedItemIds(Array.isArray(result.printedItemIds) ? result.printedItemIds : []);
      setPayableDraft(isDraftEditable && catalog.permissions.includes('pos.order.finalize'));
      setSavedTotals({
        subtotalMinor: BigInt(input.subtotalMinor),
        discountMinor: BigInt(input.discountMinor),
        taxMinor: BigInt(input.taxMinor),
        deliveryFeeMinor: BigInt(input.deliveryFeeMinor),
        totalMinor: BigInt(input.totalMinor),
      });
      setOrderType(input.orderType);
      setTableId(input.tableId ?? '');
      setLines(restored);
      setCustomer(input.customer ?? null);
      setCustomerSearch(input.customer?.name ?? '');
      setDeliveryRecipient(input.deliveryRecipient ?? '');
      setDeliveryPhone(input.deliveryPhone ?? '');
      setDeliveryAddress(input.deliveryAddress ?? '');
      setDeliveryFee(decimal(BigInt(input.deliveryFeeMinor ?? 0)));
      setDiscount(decimal(BigInt(input.discountMinor ?? 0)));
      const first = input.lines[0];
      const uniform = input.lines.every(
        (line: { taxRateName: string | null; taxRateBasisPoints: number }) =>
          line.taxRateName === first?.taxRateName &&
          line.taxRateBasisPoints === first?.taxRateBasisPoints,
      );
      const matching = catalog.taxRates.find(
        (rate) =>
          rate.name === first?.taxRateName && rate.rateBasisPoints === first?.taxRateBasisPoints,
      );
      const resolvedTaxId =
        uniform && matching
          ? matching.id
          : uniform && !first?.taxRateName && !first?.taxRateBasisPoints
            ? ''
            : '__saved__';
      setTaxId(resolvedTaxId);
      if (resolvedTaxId === '__saved__') skipSaveSignature.current = null;
      setOrderNumber(input.orderNumber);
      setSavedAt(result.savedAt);
      if (
        catalog.branchId &&
        (catalog.permissions.includes('printing.kitchen') ||
          catalog.permissions.includes('printing.history.view'))
      ) {
        void workspaceRequest(
          'pos/web/orders/' +
            encodeURIComponent(id) +
            '/kitchen-print-history?branchId=' +
            encodeURIComponent(catalog.branchId),
        )
          .then((history) => {
            if (orderId.current === id && Array.isArray(history?.jobs)) {
              setPrintJobs((prev) => [
                ...history.jobs,
                ...prev.filter(
                  (entry) =>
                    !history.jobs.some(
                      (job: { order_item_id: string }) =>
                        job.order_item_id && job.order_item_id === entry.order_item_id,
                    ),
                ),
              ]);
            }
          })
          .catch(() => {
            /* Keep catalog print statuses if detailed history is unavailable. */
          });
      }
      return true;
    } catch (cause) {
      setError(message(cause, 'Could not open the order.'));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const applyFinalizedOrder = React.useCallback(
    (targetOrderId: string, result: Awaited<ReturnType<typeof workspaceRequest>>) => {
      const raw =
        typeof result.snapshot === 'string' ? JSON.parse(result.snapshot) : result.snapshot;
      const invoice = cloudInvoicePrintSnapshot(raw);
      reset();
      orderId.current = targetOrderId;
      setViewOnly(true);
      setPaidView(true);
      setSavedPayment({
        status:
          result.status === 'voided'
            ? 'Voided'
            : result.paymentStatus === 'refunded'
              ? 'Refunded'
              : result.status === 'completed'
                ? 'Completed'
                : result.paymentStatus === 'paid'
                  ? 'Paid'
                  : String(result.status),
        currency: invoice.currencyCode,
        tableCode: invoice.tableCode ?? null,
        paid: invoice.paidMinor,
        change: invoice.changeMinor,
        outstanding: invoice.outstandingMinor,
        methods: invoice.payments.map((p) => p.method),
      });
      setOrderNumber(invoice.orderNumber);
      if (['dine_in', 'takeaway', 'delivery'].includes(invoice.orderType))
        setOrderType(invoice.orderType as OrderType);
      setTableId(String(raw.tableId ?? (invoice.tableCode ? '__saved_table__' : '')));
      const snapshotCustomer = raw.customer;
      if (snapshotCustomer?.name) {
        setCustomer({
          id: '',
          name: String(snapshotCustomer.name),
          phone: snapshotCustomer.phone ?? null,
          email: null,
        });
        setCustomerSearch(String(snapshotCustomer.name));
      }
      setLines(
        invoice.lines.map((line, index) => {
          const item = raw.items[index];
          const variantId = String(item.productVariantId ?? item.id);
          return {
            id: String(item.id),
            variantId,
            quantity: line.quantity,
            notes: String(item.notes ?? ''),
            savedTotalMinor: String(line.lineTotalMinor),
            modifiers: (line.modifiers ?? []).map((mod, modIndex) => ({
              id: `${String(item.id)}-mod-${modIndex}`,
              name: mod.name,
              priceDeltaMinor: mod.priceDeltaMinor ?? 0,
            })),
            product: {
              id: variantId,
              categoryId: null,
              categoryName: '',
              code: '',
              productName: line.productName,
              name: line.variantName,
              priceMinor: String(line.unitPriceMinor),
              available: null,
            },
          };
        }),
      );
      setSavedTotals({
        subtotalMinor: BigInt(invoice.subtotalMinor),
        discountMinor: BigInt(invoice.discountMinor),
        taxMinor: BigInt(invoice.taxMinor),
        deliveryFeeMinor: BigInt(invoice.deliveryFeeMinor),
        totalMinor: BigInt(invoice.totalMinor),
      });
      setDiscount(decimal(BigInt(invoice.discountMinor)));
      setDeliveryFee(decimal(BigInt(invoice.deliveryFeeMinor)));
      setLastInvoice({
        id: typeof result.invoiceId === 'string' ? result.invoiceId : undefined,
        snapshot: raw,
        number: String(result.invoiceNumber),
      });
      setDrafts((old) => old.filter((draft) => draft.id !== targetOrderId));
      try {
        window.sessionStorage.removeItem(attemptStorageKey);
      } catch {
        /* Storage is unavailable. */
      }
    },
    [attemptStorageKey],
  );
  openDraftRef.current = openDraft;

  React.useEffect(() => {
    if (
      !initialOrderId ||
      !catalog.branchId ||
      checkoutAttempt.current ||
      openedFromList.current === initialOrderId
    )
      return;
    openedFromList.current = initialOrderId;
    let live = true;
    setBusy(true);
    void (async () => {
      const result = await workspaceRequest(
        'management/workspace/orders/' +
          encodeURIComponent(initialOrderId) +
          '?branchId=' +
          encodeURIComponent(catalog.branchId),
      );
      if (!live) return;
      if (result.kind === 'draft' || result.kind === 'order') {
        const opened = await openDraft(initialOrderId, result);
        if (opened && result.kind === 'order') {
          setPaidView(true);
          setSavedPayment({
            status:
              result.status === 'voided'
                ? 'Voided'
                : result.paymentStatus === 'refunded'
                  ? 'Refunded'
                  : result.status === 'completed'
                    ? 'Completed'
                    : result.paymentStatus === 'paid'
                      ? 'Paid'
                      : String(result.status),
            currency: catalog.currency,
            tableCode: null,
            paid: null,
            change: null,
            outstanding: null,
            methods: [],
          });
        }
        return;
      }
      applyFinalizedOrder(initialOrderId, result);
    })()
      .catch((cause: unknown) => {
        if (live) setError(message(cause, 'Could not open the saved order.'));
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
      if (openedFromList.current === initialOrderId) openedFromList.current = '';
    };
  }, [initialOrderId, catalog.branchId, applyFinalizedOrder]);

  React.useEffect(() => {
    const onSynced = (event: Event) => {
      const openId = orderId.current;
      if (!openId || paidViewRef.current || paymentInFlight.current || !catalog.branchId) return;
      const detail = (
        event as CustomEvent<{
          events?: Array<{ eventType?: string; aggregateId?: string | null }>;
          manual?: boolean;
        }>
      ).detail;
      const remoteCompleted = Array.isArray(detail?.events)
        ? detail.events.some(
            (ev) => ev.eventType === 'order.completed' && ev.aggregateId === openId,
          )
        : false;
      if (!remoteCompleted && !detail?.manual) return;
      void workspaceRequest(
        'management/workspace/orders/' +
          encodeURIComponent(openId) +
          '?branchId=' +
          encodeURIComponent(catalog.branchId),
      )
        .then((result) => {
          if (orderId.current !== openId || paidViewRef.current || paymentInFlight.current) return;
          if (result.kind === 'finalized') {
            applyFinalizedOrder(openId, result);
            setNotice(
              result.completedByName
                ? `Order completed by ${String(result.completedByName)} · Invoice ${String(result.invoiceNumber)}`
                : `Order completed · Invoice ${String(result.invoiceNumber)}`,
            );
          } else if (result.kind === 'order' && result.status === 'completed') {
            void openDraftRef.current(openId, result).then((opened) => {
              if (!opened) return;
              setPaidView(true);
              setDrafts((old) => old.filter((draft) => draft.id !== openId));
              setSavedPayment({
                status: 'Completed',
                currency: catalog.currency,
                tableCode: null,
                paid: null,
                change: null,
                outstanding: null,
                methods: [],
              });
            });
          }
        })
        .catch(() => {
          /* Keep the current view intact if the refresh request fails transiently. */
        });
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => window.removeEventListener('workspace-sync-updated', onSynced);
  }, [applyFinalizedOrder, catalog.branchId, catalog.currency]);
  async function createCustomer(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await workspaceRequest(
        catalog.devicePosAvailable ? 'pos/customers' : 'pos/web/customers',
        'POST',
        {
          name: customerName,
          phone: customerPhone,
        },
      );
      changed();
      setCustomer(result.customer);
      setCustomerSearch(result.customer.name);
      setMatches([]);
      setCustomerForm(false);
      setCustomerName('');
      setCustomerPhone('');
    } catch (cause) {
      setError(message(cause, 'Could not save the customer.'));
    } finally {
      setBusy(false);
    }
  }
  async function kitchenPrintOrder() {
    if (!canPrint || !kitchenSignature) {
      setError(
        !canPrint
          ? 'Kitchen printing requires branch access and printing.kitchen permission.'
          : orderType === 'dine_in' && !tableId
            ? 'Select a dining table before printing.'
            : 'Add valid order items before printing.',
      );
      return;
    }
    const eligibleLines = lines.filter((line) => line.product.kitchenPrintEnabled === true);
    if (!eligibleLines.length) {
      setNotice('No items in this order have Kitchen Print enabled.');
      return;
    }
    const hasPriorPrint = (line: Line) =>
      Boolean(
        printed[line.id] ??
        printJobs.find((job) => job.order_item_id === line.id)?.status ??
        (printedItemIds.includes(line.id) ? 'submitted' : ''),
      );
    const unprintedLines = eligibleLines.filter((line) => !hasPriorPrint(line));
    const targetLines = unprintedLines.length > 0 ? unprintedLines : eligibleLines;
    const isReprint = unprintedLines.length === 0;
    let reprintReason = '';
    if (isReprint) {
      if (!catalog.permissions.includes('printing.kitchen.reprint')) {
        setError('Missing printing.kitchen.reprint permission to reprint kitchen items.');
        return;
      }
      if (
        !window.confirm('All kitchen items in this order were already sent. Reprint them together?')
      )
        return;
      reprintReason = window.prompt('Reason for reprinting kitchen ticket?')?.trim() ?? '';
      if (!reprintReason) {
        setError('A reprint reason is required.');
        return;
      }
    }
    setBusy(true);
    setError('');
    setNotice('');
    const created: Array<{ lineId: string; jobId: string | null; ticket: KitchenTicketSnapshot }> =
      [];
    try {
      const saved = await persist(
        kitchenSignature,
        validDetails ? undefined : { purpose: 'kitchen_print' },
      );
      for (const line of targetLines) {
        const result = await workspaceRequest(
          'pos/web/orders/' +
            encodeURIComponent(saved.orderId) +
            '/items/' +
            encodeURIComponent(line.id) +
            '/kitchen-print',
          'POST',
          {
            branchId: catalog.branchId,
            idempotencyKey: newId(),
            paperWidthMm: printWidths.kitchen,
            ...(reprintReason ? { reprintReason } : {}),
          },
        );
        const createdJobId = typeof result.jobId === 'string' && result.jobId ? result.jobId : null;
        created.push({
          lineId: line.id,
          jobId: createdJobId,
          ticket: {
            ...(result.ticket as KitchenTicketSnapshot),
            paperWidthMm: printWidths.kitchen,
          },
        });
      }
      const firstTicket = created[0]!.ticket;
      const combinedTicket: KitchenTicketSnapshot = {
        ...firstTicket,
        items: created.map((entry) => ({
          productName: entry.ticket.productName,
          variantName: entry.ticket.variantName,
          quantity: entry.ticket.quantity,
          notes: entry.ticket.notes ?? null,
          modifiers: entry.ticket.modifiers,
        })),
      };
      try {
        printHtml(
          buildKitchenTicketHtml(combinedTicket),
          'Kitchen ' + (saved.orderNumber || orderNumber),
        );
      } catch (printCause) {
        const printError = message(printCause, 'Browser printing is unavailable.');
        for (const entry of created) {
          if (entry.jobId) {
            await workspaceRequest(
              'pos/web/kitchen-print/' + encodeURIComponent(entry.jobId) + '/attempts',
              'POST',
              { branchId: catalog.branchId, status: 'failed', error: printError },
            ).catch(() => undefined);
            setPrintJobs((old) => [
              {
                id: entry.jobId!,
                order_item_id: entry.lineId,
                status: 'failed',
                error_details: printError,
                reprint_reason: reprintReason || null,
              },
              ...old.filter((item) => item.order_item_id !== entry.lineId),
            ]);
            setPrintedItemIds((old) => (old.includes(entry.lineId) ? old : [...old, entry.lineId]));
          }
          setPrinted((old) => ({ ...old, [entry.lineId]: 'failed' }));
        }
        throw new Error('Browser print failed: ' + printError);
      }
      for (const entry of created) {
        if (entry.jobId) {
          await workspaceRequest(
            'pos/web/kitchen-print/' + encodeURIComponent(entry.jobId) + '/attempts',
            'POST',
            { branchId: catalog.branchId, status: 'submitted' },
          );
          setPrintJobs((old) => [
            {
              id: entry.jobId!,
              order_item_id: entry.lineId,
              status: 'submitted',
              reprint_reason: reprintReason || null,
            },
            ...old.filter((item) => item.order_item_id !== entry.lineId),
          ]);
          setPrintedItemIds((old) => (old.includes(entry.lineId) ? old : [...old, entry.lineId]));
        }
        setPrinted((old) => ({ ...old, [entry.lineId]: 'submitted' }));
      }
      setNotice(
        `${created.length} kitchen item${created.length === 1 ? '' : 's'} submitted together to the browser print dialog.`,
      );
    } catch (cause) {
      setError(message(cause, 'Kitchen printing failed.'));
    } finally {
      setBusy(false);
    }
  }
  function beginPayment() {
    if (checkoutGuidance) {
      if (checkoutGuidance.kind === 'details') {
        if (orderType === 'dine_in') tableRef.current?.focus();
        else recipientRef.current?.focus();
      } else if (checkoutGuidance.kind === 'tax') taxRef.current?.focus();
      else if (checkoutGuidance.kind === 'total') discountRef.current?.focus();
      return;
    }
    if (!signature || !totals || !catalog.canCheckout) {
      setError('The order is not ready for payment. Review the order details.');
      return;
    }
    const total = decimal(totals.totalMinor);
    setPaymentRows([{ id: newId(), method: 'cash', amount: total, tendered: total }]);
    setPaymentOpen(true);
    setError('');
  }
  async function pay(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (paymentInFlight.current) return;
    const recovering = Boolean(checkoutAttempt.current);
    if (!recovering && (!totals || !signature)) return;
    let payments: PosPaymentInput[] = [];
    try {
      if (!recovering) {
        payments = paymentRows.map((row) => {
          const paid = amount(row.amount);
          const tendered = row.method === 'cash' ? amount(row.tendered) : paid;
          if (paid === null || tendered === null) throw new Error('Enter valid payment amounts.');
          return { method: row.method, amountMinor: paid, tenderedMinor: tendered };
        });
        validatePosPayments(totals!.totalMinor, payments);
      }
    } catch (cause) {
      setError(message(cause, 'Check the payment amount.'));
      return;
    }
    paymentInFlight.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (!checkoutAttempt.current) {
        let draftOrderId: string | null = null;
        if (orderId.current) {
          draftOrderId =
            lastSignature.current !== signature || !savedAt
              ? (await persist(signature)).orderId
              : orderId.current;
        } else if (catalog.devicePosAvailable) {
          draftOrderId = (await persist(signature)).orderId;
        }
        const cart = JSON.parse(signature) as {
          orderType: OrderType;
          tableId: string | null;
          customerId: string | null;
          deliveryRecipient: string;
          deliveryPhone: string;
          deliveryAddress: string;
          deliveryFeeMinor: number;
          discountMinor: number;
          items: Array<{
            variantId: string;
            quantity: number;
            notes: string;
            modifiers?: LineModifier[];
          }>;
        };
        checkoutAttempt.current = buildWebCheckoutRequest({
          checkoutKey: newId(),
          branchId: catalog.branchId,
          draftOrderId,
          taxRateId: taxId || null,
          cart,
          totalMinor: totals!.totalMinor,
          payments,
        });
        try {
          window.sessionStorage.setItem(attemptStorageKey, JSON.stringify(checkoutAttempt.current));
        } catch {
          // The in-memory request still protects retries in this open tab.
        }
      }
      setPaymentPending(true);
      const result = await workspaceRequest('pos/web/checkout', 'POST', checkoutAttempt.current);
      const completedId = result.orderId;
      try {
        window.sessionStorage.removeItem(attemptStorageKey);
      } catch {
        /* Storage is unavailable. */
      }
      const snapshot = result.snapshot;
      reset();
      setDrafts((old) => old.filter((draft) => draft.id !== completedId));
      setNotice('Invoice ' + result.invoiceNumber + ' issued.');
      const runTrackedInvoicePrint = async (
        target: { id?: string; snapshot: unknown; number: string },
        options: { isReprint: boolean },
      ) => {
        if (!target.id || !catalog.branchId) {
          printHtml(
            buildCustomerInvoiceHtml({
              ...cloudInvoicePrintSnapshot(target.snapshot),
              paperWidthMm: printWidths.invoice,
            }),
            'Invoice ' + target.number,
          );
          return;
        }
        const idempotencyKey = newId();
        let jobResult: Awaited<ReturnType<typeof workspaceRequest>>;
        try {
          jobResult = await workspaceRequest(
            'pos/web/invoices/' + encodeURIComponent(target.id) + '/print',
            'POST',
            {
              branchId: catalog.branchId,
              idempotencyKey,
              paperWidthMm: printWidths.invoice,
            },
          );
        } catch (firstCause) {
          if (
            firstCause instanceof WorkspaceRequestError &&
            firstCause.code === 'INVOICE_REPRINT_CONFIRM_REQUIRED'
          ) {
            const reason =
              window.prompt('This invoice was already printed. Reason for reprinting?')?.trim() ??
              '';
            if (!reason) {
              throw new Error('A reprint reason is required.');
            }
            jobResult = await workspaceRequest(
              'pos/web/invoices/' + encodeURIComponent(target.id) + '/print',
              'POST',
              {
                branchId: catalog.branchId,
                idempotencyKey: newId(),
                paperWidthMm: printWidths.invoice,
                reprintReason: reason,
              },
            );
          } else {
            throw firstCause;
          }
        }
        const jobId =
          typeof jobResult.jobId === 'string' && jobResult.jobId ? jobResult.jobId : null;
        try {
          printHtml(
            buildCustomerInvoiceHtml({
              ...cloudInvoicePrintSnapshot(target.snapshot),
              paperWidthMm: printWidths.invoice,
            }),
            'Invoice ' + target.number,
          );
        } catch (printCause) {
          const printError = message(printCause, 'Browser printing is unavailable.');
          if (jobId) {
            await workspaceRequest(
              'pos/web/invoice-print/' + encodeURIComponent(jobId) + '/attempts',
              'POST',
              { branchId: catalog.branchId, status: 'failed', error: printError },
            ).catch(() => undefined);
          }
          throw printCause;
        }
        if (jobId) {
          await workspaceRequest(
            'pos/web/invoice-print/' + encodeURIComponent(jobId) + '/attempts',
            'POST',
            { branchId: catalog.branchId, status: 'submitted' },
          ).catch(() => undefined);
        }
        if (options.isReprint) {
          setNotice(
            jobResult.warning
              ? 'Invoice ' +
                  target.number +
                  ' submitted to print dialog. ' +
                  String(jobResult.warning)
              : 'Invoice ' +
                  target.number +
                  ' submitted to the browser print dialog. Paper output is unconfirmed.',
          );
        }
      };
      if (snapshot && catalog.permissions.includes('printing.invoice')) {
        const printedTarget = {
          id: typeof result.invoiceId === 'string' ? result.invoiceId : undefined,
          snapshot,
          number: String(result.invoiceNumber),
        };
        setLastInvoice(printedTarget);
        try {
          await runTrackedInvoicePrint(printedTarget, { isReprint: false });
        } catch {
          setNotice('Invoice ' + result.invoiceNumber + ' issued. Use Print invoice to try again.');
        }
      }
    } catch (cause) {
      if (
        cause instanceof WorkspaceRequestError &&
        (cause.status === 400 ||
          cause.status === 409 ||
          (!recovering && (cause.status === 401 || cause.status === 403))) &&
        cause.code !== 'CHECKOUT_KEY_CONFLICT'
      ) {
        checkoutAttempt.current = null;
        try {
          window.sessionStorage.removeItem(attemptStorageKey);
        } catch {
          /* Storage is unavailable. */
        }
        setPaymentPending(false);
        if (recovering && !signature) setPaymentOpen(false);
      }
      const detail = message(cause, 'Payment could not be confirmed.');
      setError(
        checkoutAttempt.current
          ? detail + ' Retry confirmation for this same checkout before starting another sale.'
          : detail,
      );
    } finally {
      paymentInFlight.current = false;
      setBusy(false);
    }
  }

  const categories = [
    ...new Map(
      catalog.products.map((product) => [
        product.categoryId ?? 'uncategorized',
        product.categoryName,
      ]),
    ).entries(),
  ];
  const visible = catalog.products.filter(
    (product) =>
      (category === 'all' || (product.categoryId ?? 'uncategorized') === category) &&
      (product.productName + ' ' + product.name + ' ' + product.code)
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const totalItems = lines.reduce((sum, line) => sum + line.quantity, 0);
  const showingSavedTotals = (viewOnly || taxId === '__saved__') && savedTotals;
  const summary = showingSavedTotals || totals;
  const displayCurrency = savedPayment?.currency ?? catalog.currency;
  const canPay = catalog.canCheckout && checkoutGuidance?.kind !== 'configuration';
  const canPrint = Boolean(catalog.branchId) && catalog.permissions.includes('printing.kitchen');

  return (
    <main className="web-pos-page">
      <div className="web-pos-toolbar">
        <div className="web-pos-types" aria-label="Order type">
          {(
            [
              ['dine_in', 'Dine in', 'utensils'],
              ['takeaway', 'Takeaway', 'bag'],
              ['delivery', 'Delivery', 'bike'],
            ] as const
          ).map(([value, label, icon]) => (
            <button
              key={value}
              type="button"
              aria-pressed={orderType === value}
              disabled={viewOnly}
              onClick={() => {
                changed();
                setOrderType(value);
              }}
            >
              <PosIcon name={icon} />
              {label}
            </button>
          ))}
        </div>
        {orderType === 'dine_in' && (
          <label className="web-pos-table-select">
            <PosIcon name="table" />
            <select
              ref={tableRef}
              aria-label="Select table"
              value={tableId}
              disabled={viewOnly}
              onChange={(e) => {
                changed();
                setTableId(e.target.value);
              }}
            >
              <option value="">Select table</option>
              {paidView && tableId && !catalog.tables.some((table) => table.id === tableId) && (
                <option value={tableId}>{savedPayment?.tableCode ?? 'Saved table'}</option>
              )}
              {catalog.tables.map((table) => (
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
        {catalog.branches.length > 1 && (
          <select
            className="web-pos-branch"
            aria-label="Branch"
            value={catalog.branchId}
            disabled={busy || saving}
            onChange={(e) => {
              if (
                lines.length &&
                !window.confirm('Switch branch? Unsaved changes will be cleared.')
              )
                return;
              reset();
              onBranchChange(e.target.value);
            }}
          >
            {catalog.branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="web-pos-new" onClick={newOrder} disabled={busy || saving}>
          <PosIcon name="plus" /> New order
        </button>
        <div className="web-pos-status" aria-live="polite">
          <strong>{orderNumber ? 'Order ' + orderNumber : 'New order'}</strong>
          <span className={savedAt ? 'saved' : ''}>
            {paidView
              ? `${savedPayment?.status ?? 'Finalized'} · View only`
              : saving
                ? 'Saving…'
                : savedAt
                  ? 'Saved ' +
                    new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  : 'Unsaved changes'}
          </span>
        </div>
      </div>

      <div className="web-pos-workspace">
        <section className="web-menu-panel" aria-label="Branch menu">
          <div className="web-menu-heading">
            <div>
              <p className="web-pos-eyebrow">BRANCH MENU</p>
              <h1>Choose items</h1>
            </div>
            <button
              className="web-pos-icon"
              type="button"
              title="Refresh menu"
              aria-label="Refresh menu"
              disabled={loading || busy || saving}
              onClick={onRefresh}
            >
              <PosIcon name="refresh" />
            </button>
          </div>
          <label className="web-pos-search">
            <PosIcon name="search" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search menu items"
              placeholder="Search menu items…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <kbd>/</kbd>
          </label>
          <nav className="web-categories" aria-label="Product categories">
            <button
              type="button"
              aria-pressed={category === 'all'}
              onClick={() => setCategory('all')}
            >
              All items
            </button>
            {categories.map(([id, name]) => (
              <button
                key={id}
                type="button"
                aria-pressed={category === id}
                onClick={() => setCategory(id)}
              >
                {name}
              </button>
            ))}
          </nav>
          {loadError && (
            <p className="form-error" role="alert">
              {loadError}
            </p>
          )}
          {visible.length ? (
            <div className="web-product-grid">
              {visible.map((product, index) => (
                <button
                  key={product.id}
                  type="button"
                  className="web-product-card"
                  disabled={!canCreate || product.available === false || busy || viewOnly}
                  onClick={() => addProduct(product)}
                >
                  <span className={'web-product-art art-' + (index % 3)}>
                    <span>{product.productName.slice(0, 1).toUpperCase()}</span>
                    {product.available === true && <i className="web-available" />}
                    {product.available === false && <em>Out of stock</em>}
                  </span>
                  <small>{product.categoryName}</small>
                  <strong>{product.productName}</strong>
                  <span className="web-variant">{product.name}</span>
                  {!!product.modifierGroups?.length && (
                    <small className="web-product-mod-hint">Options available</small>
                  )}
                  <b>{formatMinor(product.priceMinor, catalog.currency)}</b>
                </button>
              ))}
            </div>
          ) : (
            <p className="empty-state">{loading ? 'Loading menu…' : 'No matching menu items.'}</p>
          )}

          <section className="web-active-orders" aria-label="Active orders">
            <h2>
              Active orders <span>{drafts.length}</span>
            </h2>
            {drafts.length ? (
              <div className="web-draft-list">
                {drafts.map((draft) => {
                  const table = catalog.tables.find((entry) => entry.id === draft.dining_table_id);
                  return (
                    <button
                      key={draft.id}
                      type="button"
                      disabled={busy || saving}
                      aria-current={orderId.current === draft.id ? 'true' : undefined}
                      onClick={() => void openDraft(draft.id)}
                    >
                      <span>
                        <strong>
                          {[draft.customer_name_snapshot, table?.code]
                            .filter(Boolean)
                            .join(' · ') || draft.order_type.replace('_', ' ')}
                        </strong>
                        <small>
                          {draft.order_number} ·{' '}
                          {new Date(draft.updated_at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </small>
                      </span>
                      <b>{formatMinor(draft.total_minor, catalog.currency)}</b>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p>Saved active orders appear here.</p>
            )}
          </section>
        </section>

        <aside className="web-ticket-panel" aria-label="Order ticket">
          {viewOnly ? (
            <p className="web-view-only" role="status">
              {paidView
                ? `${savedPayment?.status ?? 'Completed'} order · View only`
                : lockedDraftReason || 'Order · View only'}
            </p>
          ) : orderNumber ? (
            <p className="web-view-only" role="status">
              Active order · Editable
            </p>
          ) : null}
          <div className="web-ticket-meta">
            <div className="web-customer-control">
              <span className="web-customer-avatar">
                {customer ? customer.name.slice(0, 1).toUpperCase() : '+'}
              </span>
              <input
                aria-label="Search customer"
                placeholder="Add customer (optional)"
                value={customerSearch}
                readOnly={viewOnly}
                onChange={(e) => {
                  changed();
                  setCustomer(null);
                  setCustomerSearch(e.target.value);
                }}
              />
              {customer && (
                <button
                  type="button"
                  className="web-plain-icon"
                  disabled={viewOnly}
                  aria-label="Remove customer"
                  onClick={() => {
                    changed();
                    setCustomer(null);
                    setCustomerSearch('');
                  }}
                >
                  <PosIcon name="close" />
                </button>
              )}
              {!!matches.length && (
                <div className="web-customer-results">
                  {matches.map((match) => (
                    <button
                      key={match.id}
                      type="button"
                      onClick={() => {
                        changed();
                        setCustomer(match);
                        setCustomerSearch(match.name);
                        setMatches([]);
                      }}
                    >
                      <strong>{match.name}</strong>
                      <small>{match.phone ?? match.email}</small>
                    </button>
                  ))}
                </div>
              )}
              {customerSearch.trim() &&
                !customer &&
                !viewOnly &&
                catalog.canCheckout &&
                catalog.permissions.includes('customers.create') && (
                  <button
                    type="button"
                    className="web-create-customer"
                    onClick={() => {
                      setCustomerName(customerSearch);
                      setCustomerForm(true);
                    }}
                  >
                    Create new
                  </button>
                )}
            </div>
          </div>
          {orderType === 'delivery' && (
            <div className="web-delivery-fields">
              <label>
                Recipient
                <input
                  ref={recipientRef}
                  value={deliveryRecipient}
                  readOnly={viewOnly}
                  onChange={(e) => {
                    changed();
                    setDeliveryRecipient(e.target.value);
                  }}
                  placeholder="Recipient name"
                />
              </label>
              <label>
                Phone
                <input
                  type="tel"
                  value={deliveryPhone}
                  readOnly={viewOnly}
                  onChange={(e) => {
                    changed();
                    setDeliveryPhone(e.target.value);
                  }}
                  placeholder="Phone number"
                />
              </label>
              <label>
                Delivery address
                <input
                  value={deliveryAddress}
                  readOnly={viewOnly}
                  onChange={(e) => {
                    changed();
                    setDeliveryAddress(e.target.value);
                  }}
                  placeholder="Street, area, city"
                />
              </label>
              <label>
                Delivery fee
                <input
                  inputMode="decimal"
                  value={deliveryFee}
                  readOnly={viewOnly}
                  onChange={(e) => {
                    changed();
                    setDeliveryFee(e.target.value);
                  }}
                  placeholder="0.00"
                />
              </label>
            </div>
          )}
          <div className="web-ticket-columns">
            <span>Item</span>
            <span>Qty</span>
            <span>Total</span>
          </div>
          <div className="web-ticket-lines">
            {lines.length ? (
              lines.map((line) => {
                const calculated = totals?.lines.find((entry) => entry.id === line.id);
                const isLinePrinted = printedItemIds.includes(line.id);
                const previous =
                  printed[line.id] ??
                  printJobs.find((job) => job.order_item_id === line.id)?.status ??
                  (isLinePrinted ? 'submitted' : undefined);
                return (
                  <article className="web-ticket-line" key={line.id}>
                    <div className="web-line-main">
                      <strong>{line.product.productName}</strong>
                      <small>
                        {line.product.name} ·{' '}
                        {formatMinor(line.product.priceMinor, displayCurrency)}
                      </small>
                      {!!line.modifiers?.length && (
                        <small>
                          Modifiers:{' '}
                          {line.modifiers
                            .map(
                              (mod) =>
                                `${mod.name}${mod.priceDeltaMinor ? ` (+${formatMinor(mod.priceDeltaMinor, displayCurrency)})` : ''}`,
                            )
                            .join(', ')}
                        </small>
                      )}
                      {!viewOnly &&
                        !isLinePrinted &&
                        Boolean(
                          (
                            catalog.products.find((p) => p.id === line.variantId)?.modifierGroups ??
                            line.product.modifierGroups
                          )?.length,
                        ) && (
                          <button
                            type="button"
                            className="web-modifier-edit"
                            onClick={() => openLineModifiers(line)}
                          >
                            Edit modifiers
                          </button>
                        )}
                      <small>
                        {previous === 'failed'
                          ? 'Print submission failed'
                          : previous === 'cancelled'
                            ? 'Print cancelled'
                            : previous === 'pending' || previous === 'printing'
                              ? 'Print pending'
                              : previous
                                ? 'Submitted · output unconfirmed'
                                : 'Not printed'}
                      </small>
                      <textarea
                        aria-label={'Note for ' + line.product.productName}
                        placeholder="Add item note"
                        rows={1}
                        value={line.notes}
                        readOnly={viewOnly}
                        onChange={(e) => {
                          changed();
                          setLines((old) =>
                            old.map((entry) =>
                              entry.id === line.id ? { ...entry, notes: e.target.value } : entry,
                            ),
                          );
                        }}
                      />
                    </div>
                    <div className="web-quantity">
                      <button
                        type="button"
                        aria-label={'Decrease ' + line.product.productName}
                        disabled={line.quantity <= 1 || busy || viewOnly}
                        onClick={() => quantity(line.id, -1)}
                      >
                        <PosIcon name="minus" />
                      </button>
                      <span>{line.quantity}</span>
                      <button
                        type="button"
                        aria-label={'Increase ' + line.product.productName}
                        disabled={busy || viewOnly || line.quantity >= 999}
                        onClick={() => quantity(line.id, 1)}
                      >
                        <PosIcon name="plus" />
                      </button>
                    </div>
                    <div className="web-line-price">
                      <strong>
                        {formatMinor(
                          (showingSavedTotals && line.savedTotalMinor
                            ? BigInt(line.savedTotalMinor)
                            : null) ??
                            calculated?.totalMinor ??
                            BigInt(line.product.priceMinor) * BigInt(line.quantity),
                          displayCurrency,
                        )}
                      </strong>
                      <div>
                        <button
                          type="button"
                          className="web-small-icon remove"
                          title={isLinePrinted ? 'Printed items cannot be removed' : 'Remove item'}
                          aria-label={
                            isLinePrinted
                              ? 'Cannot remove printed ' + line.product.productName
                              : 'Remove ' + line.product.productName
                          }
                          disabled={busy || saving || viewOnly || isLinePrinted}
                          onClick={() => quantity(line.id, -line.quantity)}
                        >
                          <PosIcon name="trash" />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })
            ) : (
              <div className="web-empty-ticket">
                <PosIcon name="bag" />
                <strong>Your ticket is empty</strong>
                <span>Choose menu items to start an order.</span>
              </div>
            )}
          </div>
          <div className="web-ticket-summary">
            {!paidView && (
              <>
                <label>
                  <span>Tax rate</span>
                  <select
                    ref={taxRef}
                    aria-label="Tax rate"
                    value={taxId}
                    disabled={viewOnly}
                    onChange={(e) => {
                      changed();
                      setTaxId(e.target.value);
                    }}
                  >
                    <option value="">No tax</option>
                    {taxId === '__saved__' && (
                      <option value="__saved__" disabled>
                        Saved tax rates
                      </option>
                    )}
                    {catalog.taxRates.map((rate) => (
                      <option key={rate.id} value={rate.id}>
                        {rate.name} · {rate.rateBasisPoints / 100}%
                      </option>
                    ))}
                  </select>
                </label>
                {canDiscount && (catalog.discountPresets?.length ?? 0) > 0 && (
                  <label>
                    <span>Discount preset</span>
                    <select
                      aria-label="Discount preset"
                      defaultValue=""
                      disabled={viewOnly || !lines.length}
                      onChange={(e) => {
                        const preset = catalog.discountPresets?.find(
                          (p) => p.id === e.target.value,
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
                        changed();
                        setDiscount(decimal(computed));
                      }}
                    >
                      <option value="">Custom / none</option>
                      {catalog.discountPresets!.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} (
                          {p.discountType === 'percent'
                            ? `${(Number(p.value) / 100).toFixed(2)}%`
                            : formatMinor(p.value, catalog.currency)}
                          )
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  <span>Discount</span>
                  <span className="web-currency-input">
                    {catalog.currency}
                    <input
                      ref={discountRef}
                      aria-label="Order discount"
                      value={discount}
                      disabled={!canDiscount || viewOnly}
                      inputMode="decimal"
                      placeholder="0.00"
                      onChange={(e) => {
                        changed();
                        setDiscount(e.target.value);
                      }}
                    />
                  </span>
                </label>
              </>
            )}
            <div>
              <span>Subtotal</span>
              <strong>{formatMinor(summary?.subtotalMinor ?? 0n, displayCurrency)}</strong>
            </div>
            {!!(showingSavedTotals ? showingSavedTotals.discountMinor : discountMinor) && (
              <div>
                <span>Discount</span>
                <strong>
                  −{' '}
                  {formatMinor(
                    showingSavedTotals ? showingSavedTotals.discountMinor : discountMinor,
                    displayCurrency,
                  )}
                </strong>
              </div>
            )}
            <div>
              <span>Tax</span>
              <strong>{formatMinor(summary?.taxMinor ?? 0n, displayCurrency)}</strong>
            </div>
            {orderType === 'delivery' && (
              <div>
                <span>Delivery</span>
                <strong>
                  {formatMinor(
                    showingSavedTotals
                      ? showingSavedTotals.deliveryFeeMinor
                      : (deliveryMinor ?? 0n),
                    displayCurrency,
                  )}
                </strong>
              </div>
            )}
            <div className="web-summary-total">
              <strong>{paidView ? 'Total' : 'Total due'}</strong>
              <span>
                <b>{formatMinor(summary?.totalMinor ?? 0n, displayCurrency)}</b>
                <small>
                  {totalItems} {totalItems === 1 ? 'item' : 'items'}
                </small>
              </span>
            </div>
            {savedPayment && savedPayment.paid !== null && (
              <>
                <div>
                  <span>
                    Paid
                    {savedPayment.methods.length ? ` (${savedPayment.methods.join(' + ')})` : ''}
                  </span>
                  <strong>{formatMinor(savedPayment.paid, displayCurrency)}</strong>
                </div>
                <div>
                  <span>Change</span>
                  {savedPayment.change !== null && (
                    <strong>{formatMinor(savedPayment.change, displayCurrency)}</strong>
                  )}
                </div>
                {savedPayment.outstanding !== null && savedPayment.outstanding > 0 && (
                  <div>
                    <span>Outstanding</span>
                    <strong>{formatMinor(savedPayment.outstanding, displayCurrency)}</strong>
                  </div>
                )}
              </>
            )}
            {((error && !paymentOpen) || loadError) && (
              <p className="form-error" role="alert">
                {error || loadError}
              </p>
            )}
            {notice && (
              <p className="web-pos-notice" role="status">
                {notice}
              </p>
            )}
            {lastInvoice &&
              (!paidView ||
                catalog.permissions.includes('printing.invoice.reprint') ||
                catalog.permissions.includes('printing.invoice')) && (
                <button
                  type="button"
                  className="web-pos-new"
                  disabled={busy}
                  onClick={() => {
                    if (!window.confirm('Print invoice ' + lastInvoice.number + ' again?')) return;
                    void (async () => {
                      setBusy(true);
                      setError('');
                      try {
                        if (!lastInvoice.id || !catalog.branchId) {
                          printHtml(
                            buildCustomerInvoiceHtml({
                              ...cloudInvoicePrintSnapshot(lastInvoice.snapshot),
                              paperWidthMm: printWidths.invoice,
                            }),
                            'Invoice ' + lastInvoice.number,
                          );
                          return;
                        }
                        let jobResult: Awaited<ReturnType<typeof workspaceRequest>>;
                        try {
                          jobResult = await workspaceRequest(
                            'pos/web/invoices/' + encodeURIComponent(lastInvoice.id) + '/print',
                            'POST',
                            {
                              branchId: catalog.branchId,
                              idempotencyKey: newId(),
                              paperWidthMm: printWidths.invoice,
                            },
                          );
                        } catch (firstCause) {
                          if (
                            firstCause instanceof WorkspaceRequestError &&
                            firstCause.code === 'INVOICE_REPRINT_CONFIRM_REQUIRED'
                          ) {
                            const reason =
                              window
                                .prompt('This invoice was already printed. Reason for reprinting?')
                                ?.trim() ?? '';
                            if (!reason) {
                              setError('A reprint reason is required.');
                              return;
                            }
                            jobResult = await workspaceRequest(
                              'pos/web/invoices/' + encodeURIComponent(lastInvoice.id) + '/print',
                              'POST',
                              {
                                branchId: catalog.branchId,
                                idempotencyKey: newId(),
                                paperWidthMm: printWidths.invoice,
                                reprintReason: reason,
                              },
                            );
                          } else {
                            throw firstCause;
                          }
                        }
                        const jobId =
                          typeof jobResult.jobId === 'string' && jobResult.jobId
                            ? jobResult.jobId
                            : null;
                        try {
                          printHtml(
                            buildCustomerInvoiceHtml({
                              ...cloudInvoicePrintSnapshot(lastInvoice.snapshot),
                              paperWidthMm: printWidths.invoice,
                            }),
                            'Invoice ' + lastInvoice.number,
                          );
                        } catch (printCause) {
                          const printError = message(
                            printCause,
                            'Browser printing is unavailable.',
                          );
                          if (jobId) {
                            await workspaceRequest(
                              'pos/web/invoice-print/' + encodeURIComponent(jobId) + '/attempts',
                              'POST',
                              { branchId: catalog.branchId, status: 'failed', error: printError },
                            ).catch(() => undefined);
                          }
                          throw printCause;
                        }
                        if (jobId) {
                          await workspaceRequest(
                            'pos/web/invoice-print/' + encodeURIComponent(jobId) + '/attempts',
                            'POST',
                            { branchId: catalog.branchId, status: 'submitted' },
                          ).catch(() => undefined);
                        }
                        setNotice(
                          jobResult.warning
                            ? 'Invoice ' +
                                lastInvoice.number +
                                ' submitted to print dialog. ' +
                                String(jobResult.warning)
                            : 'Invoice ' +
                                lastInvoice.number +
                                ' submitted to the browser print dialog. Paper output is unconfirmed.',
                        );
                      } catch (cause) {
                        setError(message(cause, 'Invoice printing failed.'));
                      } finally {
                        setBusy(false);
                      }
                    })();
                  }}
                >
                  Print invoice
                </button>
              )}
            {!viewOnly &&
              canPrint &&
              lines.length > 0 &&
              (() => {
                const eligible = lines.filter((line) => line.product.kitchenPrintEnabled === true);
                const unprintedCount = eligible.filter(
                  (line) =>
                    !(
                      printed[line.id] ??
                      printJobs.find((job) => job.order_item_id === line.id)?.status ??
                      (printedItemIds.includes(line.id) ? 'submitted' : '')
                    ),
                ).length;
                return (
                  <button
                    type="button"
                    className="web-pos-new"
                    disabled={busy || saving || !validKitchenOrderDetails || eligible.length === 0}
                    title={
                      !validKitchenOrderDetails
                        ? 'Select a dining table before printing'
                        : eligible.length === 0
                          ? 'No items in this order have Kitchen Print enabled'
                          : unprintedCount > 0
                            ? `Print ${unprintedCount} new kitchen item(s) together`
                            : 'Reprint all kitchen items together'
                    }
                    onClick={() => void kitchenPrintOrder()}
                  >
                    <PosIcon name="printer" />{' '}
                    {eligible.length === 0
                      ? 'Kitchen print'
                      : unprintedCount > 0
                        ? `Kitchen print (${unprintedCount})`
                        : 'Reprint kitchen'}
                  </button>
                );
              })()}
            {(!viewOnly || payableDraft) && (
              <button
                type="button"
                className="web-pay-button"
                disabled={!canPay || !lines.length || busy || saving || hasLegacyModifiers}
                aria-describedby={checkoutGuidance ? 'web-checkout-guidance' : undefined}
                onClick={beginPayment}
              >
                Take payment <span>{formatMinor(totals?.totalMinor ?? 0n, catalog.currency)}</span>
              </button>
            )}
            {(!viewOnly || payableDraft) && checkoutGuidance && (
              <p id="web-checkout-guidance" className="web-pos-help" role="status">
                {checkoutGuidance.message}
              </p>
            )}
          </div>
        </aside>
      </div>

      {modifierPicker && (
        <div className="web-pos-overlay">
          <form
            className="web-pos-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={'Modifiers for ' + modifierPicker.product.productName}
            onSubmit={confirmModifiers}
          >
            <h2>{modifierPicker.product.productName}</h2>
            <p>
              {modifierPicker.product.name} ·{' '}
              <strong>
                {formatMinor(
                  BigInt(modifierPicker.product.priceMinor) +
                    (modifierPicker.product.modifierGroups ?? []).reduce(
                      (sum, group) =>
                        sum +
                        group.modifiers
                          .filter((opt) => modifierPicker.selectedIds.includes(opt.id))
                          .reduce((acc, opt) => acc + BigInt(opt.priceDeltaMinor), 0n),
                      0n,
                    ),
                  catalog.currency,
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
                <fieldset className="web-payment-row" key={group.id}>
                  <legend>
                    {group.name} · {ruleLabel}
                  </legend>
                  {group.modifiers.map((option) => {
                    const checked = modifierPicker.selectedIds.includes(option.id);
                    const isSingleRequired = group.maxSelect === 1 && requiredMin === 1;
                    return (
                      <label className="web-modifier-option" key={option.id}>
                        <span>
                          <input
                            type={isSingleRequired ? 'radio' : 'checkbox'}
                            name={'mod-group-' + group.id}
                            checked={checked}
                            onChange={() => togglePickerModifier(group, option.id)}
                          />
                          <span>{option.name}</span>
                        </span>
                        <b>
                          {option.priceDeltaMinor
                            ? `+${formatMinor(option.priceDeltaMinor, catalog.currency)}`
                            : 'Included'}
                        </b>
                      </label>
                    );
                  })}
                </fieldset>
              );
            })}
            {modifierPicker.error && (
              <p className="form-error" role="alert">
                {modifierPicker.error}
              </p>
            )}
            <div className="web-dialog-actions">
              <button type="button" className="web-pos-new" onClick={() => setModifierPicker(null)}>
                Cancel
              </button>
              <button type="submit">
                {modifierPicker.lineId ? 'Update item' : 'Add to order'}
              </button>
            </div>
          </form>
        </div>
      )}
      {paymentOpen && (
        <div className="web-pos-overlay">
          <form
            className="web-pos-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Take payment"
            onSubmit={(e) => void pay(e)}
          >
            <h2>Take payment</h2>
            <p>
              Total due{' '}
              <strong>
                {formatMinor(
                  (checkoutAttempt.current?.expectedTotalMinor as number | undefined) ??
                    totals?.totalMinor ??
                    0n,
                  catalog.currency,
                )}
              </strong>
            </p>
            {!paymentPending &&
              paymentRows.map((row, index) => (
                <fieldset className="web-payment-row" key={row.id}>
                  <legend>Payment {index + 1}</legend>
                  <label>
                    Payment method
                    <select
                      value={row.method}
                      onChange={(e) =>
                        setPaymentRows((old) =>
                          old.map((p) =>
                            p.id === row.id
                              ? {
                                  ...p,
                                  method: e.target.value as PosPaymentInput['method'],
                                  tendered: p.amount,
                                }
                              : p,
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
                    Amount
                    <input
                      inputMode="decimal"
                      value={row.amount}
                      required
                      onChange={(e) =>
                        setPaymentRows((old) =>
                          old.map((p) =>
                            p.id === row.id
                              ? {
                                  ...p,
                                  amount: e.target.value,
                                  tendered: p.method === 'cash' ? p.tendered : e.target.value,
                                }
                              : p,
                          ),
                        )
                      }
                    />
                  </label>
                  {row.method === 'cash' && (
                    <label>
                      Tendered amount
                      <input
                        inputMode="decimal"
                        value={row.tendered}
                        required
                        onChange={(e) =>
                          setPaymentRows((old) =>
                            old.map((p) =>
                              p.id === row.id ? { ...p, tendered: e.target.value } : p,
                            ),
                          )
                        }
                      />
                    </label>
                  )}
                  {paymentRows.length > 1 && (
                    <button
                      type="button"
                      className="web-pos-new"
                      onClick={() => setPaymentRows((old) => old.filter((p) => p.id !== row.id))}
                    >
                      Remove payment
                    </button>
                  )}
                </fieldset>
              ))}
            {!paymentPending && paymentRows.length < 10 && (
              <button
                type="button"
                className="web-pos-new"
                onClick={() =>
                  setPaymentRows((old) => [
                    ...old,
                    {
                      id: newId(),
                      method: 'cash',
                      amount: '0.00',
                      tendered: '0.00',
                    },
                  ])
                }
              >
                Add payment
              </button>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="web-dialog-actions">
              <button
                type="button"
                className="web-pos-new"
                disabled={busy || paymentPending}
                onClick={() => setPaymentOpen(false)}
              >
                Cancel
              </button>
              <button disabled={busy}>
                {busy ? 'Processing…' : paymentPending ? 'Retry confirmation' : 'Confirm payment'}
              </button>
            </div>
          </form>
        </div>
      )}
      {customerForm && (
        <div className="web-pos-overlay">
          <form
            className="web-pos-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Create customer"
            onSubmit={(e) => void createCustomer(e)}
          >
            <h2>Create customer</h2>
            <label>
              Name
              <input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                required
                maxLength={191}
              />
            </label>
            <label>
              Phone
              <input
                type="tel"
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                required
                maxLength={50}
              />
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <div className="web-dialog-actions">
              <button
                type="button"
                className="web-pos-new"
                disabled={busy}
                onClick={() => setCustomerForm(false)}
              >
                Cancel
              </button>
              <button disabled={busy}>{busy ? 'Saving…' : 'Save customer'}</button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
