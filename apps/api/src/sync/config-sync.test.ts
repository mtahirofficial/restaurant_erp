import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'mysql2/promise';
import { isValidConfigVersion, loadCloudConfigSnapshot } from './config-sync.js';

function createMockPool(dataset: Record<string, unknown[]>) {
  return {
    async query(sql: string) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.includes('FROM organizations')) return [dataset.organizations ?? []];
      if (normalized.includes('FROM branches')) return [dataset.branches ?? []];
      if (normalized.includes('FROM system_settings')) return [dataset.system_settings ?? []];
      if (normalized.includes('FROM branch_settings')) return [dataset.branch_settings ?? []];
      if (normalized.includes('FROM product_categories')) return [dataset.product_categories ?? []];
      if (normalized.includes('FROM products')) return [dataset.products ?? []];
      if (normalized.includes('FROM product_variants')) return [dataset.product_variants ?? []];
      if (normalized.includes('FROM modifier_groups')) return [dataset.modifier_groups ?? []];
      if (normalized.includes('FROM modifiers')) return [dataset.modifiers ?? []];
      if (normalized.includes('FROM product_modifier_groups'))
        return [dataset.product_modifier_groups ?? []];
      if (normalized.includes('FROM tax_rates')) return [dataset.tax_rates ?? []];
      if (normalized.includes('FROM discount_presets')) return [dataset.discount_presets ?? []];
      if (normalized.includes('FROM dining_tables')) return [dataset.dining_tables ?? []];
      if (normalized.includes('FROM printer_devices')) return [dataset.printer_devices ?? []];
      throw new Error(`Unexpected query in test: ${normalized}`);
    },
  } as unknown as Pool;
}

const ORG = '11111111-1111-4111-8111-111111111111';
const BRANCH = '22222222-2222-4222-8222-222222222222';
const PROD = '33333333-3333-4333-8333-333333333333';
const AT = new Date('2027-01-01T00:00:00.000Z');

function baseDataset(kitchenPrintEnabled: number) {
  return {
    organizations: [
      {
        id: ORG,
        name: 'Alpha Bistro',
        code: 'ALPHA',
        currency_code: 'PKR',
        status: 'active',
        created_at: AT,
        updated_at: AT,
      },
    ],
    branches: [
      {
        id: BRANCH,
        code: 'MAIN',
        name: 'Main Branch',
        timezone: 'Asia/Karachi',
        status: 'active',
        created_at: AT,
        updated_at: AT,
      },
    ],
    system_settings: [
      {
        id: '44444444-4444-4444-8444-444444444441',
        setting_key: 'business_name',
        value: 'Alpha Bistro',
        created_at: AT,
        updated_at: AT,
      },
      {
        id: '44444444-4444-4444-8444-444444444442',
        setting_key: 'smtp_password',
        value: 'must-never-sync',
        created_at: AT,
        updated_at: AT,
      },
    ],
    products: [
      {
        id: PROD,
        category_id: null,
        code: 'P1',
        name: 'Zinger Burger',
        product_type: 'prepared',
        kitchen_print_enabled: kitchenPrintEnabled,
        is_active: 1,
        created_at: AT,
        updated_at: AT,
      },
    ],
  };
}

test('config sync version validates sha256 format strictly', () => {
  assert.equal(isValidConfigVersion('a'.repeat(64)), true);
  assert.equal(isValidConfigVersion('short'), false);
  assert.equal(isValidConfigVersion('Z'.repeat(64)), false);
  assert.equal(isValidConfigVersion(null), false);
});

test('config snapshot changes version when kitchen_print_enabled toggles and strips sensitive settings', async () => {
  const before = await loadCloudConfigSnapshot(createMockPool(baseDataset(0)), ORG, BRANCH);
  const beforeRepeat = await loadCloudConfigSnapshot(createMockPool(baseDataset(0)), ORG, BRANCH);
  const after = await loadCloudConfigSnapshot(createMockPool(baseDataset(1)), ORG, BRANCH);

  assert.equal(before.version, beforeRepeat.version);
  assert.notEqual(before.version, after.version);
  assert.equal(before.config.products[0]?.kitchenPrintEnabled, false);
  assert.equal(after.config.products[0]?.kitchenPrintEnabled, true);
  assert.deepEqual(
    before.config.systemSettings.map((s) => s.settingKey),
    ['business_name'],
  );
});
