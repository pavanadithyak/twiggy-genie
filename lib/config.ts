export const INDIAN_TIME_ZONE = 'Asia/Kolkata';

// Travel speed for ETA (straight-line distance / speed).
export const TRAVEL_SPEED_KMH = 20;

// "spicy" means spice_level >= 3. Decision in docs/DATA_NOTES.md.
export const SPICY_MIN_SPICE_LEVEL = 3;

// Totals above this need the first reconfirmation step in preview.
export const RECONFIRM_ABOVE_TOTAL = 2000;

// Confirmation ids are valid for 10 minutes and single use.
export const CONFIRMATION_TTL_MINUTES = 10;

// Login and eval API tokens are valid for 30 days.
export const TOKEN_TTL_DAYS = 30;

// Rate limit for POST /api/eval/token (public test endpoint), per client IP.
export const EVAL_TOKEN_RATE_LIMIT = 120;
export const EVAL_TOKEN_RATE_WINDOW_SECONDS = 60;

// Maximum quantity for one dish in a cart.
export const MAX_CART_QUANTITY = 100;

// Order status is derived from placed_at and the clock. Minutes after placing.
export const ORDER_STATUS_MINUTES = {
  accepted: 2,
  preparing: 5,
  out_for_delivery: 15,
  delivered: 40,
} as const;

// Fixed eval user points, one per city (docs/DATA_NOTES.md).
export const CITY_CENTRES = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Pune: { lat: 18.5204, lng: 73.8567 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
} as const;

export type City = keyof typeof CITY_CENTRES;
