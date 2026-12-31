import type { IconName } from '../../../packages/ui/src/NavigationIcon';

export type WorkspaceDestination = {
  label: string;
  icon: IconName;
  href: string;
  permissions: string[];
  anyPermissions?: string[];
  header?: boolean;
};

export const workspaceDestinations: WorkspaceDestination[] = [
  { label: 'POS', icon: 'pos', href: '/areas/pos', permissions: ['pos.access'], header: true },
  {
    label: 'Orders',
    icon: 'orders',
    href: '/areas/orders',
    permissions: ['pos.access'],
    header: true,
  },
  {
    label: 'Inventory',
    icon: 'inventory',
    href: '/areas/inventory',
    permissions: ['inventory.view'],
    header: true,
  },
  {
    label: 'Reports',
    icon: 'reports',
    href: '/reports',
    permissions: ['reports.view'],
    header: true,
  },
  {
    label: 'Expenses',
    icon: 'expenses',
    href: '/areas/expenses',
    permissions: ['expenses.view'],
    header: true,
  },
  {
    label: 'Branches',
    icon: 'branch',
    href: '/areas/branches',
    permissions: ['branches.assign'],
    header: true,
  },
  {
    label: 'Users',
    icon: 'users',
    href: '/areas/users',
    permissions: ['users.view'],
    header: true,
  },
  {
    label: 'Recipes',
    icon: 'recipes',
    href: '/areas/recipes',
    permissions: ['recipes.view'],
    header: true,
  },
  {
    label: 'Printing',
    icon: 'printer',
    href: '/areas/printing',
    permissions: [],
    anyPermissions: ['printing.history.view', 'printing.settings'],
    header: true,
  },
  {
    label: 'Purchases',
    icon: 'inventory',
    href: '/areas/purchases',
    permissions: ['purchases.view'],
  },
  {
    label: 'Transfers',
    icon: 'branch',
    href: '/areas/transfers',
    permissions: ['transfers.view'],
  },
  {
    label: 'Sync',
    icon: 'settings',
    href: '/areas/sync',
    permissions: [],
    anyPermissions: ['sync.upload', 'sync.pull', 'roles.manage'],
  },
  {
    label: 'Settings',
    icon: 'settings',
    href: '/areas/settings',
    permissions: [],
    anyPermissions: [
      'roles.manage',
      'devices.manage',
      'branches.assign',
      'products.create',
      'customers.create',
      'customers.update',
      'recipes.view',
    ],
  },
  { label: 'Roles', icon: 'settings', href: '/areas/roles', permissions: ['roles.view'] },
];

export function visibleDestinations(permissions: string[]) {
  return workspaceDestinations.filter(
    (destination) =>
      destination.permissions.every((permission) => permissions.includes(permission)) &&
      (!destination.anyPermissions ||
        destination.anyPermissions.some((permission) => permissions.includes(permission))),
  );
}
