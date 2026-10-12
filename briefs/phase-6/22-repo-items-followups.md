# Brief 22 — repo items, follow-ups from brief 21

One agent (Claude Code, Opus 5.5 high). Branch `phase6/repo-items-fixes`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`) that gives AI
coding agents a map of UI/design resources: 2,679 entries and ~119k items (components, docs pages, gallery examples),
ranked by `tools/search.mjs`. Agents use it every day — treat it as production code.

Brief 21 (merged 2026-10-12) gave GitHub repos items for the first time: `tools/repo-trees.mjs` caches one recursive tree
per repo (`catalog/corpus/repos/<owner>__<repo>/tree.json`, pinned to a commit sha), adapter 1 reads repo `registry.json`
files, adapter 4 turns tree paths into component items (`from: "repo-tree"`), and `get_component` reads repo items from
raw.githubusercontent.com at the pinned sha (`repoComponent` in `tools/mcp.mjs`). Read first, in full:
`briefs/phase-6/reports/21.md` (the rules, the counts, "Unsure / open"), `MCP-PLAN.md` 6.12 and "Decisions",
`tools/repo-trees.mjs`, the repo parts of `tools/items.mjs`, and in `tools/mcp.mjs` `repoComponent`, `toolGetComponent`,
`toolListComponents`, `loadState` / `applyState` (hot reload: new state derived from the catalog goes there).

**State on main:** `bun test ./tools` 316 pass · `bun tools/eval.mjs` headline 1.000 / 0.785, descriptive 1.000 / 0.758,
judged sets 19 tuning 0.978/0.832/0.753 · 19 held-out 0.892/0.769/0.752 · 19b named 1.000/1.000/0.870 · 19b fresh
0.971/0.876/0.890, unjudged hits in the top 5: 0 · `catalog/search-index.json` 30.4 MB (budget 40 MB).

**Other agents work in parallel:** brief 23 (`phase6/render-scale`: `tools/patterns.mjs`, `tools/sitemap-items.mjs`,
`catalog/patterns/*`) and brief 24 (`phase6/screenshots`: a new `tools/screenshot.mjs`, `toolGetResource` and the preview
code in `tools/mcp.mjs` / `tools/lib.mjs`). Keep your `mcp.mjs` diff to the functions you need; don't move, rename or
reformat the rest. The coordinator merges.

## What to fix

### 1. A repo component comes with the files it imports
Today a tree item is one file or one folder; tremor's `BarChart.tsx` imports `../../utils/chartColors`,
`../../hooks/useOnWindowResize` … and the agent gets none of them.
- In `get_component` for repo items (registry-repo items too, when their files are read from the repo): parse the import
  specifiers of each fetched file (`import … from`, `export … from`, side-effect `import "…"`, `require(…)`, dynamic
  `import(…)`; `<script>` blocks of `.vue` / `.svelte` / `.astro`), and resolve the local ones against the cached tree:
  relative (`./`, `../`), and the repo's own aliases — `@/` and `~/` mapped to the root or `src/` that actually holds the
  target, and `tsconfig.json` / `jsconfig.json` `compilerOptions.paths` of the package that holds the item (one extra raw
  fetch per repo, cached in memory like the tree). Extensions and `index.*` resolution as TypeScript does.
- Follow them transitively up to a sensible depth and file cap (e.g. depth 3, ≤ 15 extra files), inside the existing
  answer window and paging (`offset`, `max_chars`, `ANSWER_MAX`); the item's own files first, then the imports in
  discovery order, each labelled with its repo path.
- Report what stays outside: npm packages (bare specifiers, minus node builtins) as `dependencies` — with versions from
  the nearest `package.json` in the tree when one is fetched anyway, else names only; unresolved local specifiers as a
  short "not found in the tree" list; files cut by the cap as "+N more: <paths>". The install line (degit / curl /
  git clone) should cover the files actually needed when that is simple (e.g. several curl lines, or "degit the folder
  <x>"); don't invent a command that would not work.
- Pure functions for the parser and resolver, tested on fixture sources (relative, alias, tsconfig paths, index files,
  `.vue` script blocks, a cycle, the cap).

### 2. Noisy repos — data first, then an override lever
remotion-dev/remotion gives 150 capped items that are mostly its example packages' components; Yonom/assistant-ui gives
108 API primitives rather than drop-in UI. There are likely more.
- Survey all 120 tree repos (counts, share of items with an element, names that look like API pieces or app screens,
  roots used) and print a table; decide which are noisy by evidence, not by name.
- Prefer general rule fixes where a pattern repeats (e.g. example/demo packages inside monorepos, `apps/*`-like packages
  under other names). For what stays repo-specific, add a small `repo_trees` section to `catalog/overrides.json`
  (read by `tools/repo-trees.mjs` / `tools/items.mjs`): per `owner/repo` either `skip: "<reason>"`, `roots: [<paths>]`
  (only these roots), `exclude: [<path prefixes>]`, or `max: N`. Validate it (unknown repo, unknown key → build warning).
- Report every repo changed and the item count before → after.

### 3. `list_components` on a repo registry
It prints the probe's raw `HEAD/<name>.json` as install base, which answers 404 for 40 of the 41 repos (brief 21 found only
JoachimBrasier/shadcn-stacked-progress-bar serves real item JSON). Show an install base only when the item JSON is real
(that one repo, or a verified `install_url`); otherwise say "no shadcn install — read with get_component" and keep each
line's pinned blob url. Check `get_install_command` and `get_resource` for the same wrong base and fix it the same way.

### 4. Optional: restyled primitives in the CLI layout
A restyled library that keeps `components/ui/button.tsx` loses its restyled primitives (jakobhoeg/enhanced-button). If you
find an exact, cheap signal (e.g. the tree's git blob sha vs the blob sha of the shadcn/ui source files the corpus already
holds), use it to keep primitives that are not verbatim copies; if not, leave the rule as is and say why.

## Tests (no network)
Parser/resolver fixtures as above; the overrides section (each option, validation); `list_components` / install base for a
repo registry with and without real JSON; repo item ids stay stable for repos you don't change. Keep every existing test
green.

## Do not
- Add dependencies; clone repos; change `tools/search.mjs` scoring, records, patterns or registry-url configs.
- Change eval expectations except through a blind judge: if item changes put unjudged hits into the judged sets' top 5,
  have a separate Claude Code subagent grade them (it sees only the query and the hit line; rules
  `tools/eval/judge-rules-b19.md`; a new dated judge file read by `tools/eval.mjs`).
- Write anything to `catalog/corpus/` except new `tree.json` caches (`catalog/corpus` is a symlink to the shared corpus).
- Grow `search_*` text answers. Push the index past 40 MB.

## Done when
- `bun test ./tools` passes with the new tests; `bun tools/eval.mjs` not lower than the numbers above, unjudged hits 0.
- `get_component("github-com-tremorlabs-tremor/bar-chart")` in a fresh server returns BarChart.tsx plus the utils and hooks
  it imports, and lists `recharts`, `@remixicon/react` … as dependencies.
- The noisy-repo table and the overrides you added are in the report; `list_components` on spectrum-ui shows no 404 base.
- `tools/README.md` mentions the `repo_trees` overrides in one line.
- Report `briefs/phase-6/reports/22.md`, committed on your branch with the code: files changed, the resolver rules, 3
  before/after `get_component` answers (sizes and file lists), the repo survey and overrides, item counts before/after,
  eval and judge results, anything you were unsure about. Last line of your final message: `PHASE6-DONE-22`. Do not merge
  or push.
