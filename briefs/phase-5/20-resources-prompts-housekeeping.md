# Brief 20 — Phase 5 (resources, templates, prompts) + Phase 7 (housekeeping)

One agent (Claude Code, Opus 5.5 high). Branch `phase5/resources-housekeeping`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is an MCP server (`tools/mcp.mjs`, a single-file JSON-RPC
loop over stdio, **no dependencies**, MCP-PLAN decision 1). It gives AI coding agents a map of UI/design resources:
2,679 entries (sites, repos, pages) and ~115k items inside them (components, docs pages, gallery examples), ranked by
`tools/search.mjs`. AI agents use it every day, so treat it as production code.

Read these first, in full: `MCP-PLAN.md` sections "In a nutshell", "Decisions", "Phase 5", "Phase 7", "Final tool
surface", 4.6. Then `tools/mcp.mjs`, `tools/mcp.test.mjs`, `tools/schemas.mjs` and `tools/lib.mjs` (`FILE`).
Phase 4 (brief 17) already gave every tool an `outputSchema` and `structuredContent` for 2025-06-18 sessions; build on
that.

**State on main (2026-10-12):** `bun test ./tools` 266 pass. `bun tools/eval.mjs` gives a headline of 1.000 / 0.785,
descriptive 1.000 / 0.758, and the judged sets 19 tuning 0.978/0.832/0.753, 19 held-out 0.892/0.769/0.752, 19b named
1.000/1.000/0.870 and 19b fresh 0.971/0.876/0.890. You change no ranking, so the eval must print exactly these numbers
at the end.

**Another agent works in parallel** on branch `phase6/repo-trees` (brief 21). It edits `tools/items.mjs`,
`tools/probe.mjs`, `tools/build.mjs` and, in `tools/mcp.mjs`, `toolGetResource`, `toolGetComponent`, the
`get_resource` tool definition and the `Resource` schema in `tools/schemas.mjs`. The coordinator merges both branches,
so keep your `mcp.mjs` diff local: add new code and don't move, rename or reformat code you don't need to change.

## What to build

### Phase 5 — resources, templates, prompts (plan Phase 5)
1. **`resources/templates/list`** with three templates, each resolved by `resources/read`:
   - `design://resource/{id}`: one entry as JSON (`application/json`). It holds the same facts as
     `get_resource`'s `structuredContent`, with no post data (decision 2).
   - `design://component/{id}`: the source of one component, using the item id that search hits show (for example
     `magicui-design/magic-card`). It returns what `get_component` returns for that id. A gated or page item says so
     and gives its url, the same way `get_component` does. You may add a `{registry}/{name}` form if it resolves to
     the same item. Item ids contain a `/`, so define how the template matches them and test it.
   - `design://category/{category}`: the ranked entries of one taxonomy category. Use the same compact text as a
     `search_resources` category answer, as `text/markdown`. Do not return a full list (decision 9): use the
     answer's existing caps and paging hints.
   - Keep `design://router` and `design://corpus-manifest` in `resources/list`.
   - An unknown uri or id is a JSON-RPC error. Use the code the MCP spec gives for resource-not-found (check the
     spec for 2025-06-18) and include the closest ids in the message, as `get_resource` does.
2. **`prompts/list` and `prompts/get`** with three prompts. Each is a short workflow that tells the client model
   which tools to call, in what order:
   - `build-section`: args `section` (required; an element such as `hero` or `pricing`, or free text) and `stack`
     (optional). Steps: find inspiration and components, fetch the source, install.
   - `pick-typography`: arg `mood` (required). Steps: fonts and pairing references.
   - `design-rules`: arg `project` (optional). Steps: pull DESIGN.md and agent-skill repos, then summarise the rules.

   Prompt text names real tool names and arguments, for example `search_components {element:"hero"}`. A missing
   required argument is a JSON-RPC invalid-params error.
3. **Capabilities:** `{ tools: {}, resources: { listChanged: false }, prompts: {} }`, plus `completions` if you
   implement `completion/complete`. That is optional: it would complete category ids, element ids for `section`, and
   stacks.
4. Add one line to `INSTRUCTIONS` about the templates and prompts, and keep the instructions short.

### Phase 7 — housekeeping (plan Phase 7)
5. **Hot reload.** A rebuild (`bun tools/build.mjs` writes `catalog/catalog.json`, then `catalog/search-index.json`)
   must reach a running server without a restart.
   - Check the two files' mtimes cheaply when a request arrives, at most once every few seconds. `fs.watch` is
     unreliable on macOS for files that get replaced.
   - Reload only after both files have settled.
   - A request must never see a half-loaded state.
   - A failed reload (bad JSON, missing file, an index that does not match the catalog) keeps the old state and logs
     one line to stderr. Today, `loadIndex()` returning null falls back to `buildIndex` in memory; decide whether
     a reload may do that, and say why in the report.
   - Implementation: the derived top-level state (`catalog`, `ITEMS`, `INDEX`, `S`, `byItemId`, `itemCount`, `byId`,
     `byUrl` and every map built from them) becomes reloadable through one function. Keep the names so the other
     agent's code still works.
   - Tool descriptions that print counts must show the new counts on the next `tools/list`. Keep
     `listChanged: false` unless you also send `notifications/tools/list_changed`; that is your call.
6. **One rebuild command.** Find the real current offline order by reading the code; don't trust the plan's line.
   Look at `source-curated.mjs`, `harvest/x-ui-harvest/build_central.py`, `build.mjs`, and whatever `build.mjs`
   already runs (`index.mjs`, items, the metadata merge). Write one command, for example `bun tools/rebuild.mjs`.
   - Offline steps only: no fetch, probe, crawl, `registry-urls.mjs --verify` or other network work. List those
     separately in the README.
   - `harvest/` is gitignored and missing from clones and from your worktree: skip that step with a clear message
     when it is absent.
   - Verify it in your worktree: a rebuild with no source change leaves `catalog/catalog.json` byte-identical
     (`git diff --quiet`), and the server still starts afterwards.
7. **`tools/README.md`** (the repo is public on GitHub):
   - what the server is;
   - the registration command (`claude mcp add design-resources -- bun /abs/path/tools/mcp.mjs`);
   - every tool, resource template and prompt, one line each;
   - the rebuild command and the network refresh steps, in order: sitemaps, patterns, registry urls and access,
     the 2B metadata refresh through `metadata-queue.mjs`, then `crawl.mjs --queue`, then the batch scripts;
   - the eval and the tests.

   Keep it factual and short. Leave out the private harvest's contents, the owner's paths and API keys.
8. Bump `serverInfo.version` to `2.0.0`.

## Tests (no network)
- Templates: list them; read a known resource id, component id and category; an unknown uri, id or category gives
  an error with candidates; an item id containing `/` resolves.
- Prompts: list; get each prompt with its args; a missing required arg is an error; prompt text names only tools
  that exist.
- Hot reload: a test that never touches the real `catalog/` files. If `FILE` paths are fixed, add a narrow override
  such as an env var that only tests use. Cover: a changed catalog is picked up, an unchanged file causes no reload,
  a broken file keeps the old state, and a reload during a request does not break it.
- `initialize` returns the new capabilities and version.
- Keep every existing test green. The eval stays at the numbers above.

## Do not
- Add dependencies.
- Change ranking, the catalog, items, patterns, records or the corpus. `catalog/corpus` is a symlink to the shared
  corpus: read only.
- Run network steps.
- Grow the text answers of the existing tools.

## Done when
- `bun test ./tools` passes, with the new tests included, and `bun tools/eval.mjs` prints the numbers above.
- Phase 5 "Done when" is met: the templates resolve for a known id, component and category, and all three prompts
  render.
- Hot reload is shown working against a real rebuild in your worktree: start the server, run the rebuild command,
  and see the next answer reflect a change. Revert the change afterwards.
- `tools/README.md` and the rebuild command are committed.
- Your report `briefs/phase-5/reports/20.md` is committed on your branch with the code. It covers:
  - files changed;
  - the template and prompt list, with one sample `resources/read` and one `prompts/get` output;
  - the reload design and its failure modes;
  - the rebuild order you found, and how it differs from the plan;
  - anything you were unsure about.
- The last line of your final message is `PHASE5-DONE-20`. Don't merge or push.
