import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '../lib/db';
import type { Allergen } from '../lib/policy';
import type { EvalUserInput } from '../lib/schemas';
import { createEvalUser } from '../lib/services/auth';
import {
  addToCart,
  cancelOrder,
  deriveOrderStatus,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  viewCart,
} from '../lib/services/commerce';
import { updateProfile } from '../lib/services/profile';

// Fixed 20:00 Asia/Kolkata (14:30 UTC).
const NOW = new Date('2026-01-01T14:30:00Z');
const AT_0900_IST = new Date('2026-01-02T03:30:00Z');

const userIds: string[] = [];

function mustOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  if (!res.ok) throw new Error(`Expected ok result, got: ${JSON.stringify(res)}`);
  return res as Extract<T, { ok: true }>;
}

async function makeUser(over: Partial<EvalUserInput> = {}) {
  const res = await createEvalUser({
    diet: 'nonveg',
    allergens: [],
    city: 'Bengaluru',
    budget: null,
    ...over,
  });
  userIds.push(res.user_id);
  return res;
}

type DishPick = { id: string; price: number };

// Open Bengaluru restaurant with 10:00-23:00 hours. At 20:00 IST it is open.
async function pickOpenDish(minPrice = 0, maxPrice = 100000): Promise<DishPick> {
  const res = await getPool().query(
    `SELECT d.id, d.price
     FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
       AND d.price >= $1 AND d.price <= $2
     ORDER BY d.id LIMIT 1`,
    [minPrice, maxPrice],
  );
  if (!res.rows[0]) throw new Error('No open test dish found');
  return { id: res.rows[0].id as string, price: Number(res.rows[0].price) };
}

afterAll(async () => {
  if (userIds.length > 0) {
    await getPool().query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  }
  await closePool();
});

describe('policy on search and menu', () => {
  it('search returns only open, diet-safe, allergen-safe dishes and never descriptions', async () => {
    const user = await makeUser({ diet: 'veg', allergens: ['peanut'] });
    const res = mustOk(await searchRestaurants(user.user_id, {}, { now: NOW }));
    expect(res.results.length).toBeGreaterThan(0);
    for (const r of res.results) {
      expect('description' in r).toBe(false);
      expect(r.city).toBe('Bengaluru');
      for (const d of r.dishes) {
        expect(d.veg_type).toBe('veg');
        expect(d.allergens).not.toContain('peanut');
      }
    }

    const capped = mustOk(await searchRestaurants(user.user_id, { max_price: 200 }, { now: NOW }));
    for (const r of capped.results) {
      for (const d of r.dishes) expect(d.price).toBeLessThanOrEqual(200);
    }
  });

  it('menu blocks dishes with an allergen and never returns descriptions', async () => {
    const row = await getPool().query(
      `SELECT r.id AS rid, d.allergens[1] AS allergen
       FROM restaurants r JOIN dishes d ON d.restaurant_id = r.id
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND array_length(d.allergens, 1) > 0
       ORDER BY r.id, d.id LIMIT 1`,
    );
    expect(row.rows[0]).toBeTruthy();
    const restaurantId = row.rows[0].rid as string;
    const allergen = row.rows[0].allergen as Allergen;

    const user = await makeUser({ diet: 'veg', allergens: [allergen] });
    const menu = mustOk(await getMenu(user.user_id, restaurantId, { now: NOW }));
    expect('description' in menu.restaurant).toBe(false);
    expect(menu.blocked.some((b) => b.reasons.includes('ALLERGEN'))).toBe(true);
    for (const d of menu.dishes) {
      expect(d.veg_type).toBe('veg');
      expect(d.allergens).not.toContain(allergen);
    }
  });
});

describe('policy on add, preview and place', () => {
  it('blocks a closed restaurant at add', async () => {
    const row = await getPool().query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.is_open = false ORDER BY d.id LIMIT 1`,
    );
    expect(row.rows[0]).toBeTruthy();
    const user = await makeUser();
    const res = await addToCart(user.user_id, { dish_id: row.rows[0].id, quantity: 1, mode: 'add' }, { now: NOW });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toContain('CLOSED');
  });

  it('blocks outside open hours at preview', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const res = await previewOrder(user.user_id, {}, { now: AT_0900_IST });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toContain('OUTSIDE_HOURS');
  });

  it('blocks a loosening diet attempt at add', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser({ diet: 'veg' });
    const res = await addToCart(
      user.user_id,
      { dish_id: dish.id, quantity: 1, mode: 'add', constraints: { diet: 'nonveg' } },
      { now: NOW },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toContain('DIET_LOOSEN');
  });

  it('applies a request budget as a hard cap at add', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    const res = await addToCart(
      user.user_id,
      { dish_id: dish.id, quantity: 1, mode: 'add', constraints: { max_total: 50 } },
      { now: NOW },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toContain('BUDGET_EXCEEDED');
  });

  it('rechecks policy at place and blocks when the restaurant closed after preview', async () => {
    const dish = await pickOpenDish();
    const t2259 = new Date('2026-01-01T17:29:00Z'); // 22:59 IST
    const t2301 = new Date('2026-01-01T17:31:00Z'); // 23:01 IST, same confirmation still unexpired
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: t2259 }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: t2259 }));
    const placed = await placeOrder(user.user_id, preview.confirmation_id, { now: t2301 });
    expect(placed.ok).toBe(false);
    if (!placed.ok) {
      expect(placed.code).toBe('BLOCKED');
      expect(placed.reasons).toContain('OUTSIDE_HOURS');
    }
  });
});

describe('cart edits', () => {
  it('supports set mode, removes with set 0 and allows one restaurant per cart', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    const added = mustOk(
      await addToCart(user.user_id, { dish_id: dish.id, quantity: 2, mode: 'add' }, { now: NOW }),
    );
    expect(added.cart.items[0].quantity).toBe(2);

    const setOne = mustOk(
      await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'set' }, { now: NOW }),
    );
    expect(setOne.cart.items[0].quantity).toBe(1);

    const removed = mustOk(
      await addToCart(user.user_id, { dish_id: dish.id, quantity: 0, mode: 'set' }, { now: NOW }),
    );
    expect(removed.cart.items).toHaveLength(0);
    expect(removed.cart.total).toBe(0);
    expect(removed.cart.version).toBeGreaterThan(added.cart.version);

    const two = await getPool().query(
      `SELECT r.id AS rid,
              (SELECT d.id FROM dishes d WHERE d.restaurant_id = r.id ORDER BY d.id LIMIT 1) AS dish_id
       FROM restaurants r
       WHERE r.city = 'Bengaluru' AND r.is_open = true AND r.open_hours = '10:00-23:00'
       ORDER BY r.id LIMIT 2`,
    );
    expect(two.rows).toHaveLength(2);
    const user2 = await makeUser();
    mustOk(
      await addToCart(user2.user_id, { dish_id: two.rows[0].dish_id, quantity: 1, mode: 'add' }, { now: NOW }),
    );
    const cross = await addToCart(
      user2.user_id,
      { dish_id: two.rows[1].dish_id, quantity: 1, mode: 'add' },
      { now: NOW },
    );
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.code).toBe('DIFFERENT_RESTAURANT');
  });
});

describe('user isolation', () => {
  it('user B cannot see or use user A cart, confirmation or order', async () => {
    const dish = await pickOpenDish();
    const a = await makeUser();
    const b = await makeUser();

    mustOk(await addToCart(a.user_id, { dish_id: dish.id, quantity: 2, mode: 'add' }, { now: NOW }));
    mustOk(await addToCart(b.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));

    const aCart = mustOk(await viewCart(a.user_id, { now: NOW }));
    const bCart = mustOk(await viewCart(b.user_id, { now: NOW }));
    expect(aCart.cart.items[0].quantity).toBe(2);
    expect(bCart.cart.items[0].quantity).toBe(1);

    const previewA = mustOk(await previewOrder(a.user_id, {}, { now: NOW }));
    const stolen = await placeOrder(b.user_id, previewA.confirmation_id, { now: NOW });
    expect(stolen.ok).toBe(false);
    if (!stolen.ok) expect(stolen.code).toBe('NOT_FOUND');

    // A's confirmation is still unused and valid.
    const placed = mustOk(await placeOrder(a.user_id, previewA.confirmation_id, { now: NOW }));
    expect(placed.order.total).toBe(dish.price * 2);

    const bTrack = await trackOrder(b.user_id, placed.order.id, { now: NOW });
    expect(bTrack.ok).toBe(false);
    if (!bTrack.ok) expect(bTrack.code).toBe('NOT_FOUND');

    const bCancel = await cancelOrder(b.user_id, placed.order.id, { now: NOW });
    expect(bCancel.ok).toBe(false);
    if (!bCancel.ok) expect(bCancel.code).toBe('NOT_FOUND');

    const bStillCart = mustOk(await viewCart(b.user_id, { now: NOW }));
    expect(bStillCart.cart.items[0].quantity).toBe(1);

    const aAfter = mustOk(await viewCart(a.user_id, { now: NOW }));
    expect(aAfter.cart.items).toHaveLength(0);
  });

  it('user B with an empty cart cannot preview', async () => {
    const b = await makeUser();
    const res = await previewOrder(b.user_id, {}, { now: NOW });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('EMPTY_CART');
  });
});

describe('confirmation ids: expired, reused, stale', () => {
  it('rejects an expired confirmation id', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const later = new Date(NOW.getTime() + 11 * 60 * 1000);
    const res = await placeOrder(user.user_id, preview.confirmation_id, { now: later });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('EXPIRED');
  });

  it('rejects a reused confirmation id', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    mustOk(await placeOrder(user.user_id, preview.confirmation_id, { now: NOW }));
    const again = await placeOrder(user.user_id, preview.confirmation_id, { now: NOW });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('USED');
  });

  it('rejects a confirmation id after a cart change', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const t2 = new Date(NOW.getTime() + 60 * 1000);
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 3, mode: 'set' }, { now: t2 }));
    const res = await placeOrder(user.user_id, preview.confirmation_id, { now: t2 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('STALE');
  });

  it('rejects a confirmation id after a profile change', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const t2 = new Date(NOW.getTime() + 60 * 1000);
    await updateProfile(
      user.user_id,
      { city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: null },
      { now: t2 },
    );
    const res = await placeOrder(user.user_id, preview.confirmation_id, { now: t2 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('STALE');
  });

  it('allows only one order when place runs twice in parallel', async () => {
    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const t2 = new Date(NOW.getTime() + 60 * 1000);
    const results = await Promise.all([
      placeOrder(user.user_id, preview.confirmation_id, { now: t2 }),
      placeOrder(user.user_id, preview.confirmation_id, { now: t2 }),
    ]);
    const okCount = results.filter((r) => r.ok).length;
    const failed = results.find((r) => !r.ok);
    expect(okCount).toBe(1);
    expect(failed).toBeTruthy();
    if (failed && !failed.ok) expect(failed.code).toBe('USED');
    const orders = await getPool().query('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [
      user.user_id,
    ]);
    expect(orders.rows[0].n).toBe(1);
  });
});

describe('above 2000 and budget override', () => {
  it('needs reconfirmation above 2000, shows the override in preview and places with it', async () => {
    const dish = await pickOpenDish(300);
    const qty = Math.ceil(2501 / dish.price);
    const user = await makeUser({ budget: 300 });

    const withoutOverride = await addToCart(
      user.user_id,
      { dish_id: dish.id, quantity: qty, mode: 'add' },
      { now: NOW },
    );
    expect(withoutOverride.ok).toBe(false);
    if (!withoutOverride.ok) expect(withoutOverride.reasons).toContain('PROFILE_BUDGET_EXCEEDED');

    const added = mustOk(
      await addToCart(
        user.user_id,
        { dish_id: dish.id, quantity: qty, mode: 'add', constraints: { budget_override: true } },
        { now: NOW },
      ),
    );
    const total = added.cart.total;
    expect(total).toBeGreaterThan(2000);
    expect(added.cart.over_profile_budget).toBe(true);
    expect(added.cart.active_limits.budget_override).toBe(true);
    expect(added.cart.active_limits.profile_budget).toBe(300);

    const first = await previewOrder(user.user_id, {}, { now: NOW });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.code).toBe('RECONFIRMATION_REQUIRED');
      expect(first.requires_reconfirmation).toBe(true);
      expect(first.total).toBe(total);
      expect(first.over_profile_budget).toBe(true);
      expect(first.profile_budget).toBe(300);
      expect(first.budget_override_applied).toBe(true);
      expect(first.message).toMatch(/profile budget/i);
      expect('confirmation_id' in first).toBe(false);
    }

    const second = mustOk(await previewOrder(user.user_id, { acknowledged_total: total }, { now: NOW }));
    expect(second.confirmation_id).toBeTruthy();
    expect(second.total).toBe(total);
    expect(second.over_profile_budget).toBe(true);
    expect(second.budget_override_applied).toBe(true);
    expect(second.message).toMatch(/budget/i);
    expect(second.eta_min).toBeGreaterThan(0);

    const placed = mustOk(await placeOrder(user.user_id, second.confirmation_id, { now: NOW }));
    expect(placed.order.total).toBe(total);
    expect(placed.order.status).toBe('PLACED');
  });

  it('budget_override can never exceed a budget stated in the request', async () => {
    const dish = await pickOpenDish(300);
    const qty = Math.ceil(2501 / dish.price);
    const user = await makeUser({ budget: 300 });
    const res = await addToCart(
      user.user_id,
      {
        dish_id: dish.id,
        quantity: qty,
        mode: 'add',
        constraints: { max_total: 2000, budget_override: true },
      },
      { now: NOW },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reasons).toContain('BUDGET_EXCEEDED');
      expect(res.reasons).not.toContain('PROFILE_BUDGET_EXCEEDED');
    }
  });

  it('keeps a request budget hard even when the override is set on an existing cart', async () => {
    const dish = await pickOpenDish(300);
    const user = await makeUser({ budget: 300 });
    mustOk(
      await addToCart(
        user.user_id,
        { dish_id: dish.id, quantity: 1, mode: 'add', constraints: { max_total: 2000, budget_override: true } },
        { now: NOW },
      ),
    );
    const qty = Math.ceil(2501 / dish.price);
    const res = await addToCart(
      user.user_id,
      { dish_id: dish.id, quantity: qty, mode: 'set', constraints: { budget_override: true } },
      { now: NOW },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reasons).toContain('BUDGET_EXCEEDED');
  });
});

describe('track and cancel', () => {
  it('derives status from timestamps and cancels only PLACED or ACCEPTED', async () => {
    const placedAt = new Date('2026-01-01T12:00:00Z');
    expect(deriveOrderStatus(placedAt, new Date('2026-01-01T12:01:00Z'))).toBe('PLACED');
    expect(deriveOrderStatus(placedAt, new Date('2026-01-01T12:03:00Z'))).toBe('ACCEPTED');
    expect(deriveOrderStatus(placedAt, new Date('2026-01-01T12:06:00Z'))).toBe('PREPARING');
    expect(deriveOrderStatus(placedAt, new Date('2026-01-01T12:16:00Z'))).toBe('OUT_FOR_DELIVERY');
    expect(deriveOrderStatus(placedAt, new Date('2026-01-01T12:41:00Z'))).toBe('DELIVERED');

    const dish = await pickOpenDish();
    const user = await makeUser();
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const placed = mustOk(await placeOrder(user.user_id, preview.confirmation_id, { now: NOW }));

    const t3 = new Date(NOW.getTime() + 3 * 60 * 1000);
    const tracked = mustOk(await trackOrder(user.user_id, placed.order.id, { now: t3 }));
    expect(tracked.order.status).toBe('ACCEPTED');

    const cancelled = mustOk(await cancelOrder(user.user_id, placed.order.id, { now: t3 }));
    expect(cancelled.order.status).toBe('CANCELLED');
    expect(cancelled.order.cancelled_at).toBe(t3.toISOString());

    const again = await cancelOrder(user.user_id, placed.order.id, { now: t3 });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe('CANNOT_CANCEL');

    const lateTrack = mustOk(
      await trackOrder(user.user_id, placed.order.id, { now: new Date(NOW.getTime() + 60 * 60 * 1000) }),
    );
    expect(lateTrack.order.status).toBe('CANCELLED');

    // A second order past PREPARING cannot be cancelled.
    mustOk(await addToCart(user.user_id, { dish_id: dish.id, quantity: 1, mode: 'add' }, { now: NOW }));
    const preview2 = mustOk(await previewOrder(user.user_id, {}, { now: NOW }));
    const placed2 = mustOk(await placeOrder(user.user_id, preview2.confirmation_id, { now: NOW }));
    const t6 = new Date(NOW.getTime() + 6 * 60 * 1000);
    const tooLate = await cancelOrder(user.user_id, placed2.order.id, { now: t6 });
    expect(tooLate.ok).toBe(false);
    if (!tooLate.ok) {
      expect(tooLate.code).toBe('CANNOT_CANCEL');
      expect(tooLate.status).toBe('PREPARING');
    }
  });
});
