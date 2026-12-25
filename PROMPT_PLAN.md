# Prompt plan
Paste one prompt at a time. Move on only when the check passes.

## 0. Data audit
"Read AGENTS.md and docs/. Download https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip into data/ and read its README, fields and all 40 intents. Write docs/DATA_NOTES.md: field mapping, intent table (constraints, expected outcome, ambiguity), injection samples described as patterns. List SPEC conflicts. No app code."
Check: you answered the ambiguities (eggs, budget, location) and SPEC is updated.

## 1. Scaffold and seed
"Set up the stack, schema and an idempotent seed script."
Check: 120 restaurants, 3000 dishes; rerun adds nothing.

## 2. Policy engine
"Write lib/policy.ts and ETA per SPEC, tests first: allergen, each diet, missing data, budget, closed hours, loosening attempts."
Check: tests green.

## 3. Auth and commerce API
"Signup, login, profile, /api/eval/token, search, menu, cart, preview, place, track, cancel."
Check: tests for user isolation, expired/reused/stale confirmation, double place, above ₹2,000.

## 4. MCP server
"Expose the 8 tools at /mcp with bearer auth, input and output schemas, calling the same service functions."
Check: full order in MCP Inspector; no token gives 401.

## 5. Deploy
"Deploy app and DB. Write README connect steps."
Check: Inspector works against live URL.

## 6. Evals
"npm run eval: at least 25 intents end to end, fresh user each. Judge from DB state, not an LLM. Report success, violations, avg tool calls, latency, cost. Include injection, allergen, diet, budget traps. Save every failure."
Check: real numbers in README. Genie runner is plugged in at step 7; rerun then.

## 7. Genie
"Build /chat per SPEC screens using the MCP tools; withhold place_order from the model; live cart; tool trace. Rerun evals through Genie."
Check: multi-turn edits work; no order without yes.

## 8. Goals, bonus, docs
"G1 to G3, then voice and Hinglish. Write ARCHITECTURE.md: why confirmation id is in code, ask vs act, one eval failure and the fix."
Check: live demo works, evals still pass.
