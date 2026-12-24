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

export function addOrIncrementCartLine<
  T extends { id: string; variantId: string; quantity: number },
>(lines: T[], selected: T): T[] {
  if (!Number.isSafeInteger(selected.quantity) || selected.quantity < 1)
    throw new RangeError('Item quantity must be a positive whole number');
  const existing = lines.find((line) => line.variantId === selected.variantId);
  if (!existing) return [...lines, selected];
  const quantity = existing.quantity + selected.quantity;
  if (!Number.isSafeInteger(quantity))
    throw new RangeError('Item quantity exceeds the supported range');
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
