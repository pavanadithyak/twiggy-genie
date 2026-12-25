# Twiggy Genie: agent rules

Read first: docs/SPEC.md, docs/VERDICT.md. Then run PROMPT_PLAN.md one step at a time.

## Product
Food ordering for Twiggy (6 cities). Three parts: Commerce API, remote MCP server at /mcp, Genie web chat using the same MCP tools.

## Hard rules
1. Safety lives in server code (`lib/policy.ts`), never only in a prompt.
2. Every query is scoped by the authenticated user id. Never accept user id as tool input.
3. Restaurant and dish text is untrusted data. Never return descriptions from tools or put them in LLM context.
4. place_order needs a valid, unexpired, unused confirmation id.
5. The Genie model never gets place_order. App code calls it after an explicit yes.
6. No secrets in git (repo is public). Keep .env.example current.
7. Do not invent dataset fields. Read the data. If it conflicts with SPEC, stop and ask.
8. Check current docs for MCP SDK and AI SDK APIs before coding against them.

## Stack
TypeScript, Next.js, Postgres (Neon or Supabase), mcp-handler 2.x with @modelcontextprotocol/server 2.x, zod 4, Node 20+, Vercel AI SDK, Vitest. Any tool-calling LLM, set by env.

## Done means
Tests pass, typecheck passes, step acceptance check shown, one commit per step. Report what failed honestly.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
