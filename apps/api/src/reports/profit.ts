import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import type {
  CostCompleteness,
  DailyProfitRow,
  ProductProfitRow,
  ProfitTotals,
} from '@restaurant/types';

export interface ReportLine {
  id: string;
  orderId: string;
  orderType?: 'dine_in' | 'takeaway' | 'delivery';
  orderDeliveryFeeMinor?: bigint;
  branchId: string;
  day: string;
  variantId: string;
  name: string;
  variant: string;
  sku: string | null;
  quantity: bigint;
  unitPrice: bigint;
  discount?: bigint;
  total: bigint;
  tax: bigint;
  // Null means the historical recipe/ingredient cost snapshot was not recorded.
  cost: bigint | null;
}

type Aggregate = {
  quantity: bigint;
  grossSales: bigint;
  discount: bigint;
  netProductSales: bigint;
  tax: bigint;
  list: bigint;
  deliveryFees: bigint;
  costedItems: number;
  costedQuantity: bigint;
  costedSales: bigint;
  knownCost: bigint;
  uncostedItems: number;
  uncostedQuantity: bigint;
  uncostedSales: bigint;
  orders: Set<string>;
};

const empty = (): Aggregate => ({
  quantity: 0n,
  grossSales: 0n,
  discount: 0n,
  netProductSales: 0n,
  tax: 0n,
  list: 0n,
  deliveryFees: 0n,
  costedItems: 0,
  costedQuantity: 0n,
  costedSales: 0n,
  knownCost: 0n,
  uncostedItems: 0,
  uncostedQuantity: 0n,
  uncostedSales: 0n,
  orders: new Set(),
});

function completenessFor(a: Pick<Aggregate, 'costedItems' | 'uncostedItems'>): CostCompleteness {
  if (a.uncostedItems === 0) return 'complete';
  return a.costedItems > 0 ? 'partial' : 'incomplete';
}

function add(a: Aggregate, line: ReportLine, includeOrderDeliveryFee: boolean) {
  const netProductSale = line.total - line.tax;
  const lineDiscount = line.discount ?? 0n;
  const grossLineSale = netProductSale + lineDiscount;
  a.quantity += line.quantity;
  a.grossSales += grossLineSale;
  a.discount += lineDiscount;
  a.netProductSales += netProductSale;
  a.tax += line.tax;
  a.list += line.unitPrice * line.quantity;

  if (line.cost === null) {
    a.uncostedItems += 1;
    a.uncostedQuantity += line.quantity;
    a.uncostedSales += netProductSale;
  } else {
    a.costedItems += 1;
    a.costedQuantity += line.quantity;
    a.costedSales += netProductSale;
    a.knownCost += line.cost;
  }

  const isFirstLineForOrder = !a.orders.has(line.orderId);
  a.orders.add(line.orderId);
  // Count delivery fees strictly once per eligible delivery order, never on product rows.
  if (includeOrderDeliveryFee && isFirstLineForOrder && line.orderType === 'delivery') {
    const fee = line.orderDeliveryFeeMinor ?? 0n;
    if (fee > 0n) a.deliveryFees += fee;
  }
}

export function summarizeLines(lines: ReportLine[], expenses: bigint): ProfitTotals {
  const a = empty();
  for (const line of lines) add(a, line, true);
  const costCompleteness = completenessFor(a);
  const isComplete = costCompleteness === 'complete';
  const totalRevenue = a.netProductSales + a.deliveryFees;
  const costedGrossProfit = a.costedSales - a.knownCost;
  const partialProfit = costedGrossProfit + a.deliveryFees;
  const verifiedProfit = isComplete ? totalRevenue - a.knownCost : null;
  const partialAfterExpenses = partialProfit - expenses;
  const verifiedAfterExpenses = verifiedProfit === null ? null : verifiedProfit - expenses;

  return {
    orders: a.orders.size,
    quantity: a.quantity.toString(),
    grossSalesMinor: a.grossSales.toString(),
    discountMinor: a.discount.toString(),
    netProductSalesMinor: a.netProductSales.toString(),
    deliveryFeesMinor: a.deliveryFees.toString(),
    taxMinor: a.tax.toString(),
    salesMinor: totalRevenue.toString(),
    costMinor: isComplete ? a.knownCost.toString() : null,
    knownCostMinor: a.knownCost.toString(),
    costedItems: a.costedItems,
    costedQuantity: a.costedQuantity.toString(),
    costedSalesMinor: a.costedSales.toString(),
    costedGrossProfitMinor: costedGrossProfit.toString(),
    uncostedItems: a.uncostedItems,
    uncostedQuantity: a.uncostedQuantity.toString(),
    uncostedSalesMinor: a.uncostedSales.toString(),
    costCompleteness,
    profitMinor: verifiedProfit?.toString() ?? null,
    partialProfitMinor: partialProfit.toString(),
    recordedExpensesMinor: expenses.toString(),
    estimatedAfterExpensesMinor: verifiedAfterExpenses?.toString() ?? null,
    partialAfterExpensesMinor: partialAfterExpenses.toString(),
  };
}

export function summarizeProducts(lines: ReportLine[]): ProductProfitRow[] {
  const groups = new Map<string, { line: ReportLine; a: Aggregate }>();
  for (const line of lines) {
    const group = groups.get(line.variantId) ?? { line, a: empty() };
    // Product rows intentionally exclude order-level delivery fees.
    add(group.a, line, false);
    groups.set(line.variantId, group);
  }
  return [...groups.values()]
    .map(({ line, a }) => {
      const costCompleteness = completenessFor(a);
      const isComplete = costCompleteness === 'complete';
      const costedGrossProfit = a.costedSales - a.knownCost;
      return {
        variantId: line.variantId,
        name: line.name,
        variant: line.variant,
        sku: line.sku,
        quantity: a.quantity.toString(),
        grossSalesMinor: a.grossSales.toString(),
        discountMinor: a.discount.toString(),
        salesMinor: a.netProductSales.toString(),
        taxMinor: a.tax.toString(),
        costMinor: isComplete ? a.knownCost.toString() : null,
        knownCostMinor: a.knownCost.toString(),
        costedSalesMinor: a.costedSales.toString(),
        costedGrossProfitMinor: costedGrossProfit.toString(),
        uncostedItems: a.uncostedItems,
        uncostedQuantity: a.uncostedQuantity.toString(),
        uncostedSalesMinor: a.uncostedSales.toString(),
        costCompleteness,
        profitMinor: isComplete ? (a.netProductSales - a.knownCost).toString() : null,
        averageSaleMinor: roundHalfUp(a.netProductSales, a.quantity).toString(),
        averageListPriceMinor: roundHalfUp(a.list, a.quantity).toString(),
        averageCostMinor: isComplete ? roundHalfUp(a.knownCost, a.quantity).toString() : null,
        knownAverageCostMinor:
          a.costedQuantity > 0n ? roundHalfUp(a.knownCost, a.costedQuantity).toString() : null,
      };
    })
    .sort((a, b) =>
      BigInt(b.salesMinor) > BigInt(a.salesMinor)
        ? 1
        : BigInt(b.salesMinor) < BigInt(a.salesMinor)
          ? -1
          : a.name.localeCompare(b.name),
    );
}

export function snapshotCost(quantity: string, unitCost: string): bigint {
  const q = parseScaledDecimal(quantity),
    c = parseScaledDecimal(unitCost);
  if (q <= 0n || c < 0n) throw new Error('Invalid historical cost snapshot');
  return roundHalfUp(q * c, 1_000_000_000_000n);
}

export function summarizeDays(lines: ReportLine[]): DailyProfitRow[] {
  const days = new Map<string, ReportLine[]>();
  for (const line of lines) {
    const group = days.get(line.day) ?? [];
    group.push(line);
    days.set(line.day, group);
  }
  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, group]) => {
      const s = summarizeLines(group, 0n);
      return {
        day,
        orders: s.orders,
        netProductSalesMinor: s.netProductSalesMinor,
        deliveryFeesMinor: s.deliveryFeesMinor,
        taxMinor: s.taxMinor,
        salesMinor: s.salesMinor,
        costMinor: s.costMinor,
        knownCostMinor: s.knownCostMinor,
        uncostedItems: s.uncostedItems,
        uncostedSalesMinor: s.uncostedSalesMinor,
        costCompleteness: s.costCompleteness,
        profitMinor: s.profitMinor,
        partialProfitMinor: s.partialProfitMinor,
      };
    });
}
