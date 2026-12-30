import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import {
  apiErrorHandler,
  createCorsMiddleware,
  ProductionConfigurationError,
  resolveAllowedOrigins,
  resolveTrustProxy,
  validateProductionConfig,
} from './http.js';
import { MysqlConfigurationError } from './db/mysql.js';

async function createTestServer(): Promise<http.Server> {
  const app = express();
  const allowed = resolveAllowedOrigins(
    'http://localhost:3000,http://tauri.localhost,tauri://localhost',
  );
  app.use(createCorsMiddleware(allowed));
  app.use(express.json({ limit: '64b' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.post('/echo', (req, res) => res.json({ ok: true, body: req.body }));
  app.use(apiErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  return server;
}

async function request(
  server: http.Server,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  const address = server.address() as { port: number };
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: address.port, method, path, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    },
  );
}

test('disallowed CORS origins return 403 without ACAO header or 500 error logging', async () => {
  const server = await createTestServer();
  const originalError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => logged.push(args);
  try {
    const getRes = await request(server, 'GET', '/health', { Origin: 'https://evil.example.com' });
    assert.equal(getRes.status, 403);
    assert.equal(getRes.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(JSON.parse(getRes.body), {
      error: { code: 'CORS_ORIGIN_DENIED', message: 'Origin is not allowed' },
    });

    const preflight = await request(server, 'OPTIONS', '/echo', {
      Origin: 'https://evil.example.com',
      'Access-Control-Request-Method': 'POST',
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal(logged.length, 0);
  } finally {
    console.error = originalError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('allowed origins and origin-less clients continue working cleanly', async () => {
  const server = await createTestServer();
  try {
    const webRes = await request(server, 'GET', '/health', { Origin: 'http://localhost:3000' });
    assert.equal(webRes.status, 200);
    assert.equal(webRes.headers['access-control-allow-origin'], 'http://localhost:3000');
    assert.equal(webRes.headers['access-control-allow-credentials'], 'true');

    const tauriRes = await request(server, 'GET', '/health', { Origin: 'http://tauri.localhost' });
    assert.equal(tauriRes.status, 200);
    assert.equal(tauriRes.headers['access-control-allow-origin'], 'http://tauri.localhost');

    const noOrigin = await request(server, 'GET', '/health');
    assert.equal(noOrigin.status, 200);

    const largeBody = JSON.stringify({ data: 'x'.repeat(200) });
    const tooLarge = await request(
      server,
      'POST',
      '/echo',
      {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(largeBody)),
      },
      largeBody,
    );
    assert.equal(tooLarge.status, 413);
    assert.equal(JSON.parse(tooLarge.body).error.code, 'REQUEST_TOO_LARGE');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('default non-production CORS origins allow localhost and 127.0.0.1 dev servers', () => {
  const allowed = resolveAllowedOrigins(undefined, { NODE_ENV: 'development' });
  assert.ok(allowed.has('http://localhost:3000'));
  assert.ok(allowed.has('http://127.0.0.1:3000'));
  assert.ok(allowed.has('http://127.0.0.1:1420'));
  assert.ok(allowed.has('http://tauri.localhost'));
  assert.throws(
    () => resolveAllowedOrigins(undefined, { NODE_ENV: 'production' }),
    ProductionConfigurationError,
  );
});

test('resolveTrustProxy maps safely to bounded hop counts and rejects invalid values', () => {
  assert.equal(resolveTrustProxy(undefined), false);
  assert.equal(resolveTrustProxy('false'), false);
  assert.equal(resolveTrustProxy('0'), false);
  assert.equal(resolveTrustProxy('true'), 1);
  assert.equal(resolveTrustProxy('1'), 1);
  assert.equal(resolveTrustProxy('2'), 2);
  assert.equal(resolveTrustProxy('3'), 3);
  for (const bad of ['yes', '4', '-1', 'all']) {
    assert.throws(() => resolveTrustProxy(bad), ProductionConfigurationError);
  }
});

test('production config validation enforces strict HTTPS CORS, strong secrets, and TLS', () => {
  const validProdEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PORT: '4000',
    AUTH_TRUST_PROXY: 'true',
    CORS_ORIGIN: 'https://app.example.com,http://tauri.localhost,tauri://localhost',
    AUTH_ACCESS_SECRET: 'a'.repeat(40),
    SYNC_CRON_SECRET: 'b'.repeat(40),
    MYSQL_HOST: 'db.hostinger.test',
    MYSQL_SSL: 'true',
  };
  const cfg = validateProductionConfig(validProdEnv);
  assert.equal(cfg.trustProxy, 1);
  assert.ok(cfg.allowedOrigins.has('https://app.example.com'));
  assert.ok(cfg.allowedOrigins.has('http://tauri.localhost'));
  assert.ok(cfg.allowedOrigins.has('tauri://localhost'));

  // Missing / wildcard / plain-http / path-containing CORS origins rejected in production
  for (const badOrigin of [
    undefined,
    '',
    '*',
    'https://*.example.com',
    'http://app.example.com',
    'https://app.example.com/subpath',
    'not-a-url',
  ]) {
    assert.throws(
      () => validateProductionConfig({ ...validProdEnv, CORS_ORIGIN: badOrigin }),
      ProductionConfigurationError,
    );
  }

  // Weak or placeholder secrets rejected
  assert.throws(
    () => validateProductionConfig({ ...validProdEnv, AUTH_ACCESS_SECRET: 'short' }),
    ProductionConfigurationError,
  );
  assert.throws(
    () =>
      validateProductionConfig({
        ...validProdEnv,
        AUTH_ACCESS_SECRET: 'replace-with-at-least-32-random-characters',
      }),
    ProductionConfigurationError,
  );
  assert.throws(
    () => validateProductionConfig({ ...validProdEnv, SYNC_CRON_SECRET: 'short-secret' }),
    ProductionConfigurationError,
  );

  // MYSQL_SSL=false rejected in production
  assert.throws(
    () => validateProductionConfig({ ...validProdEnv, MYSQL_SSL: 'false' }),
    MysqlConfigurationError,
  );

  // Unset SYNC_CRON_SECRET warns rather than crashing (CLI cron-sweep.js remains usable)
  const noCron = validateProductionConfig({ ...validProdEnv, SYNC_CRON_SECRET: '' });
  assert.ok(noCron.warnings.some((w) => w.includes('SYNC_CRON_SECRET')));
});
