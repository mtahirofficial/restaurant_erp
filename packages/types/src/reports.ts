export type CostCompleteness = 'complete' | 'partial' | 'incomplete';

export interface ProductProfitRow {
  variantId: string;
  name: string;
  variant: string;
  sku: string | null;
  quantity: string;
  grossSalesMinor: string;
  discountMinor: string;
  salesMinor: string;
  taxMinor: string;
  costMinor: string | null;
  knownCostMinor: string;
  costedSalesMinor: string;
  costedGrossProfitMinor: string;
  uncostedItems: number;
  uncostedQuantity: string;
  uncostedSalesMinor: string;
  costCompleteness: CostCompleteness;
  profitMinor: string | null;
  averageSaleMinor: string;
  averageListPriceMinor: string;
  averageCostMinor: string | null;
  knownAverageCostMinor: string | null;
}

export interface ProfitTotals {
  orders: number;
  quantity: string;
  grossSalesMinor: string;
  discountMinor: string;
  netProductSalesMinor: string;
  deliveryFeesMinor: string;
  taxMinor: string;
  salesMinor: string;
  costMinor: string | null;
  knownCostMinor: string;
  costedItems: number;
  costedQuantity: string;
  costedSalesMinor: string;
  costedGrossProfitMinor: string;
  uncostedItems: number;
  uncostedQuantity: string;
  uncostedSalesMinor: string;
  costCompleteness: CostCompleteness;
  profitMinor: string | null;
  partialProfitMinor: string;
  recordedExpensesMinor: string;
  estimatedAfterExpensesMinor: string | null;
  partialAfterExpensesMinor: string;
}

export interface DailyProfitRow {
  day: string;
  orders: number;
  netProductSalesMinor: string;
  deliveryFeesMinor: string;
  taxMinor: string;
  salesMinor: string;
  costMinor: string | null;
  knownCostMinor: string;
  uncostedItems: number;
  uncostedSalesMinor: string;
  costCompleteness: CostCompleteness;
  profitMinor: string | null;
  partialProfitMinor: string;
}

export interface ProfitReport {
  currency: string;
  branches: { id: string; name: string }[];
  totals: ProfitTotals;
  products: ProductProfitRow[];
  branchTotals: ({ branchId: string; branchName: string } & ProfitTotals)[];
  dailyTotals: DailyProfitRow[];
}
