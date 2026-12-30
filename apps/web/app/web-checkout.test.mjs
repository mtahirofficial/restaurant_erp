import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWebCheckoutRequest,
  getWebCheckoutGuidance,
  isKitchenPrintOrderReady,
} from './web-checkout.ts';

const cart = {
  orderType: 'dine_in',
  tableId: 'table',
  customerId: 'customer',
  deliveryRecipient: '',
  deliveryPhone: '',
  deliveryAddress: '',
  deliveryFeeMinor: 0,
  discountMinor: 100,
  items: [{ variantId: 'burger', quantity: 2, notes: 'No onions', unitPriceMinor: 5000 }],
};

test('web checkout sends selections and exact split payments without catalog prices', () => {
  const request = buildWebCheckoutRequest({
    checkoutKey: 'key',
    branchId: 'branch',
    draftOrderId: null,
    taxRateId: 'tax',
    cart,
    totalMinor: 9900n,
    payments: [
      { method: 'cash', amountMinor: 4900n, tenderedMinor: 5000n },
      { method: 'card', amountMinor: 5000n, tenderedMinor: 5000n },
    ],
  });
  assert.deepEqual(request.items, [{ variantId: 'burger', quantity: 2, notes: 'No onions' }]);
  assert.equal(request.expectedTotalMinor, 9900);
  assert.equal(request.taxRateId, 'tax');
  assert.deepEqual(request.payments[0], { method: 'cash', amountMinor: 4900, tenderedMinor: 5000 });
});

test('amounts outside the exact JSON integer range are rejected', () => {
  assert.throws(
    () =>
      buildWebCheckoutRequest({
        checkoutKey: 'key',
        branchId: 'branch',
        draftOrderId: null,
        taxRateId: null,
        cart,
        totalMinor: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
        payments: [],
      }),
    /supported range/,
  );
});

const ready = {
  branchId: 'branch',
  locationCount: 1,
  canCreate: true,
  canFinalize: true,
  discountNeedsPermission: false,
  itemCount: 1,
  orderType: 'dine_in',
  tableId: 'table',
  deliveryComplete: false,
  supportedTax: true,
  validTotal: true,
};

test('checkout explains missing order details and allows a complete cart', () => {
  assert.equal(getWebCheckoutGuidance(ready), null);
  assert.equal(getWebCheckoutGuidance({ ...ready, locationCount: null }), null);
  assert.equal(getWebCheckoutGuidance({ ...ready, tableId: '' }).kind, 'details');
  assert.equal(getWebCheckoutGuidance({ ...ready, orderType: 'takeaway', tableId: '' }), null);
  assert.equal(
    getWebCheckoutGuidance({ ...ready, orderType: 'delivery', tableId: '' }).kind,
    'details',
  );
  assert.equal(
    getWebCheckoutGuidance({
      ...ready,
      orderType: 'delivery',
      tableId: '',
      deliveryComplete: true,
    }),
    null,
  );
});

test('checkout explains configuration, permission and amount blockers', () => {
  for (const change of [
    { branchId: '' },
    { locationCount: 0 },
    { locationCount: 2 },
    { canCreate: false },
    { canFinalize: false },
  ])
    assert.equal(getWebCheckoutGuidance({ ...ready, ...change }).kind, 'configuration');
  assert.equal(getWebCheckoutGuidance({ ...ready, itemCount: 0 }).kind, 'cart');
  assert.equal(
    getWebCheckoutGuidance({ ...ready, discountNeedsPermission: true }).kind,
    'configuration',
  );
  assert.equal(getWebCheckoutGuidance({ ...ready, hasModifiers: true }).kind, 'configuration');
  assert.equal(
    getWebCheckoutGuidance({ ...ready, hasLegacyModifiers: true }).kind,
    'configuration',
  );
  assert.equal(getWebCheckoutGuidance({ ...ready, hasLegacyModifiers: false }), null);
  assert.equal(getWebCheckoutGuidance({ ...ready, supportedTax: false }).kind, 'tax');
  assert.equal(getWebCheckoutGuidance({ ...ready, validTotal: false }).kind, 'total');
});

test('web checkout sends catalog modifierIds without client prices', () => {
  const request = buildWebCheckoutRequest({
    checkoutKey: 'key',
    branchId: 'branch',
    draftOrderId: null,
    taxRateId: null,
    cart: {
      ...cart,
      items: [
        {
          variantId: 'burger',
          quantity: 1,
          notes: '',
          modifiers: [
            { id: 'row-1', modifierId: 'mod-cheese', name: 'Cheese', priceDeltaMinor: 9 },
          ],
        },
      ],
    },
    totalMinor: 6000n,
    payments: [{ method: 'cash', amountMinor: 6000n, tenderedMinor: 6000n }],
  });
  assert.deepEqual(request.items, [
    { variantId: 'burger', quantity: 1, notes: '', modifierIds: ['mod-cheese'] },
  ]);
});

test('kitchen print readiness never requires delivery details while checkout still requires them', () => {
  assert.equal(isKitchenPrintOrderReady('delivery', ''), true);
  assert.equal(isKitchenPrintOrderReady('takeaway', ''), true);
  assert.equal(isKitchenPrintOrderReady('dine_in', ''), false);
  assert.equal(isKitchenPrintOrderReady('dine_in', 'table-1'), true);
  assert.equal(
    getWebCheckoutGuidance({
      ...ready,
      orderType: 'delivery',
      tableId: '',
      deliveryComplete: false,
    })?.kind,
    'details',
  );
  assert.equal(
    getWebCheckoutGuidance({
      ...ready,
      orderType: 'delivery',
      tableId: '',
      deliveryComplete: true,
    }),
    null,
  );
});
