import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PosWorkspace } from '../app/pos-workspace.tsx';

const catalog = {
  products: [
    {
      id: 'pizza',
      categoryId: 'food',
      categoryName: 'Pizza',
      code: 'PIZZA',
      productName: 'Classic Pizza',
      name: 'Regular',
      priceMinor: '78000',
      available: true,
    },
  ],
  tables: [{ id: 'table', code: 'T08', capacity: 4, occupied: false }],
  taxRates: [{ id: 'tax', name: 'Sales tax', rateBasisPoints: 500 }],
  branches: [{ id: 'branch', name: 'Main Branch' }],
  branchId: 'branch',
  currency: 'PKR',
  permissions: ['pos.order.create'],
  canCheckout: false,
  drafts: [],
  kitchenPrintJobs: [],
};
const render = (overrides = {}, loading = false, error = '') =>
  renderToStaticMarkup(
    createElement(PosWorkspace, {
      catalog: { ...catalog, ...overrides },
      loading,
      error,
      onRefresh() {},
      onBranchChange() {},
    }),
  );

test('web POS includes desktop-style order controls and menu data', () => {
  const html = render();
  for (const label of [
    'Dine in',
    'Takeaway',
    'Delivery',
    'Select table',
    'New order',
    'BRANCH MENU',
    'Choose items',
    'Search menu items',
    'All items',
    'Classic Pizza',
    'Regular',
    'PKR 780.00',
    'Active orders',
    'Search customer',
    'Tax rate',
    'Discount',
    'Subtotal',
    'Total due',
    'Take payment',
  ]) {
    assert.ok(html.includes(label), label);
  }
  assert.match(html, /T08/);
  assert.match(html, /Sales tax/);
  assert.doesNotMatch(html, /Selection preview/);
  assert.doesNotMatch(html, /Save order/);
  assert.match(html, /Your account needs order creation and payment permissions/);
});

test('empty, loading, error and unavailable menu states remain clear', () => {
  assert.match(render({ products: [] }, true), /Loading menu/);
  assert.match(render({ products: [] }), /No matching menu items/);
  assert.match(render({}, false, 'Unable to refresh'), /Unable to refresh/);
  const html = render({ products: [{ ...catalog.products[0], available: false }] });
  assert.match(html, /Out of stock/);
  assert.match(html, /disabled=""/);
});

test('only authorized users can add products or apply discounts', () => {
  const html = render({ permissions: [] });
  assert.match(html, /class="web-product-card" disabled=""/);
  assert.match(html, /aria-label="Order discount"[^>]*disabled=""/);
});

test('web kitchen printing depends on branch permission instead of a Desktop POS device', () => {
  const htmlWithPermission = render({
    devicePosAvailable: false,
    permissions: ['pos.order.create', 'printing.kitchen'],
  });
  assert.doesNotMatch(htmlWithPermission, /Kitchen printing requires a registered POS session/);
  const htmlWithoutPermission = render({
    devicePosAvailable: true,
    permissions: ['pos.order.create'],
  });
  assert.doesNotMatch(htmlWithoutPermission, /Kitchen printing requires a registered POS session/);
});
