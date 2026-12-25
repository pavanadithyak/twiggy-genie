import { describe, expect, it } from 'vitest';
import { CITY_CENTRES } from '../lib/config';
import { cartEtaMinutes, dishEtaMinutes, haversineKm, travelMinutes } from '../lib/eta';

const centre = CITY_CENTRES.Bengaluru;
// 0.44966 deg of latitude is about 50 km.
const north50km = { lat: centre.lat + 50 / 111.195, lng: centre.lng };

describe('haversine and travel time', () => {
  it('returns 0 km for the same point', () => {
    expect(haversineKm(centre, centre)).toBe(0);
  });

  it('measures a known distance', () => {
    expect(haversineKm(centre, north50km)).toBeCloseTo(50, 0);
  });

  it('uses straight-line distance / 20 km/h', () => {
    expect(travelMinutes(centre, centre)).toBe(0);
    expect(travelMinutes(centre, north50km)).toBeCloseTo(150, 0); // 50 km at 20 km/h
  });

  it('rejects a non-positive speed', () => {
    expect(() => travelMinutes(centre, north50km, 0)).toThrow();
  });

  it('adds dish prep time to travel time', () => {
    expect(dishEtaMinutes({ prep_minutes: 20 }, centre, centre)).toBe(20);
    expect(dishEtaMinutes({ prep_minutes: 20 }, centre, north50km)).toBeCloseTo(170, 0);
  });

  it('uses the slowest dish prep for a cart ETA, not the sum', () => {
    const dishes = [{ prep_minutes: 10 }, { prep_minutes: 25 }, { prep_minutes: 15 }];
    expect(cartEtaMinutes(dishes, centre, centre)).toBe(25);
    expect(cartEtaMinutes(dishes, centre, north50km)).toBeCloseTo(175, 0);
  });

  it('has a fixed point for each of the 6 cities', () => {
    expect(Object.keys(CITY_CENTRES).sort()).toEqual(
      ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'],
    );
  });
});
