import type { McpToolResult } from './types';

export function toolText(result: McpToolResult): string {
  return (result.content ?? []).map((b) => b.text ?? '').join('\n');
}

export function toolStructured(result: McpToolResult): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)) {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = toolText(result);
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // not JSON
    }
  }
  return {};
}

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'description') continue;
      out[k] = stripDescriptions(v);
    }
    return out;
  }
  return value;
}

const FAIL_KEYS = [
  'ok',
  'code',
  'message',
  'reasons',
  'requires_reconfirmation',
  'total',
  'eta_min',
  'max_eta_min',
  'status',
  'profile_budget',
  'over_profile_budget',
  'budget_override',
  'budget_override_applied',
];

function failView(s: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ok: false };
  for (const k of FAIL_KEYS) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  return out;
}

function restaurantView(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const r = value as Record<string, unknown>;
  return { id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating };
}

function dishView(value: unknown): Record<string, unknown> {
  const d = value as Record<string, unknown>;
  return {
    id: d.id,
    name: d.name,
    price: d.price,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: d.allergens,
    eta_min: d.eta_min,
  };
}

function cartItemView(value: unknown): Record<string, unknown> {
  const i = value as Record<string, unknown>;
  return {
    dish_id: i.dish_id,
    name: i.name,
    quantity: i.quantity,
    price: i.price,
    line_total: i.line_total,
  };
}

function cartView(cart: unknown): Record<string, unknown> {
  const c = cart as Record<string, unknown>;
  return {
    restaurant: c.restaurant ? restaurantView(c.restaurant) : null,
    items: Array.isArray(c.items) ? c.items.map(cartItemView) : [],
    total: c.total,
    eta_min: c.eta_min,
    active_limits: c.active_limits,
    over_profile_budget: c.over_profile_budget,
    profile_budget: c.profile_budget,
  };
}

// Compact tool output so prompts stay small and safe. Never includes restaurant descriptions.
// preview_order confirmation ids are withheld from the model; app code keeps them.
export function compactToolResult(name: string, result: McpToolResult): unknown {
  if (result.isError) {
    return { ok: false, code: 'TOOL_ERROR', message: toolText(result) || 'Tool error.' };
  }
  const s = toolStructured(result);
  if (s.ok !== true) return failView(s);

  switch (name) {
    case 'search_restaurants': {
      const results = Array.isArray(s.results) ? (s.results as unknown[]) : [];
      return {
        ok: true,
        total_results: results.length,
        results: results.slice(0, 3).map((value) => {
          const r = value as Record<string, unknown>;
          const dishes = Array.isArray(r.dishes) ? (r.dishes as unknown[]) : [];
          return {
            ...(restaurantView(r) as Record<string, unknown>),
            eta_min: r.eta_min,
            dishes: dishes.slice(0, 4).map(dishView),
          };
        }),
      };
    }
    case 'get_menu': {
      const dishes = Array.isArray(s.dishes) ? (s.dishes as unknown[]) : [];
      const blocked = Array.isArray(s.blocked) ? (s.blocked as unknown[]) : [];
      return {
        ok: true,
        restaurant: s.restaurant,
        dishes: dishes.slice(0, 8).map(dishView),
        blocked_count: blocked.length,
        blocked: blocked.slice(0, 6).map((value) => {
          const b = value as Record<string, unknown>;
          return { name: b.name, reasons: b.reasons };
        }),
      };
    }
    case 'add_to_cart':
      return {
        ok: true,
        cart: cartView(s.cart),
        next_step: 'Call preview_order now, then show its preview and ask the user to confirm.',
      };
    case 'view_cart':
      return { ok: true, cart: cartView(s.cart) };
    case 'preview_order':
      return {
        ok: true,
        total: s.total,
        eta_min: s.eta_min,
        restaurant: restaurantView(s.restaurant),
        items: Array.isArray(s.items) ? s.items.map(cartItemView) : [],
        address: s.address,
        active_limits: s.active_limits,
        profile_budget: s.profile_budget,
        over_profile_budget: s.over_profile_budget,
        budget_override_applied: s.budget_override_applied,
        message: s.message,
      };
    case 'place_order':
    case 'track_order':
    case 'cancel_order': {
      const order = s.order as Record<string, unknown> | undefined;
      if (!order) return stripDescriptions(s);
      return {
        ok: true,
        order: {
          id: order.id,
          status: order.status,
          total: order.total,
          address: order.address,
          restaurant: order.restaurant ? restaurantView(order.restaurant) : null,
          items: Array.isArray(order.items) ? order.items.map(cartItemView) : [],
        },
      };
    }
    default:
      return stripDescriptions(s);
  }
}
