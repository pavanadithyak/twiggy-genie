import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as evalTokenPOST } from '../app/api/eval/token/route';
import { closePool, getPool } from '../lib/db';
import { checkRateLimit, resetRateLimits } from '../lib/rate-limit';
import { hashToken } from '../lib/services/auth';

const createdTokens: string[] = [];

function evalRequest(ip: string): Request {
  return new Request('http://localhost/api/eval/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
  });
}

beforeEach(() => {
  resetRateLimits();
});

afterEach(() => {
  delete process.env.EVAL_TOKEN_RATE_LIMIT;
  delete process.env.EVAL_TOKEN_RATE_WINDOW_SECONDS;
});

afterAll(async () => {
  if (createdTokens.length > 0) {
    const hashes = createdTokens.map(hashToken);
    await getPool().query(
      'DELETE FROM users WHERE id IN (SELECT user_id FROM api_tokens WHERE token_hash = ANY($1::text[]))',
      [hashes],
    );
  }
  await closePool();
});

describe('rate limiter', () => {
  it('allows calls up to the limit, blocks after it, and resets on the next window', () => {
    const t0 = 1_000_000;
    expect(checkRateLimit('a', 3, 60_000, t0).allowed).toBe(true);
    expect(checkRateLimit('a', 3, 60_000, t0 + 1).allowed).toBe(true);
    expect(checkRateLimit('a', 3, 60_000, t0 + 2).allowed).toBe(true);

    const blocked = checkRateLimit('a', 3, 60_000, t0 + 3);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // A different key is not limited.
    expect(checkRateLimit('b', 3, 60_000, t0 + 3).allowed).toBe(true);
    // The window resets.
    expect(checkRateLimit('a', 3, 60_000, t0 + 60_001).allowed).toBe(true);
  });

  it('does not break repeated calls under the default route limit', () => {
    for (let i = 0; i < 10; i++) {
      expect(checkRateLimit('eval-token:repeated', 120, 60_000, 10_000 + i).allowed).toBe(true);
    }
  });
});

describe('POST /api/eval/token', () => {
  it('creates a token, then returns 429 with Retry-After when the limit is reached', async () => {
    process.env.EVAL_TOKEN_RATE_LIMIT = '1';
    process.env.EVAL_TOKEN_RATE_WINDOW_SECONDS = '60';

    const first = await evalTokenPOST(evalRequest('10.0.0.77'));
    expect(first.status).toBe(201);
    const body = (await first.json()) as { token: string };
    expect(body.token.startsWith('tg_')).toBe(true);
    createdTokens.push(body.token);

    const second = await evalTokenPOST(evalRequest('10.0.0.77'));
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
    const err = (await second.json()) as { ok: boolean; code: string; message: string };
    expect(err.ok).toBe(false);
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.message).toMatch(/too many/i);
  });
});
