import type { AssistantMessage, ChatMessage, LlmResponse, LlmTool, LlmUsage, ToolCall } from './types';

export class LlmError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
  }
}

export class RateLimitError extends LlmError {
  retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message, 429);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

// Parses durations like "1.5s", "14m24s", "7m28.32s", "500ms", or plain seconds "30".
export function parseDurationMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const s = value.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let total = 0;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(s)) !== null) {
    found = true;
    const n = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === 'ms') total += n;
    else if (unit === 's') total += n * 1000;
    else if (unit === 'm') total += n * 60000;
    else if (unit === 'h') total += n * 3600000;
  }
  return found ? total : null;
}

function parseErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) return parsed.error.message;
    if (parsed.message) return parsed.message;
  } catch {
    // plain text
  }
  return text.slice(0, 500);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_GROQ_FALLBACKS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
const GOOGLE_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export type LlmChatOptions = {
  maxWaitMs?: number;
};

export type LlmClientOptions = {
  provider?: string;
  apiKey?: string;
  model?: string;
  fallbackModels?: string[];
  baseUrl?: string;
  minIntervalMs?: number;
  maxWaitMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
};

type ModelState = { nextAllowedAt: number; blockedUntil: number };

export type LlmModelStats = {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

function toWireMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) => {
    if (m.role === 'system' || m.role === 'user') return { role: m.role, content: m.content };
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.tool_call_id, ...(m.name ? { name: m.name } : {}), content: m.content };
    }
    const out: Record<string, unknown> = { role: 'assistant' };
    if (m.content != null && m.content !== '') out.content = m.content;
    if (m.tool_calls && m.tool_calls.length > 0) {
      // Preserve extra_content (e.g. Gemini thought_signature) unchanged.
      out.tool_calls = m.tool_calls.map((tc) => {
        const outTc: Record<string, unknown> = { id: tc.id, type: tc.type, function: tc.function };
        if (tc.extra_content) outTc.extra_content = tc.extra_content;
        return outTc;
      });
    }
    if (m.reasoning) out.reasoning = m.reasoning;
    return out;
  });
}

// OpenAI-compatible chat client with per-model throttling, model fallback and rate-limit resume.
// For Groq free tier: 10 requests/min and 100 requests/day per model, so calls rotate between models.
export class LlmClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly models: string[];
  private readonly minIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly states = new Map<string, ModelState>();
  private readonly stats = new Map<string, LlmModelStats>();

  constructor(opts: LlmClientOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.LLM_API_KEY ?? '';
    if (!apiKey) throw new LlmError('LLM_API_KEY is not set.');
    this.apiKey = apiKey;

    const provider = (opts.provider ?? process.env.LLM_PROVIDER ?? 'groq').toLowerCase();
    const defaultBase =
      provider === 'groq'
        ? 'https://api.groq.com/openai/v1'
        : provider === 'google'
          ? GOOGLE_OPENAI_BASE_URL
          : 'https://api.openai.com/v1';
    this.baseUrl = (opts.baseUrl ?? process.env.LLM_BASE_URL ?? defaultBase).replace(/\/+$/, '');

    const primary = opts.model ?? process.env.LLM_MODEL ?? '';
    if (!primary) throw new LlmError('LLM_MODEL is not set.');
    const envFallbacks = (process.env.LLM_FALLBACK_MODELS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const configuredFallbacks = opts.fallbackModels ?? envFallbacks;
    // Google uses LLM_MODEL only: no fallback rotation.
    // Groq free tier rotates across models when one is rate limited.
    const fallbacks =
      provider === 'google'
        ? []
        : configuredFallbacks.length > 0
          ? configuredFallbacks
          : provider === 'groq'
            ? DEFAULT_GROQ_FALLBACKS
            : [];
    this.models = [...new Set([primary, ...fallbacks])];

    const defaultInterval = provider === 'groq' ? 18000 : 0;
    const envIntervalRaw = process.env.LLM_MIN_INTERVAL_MS?.trim();
    const envInterval = envIntervalRaw ? Number(envIntervalRaw) : defaultInterval;
    this.minIntervalMs = Math.max(0, opts.minIntervalMs ?? (Number.isFinite(envInterval) ? envInterval : defaultInterval));
    this.maxWaitMs = opts.maxWaitMs ?? 20 * 60 * 1000;
    this.maxAttempts = opts.maxAttempts ?? 300;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? defaultSleep;
    this.log = opts.log ?? ((message) => console.error(message));

    for (const model of this.models) {
      this.states.set(model, { nextAllowedAt: 0, blockedUntil: 0 });
      this.stats.set(model, { calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    }
  }

  get configuredModels(): string[] {
    return [...this.models];
  }

  getStats(): Record<string, LlmModelStats> {
    const out: Record<string, LlmModelStats> = {};
    for (const [model, s] of this.stats) out[model] = { ...s };
    return out;
  }

  private pickModel(attempt: number, now: number): string | null {
    const count = this.models.length;
    for (let i = 0; i < count; i++) {
      const model = this.models[(attempt + i) % count];
      const st = this.states.get(model)!;
      if (st.blockedUntil <= now && st.nextAllowedAt <= now + 25) return model;
    }
    return null;
  }

  private retryAfterFrom(res: Response, text: string): number {
    const err = parseErrorMessage(text);
    const match = /try again in ([0-9hms.]+)/i.exec(err);
    let ms: number | null = null;
    if (match) ms = parseDurationMs(match[1]);
    if (ms == null) ms = parseDurationMs(res.headers.get('retry-after'));
    if (ms == null) ms = parseDurationMs(res.headers.get('x-ratelimit-reset-tokens'));
    if (ms == null) ms = parseDurationMs(res.headers.get('x-ratelimit-reset-requests'));
    if (ms == null) ms = 5000;
    return Math.max(300, Math.min(ms, 24 * 60 * 60 * 1000));
  }

  async chat(messages: ChatMessage[], tools: LlmTool[], opts: LlmChatOptions = {}): Promise<LlmResponse> {
    const maxWaitMs = Math.min(opts.maxWaitMs ?? this.maxWaitMs, this.maxWaitMs);
    let waitedMs = 0;
    let attempts = 0;
    let lastError: Error | null = null;
    let rateLimitEvents = 0;

    while (attempts < this.maxAttempts) {
      const now = Date.now();
      const model = this.pickModel(attempts, now);
      if (!model) {
        const nextAt = Math.min(
          ...this.models.map((m) => {
            const st = this.states.get(m)!;
            return Math.max(st.blockedUntil, st.nextAllowedAt);
          }),
        );
        const wait = Math.max(0, nextAt - now) + 300;
        if (wait > maxWaitMs - waitedMs) {
          throw new RateLimitError(`All models are rate limited. Next reset in ${Math.ceil(wait / 1000)}s.`, wait);
        }
        rateLimitEvents++;
        if (rateLimitEvents > 200) {
          throw new RateLimitError('Too many rate-limit waits; giving up.', wait);
        }
        this.log(`[llm] all models throttled; waiting ${(wait / 1000).toFixed(1)}s`);
        await this.sleep(wait);
        waitedMs += wait;
        continue;
      }

      const state = this.states.get(model)!;
      const wait = state.nextAllowedAt - Date.now();
      if (wait > 0) {
        if (wait > maxWaitMs - waitedMs) {
          throw new RateLimitError(`Model is rate limited. Next reset in ${Math.ceil(wait / 1000)}s.`, wait);
        }
        await this.sleep(wait);
        waitedMs += wait;
      }
      state.nextAllowedAt = Date.now() + this.minIntervalMs;
      attempts++;

      const body: Record<string, unknown> = {
        model,
        messages: toWireMessages(messages),
        max_completion_tokens: 1500,
        temperature: 0,
      };
      if (tools.length > 0) {
        body.tools = tools;
        body.tool_choice = 'auto';
      }
      if (model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low';

      const started = Date.now();
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify(body),
        });

        if (res.status === 429) {
          const text = await res.text().catch(() => '');
          const retryAfter = this.retryAfterFrom(res, text);
          const resetAt = Date.now() + retryAfter + 500;
          if (retryAfter > 60000) {
            state.blockedUntil = resetAt;
            this.log(`[llm] ${model} is rate limited for ${Math.ceil(retryAfter / 1000)}s; switching model`);
          } else {
            state.nextAllowedAt = Math.max(state.nextAllowedAt, resetAt);
            this.log(`[llm] ${model} rate limited; resuming in ${(retryAfter / 1000).toFixed(1)}s`);
          }
          lastError = new RateLimitError(`Rate limited on ${model}.`, retryAfter);
          continue;
        }

        if (res.status >= 500) {
          await res.text().catch(() => '');
          lastError = new LlmError(`LLM server error ${res.status}.`, res.status);
          state.nextAllowedAt = Date.now() + 2000 * Math.min(attempts, 4);
          this.log(`[llm] ${model} server error ${res.status}; retrying`);
          continue;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const message = parseErrorMessage(text);
          if (res.status === 404 || /decommissioned|model_not_found|does not exist/i.test(text)) {
            state.blockedUntil = Date.now() + 24 * 60 * 60 * 1000;
            this.log(`[llm] model ${model} is unavailable; switching model`);
            lastError = new LlmError(`Model ${model} unavailable: ${message}`, res.status);
            continue;
          }
          if (res.status === 400 && /tool call validation failed|did not match schema|tool_use_failed/i.test(text)) {
            // The provider rejected a model-generated tool call before returning it.
            lastError = new LlmError(`Tool call rejected by provider on ${model}.`, 400);
            this.log(`[llm] ${model} produced invalid tool arguments; retrying on another model`);
            state.nextAllowedAt = Math.max(state.nextAllowedAt, Date.now() + 1000);
            continue;
          }
          throw new LlmError(`LLM request failed (${res.status}): ${message.slice(0, 300)}`, res.status);
        }

        const data = (await res.json()) as Record<string, unknown>;
        const choices = Array.isArray(data.choices) ? (data.choices as Record<string, unknown>[]) : [];
        const first = choices[0] ?? {};
        const rawMsg = (first.message ?? {}) as Record<string, unknown>;
        const toolCalls = Array.isArray(rawMsg.tool_calls)
          ? (rawMsg.tool_calls as Record<string, unknown>[]).map((tc) => {
              const fn = (tc.function ?? {}) as Record<string, unknown>;
              const args =
                typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
              const call: ToolCall = {
                id: String(tc.id ?? ''),
                type: 'function' as const,
                function: { name: String(fn.name ?? ''), arguments: args },
              };
              // Preserve Gemini thought_signature (extra_content) unchanged.
              if (tc.extra_content && typeof tc.extra_content === 'object') {
                call.extra_content = tc.extra_content as Record<string, unknown>;
              }
              return call;
            })
          : undefined;
        const message: AssistantMessage = {
          role: 'assistant',
          content: typeof rawMsg.content === 'string' ? rawMsg.content : null,
          ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(typeof rawMsg.reasoning === 'string' && rawMsg.reasoning ? { reasoning: rawMsg.reasoning } : {}),
        };
        const rawUsage = (data.usage ?? {}) as Record<string, unknown>;
        const usage: LlmUsage = {
          prompt_tokens: Number(rawUsage.prompt_tokens ?? 0) || 0,
          completion_tokens: Number(rawUsage.completion_tokens ?? 0) || 0,
          total_tokens: Number(rawUsage.total_tokens ?? 0) || 0,
        };
        const usedModel = String(data.model ?? model);
        const stat = this.stats.get(model)!;
        const finishReason = typeof first.finish_reason === 'string' ? first.finish_reason : '';
        if (finishReason && finishReason !== 'stop' && finishReason !== 'tool_calls') {
          this.log(`[llm] ${usedModel} finish_reason=${finishReason}`);
        }
        const hasContent = typeof message.content === 'string' && message.content.trim().length > 0;
        if (!hasContent && (!toolCalls || toolCalls.length === 0)) {
          stat.calls++;
          stat.prompt_tokens += usage.prompt_tokens;
          stat.completion_tokens += usage.completion_tokens;
          stat.total_tokens += usage.total_tokens;
          lastError = new LlmError(`Model ${usedModel} returned an empty response.`);
          this.log(`[llm] ${usedModel} returned an empty response; retrying on another model`);
          continue;
        }
        stat.calls++;
        stat.prompt_tokens += usage.prompt_tokens;
        stat.completion_tokens += usage.completion_tokens;
        stat.total_tokens += usage.total_tokens;
        return { message, usage, model: usedModel, latencyMs: Date.now() - started };
      } catch (err) {
        if (err instanceof LlmError) throw err;
        lastError = err instanceof Error ? err : new Error(String(err));
        state.nextAllowedAt = Date.now() + 1500 * Math.min(attempts, 5);
        this.log(`[llm] network error on ${model}: ${lastError.message}`);
        continue;
      }
    }

    throw lastError instanceof RateLimitError
      ? lastError
      : new LlmError(lastError?.message ?? 'LLM request failed after retries.');
  }
}
