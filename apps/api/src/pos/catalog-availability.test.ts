import assert from 'node:assert/strict';
import test from 'node:test';
import { isPosProductAvailable } from './catalog-availability.js';

test('availability uses the selected location requirements and exact quantities', () => {
  const requirements = new Map([
    ['burger', new Map([['bun', { required: 1000000n, available: 999999n }]])],
    ['tea', new Map([['water', { required: 125000n, available: 125000n }]])],
  ]);
  assert.equal(isPosProductAvailable('prepared', 'burger', requirements), false);
  assert.equal(isPosProductAvailable('prepared', 'tea', requirements), true);
  assert.equal(isPosProductAvailable('prepared', 'missing-recipe', requirements), false);
  assert.equal(isPosProductAvailable('retail', 'retail', requirements), true);
});
