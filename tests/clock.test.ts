import { afterEach, describe, expect, it } from 'vitest';
import { currentTime } from '../lib/clock';

const saved = {
  VERCEL: process.env.VERCEL,
  TWIGGY_FIXED_NOW: process.env.TWIGGY_FIXED_NOW,
};

afterEach(() => {
  if (saved.VERCEL === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = saved.VERCEL;
  if (saved.TWIGGY_FIXED_NOW === undefined) delete process.env.TWIGGY_FIXED_NOW;
  else process.env.TWIGGY_FIXED_NOW = saved.TWIGGY_FIXED_NOW;
});

describe('server clock', () => {
  it('uses TWIGGY_FIXED_NOW locally', () => {
    delete process.env.VERCEL;
    process.env.TWIGGY_FIXED_NOW = '2026-01-01T14:30:00Z';
    expect(currentTime().toISOString()).toBe('2026-01-01T14:30:00.000Z');
  });

  it('ignores TWIGGY_FIXED_NOW on Vercel', () => {
    process.env.VERCEL = '1';
    process.env.TWIGGY_FIXED_NOW = '2026-01-01T14:30:00Z';
    const before = Date.now();
    const now = currentTime().getTime();
    const after = Date.now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(after);
    expect(now).not.toBe(Date.parse('2026-01-01T14:30:00Z'));
  });
});
