import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addOrIncrementCartLine,
  areCartLinesMatching,
  calculatePosTotals,
  canonicalModifierSelectionKey,
  updateCartLineQuantity,
} from '@restaurant/business-logic';

const BURGER_REG = '11111111-1111-4111-8111-111111111101';
const BURGER_LG = '11111111-1111-4111-8111-111111111102';
const PROD_A = '22222222-2222-4222-8222-222222222201';
const PROD_B = '22222222-2222-4222-8222-222222222202';
const CHEESE = '33333333-3333-4333-8333-333333333301';
const JALAPENO = '33333333-3333-4333-8333-333333333302';
const GRP_TOPPINGS = '44444444-4444-4444-8444-444444444401';
const GRP_SAUCE = '44444444-4444-4444-8444-444444444402';

type TestLine = {
  id: string;
  productId?: string;
  variantId: string;
  quantity: number;
  unitPriceMinor: bigint;
  taxRateBasisPoints: number;
  modifiers: Array<{
    id: string;
    modifierId?: string | null;
    modifierGroupId?: string | null;
    name: string;
    priceDeltaMinor: bigint;
    quantity?: number;
  }>;
};

const mk = (
  id: string,
  variantId: string,
  modifiers: TestLine['modifiers'] = [],
  quantity = 1,
  productId?: string,
): TestLine => ({
  id,
  ...(productId ? { productId } : {}),
  variantId,
  quantity,
  unitPriceMinor: 500_00n,
  taxRateBasisPoints: 0,
  modifiers,
});

const cheese = (lineModId: string, name = 'Extra Cheese', quantity?: number) => ({
  id: lineModId,
  modifierId: CHEESE,
  name,
  priceDeltaMinor: 50_00n,
  ...(quantity !== undefined ? { quantity } : {}),
});

const jalapeno = (lineModId: string, name = 'Jalapeno') => ({
  id: lineModId,
  modifierId: JALAPENO,
  name,
  priceDeltaMinor: 30_00n,
});

test('matches identical modifiers regardless of selection order or display name', () => {
  let cart: TestLine[] = [];
  cart = addOrIncrementCartLine(cart, mk('l1', BURGER_REG, [cheese('m1')]));
  cart = addOrIncrementCartLine(cart, mk('l2', BURGER_REG, [cheese('m2', 'Cheese Extra')]));
  assert.equal(cart.length, 1);
  assert.equal(cart[0]?.quantity, 2);

  cart = addOrIncrementCartLine(cart, mk('l3', BURGER_REG, [cheese('m3'), jalapeno('m4')]));
  assert.equal(cart.length, 2);

  // Reverse modifier selection order matches existing multi-modifier line.
  cart = addOrIncrementCartLine(cart, mk('l4', BURGER_REG, [jalapeno('m5'), cheese('m6')]));
  assert.equal(cart.length, 2);
  assert.equal(cart[1]?.quantity, 2);
});

test('keeps empty, subset, superset, disjoint modifiers, and different variants separate', () => {
  let cart: TestLine[] = [];
  cart = addOrIncrementCartLine(cart, mk('l1', BURGER_REG, [cheese('m1')]));
  cart = addOrIncrementCartLine(cart, mk('l2', BURGER_REG, [])); // empty vs cheese
  cart = addOrIncrementCartLine(cart, mk('l3', BURGER_REG, [cheese('m2'), jalapeno('m3')])); // superset
  cart = addOrIncrementCartLine(cart, mk('l4', BURGER_REG, [jalapeno('m4')])); // disjoint
  cart = addOrIncrementCartLine(cart, mk('l5', BURGER_LG, [cheese('m5')])); // different variant
  assert.equal(cart.length, 5);
  assert.deepEqual(
    cart.map((l) => l.quantity),
    [1, 1, 1, 1, 1],
  );

  // Removing one line leaves all other distinct configurations intact.
  const afterRemove = updateCartLineQuantity(cart, 'l2', -1);
  assert.equal(afterRemove.length, 4);
  assert.equal(
    afterRemove.some((l) => l.id === 'l2'),
    false,
  );
  assert.equal(
    afterRemove.some((l) => l.id === 'l1' && l.modifiers.length === 1),
    true,
  );

  // Empty matches only empty.
  const withSecondPlain = addOrIncrementCartLine(cart, mk('l6', BURGER_REG, []));
  assert.equal(withSecondPlain.length, 5);
  assert.equal(withSecondPlain.find((l) => l.id === 'l2')?.quantity, 2);
  assert.equal(withSecondPlain.find((l) => l.id === 'l1')?.quantity, 1);
});

test('separates different modifier quantities, product IDs, and group IDs when supplied', () => {
  assert.equal(
    areCartLinesMatching(
      mk('l1', BURGER_REG, [cheese('m1', 'Extra Cheese', 1)]),
      mk('l2', BURGER_REG, [cheese('m2', 'Extra Cheese', 2)]),
    ),
    false,
  );
  assert.equal(
    areCartLinesMatching(mk('l1', BURGER_REG, [], 1, PROD_A), mk('l2', BURGER_REG, [], 1, PROD_B)),
    false,
  );
  assert.equal(
    areCartLinesMatching(
      mk('l1', BURGER_REG, [{ ...cheese('m1'), modifierGroupId: GRP_TOPPINGS }]),
      mk('l2', BURGER_REG, [{ ...cheese('m2'), modifierGroupId: GRP_SAUCE }]),
    ),
    false,
  );
  // Reloaded line without modifierGroupId still matches catalog line with matching modifierId.
  assert.equal(
    areCartLinesMatching(
      mk('l1', BURGER_REG, [{ ...cheese('m1'), modifierGroupId: GRP_TOPPINGS }]),
      mk('l2', BURGER_REG, [cheese('m2')]),
    ),
    true,
  );
  assert.equal(canonicalModifierSelectionKey([]), '');
});

test('keeps printed matching lines immutable by adding a new unprinted line and calculates totals accurately', () => {
  const printedIds = new Set(['l1']);
  let cart: TestLine[] = [mk('l1', BURGER_REG, [cheese('m1')])];
  cart = addOrIncrementCartLine(cart, mk('l2', BURGER_REG, [cheese('m2')]), {
    isLocked: (line) => printedIds.has(line.id),
  });
  assert.equal(cart.length, 2);
  assert.equal(cart[0]?.quantity, 1);
  assert.equal(cart[1]?.quantity, 1);

  // Adding a third identical item increments the unlocked line l2 (not printed l1).
  cart = addOrIncrementCartLine(cart, mk('l3', BURGER_REG, [cheese('m3')]), {
    isLocked: (line) => printedIds.has(line.id),
  });
  assert.equal(cart.length, 2);
  assert.equal(cart[0]?.quantity, 1);
  assert.equal(cart[1]?.quantity, 2);

  // Totals sum all lines with modifier prices correctly.
  cart = addOrIncrementCartLine(cart, mk('l4', BURGER_REG, []));
  const totals = calculatePosTotals(cart, 0n, 0n);
  // 3 * (500 + 50) + 1 * 500 = 2150.00
  assert.equal(totals.totalMinor, 2150_00n);
});
