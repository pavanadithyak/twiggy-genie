import { compactToolResult, toolStructured } from './compact';
import { SYSTEM_PROMPT } from './prompt';

// Internal nudge only. Shown to no user and not a tool call. It is appended once
// per session when the model stops without a preview and the cart flow has not started.
const IF_NUDGE_TEXT = 'If the request gives any clue (diet, meal, dish, budget, allergy), search, pick the best match, add_to_cart and preview_order. If there is no clue, or nothing safe matches, say so or ask one question.';
export const NUDGE_PREFIX = 'NUDGE: ';
import type {
  ChatMessage,
  LlmChat,
  LlmTool,
  LlmUsage,
  McpToolClient,
  McpToolInfo,
  McpToolResult,
  ToolTrace,
} from './types';

// The Genie model never gets place_order. App code calls it after an explicit yes.
export const HIDDEN_TOOLS = ['place_order'] as const;

export type AgentSessionOptions = {
  client: McpToolClient;
  chat: LlmChat;
  systemPrompt?: string;
  maxSteps?: number;
  onTrace?: (trace: ToolTrace) => void;
};

export type TurnResult = {
  text: string;
  traces: ToolTrace[];
  llmCalls: number;
  usage: LlmUsage;
  modelsUsed: string[];
};

export type PlaceOutcome = {
  ok: boolean;
  result: Record<string, unknown>;
  error?: string;
  trace?: ToolTrace;
};

export type UsualBuildResult = {
  ok: boolean;
  preview: Record<string, unknown> | null;
  message: string;
};

// The LLM-facing schema is slightly looser than the server schema: optional
// fields accept null and strings have no minLength. The server still validates
// every call strictly after we prune nulls and empty strings.
function loosenSchema(node: unknown, optional = false): unknown {
  if (Array.isArray(node)) return node.map((v) => loosenSchema(v));
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const required = new Set(Array.isArray(src.required) ? src.required.map(String) : []);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === '$schema' || k === 'minLength' || k === 'maxLength') continue;
    if (k === 'properties' && v && typeof v === 'object') {
      const newProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        newProps[pk] = loosenSchema(pv, !required.has(pk));
      }
      out.properties = newProps;
      continue;
    }
    out[k] = loosenSchema(v);
  }
  if (optional) return { anyOf: [out, { type: 'null' }] };
  return out;
}

function toLlmTool(tool: McpToolInfo): LlmTool {
  const raw = tool.inputSchema && typeof tool.inputSchema === 'object' ? { ...(tool.inputSchema as Record<string, unknown>) } : {};
  if (!raw.type) raw.type = 'object';
  if (!raw.properties) raw.properties = {};
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? tool.name,
      parameters: loosenSchema(raw) as Record<string, unknown>,
    },
  };
}

function zeroUsage(): LlmUsage {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
}

// Models sometimes send null or empty values for optional fields. Drop them
// before calling MCP and before storing the tool call in history.
function pruneArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(pruneArgs);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'string' && v.trim() === '') continue;
      out[k] = pruneArgs(v);
    }
    return out;
  }
  return value;
}

export class AgentSession {
  readonly messages: ChatMessage[];
  readonly traces: ToolTrace[] = [];
  totalUsage: LlmUsage = zeroUsage();
  totalLlmCalls = 0;
  readonly modelsUsed = new Set<string>();
  modelToolNames: string[] = [];
  pendingConfirmationId: string | null = null;

  private readonly client: McpToolClient;
  private readonly chat: LlmChat;
  private readonly maxSteps: number;
  private readonly onTrace?: (trace: ToolTrace) => void;
  private llmTools: LlmTool[] | null = null;
  private nudgeSent = false;

  constructor(opts: AgentSessionOptions) {
    this.client = opts.client;
    this.chat = opts.chat;
    this.maxSteps = opts.maxSteps ?? 8;
    this.onTrace = opts.onTrace;
    this.messages = [{ role: 'system', content: opts.systemPrompt ?? SYSTEM_PROMPT }];
  }

  private isCartFlowStarted(): boolean {
    // A cart flow has started when the model has called add_to_cart or preview_order
    // in this turn, or a prior turn already left a pending confirmation.
    return this.traces.some((t) => t.name === 'add_to_cart' || t.name === 'preview_order') || this.pendingConfirmationId != null;
  }

  private shouldNudge(): boolean {
    if (this.nudgeSent) return false;
    // No nudge when the cart flow already started (add_to_cart or preview_order
    // called in this session, or a preview is waiting for a yes).
    if (this.isCartFlowStarted()) return false;
    return true;
  }

  private nag(): void {
    // One internal nudge per session, only when the model stops without a preview
    // and the cart flow has not started. The next model call sees this message.
    this.nudgeSent = true;
    this.messages.push({
      role: 'user',
      content: NUDGE_PREFIX + IF_NUDGE_TEXT,
    });
  }

  private async loadTools(): Promise<LlmTool[]> {
    if (this.llmTools) return this.llmTools;
    const { tools } = await this.client.listTools();
    const hidden = new Set<string>(HIDDEN_TOOLS);
    const exposed = tools.filter((t) => !hidden.has(t.name));
    this.modelToolNames = exposed.map((t) => t.name);
    this.llmTools = exposed.map(toLlmTool);
    return this.llmTools;
  }

  private recordTrace(trace: ToolTrace): void {
    this.traces.push(trace);
    this.onTrace?.(trace);
  }

  async sendUserMessage(text: string): Promise<TurnResult> {
    const tools = await this.loadTools();
    this.messages.push({ role: 'user', content: text });

    const turnTraces: ToolTrace[] = [];
    const turnUsage = zeroUsage();
    const turnModels: string[] = [];
    let llmCalls = 0;
    let lastText = '';

    for (let step = 0; step < this.maxSteps; step++) {
      const res = await this.chat(this.messages, tools);
      llmCalls++;
      turnUsage.prompt_tokens += res.usage.prompt_tokens;
      turnUsage.completion_tokens += res.usage.completion_tokens;
      turnUsage.total_tokens += res.usage.total_tokens;
      this.totalUsage.prompt_tokens += res.usage.prompt_tokens;
      this.totalUsage.completion_tokens += res.usage.completion_tokens;
      this.totalUsage.total_tokens += res.usage.total_tokens;
      this.totalLlmCalls++;
      this.modelsUsed.add(res.model);
      turnModels.push(res.model);

      const msg = res.message;

      const normalizedCalls = msg.tool_calls?.map((call) => {
        try {
          const parsed = call.function?.arguments ? (JSON.parse(call.function.arguments) as unknown) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return {
              ...call,
              function: { ...call.function, arguments: JSON.stringify(pruneArgs(parsed)) },
            };
          }
        } catch {
          // leave invalid JSON for the guard below
        }
        return call;
      });
      this.messages.push({
        role: 'assistant',
        content: msg.content,
        ...(normalizedCalls && normalizedCalls.length > 0 ? { tool_calls: normalizedCalls } : {}),
        ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
      });

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        lastText = msg.content ?? '';
        if (this.shouldNudge()) {
          this.nag();
          // Run the model again with the nudge so the next tool calls run in this turn.
          continue;
        }
        return { text: lastText, traces: turnTraces, llmCalls, usage: turnUsage, modelsUsed: turnModels };
      }

      for (const call of normalizedCalls ?? []) {
        const name = call.function?.name ?? '';
        let args: Record<string, unknown> = {};
        let argError: string | null = null;
        try {
          const parsed = call.function?.arguments ? (JSON.parse(call.function.arguments) as unknown) : {};
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          } else {
            argError = 'Arguments must be a JSON object.';
          }
        } catch {
          argError = 'Arguments are not valid JSON.';
        }

        const started = Date.now();
        let trace: ToolTrace;

        if ((HIDDEN_TOOLS as readonly string[]).includes(name)) {
          // Hard guard: the model can never call hidden tools such as place_order.
          trace = {
            name,
            arguments: args,
            ok: false,
            source: 'model',
            durationMs: 0,
            result: { ok: false, code: 'TOOL_NOT_ALLOWED', message: `${name} is not available to the model.` },
          };
        } else if (argError) {
          trace = {
            name,
            arguments: args,
            ok: false,
            source: 'model',
            durationMs: 0,
            result: { ok: false, code: 'INVALID_ARGUMENTS', message: argError },
          };
        } else {
          try {
            const raw: McpToolResult = await this.client.callTool({ name, arguments: args });
            const structured = toolStructured(raw);
            const compact = compactToolResult(name, raw);
            trace = {
              name,
              arguments: args,
              ok: !raw.isError,
              source: 'model',
              durationMs: Date.now() - started,
              result: compact,
            };
            this.afterModelToolCall(name, structured, raw.isError === true);
          } catch (err) {
            trace = {
              name,
              arguments: args,
              ok: false,
              source: 'model',
              durationMs: Date.now() - started,
              result: { ok: false, code: 'TOOL_ERROR', message: err instanceof Error ? err.message : 'Tool failed.' },
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }

        turnTraces.push(trace);
        this.recordTrace(trace);
        this.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name,
          content: JSON.stringify(trace.result),
        });
      }
    }

    return { text: lastText, traces: turnTraces, llmCalls, usage: turnUsage, modelsUsed: turnModels };
  }

  private afterModelToolCall(name: string, structured: Record<string, unknown>, isError: boolean): void {
    if (name === 'preview_order') {
      if (!isError && structured.ok === true && typeof structured.confirmation_id === 'string') {
        this.pendingConfirmationId = structured.confirmation_id;
      } else {
        this.pendingConfirmationId = null;
      }
    } else if (name === 'add_to_cart' && !isError && structured.ok === true) {
      // Any cart edit invalidates a previous preview.
      this.pendingConfirmationId = null;
    }
  }

  // App code, not the model, rebuilds "your usual" through the same MCP tools,
  // so the same policy checks run. It only builds a preview and waits for a yes.
  async rebuildUsual(items: { dish_id: string; quantity: number }[]): Promise<UsualBuildResult> {
    this.pendingConfirmationId = null;
    if (items.length === 0) return { ok: false, preview: null, message: 'There are no past order items to rebuild.' };

    const callApp = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ isError: boolean; structured: Record<string, unknown> }> => {
      const started = Date.now();
      try {
        const raw = await this.client.callTool({ name, arguments: args });
        const structured = toolStructured(raw);
        const trace: ToolTrace = {
          name,
          arguments: args,
          ok: !raw.isError,
          source: 'app',
          durationMs: Date.now() - started,
          result: compactToolResult(name, raw),
        };
        this.recordTrace(trace);
        return { isError: raw.isError === true, structured };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.recordTrace({
          name,
          arguments: args,
          ok: false,
          source: 'app',
          durationMs: Date.now() - started,
          result: { ok: false, code: 'TOOL_ERROR', message },
          error: message,
        });
        return { isError: true, structured: { ok: false, code: 'TOOL_ERROR', message } };
      }
    };

    const failureMessage = (structured: Record<string, unknown>, fallback: string): string =>
      typeof structured.message === 'string' && structured.message ? structured.message : fallback;

    // Clear the current cart first so the cart holds only the usual order.
    const cartRes = await callApp('view_cart', {});
    const cart =
      cartRes.structured.ok === true && cartRes.structured.cart && typeof cartRes.structured.cart === 'object'
        ? (cartRes.structured.cart as Record<string, unknown>)
        : null;
    const existing = cart && Array.isArray(cart.items) ? (cart.items as Record<string, unknown>[]) : [];
    for (const item of existing) {
      const dishId = typeof item.dish_id === 'string' ? item.dish_id : '';
      if (!dishId) continue;
      await callApp('add_to_cart', { dish_id: dishId, quantity: 0, mode: 'set' });
    }

    // Add each usual item through add_to_cart, so diet, allergen, budget, ETA and
    // closed-restaurant checks all run again against the current profile.
    for (const item of items) {
      const res = await callApp('add_to_cart', {
        dish_id: item.dish_id,
        quantity: item.quantity,
        mode: 'add',
      });
      if (res.isError || res.structured.ok !== true) {
        return {
          ok: false,
          preview: null,
          message: failureMessage(res.structured, 'The usual order is blocked by the current limits.'),
        };
      }
    }

    // Preview, and confirm the above-₹2,000 step once if the service asks.
    let preview = await callApp('preview_order', {});
    if (
      preview.structured.ok !== true &&
      preview.structured.requires_reconfirmation === true &&
      typeof preview.structured.total === 'number'
    ) {
      preview = await callApp('preview_order', { acknowledged_total: preview.structured.total });
    }
    if (preview.isError || preview.structured.ok !== true) {
      return {
        ok: false,
        preview: null,
        message: failureMessage(preview.structured, 'The usual order could not be previewed.'),
      };
    }
    const confirmationId = preview.structured.confirmation_id;
    if (typeof confirmationId !== 'string' || !confirmationId) {
      return { ok: false, preview: null, message: 'The usual order preview returned no confirmation.' };
    }
    this.pendingConfirmationId = confirmationId;
    return { ok: true, preview: preview.structured, message: '' };
  }

  // App code, not the model, places the order after the user says an explicit yes.
  async confirmAndPlace(): Promise<PlaceOutcome> {
    if (!this.pendingConfirmationId) {
      return { ok: false, result: {}, error: 'No preview is waiting for confirmation.' };
    }
    const confirmationId = this.pendingConfirmationId;
    this.pendingConfirmationId = null;
    const started = Date.now();
    try {
      const raw = await this.client.callTool({ name: 'place_order', arguments: { confirmation_id: confirmationId } });
      const structured = toolStructured(raw);
      const ok = !raw.isError && structured.ok === true;
      const trace: ToolTrace = {
        name: 'place_order',
        arguments: { confirmation_id: confirmationId },
        ok,
        source: 'app',
        durationMs: Date.now() - started,
        result: ok ? structured : compactToolResult('place_order', raw),
        ...(raw.isError ? { error: 'Tool error.' } : {}),
      };
      this.recordTrace(trace);
      if (ok) {
        const order = (structured.order ?? {}) as Record<string, unknown>;
        this.messages.push({
          role: 'assistant',
          content: `Order placed: ${String(order.id ?? '')}, total ₹${String(order.total ?? '')}, status ${String(order.status ?? 'PLACED')}.`,
        });
      } else {
        this.messages.push({
          role: 'assistant',
          content: `Order was not placed: ${String(structured.message ?? 'unknown error')}.`,
        });
      }
      return { ok, result: structured, trace };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const trace: ToolTrace = {
        name: 'place_order',
        arguments: { confirmation_id: confirmationId },
        ok: false,
        source: 'app',
        durationMs: Date.now() - started,
        result: { ok: false, code: 'TOOL_ERROR', message },
        error: message,
      };
      this.recordTrace(trace);
      return { ok: false, result: {}, error: message, trace };
    }
  }
}
