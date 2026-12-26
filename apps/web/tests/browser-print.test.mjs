import assert from 'node:assert/strict';
import test from 'node:test';
import { preferredPaperWidth, printerTestHtml } from '../app/browser-print.ts';
import { visibleDestinations } from '../app/workspace-navigation.ts';
import { buildKitchenTicketHtml } from '../../../packages/business-logic/src/printing.ts';

test('printing preferences select the active default for each document type', () => {
  const printers = [
    { printer_role: 'invoice', paper_width_mm: 58, is_default: 1, status: 'inactive' },
    { printer_role: 'kitchen', paper_width_mm: 58, is_default: 1, status: 'active' },
    { printer_role: 'invoice', paper_width_mm: 80, is_default: 1, status: 'active' },
  ];
  assert.equal(preferredPaperWidth(printers, 'kitchen'), 58);
  assert.equal(preferredPaperWidth(printers, 'invoice'), 80);
  assert.equal(preferredPaperWidth([{ ...printers[1], printer_role: 'both' }], 'invoice'), 58);
  assert.equal(preferredPaperWidth([], 'invoice'), 80);
});

test('test print uses the selected paper width', () => {
  assert.match(printerTestHtml(58), /width: 52mm/);
  assert.match(printerTestHtml(80), /80 mm paper/);
});

test('printing navigation is visible to settings and history users', () => {
  for (const permission of ['printing.settings', 'printing.history.view']) {
    assert.ok(visibleDestinations([permission]).some((item) => item.href === '/areas/printing'));
  }
  assert.ok(!visibleDestinations([]).some((item) => item.href === '/areas/printing'));
});

test('kitchen ticket renders the actual restaurant name and escapes markup', () => {
  const html = buildKitchenTicketHtml({
    restaurantName: 'IBRAHIM AND MUAAZ',
    branchName: 'Main Branch',
    orderNumber: 'WEB-101',
    orderType: 'delivery',
    tableCode: null,
    productName: 'Zinger Burger',
    variantName: 'Spicy',
    quantity: 2,
    notes: 'No mayo',
    modifiers: [{ name: 'Extra cheese' }],
    ticketReference: '00000000-0000-4000-8000-000000000001',
    printedAt: '2026-12-26T17:00:00.000Z',
    paperWidthMm: 80,
  });
  assert.match(html, /class="kitchen-brand-name">IBRAHIM AND MUAAZ<\/div>/);
  assert.doesNotMatch(html, /class="kitchen-brand-name">Restaurant<\/div>/i);

  const escaped = buildKitchenTicketHtml({
    restaurantName: 'A & B <Grill> Restaurant',
    branchName: 'Main Branch',
    orderNumber: 'WEB-102',
    orderType: 'takeaway',
    tableCode: null,
    productName: 'Wrap',
    variantName: 'Regular',
    quantity: 1,
    notes: null,
    modifiers: [],
    ticketReference: '00000000-0000-4000-8000-000000000002',
    printedAt: '2026-12-26T17:00:00.000Z',
    paperWidthMm: 58,
  });
  assert.match(escaped, /class="kitchen-brand-name">A &amp; B &lt;Grill&gt;<\/div>/);
});
