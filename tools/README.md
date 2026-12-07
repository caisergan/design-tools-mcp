# design-resources MCP server

A map of UI and design resources for AI coding agents. Ask it for a navbar, a pricing section or a font pairing and
it answers with real things to look at and real code to install, instead of the agent inventing them: about 2,700
sites, repos and pages, and about 115,000 components, gallery examples and docs pages mapped inside them, ranked by
a local search index.

`tools/mcp.mjs` is a single-file MCP server (JSON-RPC over stdio, protocol 2025-06-18, also 2025-03-26 and
2024-11-05) with no dependencies. It needs [Bun](https://bun.sh).

Answers are text (and image) blocks, in every protocol version: that is what the model reads. Claude Code hands its
model `JSON.stringify(structuredContent)` *instead of* the text when a tool answer carries both, so a structured answer
would hide the component source and the docs text from it. A client that consumes JSON can opt in with
`DESIGN_RESOURCES_STRUCTURED=1` in the server's environment: a 2025-06-18 session then also gets each tool's
`outputSchema`, `structuredContent` (`tools/schemas.mjs`) and `resource_link` items beside the same text.

## Register

```sh
claude mcp add design-resources -- bun /abs/path/tools/mcp.mjs
```

The server reads `catalog/catalog.json` and `catalog/search-index.json` (and `catalog/corpus/screenshots.json` when it
exists). A rebuild reaches a running server without a restart: it checks the files' mtimes when a request arrives (at
most every 3 s) and swaps in the new catalog once they have settled.

The index (`bun tools/index.mjs`, the rebuild's last step; schema 11) holds the BM25 postings of every entry and item and
the item records the answers print: id, name, url, access, tags, install url. It is packed: records are grouped by
entry, and a url, install url or name that the entry's other items show to be a fixed prefix + the item id + a fixed
suffix (or the title-cased id) is left out and rebuilt at load; the build checks that every group comes back exactly,
else that group stays plain. 33.6 MB for 217k items (budget 40 MB, MCP-PLAN decision 10); `loadIndex()` ~400 ms.
Item descriptions and page images are not in it: `catalog/search-index.descriptions.json` (39 MB) holds them in ~4 kB
chunks, and the server reads only the chunks of the items an answer prints (the last 256 are cached); a record carries
only a `preview` flag. Description words are in the postings, so ranking never reads them; a description taken from the
item's page (`desc_from: "page"`, brief 30) is its own field at half an item description's weight, left out of document
frequencies so 127k page texts do not lower other docs' idf. Both files are written together and carry one stamp; an index whose side
file is missing or from another build counts as missing (the server builds one in memory at start, or keeps its
loaded catalog on a reload).

`catalog/corpus/` (downloaded llms.txt files, registries, sitemaps), `catalog/items/` and the index files are not in the repo. Without
the corpus the item layer is empty and code-reading tools fall back to the network; the network steps below fill it.

## Tools

| Tool | What it does |
| --- | --- |
| `discover_kits` | Start here for Kit-First cohesion: ranks flagship component kits by visual style, framework, platform & element coverage (`covers k/m`), plus 1 restrained companion accent kit and matching design-taste rules (`pbakaus/impeccable`, `emilkowalski/skills`, `awesome-design-md`). |
| `search_resources` | Ranked search over entries and their items: counts, kinds and a few hits per group, each with an id. Filters: element, variant, category, kind. In each group no registry takes a second slot before the others had one; a registry's same-name variants are one line (`Navbars ×4 (bundui.io) · id:bundui-io/navbars-01, …-02 …`). ≤ 3 KB. |
| `search_components` | Pages through every mapped component and docs page, with element / variant / registry / access / framework / stack / platform / style / role / exclude_registries filters (hides non-UI video/TUI/asset/utility items by default unless requested, caps novelty themes at 0 unless retro/dark-tech asked, and prioritizes free `code` over gated/page). Filters that together match nothing relax (`stack`, `style`, `role`, `access`, `variant`, `element`, `registry`; query words, `framework`, `platform`, and `exclude_registries` are never dropped). |
| `list_pages` | The pages, gallery examples and components mapped inside one site, each line with its id and url (the header counts those with a stored preview image); its raw sitemap urls when it has no pattern. An element / variant the site has no page of relaxes the same way (variant, then element). |
| `get_resource` | One site, repo or item (id or url): categories, endpoints, mapped counts, preview image url, how to get the code. `include_preview: true` embeds the preview image (fetched live, https and public hosts only, ≤ 300 kB; an avif / heic image or a bigger one is converted to a jpeg ≤ 1280 px wide when `sips` (macOS) or ImageMagick's `magick` is on PATH, see below), or, for an entry without one, its local screenshot (no network). For an item (a gallery example) it reads the item page's `<head>` (≤ 64 kB, the follow_url rules, robots.txt, ≤ 1 request/s per host, never a disabled host) and embeds its og:image / twitter:image, plus the page's title and description when the item has none; results are cached per process. |
| `list_components` | A shadcn registry's or mapped GitHub component repo's components (corpus/repo-tree copy first), filtered and paged. |
| `get_content` | An entry's llms.txt / README / SKILL.md, or one skill of an agent-skill repo (a skill item id): an outline of a big doc, or the sections a query asks for; `follow_url` reads one page its llms.txt links. A repo without a corpus copy is read live once, at the file the probe or its cached tree names (its README whatever the file is called). Any other item id (or url) reads the item's own page: a docs page, page or gallery example (its recorded url is allowed even off the entry's site); a component id points to `get_component`. A 404/406 to the markdown Accept is asked once more as html; a JS-only page answers with what its `<head>` says. |
| `get_component` | Source of one registry component with type, dependencies and install command; paged, optional demos. A skill, docs, page or example id says to call `get_content`, a gated id says gated + its url. A repo's component is read from GitHub at its cached commit, with the local files it imports (tsconfig paths and `@/` aliases resolved on the cached tree; depth 3, ≤ 15 files), its npm dependencies, and a `degit` / `curl` line instead of a shadcn install. |
| `get_install_command` | One `shadcn add` command for up to 25 components, with their dependencies and what cannot be included. |
| `search_inspiration` | Visual UI & web design inspiration across curated catalog galleries (tiered by `catalog/curation.json`) and verified live showcases (Layers.to, Awwwards, One Page Love, Lapa.ninja, Figma Community, and optional Brave-backed Dribbble) with `style`, `platform`, and `theme` filters, embedded preview images, round-robin source diversity, and refs for `inspect_inspiration`. |
| `inspect_inspiration` | Deep visual inspection for one ref from `search_inspiration` (`layers:<id>`, `awwwards:<slug>`, `onepagelove:<slug>`, `lapa:<slug>`, `figma:<id>`, `catalog:<itemId>`) or any public `https://` URL: full-res screens, carousels, pixel-derived Design DNA (palette, polarity, surface, accent, color discipline, geometry), interleaved image captions, mobile views, `skip_cover`, and tall-page viewport slicing. |

Preview conversion: Claude takes png, jpeg, gif and webp. An image in another raster format (avif, heic …; the magic bytes
decide, never svg) or over 300 kB is converted with the first tool found on PATH — `sips` on macOS, else `magick` — to a
jpeg 1280 px wide at most (800 px when that is still over 300 kB), never upscaled, and embedded when it fits. The bytes go
through a temp folder under the OS temp dir that is removed after; one conversion has 8 s; at most 6 MB of an image is read
to convert it. No tool on PATH, or `DESIGN_RESOURCES_CONVERT=0` in the server's environment: the url, as before. Converted
images share the per-process image cache (80) with the others.

Tall-page slicing & optional Brave bridge: `inspect_inspiration` slices tall full-page screenshots (`height / width > 2.0`,
`slice_tall: true` by default) into 2–3 readable viewport-sized JPEG tiles using ImageMagick's `magick` on PATH (never
`sips`, whose `--cropOffset` fails at non-zero Y offsets); if `magick` is absent or `DESIGN_RESOURCES_CONVERT=0`, it falls
back cleanly to a single scaled image with a note. Setting `BRAVE_API_KEY` in the server's environment enables the optional
Brave Image Search bridge for Dribbble shots and Figma Community fallback when Figma's search endpoint is in WAF cooldown.

## Resources

| URI | What it returns |
| --- | --- |
| `design://router` | The agent router: entries by category (Markdown). |
| `design://corpus-manifest` | What the local corpus holds (Markdown). |
| `design://resource/{id}` | One entry as JSON, the facts `get_resource` returns. |
| `design://component/{+id}` | What `get_component` returns for one component id, slash included (`design://component/magicui-design/marquee`); `{registry}/{name}` and `%2F` work too. |
| `design://screenshot/{id}` | The local screenshot of an entry without a preview image, as a webp blob; `completion/complete` lists the ids. |
| `design://category/{category}` | The `search_resources` answer for one category, with its paging hint. |

An unknown uri, id or category is JSON-RPC error `-32002` with the closest ids. `completion/complete` completes
category ids, entry and component ids, element ids and build stacks.

## Prompts

| Prompt | Arguments | Workflow |
| --- | --- | --- |
| `build-section` | `section` (required), `stack` | Inspiration and components for one section, its source, one install command. |
| `pick-typography` | `mood` (required) | Font sources and pairing references, then 2–3 pairings with a type scale. |
| `design-rules` | `project` | DESIGN.md files and agent-skill repos, summarised as a checklist. |
| `build-mobile-app` | `app` (required), `platform`, `style` | Mobile inspiration, design rules, and one cohesive native/cross-platform kit (`react-native`, `ios`, `flutter`, `android`). |
| `pick-design-direction` | `project` (required), `mood`, `exclude` | Kit-First anti-slop workflow: one DESIGN.md rule set, one typography pairing, one primary kit, and one restrained accent/motion kit. |

## Rebuild (offline)

```sh
bun tools/rebuild.mjs
```

No network. In order:

1. `tools/source-curated.mjs`: `ui-design-kaynak-linkleri.md` → `catalog/sources/curated.json`.
2. `harvest/x-ui-harvest/build_central.py` → `catalog/sources/x-community.json`. The harvest is private and
   gitignored; the step is skipped when it is absent and the committed source file is used.
   `catalog/sources/awesome-lists.json` is kept as it is (`bun tools/ingest.mjs <url>` refreshes it over the network).
3. `tools/build.mjs`: the sources, the network caches (`catalog/probe.json`, `reachability.json`, `blocklist.json`),
   `catalog/overrides.json` and the metadata records in `catalog/metadata/` → `catalog/catalog.json`, `ROUTER.md`,
   `llms.txt`; then `tools/index.mjs` → `catalog/items/` and `catalog/search-index.json`.

A rebuild with no source change leaves `catalog/catalog.json` byte-identical.

Catalog junk is fixed where the build reads it: a curated entry in `ui-design-kaynak-linkleri.md`; an x-community entry
(its source is regenerated from the private harvest) through `catalog/blocklist.json` (`scope: "url"`, `reason: "junk"`:
typo domains, cut urls, redirect duplicates); and a domain the sources only know through deep pages through
`catalog/overrides.json` `sites` (a site entry its mapped items hang on, instead of one of its pages).

Asset sets: an entry whose 2B record type is `icon-set` or `asset-library` gets no elements on its items (an icon named
"menu" is not a menu) when its record puts it in no component category (components, sections, registries) and fewer than
half of its items carry an element; `bun tools/items.mjs --dry` lists every asset-typed entry, gated or kept and why.
`catalog/overrides.json` `items.<id>.type` gates an entry unconditionally.

## Refresh over the network

Each step writes a cache the rebuild reads. Run them in this order, then `bun tools/rebuild.mjs`.

1. Endpoints and corpus: `bun tools/probe.mjs` (llms.txt, registries, skills → `catalog/probe.json`; `--force` re-probes
   every entry), `bun tools/fetch.mjs` (downloads them into `catalog/corpus/`), `bun tools/prune.mjs --apply`
   (reachability → `catalog/reachability.json`; marks only). A repo's README is found whatever its file name
   (`tools/readme.mjs`, shared by probe, fetch, prune, crawl and `get_content`: the cached tree, else GitHub's
   `/repos/<o>/<r>/readme` with `GITHUB_TOKEN` from the environment, else the common casings at HEAD) and kept in the
   corpus as `README.md`; `repo-gone` means the repo itself answers 404 / 451, a live repo with neither README nor
   SKILL.md is `no-endpoint`. `--only <id>[,<id>…]` limits probe and prune to some entries (`fetch.mjs --only=` takes ids,
   domains or urls). Both read robots.txt, keep ≤ 2 requests/s per host, never
   fetch a host `catalog/scrapling-hosts.json` disables, and keep what they could not re-check (a re-probe keeps the
   previews and every endpoint whose url got no answer; the sweep keeps an entry's previous mark when robots.txt or a
   missing answer stopped the check). A full run takes ~20 min (probe) and ~12 min (sweep). `bun tools/prune.mjs
   --report` (no network) prints the unreadable marks against what an agent meets: entries with mapped items or a
   corpus copy are not unreadable to it.
2. Sitemaps: `bun tools/sitemaps.mjs` → `corpus/sites/<domain>/sitemap.json`.
3. Patterns: `bun tools/patterns.mjs --fetch-filters` fetches the filter pages of the patterns in `catalog/patterns/`
   (the patterns themselves are hand-written; `--suggest` / `--check` help, offline). 21st.dev:
   `bun tools/api-21st.mjs --fetch` and `--categories`. `--only=a.com,b.com` limits a run to some sites; a run is
   resumable (cached pages are read, not fetched). Index pages that only exist client-side are rendered in headless
   Chrome (`render: true`, `chrome-devtools-axi` session `catalog-render`, ≤ 1 page/s, robots.txt respected); a
   rendered page that is a bot wall is never bypassed: the site is recorded in `filters/wall.json` and skipped until
   `--refresh`. Rendered pages take `scroll: {max}` (infinite scroll: scroll until two rounds add no link),
   `load_more: {text, max}` (click the control with that text) and `paginate` (`?page=N`, one cache per page).
   `max_items` caps a site at its first N items in sitemap order (≤ 5,000); `tag_names: false` stops item names
   (company names in a showcase gallery) from being read as UI elements. `bun tools/patterns.mjs --probe <url>`
   prints what one index page offers, plain and rendered (`--scroll=N`, `--load-more="Text"`), without writing.
4. Registry urls and access: `bun tools/registry-urls.mjs --all`, then `bun tools/registry-access.mjs --all` (each item of
   the registries probed gated) and `--all-code` (each remote item of the registries labelled `code`: mixed free/pro
   registries whose first item is free; ≈ 12.6k requests, shadcn.io alone ≈ 7.8k ≈ 2 h), then `--unchecked` (`--dry` lists
   them): the `code` registries neither run selected because the probe saw no item JSON next to the index (ui.aceternity.com
   serves its items under `/registry/`, tweakcn under `/r/themes/`). It finds each one's item layout the way `get_component`
   does (the layouts of `lib.mjs itemBaseCandidates`, in order) and checks every remote name there (≈ 1k requests, 2 min).
   Same cache, ≤ 2 req/s per host, robots.txt, a host stopped after 3× 403/429, never a host `scrapling-hosts.json`
   disables; resumable (a re-run checks only names without a verdict).
5. Repo trees: `GITHUB_TOKEN=$(gh auth token) bun tools/repo-trees.mjs --fetch` caches each component repo's GitHub
   tree in `corpus/repos/<owner>__<repo>/tree.json` (resumable, ≤ 2 requests/s; without a token GitHub allows 60
   requests an hour). `--report` shows which repos qualify and why the rest are skipped; `--sample <owner__repo>` the
   items one tree gives, `--survey` every tree repo's items, element share and roots. The rebuild turns the trees into
   `code` items (`from: "repo-tree"`); `catalog/overrides.json` `repo_trees["owner/repo"]` (`skip`, `roots`, `exclude`,
   `max`) corrects a repo the rules read wrong. Agent-skill repos (2B type `agent-skill`): `bun tools/repo-skills.mjs
   --fetch` reads the YAML frontmatter (`name`, `description`) of each SKILL.md in the cached tree, once, at the tree's
   commit (the first 8 kB, ≤ 2 requests/s, raw.githubusercontent.com only, resumable) into
   `corpus/repos/<owner>__<repo>/skills.json` (a file that fits whole is kept whole); one skill per folder name (mirrored
   `.claude/` / `.agents/` copies dropped), a root SKILL.md is the repo's own, ≤ 150 per repo round robin over folders.
   The rebuild turns them into `docs` items (`from: "repo-skill"`, url = the SKILL.md at the commit); `--report` lists
   skills per repo.
6. Preview images: `bun tools/probe.mjs --previews` → `probe.preview` in `catalog/probe.json` (the crawl digest's
   og:image, else the homepage's `<head>`; each image checked once). `--retry` re-checks the ones that failed for a
   passing reason (timeouts, 5xx).
7. Screenshots, monthly: `bun tools/screenshot.mjs --stale 30` shoots the visual entries without a preview image
   (≤ 300, curated first; `--plan` lists them without a browser) in headless Chrome (`chrome-devtools-axi`, session
   `catalog-shot`) → `corpus/sites/<domain>/screenshots/<id>.webp` + `corpus/screenshots.json`, which a running server
   picks up without a rebuild. Walls, logins, parked, error and blank pages get a reason instead of an image; robots.txt
   is respected. `--retry` tries the ones with a reason again.
8. Site metadata (Phase 2B): `bun tools/metadata-queue.mjs` lists the entries that need a record, then
   `bun tools/crawl.mjs --queue` writes their digests (`--id <ids> --dead` also crawls entries marked dead / repo-gone,
   whose mark can be wrong).
9. The batch scripts: `bun tools/metadata-batch.mjs --from-queue` writes the batch files,
   `bun tools/metadata-run.mjs` (or `tools/metadata-herdr.sh`) runs the extraction sessions (this step uses an LLM),
   `bun tools/metadata-check.mjs` validates the records and writes `catalog/metadata/_review.md`; review decisions
   (`--decide keep|fix|open --id … --note …`) go to `catalog/metadata/_reviewed.json` and hold until the record changes
   (`catalog/metadata/RUN.md` step 5).
10. Page metadata (brief 30): `bun tools/page-meta.mjs` reads the `<head>` of every item page that has no description
   (≈ 171k urls on ≈ 310 hosts; github.com and disabled hosts left out) → `corpus/sites/<host>/page-meta.json`: status,
   final url, title, meta / og description, og image, lang. Same politeness as step 1 (robots.txt, ≤ 2 req/s and one
   request at a time per host, 3× 403/429 stops a host, never a disabled host), plus: a bot wall (challenge page, AWS WAF
   / Cloudflare challenge header) is recorded and stops its host after 8 unusable answers in a row, never bypassed.
   Resumable; `--only`, `--max N`, `--refresh-days N`, `--retry-cut` (heads cut before any tag, after raising
   `HEAD_LIMITS`), `--plan`, `--report` (per-host table, no network). A full run took ~4.5 h (the big galleries answer in
   1–2 s). The rebuild (`tools/page-info.mjs`) gives each url-only item its page's description unless it is boilerplate
   (the same text on 3+ pages of the host, the site's own line, the title again, < 4 words; the site name is cut from the
   end; else the title when it says more than the item name), its og image unless site-wide, drops items whose page
   answers 404 / 410 (a host over 20 % dead keeps them and is reported for a pattern review), and tags an untagged item
   from its description's head noun where that is safe.

## Tests and eval

```sh
bun test ./tools        # no network; reads catalog/ and catalog/corpus/
bun tools/eval.mjs      # recall@5, MRR and nDCG@5 of search_resources on tools/eval/
bun tools/e2e.mjs       # 8 realistic tasks through `claude -p` against this checkout (network, ≈ $1–3 with sonnet)
```

`tools/e2e.mjs` is not part of `bun test`: it runs Claude Code (`--model sonnet` by default, `--model` to change,
`--only 1,3`, `--budget <usd per task>`, `--out <json>`) with `--strict-mcp-config` and only the design-resources tools
allowed, and checks each transcript for evidence (the source or docs text reached the model, an image arrived, the ids
named are real catalog ids), then prints a cost line.
