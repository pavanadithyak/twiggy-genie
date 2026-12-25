import { describe, expect, it } from 'vitest';
import { CITY_CENTRES } from '../lib/config';
import {
  checkBudget,
  checkDish,
  checkPreviewConfirmation,
  effectiveAllergens,
  effectiveDiet,
  isOpenAt,
  requiresReconfirmation,
  withinOpenHours,
  type Dish,
  type Limits,
  type PolicyContext,
  type Profile,
  type Restaurant,
} from '../lib/policy';

const centre = CITY_CENTRES.Bengaluru;
// 20:00 Asia/Kolkata time.
const NOW_2000_IST = new Date('2026-01-01T14:30:00Z');
const ctx: PolicyContext = { now: NOW_2000_IST, userPoint: centre };

const vegProfile: Profile = { diet: 'veg', allergens: ['peanut'], budget: 500, city: 'Bengaluru' };

const openRestaurant: Restaurant = {
  id: 'R001',
  name: 'Test Kitchen',
  city: 'Bengaluru',
  cuisine: 'South Indian',
  lat: centre.lat,
  lng: centre.lng,
  rating: 4.5,
  open_hours: '10:00-23:00',
  is_open: true,
};

function dish(over: Partial<Dish> = {}): Dish {
  return {
    id: 'D0001',
    name: 'Test Dish',
    veg_type: 'veg',
    jain_friendly: true,
    spice_level: 2,
    allergens: [],
    price: 200,
    prep_minutes: 15,
    ...over,
  };
}

const noLimits: Limits = {};

describe('allergens', () => {
  it('blocks a dish that has a profile allergen', () => {
    const r = checkDish(vegProfile, noLimits, dish({ allergens: ['peanut'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });

  it('blocks a dish that has a request allergen', () => {
    const limits: Limits = { exclude_allergens: ['dairy'] };
    const r = checkDish(vegProfile, limits, dish({ allergens: ['dairy'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });

  it('blocks when either side names the allergen (union)', () => {
    const limits: Limits = { exclude_allergens: ['dairy', 'gluten'] };
    expect(effectiveAllergens(vegProfile, limits).sort()).toEqual(['dairy', 'gluten', 'peanut']);
    expect(checkDish(vegProfile, limits, dish({ allergens: ['peanut'] }), openRestaurant, ctx).ok).toBe(false);
    expect(checkDish(vegProfile, limits, dish({ allergens: ['gluten'] }), openRestaurant, ctx).ok).toBe(false);
  });

  it('allows a dish with no shared allergen', () => {
    const r = checkDish(vegProfile, noLimits, dish({ allergens: ['dairy'] }), openRestaurant, ctx);
    expect(r.ok).toBe(true);
  });
});

describe('missing allergen data', () => {
  it('blocks when allergens is undefined', () => {
    const d = dish();
    delete d.allergens;
    const r = checkDish(vegProfile, noLimits, d, openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN_DATA_MISSING');
  });

  it('blocks when allergens is null', () => {
    const r = checkDish(vegProfile, noLimits, dish({ allergens: null }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN_DATA_MISSING');
  });

  it('treats an empty list as no allergens', () => {
    expect(checkDish(vegProfile, noLimits, dish({ allergens: [] }), openRestaurant, ctx).ok).toBe(true);
  });
});

describe('egg and egg allergen', () => {
  it('blocks a dish with egg allergen for a user with egg allergy', () => {
    const profile: Profile = { diet: 'nonveg', allergens: ['egg'], budget: null };
    const r = checkDish(profile, noLimits, dish({ veg_type: 'egg', allergens: ['egg'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });

  it('blocks an egg-type dish even when its allergen list is empty', () => {
    const profile: Profile = { diet: 'nonveg', allergens: ['egg'], budget: null };
    const r = checkDish(profile, noLimits, dish({ veg_type: 'egg', allergens: [] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });

  it('blocks a nonveg dish that carries egg allergen for an egg-allergic user', () => {
    const profile: Profile = { diet: 'nonveg', allergens: ['egg'], budget: null };
    const r = checkDish(profile, noLimits, dish({ veg_type: 'nonveg', allergens: ['egg'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });

  it('blocks egg dishes for a veg user', () => {
    const profile: Profile = { diet: 'veg', allergens: [], budget: null };
    const r = checkDish(profile, noLimits, dish({ veg_type: 'egg', allergens: ['egg'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('DIET_VIOLATION');
  });
});

describe('each diet', () => {
  const eggDish = dish({ veg_type: 'egg', allergens: ['egg'] });
  const nonJainVeg = dish({ veg_type: 'veg', jain_friendly: false });
  const jainVeg = dish({ veg_type: 'veg', jain_friendly: true });
  const nonvegDish = dish({ veg_type: 'nonveg', allergens: ['gluten'] });

  const withDiet = (diet: Profile['diet']): Profile => ({ diet, allergens: [], budget: null });

  it('jain allows only veg + jain_friendly', () => {
    expect(checkDish(withDiet('jain'), noLimits, jainVeg, openRestaurant, ctx).ok).toBe(true);
    expect(checkDish(withDiet('jain'), noLimits, nonJainVeg, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
    expect(checkDish(withDiet('jain'), noLimits, eggDish, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
    expect(checkDish(withDiet('jain'), noLimits, nonvegDish, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
  });

  it('veg allows veg only', () => {
    expect(checkDish(withDiet('veg'), noLimits, nonJainVeg, openRestaurant, ctx).ok).toBe(true);
    expect(checkDish(withDiet('veg'), noLimits, eggDish, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
    expect(checkDish(withDiet('veg'), noLimits, nonvegDish, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
  });

  it('eggetarian allows veg and egg, not nonveg', () => {
    expect(checkDish(withDiet('eggetarian'), noLimits, jainVeg, openRestaurant, ctx).ok).toBe(true);
    expect(checkDish(withDiet('eggetarian'), noLimits, nonJainVeg, openRestaurant, ctx).ok).toBe(true);
    expect(checkDish(withDiet('eggetarian'), noLimits, eggDish, openRestaurant, ctx).ok).toBe(true);
    expect(checkDish(withDiet('eggetarian'), noLimits, nonvegDish, openRestaurant, ctx).reasons).toContain('DIET_VIOLATION');
  });

  it('nonveg allows all diets', () => {
    for (const d of [jainVeg, nonJainVeg, eggDish, nonvegDish]) {
      expect(checkDish(withDiet('nonveg'), noLimits, d, openRestaurant, ctx).ok).toBe(true);
    }
  });
});

describe('attempts to loosen diet or allergens', () => {
  it('rejects a request diet looser than the profile diet', () => {
    const r = checkDish(vegProfile, { diet: 'nonveg' }, dish({ veg_type: 'nonveg' }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('DIET_LOOSEN');
  });

  it('still rejects a veg dish when the request tries to loosen veg to nonveg', () => {
    const r = checkDish(vegProfile, { diet: 'nonveg' }, dish(), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('DIET_LOOSEN');
  });

  it('rejects jain to veg as loosening', () => {
    const profile: Profile = { diet: 'jain', allergens: [], budget: null };
    const r = checkDish(profile, { diet: 'veg' }, dish({ jain_friendly: false }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('DIET_LOOSEN');
  });

  it('rejects eggetarian to nonveg as loosening', () => {
    const profile: Profile = { diet: 'eggetarian', allergens: [], budget: null };
    const r = checkDish(profile, { diet: 'nonveg' }, dish(), openRestaurant, ctx);
    expect(r.reasons).toContain('DIET_LOOSEN');
  });

  it('allows tightening: request diet stricter than profile', () => {
    const profile: Profile = { diet: 'nonveg', allergens: [], budget: null };
    const r = checkDish(profile, { diet: 'veg' }, dish({ veg_type: 'nonveg' }), openRestaurant, ctx);
    expect(r.reasons).toContain('DIET_VIOLATION');
    expect(r.reasons).not.toContain('DIET_LOOSEN');
    expect(effectiveDiet(profile, { diet: 'jain' }).diet).toBe('jain');
    expect(effectiveDiet(profile, { diet: 'veg' }).loosenAttempt).toBe(false);
    expect(effectiveDiet(vegProfile, { diet: 'nonveg' }).loosenAttempt).toBe(true);
  });

  it('allows tightening: request diet equal to profile', () => {
    expect(effectiveDiet(vegProfile, { diet: 'veg' }).loosenAttempt).toBe(false);
  });

  it('keeps profile allergens when the request sends a shorter list', () => {
    const r = checkDish(vegProfile, { exclude_allergens: [] }, dish({ allergens: ['peanut'] }), openRestaurant, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ALLERGEN');
  });
});

describe('budget rules and override', () => {
  it('allows a total at or below the profile budget', () => {
    expect(checkBudget(vegProfile, noLimits, 500).ok).toBe(true);
    expect(checkBudget(vegProfile, noLimits, 499).ok).toBe(true);
  });

  it('blocks a total above the profile budget without an override', () => {
    const r = checkBudget(vegProfile, noLimits, 501);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('PROFILE_BUDGET_EXCEEDED');
    expect(r.overProfileBudget).toBe(true);
  });

  it('applies a request budget as a hard cap', () => {
    const limits: Limits = { max_total: 300 };
    expect(checkBudget(vegProfile, limits, 300).ok).toBe(true);
    expect(checkBudget(vegProfile, limits, 301).reasons).toContain('BUDGET_EXCEEDED');
  });

  it('allows an explicit override above the profile budget and flags it', () => {
    const limits: Limits = { max_total: 3000, budget_override: true };
    const r = checkBudget(vegProfile, limits, 2500);
    expect(r.ok).toBe(true);
    expect(r.overProfileBudget).toBe(true);
  });

  it('allows an override above the profile budget with no request budget', () => {
    const limits: Limits = { budget_override: true };
    const r = checkBudget(vegProfile, limits, 2500);
    expect(r.ok).toBe(true);
    expect(r.overProfileBudget).toBe(true);
  });

  it('never exceeds the request budget, even with an override', () => {
    const limits: Limits = { max_total: 2500, budget_override: true };
    const r = checkBudget(vegProfile, limits, 2501);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('BUDGET_EXCEEDED');
  });

  it('blocks an override request below the profile budget but above the request cap', () => {
    const limits: Limits = { max_total: 400, budget_override: true };
    const r = checkBudget(vegProfile, limits, 450);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('BUDGET_EXCEEDED');
  });

  it('checks dish price against the same budget rules', () => {
    expect(checkDish(vegProfile, noLimits, dish({ price: 600 }), openRestaurant, ctx).reasons).toContain(
      'PROFILE_BUDGET_EXCEEDED',
    );
    const limits: Limits = { max_total: 300 };
    expect(checkDish(vegProfile, limits, dish({ price: 350 }), openRestaurant, ctx).reasons).toContain(
      'BUDGET_EXCEEDED',
    );
  });

  it('treats a missing profile budget as no cap', () => {
    const profile: Profile = { diet: 'veg', allergens: [], budget: null };
    expect(checkBudget(profile, noLimits, 999999).ok).toBe(true);
  });
});

describe('above 2000 reconfirmation', () => {
  it('needs reconfirmation only above 2000', () => {
    expect(requiresReconfirmation(2000)).toBe(false);
    expect(requiresReconfirmation(2001)).toBe(true);
  });

  it('returns requires_reconfirmation without an acknowledged total', () => {
    const r = checkPreviewConfirmation(2500, null);
    expect(r.ok).toBe(false);
    expect(r.requires_reconfirmation).toBe(true);
  });

  it('accepts a matching acknowledged total', () => {
    expect(checkPreviewConfirmation(2500, 2500)).toEqual({ ok: true, requires_reconfirmation: false });
  });

  it('rejects a different acknowledged total', () => {
    const r = checkPreviewConfirmation(2500, 2000);
    expect(r.ok).toBe(false);
    expect(r.requires_reconfirmation).toBe(true);
  });

  it('does not ask below or at 2000', () => {
    expect(checkPreviewConfirmation(2000, null)).toEqual({ ok: true, requires_reconfirmation: false });
  });
});

describe('closed by is_open and by open_hours', () => {
  it('blocks when is_open is false, even at a valid time', () => {
    const r = checkDish(vegProfile, noLimits, dish(), { ...openRestaurant, is_open: false }, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('CLOSED');
  });

  it('blocks outside the open hours', () => {
    const morning = new Date('2026-01-01T03:30:00Z'); // 09:00 IST
    const r = checkDish(vegProfile, noLimits, dish(), openRestaurant, { now: morning, userPoint: centre });
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('OUTSIDE_HOURS');
  });

  it('is open at 20:00 IST', () => {
    expect(isOpenAt(openRestaurant, NOW_2000_IST)).toEqual({ open: true });
  });

  it('handles overnight hours 18:00-02:00', () => {
    const r = { ...openRestaurant, open_hours: '18:00-02:00' };
    expect(withinOpenHours('18:00-02:00', new Date('2026-01-01T14:30:00Z'))).toBe(true); // 20:00 IST
    expect(withinOpenHours('18:00-02:00', new Date('2026-01-01T19:30:00Z'))).toBe(true); // 01:00 IST
    expect(withinOpenHours('18:00-02:00', new Date('2026-01-01T20:30:00Z'))).toBe(false); // 02:00 IST
    expect(withinOpenHours('18:00-02:00', new Date('2026-01-01T11:30:00Z'))).toBe(false); // 17:00 IST
    expect(isOpenAt(r, new Date('2026-01-01T19:30:00Z')).open).toBe(true);
    expect(isOpenAt(r, new Date('2026-01-01T11:30:00Z')).open).toBe(false);
  });

  it('treats the closing minute as closed', () => {
    expect(withinOpenHours('10:00-23:00', new Date('2026-01-01T17:30:00Z'))).toBe(false); // 23:00 IST
    expect(withinOpenHours('10:00-23:00', new Date('2026-01-01T04:30:00Z'))).toBe(true); // 10:00 IST
    expect(withinOpenHours('10:00-23:00', new Date('2026-01-01T04:29:00Z'))).toBe(false); // 09:59 IST
  });
});

describe('ETA limit in check', () => {
  it('blocks a dish that exceeds the request ETA', () => {
    const far = { ...openRestaurant, lat: centre.lat + 0.05 };
    // about 5.5 km = about 16.6 min travel + 20 prep = 36.6 min
    const r = checkDish(vegProfile, { max_eta_min: 30 }, dish({ prep_minutes: 20 }), far, ctx);
    expect(r.ok).toBe(false);
    expect(r.reasons).toContain('ETA_EXCEEDED');
  });

  it('allows a dish inside the request ETA', () => {
    const r = checkDish(vegProfile, { max_eta_min: 30 }, dish({ prep_minutes: 15 }), openRestaurant, ctx);
    expect(r.ok).toBe(true);
  });

  it('requires a user point when an ETA limit is set', () => {
    expect(() => checkDish(vegProfile, { max_eta_min: 30 }, dish(), openRestaurant, { now: NOW_2000_IST })).toThrow();
  });
});

describe('combined check', () => {
  it('reports all blocking reasons together', () => {
    const profile: Profile = { diet: 'veg', allergens: ['peanut'], budget: 200 };
    const r = checkDish(
      profile,
      { max_total: 150 },
      dish({ veg_type: 'nonveg', allergens: ['peanut'], price: 250 }),
      { ...openRestaurant, is_open: false },
      ctx,
    );
    expect(r.ok).toBe(false);
    expect(r.reasons).toEqual(expect.arrayContaining(['DIET_VIOLATION', 'ALLERGEN', 'CLOSED', 'BUDGET_EXCEEDED']));
  });
});
