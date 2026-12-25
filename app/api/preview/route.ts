import { authenticateRequest, errorJson, json, parseJson, serviceError, zodMessage } from '@/lib/api';
import { previewSchema } from '@/lib/schemas';
import { previewOrder } from '@/lib/services/commerce';

export async function POST(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = previewSchema.safeParse(parsed.data ?? {});
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const res = await previewOrder(auth.userId, validated.data);
  if (!res.ok) return serviceError(res);
  return json(res);
}
