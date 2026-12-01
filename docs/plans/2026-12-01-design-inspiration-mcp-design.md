# Design Inspiration MCP Tools (`search_inspiration` & `inspect_inspiration`)

**Date:** 2026-12-01
**Status:** Validated (all sources, image fetchers, and slicing binaries empirically verified live)
**Integration branch:** `feat/design-inspiration-mcp`

## Goal

Give AI coding agents fast, reliable visual access to real UI and web design inspiration inside the existing zero-dependency `design-resources` MCP server (`tools/mcp.mjs`). Instead of returning bare links or only promotional cover mockups, the server searches both the local curated catalog galleries (113k+ pre-indexed HTTPS previews) and verified live designer showcase platforms, guarantees embedded raster images, and supports deep multi-screen / tall-page inspection.

## Validated Live Reality Constraints

All design decisions below were verified against live endpoints and local binaries on 2026-12-01:

- **Direct HTTP + image download verified `200 OK`:**
  - **Layers.to** (`layers.to/search?q=...` -> `window.__remixContext` JSON `routes/search`; detail page `routes/layers/$layerId` exposes `layer.media[]`, `layer.palette.colors[]`, `layer.tags[]`, `groupLayers[]`; CDN resize URL `https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/...` serves ~95 KB JPEGs in ~500 ms).
  - **Awwwards** (`awwwards.com/websites/?text=...` -> card `data-model` JSON + 2x `assets.awwwards.com` thumbnails; detail `/sites/<slug>` exposes full-res `awards/submissions/` + `awards/element/` screenshots when filtering out `/avatar/` and `/default/`). Do **not** scrape generic CSS `#hex` colors from Awwwards HTML (those belong to Awwwards' own UI).
  - **One Page Love** (`onepagelove.com/?s=...` -> `.thumb-inspiration` cards + `assets.onepagelove.com` JPG thumbnails; detail page exposes full-page desktop `opl-master-...` e.g. `1280x4226` + mobile `opl-screenshot-...-mobile`). Official OPL API is still in beta waitlist — do not add an unlaunched API key integration.
  - **Lapa.ninja** (`lapa.ninja/category/<slug>/` across 85 structured categories -> Schema.org JSON-LD `ItemList` + `cdn.lapa.ninja` thumbnails; detail `/post/<slug>/` exposes full-page `1920x5246` PNG + extra thumbs).
  - **Local catalog (`catalog`)**: `S.rank(query, { itemsOnly: true, access: "page" })` finds 1,600-13,700+ visual examples per design query across Framer, Minimal Gallery, Relume Figma Kits, Landing.gallery, Dark Mode Design, PureLanding, UI Design Daily, Mindsparkle, Posts.design, etc. **Must filter out:** paywalled/imageless hosts (`mobbin.com`, `mobbin.design`, `disabledHost`), non-HTTPS preview URLs (`collectui-com` `http://`), generated text OG banners (`/og?title=`, `opengraph-image?title=`), duplicate image URLs, and enforce **max 1 item per parent site per round** (round-robin diversity).
- **Best-effort with WAF backoff:**
  - **Figma Community** (`/api/search/community_resources?query=...&editor_type=all&price=all&sort_by=relevancy&creators=all`): returns `200 OK` JSON with `resized_thumbnail_urls["800"]` (~67 KB JPEG) and `thumbnail_url` (`s3-alpha.figma.com`), but intermittently returns AWS WAF `202` empty HTML after burst requests. Handle `202` by triggering a **10-minute per-process cooldown** without failing the call. Note: public Figma Community endpoints expose a single cover image only (no public unauthenticated carousel array).
- **Anti-bot / gated platforms (no bypass):**
  - **Dribbble** (`202` AWS WAF JS challenge; public search API removed) and **Behance** (`403` JS challenge + AI bots disallowed in `robots.txt`).
  - Optional bridge: when `BRAVE_API_KEY` is configured in the environment, query Brave Image Search API (`https://api.search.brave.com/res/v1/images/search`) scoped to `site:dribbble.com/shots` and `site:figma.com/community/file`, using Brave's proxied `thumbnail.src` (`imgs.search.brave.com`) which downloads cleanly without WAF. (Do not add an Exa bridge for Dribbble because page URLs still hit Dribbble's WAF.)
- **Tall-page slicing binary:**
  - macOS `sips --cropOffset` is empirically broken (produces identical crops at non-zero Y offsets and fails to crop near bottom).
  - ImageMagick `magick` (`-crop WxH+0+Y +repage -strip -quality Q jpeg:out`) produces distinct, valid viewport slices (~60-95 KB each at 1280x1152). `sliceTallImage` must **only** use `magick` (via `findSlicer()`); if `magick` is absent on a host, fall back cleanly to a single converted image + informative note.

## Architecture

### 1. Tall-Image Slicing in `tools/lib.mjs`

Add cleanly tested helpers alongside `findConverter` / `convertImage`:
- `findSlicer({ path, executable })`: finds `magick` on `PATH` (never `sips`), returning `{ name: "magick", bin }` or `null`.
- `sliceTallImage(data, { slicer, maxWidth = 1280, maxSlices = 3, maxBytes = 180_000, minRatio = 2.0, timeout = CONVERT_TIMEOUT, run, tmp, now })`:
  - Sniffs raster magic bytes (`sniffImageType`); returns `{ sliced: false, reason }` if not a supported raster image or no `slicer`.
  - Queries dimensions via `magick identify -format "%w %h" <input>[0]` (or `magick <input>[0] -ping -format "%w %h" info:`). Enforces `width * height <= CONVERT_MAX_PIXELS`.
  - If `height / width <= minRatio`, returns `{ sliced: false, width, height }` (caller embeds normally).
  - Otherwise computes target width `w = Math.min(width, maxWidth)`, scaled height `scaledH = Math.round(height * (w / width))`, tile height `tileH = Math.min(scaledH, Math.round(w * 0.9))`, and `N = Math.min(maxSlices, Math.max(2, Math.ceil(scaledH / tileH)))` evenly spaced Y offsets from `0` to `scaledH - tileH` (`Hero / Top`, `Middle`, `Lower / Footer`).
  - Resizes once (if needed) and crops each slice with `magick ... -crop WxTileH+0+Y +repage -strip -quality Q jpeg:out`, stepping down quality/width if a slice exceeds `maxBytes`.
  - Cleans up temp directory in `finally`. Returns `{ sliced: true, width, height, slices: [{ label, data, width, height, bytes }] }`.

### 2. Inspiration Engine in `tools/inspiration.mjs`

Zero external dependencies; all network/image/slicing operations injectable for deterministic offline tests.

#### Exported Factory: `createInspiration({ S, fetchImpl, fetchImageImpl, embedPreviewImpl, sliceImageImpl, converter, slicer, disabledHost, paced, imageCache, env, now })`

Returns `{ searchInspiration(args), inspectInspiration(args), SOURCES, KINDS }`.

#### Tool 1: `search_inspiration`
- **Inputs:**
  - `query` (string, required, 1..200 chars)
  - `sources` (optional array of `"all" | "catalog" | "layers" | "awwwards" | "onepagelove" | "lapa" | "figma" | "dribbble"`, default `["all"]`)
  - `kind` (optional `"all" | "app" | "web" | "component" | "kit"`, default `"all"`)
  - `limit` (optional int 1..8, default `4`)
  - `include_images` (optional boolean, default `true`)
- **Flow:**
  1. Resolve active sources based on `sources` + `kind` (e.g. `kind: "web"` includes web galleries + catalog; `kind: "app"` prioritizes Layers, Figma, Dribbble [if Brave key], and app-matching catalog items; `kind: "kit"` prioritizes Figma + Relume/kit catalog items; `kind: "all"` runs `catalog`, `layers`, `awwwards`, `onepagelove`, `lapa`, `figma`, plus `dribbble` when `BRAVE_API_KEY` is set).
  2. Query active adapters in parallel via `Promise.allSettled` with a per-source `6_000 ms` timeout and 15-minute TTL LRU search cache.
  3. Interleave candidates round-robin across sources (deduping URLs and image URLs).
  4. When `include_images: true`, fetch & convert candidate preview images (using `fetchImageImpl` + `embedPreviewImpl` with target cap `180_000` bytes for multi-image responses so 4-6 images stay compact) until `limit` verified images are collected, automatically skipping broken/403/SSRF-refused images and pulling the next candidate from the pool.
  5. Return concise text summary (with `ref`, title, source, tags, URL, `media_hint`, and `sources:` status line showing counts or `waf-cooldown` / `needs BRAVE_API_KEY`), inline `images[]`, structured `data`, and `links[]`.

#### Tool 2: `inspect_inspiration`
- **Inputs:**
  - `ref` (string, required, 1..500 chars — a `ref` from `search_inspiration` such as `layers:<id>`, `awwwards:<slug>`, `onepagelove:<slug>`, `lapa:<slug>`, `figma:<id>`, `catalog:<itemId>`, or any public `https://` design URL)
  - `max_images` (optional int 1..6, default `4`)
  - `skip_cover` (optional boolean, default `false` — when `true` and multiple distinct images exist, starts from the 2nd image so cover mockups can be skipped)
  - `slice_tall` (optional boolean, default `true` — slices tall full-page screenshots with `height/width > 2.0` into readable viewport tiles via `magick`)
- **Detail Extractors (30-min TTL LRU cache):**
  - **Layers.to** (`layers:<id>` or `https://layers.to/layers/...`): parses `routes/layers/$layerId` Remix JSON -> `layer.media[]` (all slides; uses `/cdn-cgi/image/width=1280,quality=85,format=jpeg/` for `layers-r2.com` unless tall-slicing full resolution), `layer.palette.colors[]` (hex + weight %), `layer.tags[]`, `layer.description`, `groupLayers[]` (related screens in the same project group).
  - **Awwwards** (`awwwards:<slug>` or `https://www.awwwards.com/sites/...`): parses `/sites/<slug>` -> `awards/submissions/` cover + `awards/element/` UI screenshots (explicitly excludes `/avatar/`, `/default/`, `thumb_user`), title, tags, live URL.
  - **One Page Love** (`onepagelove:<slug>` or `https://onepagelove.com/...`): parses detail page -> full-page desktop `opl-master-...` (`width=1280,fit=scale-down`) + mobile `opl-screenshot-...-mobile`, live site URL, title. Tall desktop screenshot is sliced into viewport tiles when `slice_tall: true`.
  - **Lapa.ninja** (`lapa:<slug>` or `https://www.lapa.ninja/post/...`): parses `/post/<slug>/` -> full-page `cdn.lapa.ninja/assets/images/1x/...` (sliced into viewport tiles when `slice_tall: true`) + any extra section thumbs, title, live URL.
  - **Figma Community** (`figma:<id>` or `https://www.figma.com/community/file/...`): returns full-res cover (`thumbnail_url` cached from search or fetched from page meta), description, creator, tags, likes/duplicates, and direct Figma Community URL (honestly noting Figma Community's public endpoint only exposes the cover image).
  - **Catalog / Generic URL** (`catalog:<itemId>` or public `https://` URL): enforces `disabledHost` and SSRF rules. Reads detail page HTML to extract **primary main-content screenshot(s)** (filtering out logos, avatars, icons, generated `/og?title=` cards, and small `width=340` / `gridCard` related-website thumbnails; supports extensionless CDNs like `imagedelivery.net`), falling back to the catalog's stored HTTPS preview image. Tall primary screenshots are sliced when `slice_tall: true`.

### 3. MCP Integration (`tools/mcp.mjs`, `tools/schemas.mjs`, `tools/README.md`)

- Register `search_inspiration` and `inspect_inspiration` in `TOOLS`, `HANDLERS`, and `OUTPUT_SCHEMAS` (`SearchInspirationOut`, `InspectInspirationOut` in `tools/schemas.mjs`).
- Increase `IMAGE_CACHE_MAX` from `40` to `80` to accommodate multi-image inspiration calls cleanly.
- Update `INSTRUCTIONS` and `build-section` prompt in `tools/mcp.mjs` to describe the 2-step visual workflow (`search_inspiration` -> `inspect_inspiration`).
- Document both tools and optional `BRAVE_API_KEY` in `tools/README.md`.

## Testing & Verification Plan

1. `tools/previews.test.mjs`: unit tests for `findSlicer` and `sliceTallImage` (stubbed runner + real local `magick` test verifying 3 distinct non-empty JPEG slices on a synthetic tall PNG and temp directory cleanup).
2. `tools/inspiration.test.mjs`: offline fixture-based tests covering every source parser (Layers Remix JSON + detail `media[]`/`palette`/`groupLayers`, Awwwards `data-model` + detail `element/` with avatar filtering, One Page Love HTML + desktop/mobile detail, Lapa 85-category matching + JSON-LD `ItemList` + detail, Figma JSON + `202` WAF 10-min cooldown, Brave Image Search bridge for Dribbble/Figma, Catalog filtering for Mobbin/http/text-OG/per-site diversity, `inspectGenericPage` filtering `landing.gallery` related `width=340` thumbnails, guaranteed image-fill fallback loop, `skip_cover`, `slice_tall`).
3. `tools/mcp.test.mjs`: update tool count (`8` -> `10`), verify `tools/list`, `outputSchema` validation, argument rejection, offline `search_inspiration(sources: ["catalog"], include_images: false)`, and `inspect_inspiration` refusal on disabled/non-https hosts.
4. Independent QA verifier + live stdio smoke test (`search_inspiration("fintech dashboard")` + `inspect_inspiration` on real Layers.to & One Page Love / Lapa.ninja results verifying inline JPEG images and distinct tall-page slices).
