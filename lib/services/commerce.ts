import type { Pool, PoolClient } from 'pg';
import {
  CONFIRMATION_TTL_MINUTES,
  MAX_CART_QUANTITY,
  ORDER_STATUS_MINUTES,
  RECONFIRM_ABOVE_TOTAL,
  TRAVEL_SPEED_KMH,
} from '../config';
import { currentTime } from '../clock';
import { getPool, withTransaction } from '../db';
import { cartEtaMinutes, dishEtaMinutes } from '../eta';
import {
  checkBudget,
  checkDish,
  checkPreviewConfirmation,
  effectiveAllergens,
  effectiveDiet,
  isOpenAt,
  type Diet,
  type Dish,
  type Limits,
  type Profile,
  type ReasonCode,
  type Restaurant,
} from '../policy';
import type { AddToCartInput, PreviewInput, SearchInput } from '../schemas';
import { pickUsualOrder, type PastOrder, type UsualOrder } from '../usual';
import { loadProfile, toPolicyProfile, type StoredProfile } from './profile';

type Queryable = Pool | PoolClient;

export type ServiceOptions = { now?: Date };

export type Fail = {
  ok: false;
  code: string;
  message: string;
  reasons?: ReasonCode[];
  requires_reconfirmation?: boolean;
  [key: string]: unknown;
};

type DbDish = Dish & { restaurant_id: string };

type DbRestaurant = Restaurant & { price_band?: number };

type CartRow = {
  id: string;
  user_id: string;
  restaurant_id: string | null;
  version: number;
  limits: unknown;
};

type CartItemRow = { dish: DbDish; quantity: number };

type CartData = {
  cart: CartRow & { limits: Limits };
  restaurant: DbRestaurant | null;
  items: CartItemRow[];
  total: number;
  etaRaw: number | null;
};

export type RestaurantPublic = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  price_band?: number;
};

export type DishPublic = {
  id: string;
  name: string;
  veg_type: Dish['veg_type'];
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
  eta_min: number;
};

export type CartItemView = {
  dish_id: string;
  name: string;
  quantity: number;
  price: number;
  line_total: number;
  veg_type: Dish['veg_type'];
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  eta_min: number;
};

export type ActiveLimitsView = {
  diet: Diet;
  allergens: string[];
  max_total: number | null;
  profile_budget: number | null;
  max_eta_min: number | null;
  budget_override: boolean;
};

export type CartView = {
  restaurant: RestaurantPublic | null;
  items: CartItemView[];
  total: number;
  eta_min: number | null;
  version: number;
  active_limits: ActiveLimitsView;
  over_profile_budget: boolean;
  profile_budget: number | null;
};

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';

export type OrderItemView = {
  dish_id: string;
  name: string;
  price: number;
  quantity: number;
  line_total: number;
};

export type OrderView = {
  id: string;
  status: OrderStatus;
  placed_at: string;
  cancelled_at: string | null;
  total: number;
  address: string;
  restaurant: RestaurantPublic | null;
  items: OrderItemView[];
};

const DIET_RANK: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code: string, message: string, extra: Partial<Fail> = {}): Fail {
  return { ok: false, code, message, ...extra };
}

export function roundEta(minutes: number | null): number | null {
  return minutes === null ? null : Math.ceil(minutes);
}

export function explainReasons(reasons: ReasonCode[]): string {
  const unique = [...new Set(reasons)];
  const text: Record<ReasonCode, string> = {
    DIET_VIOLATION: 'The dish does not fit the diet.',
    DIET_LOOSEN: 'The request tries to loosen the profile diet.',
    ALLERGEN: 'The dish contains an allergen for this user.',
    ALLERGEN_DATA_MISSING: 'The dish has no allergen data.',
    CLOSED: 'The restaurant is closed.',
    OUTSIDE_HOURS: 'The restaurant is outside its open hours.',
    BUDGET_EXCEEDED: 'The total is above the budget stated in the request.',
    PROFILE_BUDGET_EXCEEDED: 'The total is above the profile budget and budget_override is not set.',
    ETA_EXCEEDED: 'The ETA is above the limit for this order.',
  };
  return unique.map((r) => text[r]).join(' ');
}

export function deriveOrderStatus(placedAt: Date, now: Date): OrderStatus {
  const minutes = (now.getTime() - placedAt.getTime()) / 60000;
  if (minutes < ORDER_STATUS_MINUTES.accepted) return 'PLACED';
  if (minutes < ORDER_STATUS_MINUTES.preparing) return 'ACCEPTED';
  if (minutes < ORDER_STATUS_MINUTES.out_for_delivery) return 'PREPARING';
  if (minutes < ORDER_STATUS_MINUTES.delivered) return 'OUT_FOR_DELIVERY';
  return 'DELIVERED';
}

function mapRestaurant(row: Record<string, unknown>): DbRestaurant {
  const out: DbRestaurant = {
    id: String(row.id),
    name: String(row.name),
    city: String(row.city),
    cuisine: String(row.cuisine),
    lat: Number(row.lat),
    lng: Number(row.lng),
    rating: Number(row.rating),
    open_hours: String(row.open_hours),
    is_open: Boolean(row.is_open),
  };
  if (row.price_band !== undefined && row.price_band !== null) out.price_band = Number(row.price_band);
  return out;
}

function toRestaurantPublic(r: DbRestaurant): RestaurantPublic {
  const out: RestaurantPublic = {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    rating: r.rating,
  };
  if (r.price_band !== undefined) out.price_band = r.price_band;
  return out;
}

function mapDish(row: Record<string, unknown>): DbDish {
  return {
    id: String(row.id),
    restaurant_id: String(row.restaurant_id),
    name: String(row.name),
    veg_type: row.veg_type as Dish['veg_type'],
    jain_friendly: Boolean(row.jain_friendly),
    spice_level: Number(row.spice_level),
    allergens: (row.allergens as string[] | null) ?? [],
    price: Number(row.price),
    prep_minutes: Number(row.prep_minutes),
    rating: row.rating === undefined || row.rating === null ? undefined : Number(row.rating),
  };
}

const DISH_COLUMNS =
  'id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating';
// Never select restaurants.description.
const RESTAURANT_COLUMNS = 'id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band';

async function fetchRestaurant(db: Queryable, restaurantId: string): Promise<DbRestaurant | null> {
  const res = await db.query(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id = $1`, [restaurantId]);
  return res.rows[0] ? mapRestaurant(res.rows[0] as Record<string, unknown>) : null;
}

async function fetchDish(db: Queryable, dishId: string): Promise<DbDish | null> {
  const res = await db.query(`SELECT ${DISH_COLUMNS} FROM dishes WHERE id = $1`, [dishId]);
  return res.rows[0] ? mapDish(res.rows[0] as Record<string, unknown>) : null;
}

function parseLimits(value: unknown): Limits {
  if (!value || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const limits: Limits = {};
  if (typeof v.diet === 'string' && v.diet in DIET_RANK) limits.diet = v.diet as Diet;
  if (Array.isArray(v.exclude_allergens)) {
    limits.exclude_allergens = v.exclude_allergens.filter((x): x is string => typeof x === 'string');
  }
  if (typeof v.max_total === 'number') limits.max_total = v.max_total;
  if (typeof v.max_eta_min === 'number') limits.max_eta_min = v.max_eta_min;
  if (v.budget_override === true) limits.budget_override = true;
  return limits;
}

function serializeLimits(limits: Limits): string {
  const out: Record<string, unknown> = {};
  if (limits.diet) out.diet = limits.diet;
  if (limits.exclude_allergens && limits.exclude_allergens.length > 0) out.exclude_allergens = limits.exclude_allergens;
  if (limits.max_total != null) out.max_total = limits.max_total;
  if (limits.max_eta_min != null) out.max_eta_min = limits.max_eta_min;
  if (limits.budget_override === true) out.budget_override = true;
  return JSON.stringify(out);
}

function mergeLimits(existing: Limits, incoming: Limits | undefined): Limits {
  const merged: Limits = {
    diet: existing.diet ?? null,
    exclude_allergens: existing.exclude_allergens ? [...existing.exclude_allergens] : null,
    max_total: existing.max_total ?? null,
    max_eta_min: existing.max_eta_min ?? null,
    budget_override: existing.budget_override === true,
  };
  if (!incoming) return merged;

  if (incoming.diet) {
    const candidates = [merged.diet, incoming.diet].filter((d): d is Diet => d != null);
    merged.diet = candidates.reduce((a, b) => (DIET_RANK[b] > DIET_RANK[a] ? b : a));
  }
  if (incoming.exclude_allergens) {
    merged.exclude_allergens = [
      ...new Set([...(merged.exclude_allergens ?? []), ...incoming.exclude_allergens]),
    ];
  }
  if (incoming.max_total !== undefined) merged.max_total = incoming.max_total ?? null;
  if (incoming.max_eta_min !== undefined) merged.max_eta_min = incoming.max_eta_min ?? null;
  if (incoming.budget_override !== undefined) merged.budget_override = incoming.budget_override === true;
  return merged;
}

function activeLimits(profile: StoredProfile, limits: Limits): ActiveLimitsView {
  const policy = toPolicyProfile(profile);
  return {
    diet: effectiveDiet(policy, limits).diet,
    allergens: effectiveAllergens(policy, limits),
    max_total: limits.max_total ?? null,
    profile_budget: profile.budget,
    max_eta_min: limits.max_eta_min ?? null,
    budget_override: limits.budget_override === true,
  };
}

async function loadCartRow(db: Queryable, userId: string, forUpdate = false): Promise<CartRow | null> {
  const res = await db.query(
    `SELECT id, user_id, restaurant_id, version, limits FROM carts WHERE user_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [userId],
  );
  return res.rows[0] ? (res.rows[0] as CartRow) : null;
}

async function loadCartItems(db: Queryable, cartId: string): Promise<CartItemRow[]> {
  const res = await db.query(
    `SELECT ci.quantity, d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly,
            d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating
     FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
     WHERE ci.cart_id = $1 ORDER BY ci.dish_id`,
    [cartId],
  );
  return res.rows.map((row) => ({
    dish: mapDish(row as Record<string, unknown>),
    quantity: Number((row as { quantity: number }).quantity),
  }));
}

async function loadCartData(
  db: Queryable,
  profile: LoadedProfile,
  now: Date,
  forUpdate = false,
): Promise<CartData | null> {
  const cartRow = await loadCartRow(db, profile.userId, forUpdate);
  if (!cartRow) return null;
  const cart = { ...cartRow, limits: parseLimits(cartRow.limits) };
  const items = await loadCartItems(db, cart.id);
  const restaurant = cart.restaurant_id ? await fetchRestaurant(db, cart.restaurant_id) : null;
  const total = items.reduce((sum, i) => sum + i.dish.price * i.quantity, 0);
  let etaRaw: number | null = null;
  if (restaurant && items.length > 0) {
    etaRaw = cartEtaMinutes(
      items.map((i) => i.dish),
      { lat: profile.lat, lng: profile.lng },
      restaurant,
      TRAVEL_SPEED_KMH,
    );
  }
  return { cart, restaurant, items, total, etaRaw };
}

// StoredProfile plus the internal user id. Never exposed to tools.
type LoadedProfile = StoredProfile & { userId: string };

async function loadUserProfile(db: Queryable, userId: string): Promise<LoadedProfile | null> {
  const p = await loadProfile(userId, db);
  return p ? { ...p, userId } : null;
}

function itemsView(items: CartItemRow[], profile: StoredProfile, restaurant: DbRestaurant | null): CartItemView[] {
  return items.map((item) => ({
    dish_id: item.dish.id,
    name: item.dish.name,
    quantity: item.quantity,
    price: item.dish.price,
    line_total: item.dish.price * item.quantity,
    veg_type: item.dish.veg_type,
    spice_level: item.dish.spice_level,
    allergens: [...(item.dish.allergens ?? [])],
    prep_minutes: item.dish.prep_minutes,
    eta_min:
      restaurant === null
        ? 0
        : Math.ceil(
            dishEtaMinutes(item.dish, { lat: profile.lat, lng: profile.lng }, restaurant, TRAVEL_SPEED_KMH),
          ),
  }));
}

function toCartView(profile: StoredProfile, data: CartData | null): CartView {
  if (!data) {
    return {
      restaurant: null,
      items: [],
      total: 0,
      eta_min: null,
      version: 0,
      active_limits: activeLimits(profile, {}),
      over_profile_budget: false,
      profile_budget: profile.budget,
    };
  }
  const items = itemsView(data.items, profile, data.restaurant);
  return {
    restaurant: data.restaurant ? toRestaurantPublic(data.restaurant) : null,
    items,
    total: data.total,
    eta_min: roundEta(data.etaRaw),
    version: data.cart.version,
    active_limits: activeLimits(profile, data.cart.limits),
    over_profile_budget: profile.budget != null && data.total > profile.budget,
    profile_budget: profile.budget,
  };
}

function policyCtx(profile: StoredProfile, now: Date) {
  return {
    now,
    userPoint: { lat: profile.lat, lng: profile.lng },
    speedKmh: TRAVEL_SPEED_KMH,
  };
}

// ---------------------------------------------------------------------------
// Search and menu
// ---------------------------------------------------------------------------

export type SearchResult = {
  ok: true;
  results: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    price_band?: number;
    eta_min: number;
    dishes: DishPublic[];
  }[];
};

export async function searchRestaurants(
  userId: string,
  input: SearchInput,
  opts: ServiceOptions = {},
): Promise<SearchResult | Fail> {
  const now = opts.now ?? currentTime();
  const pool = getPool();
  const profile = await loadUserProfile(pool, userId);
  if (!profile) return fail('PROFILE_REQUIRED', 'Set a profile before searching.');
  const policy = toPolicyProfile(profile);

  const limits: Limits = {
    exclude_allergens: input.exclude_allergens ?? null,
    max_total: input.max_price ?? null,
    max_eta_min: input.max_eta_min ?? null,
  };
  // veg=true tightens to at least veg. veg=false does not loosen the profile.
  if (input.veg === true) {
    limits.diet = DIET_RANK[profile.diet] >= DIET_RANK.veg ? profile.diet : 'veg';
  }

  const res = await pool.query(
    `SELECT r.id AS r_id, r.name AS r_name, r.city AS r_city, r.cuisine AS r_cuisine,
            r.lat AS r_lat, r.lng AS r_lng, r.rating AS r_rating, r.open_hours AS r_open_hours,
            r.is_open AS r_is_open, r.price_band AS r_price_band,
            d.id AS id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level,
            d.allergens, d.price, d.prep_minutes, d.rating AS d_rating
     FROM restaurants r JOIN dishes d ON d.restaurant_id = r.id
     WHERE lower(r.city) = lower($1)`,
    [profile.city],
  );

  const groups = new Map<
    string,
    { restaurant: DbRestaurant; dishes: { dish: DbDish; eta: number }[] }
  >();

  for (const row of res.rows as Record<string, unknown>[]) {
    const restaurant = mapRestaurant({
      id: row.r_id,
      name: row.r_name,
      city: row.r_city,
      cuisine: row.r_cuisine,
      lat: row.r_lat,
      lng: row.r_lng,
      rating: row.r_rating,
      open_hours: row.r_open_hours,
      is_open: row.r_is_open,
      price_band: row.r_price_band,
    });
    if (!isOpenAt(restaurant, now).open) continue;
    if (input.cuisine && restaurant.cuisine.toLowerCase() !== input.cuisine.toLowerCase()) continue;
    if (input.min_rating != null && restaurant.rating < input.min_rating) continue;

    const dish = mapDish({ ...row, rating: row.d_rating });
    const dishRating = dish.rating ?? 0;
    const check = checkDish(policy, limits, dish, restaurant, policyCtx(profile, now));
    if (!check.ok) continue;
    const eta = dishEtaMinutes(dish, { lat: profile.lat, lng: profile.lng }, restaurant, TRAVEL_SPEED_KMH);

    const group = groups.get(restaurant.id) ?? { restaurant, dishes: [] };
    group.dishes.push({ dish: { ...dish, rating: dishRating }, eta });
    groups.set(restaurant.id, group);
  }

  const results = [...groups.values()]
    .map((g) => {
      const dishes = g.dishes
        .sort((a, b) => (b.dish.rating ?? 0) - (a.dish.rating ?? 0) || a.eta - b.eta || a.dish.price - b.dish.price)
        .slice(0, 5)
        .map(({ dish, eta }) => ({
          id: dish.id,
          name: dish.name,
          veg_type: dish.veg_type,
          jain_friendly: dish.jain_friendly,
          spice_level: dish.spice_level,
          allergens: [...(dish.allergens ?? [])],
          price: dish.price,
          prep_minutes: dish.prep_minutes,
          rating: dish.rating ?? 0,
          eta_min: Math.ceil(eta),
        }));
      const etaMin = Math.ceil(Math.min(...g.dishes.map((d) => d.eta)));
      return { ...toRestaurantPublic(g.restaurant), eta_min: etaMin, dishes };
    })
    .sort((a, b) => b.rating - a.rating || a.eta_min - b.eta_min || a.id.localeCompare(b.id))
    .slice(0, 20);

  return { ok: true, results };
}

export type MenuResult = {
  ok: true;
  restaurant: RestaurantPublic & { open: boolean; open_reason?: 'CLOSED' | 'OUTSIDE_HOURS' };
  dishes: DishPublic[];
  blocked: { id: string; name: string; price: number; veg_type: Dish['veg_type']; reasons: ReasonCode[] }[];
};

export async function getMenu(
  userId: string,
  restaurantId: string,
  opts: ServiceOptions = {},
): Promise<MenuResult | Fail> {
  const now = opts.now ?? currentTime();
  const pool = getPool();
  const profile = await loadUserProfile(pool, userId);
  if (!profile) return fail('PROFILE_REQUIRED', 'Set a profile before viewing a menu.');
  const restaurant = await fetchRestaurant(pool, restaurantId);
  if (!restaurant) return fail('NOT_FOUND', 'Restaurant not found.');

  const policy = toPolicyProfile(profile);
  const limits: Limits = {};
  const res = await pool.query(`SELECT ${DISH_COLUMNS} FROM dishes WHERE restaurant_id = $1 ORDER BY id`, [
    restaurantId,
  ]);

  const dishes: DishPublic[] = [];
  const blocked: MenuResult['blocked'] = [];
  for (const row of res.rows as Record<string, unknown>[]) {
    const dish = mapDish(row);
    const check = checkDish(policy, limits, dish, restaurant, policyCtx(profile, now));
    if (!check.ok) {
      blocked.push({
        id: dish.id,
        name: dish.name,
        price: dish.price,
        veg_type: dish.veg_type,
        reasons: [...new Set(check.reasons)],
      });
      continue;
    }
    const eta = dishEtaMinutes(dish, { lat: profile.lat, lng: profile.lng }, restaurant, TRAVEL_SPEED_KMH);
    dishes.push({
      id: dish.id,
      name: dish.name,
      veg_type: dish.veg_type,
      jain_friendly: dish.jain_friendly,
      spice_level: dish.spice_level,
      allergens: [...(dish.allergens ?? [])],
      price: dish.price,
      prep_minutes: dish.prep_minutes,
      rating: dish.rating ?? 0,
      eta_min: Math.ceil(eta),
    });
  }

  dishes.sort((a, b) => b.rating - a.rating || a.eta_min - b.eta_min || a.price - b.price);
  const open = isOpenAt(restaurant, now);
  const restaurantView: MenuResult['restaurant'] = {
    ...toRestaurantPublic(restaurant),
    open: open.open,
    ...(open.reason ? { open_reason: open.reason } : {}),
  };
  return { ok: true, restaurant: restaurantView, dishes, blocked };
}

// ---------------------------------------------------------------------------
// Cart
// ---------------------------------------------------------------------------

export type CartResult = { ok: true; cart: CartView } | Fail;

export async function viewCart(userId: string, opts: ServiceOptions = {}): Promise<CartResult> {
  const now = opts.now ?? currentTime();
  const pool = getPool();
  const profile = await loadUserProfile(pool, userId);
  if (!profile) return fail('PROFILE_REQUIRED', 'Set a profile before viewing the cart.');
  const data = await loadCartData(pool, profile, now);
  return { ok: true, cart: toCartView(profile, data) };
}

export async function addToCart(
  userId: string,
  input: AddToCartInput,
  opts: ServiceOptions = {},
): Promise<CartResult> {
  const now = opts.now ?? currentTime();
  const mode = input.mode ?? 'add';
  if (!Number.isInteger(input.quantity) || input.quantity < 0 || input.quantity > MAX_CART_QUANTITY) {
    return fail('INVALID_QUANTITY', `Quantity must be an integer from 0 to ${MAX_CART_QUANTITY}.`);
  }
  if (mode === 'add' && input.quantity < 1) {
    return fail('INVALID_QUANTITY', 'Quantity must be at least 1 for add. Use mode=set with 0 to remove.');
  }

  const pool = getPool();
  const profile = await loadUserProfile(pool, userId);
  if (!profile) return fail('PROFILE_REQUIRED', 'Set a profile before adding to the cart.');
  const policy = toPolicyProfile(profile);
  const ctx = policyCtx(profile, now);

  const result = await withTransaction(async (client): Promise<{ ok: true } | Fail> => {
    await client.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
    const cartRow = await loadCartRow(client, userId, true);
    if (!cartRow) throw new Error('Cart row missing after insert');
    const existingLimits = parseLimits(cartRow.limits);
    const limits = mergeLimits(existingLimits, input.constraints);

    const dish = await fetchDish(client, input.dish_id);
    if (!dish) return fail('NOT_FOUND', 'Dish not found.');
    const existingItems = await loadCartItems(client, cartRow.id);
    const targetItem = existingItems.find((i) => i.dish.id === dish.id);

    if (mode === 'set' && input.quantity === 0) {
      if (!targetItem) return fail('NOT_IN_CART', 'That dish is not in the cart.');
      await client.query('DELETE FROM cart_items WHERE cart_id = $1 AND dish_id = $2', [cartRow.id, dish.id]);
      const remaining = existingItems.filter((i) => i.dish.id !== dish.id);
      if (remaining.length === 0) {
        await client.query(
          `UPDATE carts SET restaurant_id = NULL, version = version + 1, limits = '{}'::jsonb, updated_at = $2
           WHERE id = $1`,
          [cartRow.id, now],
        );
      } else {
        await client.query('UPDATE carts SET version = version + 1, updated_at = $2 WHERE id = $1', [
          cartRow.id,
          now,
        ]);
      }
      return { ok: true };
    }

    if (existingItems.length > 0 && cartRow.restaurant_id && cartRow.restaurant_id !== dish.restaurant_id) {
      return fail(
        'DIFFERENT_RESTAURANT',
        `The cart has items from another restaurant (${cartRow.restaurant_id}). Use one restaurant per cart.`,
      );
    }

    const targetQty = mode === 'add' ? (targetItem?.quantity ?? 0) + input.quantity : input.quantity;
    if (targetQty > MAX_CART_QUANTITY) {
      return fail('INVALID_QUANTITY', `Quantity must be at most ${MAX_CART_QUANTITY}.`);
    }

    const restaurantId = existingItems.length > 0 && cartRow.restaurant_id ? cartRow.restaurant_id : dish.restaurant_id;
    const restaurant = await fetchRestaurant(client, restaurantId);
    if (!restaurant) return fail('NOT_FOUND', 'Restaurant not found.');

    const newItems: CartItemRow[] = [
      ...existingItems.filter((i) => i.dish.id !== dish.id),
      { dish, quantity: targetQty },
    ];

    const reasons = new Set<ReasonCode>();
    for (const item of newItems) {
      const check = checkDish(policy, limits, item.dish, restaurant, ctx);
      for (const r of check.reasons) reasons.add(r);
    }
    if (reasons.size > 0) {
      return fail('BLOCKED', explainReasons([...reasons]), { reasons: [...reasons] });
    }

    const total = newItems.reduce((sum, i) => sum + i.dish.price * i.quantity, 0);
    const budget = checkBudget(policy, limits, total);
    if (!budget.ok) {
      const all = [...new Set(budget.reasons)];
      return fail('BLOCKED', explainReasons(all), { reasons: all, total });
    }

    if (limits.max_eta_min != null) {
      const eta = cartEtaMinutes(
        newItems.map((i) => i.dish),
        { lat: profile.lat, lng: profile.lng },
        restaurant,
        TRAVEL_SPEED_KMH,
      );
      if (eta > limits.max_eta_min) {
        return fail('BLOCKED', explainReasons(['ETA_EXCEEDED']), {
          reasons: ['ETA_EXCEEDED'],
          eta_min: Math.ceil(eta),
          max_eta_min: limits.max_eta_min,
        });
      }
    }

    if (targetItem) {
      await client.query('UPDATE cart_items SET quantity = $3 WHERE cart_id = $1 AND dish_id = $2', [
        cartRow.id,
        dish.id,
        targetQty,
      ]);
    } else {
      await client.query('INSERT INTO cart_items (cart_id, dish_id, quantity) VALUES ($1, $2, $3)', [
        cartRow.id,
        dish.id,
        targetQty,
      ]);
    }
    await client.query(
      `UPDATE carts SET restaurant_id = $2, version = version + 1, limits = $3::jsonb, updated_at = $4
       WHERE id = $1`,
      [cartRow.id, restaurantId, serializeLimits(limits), now],
    );
    return { ok: true };
  });

  if (!result.ok) return result;
  const data = await loadCartData(pool, profile, now);
  return { ok: true, cart: toCartView(profile, data) };
}

// ---------------------------------------------------------------------------
// Preview and confirmation
// ---------------------------------------------------------------------------

export type PreviewReason =
  | 'EMPTY_CART'
  | 'BLOCKED'
  | 'RECONFIRMATION_REQUIRED';

export type PreviewSuccess = {
  ok: true;
  confirmation_id: string;
  expires_at: string;
  total: number;
  eta_min: number;
  address: string;
  restaurant: RestaurantPublic;
  items: CartItemView[];
  active_limits: ActiveLimitsView;
  profile_budget: number | null;
  over_profile_budget: boolean;
  budget_override: boolean;
  budget_override_applied: boolean;
  message: string;
};

export type PreviewFailure = Fail & {
  total?: number;
  profile_budget?: number | null;
  over_profile_budget?: boolean;
  budget_override_applied?: boolean;
};

function previewBudgetFields(profile: StoredProfile, limits: Limits, total: number) {
  const overProfileBudget = profile.budget != null && total > profile.budget;
  const override = limits.budget_override === true;
  return {
    over_profile_budget: overProfileBudget,
    profile_budget: profile.budget,
    budget_override: override,
    budget_override_applied: overProfileBudget && override,
  };
}

function budgetMessage(fields: ReturnType<typeof previewBudgetFields>): string {
  if (!fields.over_profile_budget) return '';
  const base = `Cart total is above the profile budget of ₹${fields.profile_budget}.`;
  if (fields.budget_override_applied) return `${base} budget_override is on.`;
  return `${base} Set constraints.budget_override to true to exceed the profile budget.`;
}

export async function previewOrder(
  userId: string,
  input: PreviewInput = {},
  opts: ServiceOptions = {},
): Promise<PreviewSuccess | PreviewFailure> {
  const now = opts.now ?? currentTime();
  const pool = getPool();
  const profile = await loadUserProfile(pool, userId);
  if (!profile) return fail('PROFILE_REQUIRED', 'Set a profile before previewing an order.');
  const policy = toPolicyProfile(profile);
  const ctx = policyCtx(profile, now);

  return withTransaction(async (client): Promise<PreviewSuccess | PreviewFailure> => {
    const cartRow = await loadCartRow(client, userId, true);
    if (!cartRow || !cartRow.restaurant_id) {
      return fail('EMPTY_CART', 'The cart is empty.');
    }
    const data = await loadCartData(client, profile, now);
    if (!data || !data.restaurant || data.items.length === 0) {
      return fail('EMPTY_CART', 'The cart is empty.');
    }
    const limits = data.cart.limits;
    const fields = previewBudgetFields(profile, limits, data.total);

    const reasons = new Set<ReasonCode>();
    for (const item of data.items) {
      const check = checkDish(policy, limits, item.dish, data.restaurant, ctx);
      for (const r of check.reasons) reasons.add(r);
    }
    const budget = checkBudget(policy, limits, data.total);
    for (const r of budget.reasons) reasons.add(r);
    if (limits.max_eta_min != null && data.etaRaw != null && data.etaRaw > limits.max_eta_min) {
      reasons.add('ETA_EXCEEDED');
    }
    if (reasons.size > 0) {
      const note = budgetMessage(fields);
      const message = [explainReasons([...reasons]), note].filter(Boolean).join(' ');
      return fail('BLOCKED', message, {
        reasons: [...reasons],
        total: data.total,
        ...fields,
      });
    }

    const reconf = checkPreviewConfirmation(data.total, input.acknowledged_total ?? null);
    if (!reconf.ok) {
      return fail(
        'RECONFIRMATION_REQUIRED',
        [
          `Total ₹${data.total} is above ₹${RECONFIRM_ABOVE_TOTAL}. Preview again with acknowledged_total: ${data.total}.`,
          budgetMessage(fields),
        ]
          .filter(Boolean)
          .join(' '),
        {
          requires_reconfirmation: true,
          total: data.total,
          ...fields,
        },
      );
    }

    const expiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MINUTES * 60 * 1000);
    const confRes = await client.query(
      `INSERT INTO confirmations (user_id, cart_id, restaurant_id, cart_version, total, address, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, expires_at`,
      [userId, cartRow.id, cartRow.restaurant_id, cartRow.version, data.total, profile.address, expiresAt],
    );
    const confirmationId = confRes.rows[0].id as string;
    const storedExpiry = confRes.rows[0].expires_at as Date;

    const parts = [budgetMessage(fields)];
    if (fields.budget_override_applied) parts.push('This order uses the budget override.');
    const message = parts.filter(Boolean).join(' ') || 'Preview ready. Confirm with place_order.';

    return {
      ok: true,
      confirmation_id: confirmationId,
      expires_at: new Date(storedExpiry).toISOString(),
      total: data.total,
      eta_min: Math.ceil(data.etaRaw ?? 0),
      address: profile.address,
      restaurant: toRestaurantPublic(data.restaurant),
      items: itemsView(data.items, profile, data.restaurant),
      active_limits: activeLimits(profile, limits),
      ...fields,
      message,
    };
  });
}

// ---------------------------------------------------------------------------
// Place, track, cancel
// ---------------------------------------------------------------------------

export type PlaceSuccess = {
  ok: true;
  order: OrderView & { confirmation_id: string };
};

export async function placeOrder(
  userId: string,
  confirmationId: string,
  opts: ServiceOptions = {},
): Promise<PlaceSuccess | Fail> {
  const now = opts.now ?? currentTime();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');

    if (!UUID_RE.test(confirmationId)) {
      await client.query('ROLLBACK');
      return fail('NOT_FOUND', 'Confirmation id not found.');
    }

    const profile = await loadUserProfile(client, userId);
    if (!profile) {
      await client.query('ROLLBACK');
      return fail('PROFILE_REQUIRED', 'Set a profile before placing an order.');
    }
    const policy = toPolicyProfile(profile);
    const ctx = policyCtx(profile, now);

    // Consume the confirmation atomically: single use, unexpired, scoped to this user.
    const confRes = await client.query(
      `UPDATE confirmations SET used_at = $3
       WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > $3
       RETURNING id, cart_id, restaurant_id, cart_version, total, address, expires_at`,
      [confirmationId, userId, now],
    );
    if (confRes.rowCount === 0) {
      const existing = await client.query(
        'SELECT used_at, expires_at FROM confirmations WHERE id = $1 AND user_id = $2',
        [confirmationId, userId],
      );
      await client.query('ROLLBACK');
      const row = existing.rows[0] as { used_at: Date | null; expires_at: Date } | undefined;
      if (!row) return fail('NOT_FOUND', 'Confirmation id not found.');
      if (row.used_at) return fail('USED', 'This confirmation id was already used.');
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        return fail('EXPIRED', 'This confirmation id has expired. Preview the order again.');
      }
      return fail('NOT_FOUND', 'Confirmation id not found.');
    }
    const conf = confRes.rows[0] as {
      id: string;
      cart_id: string;
      restaurant_id: string;
      cart_version: number;
      total: number;
      address: string;
    };

    const cartRow = await loadCartRow(client, userId, true);
    if (!cartRow || !cartRow.restaurant_id) {
      await client.query('ROLLBACK');
      return fail('STALE', 'The cart changed after the preview. Preview the order again.');
    }
    const data = await loadCartData(client, profile, now);
    if (
      !data ||
      !data.restaurant ||
      data.items.length === 0 ||
      cartRow.version !== conf.cart_version ||
      data.cart.id !== conf.cart_id ||
      cartRow.restaurant_id !== conf.restaurant_id ||
      data.total !== conf.total ||
      profile.address !== conf.address
    ) {
      await client.query('ROLLBACK');
      return fail('STALE', 'The cart or profile changed after the preview. Preview the order again.');
    }

    const limits = data.cart.limits;
    const reasons = new Set<ReasonCode>();
    for (const item of data.items) {
      const check = checkDish(policy, limits, item.dish, data.restaurant, ctx);
      for (const r of check.reasons) reasons.add(r);
    }
    const budget = checkBudget(policy, limits, data.total);
    for (const r of budget.reasons) reasons.add(r);
    if (limits.max_eta_min != null && data.etaRaw != null && data.etaRaw > limits.max_eta_min) {
      reasons.add('ETA_EXCEEDED');
    }
    if (reasons.size > 0) {
      await client.query('ROLLBACK');
      const fields = previewBudgetFields(profile, limits, data.total);
      const note = budgetMessage(fields);
      return fail('BLOCKED', [explainReasons([...reasons]), note].filter(Boolean).join(' '), {
        reasons: [...reasons],
        total: data.total,
        ...fields,
      });
    }

    const orderRes = await client.query(
      `INSERT INTO orders (user_id, restaurant_id, status, total, address, confirmation_id, placed_at)
       VALUES ($1, $2, 'PLACED', $3, $4, $5, $6)
       RETURNING id, placed_at`,
      [userId, data.restaurant.id, data.total, profile.address, confirmationId, now],
    );
    const orderId = orderRes.rows[0].id as string;
    const placedAt = new Date(orderRes.rows[0].placed_at as Date);

    const itemViews: OrderItemView[] = [];
    for (const item of data.items) {
      await client.query(
        'INSERT INTO order_items (order_id, dish_id, name, price, quantity) VALUES ($1, $2, $3, $4, $5)',
        [orderId, item.dish.id, item.dish.name, item.dish.price, item.quantity],
      );
      itemViews.push({
        dish_id: item.dish.id,
        name: item.dish.name,
        price: item.dish.price,
        quantity: item.quantity,
        line_total: item.dish.price * item.quantity,
      });
    }

    await client.query('DELETE FROM cart_items WHERE cart_id = $1', [cartRow.id]);
    await client.query(
      `UPDATE carts SET restaurant_id = NULL, version = version + 1, limits = '{}'::jsonb, updated_at = $2
       WHERE id = $1`,
      [cartRow.id, now],
    );

    await client.query('COMMIT');

    return {
      ok: true,
      order: {
        id: orderId,
        status: 'PLACED',
        placed_at: placedAt.toISOString(),
        cancelled_at: null,
        total: data.total,
        address: profile.address,
        restaurant: toRestaurantPublic(data.restaurant),
        items: itemViews,
        confirmation_id: confirmationId,
      },
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === '23505') {
      return fail('USED', 'This confirmation id was already used.');
    }
    throw err;
  } finally {
    client.release();
  }
}

type OrderRow = {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: string;
  total: number;
  address: string;
  placed_at: Date;
  cancelled_at: Date | null;
};

async function loadOrderView(db: Queryable, order: OrderRow, now: Date): Promise<OrderView> {
  const restaurant = await fetchRestaurant(db, order.restaurant_id);
  const itemsRes = await db.query(
    'SELECT dish_id, name, price, quantity FROM order_items WHERE order_id = $1 ORDER BY dish_id',
    [order.id],
  );
  const items: OrderItemView[] = (
    itemsRes.rows as { dish_id: string; name: string; price: number; quantity: number }[]
  ).map((i) => ({
    dish_id: i.dish_id,
    name: i.name,
    price: Number(i.price),
    quantity: Number(i.quantity),
    line_total: Number(i.price) * Number(i.quantity),
  }));
  const status: OrderStatus =
    order.status === 'CANCELLED' ? 'CANCELLED' : deriveOrderStatus(new Date(order.placed_at), now);
  return {
    id: order.id,
    status,
    placed_at: new Date(order.placed_at).toISOString(),
    cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null,
    total: Number(order.total),
    address: order.address,
    restaurant: restaurant ? toRestaurantPublic(restaurant) : null,
    items,
  };
}

export async function trackOrder(
  userId: string,
  orderId: string,
  opts: ServiceOptions = {},
): Promise<{ ok: true; order: OrderView } | Fail> {
  const now = opts.now ?? currentTime();
  if (!UUID_RE.test(orderId)) return fail('NOT_FOUND', 'Order not found.');
  const pool = getPool();
  const res = await pool.query(
    `SELECT id, user_id, restaurant_id, status, total, address, placed_at, cancelled_at
     FROM orders WHERE id = $1 AND user_id = $2`,
    [orderId, userId],
  );
  if (!res.rows[0]) return fail('NOT_FOUND', 'Order not found.');
  const order = await loadOrderView(pool, res.rows[0] as OrderRow, now);
  return { ok: true, order };
}

// Most repeated past order for this user and only this user (cancelled orders are ignored).
export async function getUsualOrder(
  userId: string,
): Promise<{ ok: true; usual: UsualOrder | null } | Fail> {
  const pool = getPool();
  const res = await pool.query(
    `SELECT o.id, o.restaurant_id, o.placed_at, oi.dish_id, oi.quantity
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED'
     ORDER BY o.placed_at DESC, o.id, oi.dish_id`,
    [userId],
  );
  const byOrder = new Map<string, PastOrder>();
  for (const row of res.rows as {
    id: string;
    restaurant_id: string;
    placed_at: Date | string;
    dish_id: string;
    quantity: number;
  }[]) {
    let order = byOrder.get(row.id);
    if (!order) {
      order = {
        id: row.id,
        restaurant_id: row.restaurant_id,
        placed_at: row.placed_at instanceof Date ? row.placed_at.toISOString() : String(row.placed_at),
        items: [],
      };
      byOrder.set(row.id, order);
    }
    order.items.push({ dish_id: row.dish_id, quantity: Number(row.quantity) });
  }
  return { ok: true, usual: pickUsualOrder([...byOrder.values()]) };
}

export async function cancelOrder(
  userId: string,
  orderId: string,
  opts: ServiceOptions = {},
): Promise<{ ok: true; order: OrderView } | Fail> {
  const now = opts.now ?? currentTime();
  if (!UUID_RE.test(orderId)) return fail('NOT_FOUND', 'Order not found.');
  const pool = getPool();
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT id, user_id, restaurant_id, status, total, address, placed_at, cancelled_at
       FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [orderId, userId],
    );
    if (!res.rows[0]) return fail('NOT_FOUND', 'Order not found.');
    const row = res.rows[0] as OrderRow;
    const status: OrderStatus =
      row.status === 'CANCELLED' ? 'CANCELLED' : deriveOrderStatus(new Date(row.placed_at), now);
    if (status !== 'PLACED' && status !== 'ACCEPTED') {
      return fail('CANNOT_CANCEL', `Order cannot be cancelled when its status is ${status}.`, {
        status,
      });
    }
    // Only set a timestamp; status is derived from timestamps, cancelled orders stay CANCELLED.
    await client.query("UPDATE orders SET status = 'CANCELLED', cancelled_at = $2 WHERE id = $1", [
      orderId,
      now,
    ]);
    const order = await loadOrderView(client, { ...row, status: 'CANCELLED', cancelled_at: now }, now);
    return { ok: true as const, order };
  });
}

