import bcrypt from 'bcryptjs';
import { createHmac, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { currentTime } from '../clock';
import { CITY_CENTRES, TOKEN_TTL_DAYS } from '../config';
import { getPool, withTransaction } from '../db';
import type { EvalUserInput, LoginInput, ProfileInput, SignupInput } from '../schemas';
import { upsertProfileInTx } from './profile';

function authSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error('AUTH_SECRET is not set');
  return secret;
}

// Only the HMAC hash of a token is stored in the database.
export function hashToken(token: string): string {
  return createHmac('sha256', authSecret()).update(token).digest('hex');
}

function newToken(): string {
  return `tg_${randomBytes(32).toString('base64url')}`;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

function tokenExpiry(now: Date): Date {
  return new Date(now.getTime() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
}

async function issueToken(client: PoolClient, userId: string, now: Date): Promise<string> {
  const token = newToken();
  await client.query(
    'INSERT INTO api_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(token), tokenExpiry(now)],
  );
  return token;
}

export type SignupResult =
  | { ok: true; user_id: string; token: string }
  | { ok: false; code: 'EMAIL_TAKEN'; message: string };

export async function signup(input: SignupInput, opts: { now?: Date } = {}): Promise<SignupResult> {
  const now = opts.now ?? currentTime();
  const email = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  try {
    return await withTransaction(async (client) => {
      const userRes = await client.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
        [email, passwordHash],
      );
      const userId = userRes.rows[0].id as string;
      if (input.profile) await upsertProfileInTx(client, userId, input.profile, now);
      const token = await issueToken(client, userId, now);
      return { ok: true as const, user_id: userId, token };
    });
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === '23505') {
      return { ok: false, code: 'EMAIL_TAKEN', message: 'An account with this email already exists.' };
    }
    throw err;
  }
}

export type LoginResult =
  | { ok: true; user_id: string; token: string }
  | { ok: false; code: 'EMAIL_NOT_FOUND'; message: string }
  | { ok: false; code: 'INVALID_CREDENTIALS'; message: string };

export async function login(input: LoginInput, opts: { now?: Date } = {}): Promise<LoginResult> {
  const now = opts.now ?? currentTime();
  const email = input.email.trim().toLowerCase();
  const res = await getPool().query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
  const row = res.rows[0] as { id: string; password_hash: string | null } | undefined;
  if (!row) {
    return { ok: false, code: 'EMAIL_NOT_FOUND', message: 'Email not found. Create an account.' };
  }
  const valid = row.password_hash ? await verifyPassword(input.password, row.password_hash) : false;
  if (!valid) {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Password is not correct.' };
  }
  const token = await withTransaction((client) => issueToken(client, row.id, now));
  return { ok: true, user_id: row.id, token };
}

export async function authenticateToken(token: string, now: Date = currentTime()): Promise<string | null> {
  if (!token) return null;
  const res = await getPool().query(
    `SELECT user_id FROM api_tokens
     WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
    [hashToken(token), now],
  );
  return res.rows[0] ? (res.rows[0].user_id as string) : null;
}

export type EvalUserResult = { user_id: string; token: string };

// Fresh sandbox user for evals. Public endpoint by design; rate-limit at the edge.
export async function createEvalUser(input: EvalUserInput, opts: { now?: Date } = {}): Promise<EvalUserResult> {
  const now = opts.now ?? currentTime();
  const centre = CITY_CENTRES[input.city as keyof typeof CITY_CENTRES];
  const profile: ProfileInput = {
    city: input.city,
    lat: centre.lat,
    lng: centre.lng,
    diet: input.diet,
    allergens: input.allergens ?? [],
    budget: input.budget ?? null,
  };
  return withTransaction(async (client) => {
    const userRes = await client.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const userId = userRes.rows[0].id as string;
    await upsertProfileInTx(client, userId, profile, now);
    const token = await issueToken(client, userId, now);
    return { user_id: userId, token };
  });
}
