import { authenticateRequest, errorJson, json, serviceError, zodMessage } from '@/lib/api';
import { searchSchema } from '@/lib/schemas';
import { searchRestaurants } from '@/lib/services/commerce';

export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const raw: Record<string, unknown> = {};
  const cuisine = url.searchParams.get('cuisine');
  if (cuisine !== null) raw.cuisine = cuisine;

  const veg = url.searchParams.get('veg');
  if (veg !== null) raw.veg = veg === 'true' ? true : veg === 'false' ? false : veg;

  for (const key of ['max_price', 'min_rating', 'max_eta_min'] as const) {
    const value = url.searchParams.get(key);
    if (value !== null) raw[key] = Number(value);
  }

  const exclude = url.searchParams
    .getAll('exclude_allergens')
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  if (exclude.length > 0) raw.exclude_allergens = exclude;

  const validated = searchSchema.safeParse(raw);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);

  const res = await searchRestaurants(auth.userId, validated.data);
  if (!res.ok) return serviceError(res);
  return json(res);
}
