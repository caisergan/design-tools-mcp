# Brief 28 — Phase 6 loose ends, data: missing 2B records, the `_review.md` pass, the gaps queue

One agent (Claude Code, Opus 5.5 high). Branch `phase8/loose-ends-data`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that
gives AI coding agents a map of UI/design resources: 2,688 entries (sites, GitHub repos, pages) and 215,672 items
(registry components with code, docs pages, gallery examples) behind one ranked search index. Each entry carries a
Phase 2B **record** (`catalog/metadata/<id>.json`: what it is — type, categories, summary, elements, keywords …) written by
an extraction agent from a no-LLM crawl digest. Phase 6 is done (MCP-PLAN 6.8–6.15); three data gaps were left open.
Another agent works in parallel on brief 27 (`phase8/loose-ends-code`: README discovery in probe/fetch/prune, agent-skill
docs items, record type in `tools/tag.mjs`) — see "Do not".

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "In a nutshell", "Decisions", Phase 2B (incl. 2B.1) and 6.15;
`catalog/metadata/RUN.md` (the extraction runbook), `catalog/metadata/schema.json`, `tools/prompts/metadata-v2.md`,
`tools/metadata-queue.mjs`, `tools/crawl.mjs` (header), `tools/metadata-batch.mjs`, `tools/metadata-run.mjs`,
`tools/metadata-check.mjs`, the merge in `tools/build.mjs` (records, `overrides.json`, `blocklist.json`); for part 3
`briefs/phase-6/23b-render-batch.md` (how a site gets a pattern or a skip; follow it), `briefs/phase-6/reports/26.md`.

## 1. Records for the entries that have none
58 entries have `metadata: "missing"` (`jq '.items[] | select(.metadata=="missing") | .id' catalog/catalog.json`): the 16 site
entries brief 26 added through `overrides.json` `sites` (pixelbuddha.net, mockupcloud.com, pixeden.com, madewithvuejs.com,
platejs.org, tanstack.com …), repos whose README is not `README.md` (react-three-fiber, redux-toolkit, famicons …),
and newer x-community entries.
- An entry that is not a design resource at all (a Discord invite, a job page, a marketing playbook page) gets a
  `catalog/blocklist.json` line (`scope: "url"`, `reason: "junk"`) instead of a record. List each with why.
- The rest: queue → crawl → batches → extraction exactly as `RUN.md` says, with the same extractor as the full run
  (`bun tools/metadata-run.mjs`: headless omp, `deepseek/deepseek-v4.1-flash`, thinking max, prompt metadata-v2,
  `--size 10` batches, `--parallel 4` at most). Then `bun tools/metadata-check.mjs` and **read every new record** against
  its digest: fix what is wrong (re-run that id, or a hand fix in `overrides.json` that says why).
- A live repo whose README `crawl.mjs` still cannot find (brief 27 fixes discovery; do not wait for it): write its record
  from what the crawl gets, or leave it queued and list it.

## 2. The `_review.md` pass (386 records)
`bun tools/metadata-check.mjs` lists 386 records in `catalog/metadata/_review.md`: 57 with confidence < 0.6 and ~330 whose
primary category no source hint supports (167 of them `dev-ai-tools`; the hints are X-community labels and list
sections, usually the wrong side). Nobody has reviewed them.
- Give the check a way to remember a decision, so a reviewed record leaves the list until it changes (e.g.
  `catalog/metadata/_reviewed.json`: id → decision, note, and the record's `extracted_at` or a hash; a re-extracted record
  comes back). Tests for it.
- Review every record: name, summary, type, categories, elements against the hints and, when unsure or the confidence is
  low, its crawl digest (`catalog/crawl/<id>.json`, read only the fields you need). Decide **keep** (the record is right)
  or **fix** (a hand fix in `overrides.json` — it survives a re-extraction; the record file is the extractor's output).
  You may script the obvious groups (a `tool`/`app` record with a dev summary and an X "inspiration" hint), but look at
  each fix by hand. Watch especially for: a component kit / gallery / template typed or categorised as a tool; a wrong
  `type` on an icon set or asset library (brief 27 starts using record `type` in the tagger's asset gate); summaries that
  describe the wrong site (a redirect, a parked domain).
- Report: decisions by group, every fix with a one-line reason, and records you think should be re-extracted.

## 3. The gaps queue (`briefs/phase-6/sites/gaps-after-6.7.tsv`, 53 rows on 31 domains)
Curated or listed design sites with 0 items and no reason. 15 rows are social / link pages (Behance, be.net, Pinterest,
Telegram …): not mappable — keep the entries, give them `status: unmappable (social)`. The rest are real sites, e.g.
velvetyne.fr (fonts), designspells.com (micro-interaction gallery), brandarchive.xyz, collection.componly.co,
componentful.com, list.swajp.me, fontjoy.com, thefwa.com, uxsnaps.com, typeui.sh, tailwindui.com, horizon-ui.com.
For each domain follow brief 23b's route (sitemap → plain index → render → skip with a reason): a pattern file
`catalog/patterns/<domain>.json` or a skip file, never a bot-wall bypass, robots.txt respected, ≤ 2 req/s per host, your own
headless Chrome session (`export CATALOG_RENDER_SESSION=catalog-render-b28`), never land-book.com / ui8.net / saasframe.io.
`bun tools/patterns.mjs --check <domain>` every pattern and open 3 of its urls. Update each row's `status` and `note`.

## Tests and eval
- Code changes get tests (no network). Keep every existing test green (`bun test ./tools`, 383 on main).
- At the end: `bun tools/rebuild.mjs`, `bun test ./tools`, `bun tools/eval.mjs`. Headline and judged sets must equal main,
  or every change is explained hit by hit (new records and new patterns will move some hits). New hits nobody graded (the
  eval prints `unjudged`) go to a blind judge — a subagent that sees only the query and the hit lines, grades 0 wrong /
  1 partly / 2 a good answer — into `tools/eval/judge-2026-10-13-b28.json` (same shape as
  `judge-2026-10-13-b26-eval.json`), registered in `tools/eval.mjs`.
- Index under 40 MB, `loadIndex()` under 500 ms (decision 10); report both.

## Do not
- Touch `tools/probe.mjs`, `fetch.mjs`, `prune.mjs`, `repo-trees.mjs`, `items.mjs`, `tag.mjs`, `tools/mcp.mjs` or the search code
  (brief 27 owns the first six). Keep `catalog/overrides.json` / `blocklist.json` edits listed: both briefs edit them and the
  coordinator merges.
- Raise a site's `max_items` above 3,000 (only the coordinator does), or bypass any bot wall.
- Edit `MCP-PLAN.md` — the coordinator writes the plan section from your report. Do update `RUN.md` / `tools/README.md`
  for the review mechanism.
- Commit anything under `catalog/corpus/`, `catalog/items/`, `catalog/crawl/`, `catalog/search-index*.json`,
  `catalog/metadata/_batches/` (gitignored; corpus is a symlink to the shared corpus). Records, patterns, `catalog.json`,
  `ROUTER.md`, `llms.txt` are tracked: commit them.
- Write the owner's home path or any token into tracked files (the repo is public). Merge or push.

## Done when
- Every entry that is not dead, junk or blocked has a valid record (`metadata-check` exit 0), each new record read; junk
  blocklisted and listed.
- `_review.md` reviewed with remembered decisions; the list holds only what you left open, with a reason each.
- Every gaps-queue row has a pattern, a skip with a reason, or `unmappable (social)`.
- `bun test ./tools` green; eval equal to main or every change explained, unjudged hits graded; index size and load time.
- Report `briefs/phase-8/reports/28.md` committed on your branch with the data and code: commands run and their time,
  extraction cost (`metadata-run.mjs --usage`), before/after counts, the fix list, anything you were unsure about. Last
  line of your final message: `PHASE8-DONE-28`.
