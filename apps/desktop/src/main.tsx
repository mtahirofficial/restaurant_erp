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
        if (!session) {
          setShowPassword(false);
          setMessage('Your session expired. Sign in again.');
        }
      },
    );
  }, [signedIn]);
  const [busy, setBusy] = React.useState(false);
  const submitInFlightRef = React.useRef(false);
  const [error, setError] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const passwordId = React.useId();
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
              setShowPassword(false);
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
            setShowPassword(false);
            setMessage('Your session expired. Sign in again.');
          }
        })
        .catch(() => undefined);
    }, 10 * 60_000);
    return () => window.clearInterval(timer);
  }, [cached]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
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
      setShowPassword(false);
      updateSession(saved);
      setMessage('Signed in through the ERP API.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign in failed.');
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function logout() {
    if (cached) await signOut(cached);
    updateSession(null);
    setShowPassword(false);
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
          <label htmlFor={passwordId}>
            Password
            <span className="password-field">
              <input
                id={passwordId}
                name="password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
              />
              <button
                type="button"
                className="password-toggle"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                aria-controls={passwordId}
                title={showPassword ? 'Hide password' : 'Show password'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setShowPassword((current) => !current)}
              >
                {showPassword ? (
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M10.58 10.58a2 2 0 0 0 2.83 2.83" />
                    <path d="M9.88 5.09A10.94 10.94 0 0 1 12 4.9c5.19 0 9.27 3.47 10.5 7.1a11.77 11.77 0 0 1-3.16 4.78" />
                    <path d="M6.61 6.61A11.77 11.77 0 0 0 1.5 12c1.23 3.63 5.31 7.1 10.5 7.1 1.66 0 3.24-.35 4.65-.97" />
                    <path d="m3 3 18 18" />
                  </svg>
                ) : (
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M1.5 12C2.73 8.37 6.81 4.9 12 4.9s9.27 3.47 10.5 7.1c-1.23 3.63-5.31 7.1-10.5 7.1S2.73 15.63 1.5 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </span>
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
