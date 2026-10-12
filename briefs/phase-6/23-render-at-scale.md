# Brief 23 — 6.4 headless rendering at scale: engine, pilot, queue

One agent (Claude Code, Opus 5.5 high). Branch `phase6/render-scale`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`) that gives AI
coding agents a map of UI/design resources: 2,679 entries and ~119k items inside them (components, docs pages, gallery
examples), ranked by `tools/search.mjs`. The main goal (decision 7): an agent asking for "navbar" gets every navbar the
catalog knows, each directly openable — and search only finds what is mapped as an item. Sites are mapped by one URL
pattern per domain (`catalog/patterns/<domain>.json`, MCP-PLAN 3.3 / 6.1): sitemap urls, filter pages, `urls_from` /
`anchors_from` index pages, `paginate`, and since brief 08 `render: true` (the index page is rendered in headless Chrome
through `chrome-devtools-axi`, session `catalog-render`, and the rendered links/sections are cached in the corpus so builds
stay offline).

Read first, in full: `MCP-PLAN.md` "In a nutshell", "Decisions" (7, 8, 9, 10), 3.3, Phase 6 (6.1, 6.4), 6.8–6.9;
`briefs/phase-6/README.md`, `briefs/phase-6/05-pattern-review-batch.md`, `briefs/phase-6/12-design-sitemap-sites.md`
(how pattern batches were run), `briefs/phase-6/reports/08.md` (render + anchors, known CLI limits), `reports/11.md`
(Scrapling backend, `catalog/scrapling-hosts.json`); then `tools/patterns.mjs` (render section, `--check`,
`--fetch-filters`, `--suggest`), `tools/sitemap-items.mjs` (pattern options, `validatePattern`, `loadFilters`).

**The gap (measured 2026-10-12):** 361 non-repo domains of UI-ish types (gallery 108, component-library 102, icon-set 46,
asset-library 39, template 28, font-foundry 14, registry 10, block-library 5 …) have **zero items**. 89 of them were
reviewed and skipped with a reason; **272 were never reviewed** — most have no sitemap (226 of the 361), so their items can
only come from index pages, and many index pages are client-rendered. Only 5 patterns use `render` today. The queue is
`briefs/phase-6/sites/render-sites.tsv` (domain, type, origin, queue, crawl status, sitemap): 272 `unreviewed` (curated
first), 7 `over-cap`, 1 `revisit-js`.

**Coordinator decisions for this brief:**
- **Bot walls are not bypassed.** land-book.com, ui8.net, saasframe.io stay disabled (owner decision). For every other
  site: render only what a normal browser gets without solving a challenge; a challenge / "Attention Required" / Turnstile
  page means skip with reason `walled` — no stealth, no Scrapling for new hosts, no retries to get around it.
- **Over-cap galleries:** the earlier per-site cap of 3,000 is raised to **5,000** items per site for the 7 `over-cap` rows
  (pageflows.com, minimal.gallery, mindsparklemag.com, purelanding.page, interfaceingame.com, webzooo.com,
  webdesign-inspiration.com) — when a family exceeds it, keep the first 5,000 in sitemap order and report it. Write their
  patterns in this brief (their skip reasons already describe the families). Index must stay ≤ 40 MB.
- robots.txt is respected; ≤ 1 rendered page/s per host, ≤ 2 requests/s per host for plain fetches; the repo's UA.

## What to do

### 1. Measure before building
Sample ~30 queue rows across types and crawl states. For each, decide what it needs: sitemap pattern (no render), plain
`urls_from` / `anchors_from`, `render` index page, render + scrolling / "load more", render + paginated index, or skip
(landing page only, one-page demo, not a design resource, walled, dead). Tabulate it — this sets which engine work is worth
doing.

### 2. Engine work the measurement asks for (in `tools/patterns.mjs` / `tools/sitemap-items.mjs`)
Likely candidates — do the ones the sample needs, nothing speculative:
- **Scroll / load-more** for rendered index pages (infinite-scroll galleries): scroll until no new links or a cap of
  pages/links, or click a named "load more" control a bounded number of times; deterministic and cached.
- **Pagination of rendered pages** (`paginate` already exists for plain fetches).
- **Robustness at scale:** challenge/wall detection → skip with a reason (one failure → skip, as the plan says); timeouts
  and crashes don't poison the session; the ~8 kB `eval` output limit (brief 08) handled for big link lists; resumable
  `--fetch-filters` over a list of domains; one Chrome session reused; a clear per-domain log line.
- `--check <domain>` keeps working (one domain, offline, prints items / elements / variants / urls).
New pattern options get `validatePattern` rules, tests, and a line in `tools/README.md`.

### 3. Pilot
Write patterns (or reviewed skips) for **the 7 over-cap sites, the revisit row, and ~20 unreviewed rows** spanning the
needs you found (all curated rows among them). Each pattern goes through `bun tools/patterns.mjs --check <domain>` and a
spot check of 5 item urls (200, and the page is the item the pattern says).

### 4. The batch kit for the rest
The remaining ~250 rows will be done by cheaper agents (DeepSeek through omp, one batch of ~40 rows each, in parallel,
each writing only its own `catalog/patterns/<domain>.json` files — they must not change engine code). Write
`briefs/phase-6/23b-render-batch.md`: a self-contained batch brief in the style of 05 / 12 — what to decide per site, how
to use render / scroll / pagination options with real examples from your pilot, skip reasons, the wall rule, checks, the
report format (`briefs/phase-6/reports/23b-<from>-<to>.md`, a per-domain table), and the marker line
`PHASE6-DONE-23B-<from>`. Leave the pilot rows marked done in `render-sites.tsv` (add a `status` column) so batches start
after them.

## Tests (no network)
Each new engine option (fixture HTML / fake CLI output), challenge detection, the eval-output chunking, resumability;
`validatePattern` for new options. Keep every existing test green.

## Do not
- Add dependencies; touch the three disabled hosts; enable new Scrapling hosts; bypass walls.
- Change ranking (`tools/search.mjs`), records, repo-tree code, registry-url configs or `tools/mcp.mjs` beyond a one-line
  `INSTRUCTIONS`/description fix if something is wrong.
- Write into `catalog/corpus/` anything except the caches the pattern tooling writes for the domains you work on
  (`catalog/corpus` is a symlink to the shared corpus).
- Run `bun tools/build.mjs` against sources changes — `bun tools/index.mjs` (items + index) in your worktree is fine.

## Done when
- `bun test ./tools` passes with the new tests; `bun tools/eval.mjs` not lower than main's (headline 1.000 / 0.785,
  descriptive 1.000 / 0.758, judged sets 0.978/0.832/0.753 · 0.892/0.769/0.752 · 1.000/1.000/0.870 · 0.971/0.876/0.890);
  if new items put unjudged hits into the judged sets' top 5, have them graded by a blind judge subagent (query + hit line
  only, rules `tools/eval/judge-rules-b19.md`, a new dated judge file read by `tools/eval.mjs`) so it ends at 0.
- The pilot's patterns pass `--check`; index size and item count before/after reported (≤ 40 MB).
- `briefs/phase-6/23b-render-batch.md` and the updated `render-sites.tsv` are committed.
- Report `briefs/phase-6/reports/23.md`, committed on your branch with the code: the measurement table, engine changes,
  every pilot domain (route, items, elements, skip reason), over-cap results, index/eval numbers, how you would split the
  remaining rows into batches, anything you were unsure about. Last line of your final message: `PHASE6-DONE-23`. Do not
  merge or push.

The other agents in parallel: brief 22 (`phase6/repo-items-fixes`: repo-trees, items repo step, `mcp.mjs` repo functions,
`catalog/overrides.json` `repo_trees`) and brief 24 (`phase6/screenshots`: `tools/screenshot.mjs`, Chrome session
`catalog-shot` — use only `catalog-render`).
