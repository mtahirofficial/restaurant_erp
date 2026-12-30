'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { resolveApiBaseUrl } from '../api-base';
import { AuthBrand } from '../auth-brand';
const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
export default function ResetPasswordPage() {
  const [message, setMessage] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`${api}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: form.get('token'),
          newPassword: form.get('password'),
        }),
      });
      setMessage(
        response.ok
          ? 'Password changed. All sessions were signed out.'
          : ((await response.json()).error?.message ?? 'Reset could not be completed.'),
      );
    } catch {
      setMessage('Could not connect to the API.');
    }
  }
  return (
    <main className="auth-shell">
      <form className="auth-card" onSubmit={submit}>
        <AuthBrand />
        <p className="eyebrow">ACCOUNT RECOVERY</p>
        <h1>Choose a new password</h1>
        <label>
          One-time reset token
          <input name="token" required autoComplete="off" />
        </label>
        <label>
          New password
          <input
            name="password"
            type="password"
            required
            minLength={12}
            autoComplete="new-password"
          />
        </label>
        <button>Update password</button>
        {message && <p role="status">{message}</p>}
        <Link href="/login">Back to sign in</Link>
      </form>
    </main>
  );
}
