import React from 'react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@tauri-apps/api/core';
import {
  refreshGrantWhenOnline,
  installDesktopSessionRefresh,
  signIn,
  signOut,
  ApiUnavailableError,
  type CachedAuth,
} from './auth';
import { PosApp } from './pos/PosApp';
import './style.css';

function App() {
  const [desktopRuntime, setDesktopRuntime] = React.useState(() => isTauri());
  const [message, setMessage] = React.useState('Sign in through the ERP API.');
  const [cached, setCached] = React.useState<CachedAuth | null>(null);
  const sessionRef = React.useRef<CachedAuth | null>(null);
  const signedIn = !!cached;
  function updateSession(session: CachedAuth | null) {
    sessionRef.current = session;
    setCached(session);
  }
  React.useEffect(() => {
    if (!signedIn) return;
    return installDesktopSessionRefresh(
      () => sessionRef.current,
      (session) => {
        updateSession(session);
        if (!session) setMessage('Your session expired. Sign in again.');
      },
    );
  }, [signedIn]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    if (!isTauri()) {
      setDesktopRuntime(false);
      setMessage('Run the native desktop app to use the local restaurant POS.');
      return;
    }
    setDesktopRuntime(true);
  }, []);
  React.useEffect(() => {
    const reconnect = () => {
      if (cached) {
        void refreshGrantWhenOnline(cached)
          .then((updated) => {
            if (sessionRef.current?.accessToken !== cached.accessToken) return;
            if (!updated) {
              updateSession(null);
              setMessage('The API revoked this account or device. Sign in again.');
            } else {
              updateSession(updated);
              setMessage('Connection restored. POS authorization refreshed.');
            }
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [cached]);
  React.useEffect(() => {
    if (!cached) return;
    const timer = window.setInterval(() => {
      if (!navigator.onLine) return;
      void refreshGrantWhenOnline(cached)
        .then((updated) => {
          if (sessionRef.current?.accessToken !== cached.accessToken) return;
          if (updated) updateSession(updated);
          else {
            updateSession(null);
            setMessage('Your session expired. Sign in again.');
          }
        })
        .catch(() => undefined);
    }, 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [cached]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const fields = new FormData(event.currentTarget);
    const credentials = {
      organizationCode: String(fields.get('organizationCode')),
      identifier: String(fields.get('identifier')),
      password: String(fields.get('password')),
    };
    try {
      if (!navigator.onLine) throw new ApiUnavailableError();
      const saved = await signIn(credentials);
      updateSession(saved);
      setMessage('Signed in through the ERP API.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    if (cached) await signOut(cached);
    updateSession(null);
    setMessage('Signed out.');
  }

  if (!desktopRuntime)
    return (
      <main className="login-shell">
        <section className="login-panel">
          <div className="brand-mark">R</div>
          <p className="eyebrow">RESTAURANT POS</p>
          <h1>Open the desktop app</h1>
          <p className="muted">
            POS sign-in uses this computer’s local SQLite database and is available in the Tauri
            desktop window, not in a browser tab.
          </p>
        </section>
      </main>
    );

  if (cached)
    return (
      <PosApp
        grant={cached.grant}
        csrfToken={cached.csrfToken}
        accessToken={cached.accessToken}
        onLogout={() => void logout()}
      />
    );

  return (
    <main className="login-shell">
      <section className="login-panel">
        <div className="brand-mark">R</div>
        <p className="eyebrow">RESTAURANT POS</p>
        <h1>Welcome back</h1>
        <p className="muted">{message}</p>
        <form className="login-form" onSubmit={submit}>
          <label>
            Organization code
            <input name="organizationCode" required autoComplete="organization" />
          </label>
          <label>
            Username or email
            <input name="identifier" required autoComplete="username" />
          </label>
          <label>
            Password
            <input name="password" type="password" required autoComplete="current-password" />
          </label>
          {error && (
            <p role="alert" className="error-banner">
              {error}
            </p>
          )}
          <button className="button button-primary button-wide" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in to POS'}
          </button>
        </form>
        <p className="login-footnote">
          <span className={navigator.onLine ? 'status-dot online' : 'status-dot offline'} />
          {navigator.onLine ? 'API connection available' : 'Connect to the ERP API to sign in'}
        </p>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
