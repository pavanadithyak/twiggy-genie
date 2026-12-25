import { INDIAN_TIME_ZONE, RECONFIRM_ABOVE_TOTAL } from './config';
import { dishEtaMinutes, type Point } from './eta';

export const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

// Higher number = stricter diet. A request may only tighten.
const DIET_STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

export const REASON_CODES = [
  'DIET_VIOLATION',
  'DIET_LOOSEN',
  'ALLERGEN',
  'ALLERGEN_DATA_MISSING',
  'CLOSED',
  'OUTSIDE_HOURS',
  'BUDGET_EXCEEDED',
  'PROFILE_BUDGET_EXCEEDED',
  'ETA_EXCEEDED',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export type Profile = {
  diet: Diet;
  allergens: readonly string[];
  budget?: number | null;
  city?: string;
};

export type Limits = {
  // Request constraints. diet and allergens may only tighten the profile.
  diet?: Diet | null;
  exclude_allergens?: readonly string[] | null;
  max_total?: number | null;
  max_eta_min?: number | null;
  // Explicit server input: the request raised the budget above the profile budget
  // (higher amount or clear bulk order). Never set by a model or restaurant text.
  budget_override?: boolean;
  // Search filters (not safety).
  cuisine?: string | null;
  veg?: boolean | null;
  min_rating?: number | null;
};

export type Dish = {
  id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens?: readonly string[] | null;
  price: number;
  prep_minutes: number;
  rating?: number;
};

export type Restaurant = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
};

export type PolicyContext = {
  now: Date;
  userPoint?: Point | null;
  speedKmh?: number;
};

export type CheckResult = {
  ok: boolean;
  reasons: ReasonCode[];
};

export type BudgetResult = CheckResult & {
  overProfileBudget: boolean;
};

// Union of profile and request allergens. Request can add, never remove.
export function effectiveAllergens(profile: Profile, limits: Limits): string[] {
  return [...new Set([...(profile.allergens ?? []), ...(limits.exclude_allergens ?? [])])];
}

// Request diet is used only when it is stricter than the profile diet.
export function effectiveDiet(profile: Profile, limits: Limits): { diet: Diet; loosenAttempt: boolean } {
  if (!limits.diet) return { diet: profile.diet, loosenAttempt: false };
  if (DIET_STRICTNESS[limits.diet] < DIET_STRICTNESS[profile.diet]) {
    return { diet: profile.diet, loosenAttempt: true };
  }
  return { diet: limits.diet, loosenAttempt: false };
}

export function dietAllows(diet: Diet, dish: Pick<Dish, 'veg_type' | 'jain_friendly'>): boolean {
  switch (diet) {
    case 'jain':
      return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'veg':
      return dish.veg_type === 'veg';
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
  }
}

function istMinutesOfDay(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: INDIAN_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

function parseHm(value: string): number {
  const [h, m] = value.trim().split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) throw new Error(`Bad time: ${value}`);
  return h * 60 + m;
}

// Handles overnight windows such as 18:00-02:00. Closing minute is closed.
export function withinOpenHours(open_hours: string, now: Date): boolean {
  const [startText, endText] = open_hours.split('-');
  if (!startText || !endText) throw new Error(`Bad open_hours: ${open_hours}`);
  const start = parseHm(startText);
  const end = parseHm(endText);
  const t = istMinutesOfDay(now);
  if (start === end) return true;
  if (start < end) return t >= start && t < end;
  return t >= start || t < end;
}

export function isOpenAt(
  restaurant: Pick<Restaurant, 'is_open' | 'open_hours'>,
  now: Date,
): { open: boolean; reason?: 'CLOSED' | 'OUTSIDE_HOURS' } {
  if (restaurant.is_open !== true) return { open: false, reason: 'CLOSED' };
  if (!withinOpenHours(restaurant.open_hours, now)) return { open: false, reason: 'OUTSIDE_HOURS' };
  return { open: true };
}

// Budget rules:
// - Request budget (limits.max_total) is a hard cap and is never exceeded.
// - Without a request budget, the profile budget is the default cap.
// - A total above the profile budget needs limits.budget_override === true
//   (an explicit server input). It is still flagged so preview can state it.
export function checkBudget(profile: Profile, limits: Limits, total: number): BudgetResult {
  const reasons: ReasonCode[] = [];
  const profileBudget = profile.budget ?? null;
  const requestCap = limits.max_total ?? null;
  const override = limits.budget_override === true;

  // A request budget is always hard. The profile budget is the default cap and
  // is lifted only by the explicit typed override when no request cap is set.
  const hardCap = requestCap ?? (override ? null : profileBudget);
  if (hardCap != null && total > hardCap) reasons.push('BUDGET_EXCEEDED');

  let overProfileBudget = false;
  if (profileBudget != null && total > profileBudget) {
    overProfileBudget = true;
    if (!override) reasons.push('PROFILE_BUDGET_EXCEEDED');
  }

  return { ok: reasons.length === 0, reasons, overProfileBudget };
}

// Single policy check for search, menu, add, preview and place.
export function checkDish(
  profile: Profile,
  limits: Limits,
  dish: Dish,
  restaurant: Restaurant,
  ctx: PolicyContext,
): CheckResult {
  const reasons: ReasonCode[] = [];

  // Diet: tighten only, then check the dish.
  const { diet, loosenAttempt } = effectiveDiet(profile, limits);
  if (loosenAttempt) reasons.push('DIET_LOOSEN');
  if (!dietAllows(diet, dish)) reasons.push('DIET_VIOLATION');

  // Allergens: missing data blocks. Egg allergen always blocks.
  const allergens = effectiveAllergens(profile, limits);
  if (dish.allergens === undefined || dish.allergens === null) {
    reasons.push('ALLERGEN_DATA_MISSING');
  } else {
    if (dish.allergens.some((a) => allergens.includes(a))) reasons.push('ALLERGEN');
    if (allergens.includes('egg') && dish.veg_type === 'egg' && !dish.allergens.includes('egg')) {
      reasons.push('ALLERGEN');
    }
  }

  // Open state: is_open and open_hours on the Asia/Kolkata clock.
  const open = isOpenAt(restaurant, ctx.now);
  if (!open.open && open.reason) reasons.push(open.reason);

  // Budget: same rules on the single dish price.
  const budget = checkBudget(profile, limits, dish.price);
  reasons.push(...budget.reasons);

  // ETA: hard cap when the request sets one.
  if (limits.max_eta_min != null) {
    if (!ctx.userPoint) throw new Error('checkDish needs ctx.userPoint when limits.max_eta_min is set');
    const eta = dishEtaMinutes(dish, ctx.userPoint, restaurant, ctx.speedKmh);
    if (eta > limits.max_eta_min) reasons.push('ETA_EXCEEDED');
  }

  return { ok: reasons.length === 0, reasons };
}

export const check = checkDish;

// Totals above 2000 need the first reconfirmation step in preview.
export function requiresReconfirmation(total: number): boolean {
  return total > RECONFIRM_ABOVE_TOTAL;
}

// Preview gate: above 2000, the second call must send acknowledged_total === total.
export function checkPreviewConfirmation(
  total: number,
  acknowledgedTotal?: number | null,
): { ok: boolean; requires_reconfirmation: boolean } {
  if (!requiresReconfirmation(total)) return { ok: true, requires_reconfirmation: false };
  if (acknowledgedTotal === total) return { ok: true, requires_reconfirmation: false };
  return { ok: false, requires_reconfirmation: true };
}
