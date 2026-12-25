import { authenticateRequest, errorJson, json, parseJson, serviceError, zodMessage } from '@/lib/api';
import { addToCartSchema } from '@/lib/schemas';
import { addToCart, viewCart } from '@/lib/services/commerce';

export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const res = await viewCart(auth.userId);
  if (!res.ok) return serviceError(res);
  return json(res);
}

export async function POST(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = addToCartSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const res = await addToCart(auth.userId, validated.data);
  if (!res.ok) return serviceError(res);
  return json(res);
}
