'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatEvent } from '@/lib/genie/chat';
import { authHeaders, clearToken, getToken } from '../_client/api';
import { renderMarkdown, renderText, userMessage } from './_render';

type TraceItem = {
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  source: string;
  durationMs: number;
  result: unknown;
  error?: string;
};

type Msg = { role: 'user' | 'assistant'; text: string; traces?: TraceItem[] };

type CartView = {
  restaurant: { id: string; name: string; cuisine?: string } | null;
  items: { dish_id: string; name: string; quantity: number; price: number; line_total?: number }[];
  total: number;
  eta_min: number | null;
  active_limits: {
    diet?: string;
    allergens?: string[];
    max_total?: number | null;
    profile_budget?: number | null;
    max_eta_min?: number | null;
    budget_override?: boolean;
  };
  over_profile_budget?: boolean;
  profile_budget?: number | null;
};

type PreviewView = {
  restaurant?: { name?: string } | null;
  items?: { name: string; quantity: number; price: number }[];
  total?: number;
  eta_min?: number;
  message?: string;
  profile_budget?: number | null;
  over_profile_budget?: boolean;
  budget_override_applied?: boolean;
};

type OrderView = {
  id: string;
  status: string;
  total?: number;
  address?: string;
  restaurant?: { id: string; name: string } | null;
  items?: { name: string; quantity: number; price: number }[];
};

const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

function limitsText(limits: CartView['active_limits'] | undefined): string {
  if (!limits) return 'none';
  const parts: string[] = [];
  if (limits.diet) parts.push(limits.diet);
  if (limits.allergens && limits.allergens.length > 0) parts.push(`no ${limits.allergens.join(', ')}`);
  if (limits.max_total != null) parts.push(`≤₹${limits.max_total}`);
  if (limits.max_eta_min != null) parts.push(`ETA ≤${limits.max_eta_min} min`);
  if (limits.budget_override) parts.push('budget override');
  return parts.length > 0 ? parts.join(', ') : 'none';
}

function TraceView({ trace }: { trace: TraceItem }) {
  const result = (trace.result && typeof trace.result === 'object' ? trace.result : {}) as Record<string, unknown>;
  const reasons = Array.isArray(result.reasons) ? result.reasons.map(String) : [];
  return (
    <details className="trace">
      <summary>
        {trace.name} {trace.ok ? '✓' : '✗'}
        {trace.source === 'app' ? ' (app)' : ''}
      </summary>
      {reasons.length > 0 && <div>Blocked: {reasons.join(', ')}</div>}
      {!trace.ok && typeof result.message === 'string' && <div>{result.message}</div>}
      <pre>{JSON.stringify({ arguments: trace.arguments, result: trace.result }, null, 2)}</pre>
    </details>
  );
}

export default function ChatPage() {
  const router = useRouter();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [draft, setDraft] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState<CartView | null>(null);
  const [preview, setPreview] = useState<PreviewView | null>(null);
  const [order, setOrder] = useState<OrderView | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!getToken()) {
      router.replace('/login');
      return;
    }
    const load = async () => {
      const res = await fetch('/api/cart', { headers: authHeaders() });
      if (res.status === 401) {
        clearToken();
        router.replace('/login');
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; cart?: CartView };
      if (res.ok && data.ok && data.cart) setCart(data.cart);
    };
    load();
  }, [router]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, busy, preview]);

  const orderId = order?.id;
  useEffect(() => {
    if (!orderId) return;
    let stopped = false;
    let terminal = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    // Fetch streaming so the bearer token goes in a header, not the URL.
    // The server ends each stream before the Vercel function limit; reconnect here.
    const connect = async () => {
      if (stopped || terminal) return;
      controller = new AbortController();
      try {
        const res = await fetch(`/api/track/stream?order_id=${encodeURIComponent(orderId)}`, {
          headers: authHeaders(),
          signal: controller.signal,
        });
        if (res.status === 401) {
          clearToken();
          router.replace('/login');
          return;
        }
        if (!res.ok || !res.body) throw new Error('Tracking stream failed.');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (data) {
              try {
                const parsed = JSON.parse(data) as {
                  ok?: boolean;
                  order?: OrderView;
                  code?: string;
                  message?: string;
                };
                if (event === 'order' && parsed.ok && parsed.order) {
                  if (stopped) return;
                  setOrder(parsed.order);
                  if (parsed.order.status === 'DELIVERED' || parsed.order.status === 'CANCELLED') {
                    terminal = true;
                  }
                } else if (event === 'error') {
                  terminal = true;
                }
              } catch {
                // Ignore a broken event; the next one still works.
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (stopped) return;
      }
      if (!stopped && !terminal) retryTimer = setTimeout(connect, 1500);
    };
    void connect();
    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      controller?.abort();
    };
  }, [orderId, router]);

  function patchLast(fn: (m: Msg) => Msg) {
    setMessages((prev) => {
      const next = [...prev];
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i].role === 'assistant') {
          next[i] = fn(next[i]);
          break;
        }
      }
      return next;
    });
  }

  function handleEvent(ev: ChatEvent) {
    switch (ev.type) {
      case 'session':
        setSessionId(ev.session_id);
        break;
      case 'trace':
        patchLast((m) => ({ ...m, traces: [...(m.traces ?? []), ev.trace as TraceItem] }));
        break;
      case 'message':
        patchLast((m) => ({ ...m, text: ev.text }));
        break;
      case 'preview':
        setPreview(ev.preview as unknown as PreviewView);
        break;
      case 'cart':
        setCart((ev.cart as CartView | null) ?? null);
        break;
      case 'order':
        if (ev.order) setOrder(ev.order as unknown as OrderView);
        break;
      case 'done':
        if (!ev.pending) setPreview(null);
        else if (ev.preview) setPreview(ev.preview as unknown as PreviewView);
        break;
      case 'error':
        patchLast((m) => ({
          ...m,
          text: `${m.text}${m.text ? '\n' : ''}${ev.code === 'RATE_LIMITED' ? 'Model is busy, try again in a few minutes' : ev.message}`,
        }));
        break;
      default:
        break;
    }
  }

  async function send(input: { text?: string; action?: 'confirm' }) {
    if (busy) return;
    setBusy(true);
    if (input.text) {
      setMessages((prev) => [...prev, { role: 'user', text: input.text as string }]);
    } else if (input.action === 'confirm') {
      setMessages((prev) => [...prev, { role: 'user', text: 'yes' }]);
    }
    setMessages((prev) => [...prev, { role: 'assistant', text: '', traces: [] }]);
    setPreview(null);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          session_id: sessionId ?? undefined,
          ...(input.action ? { action: input.action } : {}),
          ...(input.text ? { text: input.text } : {}),
        }),
      });
      if (res.status === 401) {
        clearToken();
        router.replace('/login');
        return;
      }
      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(data.message ?? 'Chat request failed.');
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) {
            try {
              handleEvent(JSON.parse(line) as ChatEvent);
            } catch {
              // Ignore a broken line; the next event still works.
            }
          }
          idx = buffer.indexOf('\n');
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Chat failed.';
      patchLast((m) => ({ ...m, text: m.text || message }));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    setDraft('');
    await send({ text });
  }

  const currentStep = order ? STEPS.indexOf(order.status) : -1;

  return (
    <div className="chat-shell">
      <main className="chat-main">
        <div className="chat-head">
          <strong>Twiggy Genie</strong>
          <div className="row">
            <Link href="/profile">Profile</Link>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                clearToken();
                router.replace('/login');
              }}
            >
              Log out
            </button>
          </div>
        </div>

        <div className="chat-messages">
          {messages.length === 0 && (
            <div className="empty">
              <h1>What are you craving?</h1>
              <p className="muted">I follow your diet, allergies and budget. Nothing is ordered until you say yes.</p>
              <div className="row chips">
                {['Your usual', 'Spicy veg under ₹300', 'Chicken biryani for two', 'A dessert under 150'].map((idea) => (
                  <button key={idea} type="button" className="secondary" disabled={busy} onClick={() => send({ text: idea })}>
                    {idea}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`bubble ${m.role}`}>
              {m.role === 'assistant' && m.traces && m.traces.length > 0 && (
                <div>
                  {m.traces.map((t, ti) => (
                    <TraceView key={ti} trace={t} />
                  ))}
                </div>
              )}
              {m.text && (m.role === 'assistant' ? renderMarkdown(m.text) : m.text)}
              {m.role === 'assistant' && !m.text && busy && i === messages.length - 1 && (
                <span className="muted">Genie is working...</span>
              )}
            </div>
          ))}
          {preview && (
            <div className="preview-card">
              <strong>Order preview</strong>
              {preview.restaurant?.name && <div>{renderText(preview.restaurant.name)}</div>}
              {preview.items && preview.items.length > 0 && (
                <ul>
                  {preview.items.map((item, i) => (
                    <li key={i}>
                      {renderText(item.name)} × {item.quantity} — ₹{item.price * item.quantity}
                    </li>
                  ))}
                </ul>
              )}
              <div>
                Total: ₹{preview.total ?? '?'}
                {preview.eta_min != null ? ` · ETA ${preview.eta_min} min` : ''}
              </div>
              {preview.message && <div className="muted">{userMessage(preview.message)}</div>}
              {!preview.message && preview.over_profile_budget && (
                <div className="muted">Above your profile budget.</div>
              )}

              <div className="row" style={{ marginTop: 10 }}>
                <button type="button" disabled={busy} onClick={() => send({ action: 'confirm' })}>
                  Confirm order
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setPreview(null);
                    setDraft('Change it: ');
                    inputRef.current?.focus();
                  }}
                >
                  Change
                </button>
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <form className="chat-form" onSubmit={onSubmit}>
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="What would you like to order?"
            rows={2}
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (draft.trim() && !busy) {
                  const text = draft.trim();
                  setDraft('');
                  void send({ text });
                }
              }
            }}
          />
          <button type="submit" disabled={busy || !draft.trim()}>
            Send
          </button>
        </form>
      </main>

      <aside className={drawerOpen ? 'sidebar' : 'sidebar closed'}>
        <button type="button" className="drawer-toggle secondary" onClick={() => setDrawerOpen((v) => !v)}>
          {drawerOpen ? 'Hide cart ▾' : `Cart (${cart?.items.length ?? 0}) ▴`}
        </button>

        <section className="panel">
          <h2>Live cart</h2>
          {!cart || cart.items.length === 0 ? (
            <p className="muted">Cart is empty.</p>
          ) : (
            <>
              <div>
                <strong>{cart.restaurant?.name ?? 'Cart'}</strong>
                {cart.eta_min != null && <div className="muted">ETA {cart.eta_min} min</div>}
              </div>
              <table className="cart-table">
                <tbody>
                  {cart.items.map((item) => (
                    <tr key={item.dish_id}>
                      <td>
                        {item.name} × {item.quantity}
                      </td>
                      <td className="num">₹{item.line_total ?? item.price * item.quantity}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="cart-total">
                <span>Total</span>
                <span>₹{cart.total}</span>
              </div>
              <div className="limits">Active limits: {limitsText(cart.active_limits)}</div>
            </>
          )}
        </section>

        <section className="panel">
          <h2>Order tracking</h2>
          {!order ? (
            <p className="muted">No order yet.</p>
          ) : (
            <>
              <div>
                <strong>Order {order.id.slice(0, 8)}</strong>
              </div>
              <div className="muted">
                {order.restaurant?.name ?? ''}
                {order.total != null ? ` · ₹${order.total}` : ''}
              </div>
              {order.status === 'CANCELLED' ? (
                <div className="muted">Order cancelled.</div>
              ) : (
                <div className="steps">
                  {STEPS.map((step, i) => {
                    const cls = order.status === step ? 'step current' : i < currentStep ? 'step done' : 'step';
                    return (
                      <span key={step} className={cls}>
                        {step.replace(/_/g, ' ')}
                      </span>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      </aside>
    </div>
  );
}
