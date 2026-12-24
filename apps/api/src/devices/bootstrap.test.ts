import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { writeDesktopDeviceId } from './bootstrap.js';

test('desktop device configuration writes a real supplied UUID and preserves other settings', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-pos-env-'));
  const envPath = path.join(directory, '.env.local');
  try {
    await writeFile(
      envPath,
      'VITE_API_URL=http://localhost:4000\nVITE_POS_DEVICE_ID=old-id\n',
      'utf8',
    );
    const registeredId = '9e1391cb-1262-490b-8fb4-c0c2a2ca35c3';
    await writeDesktopDeviceId(envPath, registeredId);
    const contents = await readFile(envPath, 'utf8');
    assert.match(contents, /^VITE_API_URL=http:\/\/localhost:4000$/m);
    assert.match(contents, new RegExp(`^VITE_POS_DEVICE_ID=${registeredId}$`, 'm'));
    assert.equal(contents.match(/^VITE_POS_DEVICE_ID=/gm)?.length, 1);
    assert.doesNotMatch(contents, /00000000-0000-4000-8000-000000000000/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('desktop device configuration creates the ignored local env file when absent', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-pos-env-'));
  const envPath = path.join(directory, 'apps', 'desktop', '.env.local');
  try {
    const registeredId = '9e1391cb-1262-490b-8fb4-c0c2a2ca35c3';
    await writeDesktopDeviceId(envPath, registeredId);
    assert.equal(await readFile(envPath, 'utf8'), `VITE_POS_DEVICE_ID=${registeredId}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
