import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLoginUrl, isAuthStatusError, safeReturnPath } from '../app/auth-redirect.ts';

test('safeReturnPath allows internal app paths and rejects unsafe or auth-loop targets', () => {
  assert.equal(safeReturnPath('/areas/pos'), '/areas/pos');
  assert.equal(
    safeReturnPath('/areas/pos?branchId=b1&orderId=o1'),
    '/areas/pos?branchId=b1&orderId=o1',
  );
  assert.equal(safeReturnPath('/reports?period=today'), '/reports?period=today');
  assert.equal(safeReturnPath('//evil.example/path'), '/dashboard');
  assert.equal(safeReturnPath('https://evil.example/path'), '/dashboard');
  assert.equal(safeReturnPath('/\\evil.example'), '/dashboard');
  assert.equal(safeReturnPath('/areas/pos\r\nSet-Cookie: bad=1'), '/dashboard');
  assert.equal(safeReturnPath('/login'), '/dashboard');
  assert.equal(safeReturnPath('/login?next=/areas/pos'), '/dashboard');
  assert.equal(safeReturnPath('/login/'), '/dashboard');
  assert.equal(safeReturnPath('/forgot-password'), '/dashboard');
  assert.equal(safeReturnPath('/reset-password'), '/dashboard');
  assert.equal(safeReturnPath(''), '/dashboard');
  assert.equal(safeReturnPath(null), '/dashboard');
  assert.equal(safeReturnPath(undefined), '/dashboard');
});

test('buildLoginUrl preserves destination and reason without creating redirect loops', () => {
  assert.equal(
    buildLoginUrl('/areas/pos?orderId=o1', 'required'),
    '/login?next=%2Fareas%2Fpos%3ForderId%3Do1&reason=required',
  );
  assert.equal(buildLoginUrl('/reports', 'expired'), '/login?next=%2Freports&reason=expired');
  assert.equal(buildLoginUrl('/login?next=/areas/pos', 'expired'), '/login?reason=expired');
  assert.equal(buildLoginUrl('/login'), '/login');
});

test('isAuthStatusError matches only HTTP 401 error objects', () => {
  assert.equal(isAuthStatusError({ status: 401, message: 'Authentication required' }), true);
  assert.equal(isAuthStatusError({ status: 403, message: 'Forbidden' }), false);
  assert.equal(isAuthStatusError({ status: 500, message: 'Server error' }), false);
  assert.equal(isAuthStatusError(new Error('Authentication required')), false);
  assert.equal(isAuthStatusError(null), false);
});
