import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildMysqlPoolOptions, MysqlConfigurationError, resolveMysqlSslConfig } from './mysql.js';

test('local development hosts allow explicitly disabling SSL with MYSQL_SSL=false', () => {
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]', ' LOCALHOST ']) {
    assert.equal(
      resolveMysqlSslConfig({ MYSQL_HOST: host, MYSQL_SSL: 'false', NODE_ENV: 'development' }),
      undefined,
    );
    assert.equal(resolveMysqlSslConfig({ MYSQL_HOST: host, MYSQL_SSL: ' FALSE ' }), undefined);
    const options = buildMysqlPoolOptions({
      MYSQL_HOST: host,
      MYSQL_DATABASE: 'test_db',
      MYSQL_USER: 'test_user',
      MYSQL_PASSWORD: 'test_password',
      MYSQL_SSL: 'false',
    });
    assert.equal('ssl' in options, false);
  }
});

test('local development with MYSQL_SSL=true still enforces certificate verification', () => {
  assert.deepEqual(
    resolveMysqlSslConfig({ MYSQL_HOST: '127.0.0.1', MYSQL_SSL: 'true', NODE_ENV: 'development' }),
    { rejectUnauthorized: true },
  );
  const options = buildMysqlPoolOptions({
    MYSQL_HOST: 'localhost',
    MYSQL_DATABASE: 'test_db',
    MYSQL_USER: 'test_user',
    MYSQL_PASSWORD: 'test_password',
    MYSQL_SSL: 'true',
  });
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
});

test('production rejects MYSQL_SSL=false and defaults to strict TLS verification', () => {
  for (const host of ['db.example.com', '127.0.0.1', 'localhost']) {
    assert.throws(
      () => resolveMysqlSslConfig({ NODE_ENV: 'production', MYSQL_HOST: host, MYSQL_SSL: 'false' }),
      MysqlConfigurationError,
    );
    assert.deepEqual(resolveMysqlSslConfig({ NODE_ENV: 'production', MYSQL_HOST: host }), {
      rejectUnauthorized: true,
    });
    assert.deepEqual(
      resolveMysqlSslConfig({ NODE_ENV: 'production', MYSQL_HOST: host, MYSQL_SSL: 'true' }),
      { rejectUnauthorized: true },
    );
  }
});

test('remote hosts reject MYSQL_SSL=false and default to strict TLS verification even outside production', () => {
  assert.throws(
    () =>
      resolveMysqlSslConfig({
        NODE_ENV: 'development',
        MYSQL_HOST: 'db.example.com',
        MYSQL_SSL: 'false',
      }),
    MysqlConfigurationError,
  );
  assert.throws(
    () => resolveMysqlSslConfig({ MYSQL_HOST: '', MYSQL_SSL: 'false' }),
    MysqlConfigurationError,
  );
  assert.deepEqual(
    resolveMysqlSslConfig({ NODE_ENV: 'development', MYSQL_HOST: 'db.example.com' }),
    { rejectUnauthorized: true },
  );
});

test('MYSQL_SSL_CA_PATH loads CA with rejectUnauthorized: true and rejects conflicting MYSQL_SSL=false', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'restaurant-mysql-ca-'));
  const caFile = path.join(dir, 'ca.pem');
  const pem = '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n';
  try {
    await writeFile(caFile, pem, 'utf8');
    assert.deepEqual(
      resolveMysqlSslConfig({
        NODE_ENV: 'production',
        MYSQL_HOST: 'db.example.com',
        MYSQL_SSL_CA_PATH: caFile,
      }),
      { ca: pem, rejectUnauthorized: true },
    );
    assert.throws(
      () =>
        resolveMysqlSslConfig({
          NODE_ENV: 'development',
          MYSQL_HOST: '127.0.0.1',
          MYSQL_SSL: 'false',
          MYSQL_SSL_CA_PATH: caFile,
        }),
      MysqlConfigurationError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid MYSQL_SSL values fail explicitly instead of silently disabling TLS', () => {
  for (const invalid of ['0', 'off', 'no', 'ture', 'disable']) {
    assert.throws(
      () => resolveMysqlSslConfig({ MYSQL_HOST: 'localhost', MYSQL_SSL: invalid }),
      MysqlConfigurationError,
    );
  }
});

test('unset MYSQL_SSL on explicit local non-production hosts remains allowed without setting rejectUnauthorized: false', () => {
  assert.equal(resolveMysqlSslConfig({ MYSQL_HOST: '127.0.0.1' }), undefined);
  assert.equal(
    resolveMysqlSslConfig({ MYSQL_HOST: 'localhost', NODE_ENV: 'development' }),
    undefined,
  );
});

test('MYSQL_SSL_SERVERNAME preserves strict verification for loopback SNI TLS and rejects invalid values', () => {
  assert.deepEqual(
    resolveMysqlSslConfig({
      NODE_ENV: 'production',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_SSL: 'true',
      MYSQL_SSL_SERVERNAME: 'db.example.com',
    }),
    { servername: 'db.example.com', rejectUnauthorized: true },
  );
  assert.throws(
    () =>
      resolveMysqlSslConfig({
        NODE_ENV: 'development',
        MYSQL_HOST: '127.0.0.1',
        MYSQL_SSL: 'false',
        MYSQL_SSL_SERVERNAME: 'db.example.com',
      }),
    MysqlConfigurationError,
  );
  assert.throws(
    () =>
      resolveMysqlSslConfig({
        NODE_ENV: 'production',
        MYSQL_HOST: '127.0.0.1',
        MYSQL_SSL_SERVERNAME: 'bad host/name',
      }),
    MysqlConfigurationError,
  );
});
