import { describe, expect, it } from 'vitest';
import type { OrderStatus, OrderView } from '../lib/services/commerce';
import { streamOrderUpdates, type TrackResult } from '../lib/track-stream';

function orderView(id: string, status: OrderStatus): OrderView {
  return {
    id,
    status,
    placed_at: '2026-01-01T14:30:00.000Z',
    cancelled_at: null,
    total: 200,
    address: 'Bengaluru',
    restaurant: null,
    items: [],
  };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

function parseEvents(text: string): { event: string; data: Record<string, unknown> }[] {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  for (const block of text.split('\n\n')) {
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return events;
}

describe('order tracking SSE', () => {
  it('streams status changes for the authenticated user and closes on DELIVERED', async () => {
    const statuses: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
    let calls = 0;
    const scopes: { userId: string; orderId: string }[] = [];
    const stream = streamOrderUpdates('user-1', 'order-1', {
      intervalMs: 2,
      maxDurationMs: 2000,
      track: async (userId, orderId): Promise<TrackResult> => {
        scopes.push({ userId, orderId });
        const status = statuses[Math.min(calls, statuses.length - 1)];
        calls++;
        return { ok: true, order: orderView(orderId, status) };
      },
    });

    const events = parseEvents(await readAll(stream));
    expect(events.every((e) => e.event === 'order')).toBe(true);
    expect(events.map((e) => (e.data.order as OrderView).status)).toEqual(statuses);
    expect(calls).toBe(statuses.length);
    expect(scopes.every((s) => s.userId === 'user-1' && s.orderId === 'order-1')).toBe(true);
  });

  it('closes on CANCELLED', async () => {
    let calls = 0;
    const stream = streamOrderUpdates('user-1', 'order-2', {
      intervalMs: 2,
      maxDurationMs: 2000,
      track: async (userId, orderId): Promise<TrackResult> => {
        calls++;
        return {
          ok: true,
          order: orderView(orderId, calls === 1 ? 'PREPARING' : 'CANCELLED'),
        };
      },
    });
    const events = parseEvents(await readAll(stream));
    expect(events.map((e) => (e.data.order as OrderView).status)).toEqual(['PREPARING', 'CANCELLED']);
    expect(calls).toBe(2);
  });

  it('ends before the function limit so the client can reconnect', async () => {
    let calls = 0;
    const stream = streamOrderUpdates('user-1', 'order-3', {
      intervalMs: 5,
      maxDurationMs: 30,
      track: async (userId, orderId): Promise<TrackResult> => {
        calls++;
        return { ok: true, order: orderView(orderId, 'PLACED') };
      },
    });
    const events = parseEvents(await readAll(stream));
    expect(events).toHaveLength(1);
    expect((events[0].data.order as OrderView).status).toBe('PLACED');
    expect(calls).toBeLessThan(20);
    // The stream closed while the order was still active.
    expect((events[0].data.order as OrderView).status).not.toBe('DELIVERED');
  });

  it('emits an error event and closes for an order of another user', async () => {
    let calls = 0;
    const stream = streamOrderUpdates('user-1', 'someone-elses-order', {
      intervalMs: 2,
      maxDurationMs: 2000,
      track: async (userId): Promise<TrackResult> => {
        calls++;
        expect(userId).toBe('user-1');
        return { ok: false, code: 'NOT_FOUND', message: 'Order not found.' };
      },
    });
    const events = parseEvents(await readAll(stream));
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('error');
    expect(events[0].data.code).toBe('NOT_FOUND');
    expect(calls).toBe(1);
  });
});
