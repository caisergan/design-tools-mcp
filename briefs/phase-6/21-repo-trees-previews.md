# Brief 21: repo-tree adapter (6.2) and preview images (6.5)

One agent (Claude Code, Opus 5.5 high). Branch `phase6/repo-trees`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`). It gives
AI coding agents a map of UI/design resources: 2,679 entries (sites, repos, pages) and ~115k items inside them, ranked
by `tools/search.mjs`. An item is a component, a docs page or a gallery example. The main goal (decision 7) is a
per-element map: an agent asking for "navbar" gets every navbar the catalog knows, each one directly openable. AI
agents use this server every day, so treat it as production code.

Read these first, in full:
- `MCP-PLAN.md`: "In a nutshell", "Decisions" (especially 2, 7, 8, 9 and 10), 3.1–3.4, Phase 6 with 6.2 and 6.5,
  and 6.8–6.11.
- Code: `tools/items.mjs` (adapters, the item shape, `parentsByDomain`), `tools/tag.mjs` (`tagItem`), `tools/lib.mjs`
  (`repoParts`, `safeJoin`, `isSafeRelPath`, `followProblem`, `isPrivateAddress`), `tools/probe.mjs`, `tools/crawl.mjs`
  (it already extracts `og_image`), and in `tools/mcp.mjs`: `toolGetResource`, `toolGetComponent`, `localSource`,
  `followFetch`.

**The gap, measured on 2026-10-12:**
- 581 catalog entries are GitHub repos, and **none of them has a single item**. `tools/items.mjs` only reads
  `catalog/corpus/sites/`.
- Repo types from the 2B records: component-library 176, template 77, agent-skill 65, registry 19, block-library 7,
  icon-set 6; the rest are tools and apps.
- 32 repos already have a `registry.json` saved in `catalog/corpus/repos/<owner>__<repo>/`, for example
  arihantcodes/spectrum-ui with 290 items. Adapter 1 never reads it.
- Previews: `catalog/crawl/<id>.json` (gitignored, local only) has a top-level `og_image` for 1,563 of 2,636 entries.
  Nothing stores it or serves it.

**State on main:**
- `bun test ./tools`: 266 pass.
- `bun tools/eval.mjs`: headline 1.000 / 0.785, descriptive 1.000 / 0.758.
- Judged sets: 19 tuning 0.978/0.832/0.753, 19 held-out 0.892/0.769/0.752, 19b named 1.000/1.000/0.870, 19b fresh
  0.971/0.876/0.890. "Unjudged hits in the top 5: 0".
- `catalog/search-index.json` is 29.1 MB. The budget is 40 MB (decision 10).

**Another agent works in parallel** on branch `phase5/resources-housekeeping` (brief 20). In `tools/mcp.mjs` it adds
resource templates, prompts and hot reload, and turns the top-level derived state (`ITEMS`, `S`, `byItemId` …) into
reloadable bindings with the same names. It also bumps the version. The coordinator merges both branches, so keep your
`mcp.mjs` diff local: change the functions you need, and don't move, rename or reformat the rest.

## What to build

### A. Repo items: 6.2 plus adapter 1 for repos
1. **Registry repos.** A repo whose corpus folder has a `registry.json` gets registry items the same way a site does
   (adapter 1). Install urls only point at real JSON. A repo-hosted `registry.json` usually has no served `/r/` base,
   so most of these items are code you read from the repo, not `shadcn add` targets. Say what you found.
2. **Tree adapter.** New `tools/repo-trees.mjs`:
   - It makes one GitHub tree request per repo: `GET /repos/{o}/{r}/git/trees/HEAD?recursive=1`, or the default
     branch.
   - It caches the result in `catalog/corpus/repos/<owner>__<repo>/tree.json` (path list, commit sha, fetched_at,
     truncated flag), and the cache is resumable.
   - Use `GITHUB_TOKEN` when the environment has one, otherwise go unauthenticated (60 requests per hour). For this
     run, use `GITHUB_TOKEN=$(gh auth token)` in the command line only. Never write a token to a file, a log or the
     report.
   - Rate: at most 2 requests/s, with the repo's user agent. A repo that is 404, archived or truncated is recorded
     and skipped.
   - Which repos: component-library, registry and block-library types, plus repos whose categories include
     `components` or `sections`. Skip template, tool and app repos and icon sets; report how many were skipped and
     why. Agent-skill repos are optional: a repo with several `*/SKILL.md` files could give one docs item per skill.
     Do it only if it is clean, and report the count.
3. **Which files become items:**
   - Component source files under component-ish roots: `components/`, `src/components/`, `registry/`, `ui/`,
     `packages/*/src/`, or whatever the real trees show. Look at a sample of trees before you fix the rules.
   - Extensions: `.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, and `.ts` only when it is clearly a component.
   - Exclude tests, stories, `index.*`, types, utils, hooks, lib, config, generated and `node_modules`.
   - Demo and example files attach to their component as `examples`, as adapter 1 does. They are not items.
   - One component spread over a folder (`button/Button.tsx` + `button/index.ts`) is one item.
   - Cap each repo at a sensible maximum and report the repos you capped.
4. **Item shape.** Match the existing records:
   - `id` `<entry-id>/<slug>`, `parent`, `name` (readable words from the file or folder name), `names`.
   - `url`: the GitHub blob url at the cached commit sha, so links don't drift.
   - `access: "code"`, `granularity`, `stacks` (react, vue, svelte, astro), `from: "repo-tree"`.
   - Tags come from `tagItem` (path segments help: `components/navbar/…`).
   - Run it through `bun tools/items.mjs` so the item report and diff work as for the other adapters.
5. **Dedupe.** If a repo's docs site (`related.docs`, the homepage, or a site entry for the same project) already has
   registry items in the catalog, the site's items win, because they carry install urls and docs pages. That repo
   gets no tree items; report the list. The magicui repo next to magicui.design is the typical case.
6. **`get_component` for repo items.** Read the file from `raw.githubusercontent.com/<o>/<r>/<sha>/<path>`, with
   HEAD as the fallback.
   - Its folder siblings are part of the component, with the same window and paging rules as today (`offset`,
     `max_chars`, `include_examples`).
   - Use the safe-path rules from 1.1, and only ever fetch from github.com / raw.githubusercontent.com.
   - Wrap the body as `untrusted(...)`.
   - State that there is no shadcn install, and give `git clone` or a degit-style path instead.
7. **Ranking:** don't change it. If the new items push unjudged hits into the judged sets' top 5, get them graded by
   a blind judge before you report the numbers. The judge is a separate Claude Code subagent that sees only the
   query and the hit line, follows the rules in `tools/eval/judge-rules-b19.md`, and writes a new dated judge file.
   If a repo item crowds out better answers, fix it in the item data (names, caps, tags), not in the scorer. If you
   can't, report it.

### B. Preview images: 6.5
8. **Where previews come from:**
   - First the crawl's `og_image`, resolved against the page url.
   - Then, for entries without one, a cheap homepage `<head>` read in `tools/probe.mjs`: first ~64 KB, `og:image`,
     `twitter:image`, `link rel=image_src`.
   - Store the result as `probe.preview` in `catalog/probe.json`, which is tracked. `tools/build.mjs` already merges
     probe into each entry.
   - Check each image url once: https, answers `image/*`, and record the size if known.
   - Skip GitHub's generated repo cards (`opengraph.githubassets.com`, the text-only social card) unless the repo
     set a custom social preview.
   - This step may run `bun tools/build.mjs` in your worktree. The `catalog/catalog.json` diff must be only the added
     `preview` fields; prove that with a script and report it.
9. **`get_resource`:**
   - Prints one `preview: <url>` line, and adds a `preview_image` field to the `Resource` schema and
     `structuredContent`.
   - With `include_preview: true`, it fetches the image and returns an MCP `image` content item (base64,
     `mimeType`).
   - The fetch uses the same SSRF rules as `followFetch`: https only, no IP literals or private addresses, redirects
     re-checked, a 10 s timeout and a 300 kB cap. There is no image library and no dependency, so an image over
     300 kB is not embedded; the answer says so and gives the url.
   - Search answers stay unchanged: no previews in hits (token budget).

## Tests (no network)
- Tree filter rules on fixture path lists from 2–3 real trees: what becomes an item, demos becoming examples,
  folder components, exclusions, the cap.
- Dedupe against a site with registry items.
- Item ids are stable and unique.
- `get_component` path safety for repo items: `..`, absolute paths and other hosts are refused.
- og:image extraction (relative url, twitter fallback, missing).
- The `include_preview` cap and the SSRF refusals as pure functions.
- Keep every existing test green.

## Do not
- Add dependencies.
- Change the ranking code in `tools/search.mjs`, or records (`catalog/metadata/*`), patterns, registry-url configs
  or eval expectations, except through a blind judge as above.
- Clone repos. The tree API plus raw files is the whole design (decision 8: no LLM reads pages).
- Push the index past 40 MB, or `loadIndex()` past 500 ms. Measure both; if you get close, cut item fields before
  you cut coverage.
- Grow the `search_*` text answers.
- `catalog/corpus` is a symlink to the shared corpus. You may add `tree.json` caches under `catalog/corpus/repos/`;
  write nothing else there. `catalog/crawl` is a read-only symlink.

## Done when
- `bun test ./tools` passes, with the new tests included.
- `bun tools/eval.mjs`:
  - headline ≥ 1.000 / 0.785, descriptive ≥ 1.000 / 0.758;
  - every judged set not lower than above;
  - "unjudged hits in the top 5: 0" after judging.
- `search_components {element:"navbar"}` and `search_resources {query:"navbar"}` show repo components where they
  rank. Report before/after counts per element for 10 common elements.
- `get_component("<a repo item id>")` returns its source in a fresh server.
- `get_resource` shows a preview for most entries with one. Report the count by source (crawl / probe / none).
- Index size and `loadIndex()` time are reported before and after.
- Your report `briefs/phase-6/reports/21.md` is committed on your branch with the code. It covers:
  - files changed;
  - the repo counts: fetched, skipped by reason, deduped, capped, items added per type;
  - 10 sample repo items;
  - the preview counts;
  - eval and judge results;
  - anything you were unsure about.
- The last line of your final message is `PHASE6-DONE-21`. Don't merge or push.
