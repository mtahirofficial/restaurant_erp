'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { resolveApiBaseUrl } from '../api-base';
import { AuthBrand } from '../auth-brand';
const api = resolveApiBaseUrl(process.env.NEXT_PUBLIC_API_URL);
export default function ForgotPasswordPage() {
  const [message, setMessage] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`${api}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationCode: form.get('organizationCode'),
          email: form.get('email'),
        }),
      });
      const body = await response.json();
      setMessage(
        response.ok ? body.message : (body.error?.message ?? 'Request could not be completed.'),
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
        <h1>Reset password</h1>
        <p>We will send a one-time reset token if an active account matches.</p>
        <label>
          Organization code
          <input name="organizationCode" required />
        </label>
        <label>
          Email
          <input name="email" type="email" required autoComplete="email" />
        </label>
        <button>Send reset instructions</button>
        {message && <p role="status">{message}</p>}
        <Link href="/login">Back to sign in</Link>
      </form>
    </main>
  );
}
