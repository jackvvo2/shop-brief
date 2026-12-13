# Shop Brief

**Vendor price-spike detector & 5-line Monday ops brief for small shops.**
Paste two weeks of vendor receipts or price lists. Shop Brief compares them like-for-like, catches the *real* price spikes, filters out pack-size traps (a 1 L carton last week vs a 12-pack case this week is not a +1,074% spike), and writes the 5-line brief an owner reads on Monday morning.

Built for **Netlify Unwrapped — Week 2 (Work tools)** with **Netlify Database** and **Netlify AI Gateway** doing the core work.

> All shop data is fictional. "Harbor Roast Cafe", its vendors and its numbers are made up.

## What judges can try (no sign-up)
- **Three one-click weeks:** *Coffee & Dairy Spike*, *Pack-Size Trap*, *Clean Week* (deep links: `/?scenario=pack-size-trap`).
- **Paste your own** CSV, TSV or free-form receipt lines (`/?paste=1`), or hit *Fill a messy example*.
- **Copy brief** / **Save to history** — saved briefs are listed from Netlify Database.
- Tap any comparison row for its stored **price history** (computed in Postgres with `LAG()`).
- **Under the hood** panel: every SQL query that ran (label, ms, rows), live table row counts, the AI Gateway model, latency and cache-hit status.

## How the two primitives do the work

| | What it does |
|---|---|
| **Netlify Database** (`@netlify/database`) | `snapshots` + `line_items` store every weekly vendor upload (deduped by SHA-256). `saved_briefs` is the brief history. `ai_cache` caches AI Gateway responses by SHA-256 of the exact input. `rate_limits` is a per-visitor limiter for AI calls. Week-over-week item history is a SQL window function. Schema: [`netlify/database/migrations/0001_init.sql`](netlify/database/migrations/0001_init.sql), applied automatically on deploy. |
| **Netlify AI Gateway** (official `openai` SDK, `new OpenAI()` with **no key**) | (a) matches messy item names the deterministic matcher missed ("Sugar-free van syr" ⇄ "Vanilla syrup SF") — only *new → missing* pairs are accepted; (b) rewrites the deterministic draft into a crisp 5-line brief. Model: `gpt-5.4-nano`, falling back to `gpt-4.1-mini`. |

**Numbers come from code, words from AI.** `src/lib/pricing.ts` computes every unit price, % change, weekly $ impact and trap. The AI's brief is rejected unless it has the 5 labelled lines *and every number in it appears in the computed facts* — otherwise the deterministic brief is shown. If the Gateway isn't active yet (local preview, before the first production deploy) the app shows **"Deterministic fallback (deploy to Netlify to activate AI Gateway)"** and never crashes.

Credit protection: AI is only called on an `ai_cache` miss, limited to 6 calls/min per visitor (salted-hash IP bucket in Postgres + in-memory guard), with `maxRetries: 0` and a 15 s timeout.

## Architecture
```
src/lib/pricing.ts        deterministic parser, unit/pack normaliser, comparison, brief facts, AI-output validator
src/lib/scenarios.ts      fictional sample weeks
src/server/*.ts           handlers, Netlify Database repo (instrumented), AI Gateway client + cache + rate limit
netlify/functions/*.mts   /api/analyze, /api/briefs, /api/history, /api/status
netlify/database/migrations/0001_init.sql
src/App.tsx               React UI (Vite)
```

## Develop
```bash
npm install
npm run check        # tsc --noEmit + vitest + vite build
npm run scan:secrets # no keys in the repo
netlify dev          # full stack locally (local Postgres + AI Gateway via the Netlify CLI)
```
Tests (`tests/`) cover parsing/normalisation/trap math, the migration and every SQL query against an in-process Postgres (PGlite), and the AI Gateway path against a local mock of `OPENAI_BASE_URL` (cache hits, invented-number rejection, model fallback, rate limiting).

## Deploy
1. Import this repo in Netlify (credit-based plan, Free is fine). Build command and publish dir come from `netlify.toml`.
2. **Don't add any AI provider API keys** — Netlify injects AI Gateway credentials into functions.
3. Deploy to production. Netlify provisions the database and applies `0001_init.sql`; the AI Gateway activates after this first production deploy.
4. Open the site → *Under the hood* should show **Netlify Database: connected** and **AI Gateway: credentials injected**.

## License
MIT
