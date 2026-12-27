'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatEvent } from '@/lib/genie/chat';
import { authHeaders, clearToken, getChatSessionId, getToken, setChatSessionId } from '../_client/api';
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
  address?: string;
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

// Minimal Web Speech API types; the DOM library does not include them.
type SpeechResultLike = { 0?: { transcript?: string }; isFinal?: boolean };
type SpeechResultEventLike = { results: { length: number; [index: number]: SpeechResultLike } };
type SpeechErrorEventLike = { error?: string };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: SpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;
type SpeechWindow = Window & {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
};

// Strip simple markdown so text-to-speech reads plain sentences.
function speechPlain(text: string): string {
  return text
    .replace(/\*\*|__|`|#/g, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function previewSpeech(preview: PreviewView): string {
  const parts: string[] = [];
  parts.push(preview.restaurant?.name ? `Order preview from ${preview.restaurant.name}.` : 'Order preview.');
  if (preview.items && preview.items.length > 0) {
    parts.push(`${preview.items.map((item) => `${item.quantity} ${item.name}`).join(', ')}.`);
  }
  if (preview.total != null) parts.push(`Total ${preview.total} rupees.`);
  if (preview.eta_min != null) parts.push(`ETA ${preview.eta_min} minutes.`);
  if (preview.address) parts.push(`Deliver to ${preview.address}.`);
  if (preview.message) parts.push(preview.message);
  parts.push('Say yes to confirm, or tell me what to change.');
  return speechPlain(parts.join(' '));
}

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
  const [micSupported, setMicSupported] = useState(false);
  const [ttsSupported, setTtsSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [readAloud, setReadAloud] = useState(false);
  const readAloudRef = useRef(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const draftBaseRef = useRef('');
  const finalTextRef = useRef('');
  const wantListenRef = useRef(false);
  const speakingPauseRef = useRef(false);
  const ignoreEndRef = useRef(false);
  const micTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistantTextRef = useRef('');
  const previewRef = useRef<PreviewView | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Voice support is checked in the browser only, so both controls stay hidden
  // on browsers without the Web Speech API and during server rendering.
  useEffect(() => {
    const w = window as SpeechWindow;
    setMicSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    setTtsSupported('speechSynthesis' in window && 'SpeechSynthesisUtterance' in window);
    return () => {
      wantListenRef.current = false;
      if (micTimerRef.current) clearTimeout(micTimerRef.current);
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
      micTimerRef.current = null;
      restartTimerRef.current = null;
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      try {
        rec?.abort();
      } catch {
        // Ignore a recognition that is already closed.
      }
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    };
  }, []);

  useEffect(() => {
    readAloudRef.current = readAloud;
    if (!readAloud && ttsSupported) {
      window.speechSynthesis.cancel();
      resumeAfterSpeech();
    }
  }, [readAloud, ttsSupported]);

  function speak(text: string) {
    if (!readAloudRef.current || !ttsSupported) return;
    const plain = speechPlain(text);
    if (!plain) return;
    const synth = window.speechSynthesis;
    synth.cancel();
    pauseForSpeech();
    const utterance = new SpeechSynthesisUtterance(plain);
    utterance.lang = 'en-IN';
    const done = () => {
      if (!synth.speaking) resumeAfterSpeech();
    };
    utterance.onend = done;
    utterance.onerror = done;
    synth.speak(utterance);
  }

  function renderDraft(sessionFinal: string, interim: string) {
    const parts = [draftBaseRef.current.trim(), finalTextRef.current.trim(), sessionFinal.trim(), interim.trim()];
    setDraft(parts.filter(Boolean).join(' '));
  }

  // Add a finished chunk without repeating text that is already in the box.
  function appendFinal(raw: string) {
    const chunk = raw.trim();
    if (!chunk) return;
    const prev = finalTextRef.current.trim();
    if (!prev) {
      finalTextRef.current = chunk;
      return;
    }
    if (prev.endsWith(chunk)) return;
    if (chunk.startsWith(prev)) {
      finalTextRef.current = chunk;
      return;
    }
    const max = Math.min(prev.length, chunk.length);
    for (let n = max; n > 0; n--) {
      if (prev.slice(-n) === chunk.slice(0, n)) {
        finalTextRef.current = `${prev}${chunk.slice(n)}`;
        return;
      }
    }
    finalTextRef.current = `${prev} ${chunk}`;
  }

  function clearMicTimers() {
    if (micTimerRef.current) clearTimeout(micTimerRef.current);
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    micTimerRef.current = null;
    restartTimerRef.current = null;
  }

  function stopListening(discard = false) {
    wantListenRef.current = false;
    speakingPauseRef.current = false;
    clearMicTimers();
    setListening(false);
    if (discard) ignoreEndRef.current = true;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        if (discard) rec.abort();
        else rec.stop();
      } catch {
        // Ignore a recognition that is already closed.
      }
    }
  }

  function pauseForSpeech() {
    if (!wantListenRef.current) return;
    speakingPauseRef.current = true;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // Ignore a recognition that is already closed.
      }
    }
  }

  function resumeAfterSpeech() {
    if (!speakingPauseRef.current) return;
    if (!wantListenRef.current) {
      speakingPauseRef.current = false;
      return;
    }
    if (ttsSupported && window.speechSynthesis.speaking) return;
    speakingPauseRef.current = false;
    if (!recognitionRef.current) startRecognition();
  }

  function scheduleRestart() {
    if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
    restartTimerRef.current = setTimeout(() => {
      restartTimerRef.current = null;
      if (wantListenRef.current && !speakingPauseRef.current && !recognitionRef.current) {
        startRecognition();
      }
    }, 200);
  }

  // Start one recognition session. onend restarts it while listening stays on.
  function startRecognition() {
    const w = window as SpeechWindow;
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      stopListening();
      return;
    }
    if (recognitionRef.current) return;
    const recognition = new Ctor();
    recognition.lang = 'en-IN';
    recognition.continuous = true;
    recognition.interimResults = true;
    let sessionFinal = '';
    recognition.onresult = (event) => {
      let finals = '';
      let interim = '';
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? '';
        if (result.isFinal) finals += text;
        else interim += text;
      }
      sessionFinal = finals;
      renderDraft(finals, interim);
    };
    recognition.onerror = (event) => {
      const error = event.error ?? '';
      if (error === 'not-allowed' || error === 'audio-capture' || error === 'network') {
        ignoreEndRef.current = false;
        stopListening(true);
      }
    };
    recognition.onend = () => {
      if (recognitionRef.current === recognition) recognitionRef.current = null;
      if (!ignoreEndRef.current) {
        appendFinal(sessionFinal);
        renderDraft('', '');
      }
      ignoreEndRef.current = false;
      if (wantListenRef.current && !speakingPauseRef.current) scheduleRestart();
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      stopListening();
    }
  }

  // The mic only fills the text box. It toggles listening; it never sends a message.
  function toggleMic() {
    if (wantListenRef.current) {
      stopListening();
      return;
    }
    const w = window as SpeechWindow;
    if (!(w.SpeechRecognition || w.webkitSpeechRecognition)) return;
    draftBaseRef.current = draft.trim() ? `${draft.trim()} ` : '';
    finalTextRef.current = '';
    ignoreEndRef.current = false;
    wantListenRef.current = true;
    const speakingNow = ttsSupported && window.speechSynthesis.speaking;
    speakingPauseRef.current = speakingNow;
    clearMicTimers();
    setListening(true);
    if (!speakingNow) startRecognition();
    micTimerRef.current = setTimeout(() => stopListening(), 60000);
  }

  useEffect(() => {
    if (!getToken()) {
      router.replace('/login');
      return;
    }
    const load = async () => {
      const saved = getChatSessionId();
      if (saved) {
        setSessionId(saved);
        const res = await fetch(`/api/chat/session?session_id=${encodeURIComponent(saved)}`, {
          headers: authHeaders(),
        });
        if (res.status === 401) {
          clearToken();
          router.replace('/login');
          return;
        }
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          messages?: { role: 'user' | 'assistant'; text: string }[];
          preview?: PreviewView | null;
        };
        if (res.ok && data.ok) {
          if (Array.isArray(data.messages) && data.messages.length > 0) {
            setMessages(data.messages.map((m) => ({ role: m.role, text: m.text })));
          }
          if (data.preview) {
            previewRef.current = data.preview;
            setPreview(data.preview);
          }
        }
      }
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
        setChatSessionId(ev.session_id);
        break;
      case 'trace':
        patchLast((m) => ({ ...m, traces: [...(m.traces ?? []), ev.trace as TraceItem] }));
        break;
      case 'message':
        assistantTextRef.current = ev.text;
        patchLast((m) => ({ ...m, text: ev.text }));
        break;
      case 'preview':
        previewRef.current = ev.preview as unknown as PreviewView;
        setPreview(ev.preview as unknown as PreviewView);
        break;
      case 'cart':
        setCart((ev.cart as CartView | null) ?? null);
        break;
      case 'order':
        if (ev.order) setOrder(ev.order as unknown as OrderView);
        break;
      case 'done': {
        if (!ev.pending) setPreview(null);
        else if (ev.preview) setPreview(ev.preview as unknown as PreviewView);
        const speechParts: string[] = [];
        if (assistantTextRef.current) speechParts.push(assistantTextRef.current);
        const spokenPreview = ev.pending
          ? ((ev.preview as unknown as PreviewView | null) ?? previewRef.current)
          : null;
        if (spokenPreview) speechParts.push(previewSpeech(spokenPreview));
        if (speechParts.length > 0) speak(speechParts.join(' '));
        break;
      }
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
    stopListening(true);
    setBusy(true);
    assistantTextRef.current = '';
    previewRef.current = null;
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
            {ttsSupported && (
              <button
                type="button"
                className={`secondary voice-toggle${readAloud ? ' active' : ''}`}
                aria-pressed={readAloud}
                onClick={() => setReadAloud((v) => !v)}
              >
                Read aloud: {readAloud ? 'on' : 'off'}
              </button>
            )}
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
                <span className="working" role="status">
                  Genie is working...
                </span>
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
              {preview.address && <div>Deliver to: {renderText(preview.address)}</div>}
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
          {micSupported && (
            <button
              type="button"
              className={`secondary mic-btn${listening ? ' listening' : ''}`}
              aria-pressed={listening}
              aria-label={listening ? 'Stop voice input' : 'Start voice input'}
              disabled={busy}
              onClick={toggleMic}
            >
              {listening ? 'Listening...' : 'Speak'}
            </button>
          )}
          {listening && (
            <span className="muted" role="status">
              Listening...
            </span>
          )}
          <button type="submit" disabled={busy || !draft.trim()}>
            Send
          </button>
        </form>
      </main>

      <aside className={drawerOpen ? 'sidebar' : 'sidebar closed'}>
        <button type="button" className="drawer-toggle" onClick={() => setDrawerOpen((v) => !v)}>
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
