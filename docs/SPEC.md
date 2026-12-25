# Final app spec

## Screens
- /signup, /login
- /profile: address (city + coordinates), diet, allergens, default budget
- /chat (Genie), desktop layout; cart moves to a bottom drawer on phones:

```
+--------------------------------------+------------------------+
| chat (streaming)                     | LIVE CART              |
| user: spicy veg under ₹300, 30 min,  | Restaurant, ETA        |
|       no peanuts                     | item  qty  price       |
|  > search_restaurants  ✓ (trace,     | total                  |
|  > get_menu            ✓  expandable,| active limits: veg,    |
|                           shows why  |  no peanuts, ≤₹300     |
|                           blocked)   +------------------------+
| genie: preview card                  | ORDER TRACKING         |
|        [Confirm order] [Change]      | PLACED > ... DELIVERED |
+--------------------------------------+------------------------+
```

## Test contract (exact)
POST /api/eval/token, body:
{"diet":"veg|jain|eggetarian|nonveg","allergens":[],"city":"...","budget":500}
Creates a fresh user, returns {"token":"..."}. Token is the MCP bearer token.
Public by design: rate-limit, sandbox these users.

## MCP tools (typed input AND output schemas)
| tool | input | notes |
|---|---|---|
| search_restaurants | cuisine?, veg?, max_price?, min_rating?, max_eta_min?, exclude_allergens? | open and safe results only |
| get_menu | restaurant_id | safe dishes; blocked ones listed with reason |
| add_to_cart | dish_id, quantity, mode: add (default) or set, constraints? | set + 0 removes. One restaurant per cart. `constraints` is typed: `diet?`, `exclude_allergens?`, `max_total?`, `max_eta_min?`, `budget_override?` |
| view_cart | none | items, total, ETA, active limits |
| preview_order | acknowledged_total? | returns confirmation_id, total, over_profile_budget, profile_budget, budget_override_applied, active limits |
| place_order | confirmation_id | |
| track_order | order_id | |
| cancel_order | order_id | only PLACED or ACCEPTED (assumption) |

No remove tool exists in the contract, so edits go through add_to_cart mode=set.

## Policy: check(profile, limits, dish, restaurant)
Used by search, menu, add, preview AND place. Returns ok or reasons.
- Allergens: union of profile and request. Missing allergen data = blocked. Empty list = none.
- Diet: jain = veg and jain_friendly; veg = veg; eggetarian = veg or egg (`veg_type = egg`); nonveg = all. Egg allergen always blocks.
- Diet and allergens: request may tighten profile, never loosen.
- Budget: profile budget is the default cap on search and normal carts. A budget stated in the request is a hard cap for that order and is never exceeded. The user may exceed the profile budget only by an explicit request (higher amount or clear bulk order); this override is an explicit server input in code, not only a prompt rule. Preview must state when the cart is above the profile budget. Total above ₹2,000 still needs the first `requires_reconfirmation` step.
- Budget override (typed input): `budget_override` is a boolean on `add_to_cart` `constraints` (also `POST /api/cart`). It is stored on the cart and checked by the policy engine. It lifts only the profile budget cap. A budget stated in the request (`max_total`, or `max_price` in search) is a hard cap and `budget_override` can never exceed it. `checkBudget` always reports `PROFILE_BUDGET_EXCEEDED` when the total is above the profile budget and the override is off. Preview shows `profile_budget`, `over_profile_budget`, `budget_override_applied` and says in its message when the cart is above the profile budget or uses the override. Add, preview and place all run the same policy check, so a cart above the profile budget is blocked unless the typed override is set.
- ETA: request value replaces the default, user may change it. Hard cap on cart ETA. Eval users use a fixed city-centre point per city (see DATA_NOTES.md). Travel = straight-line distance / 20 km/h, speed in config.
- Closed restaurant: blocked if `is_open=false` OR Asia/Kolkata clock is outside `open_hours` (handle `18:00-02:00` as overnight). Clock is Asia/Kolkata, injectable for tests. Evals use 20:00 IST, recorded in README.

## Confirmation
- id bound to user, cart version, total, address. 10 min TTL, single use, consumed atomically with order insert.
- Any cart or profile change invalidates it.
- Total above ₹2,000: first preview returns requires_reconfirmation and no id; call again with acknowledged_total equal to total.
- Limit: proves a preview ran, not that a human agreed. Say so in ARCHITECTURE.md.

## Commerce
- ETA = slowest dish prep + travel from distance. Put speed constant in config. Eval users get a default point per city.
- Status PLACED > ACCEPTED > PREPARING > OUT_FOR_DELIVERY > DELIVERED, derived from placed_at and clock. No worker.

## Data model
users, profiles, api_tokens (hashed), restaurants, dishes, carts (version, limits), cart_items, confirmations, orders, order_items. Passwords hashed with argon2 or bcrypt.

## Agent behavior
- Multi-turn edits: "make it two", "swap paneer for something less spicy".
- Ask ONE question only if missing fact changes the order and profile, cart, history cannot answer it. Else act and state assumption.
- Always show preview, wait for yes. "yes but make it two" is an edit, not a yes.

## Goals and bonus (after mandatory passes)
G1 streaming + tool trace. G2 "your usual". G3 SSE tracking. Then voice, Hinglish. Group orders last.

## Deliverables
Public repo, live deploy, README (get test token, connect Inspector/Cursor/Claude Desktop via mcp-remote, eval results), ARCHITECTURE.md, tests.
