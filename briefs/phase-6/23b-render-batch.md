# Brief 23b — Render queue batch: patterns for sites without items (fill in BATCH before handing out)

**BATCH:** `briefs/phase-6/sites/render-sites.tsv` rows `<from>`–`<to>` (data rows, the header is row 0), Chrome
session `catalog-render-<from>` (e.g. rows 44–83 → `catalog-render-44`).

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` maps UI/design websites down to their individual pages
(components, gallery examples, font families …) as **items**, so an AI agent asking for "navbar" or "landing page
inspiration" gets every matching page with a direct link. Each site gets one small pattern file,
`catalog/patterns/<domain>.json`, that says which URLs are items. A script turns sitemaps and index pages into items.

Your rows are sites that have **zero items** today and were never reviewed. Most have no sitemap, so their items can
only come from an index page, and many index pages only exist after JavaScript runs — the tooling can render them in
headless Chrome. Your job: for every row, write a correct pattern file, or a `skip` file with the reason. You edit
**only** `catalog/patterns/<domain>.json` for domains in your rows (plus the caches the commands below write).

Queue columns: `domain`, `type` (gallery, component-library, icon-set …), `origin`, `queue`, `crawl`, `sitemap`
(`sitemap` = a `catalog/corpus/sites/<domain>/sitemap.json` exists, `-` = none downloaded), `status` (`done-23`
= done by the pilot, rows 1–43; leave them alone), `batch`. The batches, by type so one agent sees similar sites:

| batch | rows | sites |
| --- | --- | --- |
| b1 | 44–83 | component-library (36), block-library (4) |
| b2 | 84–123 | component-library (36), design-system, design-rules, course |
| b3 | 124–163 | gallery (33), registry (7) |
| b4 | 164–203 | gallery (33), template (7) |
| b5 | 204–243 | icon-set (31), font-foundry (5), tool (3), directory (1) |
| b6 | 244–280 | asset-library (31), template (6) |

## Setup (once)
```sh
export CATALOG_RENDER_SESSION=catalog-render-<from>   # your own headless Chrome; never another session, never the user's browser
bun test ./tools/patterns.test.mjs                     # must pass before you start
```
Never run `bun tools/build.mjs`, never read `catalog/catalog.json`, `catalog/search-index.json` or `catalog/corpus/`
whole (use `jq`, the commands below, and print counts and samples). Never print a whole page or sitemap.

## What counts as an item
An item is one page a designer or developer would open directly from a search hit.

| type | map | skip |
| --- | --- | --- |
| component-library / block-library / registry | one component, block or docs page (`granularity: "page"`, `"variant"` for one component variant) | install/intro/changelog pages (`exclude` them) |
| gallery | one showcased site / app / screen / section / flow (`granularity: "example"`) | tag/category/collection listings, designer profiles, blog, jobs |
| icon-set | one icon **set/pack** page | single-glyph pages (`/icons/arrow-left`): thousands of near-identical hits |
| font-foundry | one font **family** page | per-weight/style pages, glyph pages, "fonts like X" lists, foundry profiles |
| asset-library / template | one asset pack, illustration set, mockup or template page | generic stock-photo search results, single photos, checkout pages |

- **Per-site cap: 3,000 items.** If the right family is bigger, add `"max_items": 3000` (keeps the first 3,000 in
  sitemap order, or url order for index pages) and say the family size in the note and the report. Only the
  coordinator raises a cap.
- Showcase galleries name their items after companies ("Food Hero", "Super Chat"), which the tagger would read as UI
  elements: add `"tag_names": false`. Keep name tagging where the slug names the UI (`…-feature-section`,
  `/components/accordion`, `select-level` screens).
- A page whose only slug is an id or hash (`/websites/608`, `/apps/7a77a5dc-…`, `/ajith-io-4c248f`) gives no
  name: leave that family out (skip the site if it is the only one).

## For each site, in this order (stop at the first route that works)
1. **Sitemap.** `sitemap` column says `sitemap` → `bun tools/patterns.mjs --suggest <domain>`. Column `-`: check
   anyway — `curl -s -A "$UA" https://<domain>/robots.txt | grep -i sitemap` and
   `curl -s -o /dev/null -w "%{http_code}" -A "$UA" https://<domain>/sitemap.xml`. If one exists, download it:
   `bun tools/sitemaps.mjs --only=<domain>`, then `git checkout catalog/sitemaps-report.json` (the coordinator
   regenerates that file; say in the report which sitemaps you fetched) and run `--suggest`. The pilot found two
   such sites (unsection.com: 5,287 sections in a sitemap the queue did not know; siteinspire.com). A sitemap beats
   any rendering.
2. **Probe the index page(s)** — the homepage and the obvious listing (`/components`, `/docs`, `/fonts`, `/websites` …):
   ```sh
   bun tools/patterns.mjs --probe https://<domain>/,https://<domain>/components --scroll=10
   ```
   It prints, without writing anything: the plain-HTML status, title and same-host link groups (`/components/* 60`),
   the same for the **rendered** page, its in-page sections, "more / next / load" controls, page links
   (`?page=2`, `/page/2`), the link count after each scroll round, and `WALLED — …` for a bot wall. Several urls
   (comma-separated) share one browser. Compare plain vs rendered and pick a route from the table below.
3. Write `catalog/patterns/<domain>.json` with `"status": "hand"` and a `note` (what one item is, with a real url;
   which route and why; what was left out and why).
4. `bun tools/patterns.mjs --fetch-filters --only=<domain>` (several: `--only=a.com,b.com`). It prints one line per
   site: pages fetched / rendered / cached / failed, matching links, and `walled: …` or `stopped after one failure:
   …`. A run is resumable: cached pages are read, not fetched again; add `--refresh` to fetch again.
5. `bun tools/patterns.mjs --check <domain>` — item count, % with an element, variants, 8 samples. Fix and re-check
   until the samples are the items the note says.
6. **Spot check 5 item urls** — `--check` ends with five urls spread over the item list (`spot check:`): each must
   answer 200 to
   `curl -s -o /dev/null -w "%{http_code}" -A "$UA" <url>` (≤ 1 request/s) and its `<title>` must be the item the
   pattern says. For a client-rendered site whose pages are a JS shell, `--probe <item url>` shows the rendered title.
7. Spend at most ~10 minutes per site; otherwise `skip` with `"needs a closer look: <why>"`.

`UA="Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)"` for every curl.

## Routes — with the pilot's real patterns
Read the pilot files named here (`catalog/patterns/<domain>.json`) before writing your first pattern.

| route | when the probe shows | pattern (pilot example) |
| --- | --- | --- |
| sitemap | a sitemap family of item pages | `{"match": "/sites/{name}", "granularity": "example", "tag_names": false}` (landing.love, 2,163) · `"/section/{name}"` + `"max_items": 3000` (unsection.com) |
| plain index | the **plain** link groups already list the items | `{"match": "/components/{name}", "urls_from": ["/components"]}` (component.gallery, 60) · `"/docs/{name}"` from `/docs` with `"exclude": ["/docs/installation"]` (motion-primitives.com) · `"/{name}/index.html"` from `/` (fontain.org) |
| plain + pages | plain items, plus `?page=2` or `/page/2` links | `"paginate": {"param": "page", "max": 80}` (uiverse.io) · `"paginate": {"path": "/page:{n}", "max": 200}` (loadmo.re: `/` → `/page:2` …; 13 pages, 385 posts) |
| render | plain has (almost) no item links, rendered has them | `{"match": "/blocks/{name}", "render": true, "urls_from": ["/"]}` (bencho.dev, 48) · collectui.com (161 categories) · jahed.21st.dev (63) · httpster.net (3,116 links on one rendered page) |
| render + scroll | the rendered `rounds:` line keeps growing | `{"render": true, "scroll": {"max": 40}, "urls_from": ["/"], "match": "/posts/{name}"}` (inspora.design: 16 posts per round, ~300 after 15 rounds; growth stops after 3 rounds without a new link) |
| render + load more | a control such as "Load more" / "Show more" and no page links | `"render": true, "load_more": {"text": "Load more", "max": 30}` — the text is what the button says (a prefix is enough, case-insensitive: `"Load more"` matches "Load more websites"); the pilot found no site that needed it, so try `--probe <url> --load-more="Load more"` first and check the rounds grow |
| render + pages | rendered items plus page links | `"render": true, "paginate": {"path": "/page/{n}", "max": 50}` (or `param`) — every page is rendered and cached as `rendered-…-<key>.<n>.json` |
| render + sections | a one-page library: rendered `sections:` are the items | `{"anchors_from": ["/"], "anchors_exclude": ["#gallery"], "render": true}` (scandinavian-design.vercel.app, 10) |

Rules for the options (the validator enforces them): `scroll`, `load_more` need `"render": true`; `max` ≤ 50
rounds; `paginate` takes `param` **or** `path` (`path` is appended to the index page's path, with one `{n}`), `max`
≤ 500 pages, and a page that adds no new item link ends the walk (a 404 past the last page is reported as one failed
page — harmless, the cached pages are used); `max_items` ≤ 3,000 for you. Template slots: `{name}` (any text in one
segment), `{author}`, `{n}` (digits), `{*}` (one segment), `{element}` (only a UI element id/alias). Element ids:
`jq -c '.elements[] | {id, variants: [.variants[]?.id]}' catalog/taxonomy.json`. A full pattern reference is in
`briefs/phase-6/05-pattern-review-batch.md`.

## The wall rule
Bot walls are **never** bypassed. When `--probe` says `WALLED — …`, `--fetch-filters` says `walled: …`, or plain
curl gets a "Just a moment…" / "Attention Required" / Turnstile page, write
`{"skip": "walled: <what you saw, date>", "status": "hand"}`. No retries to get past it, no other user agent, no
Scrapling, no real browser. The tooling records a rendered wall in `filters/wall.json` and skips that site on later
runs. Never touch `land-book.com`, `ui8.net`, `saasframe.io` (disabled by the owner) or
`catalog/scrapling-hosts.json`. A wall can be partial (webdesign-inspiration.com: Bun's fetch gets the homepage,
curl and Chrome get the challenge) — still `walled`.

## Skip reasons (use these words first, then the specifics)
`walled: …` · `blocked: <status>` (robots.txt or the site answers 403/429 without a challenge) · `dead: …` ·
`moved: … (covered by <domain>)` · `not a design resource: <what it is>` · `one-component library` / `one-page demo` ·
`landing only` · `directory of outbound links` · `no item names: …` · `index not linkable: …` · `single glyphs` ·
`needs a closer look: …`. Pilot examples: beam.jakubantalik.com, bentogrids.com, fontshare.com, prompt-motion.com,
sona-ui.vercel.app, webdesign-inspiration.com.

## Pacing and politeness (the tooling does this; do not work around it)
robots.txt is read before every fetch and render; ≤ 2 plain requests/s and ≤ 1 rendered page/s per host; your
domains are disjoint from the other batches', and your Chrome session is your own. If chrome-devtools-axi hangs, the
tooling restarts the session on its own; if a whole run hangs, stop it, run
`CHROME_DEVTOOLS_AXI_SESSION=$CATALOG_RENDER_SESSION chrome-devtools-axi stop` and re-run — cached pages are kept.

## Do not
- Edit anything outside `catalog/patterns/<domain>.json` for your rows: no engine code (`tools/*`), no other
  domain, no queue file, no `catalog/sitemaps-report.json` in your commit.
- Run `bun tools/build.mjs` or `bun tools/index.mjs`; read big files whole; use Scrapling, the user's browser or
  another Chrome session.
- Raise a cap above 3,000, or map single glyphs, generated colour permutations or uuid-named pages.

## Done when
- Every row of the batch has a pattern or a skip file; every pattern passes `--check` and its 5-url spot check.
- Report `briefs/phase-6/reports/23b-<from>-<to>.md`, committed on your branch with the pattern files (caches in
  `catalog/corpus/` are gitignored; never commit them):

  | domain | route | items | % with element | spot check (5 urls) | note / skip reason |
  | --- | --- | --- | --- | --- | --- |

  plus: total new items, skips counted by reason, the sitemaps you fetched, sites you were unsure about.
- Last line of your final message: `PHASE6-DONE-23B-<from>`.
