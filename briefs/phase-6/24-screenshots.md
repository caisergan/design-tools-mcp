# Brief 24 — 6.6 screenshots for entries without a preview image

One agent (Claude Code, Opus 5.5 high). Branch `phase6/screenshots`.

## Context
`/Users/egeayyildiz/Desktop/personal-projects/design-tools` is a dependency-free MCP server (`tools/mcp.mjs`) that gives AI
coding agents a map of UI/design resources (2,679 entries, ~119k items). Brief 21 (6.5, merged 2026-10-12) added preview
images: `catalog/probe.json` → each entry's `probe.preview` (`{url, type, bytes, from}` or a reason there is none), and
`get_resource` prints `preview: <url>`, returns `preview_image`, and with `include_preview: true` embeds the image (≤ 300 kB)
as an MCP `image` content item. **1,687 of 2,679 entries have one; 992 have none** (generated GitHub card 490, no og:image
301, walled/dead 99, errors …). For a design gallery without an og:image, the agent has nothing to look at.

Read first, in full: `MCP-PLAN.md` "Decisions" (2, 5, 9), 6.5, 6.6, 6.12; `briefs/phase-6/reports/21.md` part B;
`tools/probe.mjs` (`--previews`), the preview code in `tools/lib.mjs` (`fetchImage`, `previewEmbedProblem`,
`PREVIEW_MAX_BYTES`) and in `tools/mcp.mjs` (`toolGetResource`, `previewImage`, `loadState` / `applyState`, the resource
templates added by brief 20); `briefs/phase-6/reports/08.md` and the render section of `tools/patterns.mjs` (how
`chrome-devtools-axi` is driven: `CHROME_DEVTOOLS_AXI_SESSION`, `open`, `wait`, `eval`, `resize`, `screenshot <path>
--format webp`).

**Decision 5 (plan): screenshots are opt-in and capped** — at most **300** entries, curated first, re-run monthly.

## What to build

1. **`tools/screenshot.mjs`** (a local tool, never run by the server):
   - Picks the targets: entries **without** a usable `probe.preview`, not repos (a GitHub page is not a design), whose type
     or categories are visual (gallery, inspiration, template, component-library, block-library, sections, motion, fonts,
     icons, color-effects, design-system …; not articles, courses, tools, directories, apps), not `dead` / `repo-gone`,
     never land-book.com, ui8.net or saasframe.io (disabled hosts, owner decision). Order: curated, then awesome-lists,
     then x-community; within that, entries with items or a record first. Cap 300 (`--max`), `--only <id,…>` for tests.
     Print the selection table first (`--plan`, no browser).
   - Shoots each entry's own url in headless Chrome through `chrome-devtools-axi` with its own session
     (`CHROME_DEVTOOLS_AXI_SESSION=catalog-shot`; never the user's browser, never `CHROME_DEVTOOLS_AXI_AUTO_CONNECT`):
     viewport 1280×800, wait for the page to settle (a fixed wait plus "no new requests" or fonts/images loaded — your call,
     measured), above-the-fold only (not full page).
   - Cookie/consent overlays: hide common consent containers with injected CSS (no clicking "accept"); report how often it
     mattered.
   - **No bot-wall bypass:** a challenge / "Attention Required" / Turnstile / login wall → no screenshot, reason `walled`.
     Blank, error and parked pages → no screenshot with a reason (detect by DOM text/size or by image statistics — keep it
     simple and tested).
   - Output: `catalog/corpus/sites/<domain>/screenshots/<entry-id>.webp` (≤ 200 kB — find the quality/format setting that
     gets there from the CLI or the page; if webp cannot be tuned, say what you did) plus a manifest
     `catalog/corpus/screenshots.json` (`{ id: { file, url, taken_at, bytes, w, h, reason? } }`). Resumable; `--stale <days>`
     re-shoots older ones (monthly refresh); ≤ 1 page/s per host; robots.txt respected.
2. **Serving, the same way as 6.5:**
   - `get_resource`: when there is no og preview but a screenshot exists, print `preview: screenshot <taken_at date>
     (local)` and set the structured field (extend the `Resource` schema with what you need, e.g. `screenshot:
     { taken_at, bytes }`); with `include_preview: true` embed the local webp as an MCP `image` item (no network). An og
     preview still wins when both exist.
   - Optional: a resource template `design://screenshot/{id}` returning the image as a blob (`resources/read` with
     `blob`, `mimeType: image/webp`), listed by `resources/templates/list`, with `completion/complete` for ids that have
     one. Do it only if it stays small and tested.
   - The manifest is read in `loadState()` so hot reload picks up new screenshots; a missing manifest means no
     screenshots, never an error. Search answers stay unchanged (no previews in hits).
3. **Run it** for the real selection (≤ 300) and report the outcome by reason; spot-check 10 screenshots by looking at
   them (Read the image files) — they should show the site's design, not a banner, a blank page or a wall.
4. One line in `tools/README.md` (network refresh steps: screenshots, monthly) and the `get_resource` row.

## Tests (no network, no browser)
Target selection (types, disabled hosts, repos, order, cap, `--stale`); manifest read/merge; wall / blank detection on
fixtures; `get_resource` text + structuredContent + embed from a local fixture image, og preview winning; the optional
template if built. Keep every existing test green.

## Do not
- Add dependencies (no sharp, no puppeteer — `chrome-devtools-axi` is already installed and used by the repo).
- Screenshot the three disabled hosts, repos, or anything behind a wall or login.
- Commit screenshots or the manifest (`catalog/corpus/` is gitignored and is a symlink to the shared corpus — write only
  `screenshots/` folders and `screenshots.json` there).
- Change ranking, records, patterns, repo-tree code or `tools/probe.mjs`'s preview logic.

## Done when
- `bun test ./tools` passes with the new tests; `bun tools/eval.mjs` unchanged from main (headline 1.000 / 0.785,
  descriptive 1.000 / 0.758, judged sets 0.978/0.832/0.753 · 0.892/0.769/0.752 · 1.000/1.000/0.870 · 0.971/0.876/0.890).
- Up to 300 entries shot; `get_resource("<a screenshotted id>", include_preview: true)` in a fresh server returns the image.
- Report `briefs/phase-6/reports/24.md`, committed on your branch with the code: files changed, the selection rule and
  counts, outcomes by reason, size distribution, the 10 spot checks (id + what the image shows), run time, how to refresh,
  anything you were unsure about. Last line of your final message: `PHASE6-DONE-24`. Do not merge or push.

The other agents in parallel: brief 22 (`phase6/repo-items-fixes`: `repoComponent` / `toolListComponents` in `mcp.mjs`,
repo-trees, overrides) and brief 23 (`phase6/render-scale`: patterns tooling, Chrome session `catalog-render`). Keep your
`mcp.mjs` diff to `toolGetResource`, the preview helpers and the template list; don't move, rename or reformat the rest.
