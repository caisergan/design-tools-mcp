# Brief 26 — 6.7 re-probe, the baseline table, and the catalog junk Phase 6 turned up

One agent (Claude Code, Opus 5.5 high). Branch `phase6/reprobe`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`) that gives AI
coding agents a map of UI/design resources (2,679 entries, ~215k items). Phase 6 (briefs 01–24 + 23b, all merged by
2026-10-13) mapped pages inside sites (patterns + sitemaps + headless render), repo trees, registry urls, preview images and
screenshots. What has not been redone since 2026-09-23 is the reachability sweep: `catalog/reachability.json` still marks
**1,326 entries `unreadable:*`** (no-endpoint 1,248 · dead 31 · bot-walled 25 · repo-gone 12 · gated 10). The server
already hides `unreadable:*` for an entry with mapped pages and says `pages:N` instead (`entryFlags` in `tools/mcp.mjs`),
so the number in the plan no longer says what an agent actually meets.

MCP-PLAN 6.7 (read it): *Re-run `probe.mjs` + `prune.mjs --apply` after 6.1–6.5 and update the baseline table.* **Done
when:** unreadable count drops from 1,328 to roughly 700–800; `list_pages("navbar.gallery", variant: "mega-menu")` returns
deep links; `element: "navbar"` returns navbar.gallery examples with variants and 21st.dev navbar items as `gated`; the
build's items-per-site report has no curated site at 0 items without a reason.

Read first, in full: `MCP-PLAN.md` "Baseline", "Decisions", 6.1–6.14 (skim the results sections), `tools/README.md`;
`tools/probe.mjs` (endpoints and `--previews`), `tools/prune.mjs`, `tools/build.mjs` (how `reach`, `probe`, `overrides.json`,
`blocklist.json` reach `catalog.json`), `tools/rebuild.mjs`, `entryFlags` / `flags` in `tools/mcp.mjs`,
`briefs/phase-6/reports/23.md`, `24.md`, `23b-*.md`, `briefs/phase-6/sites/render-sites.tsv`.

## What to do
1. **Re-probe.** `bun tools/probe.mjs --force` (endpoints) and `bun tools/probe.mjs --previews --retry` (do **not** lose the
   1,687 og previews: diff `probe.json` before/after and report how many previews were kept, gained, lost and why).
   Then `bun tools/prune.mjs` (dry run) → review → `bun tools/prune.mjs --apply` (marks only; never `--delete`).
   Respect what the repo already respects: robots.txt, ≤ 2 req/s per host, no bot-wall bypass, never fetch land-book.com,
   ui8.net or saasframe.io (disabled hosts, owner decision). If a run takes long, run it in the background and watch it.
2. **Count what an agent meets.** Report, before and after: `reach` unreadable by reason; *effective* unreadable = marked
   unreadable **and** no mapped items **and** no local corpus copy (what `entryFlags` would still show) — by reason and by
   origin (curated / awesome-lists / x-community) and type. If `prune.mjs` should itself count mapped items or a
   screenshot as readable, propose it in the report with the numbers; change `prune.mjs` only if it is small and tested.
3. **The plan's Done-when checks** (6.7 above): run each against a fresh server and paste the answers (trimmed) in the
   report. For "no curated site at 0 items without a reason": list curated, non-repo entries of a component/section/gallery/
   template/icon/font kind with 0 items and no skip file / reason; for each, say why (skip file, walled, no sitemap, …) or
   that it is a gap. Do not map new sites here — list the gaps as a queue file `briefs/phase-6/sites/gaps-after-6.7.tsv`.
4. **Catalog junk** found during Phase 6 — fix at the source the build already uses (`catalog/overrides.json`,
   `catalog/blocklist.json`, or the source file under `catalog/sources/` — your call, say why):
   - `awwwards-com-awwwards-colle` — cut url `https://awwwards.com/awwwards/colle` (curated);
   - `document-body-style` — not a site (`https://document.body.style`, x-community);
   - `dribble-com` — typo of dribbble.com (x-community);
   - entries whose **mapped items hang on a single-page entry** because the domain has no site entry (e.g. pixelbuddha.net's
     3,000 mockups under `pixelbuddha-net-mockups-12111-knit-beanie-mockup`, pixeden under a MacBook mockup page): list every
     such case (items > 50 on an entry whose url is a deep page), and fix them the way the build supports (rename/promote the
     entry to the site, or another way you justify). Do not change patterns.
   - anything else of the same kind you trip over (dead duplicates, cut urls); list each with the fix.
5. **Update the plan:** the Baseline table gets a second column "2026-10-13" (entries, unreadable by reason, effective
   unreadable, items, entries with items, previews, index size, startup/search latency); 6.7 gets **done** with a results
   section `6.15` in the style of 6.13/6.14.

## Tests
Any code you change gets tests (no network). Keep every existing test green.

## Do not
- Delete entries with `prune.mjs --delete`, or drop entries just because they are unreadable — marks only.
- Change ranking, patterns, the index format, or `tools/search.mjs` / `tools/index.mjs` (brief 25 is changing the index in
  parallel).
- Commit anything under `catalog/corpus/`, `catalog/items/` or `catalog/search-index.json` (gitignored; corpus is a symlink to
  the shared corpus). `catalog/probe.json`, `catalog/reachability.json`, `catalog.json`, `ROUTER.md`, `llms.txt` are tracked —
  commit them.
- Write the owner's home path or any token into tracked files (the repo is public).

## Done when
- Probe + previews + prune re-run and applied; `probe.json` previews not lost (or each loss explained); `bun test ./tools` green;
  `bun tools/eval.mjs` — headline and judged sets equal to main, or every change explained hit by hit (a fixed junk entry may
  move a hit; if so, say which).
- The 6.7 Done-when checks pasted; gaps queue written; junk fixed and listed; MCP-PLAN Baseline + 6.7 + 6.15 updated.
- Report `briefs/phase-6/reports/26.md`, committed on your branch with the data and code: commands run and their time,
  before/after counts, the checks, the junk list with fixes, anything you were unsure about. Last line of your final message:
  `PHASE6-DONE-26`. Do not merge or push.

The other agent in parallel: brief 25 (`phase6/index-budget`: `tools/index.mjs`, `tools/search.mjs`, item-field reads in
`tools/mcp.mjs`). Keep your `mcp.mjs` diff to zero unless a check above needs a fix; then keep it minimal and say so.
