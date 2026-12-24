'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { AuthBrand } from '../auth-brand';

const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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
      router.replace('/dashboard');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect to the API.');
    } finally {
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
