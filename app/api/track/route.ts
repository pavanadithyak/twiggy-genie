import { authenticateRequest, errorJson, json, serviceError } from '@/lib/api';
import { trackOrder } from '@/lib/services/commerce';

export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const orderId = url.searchParams.get('order_id');
  if (!orderId) return errorJson('INVALID_INPUT', 'order_id is required.', 400);
  const res = await trackOrder(auth.userId, orderId);
  if (!res.ok) return serviceError(res);
  return json(res);
}
