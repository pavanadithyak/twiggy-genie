import { currentTime } from './clock';
import { trackOrder, type OrderStatus, type OrderView } from './services/commerce';

// Poll the derived order status on the server and push it as SSE.
export const TRACK_STREAM_INTERVAL_MS = 2000;

// Keep each stream shorter than the Vercel function limit. The client reconnects.
export const TRACK_STREAM_MAX_MS = 50000;

export type TrackResult =
  | { ok: true; order: OrderView }
  | { ok: false; code: string; message: string; [key: string]: unknown };

export type TrackStreamDeps = {
  track: (userId: string, orderId: string, opts?: { now?: Date }) => Promise<TrackResult>;
  now?: () => Date;
  intervalMs?: number;
  maxDurationMs?: number;
  signal?: AbortSignal;
};

function isTerminal(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function sse(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

// The caller passes the authenticated user id. Every track call is scoped to it.
export function streamOrderUpdates(
  userId: string,
  orderId: string,
  deps: TrackStreamDeps,
): ReadableStream<Uint8Array> {
  const track = deps.track ?? ((u, o, opts) => trackOrder(u, o, opts));
  const now = deps.now ?? currentTime;
  const intervalMs = deps.intervalMs ?? TRACK_STREAM_INTERVAL_MS;
  const maxDurationMs = deps.maxDurationMs ?? TRACK_STREAM_MAX_MS;
  const signal = deps.signal;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = Date.now();
      let lastStatus: OrderStatus | null = null;
      try {
        while (!signal?.aborted) {
          const elapsed = Date.now() - startedAt;
          if (elapsed >= maxDurationMs) break;
          const res = await track(userId, orderId, { now: now() });
          if (signal?.aborted) break;
          if (!res.ok) {
            controller.enqueue(sse('error', { ok: false, code: res.code, message: res.message }));
            break;
          }
          if (res.order.status !== lastStatus) {
            lastStatus = res.order.status;
            controller.enqueue(sse('order', { ok: true, order: res.order }));
          } else {
            controller.enqueue(new TextEncoder().encode(': ping\n\n'));
          }
          if (isTerminal(res.order.status)) break;
          const remaining = maxDurationMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          await wait(Math.min(intervalMs, remaining), signal);
        }
        controller.close();
      } catch (err) {
        try {
          controller.error(err);
        } catch {
          // Stream was already closed by the client.
        }
      }
    },
  });
}
