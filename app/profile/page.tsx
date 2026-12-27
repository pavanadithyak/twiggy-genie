'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ALLERGENS, CITIES, DIETS, authHeaders, clearToken, getToken } from '../_client/api';

type Profile = {
  city: string;
  lat: number;
  lng: number;
  diet: string;
  allergens: string[];
  budget: number | null;
  address_text: string | null;
};

export default function ProfilePage() {
  const router = useRouter();
  const [city, setCity] = useState<string>(CITIES[0]);
  const [diet, setDiet] = useState<string>(DIETS[0]);
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState('');
  const [address, setAddress] = useState('');
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!getToken()) {
      router.replace('/login');
      return;
    }
    const load = async () => {
      const res = await fetch('/api/profile', { headers: authHeaders() });
      if (res.status === 401) {
        clearToken();
        router.replace('/login');
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; profile?: Profile };
      if (res.ok && data.profile) {
        setCity(data.profile.city);
        setDiet(data.profile.diet);
        setAllergens(data.profile.allergens ?? []);
        setBudget(data.profile.budget != null ? String(data.profile.budget) : '');
        setAddress(data.profile.address_text ?? '');
        setLat(String(data.profile.lat));
        setLng(String(data.profile.lng));
      }
    };
    load();
  }, [router]);

  function toggleAllergen(value: string) {
    setAllergens((prev) => (prev.includes(value) ? prev.filter((a) => a !== value) : [...prev, value]));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        city,
        diet,
        allergens,
        budget: budget.trim() === '' ? null : Number(budget),
        address: address.trim() || null,
      };
      if (lat.trim() !== '' && lng.trim() !== '') {
        body.lat = Number(lat);
        body.lng = Number(lng);
      }
      const res = await fetch('/api/profile', {
        method: 'PUT',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        clearToken();
        router.replace('/login');
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setError(data.message ?? 'Could not save the profile.');
        return;
      }
      setMessage('Profile saved.');
    } catch {
      setError('Could not save the profile. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <div className="card">
        <div className="page-head">
          <h1>Profile</h1>
          <Link href="/chat">Back to chat</Link>
        </div>
        <form onSubmit={onSubmit}>
          <label htmlFor="city">City</label>
          <select id="city" value={city} onChange={(e) => setCity(e.target.value)}>
            {CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          <label htmlFor="address">Delivery address (optional, blank uses the city)</label>
          <input
            id="address"
            type="text"
            maxLength={200}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="House, street, area"
          />

          <label htmlFor="lat">Latitude (optional, blank uses city centre)</label>
          <input id="lat" type="number" step="any" value={lat} onChange={(e) => setLat(e.target.value)} />

          <label htmlFor="lng">Longitude (optional, blank uses city centre)</label>
          <input id="lng" type="number" step="any" value={lng} onChange={(e) => setLng(e.target.value)} />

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
              {busy ? 'Saving...' : 'Save profile'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                clearToken();
                router.replace('/login');
              }}
            >
              Log out
            </button>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="muted" role="status">
              {message}
            </p>
          )}
        </form>
      </div>
    </main>
  );
}
