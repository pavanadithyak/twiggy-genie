// Server clock. Tests and evals can freeze it with TWIGGY_FIXED_NOW (ISO date).
// Vercel deployments always use the real clock: TWIGGY_FIXED_NOW is ignored there.
export function currentTime(): Date {
  if (!process.env.VERCEL) {
    const raw = process.env.TWIGGY_FIXED_NOW;
    if (raw) {
      const d = new Date(raw);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }
  return new Date();
}
