import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { migrateMysql } from '../db/migrate.js';
import { usersRouter } from '../auth/routes.js';
import { signAccessToken } from '../auth/security.js';
import { managementRouter } from './routes.js';
import { expensesRouter } from '../reports/expenses.js';
import { reportsRouter } from '../reports/routes.js';

type TestResponse = {
  user: { id: string; permissions: string[] };
  permissionCodes: string[];
  variantId: string;
  variants: { id: string }[];
};

test(
  'owner manages individual permissions and creates a menu product and recipe',
  {
    skip: process.env.RUN_MYSQL_MANAGEMENT_TESTS !== '1',
  },
  async () => {
    const database = `restaurant_test_${randomUUID().replaceAll('-', '')}`;
    const originalDatabase = process.env.MYSQL_DATABASE;
    const originalSecret = process.env.AUTH_ACCESS_SECRET;
    let created = false;
    let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
    try {
      const initial = getMysqlPool();
      await initial.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
      created = true;
      await closeMysqlPool();
      process.env.MYSQL_DATABASE = database;
      process.env.AUTH_ACCESS_SECRET = randomBytes(48).toString('hex');
      const pool = getMysqlPool();
      await migrateMysql(pool, path.resolve(process.cwd(), '../../database/mysql/migrations'));
      const org = randomUUID(),
        owner = randomUUID(),
        role = randomUUID(),
        session = randomUUID();
      const at = new Date();
      await pool.query(
        'INSERT INTO organizations(id,name,code,created_at,updated_at) VALUES(?,?,?,?,?)',
        [org, 'Test', 'test', at, at],
      );
      await pool.query(
        "INSERT INTO users(id,organization_id,username,email,display_name,status,created_at,updated_at) VALUES(?,?,?,?,?,'active',?,?)",
        [owner, org, 'owner', 'owner@example.test', 'Owner', at, at],
      );
      await pool.query(
        "INSERT INTO roles(id,organization_id,name,created_at,updated_at) VALUES(?,?,'Owner',?,?)",
        [role, org, at, at],
      );
      await pool.query(
        'INSERT INTO user_roles(id,organization_id,user_id,role_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [randomUUID(), org, owner, role, at, at],
      );
      await pool.query(
        'INSERT INTO role_permissions(id,role_id,permission_id,created_at,updated_at) SELECT UUID(),?,id,?,? FROM permissions',
        [role, at, at],
      );
      await pool.query(
        'INSERT INTO auth_sessions(id,organization_id,user_id,token_family_id,refresh_token_hash,expires_at,last_used_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          session,
          org,
          owner,
          randomUUID(),
          randomBytes(32).toString('hex'),
          new Date(Date.now() + 3600000),
          at,
          at,
          at,
        ],
      );
      const token = signAccessToken({ sub: owner, org, sid: session, branch: null, device: null });
      const app = express();
      app.use(express.json());
      app.use('/users', usersRouter);
      app.use('/management', managementRouter);
      app.use('/expenses', expensesRouter);
      app.use('/reports', reportsRouter);
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((resolve) => server!.once('listening', resolve));
      const address = server.address();
      assert(address && typeof address !== 'string');
      const call = async (url: string, method = 'GET', body?: unknown, bearer = token) => {
        const response = await fetch(`http://127.0.0.1:${address.port}${url}`, {
          method,
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as TestResponse };
      };
      const cashierRole = randomUUID();
      await pool.query(
        "INSERT INTO roles(id,organization_id,name,created_at,updated_at) VALUES(?,?,'Cashier',?,?)",
        [cashierRole, org, at, at],
      );
      const user = await call('/users', 'POST', {
        name: 'Cashier',
        email: 'cashier@example.test',
        password: 'test-password-12345',
        roleIds: [cashierRole],
        permissionCodes: ['pos.access'],
      });
      assert.equal(user.status, 201);
      assert.equal(
        (
          await call(`/users/${user.body.user.id}/permissions`, 'PUT', {
            permissionCodes: ['reports.view'],
          })
        ).status,
        403,
      );
      const userId = String(user.body.user.id);
      assert(user.body.user.permissions.includes('pos.access'));
      assert.equal(
        (
          await call(`/users/${userId}/permissions`, 'PUT', {
            permissionCodes: ['pos.access', 'inventory.view'],
          })
        ).status,
        200,
      );
      assert.deepEqual((await call(`/users/${userId}/permissions`)).body.permissionCodes.sort(), [
        'inventory.view',
        'pos.access',
      ]);
      const userSession = randomUUID();
      await pool.query(
        'INSERT INTO auth_sessions(id,organization_id,user_id,token_family_id,refresh_token_hash,expires_at,last_used_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          userSession,
          org,
          userId,
          randomUUID(),
          randomBytes(32).toString('hex'),
          new Date(Date.now() + 3600000),
          at,
          at,
          at,
        ],
      );
      const userToken = signAccessToken({
        sub: userId,
        org,
        sid: userSession,
        branch: null,
        device: null,
      });
      assert.equal(
        (
          await call(
            `/users/${userId}/permissions`,
            'PUT',
            { permissionCodes: ['roles.manage'] },
            userToken,
          )
        ).status,
        403,
      );
      const branch = randomUUID();
      await pool.query(
        'INSERT INTO branches(id,organization_id,code,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [branch, org, 'MAIN', 'Main', at, at],
      );
      const expense = {
        branchId: branch,
        category: 'rent',
        description: 'Monthly rent',
        amountMinor: '125050',
        incurredAt: at.toISOString(),
      };
      assert.equal((await call('/expenses', 'POST', expense)).status, 201);
      assert.equal(
        (await call('/expenses', 'POST', { ...expense, category: 'inventory' })).status,
        400,
      );
      assert.equal((await call('/expenses', 'POST', expense, userToken)).status, 403);
      const report = await call(
        `/reports/profit?from=${encodeURIComponent(new Date(at.getTime() - 60000).toISOString())}&to=${encodeURIComponent(new Date(at.getTime() + 60000).toISOString())}`,
      );
      assert.equal(report.status, 200);
      assert.equal(
        (report.body as unknown as { totals: { recordedExpensesMinor: string } }).totals
          .recordedExpensesMinor,
        '125050',
      );
      await pool.query(
        'INSERT INTO user_branch_access(id,organization_id,user_id,branch_id,created_at,updated_at) VALUES(?,?,?,?,?,?)',
        [randomUUID(), org, userId, branch, at, at],
      );
      assert.equal(
        (
          await call(`/users/${userId}/permissions`, 'PUT', {
            permissionCodes: ['expenses.view', 'expenses.create'],
          })
        ).status,
        200,
      );
      const cashierBranchToken = signAccessToken({
        sub: userId,
        org,
        sid: userSession,
        branch,
        device: null,
      });
      assert.equal((await call('/expenses', 'GET', undefined, cashierBranchToken)).status, 200);
      assert.equal((await call('/expenses', 'POST', expense, cashierBranchToken)).status, 201);
      assert.equal(
        (
          await call(
            '/expenses',
            'POST',
            { ...expense, branchId: randomUUID() },
            cashierBranchToken,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await call(
            '/management/products',
            'POST',
            { name: 'Forbidden', code: 'NO', priceMinor: '1' },
            userToken,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await call('/management/products', 'POST', {
            name: 'Wrong category',
            code: 'BAD-CAT',
            priceMinor: '1',
            categoryId: randomUUID(),
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await call(`/users/${userId}/permissions`, 'PUT', {
            permissionCodes: ['unknown.permission'],
          })
        ).status,
        400,
      );
      assert.deepEqual((await call(`/users/${userId}/permissions`)).body.permissionCodes.sort(), [
        'expenses.create',
        'expenses.view',
      ]);
      const product = await call('/management/products', 'POST', {
        name: 'Test Burger',
        code: 'BURGER',
        variantName: 'Regular',
        priceMinor: '78000',
        categoryName: 'Burgers',
      });
      assert.equal(product.status, 201);
      for (const area of ['inventory', 'purchases', 'pos']) {
        assert.equal((await call(`/management/workspace/${area}`)).status, 200);
        assert.equal(
          (await call(`/management/workspace/${area}`, 'GET', undefined, userToken)).status,
          403,
        );
      }
      assert.equal(
        (await call('/management/suppliers', 'POST', { name: 'Test Supplier', code: 'SUP-1' }))
          .status,
        201,
      );
      assert.equal(
        (await call('/management/suppliers', 'POST', { name: 'Duplicate', code: 'SUP-1' })).status,
        409,
      );
      assert.equal(
        (
          await call('/management/products', 'POST', {
            name: 'Duplicate',
            code: 'BURGER',
            priceMinor: '1',
          })
        ).status,
        409,
      );
      const unit = randomUUID(),
        ingredient = randomUUID();
      await pool.query(
        'INSERT INTO units(id,organization_id,code,name,dimension,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [unit, org, 'G', 'Gram', 'mass', at, at],
      );
      await pool.query(
        'INSERT INTO ingredients(id,organization_id,code,name,base_unit_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
        [ingredient, org, 'BEEF', 'Beef', unit, at, at],
      );
      const recipe = await call('/management/recipes', 'POST', {
        variantId: product.body.variantId,
        items: [{ ingredientId: ingredient, quantity: '150' }],
      });
      assert.equal(recipe.status, 201);
      const options = await call('/management/recipes');
      assert(options.body.variants.some((v: { id: string }) => v.id === product.body.variantId));
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      if (created) {
        const cleanup = getMysqlPool();
        await cleanup.query(`DROP DATABASE \`${database}\``);
      }
      await closeMysqlPool();
      if (originalDatabase === undefined) delete process.env.MYSQL_DATABASE;
      else process.env.MYSQL_DATABASE = originalDatabase;
      if (originalSecret === undefined) delete process.env.AUTH_ACCESS_SECRET;
      else process.env.AUTH_ACCESS_SECRET = originalSecret;
    }
  },
);
