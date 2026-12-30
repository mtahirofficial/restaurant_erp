import type { CustomerInvoiceSnapshot } from './printing.js';

export function cloudInvoicePrintSnapshot(value: unknown): CustomerInvoiceSnapshot {
  const raw =
    typeof value === 'string'
      ? (JSON.parse(value) as Record<string, unknown>)
      : (value as Record<string, unknown> | null);
  if (!raw || !Array.isArray(raw.items) || !Array.isArray(raw.payments))
    throw new Error('The saved cloud invoice snapshot is incomplete.');
  const minor = (amount: unknown) => {
    const parsed = Number(BigInt(String(amount ?? 0)));
    if (!Number.isSafeInteger(parsed))
      throw new Error('Invoice amount is outside the supported range.');
    return parsed;
  };
  const customerSnapshot =
    raw.customer && typeof raw.customer === 'object'
      ? (raw.customer as Record<string, unknown>)
      : null;
  return {
    restaurantName: String(raw.restaurantName ?? ''),
    branchName: String(raw.branchName ?? ''),
    branchAddress: raw.branchAddress ? String(raw.branchAddress) : null,
    branchPhone: raw.branchPhone ? String(raw.branchPhone) : null,
    invoiceNumber: String(raw.invoiceNumber ?? ''),
    orderNumber: String(raw.orderNumber ?? ''),
    issuedAt: String(raw.issuedAt ?? ''),
    orderType: String(raw.orderType ?? ''),
    tableCode: raw.tableCode ? String(raw.tableCode) : null,
    customerName: customerSnapshot?.name ? String(customerSnapshot.name) : null,
    customerPhone: customerSnapshot?.phone ? String(customerSnapshot.phone) : null,
    cashierName: String(raw.cashierName ?? ''),
    currencyCode: String(raw.currencyCode ?? 'PKR'),
    lines: raw.items.map((item) => {
      const line = item as Record<string, unknown>;
      return {
        productName: String(line.productName ?? ''),
        variantName: String(line.variantName ?? ''),
        quantity: Number(line.quantity),
        unitPriceMinor: minor(line.unitPriceMinor),
        lineTotalMinor: minor(line.lineTotalMinor),
        discountMinor: minor(line.discountMinor),
        taxMinor: minor(line.taxMinor),
        taxName: line.taxRateName ? String(line.taxRateName) : null,
        ...(Array.isArray(line.modifiers) && line.modifiers.length
          ? {
              modifiers: line.modifiers.map((mod) => {
                const entry = mod as Record<string, unknown>;
                return {
                  name: String(entry.name ?? entry.nameSnapshot ?? ''),
                  ...(entry.priceDeltaMinor != null
                    ? { priceDeltaMinor: minor(entry.priceDeltaMinor) }
                    : {}),
                };
              }),
            }
          : {}),
      };
    }),
    subtotalMinor: minor(raw.subtotalMinor),
    discountMinor: minor(raw.discountMinor),
    taxMinor: minor(raw.taxMinor),
    deliveryFeeMinor: minor(raw.deliveryFeeMinor),
    totalMinor: minor(raw.totalMinor),
    payments: raw.payments.map((payment) => {
      const entry = payment as Record<string, unknown>;
      return {
        method: String(entry.method ?? 'other'),
        amountMinor: minor(entry.amountMinor),
        tenderedMinor: minor(entry.tenderedMinor),
        changeMinor: minor(entry.changeMinor),
      };
    }),
    paidMinor: minor(raw.paidMinor),
    outstandingMinor: minor(raw.outstandingMinor),
    changeMinor: minor(raw.changeMinor),
    footer: raw.footer ? String(raw.footer) : null,
    paperWidthMm: 80,
  };
}
