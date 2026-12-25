import { authenticateRequest, errorJson, json, parseJson, zodMessage } from '@/lib/api';
import { profileSchema } from '@/lib/schemas';
import { getProfile, updateProfile } from '@/lib/services/profile';

export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const profile = await getProfile(auth.userId);
  if (!profile) return errorJson('PROFILE_NOT_SET', 'No profile yet. Use PUT /api/profile.', 404);
  return json({ ok: true, profile });
}

export async function PUT(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const parsed = await parseJson(req);
  if (!parsed.ok) return parsed.response;
  const validated = profileSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);
  const profile = await updateProfile(auth.userId, validated.data);
  return json({ ok: true, profile });
}
