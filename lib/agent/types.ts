export type ToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};

export type SystemMessage = { role: 'system'; content: string };
export type UserMessage = { role: 'user'; content: string };
export type AssistantMessage = {
  role: 'assistant';
  content: string | null;
  tool_calls?: ToolCall[];
  reasoning?: string;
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
