import { CITY_CENTRES } from '../config';
import { getPool, withTransaction } from '../db';
import type { Profile } from '../policy';
import type { ProfileInput } from '../schemas';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export type StoredProfile = {
  city: string;
  lat: number;
  lng: number;
  diet: Profile['diet'];
  allergens: string[];
  budget: number | null;
  // Delivery address used in previews: the saved text address, or the city fallback.
  address: string;
  // Raw saved text address, or null when not set.
  address_text: string | null;
};

export type ProfileView = StoredProfile & {
  updated_at: string;
};

export function profileAddress(city: string, lat: number, lng: number): string {
  return `${city} (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
}

function cleanAddress(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  return text.length > 0 ? text : null;
}

export function toPolicyProfile(profile: StoredProfile): Profile {
  return {
    diet: profile.diet,
    allergens: profile.allergens,
    budget: profile.budget,
    city: profile.city,
  };
}

type ProfileRow = {
  city: string;
  lat: number;
  lng: number;
  diet: Profile['diet'];
  allergens: string[] | null;
  budget: number | null;
  address?: string | null;
  updated_at?: Date | string;
};

function mapRow(row: ProfileRow): StoredProfile {
  const lat = Number(row.lat);
  const lng = Number(row.lng);
  const addressText = cleanAddress(row.address);
  return {
    city: row.city,
    lat,
    lng,
    diet: row.diet,
    allergens: row.allergens ?? [],
    budget: row.budget ?? null,
    address: addressText ?? profileAddress(row.city, lat, lng),
    address_text: addressText,
  };
}

export async function loadProfile(userId: string, db: Queryable = getPool()): Promise<StoredProfile | null> {
  const res = await db.query(
    'SELECT city, lat, lng, diet, allergens, budget, address, updated_at FROM profiles WHERE user_id = $1',
    [userId],
  );
  if (!res.rows[0]) return null;
  return mapRow(res.rows[0] as ProfileRow);
}

export async function getProfile(userId: string, db: Queryable = getPool()): Promise<ProfileView | null> {
  const res = await db.query(
    'SELECT city, lat, lng, diet, allergens, budget, address, updated_at FROM profiles WHERE user_id = $1',
    [userId],
  );
  if (!res.rows[0]) return null;
  const row = res.rows[0] as ProfileRow;
  return {
    ...mapRow(row),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
  };
}

function resolvePoint(input: ProfileInput): { lat: number; lng: number } {
  if (input.lat !== undefined && input.lng !== undefined) return { lat: input.lat, lng: input.lng };
  const centre = CITY_CENTRES[input.city as keyof typeof CITY_CENTRES];
  return { lat: centre.lat, lng: centre.lng };
}

// Profile changes invalidate all unused confirmations and bump the cart version.
export async function updateProfile(
  userId: string,
  input: ProfileInput,
  opts: { now?: Date } = {},
): Promise<ProfileView> {
  const now = opts.now ?? new Date();
  const { lat, lng } = resolvePoint(input);
  const updated = await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO profiles (user_id, city, lat, lng, diet, allergens, budget, address, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (user_id) DO UPDATE SET
         city = EXCLUDED.city,
         lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         diet = EXCLUDED.diet,
         allergens = EXCLUDED.allergens,
         budget = EXCLUDED.budget,
         address = EXCLUDED.address,
         updated_at = EXCLUDED.updated_at`,
      [
        userId,
        input.city,
        lat,
        lng,
        input.diet,
        input.allergens ?? [],
        input.budget ?? null,
        cleanAddress(input.address),
        now,
      ],
    );
    // Bumping the cart version invalidates every unused confirmation (stale on place).
    await client.query(
      'UPDATE carts SET version = version + 1, updated_at = $2 WHERE user_id = $1',
      [userId, now],
    );
    return getProfile(userId, client);
  });
  if (!updated) throw new Error('Profile update returned no row');
  return updated;
}

export async function upsertProfileInTx(
  client: PoolClient,
  userId: string,
  input: ProfileInput,
  now: Date,
): Promise<void> {
  const { lat, lng } = resolvePoint(input);
  await client.query(
    `INSERT INTO profiles (user_id, city, lat, lng, diet, allergens, budget, address, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      userId,
      input.city,
      lat,
      lng,
      input.diet,
      input.allergens ?? [],
      input.budget ?? null,
      cleanAddress(input.address),
      now,
    ],
  );
}
