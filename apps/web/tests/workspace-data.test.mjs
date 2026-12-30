import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WorkspaceRequestError,
  clearSessionCache,
  csrfToken,
  fetchCurrentSession,
  formatMinor,
  parseMinorUnits,
  setCsrfToken,
  workspaceRequest,
} from '../app/workspace-data.ts';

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

test('workspaceRequest refreshes once on 401 when CSRF token exists and never loops', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  try {
    // Without CSRF cookie: no refresh request, immediate 401 error.
    globalThis.document = { cookie: '' };
    const noCookieCalls = [];
    globalThis.fetch = async (url) => {
      noCookieCalls.push(String(url));
      return new Response(
        JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    };
    await assert.rejects(
      workspaceRequest('management/workspace/catalog'),
      (err) => err instanceof WorkspaceRequestError && err.status === 401,
    );
    assert.equal(noCookieCalls.length, 1);

    // With CSRF cookie and working refresh: refreshes once and retries original request once.
    globalThis.document = { cookie: 'csrf_token=tok123' };
    const successCalls = [];
    globalThis.fetch = async (url) => {
      const target = String(url);
      successCalls.push(target);
      if (target.endsWith('/api/auth/refresh')) return new Response('{}', { status: 200 });
      if (successCalls.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Authentication required' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const result = await workspaceRequest('management/workspace/catalog');
    assert.deepEqual(result, { ok: true });
    assert.equal(successCalls.length, 3);
    assert.ok(successCalls[1].endsWith('/api/auth/refresh'));

    // With CSRF cookie and persistent 401 after refresh: stops after one refresh + one retry.
    const loopCalls = [];
    globalThis.fetch = async (url) => {
      const target = String(url);
      loopCalls.push(target);
      if (target.endsWith('/api/auth/refresh')) return new Response('{}', { status: 200 });
      return new Response(JSON.stringify({ error: { message: 'Authentication required' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };
    await assert.rejects(
      workspaceRequest('management/workspace/catalog'),
      (err) => err instanceof WorkspaceRequestError && err.status === 401,
    );
    assert.equal(loopCalls.length, 3);
    assert.ok(loopCalls[1].endsWith('/api/auth/refresh'));

    // With CSRF cookie and failed refresh: stops immediately after failed refresh.
    const failedRefreshCalls = [];
    globalThis.fetch = async (url) => {
      const target = String(url);
      failedRefreshCalls.push(target);
      if (target.endsWith('/api/auth/refresh')) return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ error: { message: 'Authentication required' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    };
    await assert.rejects(
      workspaceRequest('management/workspace/catalog'),
      (err) => err instanceof WorkspaceRequestError && err.status === 401,
    );
    assert.equal(failedRefreshCalls.length, 2);
  } finally {
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  }
});

test('cross-origin CSRF token from /api/auth/me and /api/auth/refresh works when document.cookie is empty', async () => {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  try {
    globalThis.document = { cookie: '' };
    clearSessionCache(true);
    assert.equal(csrfToken(), '');

    const seenHeaders = [];
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-from-me' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      seenHeaders.push({ target, csrf: init?.headers?.['x-csrf-token'] ?? '' });
      if (target.endsWith('/api/auth/refresh')) {
        return new Response(JSON.stringify({ session: { csrfToken: 'csrf-rotated' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const session = await fetchCurrentSession({ force: true });
    assert.equal(session.status, 'authenticated');
    assert.equal(csrfToken(), 'csrf-from-me');

    await workspaceRequest('management/workspace/catalog', 'POST', { name: 'Item' });
    assert.equal(seenHeaders[0].csrf, 'csrf-from-me');

    setCsrfToken('csrf-before-refresh');
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      seenHeaders.push({ target, csrf: init?.headers?.['x-csrf-token'] ?? '' });
      if (target.endsWith('/api/auth/refresh')) {
        return new Response(JSON.stringify({ session: { csrfToken: 'csrf-rotated' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (seenHeaders.filter((h) => h.target.endsWith('/api/items')).length === 1) {
        return new Response('{}', { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const res = await workspaceRequest('items', 'POST', { a: 1 });
    assert.deepEqual(res, { ok: true });
    assert.equal(csrfToken(), 'csrf-rotated');
    assert.equal(seenHeaders.at(-1).csrf, 'csrf-rotated');
  } finally {
    clearSessionCache(true);
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
  }
});
