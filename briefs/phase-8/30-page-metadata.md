# Brief 30 — What each mapped page is: page metadata for 172k items (crawl now, integrate after the merges)

One agent (Claude Code, Opus 5.5 high). Branch `phase8/page-metadata`. Two parts: **Part 1 now**; Part 2 only after the
coordinator says go (briefs 27–29 merged into main by then).

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that
gives AI coding agents a map of UI/design resources: 2,688 entries and 215,672 items behind one ranked search index. The
owner wants Claude, when it looks for a component, to command what every mapped site holds. Registry components carry
code and descriptions; but **171,801 items have a url and nothing else** — 104k gallery examples and 67k docs pages mapped
from sitemaps (`from: "sitemap"`), on 311 hosts (uiverse.io 6,013; unsection, interfaceingame, purelanding, pageflows 5,000
each; 19 hosts ≥ 3,000; 56 ≥ 1,000). Their name comes from the url slug; search ranks them on that name alone and an agent
sees a bare link. A live sample of 40 random example pages (2026-10-13): 40 answer 200, 36 carry an `og:image` (usually
the example's own screenshot), 33 a description — item-specific on most galleries (pageflows "See how Blinkist handles the
Confirming email address journey…", uiverse "This Switch was posted by … Tagged with: switch, dark, rounded", kage
"Split value proposition grid by obsidian.md…") but one boilerplate line per site on others (admiretheweb, bestwebsite).

Brief 29 (running in parallel) makes `get_resource(<item>, include_preview)` read one page's head live. This brief does the
same for every item once, offline and politely, so search can use the words and every answer can show what a page is.

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "In a nutshell", "Decisions" (8: mapping is deterministic, no LLM
reads pages; 10: index budget), "Token budget", 6.8–6.15 (skim), and the memory rule below; `tools/probe.mjs`
(`politeFetcher`), `tools/registry-urls.mjs` (`createFetcher`), `tools/sitemap-items.mjs`, `tools/items.mjs`,
`tools/index.mjs` and the index writer/reader in `tools/search.mjs` (schema 7: the lazy descriptions side file),
`tools/tag.mjs`, `tools/eval.mjs`, `briefs/phase-6/reports/25.md`.

## Part 1 — the crawl (now)
- `tools/page-meta.mjs`: for every item with a url and no description (`from: "sitemap"` first; registry items with a page
  url but no description too), read the page's `<head>` only — stream until `</head>` or 64 KB, then cancel — and keep
  status, final url, `<title>`, meta description, `og:title`, `og:description`, `og:image` / `twitter:image` (absolute),
  `<html lang>`. Cache per domain (`catalog/corpus/sites/<domain>/page-meta.json`, gitignored), resumable, `--only`,
  `--refresh-days`, `--report`. Through the repo's polite fetcher: robots.txt per host, ≤ 2 requests/s per host, a host
  stopped after repeated 403/429, never a host `catalog/scrapling-hosts.json` disables (land-book.com, ui8.net, saasframe.io),
  no bot-wall bypass, the repo's user agent. Many hosts at once (bounded), so the run takes about as long as the biggest
  host (~50 min for 6k urls).
- Tests (no network; fixtures for head parsing: attribute order, entities, relative og:image, a head cut at 64 KB, a page
  without a head).
- Pilot on ~10 varied hosts (≤ 300 urls each): read 30 random results yourself; fix the parser.
- Full run in the background; watch that its log keeps growing.
- Report (`briefs/phase-8/reports/30.md`, Part 1 section): per host — urls, answered, 404/410, other errors, with a
  description, **distinct descriptions / answered** (the boilerplate signal), with an image; totals and run time.
- Commit the tool, tests and the report section (never the cache). End that message with `PHASE8-READY-30` and wait.

## Part 2 — into the catalog (after the coordinator's go; first `git merge main`)
- **Descriptions:** an item without one takes its page's description (og or meta, whichever is more specific), unless it
  is boilerplate — the same text on several items of the host, the site's own homepage line, only the title again, too
  short; strip a trailing " | Site name" and similar. Report per host how many items got one.
- **Images:** an item takes its page's og image url (stored like descriptions: outside the hot index if that keeps the
  budget); `get_resource` / `list_pages` show it, and `get_resource(<item>, include_preview: true)` uses it before any
  live head read (brief 29's code path). A search hit line may carry a short `preview` flag; keep the ≤ 3 KB budget.
- **Dead pages:** items whose page answered 404/410 leave the catalog; a host where that is > 20 % of its items keeps them
  and is listed for a pattern review instead (a changed url scheme, not dead pages).
- **Ranking:** description words enter the index like other item descriptions (or at a weight you justify). Tagging from
  the new descriptions only where it is safe (whole tokens, the type gates, never on hosts whose pattern says
  `tag_names: false`); have a blind judge check 100 newly tagged items and report its precision.
- **Eval — this is a data change that widens what items say** (the owner's rule from an earlier run: after the 2B records
  the small eval fell 0.983 → 0.767, mostly from stale answer pools, and hand-tuning overfitted): run `bun tools/eval.mjs`
  before and after; grade every unjudged top-5 hit blind (a subagent that sees only the query and hit lines; 0 / 1 / 2)
  into `tools/eval/judge-2026-10-13-b30.json`, registered in `tools/eval.mjs`; tune weights only on the tuning split and
  report the held-out sets untouched by the tuning. Headline recall@5 must stay 1.000 or every miss is explained.
- Index < 40 MB, `loadIndex()` < 500 ms (decision 10); `bun tools/rebuild.mjs`; `bun test ./tools` green.
- Report Part 2 in the same report file. Last line of your final message: `PHASE8-DONE-30`.

## Do not
- Use an LLM to read or describe pages (decision 8) — the metadata is what the pages publish.
- Touch `tools/mcp.mjs`, `tools/search.mjs`, `tools/items.mjs`, `tools/tag.mjs`, `tools/index.mjs` in Part 1 (briefs 27–29
  change them now); in Part 2 change them after merging main.
- Edit `MCP-PLAN.md` (the coordinator writes Phase 8 from your report). Write the owner's home path or any token into tracked
  files (the repo is public). Commit `catalog/corpus/`, `catalog/items/`, `catalog/search-index*.json`. Merge or push.

## Done when
- Part 1: tool + tests + pilot + full crawl + per-host report committed; `PHASE8-READY-30`.
- Part 2: descriptions, images, dead pages, ranking and tagging integrated; judged eval with held-out; budgets; tests green;
  report committed; `PHASE8-DONE-30`.
