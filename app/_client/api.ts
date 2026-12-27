export const TOKEN_KEY = 'twiggy_token';
export const CHAT_SESSION_KEY = 'twiggy_chat_session_id';

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai'] as const;
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'] as const;

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  window.localStorage.removeItem(TOKEN_KEY);
  window.localStorage.removeItem(CHAT_SESSION_KEY);
}

export function getChatSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  return window.localStorage.getItem(CHAT_SESSION_KEY);
}

export function setChatSessionId(sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(CHAT_SESSION_KEY, sessionId);
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getToken();
  return { ...extra, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}
