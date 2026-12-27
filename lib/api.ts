import { authenticateToken } from './services/auth';

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function errorJson(code: string, message: string, status: number, extra?: Record<string, unknown>): Response {
  return json({ ok: false, code, message, ...(extra ?? {}) }, status);
}

export async function parseJson<T>(req: Request): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return { ok: false, response: errorJson('INVALID_JSON', 'Request body must be valid JSON.', 400) };
  }
  return { ok: true, data: body as T };
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  return match[1].trim() || null;
}

export async function authenticateRequest(
  req: Request,
  now?: Date,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const token = bearerToken(req);
  if (!token) return { ok: false, response: errorJson('UNAUTHORIZED', 'Missing bearer token.', 401) };
  const userId = await authenticateToken(token, now);
  if (!userId) return { ok: false, response: errorJson('UNAUTHORIZED', 'Invalid or expired token.', 401) };
  return { ok: true, userId };
}

export function zodMessage(err: unknown): string {
  const issues = (err as { issues?: { path?: unknown[]; message?: string }[] } | null)?.issues;
  if (!issues || issues.length === 0) return 'Invalid input.';
  return issues
    .map((i) => `${(i.path ?? []).map(String).join('.') || 'body'}: ${i.message ?? 'invalid'}`)
    .join('; ');
}

export function statusForCode(code: string): number {
  switch (code) {
    case 'UNAUTHORIZED':
    case 'INVALID_CREDENTIALS':
      return 401;
    case 'NOT_FOUND':
    case 'EMAIL_NOT_FOUND':
      return 404;
    case 'EMAIL_TAKEN':
    case 'STALE':
    case 'USED':
    case 'EXPIRED':
    case 'CANNOT_CANCEL':
    case 'DIFFERENT_RESTAURANT':
    case 'PROFILE_REQUIRED':
    case 'RECONFIRMATION_REQUIRED':
      return 409;
    case 'EMPTY_CART':
    case 'NOT_IN_CART':
    case 'INVALID_QUANTITY':
      return 400;
    case 'BLOCKED':
      return 422;
    default:
      return 400;
  }
}

export function serviceError(res: { code: string; message: string; [key: string]: unknown }): Response {
  const { code, message, ...rest } = res;
  return errorJson(code, message, statusForCode(code), rest);
}
