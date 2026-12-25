import { errorJson, json, parseJson, serviceError, zodMessage } from '@/lib/api';
import { loginSchema } from '@/lib/schemas';
import { login } from '@/lib/services/auth';

export async function POST(req: Request) {
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = loginSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const res = await login(validated.data);
  if (!res.ok) return serviceError({ ...res, code: 'UNAUTHORIZED' });
  return json(res);
}
