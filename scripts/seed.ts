import 'dotenv/config';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

const DATA_DIR = join(process.cwd(), 'data/1797832421911-twiggy_genie_v1/twiggy_genie_v1');
const CHUNK = 250;

type Restaurant = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type Dish = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

function load<T>(file: string): T[] {
  return JSON.parse(readFileSync(join(DATA_DIR, file), 'utf8')) as T[];
}

async function counts(pool: Pool) {
  const r = await pool.query('SELECT count(*)::int AS n FROM restaurants');
  const d = await pool.query('SELECT count(*)::int AS n FROM dishes');
  return { restaurants: r.rows[0].n as number, dishes: d.rows[0].n as number };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  if (!existsSync(DATA_DIR)) throw new Error(`Data dir not found: ${DATA_DIR}`);

  const restaurants = load<Restaurant>('restaurants.json');
  const dishes = load<Dish>('dishes.json');
  if (restaurants.length !== 120) throw new Error(`Expected 120 restaurants, got ${restaurants.length}`);
  if (dishes.length !== 3000) throw new Error(`Expected 3000 dishes, got ${dishes.length}`);

  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 15000, statement_timeout: 30000 });
  try {
    console.log('Before:', await counts(pool));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      for (let i = 0; i < restaurants.length; i += CHUNK) {
        const chunk = restaurants.slice(i, i + CHUNK);
        const params: unknown[] = [];
        const rows = chunk.map((r) => {
          const b = params.length;
          params.push(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band);
          return `(${Array.from({ length: 11 }, (_, k) => `$${b + k + 1}`).join(', ')})`;
        });
        await client.query(
          `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
           VALUES ${rows.join(', ')}
           ON CONFLICT (id) DO NOTHING`,
          params,
        );
      }

      for (let i = 0; i < dishes.length; i += CHUNK) {
        const chunk = dishes.slice(i, i + CHUNK);
        const params: unknown[] = [];
        const rows = chunk.map((d) => {
          const b = params.length;
          params.push(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating);
          return `(${Array.from({ length: 10 }, (_, k) => `$${b + k + 1}`).join(', ')})`;
        });
        await client.query(
          `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
           VALUES ${rows.join(', ')}
           ON CONFLICT (id) DO NOTHING`,
          params,
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    console.log('After:', await counts(pool));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
