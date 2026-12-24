/** Quantity scale is 10^6; a cost is stored as micro-paisa per base unit. */
export const QUANTITY_SCALE = 1_000_000n;
export const COST_SCALE = 1_000_000n;

export function parseScaledDecimal(input: string, scale = QUANTITY_SCALE): bigint {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match) throw new TypeError(`Invalid decimal value: ${input}`);
  const places = scale.toString().length - 1;
  const fraction = match[3] ?? '';
  if (fraction.length > places)
    throw new RangeError(`Maximum precision is ${places} decimal places`);
  const magnitude =
    BigInt(match[2]!) * scale + BigInt((fraction + '0'.repeat(places)).slice(0, places) || '0');
  return match[1] === '-' ? -magnitude : magnitude;
}

export function formatScaledDecimal(value: bigint, scale = QUANTITY_SCALE): string {
  const places = scale.toString().length - 1;
  const sign = value < 0n ? '-' : '';
  const absolute = value < 0n ? -value : value;
  const whole = absolute / scale;
  const fraction = (absolute % scale).toString().padStart(places, '0').replace(/0+$/, '');
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('Denominator must be positive');
  const sign = numerator < 0n ? -1n : 1n;
  const absolute = numerator < 0n ? -numerator : numerator;
  return sign * ((absolute + denominator / 2n) / denominator);
}

export function weightedAverageCost(
  existingQuantity: bigint,
  existingCost: bigint,
  incomingQuantity: bigint,
  incomingCost: bigint,
): bigint {
  if (existingQuantity < 0n || incomingQuantity < 0n || existingCost < 0n || incomingCost < 0n) {
    throw new RangeError('Inventory quantities and costs cannot be negative');
  }
  const totalQuantity = existingQuantity + incomingQuantity;
  if (totalQuantity === 0n) return 0n;
  return roundHalfUp(
    existingQuantity * existingCost + incomingQuantity * incomingCost,
    totalQuantity,
  );
}

/** Factors and quantities are both scaled to 10^6. Converts using integer half-up rounding. */
export function convertScaledQuantity(quantity: bigint, factorScaled: bigint): bigint {
  if (quantity < 0n || factorScaled <= 0n)
    throw new RangeError('Quantity and unit conversion must be nonnegative and nonzero');
  return roundHalfUp(quantity * factorScaled, QUANTITY_SCALE);
}

export function parseUnitConversionFactor(input: string): bigint {
  const factor = parseScaledDecimal(input);
  if (factor <= 0n) throw new RangeError('Unit conversion factor must be greater than zero');
  return factor;
}

/** Parse PKR text to paisa; extra decimal places are rounded half-up to two places. */
export function currencyToMinorUnits(input: string): bigint {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match) throw new TypeError(`Invalid currency amount: ${input}`);
  const fraction = match[3] ?? '';
  const firstTwo = (fraction + '00').slice(0, 2);
  let amount = BigInt(match[2]!) * 100n + BigInt(firstTwo);
  if (fraction.length > 2 && fraction[2]! >= '5') amount += 1n;
  return match[1] === '-' ? -amount : amount;
}
