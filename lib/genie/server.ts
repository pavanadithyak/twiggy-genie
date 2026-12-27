import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  AgentSession,
  LlmClient,
  type McpToolClient,
  type McpToolInfo,
  type McpToolResult,
} from '../agent';
import type { ChatEvent } from './chat';
import { currentTime } from '../clock';
import { isPendingConfirmationValid, loadChatSession } from './persistence';

export type GenieRecord = {
  userId: string;
  session: AgentSession;
  llm: LlmClient;
  client: Client | null;
  sink: ((event: ChatEvent) => void) | null;
  busy: boolean;
  lastUsedAt: number;
};

type Store = {
  records: Map<string, GenieRecord>;
  llm: LlmClient | null;
};

const STORE_KEY = Symbol.for('twiggy.genie.store');
const MAX_SESSIONS = 200;
const IDLE_MS = 30 * 60 * 1000;

function store(): Store {
  const g = globalThis as unknown as Record<symbol, Store | undefined>;
  if (!g[STORE_KEY]) g[STORE_KEY] = { records: new Map(), llm: null };
  return g[STORE_KEY]!;
}

export function getLlm(): LlmClient {
  const s = store();
  if (!s.llm) s.llm = new LlmClient();
  return s.llm;
}

function keyOf(userId: string, sessionId: string): string {
  return `${userId}:${sessionId}`;
}

export function newSessionId(): string {
  return randomUUID();
}

async function closeRecord(record: GenieRecord): Promise<void> {
  const client = record.client;
  record.client = null;
  if (client) await client.close().catch(() => undefined);
}

async function evictOld(): Promise<void> {
  const s = store();
  const now = Date.now();
  for (const [key, record] of s.records) {
    if (record.busy) continue;
    if (now - record.lastUsedAt > IDLE_MS || s.records.size >= MAX_SESSIONS) {
      s.records.delete(key);
      await closeRecord(record);
    }
    if (s.records.size < MAX_SESSIONS) break;
  }
}

// One in-memory chat session per user and session id.
// The user id is part of the key, so one user can never reach another user's session.
export async function getGenieRecord(userId: string, sessionId: string): Promise<GenieRecord> {
  const s = store();
  const key = keyOf(userId, sessionId);
  const existing = s.records.get(key);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing;
  }
  await evictOld();

  const llm = getLlm();
  let record!: GenieRecord;

  // Calls go to the real MCP server at /mcp with the user's bearer token.
  const adapter: McpToolClient = {
    async listTools() {
      if (!record.client) throw new Error('MCP client is not connected.');
      const res = await record.client.listTools();
      return { tools: res.tools as unknown as McpToolInfo[] };
    },
    async callTool(params) {
      if (!record.client) throw new Error('MCP client is not connected.');
      return (await record.client.callTool({
        name: params.name,
        arguments: params.arguments ?? {},
      })) as unknown as McpToolResult;
    },
  };

  const session = new AgentSession({
    client: adapter,
    // Web chat waits at most 20s for a rate-limited model, then reports busy.
    chat: (messages, tools) => llm.chat(messages, tools, { maxWaitMs: 20000 }),
    onTrace: (trace) => {
      record.sink?.({ type: 'trace', trace });
    },
  });

  // Restore saved history and pending confirmation for this user and session,
  // so a fresh server instance keeps the chat and a waiting preview.
  const stored = await loadChatSession(userId, sessionId);
  if (stored) {
    session.messages.push(...stored.messages);
    // Restore the waiting preview only when its confirmation is still valid.
    if (
      stored.pendingConfirmationId &&
      stored.preview &&
      (await isPendingConfirmationValid(userId, stored.pendingConfirmationId, currentTime()))
    ) {
      session.pendingConfirmationId = stored.pendingConfirmationId;
      session.traces.push({
        name: 'preview_order',
        arguments: {},
        ok: true,
        source: 'app',
        durationMs: 0,
        result: stored.preview,
      });
    }
  }

  record = {
    userId,
    session,
    llm,
    client: null,
    sink: null,
    busy: false,
    lastUsedAt: Date.now(),
  };
  s.records.set(key, record);
  return record;
}

// Opens a fresh MCP connection for this turn. The chat route can be called many times
// for the same session, and every turn sends the user's bearer token.
export async function connectMcp(record: GenieRecord, token: string, origin: string): Promise<void> {
  await closeRecord(record);
  const client = new Client({ name: 'twiggy-genie-web', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  record.client = client;
}

export async function disposeGenieRecord(record: GenieRecord): Promise<void> {
  const s = store();
  for (const [key, value] of s.records) {
    if (value === record) s.records.delete(key);
  }
  await closeRecord(record);
}
