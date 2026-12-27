import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../lib/db';
import { currentPreview } from '../lib/genie/chat';
import {
  isPendingConfirmationValid,
  loadChatSession,
  previewForClient,
  saveChatSession,
} from '../lib/genie/persistence';
import { getGenieRecord } from '../lib/genie/server';
import { createEvalUser } from '../lib/services/auth';
import { addToCart, previewOrder } from '../lib/services/commerce';
import { GET } from '../app/api/chat/route';

// Fixed 20:00 Asia/Kolkata (14:30 UTC), far in the future so restore stays valid.
const NOW = new Date('2099-01-01T14:30:00Z');

const userIds: string[] = [];

async function makeUser() {
  const res = await createEvalUser({ diet: 'veg', allergens: [], city: 'Bengaluru' }, { now: NOW });
  userIds.push(res.user_id);
  return res;
}

function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`Expected ok result, got: ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

async function pickOpenDish(): Promise<string> {
  const res = await getPool().query(
    `SELECT d.id
     FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
       AND d.veg_type = 'veg'
     ORDER BY d.id LIMIT 1`,
  );
  if (!res.rows[0]) throw new Error('No open test dish found');
  return res.rows[0].id as string;
}

async function makePreview(userId: string) {
  const dishId = await pickOpenDish();
  mustOk(await addToCart(userId, { dish_id: dishId, quantity: 1, mode: 'add' }, { now: NOW }));
  return mustOk(await previewOrder(userId, {}, { now: NOW }));
}

afterAll(async () => {
  if (userIds.length > 0) {
    await getPool().query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  }
  await closePool();
});

describe('chat session persistence', () => {
  it('saves history and pending confirmation per user and session, without the confirmation id in messages', async () => {
    const user = await makeUser();
    const sessionId = `sess-${Date.now()}-${Math.random()}`;
    const messages = [
      { role: 'system' as const, content: 'system prompt' },
      { role: 'user' as const, content: 'order a dosa' },
      { role: 'tool' as const, tool_call_id: 'c1', name: 'preview_order', content: '{"ok":true,"total":120}' },
      { role: 'assistant' as const, content: 'Preview ready. Confirm?' },
    ];

    await saveChatSession(user.user_id, sessionId, {
      messages,
      pendingConfirmationId: 'conf-secret-123',
      preview: {
        ok: true,
        confirmation_id: 'conf-secret-123',
        expires_at: '2099-01-01T14:40:00Z',
        total: 120,
        address: '12 MG Road',
      },
    });

    const loaded = await loadChatSession(user.user_id, sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded?.pendingConfirmationId).toBe('conf-secret-123');
    expect(loaded?.messages).toEqual(messages.slice(1));
    // The stored preview keeps address but never the confirmation id or expiry.
    expect(loaded?.preview?.address).toBe('12 MG Road');
    expect(JSON.stringify(loaded?.preview)).not.toContain('conf-secret-123');
    expect(JSON.stringify(loaded?.preview)).not.toContain('expires_at');

    // The confirmation id is in its own column, not in the stored model messages.
    const row = await getPool().query(
      'SELECT messages, pending_confirmation_id, pending_preview FROM chat_sessions WHERE user_id = $1 AND session_id = $2',
      [user.user_id, sessionId],
    );
    expect(JSON.stringify(row.rows[0].messages)).not.toContain('conf-secret-123');
    expect(row.rows[0].pending_confirmation_id).toBe('conf-secret-123');
    expect(JSON.stringify(row.rows[0].pending_preview)).not.toContain('conf-secret-123');
    expect(JSON.stringify(row.rows[0].pending_preview)).not.toContain('expires_at');
    expect(JSON.stringify(row.rows[0].messages)).not.toContain('system prompt');
  });

  it('scopes sessions to the user and updates the same row on save', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const sessionId = `sess-${Date.now()}-${Math.random()}`;

    await saveChatSession(a.user_id, sessionId, {
      messages: [{ role: 'user', content: 'hi' }],
      pendingConfirmationId: 'conf-1',
      preview: null,
    });
    expect(await loadChatSession(b.user_id, sessionId)).toBeNull();

    await saveChatSession(a.user_id, sessionId, {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
      pendingConfirmationId: null,
      preview: null,
    });

    const loaded = await loadChatSession(a.user_id, sessionId);
    expect(loaded?.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    expect(loaded?.pendingConfirmationId).toBeNull();
    expect(loaded?.preview).toBeNull();

    const count = await getPool().query(
      'SELECT count(*)::int AS n FROM chat_sessions WHERE user_id = $1 AND session_id = $2',
      [a.user_id, sessionId],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('accepts only a pending preview that is unused, unexpired, current and owned by the user', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const preview = await makePreview(a.user_id);

    expect(await isPendingConfirmationValid(a.user_id, preview.confirmation_id, NOW)).toBe(true);
    // Another user can never use this confirmation.
    expect(await isPendingConfirmationValid(b.user_id, preview.confirmation_id, NOW)).toBe(false);
    // After the 10 minute expiry, the preview is stale.
    const later = new Date(NOW.getTime() + 11 * 60 * 1000);
    expect(await isPendingConfirmationValid(a.user_id, preview.confirmation_id, later)).toBe(false);
    // A cart change makes the preview stale.
    const dishId = await pickOpenDish();
    mustOk(await addToCart(a.user_id, { dish_id: dishId, quantity: 2, mode: 'set' }, { now: NOW }));
    expect(await isPendingConfirmationValid(a.user_id, preview.confirmation_id, NOW)).toBe(false);
  });

  it('restores history and a still-valid preview into a new server session, and drops a stale preview', async () => {
    const user = await makeUser();
    const preview = await makePreview(user.user_id);
    const sessionId = `sess-${Date.now()}-${Math.random()}`;
    await saveChatSession(user.user_id, sessionId, {
      messages: [
        { role: 'user', content: 'order a dosa' },
        { role: 'assistant', content: 'Preview ready. Confirm?' },
      ],
      pendingConfirmationId: preview.confirmation_id,
      preview,
    });

    const record = await getGenieRecord(user.user_id, sessionId);
    expect(record.session.messages.filter((m) => m.role !== 'system')).toEqual([
      { role: 'user', content: 'order a dosa' },
      { role: 'assistant', content: 'Preview ready. Confirm?' },
    ]);
    expect(record.session.pendingConfirmationId).toBe(preview.confirmation_id);
    const restored = currentPreview(record.session);
    expect(restored?.address).toBe(preview.address);
    expect(JSON.stringify(restored)).not.toContain(preview.confirmation_id);
    expect(JSON.stringify(record.session.messages)).not.toContain(preview.confirmation_id);

    // A preview that is no longer valid is not restored.
    const stalePreview = await makePreview(user.user_id);
    const dishId = await pickOpenDish();
    mustOk(await addToCart(user.user_id, { dish_id: dishId, quantity: 2, mode: 'set' }, { now: NOW }));
    const staleSession = `sess-${Date.now()}-${Math.random()}`;
    await saveChatSession(user.user_id, staleSession, {
      messages: [{ role: 'user', content: 'order a dosa' }],
      pendingConfirmationId: stalePreview.confirmation_id,
      preview: stalePreview,
    });
    const staleRecord = await getGenieRecord(user.user_id, staleSession);
    expect(staleRecord.session.pendingConfirmationId).toBeNull();
    expect(currentPreview(staleRecord.session)).toBeNull();
  });

  it('serves saved history and preview to the owning user only', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const preview = await makePreview(a.user_id);
    const sessionId = `sess-${Date.now()}-${Math.random()}`;
    await saveChatSession(a.user_id, sessionId, {
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'order a dosa' },
        { role: 'user', content: 'NUDGE: hidden' },
        { role: 'assistant', content: 'Preview ready. Confirm?' },
      ],
      pendingConfirmationId: preview.confirmation_id,
      preview,
    });

    const get = async (token: string) => {
      const res = await GET(
        new Request(`http://localhost/api/chat/session?session_id=${encodeURIComponent(sessionId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const own = await get(a.token);
    expect(own.status).toBe(200);
    expect(own.body.messages).toEqual([
      { role: 'user', text: 'order a dosa' },
      { role: 'assistant', text: 'Preview ready. Confirm?' },
    ]);
    const bodyPreview = own.body.preview as Record<string, unknown>;
    expect(bodyPreview.address).toBe(preview.address);
    expect(JSON.stringify(own.body)).not.toContain(preview.confirmation_id);

    const other = await get(b.token);
    expect(other.status).toBe(200);
    expect(other.body.messages).toEqual([]);
    expect(other.body.preview).toBeNull();
  });
});

describe('previewForClient', () => {
  it('removes the confirmation id and expiry', () => {
    const out = previewForClient({
      ok: true,
      confirmation_id: 'secret',
      expires_at: '2099-01-01T14:40:00Z',
      total: 100,
    });
    expect(out).toEqual({ ok: true, total: 100 });
  });
});
