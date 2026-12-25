import { errorJson, json, parseJson, zodMessage } from '@/lib/api';
import { evalUserSchema } from '@/lib/schemas';
import { createEvalUser } from '@/lib/services/auth';

// Public by design. Rate-limit and sandbox these users at the edge.
export async function POST(req: Request) {
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = evalUserSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const { token } = await createEvalUser(validated.data);
  return json({ token }, 201);
}
