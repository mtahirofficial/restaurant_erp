import test from 'node:test';
import assert from 'node:assert/strict';
import {
  snapshotCost,
  summarizeDays,
  summarizeLines,
  summarizeProducts,
  type ReportLine,
} from './profit.js';

const line = (overrides: Partial<ReportLine> = {}): ReportLine => ({
  id: 'item-1',
  orderId: 'order-1',
  orderType: 'dine_in',
  orderDeliveryFeeMinor: 0n,
  branchId: 'branch-1',
  day: '2026-12-19',
  variantId: 'burger',
  name: 'Burger',
  variant: 'Regular',
  sku: 'B1',
  quantity: 2n,
  unitPrice: 10000n,
  discount: 2000n,
  total: 19000n,
  tax: 1000n,
  cost: 8000n,
  ...overrides,
});

test('historical costs use exact scaled quantities and half-up rounding', () => {
  assert.equal(snapshotCost('0.150000', '800.000000'), 120n);
  assert.equal(snapshotCost('0.500000', '1.000000'), 1n);
  assert.equal(snapshotCost('0.499999', '1.000000'), 0n);
  assert.throws(() => snapshotCost('-1', '2'));
});

test('period summaries exclude tax, retain discounts and compute weighted prices', () => {
  const lines = [
    line(),
    line({
      id: 'item-2',
      orderId: 'order-2',
      quantity: 1n,
      unitPrice: 12000n,
      discount: 0n,
      total: 12000n,
      tax: 0n,
      cost: 5000n,
    }),
  ];
  const totals = summarizeLines(lines, 1000n);
  assert.equal(totals.grossSalesMinor, '32000');
  assert.equal(totals.discountMinor, '2000');
  assert.equal(totals.netProductSalesMinor, '30000');
  assert.equal(totals.deliveryFeesMinor, '0');
  assert.equal(totals.taxMinor, '1000');
  assert.equal(totals.salesMinor, '30000');
  assert.equal(totals.costMinor, '13000');
  assert.equal(totals.knownCostMinor, '13000');
  assert.equal(totals.costCompleteness, 'complete');
  assert.equal(totals.profitMinor, '17000');
  assert.equal(totals.partialProfitMinor, '17000');
  assert.equal(totals.estimatedAfterExpensesMinor, '16000');
  assert.equal(totals.partialAfterExpensesMinor, '16000');
  const products = summarizeProducts(lines);
  assert.equal(products[0]?.averageSaleMinor, '10000');
  assert.equal(products[0]?.averageListPriceMinor, '10667');
  assert.equal(products[0]?.averageCostMinor, '4333');
  assert.equal(products[0]?.knownAverageCostMinor, '4333');
});

test('delivery fees count exactly once per delivery order and never affect product rows or COGS', () => {
  const lines = [
    line({
      id: 'd-1',
      orderId: 'del-order',
      orderType: 'delivery',
      orderDeliveryFeeMinor: 10000n,
      discount: 0n,
      total: 20000n,
      tax: 0n,
      cost: 8000n,
    }),
    line({
      id: 'd-2',
      orderId: 'del-order',
      orderType: 'delivery',
      orderDeliveryFeeMinor: 10000n,
      variantId: 'fries',
      name: 'Fries',
      quantity: 1n,
      unitPrice: 5000n,
      discount: 0n,
      total: 5000n,
      tax: 0n,
      cost: 2000n,
    }),
    // Non-delivery order with erroneous delivery fee must never be counted.
    line({
      id: 't-1',
      orderId: 'take-order',
      orderType: 'takeaway',
      orderDeliveryFeeMinor: 9999n,
      discount: 0n,
      total: 10000n,
      tax: 0n,
      cost: 4000n,
    }),
  ];
  const totals = summarizeLines(lines, 3000n);
  assert.equal(totals.netProductSalesMinor, '35000');
  assert.equal(totals.deliveryFeesMinor, '10000');
  assert.equal(totals.salesMinor, '45000');
  assert.equal(totals.costMinor, '14000');
  assert.equal(totals.profitMinor, '31000');
  assert.equal(totals.estimatedAfterExpensesMinor, '28000');

  const products = summarizeProducts(lines);
  const productRevenueSum = products.reduce((s, p) => s + BigInt(p.salesMinor), 0n);
  assert.equal(productRevenueSum, 35000n);
  const days = summarizeDays(lines);
  assert.equal(days[0]?.deliveryFeesMinor, '10000');
  assert.equal(days[0]?.salesMinor, '45000');
});

test('missing historical cost preserves known cost and partial profit without faking verified total', () => {
  const lines = [
    line({
      id: 'costed-1',
      orderId: 'order-1',
      orderType: 'delivery',
      orderDeliveryFeeMinor: 5000n,
      quantity: 2n,
      discount: 0n,
      total: 20000n,
      tax: 0n,
      cost: 8000n,
    }),
    line({
      id: 'uncosted-1',
      orderId: 'order-1',
      orderType: 'delivery',
      orderDeliveryFeeMinor: 5000n,
      quantity: 1n,
      discount: 0n,
      total: 10000n,
      tax: 0n,
      cost: null,
    }),
  ];
  const totals = summarizeLines(lines, 2000n);
  assert.equal(totals.orders, 1);
  assert.equal(totals.netProductSalesMinor, '30000');
  assert.equal(totals.deliveryFeesMinor, '5000');
  assert.equal(totals.salesMinor, '35000');
  assert.equal(totals.costCompleteness, 'partial');
  assert.equal(totals.costMinor, null);
  assert.equal(totals.profitMinor, null);
  assert.equal(totals.estimatedAfterExpensesMinor, null);
  assert.equal(totals.knownCostMinor, '8000');
  assert.equal(totals.costedItems, 1);
  assert.equal(totals.costedQuantity, '2');
  assert.equal(totals.costedSalesMinor, '20000');
  assert.equal(totals.costedGrossProfitMinor, '12000');
  assert.equal(totals.uncostedItems, 1);
  assert.equal(totals.uncostedQuantity, '1');
  assert.equal(totals.uncostedSalesMinor, '10000');
  assert.equal(totals.partialProfitMinor, '17000');
  assert.equal(totals.partialAfterExpensesMinor, '15000');

  const product = summarizeProducts(lines)[0]!;
  assert.equal(product.costCompleteness, 'partial');
  assert.equal(product.averageCostMinor, null);
  assert.equal(product.knownAverageCostMinor, '4000');
  assert.equal(product.knownCostMinor, '8000');
  assert.equal(product.costedGrossProfitMinor, '12000');
  assert.equal(product.uncostedItems, 1);
  assert.equal(product.uncostedSalesMinor, '10000');

  const empty = summarizeLines([], 25n);
  assert.equal(empty.costCompleteness, 'complete');
  assert.equal(empty.estimatedAfterExpensesMinor, '-25');
  assert.equal(empty.partialAfterExpensesMinor, '-25');
});

test('all-uncosted period reports incomplete status without treating unknown cost as zero', () => {
  const totals = summarizeLines(
    [line({ id: 'u-1', discount: 0n, total: 15000n, tax: 0n, cost: null })],
    1000n,
  );
  assert.equal(totals.costCompleteness, 'incomplete');
  assert.equal(totals.costMinor, null);
  assert.equal(totals.profitMinor, null);
  assert.equal(totals.estimatedAfterExpensesMinor, null);
  assert.equal(totals.uncostedItems, 1);
  assert.equal(totals.uncostedSalesMinor, '15000');
  assert.equal(totals.knownCostMinor, '0');
  assert.equal(totals.partialProfitMinor, '0');
  assert.equal(totals.partialAfterExpensesMinor, '-1000');
});

test('daily totals preserve chronological order and distinct order counts', () => {
  const days = summarizeDays([line({ day: '2026-12-20' }), line(), line({ id: 'item-2' })]);
  assert.deepEqual(
    days.map((d) => [d.day, d.orders]),
    [
      ['2026-12-19', 1],
      ['2026-12-20', 1],
    ],
  );
});
