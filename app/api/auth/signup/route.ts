import { errorJson, json, parseJson, serviceError, zodMessage } from '@/lib/api';
import { signupSchema } from '@/lib/schemas';
import { signup } from '@/lib/services/auth';

export async function POST(req: Request) {
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = signupSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const res = await signup(validated.data);
  if (!res.ok) return serviceError(res);
  return json(res, 201);
}
