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
]);

// Words that mean the message asks for a change, so it is not a plain yes.
const CHANGE_WORDS =
  /\b(but|change|instead|add|remove|swap|replace|make it|modify|edit|more|less|without|except|another|different|two|three)\b/;

// True only for a clear, plain yes to the shown preview.
// "yes but make it two" is an edit, not a yes.
export function isExplicitYes(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  if (CHANGE_WORDS.test(normalized)) return false;
  return YES_PHRASES.has(normalized);
}

function zeroUsage(): LlmUsage {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

function currentPreview(session: AgentSession): Record<string, unknown> | null {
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

// Runs one Genie turn. The model never gets place_order; only this app code
// calls confirmAndPlace, and only after an explicit yes or the Confirm button.
export async function runChatTurn(session: AgentSession, input: ChatInput): Promise<GenieTurnOutcome> {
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
