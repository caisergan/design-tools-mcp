# Brief 27 — Phase 6 loose ends, code: README discovery, agent-skill items, record type in the asset gate

One agent (Claude Code, Opus 5.5 high). Branch `phase8/loose-ends-code`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that
gives AI coding agents a map of UI/design resources: 2,688 entries (sites, GitHub repos, pages) and 215,672 items
(registry components with code, docs pages, gallery examples, repo-tree components) behind one ranked search index.
Phase 6 is done (MCP-PLAN 6.8–6.15). Three code gaps were left open; this brief closes them. Another agent works in
parallel on brief 28 (`phase8/loose-ends-data`: missing 2B records, `_review.md`, gaps queue) — see "Do not".

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "In a nutshell", "Decisions", 6.12 (repo trees), 6.15 (re-probe)
and 2B.1 (records); `tools/probe.mjs`, `tools/fetch.mjs`, `tools/prune.mjs`, `tools/repo-trees.mjs`, `tools/items.mjs`,
`tools/tag.mjs`, `tools/repo-imports.mjs`; in `tools/mcp.mjs` the `get_content` and `get_component` paths (repo items,
live fallbacks, `untrusted(...)`) and `loadState()` / `applyState()`; `briefs/phase-6/reports/21.md`, `22.md`, `26.md`.

## 1. A repo's README is found whatever its file name
Today `probe.mjs`, `fetch.mjs`, `prune.mjs` and `get_content`'s live fallback try only `README.md` (and `SKILL.md`) at
`raw.githubusercontent.com/<o>/<r>/HEAD/`. `crawl.mjs` tries three casings. Result: 11 of the 15 `repo-gone` marks are
live repos (pmndrs/react-three-fiber, reduxjs/redux-toolkit, familyjs/famicons, stash-ui/icons, arikchakma/maily.to,
lllyasviel/Fooocus, bradtraversy/design-resources-for-developers, …) whose README is `readme.md` / `Readme.md` /
`README.markdown` / `README` / `docs/README.md`, and those repos have no README in the corpus, so `get_content` cannot
read them. Really gone: marmoui, omniget, census (404) and sarwarbeing-ai/Agentic_Design_Patterns (451, DMCA).
`github.com/features/copilot` is not a repo at all (an x-community product page parsed as one).

- One shared helper that finds a repo's README path: the cached tree (`corpus/repos/<o>__<r>/tree.json`, `paths`) when
  there is one (case-insensitive `readme` with any common markdown/text extension at the root; root first), else
  GitHub's `GET https://api.github.com/repos/<o>/<r>/readme` (its `path`; unauthenticated is 60 requests/hour, so use
  `GITHUB_TOKEN=$(gh auth token)` inline when you run it, never write the token anywhere), else the common casings.
  Use it in probe, fetch, prune, crawl and `get_content`'s live fallback (the fallback must stay offline-safe: corpus
  first, one live read).
- `prune.mjs`: `repo-gone` means the repository does not exist (404 / 451 on the repo or the API), not "no README.md".
  A repo that exists but has neither README nor SKILL.md is `no-endpoint`. Keep brief 26's rules (polite fetcher,
  keep the previous mark when a check could not run).
- Fix `github-com-features-copilot` where the build supports it (`catalog/blocklist.json` or `catalog/overrides.json`;
  your call, say why).
- Run it for every repo entry without a README endpoint (not only the 15 marked): probe, fetch, then
  `prune.mjs --apply --only …` (prune has `--only`; give probe and fetch one too if you need it), so their READMEs land in
  the corpus. Report the repos fixed, the ones still without a README and why.

## 2. Agent-skill repos as docs items
64 `agent-skill` repos have a cached tree but give no items (`tools/items.mjs`: "agent-skill (no tree items)"; the
optional part of brief 21 was not done because a skill folder has no description at build time). Their trees list
about 2,600 `SKILL.md` files (alirezarezvani/claude-skills 846, secondsky/claude-skills 187, wshobson/agents 184,
MengTo/Skills 176, google/skills 161 …; emilkowalski/skills 15, pbakaus/impeccable 24, anthropics/skills 20).

- Fetch each SKILL.md's YAML frontmatter (`name`, `description`) once, at the tree's pinned sha, into a cache next to
  the tree (e.g. `corpus/repos/<o>__<r>/skills.json`): resumable, ≤ 2 requests/s, `raw.githubusercontent.com` only,
  read only the first few kB of each file. Same cap rule as the tree items (≤ 150 per repo, round robin over folders),
  or a better one you justify.
- The build turns them into `docs` items of the repo entry (one per skill: name = frontmatter name, description =
  frontmatter description, url = the GitHub blob url at the pinned sha, `from` a new value such as `"repo-skill"`),
  tagged through the taxonomy like other items. No live network at build time.
- An agent can read one skill: `get_content` with the skill item's id returns that SKILL.md (corpus or pinned-sha read,
  the same outline / `section` / `query` paging as other docs, inside `untrusted(...)`); `get_component` on a skill id
  either works the same way or points to `get_content` in one line. Update the `design-rules` prompt and the server
  instructions only where they name what exists.
- Report: skills per repo, how many carry an element, three example searches ("animation skill", "accessibility
  audit skill", "design system skill") with their top hits.

## 3. The 2B record `type` feeds the asset gate
`tools/tag.mjs` keeps elements off asset registries (icon sets, asset libraries) only through
`catalog/overrides.json items.<id>.type` and two name rules (`isAssetItem`). 2,630 entries now carry a 2B record with a
`type` (`icon-set` 68, `asset-library` 50 …), but the gate does not read it (MCP-PLAN 2B.1 "Open"), so icon registries can
still tag `menu-icon` as a `menu` component. Feed the record type in, guarded so that one mis-typed record cannot untag a
real component registry (for example: gate only when the type is an asset type **and** most of the entry's items look
like assets, or list the entries it would change and decide them one by one — your call, justified with numbers).
Report per entry: items whose elements change, before → after.

## Tests and eval
- Every code change gets tests (no network; fixtures). Keep every existing test green (`bun test ./tools`, 383 on main).
- After the data runs: `bun tools/rebuild.mjs`, `bun test ./tools`, `bun tools/eval.mjs`. Headline and judged sets must
  equal main, or every change is explained hit by hit. New hits nobody graded (the eval prints `unjudged`) go to a
  blind judge — a subagent that sees only the query and the hit lines, grades 0 wrong / 1 partly / 2 a good answer — into
  `tools/eval/judge-2026-10-13-b27.json` (same shape as `judge-2026-10-13-b26-eval.json`), registered in `tools/eval.mjs`.
- Check the index stays under the 40 MB budget and `loadIndex()` under 500 ms (decision 10); report both.

## Do not
- Touch `catalog/metadata/*` records, `_review.md`, `tools/metadata-check.mjs`, `catalog/patterns/*` or the gaps queue
  (brief 28 owns them). Keep your `catalog/overrides.json` / `blocklist.json` edits small and listed: both briefs may edit
  them and the coordinator merges.
- Change ranking (`tools/search.mjs`) or the index format, unless a new item kind needs a one-line mapping; say so.
- Edit `MCP-PLAN.md` — the coordinator writes the plan section from your report. Do update `tools/README.md` for what
  you add (a new cache file, a new item `from`, the README rule).
- Commit anything under `catalog/corpus/`, `catalog/items/`, `catalog/search-index*.json` (gitignored; corpus is a symlink
  to the shared corpus). `catalog/probe.json`, `reachability.json`, `catalog.json`, `ROUTER.md`, `llms.txt` are tracked:
  commit them.
- Write the owner's home path or any token into tracked files (the repo is public). Merge or push.

## Done when
- README discovery shared and used everywhere it is needed; the repos re-probed / fetched / re-swept; `repo-gone` only on
  repos that do not exist; `features/copilot` fixed.
- Skill items built from a frontmatter cache, readable through `get_content`; counts and example searches in the report.
- The record type feeds the asset gate with a guard; the per-entry change list in the report.
- `bun test ./tools` green; eval equal to main or every change explained, unjudged hits graded; index size and load time.
- Report `briefs/phase-8/reports/27.md` committed on your branch with the code and data: what changed, commands run and
  their time, before/after numbers, anything you were unsure about. Last line of your final message: `PHASE8-DONE-27`.
