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
  branchId: 'branch-1',
  day: '2026-12-19',
  variantId: 'burger',
  name: 'Burger',
  variant: 'Regular',
  sku: 'B1',
  quantity: 2n,
  unitPrice: 10000n,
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
      total: 12000n,
      tax: 0n,
      cost: 5000n,
    }),
  ];
  const totals = summarizeLines(lines, 1000n);
  assert.equal(totals.salesMinor, '30000');
  assert.equal(totals.costMinor, '13000');
  assert.equal(totals.profitMinor, '17000');
  assert.equal(totals.estimatedAfterExpensesMinor, '16000');
  const products = summarizeProducts(lines);
  assert.equal(products[0]?.averageSaleMinor, '10000');
  assert.equal(products[0]?.averageListPriceMinor, '10667');
  assert.equal(products[0]?.averageCostMinor, '4333');
});
test('missing historical cost remains unknown instead of becoming zero', () => {
  const lines = [line(), line({ id: 'item-2', cost: null })];
  assert.equal(summarizeLines(lines, 0n).orders, 1);
  assert.equal(summarizeLines(lines, 0n).profitMinor, null);
  assert.equal(summarizeProducts(lines)[0]?.averageCostMinor, null);
  assert.equal(summarizeLines([], 25n).estimatedAfterExpensesMinor, '-25');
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
