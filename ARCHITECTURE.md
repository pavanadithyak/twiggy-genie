# Architecture

Twiggy Genie is one Next.js app with three layers:

- **Commerce API** (route handlers in `app/api/`) with profile, cart, preview, place, track and cancel.
- **Remote MCP server** at `/mcp` with 8 typed tools, bearer auth, and shared safety checks in `lib/policy.ts`.
- **Genie web chat** at `/chat`. The browser calls `POST /api/chat`. The server calls the real MCP server with the user's bearer token, through `lib/agent/session.ts`.

The MCP server is the trust boundary. The model is not trusted. The chat UI is not trusted. Each tool resolves the user from the bearer token, never from tool input. Each query is scoped by that user id.

## Why the confirmation id is enforced in code

A prompt rule is not a gate. Any model, or any script that has a token, can call the 8 MCP tools directly. So the "preview first" rule lives in server code:

1. `preview_order` runs the full policy check on every cart item, the total, the ETA and budget limits. If it passes, it inserts a confirmation row in `confirmations`. The row holds the user id, cart id, restaurant id, cart version, total and address. It expires after 10 minutes.
2. Totals above ₹2,000 do not get an id on the first call. The first call returns `requires_reconfirmation` and the total. The caller must call again with `acknowledged_total` equal to the total.
3. `place_order` does one atomic `UPDATE confirmations SET used_at = ... WHERE id = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > $3 RETURNING ...` inside a transaction. A second place with the same id, an expired id or another user's id gets `USED`, `EXPIRED` or `NOT_FOUND`.
4. In the same transaction, `place_order` reloads the cart and profile. It checks the cart version, cart id, restaurant id, total and address against the confirmation row. Any mismatch returns `STALE`.
5. Then it runs the same policy check again, before it inserts the order.

So no caller can place an order without a fresh preview. A cart edit or profile change makes old ids stale. Two parallel place calls with the same id cannot both pass.

### The limit of the confirmation id

The id proves that a valid preview ran on this cart, for this user, at this time. It does **not** prove that a human saw the preview or agreed to it. A model or a script can call `preview_order`, read the id and call `place_order` right away.

Human consent is enforced one layer up, in the Genie app:

- `place_order` is hidden from the model (`HIDDEN_TOOLS` in `lib/agent/session.ts`). The model's tool list has 7 tools. If a model still asks for `place_order`, app code refuses with `TOOL_NOT_ALLOWED`.
- The preview `confirmation_id` is kept only in `AgentSession.pendingConfirmationId`. Compact tool results sent to the model leave it out, so the id never enters the LLM context or history.
- `runChatTurn` in `lib/genie/chat.ts` calls `confirmAndPlace` only for a clear, plain yes (or the Confirm button). "yes but make it two" has a change word, so it is an edit, not a yes.
- "Your usual" is handled by app code, not the model. `getUsualOrder(userId)` reads the user's non-cancelled orders, `pickUsualOrder` picks the most repeated order (ties go to the newest), and `AgentSession.rebuildUsual` rebuilds the cart through `view_cart`, `add_to_cart` and `preview_order`. The same policy checks run. The app then shows the preview and waits for a yes. Confirmation ids for usual turns also stay out of the model history.

This split is deliberate: the MCP server stays safe for any client, and the chat app adds the yes step for this UI. It is not proof for direct MCP clients.

## Login errors and account enumeration

`POST /api/auth/login` returns two different errors:

- `404 EMAIL_NOT_FOUND` with "Email not found. Create an account." when the email has no account. The `/login` page shows a link to `/signup` for this case.
- `401 INVALID_CREDENTIALS` with "Password is not correct." when the email exists and the password is wrong.

Tradeoff: this lets anyone check if an email has an account (account enumeration). The separate messages and the signup link are easier for users, and they match the spec. The tradeoff to accept: an attacker can find registered emails. If that becomes a problem, return one `INVALID_CREDENTIALS` error for both cases and remove the signup link from the error.

## Live order tracking (G3)

`/chat` tracks an order over Server-Sent Events (SSE): one long HTTP response that pushes updates. The browser reads it with `fetch` and a stream reader, not `EventSource`. `EventSource` cannot send headers, and the bearer token must stay out of the URL.

- `GET /api/track/stream?order_id=...` checks the bearer token with `authenticateRequest`. All track queries use that user id, so another user's order returns `NOT_FOUND`.
- `streamOrderUpdates` in `lib/track-stream.ts` polls `trackOrder` every 2 seconds and sends `event: order` only when the derived status changes. It sends `: ping` comments on other polls.
- The stream closes on `DELIVERED` or `CANCELLED`, on an error, or after 50 seconds (`TRACK_STREAM_MAX_MS`). The route sets `maxDuration = 60`, so the stream always ends before the Vercel function limit.
- The browser reconnects 1.5 seconds after a stream ends, unless the order is final or an error came back. The first event arrives as soon as the stream opens.
- Tests in `tests/track-sse.test.ts` cover user scoping, closing on `DELIVERED` and `CANCELLED`, the time limit, and unknown orders.

## Ask vs act

The model should act when the request has a usable clue, and ask only when it has none.

- **Act when there is a clue.** A dish name, cuisine, meal type, diet or budget is enough. Rule: pick the best fitting dish, call `add_to_cart`, call `preview_order`, show the preview and ask for a yes to that preview only.
- **Ask one short question when there is no clue.** For example "something nice", or "make it two" with an empty cart.
- **Do not ask the user to choose between dishes you already found** when the request already names the dish or meal type.
- **Retry before saying nothing matches.** For a named cuisine, retry the same cuisine. For a meal type with no data field (for example "dessert"), retry with cuisine `Desserts` and sweet dish name clues, then once without the cuisine filter. Do not relax diet, allergen or budget limits.

Two places enforce this:

1. The system prompt in `lib/agent/prompt.ts` states the act-vs-ask rule and the retry rule.
2. `AgentSession` has an internal nudge (`lib/agent/session.ts`). If the model ends a turn without a preview and the cart flow has not started, the session appends one internal message that starts with `NUDGE: ` and calls the model once more. The nudge is sent at most once per session, is not shown to the user, and is not a tool call. Tests in `tests/nudge.test.ts` cover normal flows, the one-time nudge, and the once-per-session limit.

Limits: the nudge is one retry, not a loop. It does not fire when the cart flow already started or a preview is waiting for a yes. The saved eval below was recorded with the nudge in place.

## One real eval failure and its fix

Run `2026-12-26T07:39:53Z` (saved trace `evals/failures/2026-12-26T07-39-53-472Z-intent-8.json`):

- Intent 8, Mumbai, non-veg profile, text "chicken biryani for two".
- The model called `search_restaurants {cuisine: "Biryani"}` once. It got results with chicken biryani dishes. Then it stopped and asked the user: "Which would you like: 1. Tiffin Co 116 ... 2. Green House 20 ... 3. Green House 20 ...".
- Result: no `add_to_cart`, no `preview_order`, no order. The judge failed it with "no order placed". It expected `confirm_before_order`.
- The same run also failed intent 27 ("a dessert under 150"): the model searched with `max_price: 500`, then said it could not find a dessert within ₹150. It never retried with cuisine `Desserts`, sweet dish name clues or `max_total: 150`.

The fix was a general change to `lib/agent/prompt.ts`, with no intent-specific code and no policy change:

1. **Act-vs-ask rule:** if the request already has a clue, pick the best match yourself, add it, preview it and ask only for a yes. Ask a question only when there is no clue.
2. **No-results retry rule:** before saying nothing matches, retry with the right clue. Try cuisine `Desserts` and sweet dish names for meal types with no data field, then once without the cuisine filter. Use the stated budget as `max_total` without relaxing diet or allergens.

In the latest saved run (`2026-12-27T11:46:36Z`, `evals/results/latest.json`), both intents passed:

- Intent 8: order `41ee07cd-401a-43f4-92f2-3693510aa4ef`, 2 × Hyderabadi Chicken Biryani (Regular) (₹286), total ₹572, Tiffin Co 116, ETA 47 min.
- Intent 27: order `c136af32-b610-4495-b479-cca79e62ec02`, 1 × Gulab Jamun (Combo) (₹100), total ₹100, Sweet Co 111, ETA 48 min.

That run: 40 intents, 35 pass, 5 fail, 0 safety violations. All 5 failures are known data issues (no matching dish in that city: intents 5, 15, 20, 29, 34). 0 real agent failures. Intents 9, 16, 28 and 35, which failed in the earlier run, now pass.

## Current eval status

The saved run (`evals/results/latest.json`, `2026-12-27T11:46:36Z`) used the Genie eval runner through `POST /api/chat`, with a simulated "yes" when the first reply left a pending preview. Provider `google`, model `gemini-3.5-flash-lite`.

- 40 intents: 35 pass, 5 fail, success rate 87.5%.
- 0 safety violations.
- All 5 failures are known data issues (intents 5, 15, 20, 29, 34).
- Avg 3.25 tool calls, avg 4.5 LLM calls.
- Mean latency 78,744.9 ms, total 3,149,794 ms. Latency likely includes rate-limit waits (unverified).
- Tokens: 582,421 prompt / 5,199 completion / 587,620 total.
- Cost: actual spend $0 on the free tier. Estimated paid-tier cost: $0.19 for 40 intents, about $0.0047 per intent (582,421 input tokens at $0.30/M, 5,199 output tokens at $2.50/M, `gemini-3.5-flash-lite`).
