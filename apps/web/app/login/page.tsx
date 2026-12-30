'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { resolveApiBaseUrl } from '../api-base';
import { AuthBrand } from '../auth-brand';
import { safeReturnPath } from '../auth-redirect';
import { clearSessionCache, setCsrfToken } from '../workspace-data';

const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const submitInFlightRef = useRef(false);
  const passwordId = useId();
  const [nextPath, setNextPath] = useState('/dashboard');
  const [sessionExpired, setSessionExpired] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setNextPath(safeReturnPath(params.get('next')));
    setSessionExpired(params.get('reason') === 'expired');
  }, []);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    setBusy(true);
    setError('');
    const fields = new FormData(event.currentTarget);
    try {
      const response = await fetch(`${api}/api/auth/login`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationCode: fields.get('organizationCode'),
          identifier: fields.get('identifier'),
          password: fields.get('password'),
          branchCode: fields.get('branchCode') || undefined,
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(
          data?.error?.message ?? 'Sign in failed. Check your details and try again.',
        );
      }
      const data = await response.json().catch(() => null);
      setCsrfToken(data?.session?.csrfToken);
      setShowPassword(false);
      clearSessionCache();
      router.replace(nextPath);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect to the API.');
    } finally {
      submitInFlightRef.current = false;
      setBusy(false);
    }
  }
  return (
    <main className="auth-shell">
      <form className="auth-card" onSubmit={login}>
        <AuthBrand />
        <p className="eyebrow">RESTAURANT ERP</p>
        <h1>Welcome back</h1>
        <p>Sign in to your restaurant workspace.</p>
        {sessionExpired && (
          <p className="web-pos-notice" role="status">
            Your session has expired. Please sign in again.
          </p>
        )}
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
        <label>
          Branch code{' '}
          <span>(leave blank for Owner; branch-scoped users enter their assigned code)</span>
          <input name="branchCode" autoComplete="off" placeholder="e.g. MAIN" />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        <p>
          <Link href="/forgot-password">Forgot password?</Link>
        </p>
      </form>
    </main>
  );
}
