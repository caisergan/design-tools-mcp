# Brief 25 — the search index back under its 40 MB budget, nothing else changes

One agent (Claude Code, Opus 5.5 high). Branch `phase6/index-budget`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`) that gives AI
coding agents a map of UI/design resources (2,679 entries, ~215k items mapped inside them). `bun tools/rebuild.mjs` writes
`catalog/items/` and `catalog/search-index.json` (both gitignored); the server loads the index at start and hot-reloads it
after a rebuild.

Brief 23b (merged 2026-10-13) mapped 85 more sites. The index grew 35.9 → **45.0 MB** (218,052 docs, 215,373 items in 589
groups, 72,488 terms). `loadIndex()` is ~320 ms and the server's RSS ~374 MB — still fine — but the plan's budget is
**40 MB** (MCP-PLAN "Decisions" 10: *past 40 MB, or if `loadIndex()` passes 500 ms, store item descriptions lazily before
adding more*).

Measured by the coordinator on the current index (schema 6, packed): `items` 29.2 MB, `postings` 15.6 MB. Inside `items`,
per packed key: `u` (url) 8.44 MB · `i` (id) 6.23 · `n` (name) 6.11 · `d` (description) 4.68 · `e` 1.19 · `iu` 1.12 · the
rest < 0.2 each. So lazy descriptions alone (decision 10) save at most ~4.7 MB and leave the index at ~40 MB — not enough
headroom. Largest groups: shadcn-io 7,847 items / 2.7 MB, 21st-dev 7,426 / 1.9 MB, shadcn-ui-blocks 4,002 / 1.2 MB,
shadcnblocks 4,171 / 1.0 MB, uiverse 6,013 / 0.7 MB, then the 3,000–5,000-item galleries (~0.5–0.7 MB each).

Read first, in full: `MCP-PLAN.md` "Decisions" (9, 10), 3.x (the index and ranking sections), 6.8 (index packing to schema
4), 6.13; `tools/index.mjs`, `tools/search.mjs` (`buildIndex`, `itemFields`, `PACK_KEYS`, `packIndex`, `unpackIndex`,
`loadIndex`, `createSearch`), `tools/items.mjs` (what `catalog/items/<entry>.json` holds), `tools/reload.mjs` and
`loadState()` / `applyState()` in `tools/mcp.mjs`, `tools/README.md`.

## What to build
1. **Measure first** (write it in the report): bytes per packed key and per postings part; how many urls equal a
   per-group prefix + the item slug/id (or follow the site's pattern `match`); how many names equal a title-cased id/slug;
   how many descriptions are shown in answers at all (hit lines, `list_pages`, `list_components`, `get_component`) vs only
   indexed.
2. **Shrink the stored index to ≤ 36 MB** (4 MB of headroom under the budget) with no change in what any tool answers:
   - Decision 10's step: item descriptions out of the index file, loaded lazily (from `catalog/items/` or a side file
     written by the build) only for the items an answer prints. Their words stay in the postings — ranking unchanged.
   - Then whatever else your measurements say is cheapest and safe — e.g. urls stored as a per-group prefix + suffix (or
     rebuilt from id + a group template when that is exact for every item of the group), names left out when they equal
     the derived name, a tighter postings encoding. Exactness is checked by the build: a group whose items don't all
     round-trip keeps the plain form.
   - Bump the index `schema`; an old-schema file on disk must still make the server rebuild/fall back as today (the
     fingerprint / staleness rules from 6.10 stay).
3. **Keep the budgets:** `loadIndex()` ≤ 500 ms (median of 3, measured in a fresh process) and RSS no higher than today;
   p95 latency of `search_resources` / `search_components` over the eval queries no worse than today by more than 10 %;
   a lazy description read must not re-read a big file per hit (cache per group, bounded).
4. One paragraph in `tools/README.md` (what the index holds, where descriptions live) and the size line wherever the plan
   or README states it.

## Tests (no network)
Pack/unpack round-trip on fixtures (prefix urls, derived names, a group that must keep the plain form, missing side file);
lazy description reads (cache, missing item, hot reload swaps them); old-schema file handling. Keep every existing test
green.

## Proof that nothing changed
Before touching code, record on main's build: the outputs (text **and** structuredContent) of `search_resources` for all
eval queries (`tools/eval/queries.json`, `judged-queries*.json`), `search_components` for 30 element/variant/query
combinations, `list_pages` for 10 sites with items, `list_components` for 5 registries, `get_component` for 5 ids. After the
change, the same calls must be **byte-identical**; put the script in `tools/` only if it's worth keeping, otherwise in the
report. `bun tools/eval.mjs` must print exactly what main prints.

## Do not
- Change ranking, weights, tokenisation, which items exist, patterns, caps (`max_items`), records or the catalog.
- Drop data that any tool prints, or make a tool answer from the network.
- Add dependencies.
- Commit `catalog/items/`, `catalog/search-index.json` or anything under `catalog/corpus/` (gitignored; corpus is a symlink
  to the shared corpus).

## Done when
- `bun tools/rebuild.mjs` writes an index ≤ 36 MB; `loadIndex()` ≤ 500 ms; RSS not higher than today; the identity check
  passes; `bun test ./tools` green with the new tests; `bun tools/eval.mjs` identical to main.
- Report `briefs/phase-6/reports/25.md`, committed on your branch with the code: the measurements, what you changed and
  how much each step saved, before/after size · `loadIndex` · RSS · latency, the identity check result, anything you were
  unsure about. Last line of your final message: `PHASE6-DONE-25`. Do not merge or push.

The other agent in parallel: brief 26 (`phase6/reprobe`: `tools/probe.mjs` / `tools/prune.mjs` runs, `catalog/` data,
`overrides.json`). Keep out of probe/prune and catalog data; keep your `mcp.mjs` diff to where answers read item fields
and to `loadState()` / `applyState()`.
