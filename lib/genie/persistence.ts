import type { ChatMessage } from '../agent';
import { getPool } from '../db';
import { loadProfile } from '../services/profile';

// Chat history is kept per user and session id. The system prompt is not stored.
// The pending confirmation id lives in its own column, never in the messages.
export type StoredChatSession = {
  messages: ChatMessage[];
  pendingConfirmationId: string | null;
  preview: Record<string, unknown> | null;
};

export type PersistableSession = {
  messages: ChatMessage[];
  pendingConfirmationId: string | null;
  preview?: Record<string, unknown> | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The browser and the model never get the confirmation id or its expiry.
export function previewForClient(
  preview: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return null;
  const out: Record<string, unknown> = { ...preview };
  delete out.confirmation_id;
  delete out.expires_at;
  return out;
}

function modelMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => m.role !== 'system');
}

export async function loadChatSession(
  userId: string,
  sessionId: string,
): Promise<StoredChatSession | null> {
  const res = await getPool().query(
    'SELECT messages, pending_confirmation_id, pending_preview FROM chat_sessions WHERE user_id = $1 AND session_id = $2',
    [userId, sessionId],
  );
  const row = res.rows[0] as
    | { messages: unknown; pending_confirmation_id: string | null; pending_preview: unknown }
    | undefined;
  if (!row) return null;
  return {
    messages: Array.isArray(row.messages) ? (row.messages as ChatMessage[]) : [],
    pendingConfirmationId: row.pending_confirmation_id ?? null,
    preview: previewForClient(
      row.pending_preview && typeof row.pending_preview === 'object'
        ? (row.pending_preview as Record<string, unknown>)
        : null,
    ),
  };
}

export async function saveChatSession(
  userId: string,
  sessionId: string,
  session: PersistableSession,
): Promise<void> {
  const preview = previewForClient(session.preview);
  await getPool().query(
    `INSERT INTO chat_sessions (user_id, session_id, messages, pending_confirmation_id, pending_preview, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, now())
     ON CONFLICT (user_id, session_id) DO UPDATE SET
       messages = EXCLUDED.messages,
       pending_confirmation_id = EXCLUDED.pending_confirmation_id,
       pending_preview = EXCLUDED.pending_preview,
       updated_at = now()`,
    [
      userId,
      sessionId,
      JSON.stringify(modelMessages(session.messages)),
      session.pendingConfirmationId,
      preview ? JSON.stringify(preview) : null,
    ],
  );
}

// True only when the confirmation belongs to this user, is unused and unexpired,
// and the cart and profile address still match the preview (not stale).
export async function isPendingConfirmationValid(
  userId: string,
  confirmationId: string | null | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  if (!confirmationId || !UUID_RE.test(confirmationId)) return false;
  const res = await getPool().query(
    `SELECT conf.address
     FROM confirmations conf
     JOIN carts cart ON cart.id = conf.cart_id AND cart.user_id = conf.user_id
     WHERE conf.id = $1 AND conf.user_id = $2
       AND conf.used_at IS NULL
       AND conf.expires_at > $3
       AND cart.version = conf.cart_version
       AND cart.restaurant_id = conf.restaurant_id
       AND EXISTS (SELECT 1 FROM cart_items ci WHERE ci.cart_id = cart.id)`,
    [confirmationId, userId, now],
  );
  const row = res.rows[0] as { address: string } | undefined;
  if (!row) return false;
  // Compare against the resolved profile address (saved text or city fallback).
  const profile = await loadProfile(userId);
  return profile !== null && profile.address === row.address;
}
