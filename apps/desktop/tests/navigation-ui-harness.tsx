import React from 'react';
import { createRoot } from 'react-dom/client';
import { PosApp } from '../src/pos/PosApp';
import type { OfflineGrant } from '../src/auth';
import '../src/style.css';

const grant = {
  organizationId: 'test-org',
  branchId: 'test-branch',
  deviceId: 'test-device',
  userId: 'test-user',
  name: 'Test User',
  roles: ['Owner'],
  branches: [{ id: 'test-branch', name: 'Main Branch' }],
  permissions: [
    'pos.access',
    'inventory.view',
    'reports.view',
    'inventory.cost.view',
    'branches.assign',
    'users.view',
    'recipes.view',
    'printing.settings',
    'users.create',
    'users.update',
    'roles.manage',
    'roles.view',
    'permissions.view',
    'recipes.create',
    'products.create',
  ],
} as unknown as OfflineGrant;

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input);
  if (!url.startsWith('http://localhost:4000/api/')) return originalFetch(input, init);
  const path = new URL(url).pathname;
  const data: Record<string, unknown> = {
    '/api/pos/orders': { orders: [], total: 0 },
    '/api/users': { users: [] },
    '/api/roles': {
      roles: [
        { id: 'role-1', name: 'Cashier', permissions: 'pos.order.create' },
        { id: 'role-2', name: 'Owner' },
      ],
    },
    '/api/permissions': {
      permissions: [
        { code: 'pos.access', description: 'Access POS' },
        { code: 'pos.order.create', description: 'Create orders' },
        { code: 'reports.view', description: 'View reports' },
      ],
    },
    '/api/management/branches': { branches: [] },
    '/api/management/recipes': {
      recipes: [],
      variants: [{ id: 'v1', name: 'Regular', product_name: 'Burger', code: 'BURGER-REG' }],
      ingredients: [{ id: 'i1', name: 'Beef', unit_name: 'Gram' }],
      categories: [],
    },
  };
  return new Response(
    JSON.stringify(data[path] ?? { error: { message: 'Unavailable in this test' } }),
    { status: path in data ? 200 : 503, headers: { 'content-type': 'application/json' } },
  );
};

createRoot(document.getElementById('root')!).render(
  <PosApp grant={grant} csrfToken="" accessToken="test-token" onLogout={() => {}} />,
);
