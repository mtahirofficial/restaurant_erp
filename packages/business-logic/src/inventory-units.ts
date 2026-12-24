export const STANDARD_INVENTORY_UNITS = [
  { code: 'kg', name: 'Kilogram', dimension: 'weight', aliases: ['kilogram', 'kilograms', 'kg'] },
  { code: 'g', name: 'Gram', dimension: 'weight', aliases: ['gram', 'grams', 'g'] },
  {
    code: 'l',
    name: 'Liter',
    dimension: 'volume',
    aliases: ['liter', 'litre', 'liters', 'litres', 'l'],
  },
  {
    code: 'ml',
    name: 'Milliliter',
    dimension: 'volume',
    aliases: ['milliliter', 'millilitre', 'milliliters', 'ml'],
  },
  {
    code: 'pc',
    name: 'Piece',
    dimension: 'count',
    aliases: ['piece', 'pieces', 'number', 'each', 'pc', 'pcs'],
  },
] as const;

export function matchesInventoryUnit(
  unit: { code: string; name: string },
  standard: (typeof STANDARD_INVENTORY_UNITS)[number],
) {
  const aliases: readonly string[] = standard.aliases;
  return (
    aliases.includes(unit.name.trim().toLowerCase()) ||
    aliases.includes(unit.code.trim().toLowerCase())
  );
}
