import { AgentSession, type LlmUsage, type PlaceOutcome, type ToolTrace } from '../agent';

// Events sent over NDJSON from /api/chat to the browser.
export type ChatEvent =
  | { type: 'session'; session_id: string }
  | { type: 'trace'; trace: ToolTrace }
  | { type: 'message'; text: string }
  | { type: 'preview'; preview: Record<string, unknown> }
  | { type: 'cart'; cart: unknown }
  | { type: 'order'; ok: boolean; order: Record<string, unknown> | null; message: string | null }
  | {
      type: 'done';
      pending: boolean;
      preview: Record<string, unknown> | null;
      llm_calls: number;
      usage: LlmUsage;
      models_used: string[];
      model_tools: string[];
      llm_by_model: Record<string, unknown>;
    }
  | { type: 'error'; code: string; message: string; retry_after_ms?: number };

export type ChatInput = {
  text?: string;
  action?: 'confirm';
};

export type GenieTurnOutcome = {
  text: string;
  confirmed: boolean;
  placed?: PlaceOutcome;
  pendingConfirmationId: string | null;
  preview: Record<string, unknown> | null;
  llmCalls: number;
  usage: LlmUsage;
  modelsUsed: string[];
};

export type UsualSource = () => Promise<{ items: { dish_id: string; quantity: number }[] } | null>;

export type ChatTurnOptions = {
  getUsual?: UsualSource;
};

const YES_PHRASES = new Set([
  'yes',
  'yep',
  'yeah',
  'yup',
  'yes please',
  'yes confirm',
  'yes confirm order',
  'yes place order',
  'yes place it',
  'confirm',
  'confirm order',
  'place order',
  'place it',
  'go ahead',
  'do it',
  'ok yes',
  'okay yes',
  // Hinglish plain yes (no change asked).
  'haan',
  'han',
  'haan ji',
  'ji haan',
  'haan bhai',
  'haan please',
  'haan kar do',
  'han kar do',
  'ha kar do',
  'haan karo',
  'haan confirm',
  'haan confirm karo',
  'confirm kar do',
  'order kar do',
  'haan order karo',
  'haan theek hai',
  'theek hai',
  'thik hai',
]);

// Clear no replies: nothing is ordered and the waiting preview is dropped.
const NO_PHRASES = new Set([
  'no',
  'nope',
  'nahi',
  'nahin',
  'na',
  'nahi kar do',
  'nahi karo',
  'mat karo',
  'cancel',
  'cancel order',
  'not now',
  'not yet',
]);

// Words that mean the message asks for a change, so it is not a plain yes.
const CHANGE_WORDS =
  /\b(but|change|instead|add|remove|swap|replace|make it|modify|edit|more|less|without|except|another|different|two|three)\b/;

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// True only for a clear, plain yes to the shown preview.
// "yes but make it two" is an edit, not a yes.
// "haan" and "haan kar do" are yes; "haan but do kar do" is an edit.
export function isExplicitYes(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  if (CHANGE_WORDS.test(normalized)) return false;
  return YES_PHRASES.has(normalized);
}

// True only for a clear no such as "nahi" or "no", with no change asked.
export function isExplicitNo(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  if (CHANGE_WORDS.test(normalized)) return false;
  return NO_PHRASES.has(normalized);
}

// Phrases that ask to rebuild the user's most repeated past order (G2).
const USUAL_PHRASES = new Set([
  'usual',
  'my usual',
  'your usual',
  'the usual',
  'usual please',
  'my usual please',
  'your usual please',
  'order my usual',
  'order your usual',
  'order the usual',
  'order my usual please',
  'order your usual please',
  'get my usual',
  'get your usual',
  'same as usual',
  'same as last time',
  'my regular',
  'your regular',
]);

// "your usual, but make it two" is an edit, not a usual request.
export function isUsualRequest(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized) return false;
  if (CHANGE_WORDS.test(normalized)) return false;
  return USUAL_PHRASES.has(normalized);
}

function zeroUsage(): LlmUsage {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

export function currentPreview(session: AgentSession): Record<string, unknown> | null {
  if (!session.pendingConfirmationId) return null;
  for (let i = session.traces.length - 1; i >= 0; i--) {
    const trace = session.traces[i];
    if (trace.name === 'preview_order' && trace.ok && trace.result && typeof trace.result === 'object') {
      return trace.result as Record<string, unknown>;
    }
  }
  return null;
}

function placedText(placed: PlaceOutcome): string {
  if (placed.ok) {
    const order = (placed.result.order ?? {}) as Record<string, unknown>;
    return `Order placed: ${String(order.id ?? '')}, total ₹${String(order.total ?? '')}, status ${String(order.status ?? 'PLACED')}.`;
  }
  const message =
    typeof placed.result.message === 'string' ? placed.result.message : placed.error ?? 'unknown error';
  return `Order was not placed: ${message}.`;
}

function usualPreviewText(preview: Record<string, unknown>): string {
  const restaurant = (preview.restaurant ?? {}) as Record<string, unknown>;
  const items = Array.isArray(preview.items) ? (preview.items as Record<string, unknown>[]) : [];
  const itemText = items
    .map((item) => `${String(item.name ?? '')} × ${Number(item.quantity ?? 0)}`)
    .join(', ');
  const parts = [
    `Your usual from ${String(restaurant.name ?? 'your restaurant')}: ${itemText}.`,
    `Total ₹${String(preview.total ?? '?')}, ETA ${String(preview.eta_min ?? '?')} min.`,
  ];
  if (
    (preview.over_profile_budget === true || preview.budget_override_applied === true) &&
    typeof preview.message === 'string' &&
    preview.message
  ) {
    parts.push(preview.message);
  }
  parts.push('Shall I place this order?');
  return parts.join(' ');
}

// Runs one Genie turn. The model never gets place_order; only this app code
// calls confirmAndPlace, and only after an explicit yes or the Confirm button.
export async function runChatTurn(
  session: AgentSession,
  input: ChatInput,
  opts: ChatTurnOptions = {},
): Promise<GenieTurnOutcome> {
  const text = input.text?.trim() ?? '';
  const wantsConfirm = input.action === 'confirm' || (text.length > 0 && isExplicitYes(text));

  if (wantsConfirm && session.pendingConfirmationId) {
    session.messages.push({ role: 'user', content: text || 'yes' });
    const placed = await session.confirmAndPlace();
    return {
      text: placedText(placed),
      confirmed: true,
      placed,
      pendingConfirmationId: session.pendingConfirmationId,
      preview: null,
      llmCalls: 0,
      usage: zeroUsage(),
      modelsUsed: [],
    };
  }

  if (input.action === 'confirm') {
    return {
      text: 'No preview is waiting for confirmation.',
      confirmed: false,
      pendingConfirmationId: session.pendingConfirmationId,
      preview: currentPreview(session),
      llmCalls: 0,
      usage: zeroUsage(),
      modelsUsed: [],
    };
  }

  if (!text) throw new Error('Message text is required.');

  // "nahi" / "no" while a preview is waiting: place nothing and drop the preview.
  if (session.pendingConfirmationId && isExplicitNo(text)) {
    session.pendingConfirmationId = null;
    session.messages.push({ role: 'user', content: text });
    const reply = 'Okay, no order was placed.';
    session.messages.push({ role: 'assistant', content: reply });
    return {
      text: reply,
      confirmed: false,
      pendingConfirmationId: null,
      preview: null,
      llmCalls: 0,
      usage: zeroUsage(),
      modelsUsed: [],
    };
  }

  // "Your usual": app code finds the most repeated past order, rebuilds the cart
  // through the MCP tools (same policy checks), shows a preview and waits for a yes.
  if (isUsualRequest(text)) {
    session.messages.push({ role: 'user', content: text });
    const usual = opts.getUsual ? await opts.getUsual() : null;
    if (!usual || usual.items.length === 0) {
      const reply = 'You have no past orders yet, so I do not have a usual for you. Tell me what you would like to order.';
      session.messages.push({ role: 'assistant', content: reply });
      return {
        text: reply,
        confirmed: false,
        pendingConfirmationId: session.pendingConfirmationId,
        preview: currentPreview(session),
        llmCalls: 0,
        usage: zeroUsage(),
        modelsUsed: [],
      };
    }
    const built = await session.rebuildUsual(usual.items);
    if (!built.ok || !built.preview) {
      const reply = `I could not rebuild your usual order: ${built.message}`;
      session.messages.push({ role: 'assistant', content: reply });
      return {
        text: reply,
        confirmed: false,
        pendingConfirmationId: null,
        preview: null,
        llmCalls: 0,
        usage: zeroUsage(),
        modelsUsed: [],
      };
    }
    const reply = usualPreviewText(built.preview);
    session.messages.push({ role: 'assistant', content: reply });
    return {
      text: reply,
      confirmed: false,
      pendingConfirmationId: session.pendingConfirmationId,
      preview: built.preview,
      llmCalls: 0,
      usage: zeroUsage(),
      modelsUsed: [],
    };
  }

  const turn = await session.sendUserMessage(text);
  return {
    text: turn.text,
    confirmed: false,
    pendingConfirmationId: session.pendingConfirmationId,
    preview: currentPreview(session),
    llmCalls: turn.llmCalls,
    usage: turn.usage,
    modelsUsed: turn.modelsUsed,
  };
}

export type { ToolTrace };
