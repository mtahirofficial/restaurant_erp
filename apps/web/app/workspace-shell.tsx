'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { NavigationIcon } from '../../../packages/ui/src/NavigationIcon';
import { visibleDestinations } from './workspace-navigation';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
type Profile = {
  name: string;
  organizationCode?: string;
  roles: string[];
  permissions: string[];
  branches: { id: string; name: string }[];
};

function csrf() {
  return decodeURIComponent(
    document.cookie
      .split('; ')
      .find((value) => value.startsWith('csrf_token='))
      ?.split('=')
      .slice(1)
      .join('=') ?? '',
  );
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const workspace = path === '/dashboard' || path === '/reports' || path.startsWith('/areas/');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [restaurantName, setRestaurantName] = useState('');
  const [clock, setClock] = useState<Date | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!workspace) {
      setProfile(null);
      setRestaurantName('');
      return;
    }
    let live = true;
    const loadHeader = () => {
      void fetch(`${api}/api/auth/me`, { credentials: 'include' })
        .then(async (response) => {
          if (!response.ok) return;
          const result = await response.json();
          if (live) setProfile(result.user as Profile);
        })
        .catch(() => {});
      void fetch(`${api}/api/management/branding`, { credentials: 'include' })
        .then(async (response) => {
          if (!response.ok) return;
          const result = await response.json();
          if (live && result.restaurantName) setRestaurantName(String(result.restaurantName));
        })
        .catch(() => {});
    };
    loadHeader();
    window.addEventListener('workspace-session-ready', loadHeader);
    const update = () => setClock(new Date());
    update();
    const timer = window.setInterval(update, 15000);
    return () => {
      live = false;
      window.removeEventListener('workspace-session-ready', loadHeader);
      window.clearInterval(timer);
    };
  }, [workspace]);

  async function logout() {
    setError('');
    try {
      const response = await fetch(`${api}/api/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-csrf-token': csrf() },
      });
      if (!response.ok) throw new Error('Could not sign out. Please retry.');
      setProfile(null);
      router.replace('/login');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not sign out.');
    }
  }

  if (!workspace) return <>{children}</>;
  const links = profile
    ? visibleDestinations(profile.permissions).filter((link) => link.header)
    : [];
  const branch =
    profile?.branches.length === 1
      ? profile.branches[0]?.name
      : profile?.branches.length
        ? `${profile.branches.length} branches`
        : 'Administration';

  return (
    <div className="web-workspace">
      <header className="web-topbar">
        <Link className="web-brand" href="/dashboard" title="Workspace home">
          <span className="web-brand-logo">
            <NavigationIcon name="logo" />
          </span>
          <strong>
            {restaurantName || profile?.organizationCode?.toUpperCase() || 'Restaurant ERP'}
          </strong>
        </Link>
        {profile && <span className="web-branch">{branch}</span>}
        <div className="web-spacer" />
        <nav className="web-nav" aria-label="Workspace navigation">
          {links.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="web-icon-button"
              title={link.label}
              aria-label={link.label}
              aria-current={path === link.href ? 'page' : undefined}
            >
              <NavigationIcon name={link.icon} />
            </Link>
          ))}
        </nav>
        {clock && (
          <div className="web-clock">
            <strong>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</strong>
            <small>
              {clock.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}
            </small>
          </div>
        )}
        {profile && (
          <>
            <div className="web-user">
              <strong>{profile.name}</strong>
              <small>{profile.roles.join(', ')}</small>
            </div>
            <button
              className="web-icon-button"
              title="Sign out"
              aria-label="Sign out"
              onClick={() => void logout()}
            >
              <NavigationIcon name="logout" />
            </button>
          </>
        )}
      </header>
      {error && (
        <p className="web-alert" role="alert">
          {error}
        </p>
      )}
      <div className="web-content">{children}</div>
    </div>
  );
}
