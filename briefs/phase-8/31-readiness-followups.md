# Brief 31 — Readiness follow-ups: unchecked access labels, previews Claude can see, filters that relax

One agent (Claude Code, Opus 5.5 high). Branch `phase8/readiness-followups`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that
gives AI coding agents a map of UI/design resources (2,660 entries, ~219k items). Brief 29 (merged, report
`briefs/phase-8/reports/29.md`, MCP-PLAN 8.3) made it ready for Claude Code: text answers the model reads, every item
openable by id, gallery previews, access labels checked for every probed `code` registry, and `tools/e2e.mjs` (8 real
`claude -p` tasks). On main the e2e passes **7/8** ($0.88). Three gaps remain that do not touch ranking; this brief closes
them. Brief 30 Part 2 (page metadata into descriptions, stored og images, dead pages, ranking) runs in parallel on
`phase8/page-metadata` — see "Do not".

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "Decisions", "Token budget", 8.0 and 8.3; `briefs/phase-8/reports/29.md`;
`tools/registry-access.mjs`, `tools/registry-urls.mjs` (`createFetcher`), `tools/items.mjs` (`registryAccess`, `paidByMeta`,
`registryItems`), `tools/lib.mjs` (`fetchImage`, `previewImage` and the image rules), in `tools/mcp.mjs` the `get_component`
fetch path for a registry item, `itemPreview`, the entry preview path and `toolSearchComponents`; `tools/e2e.mjs`.

## 1. Access labels for registries nobody checked
`registry-access.mjs --all-code` selects registries whose probe saw item JSON answer 200. A registry the probe has no record
for falls through: **ui.aceternity.com** has 277 `code` items, its `navbar-mega` block answers 401 ("source requires a licence
key or login") through `get_component`, and the e2e's first task spent a call on it. Find every registry like it by script
(items `from: "registry"`, `access: "code"`, not `local`, never checked by any `registry-access.json`), check each name once
along the url `get_component` would fetch (same pacing ≤ 2 req/s per host, robots.txt, stop after 3× 403/429; a host whose
robots.txt disallows the path keeps its label and is listed), and make the build apply the answers (the cache and
`registryAccess` already do for checked names). Report per registry: names checked, `code` → `gated`, not checkable and why;
then re-sample 40 random remote `code` items through `get_component` (brief 29's `sample-code` method): every miss explained.

## 2. Previews Claude can see
Claude accepts png / jpeg / gif / webp images. 32 of brief 29's 100 sampled gallery examples came back as a url only — 18 over
the 300 kB cap, 7 literal `.avif` files (every navbar.gallery og:image: Webflow's CDN) — and e2e task 3 fails on it.
- When an image to embed is avif / heic / another format Claude cannot take, or is over the cap, convert it with a platform
  tool when one is on the machine — `sips` on macOS (the owner's machine: `sips -s format jpeg -Z <px> in --out out`), else
  ImageMagick (`magick`) if present — to a jpeg no wider than ~1280 px, and embed it if it then fits the cap; otherwise the url,
  as today. No npm dependency (decision 1); no tool on PATH = today's behaviour. Temp files under the OS temp dir, removed
  after; a time limit per conversion; the converted bytes cached with the image cache. Same path for entry previews and item
  previews.
- Re-run brief 29's 100-example measurement (same galleries if you can): embedded / url only / no image, before → after, and
  latency. `bun tools/e2e.mjs --only 3` must pass.

## 3. Filters that match nothing
e2e task 1's first call was `search_components {element: "navbar", variant: "mega-menu", access: "code", stack: "ts-tw"}` →
"No component matches". When the filters together match nothing, answer with what the closest relaxation finds — drop the
filter that empties the set (stack, then access, then variant …; your order, justified), say plainly which filter was dropped
and how many match with it — within the 3 KB budget. Same for `list_pages` with element + variant if it has the same dead end.
Tests.

## Tests, e2e, eval
- Every change gets tests (no network; stub the converter and the fetches). `bun test ./tools` green (414 on main).
- `bun tools/rebuild.mjs` after the access run; `bun tools/eval.mjs`: headline and judged sets equal to main or every change
  explained; unjudged hits graded by a blind judge into `tools/eval/judge-2026-10-13-b31.json` (b26-eval shape), registered in
  `tools/eval.mjs`. If more than ~30 hits need grades, run the judge as headless DeepSeek (`omp -p --model
  deepseek/deepseek-v4.1-flash --thinking max`, the owner's rule for volume work) instead of Claude subagents.
- `bun tools/e2e.mjs` once at the end (sonnet, ≈ $1): report every task; aim 8/8.

## Do not
- Change ranking, `tools/search.mjs` scoring or the index format, or `tools/tag.mjs` / `tools/page-meta.mjs` — brief 30 Part 2
  changes descriptions, stored og images and ranking in parallel. Where you touch `tools/mcp.mjs` (preview embedding,
  `search_components` relaxation) and `tools/items.mjs`, keep the changes in their own functions; when the coordinator says 30
  is on main, `git merge main` and resolve keeping both.
- Bypass any bot wall or licence; fetch land-book.com, ui8.net, saasframe.io or any host `catalog/scrapling-hosts.json` disables.
- Edit `MCP-PLAN.md` (the coordinator writes it from your report). Write the owner's home path or any token into tracked files
  (the repo is public). Commit `catalog/corpus/`, `catalog/items/`, `catalog/search-index*.json`. Merge or push.

## Done when
- 1–3 done with their numbers; tests green; eval equal or explained, 0 unjudged; e2e run reported.
- Report `briefs/phase-8/reports/31.md` committed on your branch with the code: what changed, commands and their time,
  before/after numbers, anything you were unsure about. Last line of your final message: `PHASE8-DONE-31`.
