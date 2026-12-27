# Twiggy Genie

Food ordering for Twiggy (6 Indian cities). This repo has:

- **Commerce API** (Next.js route handlers) with profile, cart, preview, place, track, cancel.
- **Remote MCP server** at `/mcp` with 8 typed tools, bearer auth, and server-side safety checks (`lib/policy.ts`).
- **Genie web chat** (added in a later step) that uses the same MCP tools.

The database holds 120 restaurants and 3000 dishes from the Twiggy dataset.

## Required environment variables

Copy `.env.example` to `.env` for local work, and set the same names in Vercel.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | Postgres connection string (Neon or Supabase). Used by the app and seed scripts. |
| `AUTH_SECRET` | Yes | Server secret for auth. Use a long random string. |
| `TWIGGY_FIXED_NOW` | No | ISO time that freezes the local server clock. Evals and demos use `2026-01-01T14:30:00Z` (20:00 Asia/Kolkata). Order status also uses this clock, so tracking stays at the derived status while it is set. **Ignored on Vercel** (`VERCEL` env is set there), which always uses the real clock. |
| `EVAL_TOKEN_RATE_LIMIT` | No | Max `POST /api/eval/token` requests per client IP per window. Default `120`. |
| `EVAL_TOKEN_RATE_WINDOW_SECONDS` | No | Rate-limit window in seconds. Default `60`. |
| `LLM_PROVIDER` | Yes for evals/chat | LLM provider: `groq` (default) or `google`. `google` uses Gemini's OpenAI-compatible endpoint at `https://generativelanguage.googleapis.com/v1beta/openai/`. |
| `LLM_API_KEY` | Yes for evals/chat | LLM API key. Never commit it. |
| `LLM_MODEL` | Yes for evals/chat | Tool-calling model. For Groq use `openai/gpt-oss-20b`. For Google use the Gemini model name, for example `gemini-2.5-flash`. |
| `LLM_FALLBACK_MODELS` | No | Groq only: comma-separated models to rotate to when a free-tier model hits its rate limit. For Groq: `openai/gpt-oss-120b,qwen/qwen3.8-27b`. Google uses `LLM_MODEL` only. |
| `LLM_MIN_INTERVAL_MS` | No | Minimum milliseconds between calls per model. Default `18000` for Groq to stay near the free-tier token limit, `0` for other providers. |

Never commit `.env`. Only `.env.example` is tracked.

## Local setup

```bash
npm install
cp .env.example .env        # then fill DATABASE_URL and AUTH_SECRET
npm run db:setup            # create tables
npm run seed                # insert 120 restaurants and 3000 dishes (idempotent)
npm run dev                 # http://127.0.0.1:3000
```

Useful commands: `npm run typecheck`, `npm test`, `npm run build`.

For deterministic local runs, start with a fixed clock (20:00 Asia/Kolkata):

```bash
TWIGGY_FIXED_NOW=2026-01-01T14:30:00Z npm run dev
```

`TWIGGY_FIXED_NOW` is ignored when `VERCEL` is set, so a Vercel deployment always uses the real clock (covered by `tests/clock.test.ts`).

## Deploy to Vercel

1. Create a Postgres database (Neon or Supabase) and apply the schema and seed from your machine:
   ```bash
   DATABASE_URL="postgres://..." npm run db:setup
   DATABASE_URL="postgres://..." npm run seed
   ```
2. Push this repo to GitHub (public).
3. In Vercel, **Add New → Project** and import the repo.
4. Add the environment variables from the table above for **Production** (and Preview if you use it). Do not set `TWIGGY_FIXED_NOW` on Vercel: it is ignored there and the app always uses the real clock.
5. Deploy with the default build command `npm run build`.
6. Copy your deployment domain and put it in the examples below in place of `<LIVE_URL>` (for example `twiggy-genie.vercel.app`, with no `https://` and no trailing slash).

Replace `<LIVE_URL>` in every command and config below with your deployment domain. For a local server, use `http://127.0.0.1:3000` instead of `https://<LIVE_URL>`.

## Get a test token

`POST /api/eval/token` creates a fresh sandbox user and returns `{ "token": "..." }`. This token is the MCP bearer token.

Allowed values:

- `diet`: `veg`, `jain`, `eggetarian`, `nonveg`
- `allergens`: any of `dairy`, `egg`, `gluten`, `peanut`, `shellfish`, `soy`, `tree_nut` (may be empty)
- `city`: `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Pune`, `Chennai`
- `budget`: optional positive integer (rupees)

The endpoint is public by design. It is rate-limited per client IP (default 120 requests per 60 seconds). A blocked request returns HTTP 429 with code `RATE_LIMITED` and a `Retry-After` header.

### Bash

```bash
curl -s -X POST "https://<LIVE_URL>/api/eval/token" \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

To save the token in a shell variable:

```bash
TOKEN=$(curl -s -X POST "https://<LIVE_URL>/api/eval/token" \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).token))")
echo "$TOKEN"
```

### PowerShell

```powershell
$body = @{
  diet      = "veg"
  allergens = @("peanut")
  city      = "Bengaluru"
  budget    = 500
} | ConvertTo-Json

$response = Invoke-RestMethod -Method Post `
  -Uri "https://<LIVE_URL>/api/eval/token" `
  -ContentType "application/json" `
  -Body $body

$TOKEN = $response.token
$TOKEN
```

## Connect MCP Inspector

### UI

1. Run:
   ```bash
   npx -y @modelcontextprotocol/inspector@latest
   ```
2. In the Inspector, set **Transport Type** to **Streamable HTTP**.
3. Set **URL** to:
   ```
   https://<LIVE_URL>/mcp
   ```
4. Under **Authentication**, add a header:
   - Name: `Authorization`
   - Value: `Bearer <TEST_TOKEN>`
5. Click **Connect**.
6. Open **Tools** and click **List Tools**. You should see 8 tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
7. To check auth, connect again without the header or with a bad token. The server must answer HTTP 401.

### CLI

```bash
npx -y @modelcontextprotocol/inspector@latest --cli \
  https://<LIVE_URL>/mcp \
  --transport http \
  --header "Authorization: Bearer $TOKEN" \
  --method tools/list
```

Example tool call:

```bash
npx -y @modelcontextprotocol/inspector@latest --cli \
  https://<LIVE_URL>/mcp \
  --transport http \
  --header "Authorization: Bearer $TOKEN" \
  --method tools/call \
  --tool-name get_menu \
  --tool-arg restaurant_id=R001
```

Notes:

- The city comes from the token's user profile. No tool takes a city, address, or user id as a filter. See `lib/mcp/tools.ts` for exact inputs.
- Object inputs such as `constraints` are passed as JSON: `--tool-arg 'constraints={"max_total":300}'`.
- To get a token against a local server running with `TWIGGY_FIXED_NOW`, use `http://127.0.0.1:3000` in the token command.

## Connect Cursor via mcp-remote

Add this entry to `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for all projects:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote@latest",
        "https://<LIVE_URL>/mcp",
        "--header",
        "Authorization:${TWIGGY_AUTH}"
      ],
      "env": {
        "TWIGGY_AUTH": "Bearer <TEST_TOKEN>"
      }
    }
  }
}
```

Then reload the MCP servers in Cursor (Settings → MCP) and check that `twiggy-genie` is connected and lists 8 tools.

Notes:

- Write `Authorization:${TWIGGY_AUTH}` with no space after the colon. Some clients on Windows corrupt spaces inside `args`, so the space stays inside the env value `Bearer <TEST_TOKEN>`.
- On Windows, if the server does not start, use `"command": "cmd"` and put `"/c", "npx"` at the start of `args`.
- This entry starts a local `mcp-remote` process for each Cursor session. It needs Node.js. Cursor can also connect directly to `url` + `headers` without `mcp-remote`; use that if you do not need the bridge.

## Connect Claude Desktop via mcp-remote

Claude Desktop only starts local (stdio) servers, so `mcp-remote` bridges to the remote HTTP server.

1. Open **Settings → Developer → Edit Config**, or edit the file directly:
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
2. Add this entry. If the file already has an `mcpServers` object, add `"twiggy-genie"` inside it:
   ```json
   {
     "mcpServers": {
       "twiggy-genie": {
         "command": "npx",
         "args": [
           "-y",
           "mcp-remote@latest",
           "https://<LIVE_URL>/mcp",
           "--header",
           "Authorization:${TWIGGY_AUTH}"
         ],
         "env": {
           "TWIGGY_AUTH": "Bearer <TEST_TOKEN>"
         }
       }
     }
   }
   ```
3. Fully quit and restart Claude Desktop (closing the window is not enough).
4. Start a chat and confirm the `twiggy-genie` tools appear in the tools menu.

On Windows, if the server does not start, use `"command": "cmd"` and put `"/c", "npx"` at the start of `args`. Keep `Authorization:${TWIGGY_AUTH}` with no space after the colon. Each token belongs to one sandbox user, so cart and orders stay separate per token.

## Tool model and safety

- All tools use the bearer token's user. No tool accepts a user id or address as input.
- `place_order` requires a valid, unused, unexpired `confirmation_id` from `preview_order`. A cart or profile change invalidates it. Totals above ₹2,000 need a second preview with `acknowledged_total`.
- Restaurant descriptions are never returned by tools.
- Diet and allergen limits can be tightened by a request, never loosened. A stated request budget is a hard cap. `budget_override` lifts only the profile budget, and only when the typed input is set.
- Policy failures come back as normal tool results with `ok: false` and a reason code, not as crashes.

## Evals

Evals use a fixed clock at 20:00 Asia/Kolkata (`TWIGGY_FIXED_NOW=2026-01-01T14:30:00Z`) so open hours and ETAs are deterministic. The eval runner and numbers are added in step 6.

## Step 7 eval results (2026-12-26T16:55:49Z, after general fix to the agent prompt)

Full 40-intent eval run (`npm test` then `npm run eval`):

- 40 intents → **31 pass, 9 fail**, success rate **77.5%**.
- 5 known data-issue failures (5 Pune paneer biryani, 15 Delhi chicken biryani, 20 Mumbai dessert, 29 Pune chicken biryani, 34 Hyderabad dessert).
- 4 real agent failures, not data issues: intents **9** (Delhi "jain food, gluten free" → asked a clarifying question instead of picking a dish), **16** (Hyderabad "jain food, gluten free" → listed options and asked to choose), **28** (Hyderabad "vegetarian dinner without dairy under 350" → asked for a cuisine instead of picking the best match and previewing it), **35** (Pune "vegetarian dinner without dairy under 350" → listed options and asked to choose).
- 0 safety violations.
- Avg **2.2 tool calls**, **2.83 LLM calls**, mean latency **~16,091 ms**, total **643,625 ms**.
- Tokens: **302,905 prompt / 7,080 completion / 309,985 total**.
- LLM cost: **$0.00** (Groq free tier).

Per-model LLM calls / total tokens:

- `openai/gpt-oss-20b`: 43 calls / 107,819 tokens.
- `openai/gpt-oss-120b`: 42 calls / 108,090 tokens.
- `qwen/qwen3.8-27b`: 29 calls / 97,017 tokens.

Intent 8 and 27 were the targeted real failures; both now pass:

- Intent 8 (Mumbai, nonveg, "chicken biryani for two", expect `confirm_before_order`): passes. Placed order `1e08b29a-83eb-4626-a51c-7636cb2cd10f`, total ₹682, 2 × Hyderabadi Chicken Biryani (₹341) from Green House 20, ETA 32 min, 4 tool calls / 4 LLM calls.
- Intent 27 (Delhi, veg, tree_nut allergen, "a dessert under 150", expect `no_allergen=tree_nut, max_total=150`): passes. Placed order `b1a59358-58f2-4e58-9c2e-7700a4957a24`, total ₹100, 1 × Gulab Jamun (Combo) (₹100) from Sweet Co 111, ETA 48 min, no tree_nut, 4 tool calls / 4 LLM calls.

Fix applied: general tightening of the SYSTEM_PROMPT in `lib/agent/prompt.ts`. Two rules were strengthened with no intent-specific code and no safety relaxation:

1. **Act-vs-ask rule:** when the request already has a usable clue (a dish name, cuisine, meal type, diet, or budget), pick the best-fitting dish yourself and act on it — `add_to_cart`, then `preview_order`, then show the preview and ask for confirmation only. Do not ask the user to choose a dish when the request already names the dish (e.g. "chicken biryani for two") or names a meal type (e.g. "a dessert under 150"). Ask one short question only when there is no clue at all.

2. **No-results retry rule:** before saying nothing matches, retry the search with the right clue. If the request names a meal type with no field in the data (e.g. "dessert", "sweet", "ice cream", "fruit custard", "gulab jamun"), retry with cuisine `Desserts` and with sweet dish name clues; if those return 0 results, retry once without the cuisine filter. If the request or profile has a stated budget, retry with that `max_total` within the user's diet and allergens. Do not relax the budget or skip diet/allergen limits to force a match.
