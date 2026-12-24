export interface ProductProfitRow {
  variantId: string;
  name: string;
  variant: string;
  sku: string | null;
  quantity: string;
  salesMinor: string;
  costMinor: string | null;
  profitMinor: string | null;
  averageSaleMinor: string;
  averageListPriceMinor: string;
  averageCostMinor: string | null;
}
export interface ProfitTotals {
  orders: number;
  quantity: string;
  salesMinor: string;
  costMinor: string | null;
  profitMinor: string | null;
  recordedExpensesMinor: string;
  estimatedAfterExpensesMinor: string | null;
}
export interface ProfitReport {
  currency: string;
  branches: { id: string; name: string }[];
  totals: ProfitTotals;
  products: ProductProfitRow[];
  branchTotals: ({ branchId: string; branchName: string } & ProfitTotals)[];
  dailyTotals: {
    day: string;
    orders: number;
    salesMinor: string;
    costMinor: string | null;
    profitMinor: string | null;
  }[];
}
