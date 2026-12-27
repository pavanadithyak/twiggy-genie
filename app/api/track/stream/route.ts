import { authenticateRequest, errorJson } from '@/lib/api';
import { streamOrderUpdates } from '@/lib/track-stream';
import { trackOrder } from '@/lib/services/commerce';

// Vercel function limit for this route. Each stream stops before this time.
export const maxDuration = 60;

// Live order tracking over SSE. The token comes from the Authorization header,
// never from the URL. The stream is scoped to the authenticated user.
export async function GET(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const url = new URL(req.url);
  const orderId = url.searchParams.get('order_id');
  if (!orderId) return errorJson('INVALID_INPUT', 'order_id is required.', 400);
  const stream = streamOrderUpdates(auth.userId, orderId, { signal: req.signal, track: trackOrder });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
