# Brief 32 — Ranking and links an agent trips over: repo words, docs ↔ code, one registry per page, a site over its subdomain

One agent (Claude Code, Opus 5.5 high). Branch `phase8/ranking-links`. Starts after brief 30 Part 2 is merged (the coordinator
says so): it changes ranking too, and both must be measured on one baseline.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`, Bun) that gives AI
coding agents a map of UI/design resources (2,660 entries, ~217k items). Phase 8 made it usable from Claude Code (MCP-PLAN
8.0–8.4): text answers, items openable by id, previews, honest access labels, `tools/e2e.mjs` (8 real `claude -p` tasks). The
e2e runs and the coordinator's audit left ranking and linking gaps that make an agent take the wrong item or extra calls:

1. **Repo items do not match their repo's words.** An item's `domain` field is its parent's domain minus the TLD
   (`tools/search.mjs` ~line 120), so every repo item indexes "github", not its owner or repo name. "BarChart tremor" ranks
   tremorlabs/tremor's `bar-chart` (code, with its imports) #10 under six tremor.so docs pages; "toast svelte" misses
   huntabyte/shadcn-svelte's items (e2e task 8 needed 5–7 calls).
2. **A docs page does not point to its project's code.** `get_component("tremor-so/bar-chart")` says "a page, not code: use
   get_content" — the model then read the source out of the docs page and lost the imports (e2e task 5 failed on main). The
   catalog often knows the pair: 923 entries carry a 2B record `related.repo`; tremor.so's does not (only `related.docs`), but
   the names match (tremor.so ↔ tremorlabs/tremor, both "tremor").
3. **One registry fills a `search_components` page.** For "BarChart tremor", tremor.so's area / combo / donut / line / spark
   chart pages take 6 of 10 slots matched only by "chart" + "tremor". `search_resources` already round-robins its groups
   (brief 29); `search_components` does not.
4. **A subdomain outranks its site.** "21st.dev react components" ranks jahed.21st.dev (a creator's page on 21st.dev, record
   since brief 28) above 21st.dev itself (headline MRR 0.896 → 0.888).
5. **A gallery query gets the gallery's examples instead of the gallery** (brief 30's held-out losses, both of this kind): since
   126k items carry their page's description, "a gallery of real website footers" puts two sectionmaster footer examples
   (graded 1: single examples where a gallery was asked) at #4–#5 and the sectionmaster gallery (2) out; "animated icons for
   buttons" loses animate-ui's Icon Button (2) to button-animation examples (1). Held-out recall 0.892 → 0.865, fresh
   held-out 0.971 → 0.943 on main after brief 30.
6. **A missing root SKILL.md sends the model in circles.** e2e task 7 once took 17 calls: `get_content(<repo>, file:
   "SKILL.md")` on a repo whose skills live in sub-folders answers 404 without naming the repo's skill ids
   (`<repo id>/<skill>`, brief 27).

Read first, in full: `tools/README.md`; `MCP-PLAN.md` "Decisions", "Token budget", 2B.1 (incl. briefs 19 / 19b: the ranking
rules and how they were tuned), 8.0–8.4 and 8.5 (brief 30, written by the coordinator after its merge); `briefs/phase-2b/
reports/19.md`, `19b.md`; `briefs/phase-8/reports/29.md`, `30.md`, `31.md`; `tools/search.mjs` (all), `tools/index.mjs`,
`tools/eval.mjs` and `tools/eval/*.json` (shapes only), `tools/e2e.mjs`; in `tools/mcp.mjs` `get_component` / `get_content`
for page and skill items and `toolSearchComponents`.

## What to do
1. **Repo words.** Repo items index their owner and repo name (split into words: `shadcn-svelte` → shadcn, svelte) where the
   parent's domain is useless today, and a site's items whose project repo the catalog knows may index that link's words if it
   helps (justify with the eval). Watch generic owners/repos ("ui", "components", "design").
2. **Docs ↔ code.** Decide how a docs page finds its project's code item: 2B `related.repo` / `related.docs`, the repo's
   homepage in its cached GitHub meta (`corpus/repos/<o>__<r>/tree.json` has what the API returned), a name match between a site
   and a repo (tremor.so ↔ tremorlabs/tremor), or a mix; record the pairs at build time (no network at query time). Then
   `get_component(<docs page id>)` names the code item when one has the same name ("its code: get_component(\"github-com-
   tremorlabs-tremor/bar-chart\")"), and a docs hit line may carry `code: <id>`. List the pairs found and the ones you rejected.
3. **`search_components` round robin** for a free-text query: the first page does not give one registry a second slot before
   every other strong registry had one (same rule as `search_resources`, brief 29 D). Filter-only answers keep their order.
4. **Site over subdomain** when the query names the site ("21st.dev react components" → 21st.dev first), without breaking
   brief 19b's navigational rules and guards.
5. **The gallery over its own examples** when the query asks for a kind of resource ("X gallery", "X library", "X
   collection", "examples of X" …): the entry that is that resource ranks before items inside it, without hiding the items
   for element queries ("footer" alone still lists footer examples). Win back the two held-out losses above, or show why not.
6. **The root SKILL.md dead end:** `get_content(<repo>, file: "SKILL.md")` (or README) that does not exist names the repo's skill
   ids, or the files that do exist, in one line.

7. **preline.co's 171 items lose their trailing slash** (`https://preline.co/blocks/application-pages`): the cached sitemap has
   `…/application-pages/`, the item url does not, and the site now answers 404 without the slash (brief 30 crawl: 171/171
   dead). Find where the url loses it, keep a sitemap loc's trailing slash where the site needs it (per pattern or by rule —
   say which, with the counts it changes elsewhere), and confirm a few preline urls answer 200.

## Eval (this changes ranking — follow it exactly)
- Before any change: `bun tools/eval.mjs` on the merged main = the baseline. The 60-query headline set, the descriptive set and
  the judged sets (tuning, held-out, named tuning, fresh held-out) stay; tune **only** on the tuning sets and report the held-out
  sets untouched by the tuning.
- Add a judged set for this brief **before tuning**: ~25 component queries an agent types ("tremor bar chart", "toast svelte",
  "react three fiber canvas", "shadcn vue data table", "mantine date picker" …), half tuning / half held-out, written into
  `tools/eval/judged-queries-32.json` and registered in `tools/eval.mjs`.
- Every top-5 hit nobody graded goes to a blind judge (query + hit lines only, shuffled, no ids, `tools/eval/judge-rules-b19.md`).
  The owner's rule for volume: more than ~30 grades → headless DeepSeek (`omp -p --model deepseek/deepseek-v4.1-flash
  --thinking max`); on 2026-10-13 its credits ran out, and the owner chose Haiku 5.5 subagents instead (brief 30) — use
  whichever works then, and say which graded what. Grades into `tools/eval/judge-2026-10-14-b32.json`, registered.
- Headline recall@5 stays 1.000 (or every miss explained); no held-out set may drop without a reason you can show.
- `bun tools/e2e.mjs` before and after (sonnet, ≈ $1 each): tasks 5, 7, 8 should take fewer calls; report every task.

## Tests
Every change gets tests (no network). `bun test ./tools` green. Index < 40 MB, `loadIndex()` < 500 ms (decision 10).

## Do not
- Change the item map (patterns, adapters), `catalog/metadata/*`, taxonomy elements (a later brief extends the taxonomy), or the
  answer formats beyond the lines named above. Bypass any wall or licence. Edit `MCP-PLAN.md` (the coordinator writes it).
- Write the owner's home path or any token into tracked files (the repo is public). Commit `catalog/corpus/`, `catalog/items/`,
  `catalog/search-index*.json`. Merge or push.

## Done when
- 1–7 done; judged set 32 written before tuning; eval with held-out reported; 0 unjudged; e2e before/after; tests green.
- Report `briefs/phase-8/reports/32.md` committed with the code: rules changed and why, the numbers, every changed top 5 among
  the judged sets explained, anything you were unsure about. Last line of your final message: `PHASE8-DONE-32`.
