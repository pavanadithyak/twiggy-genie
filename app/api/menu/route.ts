import { authenticateRequest, errorJson, json, serviceError } from '@/lib/api';
import { getMenu } from '@/lib/services/commerce';

export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const restaurantId = url.searchParams.get('restaurant_id');
  if (!restaurantId) return errorJson('INVALID_INPUT', 'restaurant_id is required.', 400);
  const res = await getMenu(auth.userId, restaurantId);
  if (!res.ok) return serviceError(res);
  return json(res);
}
