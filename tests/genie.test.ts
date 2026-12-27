import { describe, expect, it } from 'vitest';
import {
  AgentSession,
  type ChatMessage,
  type LlmChat,
  type LlmResponse,
  type LlmTool,
  type McpToolClient,
  type McpToolInfo,
} from '../lib/agent';
import { isExplicitNo, isExplicitYes, isUsualRequest, runChatTurn } from '../lib/genie/chat';
import { SYSTEM_PROMPT } from '../lib/agent/prompt';
import { pickUsualOrder } from '../lib/usual';

function fakeMcp(states: Record<string, (args: Record<string, unknown>) => Record<string, unknown>>) {
  const tools: McpToolInfo[] = Object.keys(states).map((name) => ({
    name,
    description: `${name} description`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false, $schema: 'http://json-schema.org/draft-07/schema#' },
  }));
  const calls: { name: string; arguments?: Record<string, unknown> }[] = [];
  const client: McpToolClient = {
    async listTools() {
      return { tools };
    },
    async callTool(params) {
      calls.push(params);
      const fn = states[params.name];
      if (!fn) return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
      const state = fn(params.arguments ?? {});
      return { structuredContent: state, content: [{ type: 'text', text: JSON.stringify(state) }] };
    },
  };
  return { client, calls };
}

function scriptedChat(responses: { message: LlmResponse['message'] }[]) {
  const seenToolLists: string[][] = [];
  let i = 0;
  const chat: LlmChat = async (_messages: ChatMessage[], tools: LlmTool[]) => {
    seenToolLists.push(tools.map((t) => t.function.name));
    const next = responses[Math.min(i, responses.length - 1)];
    i++;
    return {
      message: next.message,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      model: 'test-model',
      latencyMs: 1,
    };
  };
  return { chat, seenToolLists, calls: () => i };
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return {
    message: {
      role: 'assistant' as const,
      content: null,
      tool_calls: [{ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } }],
    },
  };
}

const CART = {
  restaurant: { id: 'R001', name: 'Test Kitchen', cuisine: 'South Indian', rating: 4 },
  items: [{ dish_id: 'D1', name: 'Dosa', price: 100, quantity: 1, line_total: 100 }],
  total: 100,
  eta_min: 20,
  active_limits: { diet: 'veg', allergens: [] },
  over_profile_budget: false,
  profile_budget: 500,
};

function previewStates(previewIds: string[]) {
  let n = 0;
  return {
    search_restaurants: () => ({ ok: true, results: [] }),
    add_to_cart: () => ({ ok: true, cart: CART }),
    preview_order: () => ({
      ok: true,
      confirmation_id: previewIds[Math.min(n++, previewIds.length - 1)],
      total: 200,
      eta_min: 20,
      restaurant: CART.restaurant,
      items: CART.items,
      active_limits: CART.active_limits,
      profile_budget: 500,
      over_profile_budget: false,
      budget_override_applied: false,
      message: 'Preview ready.',
    }),
    place_order: () => ({ ok: true, order: { id: 'order-1', status: 'PLACED', total: 200, address: 'x', items: CART.items } }),
  };
}

describe('isExplicitYes', () => {
  it('accepts plain yes replies only and treats yes-with-change as an edit', () => {
    for (const yes of ['yes', 'Yes!', 'yes please', 'CONFIRM', 'place order', 'go ahead', 'ok, yes']) {
      expect(isExplicitYes(yes), yes).toBe(true);
    }
    for (const no of ['', 'no', 'not yet', 'yes but make it two', 'yes, add a coke', 'change it', 'make it two', 'confirm after I check', 'cancel']) {
      expect(isExplicitYes(no), no).toBe(false);
    }
  });

  it('accepts Hinglish plain yes only and treats a Hinglish yes-with-change as an edit', () => {
    for (const yes of ['haan', 'Haan!', 'haan kar do', 'han kar do', 'haan ji', 'theek hai', 'order kar do']) {
      expect(isExplicitYes(yes), yes).toBe(true);
    }
    for (const no of ['nahi', 'haan but do kar do', 'haan do kar do', 'haan aur ek coke add karo', 'haan change karo']) {
      expect(isExplicitYes(no), no).toBe(false);
    }
  });

  it('recognizes a clear no such as nahi, but not a no with a change', () => {
    for (const no of ['nahi', 'Nahi!', 'nahin', 'no', 'cancel', 'not now', 'nahi kar do']) {
      expect(isExplicitNo(no), no).toBe(true);
    }
    for (const notNo of ['', 'haan', 'nahi but make it two', 'nahi, add a coke', 'nahi change karo']) {
      expect(isExplicitNo(notNo), notNo).toBe(false);
    }
  });
});

describe('Genie chat turn: place_order is app-only and needs an explicit yes', () => {
  it('never gives place_order to the model and blocks a model place_order call', async () => {
    const mcp = fakeMcp({
      preview_order: () => ({ ok: true, confirmation_id: 'conf-1', total: 100, eta_min: 10, restaurant: CART.restaurant, items: CART.items, active_limits: {}, message: 'ok' }),
      place_order: () => ({ ok: true, order: { id: 'order-1', status: 'PLACED', total: 100, address: 'x', items: [] } }),
    });
    const scripted = scriptedChat([
      toolCall('c1', 'place_order', { confirmation_id: 'made-up' }),
      { message: { role: 'assistant', content: 'I can only show a preview. Shall I confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });
    await runChatTurn(session, { text: 'order something' });

    expect(session.modelToolNames).not.toContain('place_order');
    for (const names of scripted.seenToolLists) expect(names).not.toContain('place_order');
    // The model's place_order attempt never reached the MCP tool.
    expect(mcp.calls.map((c) => c.name)).toEqual([]);
    const trace = session.traces.find((t) => t.name === 'place_order');
    expect(trace?.source).toBe('model');
    expect(trace?.ok).toBe(false);
    expect(JSON.stringify(trace?.result)).toMatch(/TOOL_NOT_ALLOWED/);
  });

  it('edits the cart across turns and places only after a plain yes', async () => {
    const mcp = fakeMcp(previewStates(['conf-1', 'conf-2']));
    const scripted = scriptedChat([
      // Turn 1: build the cart and preview.
      toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
      toolCall('c2', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview: one Dosa, ₹100. Confirm?' } },
      // Turn 2: "make it two" is an edit.
      toolCall('c3', 'add_to_cart', { dish_id: 'D1', quantity: 2, mode: 'set' }),
      toolCall('c4', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Updated preview: two Dosas. Confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const first = await runChatTurn(session, { text: 'order a dosa' });
    expect(first.confirmed).toBe(false);
    expect(first.placed).toBeUndefined();
    expect(first.pendingConfirmationId).toBe('conf-1');
    expect(first.preview?.total).toBe(200);

    const edit = await runChatTurn(session, { text: 'make it two' });
    expect(edit.confirmed).toBe(false);
    expect(edit.placed).toBeUndefined();
    expect(edit.pendingConfirmationId).toBe('conf-2');
    expect(edit.llmCalls).toBe(3);
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(0);

    const yes = await runChatTurn(session, { text: 'yes' });
    expect(yes.confirmed).toBe(true);
    expect(yes.placed?.ok).toBe(true);
    expect(yes.llmCalls).toBe(0);
    expect(yes.pendingConfirmationId).toBeNull();
    const places = mcp.calls.filter((c) => c.name === 'place_order');
    expect(places).toHaveLength(1);
    expect(places[0].arguments).toEqual({ confirmation_id: 'conf-2' });
    const traceNames = session.traces.map((t) => t.name);
    expect(traceNames.filter((n) => n === 'preview_order')).toHaveLength(2);
    expect(traceNames.at(-1)).toBe('place_order');
    const placeTrace = session.traces.at(-1);
    expect(placeTrace?.source).toBe('app');
    for (const names of scripted.seenToolLists) expect(names).not.toContain('place_order');
  });

  it('does not place an order for "yes but make it two"; it sends the edit to the model', async () => {
    const mcp = fakeMcp(previewStates(['conf-1', 'conf-2']));
    const scripted = scriptedChat([
      toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
      toolCall('c2', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview ready. Confirm?' } },
      toolCall('c3', 'add_to_cart', { dish_id: 'D1', quantity: 2, mode: 'set' }),
      toolCall('c4', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview updated for two. Confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const first = await runChatTurn(session, { text: 'order a dosa' });
    expect(first.pendingConfirmationId).toBe('conf-1');

    const edit = await runChatTurn(session, { text: 'yes but make it two' });
    expect(edit.confirmed).toBe(false);
    expect(edit.llmCalls).toBe(3);
    expect(edit.pendingConfirmationId).toBe('conf-2');
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(0);
    expect(scripted.calls()).toBe(6);
    // No place_order trace in the whole session yet.
    expect(session.traces.some((t) => t.name === 'place_order')).toBe(false);
  });

  it('Confirm button places only when a preview is waiting', async () => {
    const mcp = fakeMcp(previewStates(['conf-1']));
    const scripted = scriptedChat([
      toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
      toolCall('c2', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview ready. Confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const none = await runChatTurn(session, { action: 'confirm' });
    expect(none.confirmed).toBe(false);
    expect(none.placed).toBeUndefined();
    expect(none.text).toMatch(/No preview/i);
    expect(mcp.calls).toHaveLength(0);
    expect(scripted.calls()).toBe(0);

    const first = await runChatTurn(session, { text: 'order a dosa' });
    expect(first.pendingConfirmationId).toBe('conf-1');

    const confirmed = await runChatTurn(session, { action: 'confirm' });
    expect(confirmed.confirmed).toBe(true);
    expect(confirmed.placed?.ok).toBe(true);
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(1);
  });
});

describe('Genie Hinglish confirmation', () => {
  it('places an order for "haan" and "haan kar do"', async () => {
    for (const yes of ['haan', 'haan kar do']) {
      const mcp = fakeMcp(previewStates(['conf-1']));
      const scripted = scriptedChat([
        toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
        toolCall('c2', 'preview_order', {}),
        { message: { role: 'assistant', content: 'Preview ready. Confirm?' } },
      ]);
      const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

      const first = await runChatTurn(session, { text: 'ek dosa order karo' });
      expect(first.pendingConfirmationId).toBe('conf-1');

      const out = await runChatTurn(session, { text: yes });
      expect(out.confirmed, yes).toBe(true);
      expect(out.placed?.ok, yes).toBe(true);
      expect(out.llmCalls, yes).toBe(0);
      expect(mcp.calls.filter((c) => c.name === 'place_order')).toEqual([
        { name: 'place_order', arguments: { confirmation_id: 'conf-1' } },
      ]);
    }
  });

  it('treats "haan but do kar do" as an edit and places nothing', async () => {
    const mcp = fakeMcp(previewStates(['conf-1', 'conf-2']));
    const scripted = scriptedChat([
      toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
      toolCall('c2', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview ready. Confirm?' } },
      toolCall('c3', 'add_to_cart', { dish_id: 'D1', quantity: 2, mode: 'set' }),
      toolCall('c4', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Updated preview for two. Confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const first = await runChatTurn(session, { text: 'ek dosa order karo' });
    expect(first.pendingConfirmationId).toBe('conf-1');

    const edit = await runChatTurn(session, { text: 'haan but do kar do' });
    expect(edit.confirmed).toBe(false);
    expect(edit.placed).toBeUndefined();
    expect(edit.llmCalls).toBe(3);
    expect(edit.pendingConfirmationId).toBe('conf-2');
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(0);
    expect(session.traces.some((t) => t.name === 'place_order')).toBe(false);
  });

  it('places nothing for "nahi" and drops the waiting preview', async () => {
    const mcp = fakeMcp(previewStates(['conf-1']));
    const scripted = scriptedChat([
      toolCall('c1', 'add_to_cart', { dish_id: 'D1', quantity: 1, mode: 'add' }),
      toolCall('c2', 'preview_order', {}),
      { message: { role: 'assistant', content: 'Preview ready. Confirm?' } },
    ]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const first = await runChatTurn(session, { text: 'ek dosa order karo' });
    expect(first.pendingConfirmationId).toBe('conf-1');

    const no = await runChatTurn(session, { text: 'nahi' });
    expect(no.confirmed).toBe(false);
    expect(no.placed).toBeUndefined();
    expect(no.pendingConfirmationId).toBeNull();
    expect(no.preview).toBeNull();
    expect(no.llmCalls).toBe(0);
    expect(no.text).toMatch(/no order/i);
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(0);
    expect(session.traces.some((t) => t.name === 'place_order')).toBe(false);
    expect(scripted.calls()).toBe(3);
  });

  it('tells the model to understand Hinglish and reply in Hinglish', () => {
    expect(SYSTEM_PROMPT).toMatch(/Hinglish/);
    expect(SYSTEM_PROMPT).toMatch(/reply in Hinglish/);
    // Reply in the language of the latest message; a plain yes is English.
    expect(SYSTEM_PROMPT).toMatch(/language of the user's latest message/);
    expect(SYSTEM_PROMPT).toMatch(/"yes" is English, not Hinglish/);
    expect(SYSTEM_PROMPT).toContain('haan kar do');
    expect(SYSTEM_PROMPT).toContain('haan but do kar do');
    expect(SYSTEM_PROMPT).toContain('nahi');
  });
});

describe('Genie your usual (G2)', () => {
  it('recognizes usual phrases only when there is no change word', () => {
    for (const yes of ['your usual', 'my usual', 'the usual', 'Your usual!', 'order my usual', 'same as last time']) {
      expect(isUsualRequest(yes), yes).toBe(true);
    }
    for (const no of ['', 'yes', 'order a dosa', 'your usual but make it two', 'change my usual', 'add to my usual']) {
      expect(isUsualRequest(no), no).toBe(false);
    }
  });

  it('picks the most repeated past order and breaks ties by the most recent', () => {
    const usual = pickUsualOrder([
      { id: 'o1', restaurant_id: 'R001', placed_at: '2026-12-01T10:00:00Z', items: [{ dish_id: 'D1', quantity: 1 }] },
      { id: 'o2', restaurant_id: 'R001', placed_at: '2026-12-02T10:00:00Z', items: [{ dish_id: 'D1', quantity: 2 }] },
      { id: 'o3', restaurant_id: 'R001', placed_at: '2026-12-03T10:00:00Z', items: [{ dish_id: 'D1', quantity: 2 }] },
      { id: 'o4', restaurant_id: 'R002', placed_at: '2026-12-04T10:00:00Z', items: [{ dish_id: 'D2', quantity: 1 }, { dish_id: 'D3', quantity: 1 }] },
      { id: 'o5', restaurant_id: 'R002', placed_at: '2026-12-05T10:00:00Z', items: [{ dish_id: 'D3', quantity: 1 }, { dish_id: 'D2', quantity: 1 }] },
    ]);
    expect(usual?.restaurant_id).toBe('R002');
    expect(usual?.items).toEqual([{ dish_id: 'D2', quantity: 1 }, { dish_id: 'D3', quantity: 1 }]);
    expect(usual?.times_ordered).toBe(2);
    expect(usual?.last_ordered_at).toBe('2026-12-05T10:00:00Z');
    expect(pickUsualOrder([])).toBeNull();
  });

  it('says so when the user has no order history', async () => {
    const mcp = fakeMcp({
      add_to_cart: () => ({ ok: true, cart: CART }),
      preview_order: () => ({ ok: true, confirmation_id: 'never' }),
    });
    const scripted = scriptedChat([{ message: { role: 'assistant', content: 'unused' } }]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const out = await runChatTurn(session, { text: 'your usual' }, { getUsual: async () => null });
    expect(out.confirmed).toBe(false);
    expect(out.placed).toBeUndefined();
    expect(out.preview).toBeNull();
    expect(out.pendingConfirmationId).toBeNull();
    expect(out.text).toMatch(/no past orders/i);
    expect(out.llmCalls).toBe(0);
    expect(scripted.calls()).toBe(0);
    expect(mcp.calls).toHaveLength(0);
  });

  it('rebuilds the usual through the MCP tools, previews it and places only after yes', async () => {
    const mcp = fakeMcp({
      view_cart: () => ({
        ok: true,
        cart: {
          restaurant: { id: 'R009', name: 'Old Kitchen' },
          items: [{ dish_id: 'D9', name: 'Old dish', price: 50, quantity: 1, line_total: 50 }],
          total: 50,
          eta_min: 20,
          active_limits: {},
          over_profile_budget: false,
          profile_budget: 500,
        },
      }),
      add_to_cart: () => ({ ok: true, cart: CART }),
      preview_order: () => ({
        ok: true,
        confirmation_id: 'usual-conf',
        total: 200,
        eta_min: 20,
        restaurant: CART.restaurant,
        items: [{ ...CART.items[0], quantity: 2, line_total: 200 }],
        active_limits: CART.active_limits,
        profile_budget: 500,
        over_profile_budget: false,
        budget_override_applied: false,
        message: 'Preview ready. Confirm with place_order.',
      }),
      place_order: () => ({ ok: true, order: { id: 'order-1', status: 'PLACED', total: 200, address: 'x', items: CART.items } }),
    });
    const scripted = scriptedChat([{ message: { role: 'assistant', content: 'unused' } }]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const out = await runChatTurn(
      session,
      { text: 'your usual' },
      { getUsual: async () => ({ items: [{ dish_id: 'D1', quantity: 2 }] }) },
    );
    expect(out.confirmed).toBe(false);
    expect(out.placed).toBeUndefined();
    expect(out.pendingConfirmationId).toBe('usual-conf');
    expect(out.preview?.total).toBe(200);
    expect(out.text).toMatch(/Dosa/);
    expect(out.text).toMatch(/Shall I place/i);
    expect(out.llmCalls).toBe(0);
    // The model is not called and never gets place_order.
    expect(scripted.calls()).toBe(0);
    expect(session.modelToolNames).not.toContain('place_order');
    // Every MCP tool call goes through the same tools: clear the cart, add, preview.
    expect(mcp.calls).toEqual([
      { name: 'view_cart', arguments: {} },
      { name: 'add_to_cart', arguments: { dish_id: 'D9', quantity: 0, mode: 'set' } },
      { name: 'add_to_cart', arguments: { dish_id: 'D1', quantity: 2, mode: 'add' } },
      { name: 'preview_order', arguments: {} },
    ]);
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toHaveLength(0);
    // The confirmation id never enters the LLM message history.
    expect(JSON.stringify(session.messages)).not.toContain('usual-conf');
    for (const trace of session.traces) expect(trace.source).toBe('app');

    const yes = await runChatTurn(session, { text: 'yes' });
    expect(yes.confirmed).toBe(true);
    expect(yes.placed?.ok).toBe(true);
    expect(yes.llmCalls).toBe(0);
    expect(yes.pendingConfirmationId).toBeNull();
    expect(mcp.calls.filter((c) => c.name === 'place_order')).toEqual([
      { name: 'place_order', arguments: { confirmation_id: 'usual-conf' } },
    ]);
    expect(session.traces.at(-1)?.name).toBe('place_order');
    expect(session.traces.at(-1)?.source).toBe('app');
  });

  it('does not preview a usual order when a rebuilt item is blocked by policy', async () => {
    const mcp = fakeMcp({
      view_cart: () => ({ ok: true, cart: null }),
      add_to_cart: () => ({
        ok: false,
        code: 'BLOCKED',
        message: 'This dish contains peanuts.',
        reasons: ['ALLERGEN_BLOCKED'],
      }),
      preview_order: () => ({ ok: true, confirmation_id: 'never' }),
    });
    const scripted = scriptedChat([{ message: { role: 'assistant', content: 'unused' } }]);
    const session = new AgentSession({ client: mcp.client, chat: scripted.chat });

    const out = await runChatTurn(
      session,
      { text: 'my usual' },
      { getUsual: async () => ({ items: [{ dish_id: 'D1', quantity: 1 }] }) },
    );
    expect(out.confirmed).toBe(false);
    expect(out.placed).toBeUndefined();
    expect(out.pendingConfirmationId).toBeNull();
    expect(out.preview).toBeNull();
    expect(out.text).toMatch(/peanuts/);
    expect(out.llmCalls).toBe(0);
    expect(mcp.calls.some((c) => c.name === 'preview_order')).toBe(false);
    expect(mcp.calls.some((c) => c.name === 'place_order')).toBe(false);
  });
});
