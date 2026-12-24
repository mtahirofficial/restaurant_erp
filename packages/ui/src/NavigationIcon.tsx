import React from 'react';

export type IconName =
  | 'logo'
  | 'inventory'
  | 'settings'
  | 'logout'
  | 'orders'
  | 'pos'
  | 'reports'
  | 'expenses'
  | 'branch'
  | 'users'
  | 'recipes'
  | 'printer';
export function NavigationIcon({ name }: { name: IconName }) {
  const paths: Record<IconName, React.ReactNode> = {
    logo: (
      <>
        <path d="M7 14v-2a4 4 0 1 1 1-7 5 5 0 0 1 8 0 4 4 0 1 1 1 7v2M7 14h10v5H7z" />
        <path d="M10 16h4" />
      </>
    ),
    inventory: (
      <>
        <path d="m3 7 9-4 9 4v10l-9 4-9-4z" />
        <path d="m3 7 9 4 9-4M12 11v10M8 5l9 4" />
      </>
    ),
    settings: (
      <>
        <path d="m10 3-.6 2.2-2 .9-2-1.1-2 3.5 1.7 1.6v2.4l-1.7 1.6 2 3.5 2-1.1 2 .9L10 21h4l.6-2.6 2-.9 2 1.1 2-3.5-1.7-1.6v-2.4l1.7-1.6-2-3.5-2 1.1-2-.9L14 3z" />
        <circle cx="12" cy="12" r="3" />
      </>
    ),
    logout: (
      <>
        <path d="M10 17l5-5-5-5M15 12H3M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6" />
      </>
    ),
    orders: (
      <>
        <path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6" />
      </>
    ),
    pos: (
      <>
        <rect x="3" y="4" width="18" height="13" rx="2" />
        <path d="M8 21h8M12 17v4M7 8h5M7 11h3" />
      </>
    ),
    reports: (
      <>
        <path d="M4 20h16M6 16v-4M12 16V7M18 16V3" />
      </>
    ),
    expenses: (
      <>
        <path d="M5 3h14v18l-3-2-4 2-4-2-3 2zM8 8h8M8 12h8M8 16h4" />
      </>
    ),
    branch: (
      <>
        <path d="M3 21h18M5 21V9l7-6 7 6v12M9 21v-6h6v6" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3" />
        <path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M18 14a5 5 0 0 1 3 5v1" />
      </>
    ),
    recipes: (
      <>
        <path d="M7 14v-2a4 4 0 1 1 1-7 5 5 0 0 1 8 0 4 4 0 1 1 1 7v2M7 14h10v5H7z" />
      </>
    ),
    printer: (
      <>
        <path d="M6 9V3h12v6M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v7H6zM18 12h.01" />
      </>
    ),
  };
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
