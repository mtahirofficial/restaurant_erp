import { parseScaledDecimal, roundHalfUp } from '@restaurant/business-logic';
import type { ProductProfitRow, ProfitTotals } from '@restaurant/types';

export interface ReportLine {
  id: string;
  orderId: string;
  branchId: string;
  day: string;
  variantId: string;
  name: string;
  variant: string;
  sku: string | null;
  quantity: bigint;
  unitPrice: bigint;
  total: bigint;
  tax: bigint;
  // Null means the historical cost was not recorded.
  cost: bigint | null;
}
type Aggregate = {
  quantity: bigint;
  sales: bigint;
  list: bigint;
  cost: bigint;
  missing: boolean;
  orders: Set<string>;
};
const empty = (): Aggregate => ({
  quantity: 0n,
  sales: 0n,
  list: 0n,
  cost: 0n,
  missing: false,
  orders: new Set(),
});
function add(a: Aggregate, line: ReportLine) {
  a.quantity += line.quantity;
  a.sales += line.total - line.tax;
  a.list += line.unitPrice * line.quantity;
  a.cost += line.cost ?? 0n;
  a.missing ||= line.cost === null;
  a.orders.add(line.orderId);
}
export function summarizeLines(lines: ReportLine[], expenses: bigint): ProfitTotals {
  const a = empty();
  for (const line of lines) add(a, line);
  const profit = a.missing ? null : a.sales - a.cost;
  return {
    orders: a.orders.size,
    quantity: a.quantity.toString(),
    salesMinor: a.sales.toString(),
    costMinor: a.missing ? null : a.cost.toString(),
    profitMinor: profit?.toString() ?? null,
    recordedExpensesMinor: expenses.toString(),
    estimatedAfterExpensesMinor: profit === null ? null : (profit - expenses).toString(),
  };
}
export function summarizeProducts(lines: ReportLine[]): ProductProfitRow[] {
  const groups = new Map<string, { line: ReportLine; a: Aggregate }>();
  for (const line of lines) {
    const group = groups.get(line.variantId) ?? { line, a: empty() };
    add(group.a, line);
    groups.set(line.variantId, group);
  }
  return [...groups.values()]
    .map(({ line, a }) => ({
      variantId: line.variantId,
      name: line.name,
      variant: line.variant,
      sku: line.sku,
      quantity: a.quantity.toString(),
      salesMinor: a.sales.toString(),
      costMinor: a.missing ? null : a.cost.toString(),
      profitMinor: a.missing ? null : (a.sales - a.cost).toString(),
      averageSaleMinor: roundHalfUp(a.sales, a.quantity).toString(),
      averageListPriceMinor: roundHalfUp(a.list, a.quantity).toString(),
      averageCostMinor: a.missing ? null : roundHalfUp(a.cost, a.quantity).toString(),
    }))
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
export function summarizeDays(lines: ReportLine[]) {
  const days = new Map<string, ReportLine[]>();
  for (const line of lines) {
    const group = days.get(line.day) ?? [];
    group.push(line);
    days.set(line.day, group);
  }
  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, group]) => {
      const { orders, salesMinor, costMinor, profitMinor } = summarizeLines(group, 0n);
      return { day, orders, salesMinor, costMinor, profitMinor };
    });
}
