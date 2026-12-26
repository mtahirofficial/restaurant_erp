import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
      'VITE_API_URL=http://localhost:4000\n# keep comment\nVITE_POS_DEVICE_ID=old-id\n',
      'utf8',
    );
    const registeredId = '9e1391cb-1262-490b-8fb4-c0c2a2ca35c3';
    await writeDesktopDeviceId(envPath, registeredId);
    const contents = await readFile(envPath, 'utf8');
    assert.match(contents, /^VITE_API_URL=http:\/\/localhost:4000$/m);
    assert.match(contents, /^# keep comment$/m);
    assert.match(contents, new RegExp(`^VITE_POS_DEVICE_ID=${registeredId}$`, 'm'));
    assert.equal(contents.match(/^VITE_POS_DEVICE_ID=/gm)?.length, 1);
    assert.doesNotMatch(contents, /00000000-0000-4000-8000-000000000000/);
    assert.deepEqual(await readdir(directory), ['.env.local']);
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

test('desktop device configuration refuses .env and .env.example targets without modifying them', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-pos-env-'));
  const rootEnv = path.join(directory, '.env');
  const apiEnv = path.join(directory, 'apps', 'api', '.env');
  const exampleEnv = path.join(directory, '.env.example');
  try {
    await writeFile(rootEnv, 'MYSQL_USER=sentinel\n', 'utf8');
    await writeFile(exampleEnv, 'VITE_API_URL=http://localhost:4000\n', 'utf8');
    const registeredId = '9e1391cb-1262-490b-8fb4-c0c2a2ca35c3';
    await assert.rejects(() => writeDesktopDeviceId(rootEnv, registeredId), /\.env\.local/);
    await assert.rejects(() => writeDesktopDeviceId(apiEnv, registeredId), /\.env\.local/);
    await assert.rejects(() => writeDesktopDeviceId(exampleEnv, registeredId), /\.env\.local/);
    assert.equal(await readFile(rootEnv, 'utf8'), 'MYSQL_USER=sentinel\n');
    assert.equal(await readFile(exampleEnv, 'utf8'), 'VITE_API_URL=http://localhost:4000\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('desktop device configuration preserves CRLF and skips rewriting when unchanged', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-pos-env-'));
  const envPath = path.join(directory, '.env.local');
  try {
    const registeredId = '9e1391cb-1262-490b-8fb4-c0c2a2ca35c3';
    const initial = `VITE_API_URL=http://localhost:4000\r\nVITE_POS_DEVICE_ID=${registeredId}\r\n`;
    await writeFile(envPath, initial, 'utf8');
    const before = await stat(envPath);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await writeDesktopDeviceId(envPath, registeredId);
    const after = await stat(envPath);
    assert.equal(await readFile(envPath, 'utf8'), initial);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await readdir(directory), ['.env.local']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('desktop device configuration rejects multiline or empty device IDs', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'restaurant-pos-env-'));
  const envPath = path.join(directory, '.env.local');
  try {
    await writeFile(envPath, 'VITE_API_URL=http://localhost:4000\n', 'utf8');
    await assert.rejects(() => writeDesktopDeviceId(envPath, 'abc\nMYSQL_PASSWORD=bad'));
    await assert.rejects(() => writeDesktopDeviceId(envPath, '   '));
    assert.equal(await readFile(envPath, 'utf8'), 'VITE_API_URL=http://localhost:4000\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
