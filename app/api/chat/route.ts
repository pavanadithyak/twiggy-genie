import { authenticateRequest, bearerToken, errorJson, parseJson, zodMessage } from '@/lib/api';
import { chatSchema } from '@/lib/schemas';
import { RateLimitError, toolStructured, type McpToolResult } from '@/lib/agent';
import { runChatTurn, type ChatEvent } from '@/lib/genie/chat';
import { connectMcp, getGenieRecord, newSessionId, type GenieRecord } from '@/lib/genie/server';
import { getUsualOrder } from '@/lib/services/commerce';

export const runtime = 'nodejs';

function originOf(req: Request): string {
  const url = new URL(req.url);
  const proto = req.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? url.host;
  return `${proto}://${host}`;
}

// Streams NDJSON events: session, trace (live), message, preview, cart, order, done, error.
export async function POST(req: Request) {
  const auth = await authenticateRequest(req);
  if (!auth.ok) return auth.response;
  const token = bearerToken(req);
  if (!token) return errorJson('UNAUTHORIZED', 'Missing bearer token.', 401);

  const parsed = await parseJson<unknown>(req);
  if (!parsed.ok) return parsed.response;
  const validated = chatSchema.safeParse(parsed.data);
  if (!validated.success) return errorJson('INVALID_INPUT', zodMessage(validated.error), 400);

  const sessionId = validated.data.session_id ?? newSessionId();
  let record: GenieRecord | null = null;
  try {
    record = await getGenieRecord(auth.userId, sessionId);
    if (record.busy) {
      return errorJson('BUSY', 'A reply is still in progress for this chat.', 409);
    }
    await connectMcp(record, token, originOf(req));
  } catch (err) {
    return errorJson('CHAT_FAILED', err instanceof Error ? err.message : 'Chat failed to start.', 500);
  }
  if (!record) return errorJson('CHAT_FAILED', 'Chat failed to start.', 500);
  const rec = record;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      rec.busy = true;
      const emit = (event: ChatEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Client went away; keep the turn result in session history.
        }
      };
      rec.sink = emit;
      emit({ type: 'session', session_id: sessionId });
      try {
        const outcome = await runChatTurn(
          rec.session,
          {
            text: validated.data.text,
            action: validated.data.action,
          },
          {
            // Scoped to the authenticated user; never taken from request input.
            getUsual: async () => {
              const usual = await getUsualOrder(auth.userId);
              return usual.ok ? usual.usual : null;
            },
          },
        );
        if (outcome.preview) emit({ type: 'preview', preview: outcome.preview });
        if (outcome.placed) {
          const order =
            outcome.placed.result.order && typeof outcome.placed.result.order === 'object'
              ? (outcome.placed.result.order as Record<string, unknown>)
              : null;
          const message =
            typeof outcome.placed.result.message === 'string'
              ? outcome.placed.result.message
              : outcome.placed.error ?? null;
          emit({ type: 'order', ok: outcome.placed.ok, order, message });
        }
        emit({ type: 'message', text: outcome.text });

        // Live cart from the same view_cart MCP tool. Best effort only.
        try {
          if (rec.client) {
            const raw = (await rec.client.callTool({
              name: 'view_cart',
              arguments: {},
            })) as unknown as McpToolResult;
            const structured = toolStructured(raw);
            emit({ type: 'cart', cart: structured.ok === true ? structured.cart ?? null : null });
          }
        } catch {
          // The panel can still load GET /api/cart.
        }

        emit({
          type: 'done',
          pending: outcome.pendingConfirmationId != null,
          preview: outcome.preview,
          llm_calls: outcome.llmCalls,
          usage: outcome.usage,
          models_used: outcome.modelsUsed,
          model_tools: rec.session.modelToolNames,
          llm_by_model: rec.llm.getStats() as unknown as Record<string, unknown>,
        });
      } catch (err) {
        if (err instanceof RateLimitError) {
          emit({
            type: 'error',
            code: 'RATE_LIMITED',
            message: 'Model is busy, try again in a few minutes',
            retry_after_ms: err.retryAfterMs,
          });
        } else {
          emit({
            type: 'error',
            code: 'CHAT_FAILED',
            message: err instanceof Error ? err.message : 'Chat failed.',
          });
        }
      } finally {
        rec.busy = false;
        rec.sink = null;
        rec.lastUsedAt = Date.now();
        try {
          controller.close();
        } catch {
          // Stream was already closed by the client.
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}
