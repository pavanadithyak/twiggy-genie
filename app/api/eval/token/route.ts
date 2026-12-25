import { errorJson, json, parseJson, zodMessage } from '@/lib/api';
import { EVAL_TOKEN_RATE_LIMIT, EVAL_TOKEN_RATE_WINDOW_SECONDS } from '@/lib/config';
import { checkRateLimit, positiveIntFromEnv } from '@/lib/rate-limit';
import { evalUserSchema } from '@/lib/schemas';
import { createEvalUser } from '@/lib/services/auth';

function clientKey(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim() || 'unknown';
  return req.headers.get('x-real-ip')?.trim() || 'unknown';
}

// Public by design. Rate-limited per client IP, sandboxed users.
export async function POST(req: Request) {
  const limit = positiveIntFromEnv('EVAL_TOKEN_RATE_LIMIT', EVAL_TOKEN_RATE_LIMIT);
  const windowSeconds = positiveIntFromEnv('EVAL_TOKEN_RATE_WINDOW_SECONDS', EVAL_TOKEN_RATE_WINDOW_SECONDS);
  const rl = checkRateLimit(`eval-token:${clientKey(req)}`, limit, windowSeconds * 1000);
  if (!rl.allowed) {
    return new Response(
      JSON.stringify({
        ok: false,
        code: 'RATE_LIMITED',
        message: `Too many token requests. Try again in ${rl.retryAfterSeconds} seconds.`,
      }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': String(rl.retryAfterSeconds),
        },
      },
    );
  }

  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = evalUserSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const { token } = await createEvalUser(validated.data);
  return json({ token }, 201);
}
