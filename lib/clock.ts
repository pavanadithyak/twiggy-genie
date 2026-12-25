// Server clock. Tests and evals can freeze it with TWIGGY_FIXED_NOW (ISO date).
export function currentTime(): Date {
  const raw = process.env.TWIGGY_FIXED_NOW;
  if (raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}
