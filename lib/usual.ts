// "Your usual" (G2): find the user's most repeated past order.
// Pure helpers with no DB imports so they are easy to test.

export type PastOrderItem = { dish_id: string; quantity: number };

export type PastOrder = {
  id: string;
  restaurant_id: string;
  placed_at: string;
  items: PastOrderItem[];
};

export type UsualOrder = {
  restaurant_id: string;
  items: PastOrderItem[];
  times_ordered: number;
  last_ordered_at: string;
};

// An order's identity is its restaurant plus its dish quantities, ignoring item order.
function orderKey(order: PastOrder): string {
  const items = [...order.items]
    .map((i) => `${i.dish_id}:${i.quantity}`)
    .sort()
    .join(',');
  return `${order.restaurant_id}|${items}`;
}

// Most repeated order; ties go to the most recently placed one.
export function pickUsualOrder(orders: PastOrder[]): UsualOrder | null {
  const groups = new Map<
    string,
    { restaurant_id: string; items: PastOrderItem[]; times: number; last: number; lastAt: string }
  >();
  for (const order of orders) {
    if (order.items.length === 0) continue;
    const key = orderKey(order);
    const at = new Date(order.placed_at).getTime();
    const time = Number.isFinite(at) ? at : 0;
    const existing = groups.get(key);
    if (!existing) {
      const items = [...order.items]
        .map((i) => ({ dish_id: i.dish_id, quantity: i.quantity }))
        .sort((a, b) => a.dish_id.localeCompare(b.dish_id));
      groups.set(key, {
        restaurant_id: order.restaurant_id,
        items,
        times: 1,
        last: time,
        lastAt: order.placed_at,
      });
      continue;
    }
    existing.times += 1;
    if (time >= existing.last) {
      existing.last = time;
      existing.lastAt = order.placed_at;
    }
  }
  let best: { restaurant_id: string; items: PastOrderItem[]; times: number; last: number; lastAt: string } | null =
    null;
  for (const group of groups.values()) {
    if (
      !best ||
      group.times > best.times ||
      (group.times === best.times && group.last > best.last)
    ) {
      best = group;
    }
  }
  if (!best) return null;
  return {
    restaurant_id: best.restaurant_id,
    items: best.items,
    times_ordered: best.times,
    last_ordered_at: best.lastAt,
  };
}
