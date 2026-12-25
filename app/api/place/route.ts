import { authenticateRequest, errorJson, json, parseJson, serviceError, zodMessage } from '@/lib/api';
import { placeSchema } from '@/lib/schemas';
import { placeOrder } from '@/lib/services/commerce';

export async function POST(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = placeSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const res = await placeOrder(auth.userId, validated.data.confirmation_id);
  if (!res.ok) return serviceError(res);
  return json(res, 201);
}
