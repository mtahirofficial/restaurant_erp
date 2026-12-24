'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { NavigationIcon } from '../../../../packages/ui/src/NavigationIcon';
import { visibleDestinations } from '../workspace-navigation';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
type User = {
  name: string;
  email: string;
  roles: string[];
  permissions: string[];
  branches: { id: string; name: string }[];
};
export default function DashboardPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void (async () => {
      const csrf = () =>
        decodeURIComponent(
          document.cookie
            .split('; ')
            .find((part) => part.startsWith('csrf_token='))
            ?.split('=')
            .slice(1)
            .join('=') ?? '',
        );
      let response = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
      if (response.status === 401) {
        const token = csrf();
        if (token) {
          await fetch(`${api}/api/auth/refresh`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'x-csrf-token': token },
          });
          response = await fetch(`${api}/api/auth/me`, { credentials: 'include' });
        }
      }
      if (!response.ok) {
        router.replace('/login');
        return;
      }
      const data = await response.json();
      setUser(data.user);
      window.dispatchEvent(new Event('workspace-session-ready'));
    })().catch(() => setError('Could not reach the API.'));
  }, [router]);
  if (error)
    return (
      <main className="dashboard">
        <p role="alert">{error}</p>
        <button onClick={() => location.reload()}>Retry</button>
      </main>
    );
  if (!user)
    return (
      <main className="dashboard">
        <p>Checking your session…</p>
      </main>
    );
  const links = visibleDestinations(user.permissions);
  return (
    <main className="dashboard">
      <header>
        <div>
          <h1>Welcome, {user.name}</h1>
          <p>{user.roles.join(', ') || 'Workspace'}</p>
        </div>
      </header>
      <section>
        <h2>Available areas</h2>
        <nav className="area-list">
          {links.map(({ label, href, icon }) => (
            <Link className="area-card" href={href} key={label}>
              <NavigationIcon name={icon} />
              {label}
            </Link>
          ))}
        </nav>
      </section>
      <section>
        <h2>Your branches</h2>
        <div className="branch-list">
          {user.branches.map((branch) => (
            <span className="branch-tag" key={branch.id}>
              {branch.name}
            </span>
          ))}
        </div>
      </section>
    </main>
  );
}
