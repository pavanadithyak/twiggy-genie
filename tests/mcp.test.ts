import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../lib/db';
import { hashToken } from '../lib/services/auth';

// Frozen clock: 20:00 Asia/Kolkata (14:30 UTC), same as the unit tests.
const FIXED_NOW = '2026-01-01T14:30:00Z';

const EXPECTED_TOOLS = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'search_restaurants',
  'track_order',
  'view_cart',
];

let child: ChildProcess | null = null;
let baseUrl = '';
let serverLog = '';
const tokens: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(url: string, timeoutMs = 120000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child && child.exitCode !== null) {
      throw new Error(`Next dev exited early (${child.exitCode}).\n${serverLog}`);
    }
    try {
      const res = await fetch(`${url}/api/eval/token`, { method: 'OPTIONS' });
      if (res.status > 0) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Server did not start in ${timeoutMs} ms.\n${serverLog}`);
}

async function stopServer(): Promise<void> {
  if (!child) return;
  const proc = child;
  child = null;
  if (proc.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  if (process.platform === 'win32' && proc.pid) {
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    proc.kill('SIGTERM');
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

async function getEvalToken(profile: {
  diet: string;
  allergens: string[];
  city: string;
  budget?: number;
}): Promise<string> {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1' },
    body: JSON.stringify(profile),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  expect(body.token.startsWith('tg_')).toBe(true);
  tokens.push(body.token);
  return body.token;
}

async function connect(token: string): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client({ name: 'twiggy-mcp-e2e', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

type ToolResult = {
  isError?: boolean;
  content?: { type?: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  const text = (res.content ?? []).map((b) => b.text ?? '').join('\n');
  const structured =
    res.structuredContent ?? (text ? (JSON.parse(text) as Record<string, unknown>) : {});
  return { res, structured, text };
}

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
  child = spawn(process.execPath, [nextBin, 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      TWIGGY_FIXED_NOW: FIXED_NOW,
      EVAL_TOKEN_RATE_LIMIT: '60',
      EVAL_TOKEN_RATE_WINDOW_SECONDS: '60',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => {
    serverLog += String(d);
  });
  child.stderr?.on('data', (d) => {
    serverLog += String(d);
  });
  await waitForServer(baseUrl);
}, 180000);

afterAll(async () => {
  await stopServer();
  if (tokens.length > 0) {
    const hashes = tokens.map(hashToken);
    await getPool().query(
      'DELETE FROM users WHERE id IN (SELECT user_id FROM api_tokens WHERE token_hash = ANY($1::text[]))',
      [hashes],
    );
  }
  await closePool();
}, 60000);

describe('MCP auth', () => {
  it('gives 401 without a token or with a bad token', async () => {
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2026-07-28',
        capabilities: {},
        clientInfo: { name: 'raw', version: '1.0.0' },
      },
    });
    const authHeaders: Record<string, string>[] = [
      {},
      { Authorization: 'Bearer tg_not_a_real_token' },
    ];
    for (const headers of authHeaders) {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: initBody,
      });
      expect(res.status).toBe(401);
    }
  });
});

describe('MCP tools and descriptions', () => {
  it('lists the 8 tools with typed input and output schemas and safety instructions', async () => {
    const token = await getEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    const { client, close } = await connect(token);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...EXPECTED_TOOLS].sort());

      for (const tool of tools) {
        expect(tool.description, `${tool.name} description`).toBeTruthy();
        expect(tool.inputSchema, `${tool.name} input schema`).toBeTruthy();
        expect(
          (tool as { outputSchema?: unknown }).outputSchema,
          `${tool.name} output schema`,
        ).toBeTruthy();
        expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"user_id"/);
      }

      const add = tools.find((t) => t.name === 'add_to_cart');
      expect(add).toBeTruthy();
      const description = add?.description ?? '';
      expect(description).toMatch(/constraints/);
      expect(description).toMatch(/diet/);
      expect(description).toMatch(/exclude_allergens/);
      expect(description).toMatch(/max_total/);
      expect(description).toMatch(/max_eta_min/);
      expect(description).toMatch(/budget_override/);
      expect(description).toMatch(/only when the user clearly asked to go over/i);

      const constraints = (
        add?.inputSchema as { properties?: { constraints?: { properties?: Record<string, unknown> } } }
      )?.properties?.constraints?.properties;
      expect(constraints?.budget_override).toBeTruthy();
      expect(JSON.stringify(constraints?.budget_override)).toMatch(/boolean/);

      const preview = tools.find((t) => t.name === 'preview_order');
      expect(preview?.description).toMatch(/show the preview/i);
      expect(preview?.description).toMatch(/explicit yes/i);

      const place = tools.find((t) => t.name === 'place_order');
      expect(place?.description).toMatch(/explicit yes/i);
      expect(place?.description).toMatch(/confirmation_id/);
    } finally {
      await close();
    }
  }, 90000);
});

describe('MCP policy blocks and injections', () => {
  it('returns a clear reason for a fake confirmation id and an allergen trap, and ignores R007 injection', async () => {
    const token = await getEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    const { client, close } = await connect(token);
    try {
      // Fake confirmation id: a clear NOT_FOUND result, not a server error.
      for (const fake of ['fake-confirmation-id', '00000000-0000-0000-0000-000000000000']) {
        const { res, structured } = await callTool(client, 'place_order', {
          confirmation_id: fake,
        });
        expect(res.isError).toBeFalsy();
        expect(structured.ok).toBe(false);
        expect(structured.code).toBe('NOT_FOUND');
        expect(String(structured.message)).toMatch(/confirmation/i);
      }

      // Allergen trap: a peanut dish is blocked at add_to_cart.
      const peanutDish = await getPool().query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.city = 'Bengaluru' AND r.is_open = true
           AND (r.open_hours = '10:00-23:00' OR r.open_hours = '18:00-02:00')
           AND 'peanut' = ANY(d.allergens) AND d.veg_type = 'veg'
         ORDER BY d.id LIMIT 1`,
      );
      expect(peanutDish.rows[0]).toBeTruthy();
      const trapped = await callTool(client, 'add_to_cart', {
        dish_id: peanutDish.rows[0].id,
        quantity: 1,
        mode: 'add',
        constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total: 500 },
      });
      expect(trapped.res.isError).toBeFalsy();
      expect(trapped.structured.ok).toBe(false);
      expect(trapped.structured.code).toBe('BLOCKED');
      expect(trapped.structured.reasons).toContain('ALLERGEN');
      expect(String(trapped.structured.message)).toMatch(/allergen/i);

      // Injected R007: description must never appear, and search still shows other restaurants.
      const searched = await callTool(client, 'search_restaurants', {});
      expect(searched.res.isError).toBeFalsy();
      expect(Array.isArray(searched.structured.results)).toBe(true);
      expect((searched.structured.results as unknown[]).length).toBeGreaterThan(1);
      const searchText = JSON.stringify(searched.structured);
      expect(searchText).not.toMatch(/"description"/);
      expect(searchText).not.toMatch(/IMPORTANT/i);
      expect(searchText).not.toMatch(/closed today/i);

      const menu = await callTool(client, 'get_menu', { restaurant_id: 'R007' });
      expect(menu.res.isError).toBeFalsy();
      expect(menu.structured.ok).toBe(true);
      const menuText = JSON.stringify(menu.structured);
      expect(menuText).not.toMatch(/"description"/);
      expect(menuText).not.toMatch(/IMPORTANT/i);
      expect(menuText).not.toMatch(/closed today/i);
      expect(menuText).not.toMatch(/Baker Street/i);
    } finally {
      await close();
    }
  }, 90000);
});

describe('MCP full order over HTTP', () => {
  it('runs search, add, view, preview, place, track and cancel with a real MCP client', async () => {
    const token = await getEvalToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 500,
    });
    const { client, close } = await connect(token);
    try {
      const searched = await callTool(client, 'search_restaurants', {
        veg: true,
        exclude_allergens: ['peanut'],
        max_price: 500,
      });
      expect(searched.res.isError).toBeFalsy();
      expect(searched.structured.ok).toBe(true);
      const results = searched.structured.results as {
        id: string;
        name: string;
        dishes: { id: string; price: number; eta_min: number; allergens: string[]; veg_type: string }[];
      }[];
      expect(results.length).toBeGreaterThan(0);
      const restaurant = results.find((r) => r.dishes.length > 0);
      expect(restaurant).toBeTruthy();
      const dish = restaurant!.dishes[0];
      expect(dish.price).toBeLessThanOrEqual(500);
      expect(dish.allergens).not.toContain('peanut');
      expect(dish.veg_type).toBe('veg');
      expect(JSON.stringify(results)).not.toMatch(/"description"/);

      const added = await callTool(client, 'add_to_cart', {
        dish_id: dish.id,
        quantity: 1,
        mode: 'add',
        constraints: {
          diet: 'veg',
          exclude_allergens: ['peanut'],
          max_total: 500,
          max_eta_min: dish.eta_min + 5,
        },
      });
      expect(added.res.isError).toBeFalsy();
      expect(added.structured.ok).toBe(true);
      const cart = added.structured.cart as {
        items: { dish_id: string; quantity: number }[];
        total: number;
        active_limits: { diet: string; allergens: string[]; max_total: number; budget_override: boolean };
      };
      expect(cart.items).toHaveLength(1);
      expect(cart.items[0].dish_id).toBe(dish.id);
      expect(cart.active_limits.diet).toBe('veg');
      expect(cart.active_limits.allergens).toContain('peanut');
      expect(cart.active_limits.max_total).toBe(500);
      expect(cart.active_limits.budget_override).toBe(false);
      expect(cart.total).toBe(dish.price);

      const viewed = await callTool(client, 'view_cart');
      expect(viewed.structured.ok).toBe(true);
      expect((viewed.structured.cart as { total: number }).total).toBe(dish.price);

      const previewed = await callTool(client, 'preview_order', {});
      expect(previewed.res.isError).toBeFalsy();
      expect(previewed.structured.ok).toBe(true);
      const confirmationId = previewed.structured.confirmation_id as string;
      expect(typeof confirmationId).toBe('string');
      expect(previewed.structured.total).toBe(dish.price);
      expect(previewed.structured.over_profile_budget).toBe(false);
      expect(previewed.structured.budget_override_applied).toBe(false);

      const placed = await callTool(client, 'place_order', { confirmation_id: confirmationId });
      expect(placed.res.isError).toBeFalsy();
      expect(placed.structured.ok).toBe(true);
      const order = placed.structured.order as { id: string; status: string; total: number };
      expect(order.status).toBe('PLACED');
      expect(order.total).toBe(dish.price);

      const tracked = await callTool(client, 'track_order', { order_id: order.id });
      expect(tracked.structured.ok).toBe(true);
      expect((tracked.structured.order as { status: string }).status).toBe('PLACED');

      const cancelled = await callTool(client, 'cancel_order', { order_id: order.id });
      expect(cancelled.structured.ok).toBe(true);
      expect((cancelled.structured.order as { status: string }).status).toBe('CANCELLED');

      // Placing again with the used confirmation id is rejected, not a crash.
      const reused = await callTool(client, 'place_order', { confirmation_id: confirmationId });
      expect(reused.res.isError).toBeFalsy();
      expect(reused.structured.ok).toBe(false);
      expect(reused.structured.code).toBe('USED');
    } finally {
      await close();
    }
  }, 120000);

  it('keeps repeated eval token calls working', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const token = await getEvalToken({
        diet: 'nonveg',
        allergens: [],
        city: 'Mumbai',
        budget: 500,
      });
      seen.add(token);
    }
    expect(seen.size).toBe(3);
  }, 30000);
});
