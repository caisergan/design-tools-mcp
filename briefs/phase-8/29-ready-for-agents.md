# Brief 29 — Ready for agents: answers Claude Code can read, every hit openable, access labels that hold

One agent (Claude Code, Opus 5.5 high). Branch `phase8/ready-for-agents`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that
gives AI coding agents a map of UI/design resources: 2,688 entries and 215,672 items (26k registry components with code,
67k docs pages, 107k gallery examples, 15k gated components) behind one ranked search index. It is registered at user
scope in the owner's Claude Code (`bun …/tools/mcp.mjs`), so every Claude session on this machine has it. The owner wants
it **ready for use**: when Claude looks for a component, it must be able to see and use what every mapped site holds.

The coordinator audited it from inside Claude Code on 2026-10-13. Findings this brief fixes (numbers are from that audit):

1. **Claude Code never sees the code or the docs text.** In a 2025-06-18 session the server returns the readable answer
   in a `text` block and the facts in `structuredContent`; Claude Code hands the model `JSON.stringify(structuredContent)`
   **instead of** the text blocks (image and resource_link blocks still pass). So `get_component` gives the model file
   names and sizes but no source, and `get_content` gives section titles but no section text. Reproduced with a fresh
   client: `claude -p --mcp-config <cfg> --strict-mcp-config …` → the model answered "NO SOURCE" for
   `get_component("magicui-design/marquee")`. Side effects: Claude Code sees search answers as JSON averaging 5.3 KB vs
   2.8 KB of text (budget ≤ 3 KB) without the "→ next step" hints, and `tools/list` is 21.3 KB with output schemas
   (7.99 KB without; budget ≤ 8 KB).
2. **Most hits cannot be opened by id.** `get_content("heroui-com/date-picker")` → "Not in catalog". The docs path works
   only as `get_content(ref: "<entry>", follow_url: "<url>")`, which an agent has to guess. In a sample of 40 docs items
   that path read 36: two `ui.beste.co` items live on `beste.dev` (refused: not the entry's site), heroui answers 404 to
   the `Accept: text/markdown` request while the html page is 200, and a Google Fonts specimen is JS-only ("is empty").
   `list_pages` lines carry no id for pages.
3. **Gallery examples show nothing.** 107k examples have a name and url only; `get_resource(<example id>,
   include_preview: true)` returns no image. A live check of 40 random example pages: 40 answer 200, 36 carry an
   `og:image` (usually the example's own screenshot) and 33 a description — the server just never reads them.
4. **`access: code` is wrong for ~15 % of remote registry items.** 6 of 40 random remote `code` items answered 401 (licence):
   shadcn.io, shadcnstore.com, shadcncraft, shadcnuikit.com. `tools/registry-access.mjs` only checks registries whose
   *first* item was gated (reui.io, shadcn-ui-blocks), so mixed free/pro registries whose first item is free were never
   checked. Search ranks these as installable and `get_install_command` includes them.
5. **Search answers repeat themselves.** 18 of 40 common component queries show the same registry twice or more in the
   five component hits, 12 the same name (bundui "Navbars" ×3, "Modal Dialogs" ×3, shadcnuikit "Pagination" ×3); `also`
   lists run to 61 ids (tabs) in the JSON.

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "In a nutshell", "Decisions", "Token budget", 4.6, 5.1, 6.15;
`tools/mcp.mjs` (all of it: it is 2.5k lines, read it in parts), `tools/search.mjs` (grouping / `collapse` / how
`search_resources` fills its groups), `tools/registry-access.mjs`, `tools/registry-urls.mjs` (`createFetcher`),
`tools/lib.mjs` (`followProblem`, `fetchImage`, SSRF helpers), `tools/mcp.test.mjs`, `tools/eval.mjs`.

## What to do

### A. Answers reach the model (do this first)
- Default: no `outputSchema` in `tools/list` and no `structuredContent` in tool answers, in every protocol version — the
  text (and image) blocks are the answer. Keep today's structured mode behind an opt-in env var (e.g.
  `DESIGN_RESOURCES_STRUCTURED=1`) for clients that consume JSON; document it in `tools/README.md`.
- Every fact an agent needs must be in the text: check each tool's text against its structured data and add what is
  missing (ids, next-step hints, paging). Keep the text budgets (search ≤ 3 KB, `get_resource` ≤ 2 KB, `tools/list`
  ≤ 8 KB) and add a test per budget.
- **Prove it in a real client** (the unit tests cannot): run `claude -p` against your worktree's server
  (`--mcp-config` with `bun <worktree>/tools/mcp.mjs`, `--strict-mcp-config`, `--allowedTools` the design-resources tools
  only, `--output-format stream-json --verbose`, `--model sonnet`) and show from the transcript that the tool_result the
  model received holds the source of `get_component("magicui-design/marquee")` and the text of a `get_content` section.

### B. Every hit opens by its id (or its url)
- `get_content` accepts an item id (and an item's url): a docs / page / example item reads its own page under the
  follow_url rules — the item's recorded url is allowed even when its host is not the entry's (beste.dev for ui.beste.co),
  redirects re-checked, SSRF rules unchanged. A component item points to `get_component` in one line.
- follow_url fetches: a 404/406 answer to the markdown `Accept` is retried once as `text/html`; a page whose text is empty
  after html stripping (JS-only) answers with its head metadata (title, description, og:image url) and says so.
- `get_component` on a docs/page/example id says in one line what to call instead; on a gated id it says gated + url.
- `list_pages` lines and `search_*` hits carry every item's id (drop the "a page id adds nothing" rule), and `get_resource`
  accepts an item url as well as its id.
- Re-run the coordinator's sample: 40 random docs items through the new path; report how many read, and why the rest not.

### C. What a gallery example looks like
- `get_resource(<item id>, include_preview: true)` for an item without a stored image reads the item page's `<head>`
  (≤ 64 KB, the follow_url SSRF rules, robots.txt respected for the host, a short per-host pace) and embeds its
  `og:image` / `twitter:image` the way entries already do (≤ 300 kB, png/jpeg/gif/webp; else the url), plus the page's
  title and description when the item has none. Cache results per process (bounded). No new dependency (no resizing).
- Never fetch land-book.com, ui8.net or saasframe.io (disabled hosts) or anything `catalog/scrapling-hosts.json` disables.
- Measure on 100 examples from ≥ 20 galleries: embedded / url only / no image, and latency (median, p90).
- Server instructions and the `build-section` prompt say how to see an example.

### D. Search answers an agent can scan
- In each hit group, no registry takes a second slot before every other matching registry had one (round robin by
  rank), and same-name variants of one registry collapse into one line with their count and ids
  (`Navbars ×3 (bundui.io) · ids: …-01, -02, -03`). Cap `also` at 8 ids + `+N more` everywhere.
- This changes which ids reach a top 5: run `bun tools/eval.mjs` before/after; headline and judged sets equal to main or
  every change explained hit by hit; unjudged hits go to a blind judge (a subagent that sees only the query and the hit
  lines; 0 wrong / 1 partly / 2 a good answer) into `tools/eval/judge-2026-10-13-b29.json` (same shape as
  `judge-2026-10-13-b26-eval.json`), registered in `tools/eval.mjs`. Re-run the 40-query battery (list in the report) and
  report repeated registries / names before → after.

### E. Access labels that hold
- Extend `tools/registry-access.mjs` so it can check every remote `code` registry item (not only registries whose first
  item was gated), e.g. `--all-code`; same cache, pacing (≤ 2 req/s per host), robots.txt and stop-after-403/429 rules;
  resumable. Run it in the background (≈ 19k requests; shadcn.io alone ≈ 7.8k ≈ 65 min), rebuild, and report per registry
  code → gated changes. Then re-sample 40 random remote `code` items: `get_component` must return source for all of them,
  or explain each miss.

### F. An end-to-end check that stays
- `tools/e2e.mjs` (not part of `bun test`: it costs tokens and uses the network): runs ~8 realistic tasks through
  `claude -p` against this checkout's server (flags as in A; `--model sonnet` default, `--model` to change; a cost line at
  the end) and checks each transcript for evidence, e.g. (1) a mega-menu navbar component's source reached the model;
  (2) a pricing section with a billing toggle for shadcn: three options + one `get_install_command` line; (3) three
  navbar.gallery mega-menu examples and an image of one; (4) heroui's date picker docs text; (5) a repo component's code
  (tremor's BarChart with its imports); (6) a font pairing answer that names real fonts from the catalog; (7) a design-rules
  skill or DESIGN.md read through `get_content`; (8) "a toast in Svelte" finds Svelte sources, not only React.
  Report the run (pass/fail per task, calls per task, cost). Keep a run under ~$3.

## Tests and eval
- New behaviour gets tests (no network; fixtures for page heads, 404-markdown retry, item-id resolution, round robin,
  budgets, the structured opt-in). Keep every existing test green (`bun test ./tools`, 383 on main) — tests that read
  `structuredContent` run with the opt-in.
- `bun tools/rebuild.mjs` after the access run; index < 40 MB and `loadIndex()` < 500 ms (decision 10).

## Do not
- Change the index format or `tools/index.mjs`; touch `tools/items.mjs` / `tools/tag.mjs` / `catalog/metadata/*` /
  `catalog/patterns/*` (briefs 27 and 28 own them, running in parallel on `phase8/loose-ends-code` and
  `phase8/loose-ends-data`). Brief 27 also edits `tools/mcp.mjs`: it changes the README live fallback of `get_content`
  and adds `docs` items for agent-skill repos readable through `get_content`. Keep your `get_content` changes in their
  own functions where you can; when the coordinator tells you 27 is on main, `git merge main` and resolve keeping both.
- Bypass any bot wall or licence; fetch item JSON of registries whose robots.txt disallows it (shadcnblocks.com).
- Edit `MCP-PLAN.md` (the coordinator writes Phase 8 from your report). Write the owner's home path or any token into
  tracked files (the repo is public). Commit `catalog/corpus/`, `catalog/items/`, `catalog/search-index*.json`. Merge or push.

## Done when
- A–F done; the `claude -p` evidence for A pasted (trimmed) in the report; `tools/e2e.mjs` run once with its results.
- `bun test ./tools` green; eval equal to main or every change explained, unjudged hits graded; index size and load time.
- Report `briefs/phase-8/reports/29.md` committed on your branch with the code and data: what changed, commands and their
  time, every before/after number above, anything you were unsure about. Last line of your final message: `PHASE8-DONE-29`.
