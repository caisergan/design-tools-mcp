# Brief 28b — Gaps queue batch: patterns or skips for the rows brief 28 handed off

One omp agent (DeepSeek v4.1 flash, thinking max). Branch `phase8/gaps-deepseek` (based on `phase8/loose-ends-data`).

**BATCH:** every row of `briefs/phase-6/sites/gaps-after-6.7.tsv` whose `status` is `todo-deepseek`, grouped by `domain`
(one pattern or skip file per domain, even when several rows share it). Chrome session `catalog-render-gaps`.

## Method — follow brief 23b exactly
Read `briefs/phase-6/23b-render-batch.md` in full and do what it says for each of your domains: the setup, "What
counts as an item", the per-site route (sitemap → probe → write the pattern → `--fetch-filters` → `--check` → spot check
5 urls; at most ~10 minutes per site, else `skip` with `needs a closer look: …`), the routes table, the wall rule, the skip
reasons, pacing and politeness, and its "Do not" list. Only these lines of 23b change for you:

- Your rows come from the gaps queue above, not `render-sites.tsv`. Its columns: `domain`, `type` (components, fonts,
  inspiration, templates …), `origin`, `entry` (the catalog entry id), `kind` (site / page), `reach`, `sitemap`
  (`sitemap N urls` = a `catalog/corpus/sites/<domain>/sitemap.json` exists, `no sitemap fetched` = none), `note`, `status`.
- `export CATALOG_RENDER_SESSION=catalog-render-gaps` (your own headless Chrome; never another session, never the user's
  browser).
- Do **not** edit the TSV (the coordinator updates it from your report).
- Report: `briefs/phase-8/reports/28b.md` with 23b's table (domain · route · items · % with element · spot check · note /
  skip reason), total new items, skips by reason, sitemaps you fetched, sites you were unsure about.
- Last line of your final message: `PHASE8-DONE-28B`.

## Never
- Bypass a bot wall, use another user agent, Scrapling, the user's browser or another Chrome session.
- Fetch land-book.com, ui8.net or saasframe.io (disabled by the owner) or edit `catalog/scrapling-hosts.json`.
- Run `bun tools/build.mjs` / `bun tools/index.mjs`, edit `tools/*`, another domain's pattern, or read big files whole.
- Merge or push. Commit only your pattern / skip files and the report (`catalog/corpus/` caches are gitignored).
