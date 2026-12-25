import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = readFileSync(join(process.cwd(), 'db/schema.sql'), 'utf8');
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query(sql);
    console.log('Schema applied.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
