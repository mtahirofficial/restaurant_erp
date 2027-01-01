import { roundHalfUp } from './precision.js';

export interface PosModifier {
  id?: string;
  name: string;
  priceDeltaMinor: bigint;
}

export interface PosLineInput {
  id: string;
  quantity: number;
  unitPriceMinor: bigint;
  modifiers?: PosModifier[];
  taxRateBasisPoints: number;
  notes?: string;
}

export interface CartLineModifierIdentity {
  modifierId?: string | null | undefined;
  modifierGroupId?: string | null | undefined;
  id?: string | null | undefined;
  quantity?: number | null | undefined;
  name?: string | undefined;
}

export interface CartLineMatchable {
  id: string;
  productId?: string | null | undefined;
  variantId: string;
  quantity: number;
  modifiers?: readonly CartLineModifierIdentity[] | undefined;
}

export function canonicalModifierSelectionKey(
  modifiers: readonly CartLineModifierIdentity[] | undefined,
): string {
  if (!modifiers || modifiers.length === 0) return '';
  return modifiers
    .map((modifier) => {
      const catalogId = (modifier.modifierId ?? '').trim().toLowerCase();
      const fallbackId = (modifier.id ?? '').trim().toLowerCase();
      const qty = modifier.quantity ?? 1;
      if (!Number.isSafeInteger(qty) || qty < 1) {
        throw new RangeError('Modifier quantity must be a positive whole number');
      }
      const identity = catalogId
        ? `m:${catalogId}`
        : fallbackId
          ? `l:${fallbackId}`
          : `n:${(modifier.name ?? '').trim().toLowerCase()}`;
      return `${identity}|q:${qty}`;
    })
    .sort()
    .join(',');
}

export function cartItemMatchKey(line: Omit<CartLineMatchable, 'id' | 'quantity'>): string {
  const productKey = (line.productId ?? '').trim().toLowerCase();
  const variantKey = line.variantId.trim().toLowerCase();
  const modKey = canonicalModifierSelectionKey(line.modifiers);
  return `${productKey}::${variantKey}::${modKey}`;
}

export function areCartLinesMatching(
  left: Omit<CartLineMatchable, 'id' | 'quantity'>,
  right: Omit<CartLineMatchable, 'id' | 'quantity'>,
): boolean {
  if (left.variantId.trim().toLowerCase() !== right.variantId.trim().toLowerCase()) {
    return false;
  }
  const leftProduct = (left.productId ?? '').trim().toLowerCase();
  const rightProduct = (right.productId ?? '').trim().toLowerCase();
  if (leftProduct && rightProduct && leftProduct !== rightProduct) {
    return false;
  }
  const leftKey = canonicalModifierSelectionKey(left.modifiers);
  const rightKey = canonicalModifierSelectionKey(right.modifiers);
  if (leftKey !== rightKey) return false;
  // Also enforce modifierGroupId equality when both sides supply group identity.
  const leftWithGroup = (left.modifiers ?? []).map((m) => ({
    key: canonicalModifierSelectionKey([m]),
    group: (m.modifierGroupId ?? '').trim().toLowerCase(),
  }));
  const rightWithGroup = (right.modifiers ?? []).map((m) => ({
    key: canonicalModifierSelectionKey([m]),
    group: (m.modifierGroupId ?? '').trim().toLowerCase(),
  }));
  if (
    leftWithGroup.length > 0 &&
    leftWithGroup.every((entry) => entry.group) &&
    rightWithGroup.every((entry) => entry.group)
  ) {
    const leftGroupSig = leftWithGroup
      .map((entry) => `${entry.group}|${entry.key}`)
      .sort()
      .join(',');
    const rightGroupSig = rightWithGroup
      .map((entry) => `${entry.group}|${entry.key}`)
      .sort()
      .join(',');
    return leftGroupSig === rightGroupSig;
  }
  return true;
}

export interface AddOrIncrementCartLineOptions<T extends CartLineMatchable> {
  maxQuantity?: number;
  isLocked?: (line: T) => boolean;
}

export function addOrIncrementCartLine<T extends CartLineMatchable>(
  lines: T[],
  selected: T,
  options?: AddOrIncrementCartLineOptions<T>,
): T[] {
  if (!Number.isSafeInteger(selected.quantity) || selected.quantity < 1)
    throw new RangeError('Item quantity must be a positive whole number');
  const maxQuantity = options?.maxQuantity;
  const isLocked = options?.isLocked;
  const existing = lines.find((line) => areCartLinesMatching(line, selected) && !isLocked?.(line));
  if (!existing) return [...lines, selected];
  const rawQuantity = existing.quantity + selected.quantity;
  if (!Number.isSafeInteger(rawQuantity))
    throw new RangeError('Item quantity exceeds the supported range');
  const quantity = maxQuantity !== undefined ? Math.min(maxQuantity, rawQuantity) : rawQuantity;
  return lines.map((line) => (line.id === existing.id ? { ...line, quantity } : line));
}

export function updateCartLineQuantity<T extends { id: string; quantity: number }>(
  lines: T[],
  lineId: string,
  delta: number,
): T[] {
  if (!Number.isSafeInteger(delta)) throw new RangeError('Quantity change must be a whole number');
  return lines.flatMap((line) => {
    if (line.id !== lineId) return [line];
    const quantity = line.quantity + delta;
    if (!Number.isSafeInteger(quantity))
      throw new RangeError('Item quantity exceeds the supported range');
    return quantity > 0 ? [{ ...line, quantity }] : [];
  });
}

export interface PosCalculatedLine extends PosLineInput {
  unitTotalMinor: bigint;
  subtotalMinor: bigint;
  discountMinor: bigint;
  taxableMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
}

export function calculatePosTotals<T extends PosLineInput>(
  lines: T[],
  discountMinor: bigint,
  deliveryFeeMinor: bigint,
) {
  if (discountMinor < 0n || deliveryFeeMinor < 0n)
    throw new RangeError('Discount and delivery fee cannot be negative');
  if (lines.length === 0) throw new Error('An order must contain at least one item');
  const prepared = lines.map((line) => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      throw new RangeError('Item quantity must be a positive whole number');
    if (line.unitPriceMinor < 0n || line.taxRateBasisPoints < 0 || line.taxRateBasisPoints > 10_000)
      throw new RangeError('Item price or tax rate is invalid');
    const modifierTotal = (line.modifiers ?? []).reduce(
      (sum, modifier) => sum + modifier.priceDeltaMinor,
      0n,
    );
    const unitTotal = line.unitPriceMinor + modifierTotal;
    if (unitTotal < 0n) throw new RangeError('An item price cannot be negative');
    return { ...line, unitTotalMinor: unitTotal, subtotalMinor: unitTotal * BigInt(line.quantity) };
  });
  const subtotalMinor = prepared.reduce((sum, line) => sum + line.subtotalMinor, 0n);
  if (discountMinor > subtotalMinor) throw new RangeError('Discount cannot exceed the subtotal');

  let remainingDiscount = discountMinor;
  const calculated = prepared.map((line, index) => {
    const allocated =
      index === prepared.length - 1
        ? remainingDiscount
        : subtotalMinor === 0n
          ? 0n
          : (discountMinor * line.subtotalMinor) / subtotalMinor;
    remainingDiscount -= allocated;
    const taxableMinor = line.subtotalMinor - allocated;
    const taxMinor = roundHalfUp(taxableMinor * BigInt(line.taxRateBasisPoints), 10_000n);
    return {
      ...line,
      discountMinor: allocated,
      taxableMinor,
      taxMinor,
      totalMinor: taxableMinor + taxMinor,
    };
  });
  const taxMinor = calculated.reduce((sum, line) => sum + line.taxMinor, 0n);
  const totalMinor = subtotalMinor - discountMinor + taxMinor + deliveryFeeMinor;
  return {
    lines: calculated,
    subtotalMinor,
    discountMinor,
    taxMinor,
    deliveryFeeMinor,
    totalMinor,
  };
}

export interface PosPaymentInput {
  method: 'cash' | 'card' | 'bank_transfer' | 'other';
  amountMinor: bigint;
  tenderedMinor: bigint;
}

export function validatePosPayments(totalMinor: bigint, payments: PosPaymentInput[]) {
  if (totalMinor <= 0n || payments.length === 0) throw new Error('Payment is required');
  let paid = 0n;
  const validated = payments.map((payment) => {
    if (payment.amountMinor <= 0n || payment.tenderedMinor < payment.amountMinor)
      throw new RangeError('Payment and tendered amounts are invalid');
    if (payment.method !== 'cash' && payment.tenderedMinor !== payment.amountMinor)
      throw new RangeError('Non-cash tender must match its payment amount');
    paid += payment.amountMinor;
    return { ...payment, changeMinor: payment.tenderedMinor - payment.amountMinor };
  });
  if (paid !== totalMinor) throw new RangeError('Payments must equal the order total');
  return validated;
}
