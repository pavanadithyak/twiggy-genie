export type ToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  // Gemini (via OpenAI-compatible endpoint) attaches a thought_signature here.
  // It must be preserved and sent back unchanged, or Gemini returns 400.
  extra_content?: Record<string, unknown>;
};

export type SystemMessage = { role: 'system'; content: string };
export type UserMessage = { role: 'user'; content: string };
export type AssistantMessage = {
  role: 'assistant';
  content: string | null;
  tool_calls?: ToolCall[];
  reasoning?: string;
  // Extra provider metadata attached to this assistant message (for example
  // Gemini thought_signature on tool calls). Not sent to the model; only
  // carried through the client for round-trip preservation.
  extra_content?: Record<string, unknown>;
};
export type ToolMessage = { role: 'tool'; tool_call_id: string; name?: string; content: string };

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export type LlmTool = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type LlmUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

export type LlmResponse = {
  message: AssistantMessage;
  usage: LlmUsage;
  model: string;
  latencyMs: number;
};

export type LlmChat = (messages: ChatMessage[], tools: LlmTool[]) => Promise<LlmResponse>;

export type McpToolInfo = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

export type McpToolResult = {
  isError?: boolean;
  content?: { type?: string; text?: string }[];
  structuredContent?: unknown;
};

export interface McpToolClient {
  listTools(): Promise<{ tools: McpToolInfo[] }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<McpToolResult>;
}

export type ToolTrace = {
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  source: 'model' | 'app';
  durationMs: number;
  result: unknown;
  error?: string;
};
