import type { PosPaymentInput } from '@restaurant/business-logic';

/** Kitchen tickets never require customer or delivery details; only dine-in needs a table. */
export function isKitchenPrintOrderReady(
  orderType: 'dine_in' | 'takeaway' | 'delivery',
  tableId: string,
): boolean {
  return orderType === 'dine_in' ? Boolean(tableId) : true;
}

export type ModifierOptionCatalog = {
  id: string;
  modifierGroupId: string;
  name: string;
  priceDeltaMinor: number;
  sortOrder: number;
};

export type ModifierGroupCatalog = {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number | null;
  isRequired: boolean;
  sortOrder: number;
  modifiers: ModifierOptionCatalog[];
};

export function getWebCheckoutGuidance(input: {
  branchId: string;
  locationCount: number | null;
  canCreate: boolean;
  canFinalize: boolean;
  discountNeedsPermission: boolean;
  itemCount: number;
  orderType: 'dine_in' | 'takeaway' | 'delivery';
  tableId: string;
  deliveryComplete: boolean;
  supportedTax: boolean;
  validTotal: boolean;
  hasModifiers?: boolean;
  hasLegacyModifiers?: boolean;
}): { kind: 'configuration' | 'cart' | 'details' | 'tax' | 'total'; message: string } | null {
  if (!input.branchId)
    return { kind: 'configuration', message: 'Select an available branch to take payment.' };
  if (!input.canCreate || !input.canFinalize)
    return {
      kind: 'configuration',
      message: 'Your account needs order creation and payment permissions.',
    };
  if (input.locationCount !== null && input.locationCount !== 1)
    return {
      kind: 'configuration',
      message: 'This branch needs exactly one active stock location before checkout.',
    };
  if (!input.itemCount) return { kind: 'cart', message: 'Add an item to take payment.' };
  if (input.hasLegacyModifiers || input.hasModifiers)
    return {
      kind: 'configuration',
      message: 'This draft includes item modifiers that must be checked out on its original POS.',
    };
  if (input.discountNeedsPermission)
    return {
      kind: 'configuration',
      message: 'This order includes a discount that requires discount permission.',
    };
  if (input.orderType === 'dine_in' && !input.tableId)
    return { kind: 'details', message: 'Select a table for this dine-in order.' };
  if (input.orderType === 'delivery' && !input.deliveryComplete)
    return { kind: 'details', message: 'Enter the delivery recipient, phone and address.' };
  if (!input.supportedTax)
    return {
      kind: 'tax',
      message: 'This draft uses unavailable or mixed tax rates. Review it on its original POS.',
    };
  if (!input.validTotal)
    return {
      kind: 'total',
      message: 'Check the discount and delivery amounts. The total must be greater than zero.',
    };
  return null;
}

type Cart = {
  orderType: 'dine_in' | 'takeaway' | 'delivery';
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
    modifierIds?: string[];
    modifiers?: Array<{ id?: string; modifierId?: string | null }>;
  }>;
};

function minor(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Amount exceeds the supported range.');
  return Number(value);
}

/** Send selections and payment amounts only. The server resolves prices and tax rates. */
export function buildWebCheckoutRequest(input: {
  checkoutKey: string;
  branchId: string;
  draftOrderId: string | null;
  taxRateId: string | null;
  cart: Cart;
  totalMinor: bigint;
  payments: PosPaymentInput[];
}) {
  const { cart } = input;
  return {
    checkoutKey: input.checkoutKey,
    branchId: input.branchId,
    draftOrderId: input.draftOrderId,
    orderType: cart.orderType,
    tableId: cart.tableId,
    customerId: cart.customerId,
    taxRateId: input.taxRateId,
    deliveryRecipient: cart.deliveryRecipient,
    deliveryPhone: cart.deliveryPhone,
    deliveryAddress: cart.deliveryAddress,
    deliveryFeeMinor: cart.deliveryFeeMinor,
    discountMinor: cart.discountMinor,
    items: cart.items.map(({ variantId, quantity, notes, modifierIds, modifiers }) => {
      const ids =
        modifierIds ??
        (modifiers ?? []).map((mod) => mod.modifierId).filter((id): id is string => Boolean(id));
      return {
        variantId,
        quantity,
        notes,
        ...(ids.length ? { modifierIds: ids } : {}),
      };
    }),
    expectedTotalMinor: minor(input.totalMinor),
    payments: input.payments.map((payment) => ({
      method: payment.method,
      amountMinor: minor(payment.amountMinor),
      tenderedMinor: minor(payment.tenderedMinor),
    })),
  };
}
