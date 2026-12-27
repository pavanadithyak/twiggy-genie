import { afterAll, describe, expect, it } from 'vitest';
import { CITY_CENTRES } from '../lib/config';
import { closePool, getPool } from '../lib/db';
import { authenticateToken, createEvalUser, hashToken, login, signup } from '../lib/services/auth';
import { getProfile } from '../lib/services/profile';

const FIXED = new Date('2026-01-01T14:30:00Z');
const userIds: string[] = [];

function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`Expected ok result, got: ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

afterAll(async () => {
  if (userIds.length > 0) {
    await getPool().query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  }
  await closePool();
});

describe('auth service', () => {
  it('signup hashes the password, stores only a token hash and creates the profile', async () => {
    const email = `signup-${Date.now()}-${Math.random()}@example.com`;
    const res = mustOk(
      await signup(
        {
          email,
          password: 'password123',
          profile: {
            city: 'Bengaluru',
            lat: CITY_CENTRES.Bengaluru.lat,
            lng: CITY_CENTRES.Bengaluru.lng,
            diet: 'veg',
            allergens: ['peanut'],
            budget: 500,
          },
        },
        { now: FIXED },
      ),
    );
    userIds.push(res.user_id);
    expect(res.token).toMatch(/^tg_/);
    expect(await authenticateToken(res.token, FIXED)).toBe(res.user_id);

    const user = await getPool().query('SELECT email, password_hash FROM users WHERE id = $1', [res.user_id]);
    expect(user.rows[0].email).toBe(email);
    expect(user.rows[0].password_hash).not.toContain('password123');
    expect(String(user.rows[0].password_hash).startsWith('$2')).toBe(true);

    const tokens = await getPool().query('SELECT token_hash FROM api_tokens WHERE user_id = $1', [res.user_id]);
    expect(tokens.rows[0].token_hash).not.toBe(res.token);
    expect(tokens.rows[0].token_hash).toBe(hashToken(res.token));

    const profile = await getProfile(res.user_id);
    expect(profile?.city).toBe('Bengaluru');
    expect(profile?.diet).toBe('veg');
    expect(profile?.budget).toBe(500);
    expect(profile?.address).toContain('Bengaluru');
  });

  it('rejects a duplicate email', async () => {
    const email = `dup-${Date.now()}-${Math.random()}@example.com`;
    const first = mustOk(await signup({ email, password: 'password123' }, { now: FIXED }));
    userIds.push(first.user_id);
    const second = await signup({ email, password: 'password456' }, { now: FIXED });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('EMAIL_TAKEN');
  });

  it('login checks the password and returns a working token', async () => {
    const email = `login-${Date.now()}-${Math.random()}@example.com`;
    const created = mustOk(await signup({ email, password: 'correct-password' }, { now: FIXED }));
    userIds.push(created.user_id);

    const wrong = await login({ email, password: 'wrong-password' }, { now: FIXED });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.code).toBe('INVALID_CREDENTIALS');
      expect(wrong.message).toBe('Password is not correct.');
    }

    const good = mustOk(await login({ email, password: 'correct-password' }, { now: FIXED }));
    expect(good.user_id).toBe(created.user_id);
    expect(await authenticateToken(good.token, FIXED)).toBe(created.user_id);
  });

  it('login returns EMAIL_NOT_FOUND for an unregistered email', async () => {
    const email = `missing-${Date.now()}-${Math.random()}@example.com`;
    const res = await login({ email, password: 'any-password' }, { now: FIXED });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('EMAIL_NOT_FOUND');
      expect(res.message).toBe('Email not found. Create an account.');
    }
  });

  it('eval user gets a token, city-centre profile and no password', async () => {
    const evalUser = await createEvalUser(
      { diet: 'jain', allergens: ['gluten'], city: 'Pune', budget: 400 },
      { now: FIXED },
    );
    userIds.push(evalUser.user_id);
    expect(await authenticateToken(evalUser.token, FIXED)).toBe(evalUser.user_id);

    const profile = await getProfile(evalUser.user_id);
    expect(profile?.city).toBe('Pune');
    expect(profile?.lat).toBe(CITY_CENTRES.Pune.lat);
    expect(profile?.lng).toBe(CITY_CENTRES.Pune.lng);
    expect(profile?.diet).toBe('jain');
    expect(profile?.allergens).toEqual(['gluten']);
    expect(profile?.budget).toBe(400);

    const user = await getPool().query('SELECT email, password_hash FROM users WHERE id = $1', [evalUser.user_id]);
    expect(user.rows[0].email).toBeNull();
    expect(user.rows[0].password_hash).toBeNull();
  });

  it('rejects an unknown or expired token', async () => {
    expect(await authenticateToken('tg_not-a-real-token', FIXED)).toBeNull();
    const evalUser = await createEvalUser({ diet: 'veg', allergens: [], city: 'Delhi' }, { now: FIXED });
    userIds.push(evalUser.user_id);
    const afterExpiry = new Date(FIXED.getTime() + 31 * 24 * 60 * 60 * 1000);
    expect(await authenticateToken(evalUser.token, afterExpiry)).toBeNull();
  });
});
