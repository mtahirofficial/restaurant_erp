import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMinor, parseMinorUnits } from '../app/workspace-data.ts';

test('amount entry preserves minor units exactly', () => {
  assert.equal(parseMinorUnits('0.01'), '1');
  assert.equal(parseMinorUnits('780'), '78000');
  assert.equal(parseMinorUnits('123456789012.34'), '12345678901234');
});

test('amount entry rejects invalid precision and negative amounts', () => {
  for (const value of ['', '-1', '1.234', '1e3', 'abc']) {
    assert.throws(() => parseMinorUnits(value));
  }
});

test('currency display handles zero and negative minor amounts', () => {
  assert.equal(formatMinor('0', 'PKR'), 'PKR 0.00');
  assert.equal(formatMinor('-105', 'PKR'), 'PKR −1.05');
});
