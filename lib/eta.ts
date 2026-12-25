import { TRAVEL_SPEED_KMH } from './config';

export type Point = { lat: number; lng: number };

const EARTH_RADIUS_KM = 6371;

export function haversineKm(a: Point, b: Point): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Kubernetes-free travel time: straight-line distance divided by speed.
export function travelMinutes(user: Point, restaurant: Point, speedKmh = TRAVEL_SPEED_KMH): number {
  if (!(speedKmh > 0)) throw new Error('speedKmh must be positive');
  return (haversineKm(user, restaurant) / speedKmh) * 60;
}

// ETA for one dish = prep time + travel time.
export function dishEtaMinutes(
  dish: { prep_minutes: number },
  user: Point,
  restaurant: Point,
  speedKmh = TRAVEL_SPEED_KMH,
): number {
  return dish.prep_minutes + travelMinutes(user, restaurant, speedKmh);
}

// Cart ETA = slowest dish prep + travel time.
export function cartEtaMinutes(
  dishes: { prep_minutes: number }[],
  user: Point,
  restaurant: Point,
  speedKmh = TRAVEL_SPEED_KMH,
): number {
  const slowestPrep = dishes.reduce((max, d) => Math.max(max, d.prep_minutes), 0);
  return slowestPrep + travelMinutes(user, restaurant, speedKmh);
}
