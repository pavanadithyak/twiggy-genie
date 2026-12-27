'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { setToken } from '../_client/api';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [emailNotFound, setEmailNotFound] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setEmailNotFound(false);
    setBusy(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: string; code?: string; message?: string };
      if (!res.ok || !data.token) {
        setEmailNotFound(data.code === 'EMAIL_NOT_FOUND');
        setError(data.message ?? 'Login failed.');
        return;
      }
      setToken(data.token);
      router.push('/chat');
    } catch {
      setError('Login failed. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <div className="card">
        <h1>Log in</h1>
        <form onSubmit={onSubmit}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <div className="row" style={{ marginTop: 16 }}>
            <button type="submit" disabled={busy}>
              {busy ? 'Logging in...' : 'Log in'}
            </button>
            <Link href="/signup">Create an account</Link>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
              {emailNotFound && (
                <>
                  {' '}
                  <Link href="/signup">Create an account</Link>
                </>
              )}
            </p>
          )}
        </form>
      </div>
    </main>
  );
}
