'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { NavigationIcon } from '../../../../packages/ui/src/NavigationIcon';
import { buildLoginUrl, currentReturnPath } from '../auth-redirect';
import { fetchCurrentSession } from '../workspace-data';
import { visibleDestinations } from '../workspace-navigation';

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
    let live = true;
    const load = async (force = false) => {
      const session = await fetchCurrentSession({ force });
      if (!live) return;
      if (session.status !== 'authenticated') {
        router.replace(buildLoginUrl(currentReturnPath(), session.reason));
        return;
      }
      setUser(session.user as User);
      setError('');
      window.dispatchEvent(new Event('workspace-session-ready'));
    };
    void load(false).catch(() => {
      if (live) setError('Could not reach the API.');
    });
    const onSynced = () => {
      void load(true).catch(() => undefined);
    };
    window.addEventListener('workspace-sync-updated', onSynced);
    return () => {
      live = false;
      window.removeEventListener('workspace-sync-updated', onSynced);
    };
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
