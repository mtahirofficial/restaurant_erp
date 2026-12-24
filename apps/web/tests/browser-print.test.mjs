import assert from 'node:assert/strict';
import test from 'node:test';
import { preferredPaperWidth, printerTestHtml } from '../app/browser-print.ts';
import { visibleDestinations } from '../app/workspace-navigation.ts';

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
