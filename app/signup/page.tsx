'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ALLERGENS, CITIES, DIETS, setToken } from '../_client/api';

export default function SignupPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [city, setCity] = useState<string>(CITIES[0]);
  const [diet, setDiet] = useState<string>(DIETS[0]);
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState('');
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function toggleAllergen(value: string) {
    setAllergens((prev) => (prev.includes(value) ? prev.filter((a) => a !== value) : [...prev, value]));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const budgetValue = budget.trim() === '' ? null : Number(budget);
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          profile: {
            city,
            diet,
            allergens,
            budget: budgetValue != null && Number.isFinite(budgetValue) ? budgetValue : null,
            address: address.trim() || null,
          },
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: string; message?: string };
      if (!res.ok || !data.token) {
        setError(data.message ?? 'Sign up failed.');
        return;
      }
      setToken(data.token);
      router.push('/chat');
    } catch {
      setError('Sign up failed. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <div className="card">
        <h1>Sign up</h1>
        <form onSubmit={onSubmit}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />

          <label htmlFor="password">Password (8+ characters)</label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            minLength={8}
            required
          />

          <label htmlFor="city">City</label>
          <select id="city" value={city} onChange={(e) => setCity(e.target.value)}>
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <label htmlFor="address">Delivery address (optional)</label>
          <input
            id="address"
            type="text"
            maxLength={200}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="House, street, area"
          />

          <label htmlFor="diet">Diet</label>
          <select id="diet" value={diet} onChange={(e) => setDiet(e.target.value)}>
            {DIETS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>

          <label>Allergens</label>
          <div className="checks">
            {ALLERGENS.map((a) => (
              <label key={a}>
                <input type="checkbox" checked={allergens.includes(a)} onChange={() => toggleAllergen(a)} />
                {a}
              </label>
            ))}
          </div>

          <label htmlFor="budget">Default budget (₹, optional)</label>
          <input
            id="budget"
            type="number"
            min={1}
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
          />

          <div className="row" style={{ marginTop: 16 }}>
            <button type="submit" disabled={busy}>
              {busy ? 'Creating account...' : 'Create account'}
            </button>
            <Link href="/login">I already have an account</Link>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
        </form>
      </div>
    </main>
  );
}
