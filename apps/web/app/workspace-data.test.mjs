import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { clearSessionCache, fetchCurrentSession } from './workspace-data.ts';

test('fetchCurrentSession coalesces concurrent unauthenticated calls into one 401 request', async () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  let calls = 0;
  globalThis.document = { cookie: '' };
  globalThis.fetch = async (url) => {
    calls += 1;
    assert.match(String(url), /\/api\/auth\/me$/);
    await new Promise((resolve) => setTimeout(resolve, 15));
    return new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }), { status: 401 });
  };
  try {
    clearSessionCache();
    const [a, b, c] = await Promise.all([
      fetchCurrentSession(),
      fetchCurrentSession(),
      fetchCurrentSession(),
    ]);
    assert.equal(calls, 1);
    assert.deepEqual(a, { status: 'unauthenticated', reason: 'required' });
    assert.deepEqual(b, { status: 'unauthenticated', reason: 'required' });
    assert.deepEqual(c, { status: 'unauthenticated', reason: 'required' });

    // Immediate subsequent mount (e.g. StrictMode or route transition) reuses the settled result.
    const d = await fetchCurrentSession();
    assert.equal(calls, 1);
    assert.deepEqual(d, { status: 'unauthenticated', reason: 'required' });

    // After login/logout clears the cache, the next check queries the API fresh.
    clearSessionCache();
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ user: { id: 'u1', name: 'Owner' } }), { status: 200 });
    };
    const e = await fetchCurrentSession();
    assert.equal(calls, 2);
    assert.deepEqual(e, { status: 'authenticated', user: { id: 'u1', name: 'Owner' } });
  } finally {
    clearSessionCache();
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
  }
});

test('fetchCurrentSession attempts one deduplicated refresh when CSRF cookie exists and expires cleanly', async () => {
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  const seen = [];
  globalThis.document = { cookie: 'csrf_token=tok123' };
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response('{}', { status: 401 });
  };
  try {
    clearSessionCache();
    const [a, b] = await Promise.all([fetchCurrentSession(), fetchCurrentSession()]);
    assert.deepEqual(a, { status: 'unauthenticated', reason: 'expired' });
    assert.deepEqual(b, { status: 'unauthenticated', reason: 'expired' });
    assert.equal(seen.filter((u) => u.endsWith('/api/auth/me')).length, 1);
    assert.equal(seen.filter((u) => u.endsWith('/api/auth/refresh')).length, 1);
  } finally {
    clearSessionCache();
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
  }
});

test('apps/web/app/favicon.ico exists as a valid ICO container', async () => {
  const buf = await readFile(new URL('./favicon.ico', import.meta.url));
  assert.ok(buf.length > 64, 'favicon.ico should not be empty');
  assert.equal(buf.readUInt16LE(0), 0); // reserved
  assert.equal(buf.readUInt16LE(2), 1); // ICO type
  assert.equal(buf.readUInt16LE(4), 1); // 1 image
  assert.equal(buf.readUInt8(6), 32); // width 32px
  assert.equal(buf.readUInt8(7), 32); // height 32px
});
