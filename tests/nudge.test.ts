import { describe, expect, it } from 'vitest';
import { AgentSession } from '../lib/agent';

function fakeMcp(states: Record<string, Record<string, unknown>>) {
  const tools = Object.keys(states).map((name) => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#' },
  }));
  const client = {
    async listTools() { return { tools }; },
    async callTool(params: { name: string }) {
      const state = states[params.name];
      if (!state) return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
      return { structuredContent: state, content: [{ type: 'text', text: JSON.stringify(state) }] };
    },
  };
  return { client };
}

type ScriptedChatMessage = { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>; reasoning?: string; };

function scriptedChat(responses: ScriptedChatMessage[]) {
  let i = 0;
  const seenMessages: Array<Array<{ role: string; content?: string | null }>> = [];
  const chat = async (messages: Array<{ role: string; content?: string | null }>) => {
    seenMessages.push(JSON.parse(JSON.stringify(messages)));
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return {
      message: next,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      model: 'test-model',
      latencyMs: 1,
    };
  };
  return { chat, seenMessages };
}

const STATES = {
  search_restaurants: { ok: true, total_results: 1, results: [{ id: 'R001', name: 'T', cuisine: 'x', rating: 4, eta_min: 10, dishes: [{ id: 'D1', name: 'D', price: 100, veg_type: 'veg', jain_friendly: true, spice_level: 1, allergens: [], eta_min: 10 }] }] },
  add_to_cart: { ok: true, cart: { restaurant: null, items: [], total: 100, eta_min: 10, active_limits: {}, over_profile_budget: false, profile_budget: null } },
  preview_order: { ok: true, confirmation_id: 'c1', total: 100, eta_min: 10, restaurant: { id: 'R001', name: 'T' }, items: [{ dish_id: 'D1', name: 'D', price: 100, quantity: 1, line_total: 100 }], active_limits: {} },
};

const nudgeMessages = (session: AgentSession) =>
  session.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith('NUDGE:'));

describe('AgentSession nudge', () => {
  it('does not nudge in a normal cart flow', async () => {
    const mcp = fakeMcp(STATES);
    const scripted = scriptedChat([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_restaurants', arguments: '{}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'add_to_cart', arguments: '{"dish_id":"D1","quantity":1,"mode":"set"}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'preview_order', arguments: '{}' } }] },
      { role: 'assistant', content: 'Preview ready. Confirm?' },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });
    const turn = await session.sendUserMessage('order something');
    expect(turn.text).toMatch(/preview/i);
    expect(nudgeMessages(session)).toHaveLength(0);
    expect(turn.llmCalls).toBe(4);
  });

  it('does not nudge when the cart flow already started without a preview', async () => {
    const mcp = fakeMcp(STATES);
    const scripted = scriptedChat([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'add_to_cart', arguments: '{"dish_id":"D1","quantity":1,"mode":"set"}' } }] },
      { role: 'assistant', content: 'Added one item. Anything else?' },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });
    await session.sendUserMessage('order something');
    expect(nudgeMessages(session)).toHaveLength(0);
  });

  it('nudges once after a question reply and runs the next tool calls', async () => {
    const mcp = fakeMcp(STATES);
    const scripted = scriptedChat([
      { role: 'assistant', content: 'Here are gluten-free Jain options. Which dish should I add for you?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_restaurants', arguments: '{}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'add_to_cart', arguments: '{"dish_id":"D1","quantity":1,"mode":"set"}' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c3', type: 'function', function: { name: 'preview_order', arguments: '{}' } }] },
      { role: 'assistant', content: 'Preview ready. Confirm?' },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });
    const turn = await session.sendUserMessage('jain food, gluten free');

    expect(turn.text).toMatch(/preview/i);
    expect(nudgeMessages(session)).toHaveLength(1);
    expect(nudgeMessages(session)[0].content).toContain('add_to_cart and preview_order');
    // The next model call saw the nudge and its tool calls ran.
    expect(scripted.seenMessages[1].some((m) => typeof m.content === 'string' && m.content.startsWith('NUDGE:'))).toBe(true);
    expect(session.traces.map((t) => t.name)).toEqual(['search_restaurants', 'add_to_cart', 'preview_order']);
    expect(session.pendingConfirmationId).toBe('c1');
    expect(turn.llmCalls).toBe(5);
  });

  it('nudges only once per session when the model still ends without a preview', async () => {
    const mcp = fakeMcp(STATES);
    const scripted = scriptedChat([
      { role: 'assistant', content: 'Sure! Any particular cuisine or dish you are in the mood for?' },
      { role: 'assistant', content: 'I need one more detail. Which dish do you want?' },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });
    const turn1 = await session.sendUserMessage('something nice');
    expect(nudgeMessages(session)).toHaveLength(1);
    expect(turn1.llmCalls).toBe(2);

    await session.sendUserMessage('make it two');
    expect(nudgeMessages(session)).toHaveLength(1);
  });
});
