#!/usr/bin/env bun
// Offline fixture tests for tools/inspiration.mjs: zero network, deterministic clock,
// every source parser, catalog filtering & diversity, WAF cooldown, Brave bridge,
// generic detail extraction, image-fill fallback, skip_cover, slice_tall, TTL caches, and SSRF guard.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { buildIndex, createSearch } from "./search.mjs";
import { fetchImage } from "./lib.mjs";
import {
  INSPIRATION_SOURCES,
  INSPIRATION_KINDS,
  LAPA_CATEGORIES,
  parseLayersSearch,
  parseLayersDetail,
  parseAwwwardsSearch,
  parseAwwwardsDetail,
  parseOnePageLoveSearch,
  parseOnePageLoveDetail,
  parseLapaCategory,
  parseLapaDetail,
  matchLapaCategory,
  parseFigmaSearch,
  parseBraveImageResults,
  extractMainPageImages,
  isNoiseImageUrl,
  createInspiration,
} from "./inspiration.mjs";

// ---------------------------------------------------------------- test helpers & fixtures

const FAKE_JPEG = (tag = "img", size = 1200) => {
  const buf = Buffer.alloc(size);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  Buffer.from(tag, "utf8").copy(buf, 8);
  return buf;
};

function makeFetchStub(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    const handler = typeof routes === "function" ? routes(url, init) : routes[url];
    if (!handler) throw new Error(`Unexpected fetch in offline test: ${url}`);
    const res = typeof handler === "function" ? await handler(url, init) : handler;
    const status = res.status ?? 200;
    const headers = res.headers || { "content-type": res.json ? "application/json" : "text/html; charset=utf-8" };
    const body = res.json !== undefined ? JSON.stringify(res.json) : res.body ?? "";
    return new Response(status >= 300 && status < 400 ? null : body, { status, headers });
  };
  return { fetchImpl, calls };
}

function makeImageStub(overrides = {}) {
  const calls = [];
  const fetchImageImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (Object.hasOwn(overrides, url)) {
      const v = overrides[url];
      return typeof v === "function" ? v(url, opts) : v;
    }
    const data = FAKE_JPEG(url);
    return { url, status: 200, type: "image/jpeg", bytes: data.length, data, cut: false };
  };
  const embedPreviewImpl = async (got, url) => {
    if (got.problem) return { note: `preview not embedded: ${got.problem} — open ${url}` };
    if (got.status !== 200 || !got.data) return { note: `preview not embedded: HTTP ${got.status}` };
    return {
      note: `preview image attached (${got.type}, ${Math.ceil(got.data.length / 1000)} kB)`,
      image: { data: got.data.toString("base64"), mimeType: got.type },
    };
  };
  return { fetchImageImpl, embedPreviewImpl, calls };
}

const LAYERS_SEARCH_HTML = `<!doctype html><html><body><script>
window.__remixContext = ${JSON.stringify({
  state: {
    loaderData: {
      "routes/search": {
        results: [
          {
            id: "lyr-101",
            title: "Fintech Portfolio Dashboard",
            imageUrl: "https://layers-r2.com/uploads/fintech-dash.png",
            imageWidth: 1600,
            imageHeight: 1200,
            mediaCount: 3,
            user: { username: "elenaui", name: "Elena" },
            tags: [{ tag: { name: "fintech" } }, { name: "dashboard" }],
          },
          {
            id: "lyr-102",
            title: "SaaS Landing Full Page",
            imageUrl: "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/tall-saas.png",
            imageWidth: 1440,
            imageHeight: 4200,
            mediaCount: 1,
            user: { name: "Studio Mono" },
            tags: ["saas", "landing"],
          },
          {
            id: "lyr-103",
            title: "Card Interaction Study",
            imageUrl: "https://layers-r2.com/uploads/card-study.png",
            imageWidth: 1200,
            imageHeight: 900,
            mediaCount: 1,
            user: { username: "kyle" },
            tags: [],
          },
        ],
      },
    },
  },
})};
</script></body></html>`;

const LAYERS_DETAIL_CAROUSEL_HTML = `<!doctype html><html><body><script>
window.__remixContext = ${JSON.stringify({
  state: {
    loaderData: {
      "routes/layers/$layerId": {
        layer: {
          id: "lyr-101",
          title: "Fintech Portfolio Dashboard",
          description: "Clean dark dashboard with } tricky braces }; and crisp metrics.",
          link: "https://fintech-demo.example.com",
          user: { username: "elenaui" },
          tags: [{ tag: { name: "fintech" } }, { tag: { name: "dark" } }],
          palette: {
            colors: [
              { hex: "#212120", percentage: 6 },
              { hex: "#0b0d10", percentage: 58 },
              { hex: "#4ade80", percentage: 12 },
            ],
          },
          media: [
            { id: "m2", type: "IMAGE", position: 2, url: "https://layers-r2.com/uploads/slide-2.png", width: 1600, height: 1200, caption: "Analytics screen" },
            { id: "m0", type: "VIDEO", position: 1, url: "https://layers-r2.com/uploads/demo.mp4" },
            { id: "m1", type: "IMAGE", position: 0, url: "https://layers-r2.com/uploads/cover.png", width: 1600, height: 1200, caption: "Cover mockup" },
            { id: "m3", type: "IMAGE", position: 3, url: "https://layers-r2.com/uploads/slide-3.png", width: 1600, height: 1200, caption: "Portfolio table" },
          ],
        },
        groupLayers: [
          { id: "lyr-999", title: "Mobile companion", imageUrl: "https://layers-r2.com/uploads/mobile-comp.png" },
        ],
      },
    },
  },
})};
</script></body></html>`;

const LAYERS_DETAIL_SINGLE_WITH_GROUP_HTML = `<!doctype html><html><body><script>
window.__remixContext = ${JSON.stringify({
  state: {
    loaderData: {
      "routes/layers/$layerId": {
        layer: {
          id: "lyr-102",
          title: "SaaS Landing Full Page",
          description: "Long editorial SaaS marketing page.",
          user: { name: "Studio Mono" },
          tags: ["saas"],
          palette: {
            colors: [
              { hex: "111827", weight: 0.72 },
              { hex: "f9fafb", weight: 0.28 },
            ],
          },
          imageUrl: "https://layers-r2.com/uploads/tall-saas-raw.png",
          imageWidth: 1440,
          imageHeight: 4200,
          media: [],
        },
        groupLayers: [
          { id: "lyr-102", title: "Self duplicate", imageUrl: "https://layers-r2.com/uploads/tall-saas-raw.png" },
          { id: "lyr-201", title: "Pricing Section", imageUrl: "https://layers-r2.com/uploads/group-pricing.png", imageWidth: 1440, imageHeight: 900 },
          { id: "lyr-202", title: "Footer Detail", imageUrl: "https://layers-r2.com/uploads/group-footer.png", imageWidth: 1440, imageHeight: 800 },
          { id: "lyr-203", title: "Extra 3rd ignored", imageUrl: "https://layers-r2.com/uploads/group-extra.png", imageWidth: 1440, imageHeight: 800 },
        ],
      },
    },
  },
})};
</script></body></html>`;

const AWWWARDS_SEARCH_HTML = `<!doctype html><html><body>
<ul>
  <li class="js-collectable" data-model="{&quot;id&quot;:1,&quot;title&quot;:&quot;Linear &amp; Co&quot;,&quot;slug&quot;:&quot;linear-co&quot;,&quot;tags&quot;:[&quot;SaaS&quot;,&quot;Dark&quot;],&quot;user&quot;:{&quot;username&quot;:&quot;studiox&quot;}}">
    <a href="/sites/linear-co">
      <img data-srcset="https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2025/02/linear.jpg 1x, https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/linear.jpg 2x" src="https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2025/02/linear.jpg" />
    </a>
    <img class="user-pic" src="https://assets.awwwards.com/awards/avatar/99/avatar.jpg" />
  </li>
  <li class="js-collectable" data-model="{&quot;id&quot;:2,&quot;title&quot;:&quot;Avatar Only Bad&quot;,&quot;slug&quot;:&quot;bad-only&quot;}">
    <a href="/sites/bad-only"><img src="https://assets.awwwards.com/awards/default/default-site.jpg" /></a>
  </li>
</ul>
</body></html>`;

const AWWWARDS_DETAIL_HTML = `<!doctype html><html><head>
  <title>Linear &amp; Co - Awwwards Site of the Day</title>
  <meta name="description" content="Precision product showcase with fluid motion." />
  <style>body { color: #ff00aa; background: #123456; border-color: #abcdef; }</style>
</head><body>
  <h1>Linear &amp; Co</h1>
  <a class="js-visit" href="https://linear-co.example.com" aria-label="Visit Site">Visit Site</a>
  <div class="tags">
    <a href="/websites/fintech/">Fintech</a>
    <a href="/websites/minimal/">Minimal</a>
    <a href="/websites/nominees/">Nominees</a>
  </div>
  <div class="gallery">
    <img src="https://assets.awwwards.com/awards/avatar/99/user.jpg" alt="Author avatar" />
    <img src="https://assets.awwwards.com/awards/default/default.png" alt="Default" />
    <img src="https://assets.awwwards.com/awards/media/cache/thumb_user_70/submissions/2025/02/u.jpg" alt="User thumb" />
    <img srcset="https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2025/02/linear.jpg 1x, https://assets.awwwards.com/awards/submissions/2025/02/linear.jpg 2x" alt="Cover" />
    <img src="https://assets.awwwards.com/awards/element/2025/02/hero-nav.jpg" alt="Sticky glass navbar" />
    <img data-src="https://assets.awwwards.com/awards/element/2025/02/pricing-grid.jpg" alt="Pricing cards" />
  </div>
</body></html>`;

const OPL_SEARCH_HTML = `<!doctype html><html><body>
<div class="thumb-inspiration">
  <div class="thumb-wrap">
    <a href="https://onepagelove.com/mercury-banking">
      <img src="https://assets.onepagelove.com/cdn-cgi/image/width=420,fit=scale-down,format=jpg/wp-content/uploads/2025/01/mercury.jpg"
           srcset="https://assets.onepagelove.com/cdn-cgi/image/width=420,fit=scale-down,format=jpg/wp-content/uploads/2025/01/mercury.jpg 1x, https://assets.onepagelove.com/cdn-cgi/image/width=840,fit=scale-down,format=jpg/wp-content/uploads/2025/01/mercury.jpg 2x" />
    </a>
  </div>
  <h2><a href="https://onepagelove.com/mercury-banking">Mercury Banking</a></h2>
  <a href="https://mercury.example.com" class="ext">Live</a>
</div>
</body></html>`;

const OPL_DETAIL_HTML = `<!doctype html><html><head>
  <title>Mercury Banking - One Page Love</title>
  <meta name="description" content="Crisp banking landing page with interactive card demo." />
</head><body>
  <h1>Mercury Banking</h1>
  <a class="launch-btn" href="https://mercury.example.com">Launch Website</a>
  <a href="https://onepagelove.com/tag/fintech/">Fintech</a>
  <div class="screenshots">
    <img src="https://assets.onepagelove.com/cdn-cgi/image/width=840,fit=scale-down/wp-content/uploads/2025/01/opl-master-mercury.jpg" alt="Desktop" />
    <img src="https://assets.onepagelove.com/wp-content/uploads/2025/01/opl-screenshot-mercury-mobile.jpg" alt="Mobile" />
  </div>
</body></html>`;

const LAPA_CATEGORY_HTML = `<!doctype html><html><head>
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "ItemList",
  "itemListElement": [
    { "@type": "ListItem", "position": 1, "url": "https://www.lapa.ninja/post/ramp-finance/", "name": "Ramp Finance" },
    { "@type": "ListItem", "position": 2, "item": { "url": "https://www.lapa.ninja/post/brex-card/", "name": "Brex Card" } },
    { "@type": "ListItem", "position": 3, "url": "https://www.lapa.ninja/post/no-image-post/", "name": "No Image" }
  ]
}
</script>
</head><body>
  <a href="/post/ramp-finance/">
    <img src="https://cdn.lapa.ninja/assets/images/1x/ramp-finance-thumb.png"
         srcset="https://cdn.lapa.ninja/assets/images/1x/ramp-finance-thumb.png 1x, https://cdn.lapa.ninja/assets/images/2x/ramp-finance-thumb.png 2x" />
  </a>
  <a href="/post/brex-card/">
    <img src="https://cdn.lapa.ninja/assets/images/1x/brex-card-thumb.png" />
  </a>
</body></html>`;

const LAPA_DETAIL_HTML = `<!doctype html><html><head>
  <title>Ramp Finance - Lapa Ninja</title>
  <link rel="canonical" href="https://www.lapa.ninja/post/ramp-finance/" />
  <meta name="description" content="Corporate spend platform landing page." />
</head><body>
  <main>
    <h1>Ramp Finance</h1>
    <a href="https://ramp.example.com" rel="nofollow noopener">Visit Website</a>
    <a href="/category/fintech/">Fintech</a>
    <a href="/category/saas/">SaaS</a>
    <img src="https://cdn.lapa.ninja/assets/images/1x/ramp-finance.png" alt="Full page" />
    <img src="https://cdn.lapa.ninja/assets/images/2x/ramp-finance-1-thumb.png" alt="Hero section" />
    <img src="https://cdn.lapa.ninja/assets/images/2x/ramp-finance-2-thumb.png" alt="Cards section" />
    <section class="related-websites">
      <h2>More Websites</h2>
      <img src="https://cdn.lapa.ninja/assets/images/2x/other-site-thumb.png" />
    </section>
  </main>
</body></html>`;

const FIGMA_SEARCH_JSON = {
  meta: {
    results: [
      {
        model: {
          id: "14500112233",
          name: "Old Name",
          thumbnail_url: "https://s3-alpha.figma.com/hub/file/14500112233/full-cover.png",
          resized_thumbnail_urls: {
            "800": "https://s3-alpha.figma.com/hub/file/14500112233/resized/800/cover.jpg",
          },
          like_count: 812,
          duplicate_count: 4200,
          tags: ["fintech", "dashboard", "design-system"],
          current_hub_file_version_id: "v2",
          versions: {
            v1: { id: "v1", version: "1.0", name: "Fintech Kit v1", description: "<p>Initial</p>", created_at: "2024-01-01T00:00:00Z" },
            v2: { id: "v2", version: "2.4", name: "Fintech UI Kit Pro", description: "<p>Complete <b>banking</b> component kit</p>", created_at: "2025-04-01T00:00:00Z" },
          },
          creator: { handle: "fintechstudio", name: "Fintech Studio" },
        },
      },
    ],
  },
};

const BRAVE_DRIBBBLE_JSON = {
  results: [
    {
      title: "NeoBank Mobile Dashboard",
      url: "https://dribbble.com/shots/24501122-NeoBank-Mobile-Dashboard",
      thumbnail: { src: "https://imgs.search.brave.com/abc123/neobank.jpg" },
      properties: { url: "https://cdn.dribbble.com/userupload/neobank.png", width: 1600, height: 1200 },
    },
    {
      title: "Off-site unrelated hit",
      url: "https://pinterest.com/pin/12345",
      thumbnail: { src: "https://imgs.search.brave.com/other/pin.jpg" },
    },
  ],
};

// ---------------------------------------------------------------- 1. Constants & noise filter

test("constants and isNoiseImageUrl filter generated OG cards, logos, avatars, and tiny grid thumbnails", () => {
  expect(INSPIRATION_SOURCES).toEqual(["catalog", "layers", "awwwards", "onepagelove", "lapa", "figma", "dribbble"]);
  expect(INSPIRATION_KINDS).toEqual(["all", "app", "web", "component", "kit"]);
  expect(LAPA_CATEGORIES).toContain("artificial-intelligence");
  expect(LAPA_CATEGORIES).toContain("fintech");
  expect(LAPA_CATEGORIES).toContain("bento-grid");

  // Noise URLs MUST be rejected
  for (const noisy of [
    "https://example.com/og?title=Pricing+Table",
    "https://example.com/opengraph-image?title=Dashboard",
    "https://og-image.vercel.app/Hello%20World.png",
    "https://opengraph.githubassets.com/abc/owner/repo",
    "https://example.com/favicon.ico",
    "https://example.com/assets/logo.png",
    "https://logo.parsew.com/linear.app.png",
    "https://assets.awwwards.com/awards/avatar/123/user.jpg",
    "https://assets.awwwards.com/awards/default/default.png",
    "https://assets.awwwards.com/awards/media/cache/thumb_user_70/x.jpg",
    "https://cdn.example.com/images/gridCard-2.webp",
    "https://imagedelivery.net/abc/id1/width=340,height=510",
    "https://example.com/icons/arrow.svg",
    "https://assets.awwwards.com/awards/element/2025/02/hero-demo.mp4",
    "https://assets.awwwards.com/awards/element/2025/02/hero-demo.webm?v=2",
    "https://cdn.example.com/video/intro.mov",
    "https://cdn.example.com/audio/click.mp3",
  ]) {
    expect(isNoiseImageUrl(noisy)).toBe(true);
  }

  // Real showcase / full-res URLs MUST pass
  for (const clean of [
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/a.png",
    "https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/01/a.jpg",
    "https://assets.onepagelove.com/cdn-cgi/image/width=840,fit=scale-down/wp-content/uploads/a.jpg",
    "https://assets.onepagelove.com/cdn-cgi/image/width=420,fit=scale-down/wp-content/uploads/a.jpg",
    "https://cdn.lapa.ninja/assets/images/2x/stripe-thumb.png",
    "https://s3-alpha.figma.com/hub/file/123/resized/800/cover.jpg",
    "https://imgs.search.brave.com/abc/shot.jpg",
    "https://imagedelivery.net/abc/id1/width=1024,fit=scale-down",
  ]) {
    expect(isNoiseImageUrl(clean)).toBe(false);
  }
});

// ---------------------------------------------------------------- 2. Layers.to parsers

test("parseLayersSearch & parseLayersDetail parse Remix JSON, rewrite CDN URLs, extract carousel, palette, and groupLayers", () => {
  const hits = parseLayersSearch(LAYERS_SEARCH_HTML);
  expect(hits).toHaveLength(3);

  expect(hits[0]).toMatchObject({
    ref: "layers:lyr-101",
    source: "layers",
    title: "Fintech Portfolio Dashboard",
    url: "https://layers.to/layers/lyr-101",
    imageUrl: "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/fintech-dash.png",
    rawImageUrl: "https://layers-r2.com/uploads/fintech-dash.png",
    author: "elenaui",
    tags: ["fintech", "dashboard"],
    media_hint: "3 slides",
  });
  // Already-optimized CDN URL stays intact (no double /cdn-cgi/image/)
  expect(hits[1].imageUrl).toBe("https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/tall-saas.png");
  expect(hits[1].media_hint).toBe("tall full-page (1440x4200)");
  expect(hits[2].media_hint).toBe("palette + full-res detail");

  // Detail carousel (sorted by position, VIDEO skipped, tricky braces in description handled)
  const detail = parseLayersDetail(LAYERS_DETAIL_CAROUSEL_HTML);
  expect(detail).not.toBeNull();
  expect(detail.title).toBe("Fintech Portfolio Dashboard");
  expect(detail.description).toContain("tricky braces };");
  expect(detail.liveUrl).toBe("https://fintech-demo.example.com/");
  expect(detail.palette.map((p) => p.label)).toEqual(["#212120 (6%)", "#0b0d10 (58%)", "#4ade80 (12%)"]);
  expect(detail.media.map((m) => m.label)).toEqual(["Cover mockup", "Analytics screen", "Portfolio table"]);
  expect(detail.media[0].url).toBe("https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/cover.png");
  expect(detail.media[0].rawUrl).toBe("https://layers-r2.com/uploads/cover.png");

  // Single image + fractional palette weights + groupLayers deduplication
  const single = parseLayersDetail(LAYERS_DETAIL_SINGLE_WITH_GROUP_HTML);
  expect(single.palette.map((p) => p.label)).toEqual(["#111827 (72%)", "#f9fafb (28%)"]);
  expect(single.media).toHaveLength(1);
  expect(single.groupLayers.map((g) => g.id)).toEqual(["lyr-201", "lyr-202", "lyr-203"]);
});

// ---------------------------------------------------------------- 3. Awwwards parsers

test("parseAwwwardsSearch & parseAwwwardsDetail decode data-model, prefer 2x/full-res, strip avatars, and never scrape CSS colors", () => {
  const hits = parseAwwwardsSearch(AWWWARDS_SEARCH_HTML);
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({
    ref: "awwwards:linear-co",
    source: "awwwards",
    title: "Linear & Co",
    url: "https://www.awwwards.com/sites/linear-co",
    imageUrl: "https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/linear.jpg",
    author: "studiox",
    tags: ["SaaS", "Dark"],
    media_hint: "detail gallery + element screenshots",
  });

  const detail = parseAwwwardsDetail(AWWWARDS_DETAIL_HTML, "https://www.awwwards.com/sites/linear-co");
  expect(detail.title).toBe("Linear & Co");
  expect(detail.liveUrl).toBe("https://linear-co.example.com/");
  expect(detail.tags).toEqual(["Fintech", "Minimal"]); // "Nominees" nav skipped
  expect(detail.palette).toEqual([]); // Zero fake CSS colors from <style>!
  expect(detail.images.map((i) => i.url)).toEqual([
    "https://assets.awwwards.com/awards/submissions/2025/02/linear.jpg",
    "https://assets.awwwards.com/awards/element/2025/02/hero-nav.jpg",
    "https://assets.awwwards.com/awards/element/2025/02/pricing-grid.jpg",
  ]);
  // Verify no /avatar/, /default/, or thumb_user leaked
  expect(detail.images.some((i) => /avatar|default|thumb_user/i.test(i.url))).toBe(false);
});

test("parseAwwwardsSearch handles live Stimulus data-collectable-model-value and parseAwwwardsDetail extracts video posters without .mp4 or duplicates", () => {
  // Real Stimulus markup on live Awwwards search pages
  const liveAwwwardsSearchHtml = `<!doctype html><html><body>
  <ul class="grid-cards">
    <li class="col-3 js-collectable" data-controller="collectable" data-collectable-model-value="{&quot;id&quot;:42,&quot;title&quot;:&quot;Vexel SaaS&quot;,&quot;slug&quot;:&quot;vexel-saas&quot;,&quot;tags&quot;:[&quot;Fintech&quot;,&quot;SaaS&quot;],&quot;users&quot;:[{&quot;username&quot;:&quot;vexelstudio&quot;}]}">
      <figure>
        <a href="/sites/vexel-saas">
          <img data-srcset="https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2025/02/vexel.jpg 1x, https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/vexel.jpg 2x" />
        </a>
      </figure>
    </li>
    <li class="col-3 js-collectable" data-model="{&quot;id&quot;:43,&quot;title&quot;:&quot;Legacy Card&quot;,&quot;slug&quot;:&quot;legacy-card&quot;}">
      <a href="/sites/legacy-card">
        <img data-src="https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/legacy.jpg" />
      </a>
    </li>
  </ul>
  </body></html>`;

  const searchHits = parseAwwwardsSearch(liveAwwwardsSearchHtml);
  expect(searchHits).toHaveLength(2);
  expect(searchHits[0]).toMatchObject({
    ref: "awwwards:vexel-saas",
    title: "Vexel SaaS",
    author: "vexelstudio",
    tags: ["Fintech", "SaaS"],
    imageUrl: "https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/vexel.jpg",
  });
  expect(searchHits[1]).toMatchObject({
    ref: "awwwards:legacy-card",
    title: "Legacy Card",
  });

  // Real live Awwwards detail page markup (vexel-saas style): video data-poster _static.jpeg + .mp4 source + duplicate cover + avatar
  const liveAwwwardsDetailHtml = `<!doctype html><html><head>
    <title>Vexel SaaS - Awwwards</title>
    <meta property="og:image" content="https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/67b12345abcde.jpg" />
  </head><body>
    <h1>Vexel SaaS</h1>
    <img src="https://assets.awwwards.com/awards/avatar/77/author.jpg" alt="Avatar" />
    <img src="https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/67b12345abcde.jpg" alt="Cover thumb" />
    <picture>
      <source data-srcset="https://assets.awwwards.com/awards/media/cache/optimize/submissions/2025/02/67b12345abcde.png.webp" type="image/webp" />
      <img src="https://assets.awwwards.com/awards/submissions/2025/02/67b12345abcde.png" alt="Full cover" />
    </picture>
    <video data-poster="https://assets.awwwards.com/awards/element/2025/02/hero_static.jpeg" aria-label="Hero interaction">
      <source data-src="https://assets.awwwards.com/awards/element/2025/02/hero.mp4" type="video/mp4" />
    </video>
    <video poster="https://assets.awwwards.com/awards/element/2025/02/pricing_static.jpeg">
      <source src="https://assets.awwwards.com/awards/element/2025/02/pricing.webm" type="video/webm" />
    </video>
  </body></html>`;

  const detail = parseAwwwardsDetail(liveAwwwardsDetailHtml, "https://www.awwwards.com/sites/vexel-saas");
  expect(detail.images.map((i) => i.url)).toEqual([
    "https://assets.awwwards.com/awards/submissions/2025/02/67b12345abcde.png",
    "https://assets.awwwards.com/awards/element/2025/02/hero_static.jpeg",
    "https://assets.awwwards.com/awards/element/2025/02/pricing_static.jpeg",
  ]);
  expect(detail.images.some((i) => /\.(?:mp4|webm|mov)/i.test(i.url))).toBe(false);
  expect(detail.images.some((i) => /avatar|default/i.test(i.url))).toBe(false);
  expect(detail.images.filter((i) => i.kind === "submission")).toHaveLength(1);
});

// ---------------------------------------------------------------- 4. One Page Love parsers

test("parseOnePageLoveSearch & parseOnePageLoveDetail extract cards, desktop full-page, and mobile screenshots", () => {
  const hits = parseOnePageLoveSearch(OPL_SEARCH_HTML);
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({
    ref: "onepagelove:mercury-banking",
    source: "onepagelove",
    title: "Mercury Banking",
    url: "https://onepagelove.com/mercury-banking",
    liveUrl: "https://mercury.example.com/",
    imageUrl: "https://assets.onepagelove.com/cdn-cgi/image/width=840,fit=scale-down,format=jpg/wp-content/uploads/2025/01/mercury.jpg",
    media_hint: "full-page desktop + mobile",
  });

  const detail = parseOnePageLoveDetail(OPL_DETAIL_HTML);
  expect(detail.title).toBe("Mercury Banking");
  expect(detail.liveUrl).toBe("https://mercury.example.com/");
  expect(detail.tags).toEqual(["Fintech"]);
  expect(detail.desktopImage).toBe(
    "https://assets.onepagelove.com/cdn-cgi/image/width=1280,fit=scale-down,format=jpg,quality=85/wp-content/uploads/2025/01/opl-master-mercury.jpg",
  );
  expect(detail.mobileImage).toBe(
    "https://assets.onepagelove.com/cdn-cgi/image/width=560,fit=scale-down,format=jpg,quality=85/wp-content/uploads/2025/01/opl-screenshot-mercury-mobile.jpg",
  );
  expect(detail.images.map((i) => i.role)).toEqual(["desktop", "mobile"]);
});

// ---------------------------------------------------------------- 5. Lapa.ninja parsers & category matcher

test("matchLapaCategory, parseLapaCategory, and parseLapaDetail match aliases, pair JSON-LD ItemList, and strip related posts", () => {
  expect(matchLapaCategory("ai")).toBe("artificial-intelligence");
  expect(matchLapaCategory("AI agent landing page")).toBe("artificial-intelligence");
  expect(matchLapaCategory("fintech")).toBe("fintech");
  expect(matchLapaCategory("fintech dashboard")).toBe("fintech");
  expect(matchLapaCategory("crypto wallet")).toBe("cryptocurrency");
  expect(matchLapaCategory("dev tools")).toBe("development-tools");
  expect(matchLapaCategory("e-commerce storefront")).toBe("ecommerce");
  expect(matchLapaCategory("bento grid")).toBe("bento-grid");
  expect(matchLapaCategory("quantum toaster xyzzy")).toBeNull();
  expect(matchLapaCategory("pricing modal")).toBeNull();

  const hits = parseLapaCategory(LAPA_CATEGORY_HTML, "fintech");
  expect(hits).toHaveLength(2); // "no-image-post" skipped cleanly
  expect(hits[0]).toMatchObject({
    ref: "lapa:ramp-finance",
    source: "lapa",
    title: "Ramp Finance",
    url: "https://www.lapa.ninja/post/ramp-finance/",
    imageUrl: "https://cdn.lapa.ninja/assets/images/2x/ramp-finance-thumb.png", // 2x preferred over 1x
    tags: ["fintech"],
    media_hint: "full-page screenshot (sliceable)",
  });
  expect(hits[1]).toMatchObject({
    ref: "lapa:brex-card",
    imageUrl: "https://cdn.lapa.ninja/assets/images/1x/brex-card-thumb.png",
  });

  const detail = parseLapaDetail(LAPA_DETAIL_HTML);
  expect(detail.title).toBe("Ramp Finance");
  expect(detail.liveUrl).toBe("https://ramp.example.com/");
  expect(detail.tags).toEqual(["fintech", "saas"]);
  expect(detail.fullImage).toBe("https://cdn.lapa.ninja/assets/images/1x/ramp-finance.png");
  expect(detail.extraImages).toEqual([
    "https://cdn.lapa.ninja/assets/images/2x/ramp-finance-1-thumb.png",
    "https://cdn.lapa.ninja/assets/images/2x/ramp-finance-2-thumb.png",
  ]);
  // Related post thumbnail excluded
  expect(detail.images.some((i) => i.url.includes("other-site"))).toBe(false);
});

test("parseLapaCategory handles CollectionPage.mainEntity nested ItemList and numbered *-thumb1.jpg filenames", () => {
  const liveLapaCategoryHtml = `<!doctype html><html><head>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "Fintech Landing Pages",
    "mainEntity": {
      "@type": "ItemList",
      "numberOfItems": 3,
      "itemListElement": [
        { "@type": "ListItem", "position": 1, "url": "https://www.lapa.ninja/post/operate/", "name": "Operate" },
        { "@type": "ListItem", "position": 2, "item": { "url": "https://www.lapa.ninja/post/ledger-flow/", "name": "Ledger Flow" } },
        { "@type": "ListItem", "position": 3, "url": "https://www.lapa.ninja/post/stack-health/", "name": "Stack Health" }
      ]
    }
  }
  </script>
  </head><body>
    <img src="https://cdn.lapa.ninja/assets/images/1x/operate-thumb1.jpg"
         srcset="https://cdn.lapa.ninja/assets/images/1x/operate-thumb1.jpg 1x, https://cdn.lapa.ninja/assets/images/2x/operate-thumb1.jpg 2x" />
    <img src="https://cdn.lapa.ninja/assets/images/1x/ledger-flow-thumb2.png" />
    <div class="group">
      <div class="relative">
        <img src="https://cdn.lapa.ninja/assets/images/1x/mystack-thumb.png"
             srcSet="https://cdn.lapa.ninja/assets/images/1x/mystack-thumb.png 1x, https://cdn.lapa.ninja/assets/images/2x/mystack-thumb.png 2x" />
        <a href="/post/stack-health/"></a>
      </div>
    </div>
  </body></html>`;

  const hits = parseLapaCategory(liveLapaCategoryHtml, "fintech");
  expect(hits).toHaveLength(3);
  expect(hits[0]).toMatchObject({
    ref: "lapa:operate",
    title: "Operate",
    imageUrl: "https://cdn.lapa.ninja/assets/images/2x/operate-thumb1.jpg",
  });
  expect(hits[1]).toMatchObject({
    ref: "lapa:ledger-flow",
    title: "Ledger Flow",
    imageUrl: "https://cdn.lapa.ninja/assets/images/1x/ledger-flow-thumb2.png",
  });
  expect(hits[2]).toMatchObject({
    ref: "lapa:stack-health",
    title: "Stack Health",
    imageUrl: "https://cdn.lapa.ninja/assets/images/2x/mystack-thumb.png",
  });
});

// ---------------------------------------------------------------- 6. Figma parser, WAF cooldown & cached inspect

test("parseFigmaSearch, 10-min WAF cooldown on HTTP 202, and cached inspectInspiration during cooldown", async () => {
  const parsed = parseFigmaSearch(FIGMA_SEARCH_JSON);
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({
    ref: "figma:14500112233",
    source: "figma",
    id: "14500112233",
    title: "Fintech UI Kit Pro",
    description: "Complete banking component kit",
    author: "fintechstudio",
    like_count: 812,
    duplicate_count: 4200,
    version: "2.4",
    imageUrl: "https://s3-alpha.figma.com/hub/file/14500112233/resized/800/cover.jpg",
    fullImageUrl: "https://s3-alpha.figma.com/hub/file/14500112233/full-cover.png",
  });

  let clock = 1_000_000;
  let figmaCalls = 0;
  let nextStatus = 200;
  const imgStub = makeImageStub();
  const { fetchImpl } = makeFetchStub((url) => {
    if (url.startsWith("https://www.figma.com/api/search/community_resources")) {
      figmaCalls++;
      if (nextStatus === 202) return { status: 202, body: "<html><body>WAF challenge</body></html>" };
      return { status: 200, json: FIGMA_SEARCH_JSON };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    env: {},
    now: () => clock,
  });

  // 1) Initial search succeeds and populates figmaMetaCache
  const r1 = await engine.searchInspiration({ query: "fintech", sources: ["figma"], limit: 2 });
  expect(figmaCalls).toBe(1);
  expect(r1.data.items).toHaveLength(1);
  expect(r1.images).toHaveLength(1);

  // 2) Different query triggers HTTP 202 WAF cooldown (10 min)
  nextStatus = 202;
  const r2 = await engine.searchInspiration({ query: "crypto", sources: ["figma"], limit: 2 });
  expect(figmaCalls).toBe(2);
  expect(r2.data.sources_status.figma).toBe("waf-cooldown");
  expect(r2.data.items).toHaveLength(0);

  // 3) Third call 5 min later skips network completely
  clock += 5 * 60_000;
  const r3 = await engine.searchInspiration({ query: "dashboard", sources: ["figma"], limit: 2 });
  expect(figmaCalls).toBe(2); // unchanged!
  expect(r3.data.sources_status.figma).toBe("waf-cooldown");

  // 4) inspectInspiration("figma:14500112233") STILL works during WAF cooldown from figmaMetaCache!
  const insp = await engine.inspectInspiration({ ref: "figma:14500112233" });
  expect(figmaCalls).toBe(2); // no network call to www.figma.com!
  expect(insp.data.title).toBe("Fintech UI Kit Pro");
  expect(insp.data.author).toBe("fintechstudio");
  expect(insp.images).toHaveLength(1);
  expect(insp.data.images_meta[0].url).toBe("https://s3-alpha.figma.com/hub/file/14500112233/full-cover.png");
  expect(insp.data.notes.join(" ")).toMatch(/cover image/i);

  // 5) Advance clock past 10 min + 1s from cooldown start -> resumes network!
  clock += 5 * 60_000 + 1_000;
  nextStatus = 200;
  const r4 = await engine.searchInspiration({ query: "wallet", sources: ["figma"], limit: 2 });
  expect(figmaCalls).toBe(3);
  expect(r4.data.items).toHaveLength(1);
  expect(r4.data.sources_status.figma).toBe("1 hits");
});

// ---------------------------------------------------------------- 7. Brave Image Search & Dribbble

test("parseBraveImageResults & dribbble gracefully report needs BRAVE_API_KEY without key, and fetch with key", async () => {
  const parsed = parseBraveImageResults(BRAVE_DRIBBBLE_JSON, "dribbble.com/shots");
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({
    ref: "url:https://dribbble.com/shots/24501122-NeoBank-Mobile-Dashboard",
    source: "dribbble",
    title: "NeoBank Mobile Dashboard",
    imageUrl: "https://imgs.search.brave.com/abc123/neobank.jpg",
    media_hint: "Dribbble shot (via Brave)",
  });

  // Without BRAVE_API_KEY: does not throw, reports needs BRAVE_API_KEY
  const noKeyEngine = createInspiration({
    fetchImpl: async () => {
      throw new Error("Should not hit network without BRAVE_API_KEY");
    },
    env: {},
  });
  const noKeyRes = await noKeyEngine.searchInspiration({ query: "banking app", sources: ["dribbble"] });
  expect(noKeyRes.data.sources_status.dribbble).toBe("needs BRAVE_API_KEY");
  expect(noKeyRes.data.note).toMatch(/BRAVE_API_KEY/);
  expect(noKeyRes.data.items).toHaveLength(0);

  // With BRAVE_API_KEY: sends X-Subscription-Token header and embeds Brave thumbnail
  const imgStub = makeImageStub();
  const { fetchImpl, calls } = makeFetchStub((url) => {
    if (url.startsWith("https://api.search.brave.com/res/v1/images/search")) {
      return { status: 200, json: BRAVE_DRIBBBLE_JSON };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  const keyedEngine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    env: { BRAVE_API_KEY: "test-brave-token" },
  });
  const res = await keyedEngine.searchInspiration({ query: "banking app", sources: ["dribbble"], limit: 2 });
  expect(calls).toHaveLength(1);
  expect(calls[0].headers["X-Subscription-Token"]).toBe("test-brave-token");
  expect(res.data.items).toHaveLength(1);
  expect(res.data.items[0].image_url).toBe("https://imgs.search.brave.com/abc123/neobank.jpg");
  expect(res.images).toHaveLength(1);
});

// ---------------------------------------------------------------- 8. Catalog adapter filtering & diversity

test("catalog adapter filters Mobbin, disabledHost, non-HTTPS, /og?title=, dupes, and enforces per-parent round-robin", async () => {
  const entries = [
    { id: "mobbin-com", name: "Mobbin", url: "https://mobbin.com", domain: "mobbin.com", kind: "site", categories: ["inspiration"], desc: "Fintech app gallery" },
    { id: "land-book-com", name: "Land-book", url: "https://land-book.com", domain: "land-book.com", kind: "site", categories: ["inspiration"], desc: "Fintech gallery" },
    { id: "collectui-com", name: "CollectUI", url: "https://collectui.com", domain: "collectui.com", kind: "site", categories: ["inspiration"], desc: "Fintech shots" },
    { id: "minimal-gallery", name: "Minimal Gallery", url: "https://minimal.gallery", domain: "minimal.gallery", kind: "site", categories: ["inspiration"], desc: "Minimal sites" },
    { id: "dark-mode-design", name: "Dark Mode Design", url: "https://dark.design", domain: "dark.design", kind: "site", categories: ["inspiration"], desc: "Dark sites" },
    { id: "landing-gallery", name: "Landing Gallery", url: "https://landing.gallery", domain: "landing.gallery", kind: "site", categories: ["inspiration"], desc: "Landing pages" },
  ];
  const items = [
    // Paywalled Mobbin -> excluded
    { id: "mobbin-com/fintech-1", parent: "mobbin-com", name: "Fintech Wallet App", access: "page", granularity: "example", from: "sitemap", url: "https://mobbin.com/apps/fintech", image: "https://cdn.mobbin.com/shot.jpg" },
    // Disabled host -> excluded
    { id: "land-book-com/fintech-2", parent: "land-book-com", name: "Fintech SaaS Site", access: "page", granularity: "example", from: "sitemap", url: "https://land-book.com/websites/1", image: "https://cdn.land-book.com/shot.jpg" },
    // Non-HTTPS preview image -> excluded
    { id: "collectui-com/fintech-3", parent: "collectui-com", name: "Fintech Dashboard", access: "page", granularity: "example", from: "sitemap", url: "https://collectui.com/designers/a/fintech", image: "http://ogenerate.collectui.com/fintech.png" },
    // Generated /og?title= text banner -> excluded
    { id: "minimal-gallery/fintech-og", parent: "minimal-gallery", name: "Fintech OG Card", access: "page", granularity: "example", from: "sitemap", url: "https://minimal.gallery/fintech-og", image: "https://minimal.gallery/og?title=Fintech+OG+Card" },
    // 3 valid items on minimal-gallery (one duplicate image URL)
    { id: "minimal-gallery/fintech-a", parent: "minimal-gallery", name: "Fintech Alpha", access: "page", granularity: "example", from: "sitemap", url: "https://minimal.gallery/fintech-alpha", image: "https://cdn.minimal.gallery/alpha.jpg" },
    { id: "minimal-gallery/fintech-a-dup", parent: "minimal-gallery", name: "Fintech Alpha Duplicate", access: "page", granularity: "example", from: "sitemap", url: "https://minimal.gallery/fintech-alpha-2", image: "https://cdn.minimal.gallery/alpha.jpg" },
    { id: "minimal-gallery/fintech-b", parent: "minimal-gallery", name: "Fintech Beta", access: "page", granularity: "example", from: "sitemap", url: "https://minimal.gallery/fintech-beta", image: "https://cdn.minimal.gallery/beta.jpg" },
    // Valid items on other parents to test round-robin diversity
    { id: "dark-mode-design/fintech-c", parent: "dark-mode-design", name: "Fintech Gamma", access: "page", granularity: "example", from: "sitemap", url: "https://dark.design/fintech-gamma", image: "https://cdn.dark.design/gamma.jpg" },
    { id: "landing-gallery/fintech-d", parent: "landing-gallery", name: "Fintech Delta", access: "page", granularity: "example", from: "sitemap", url: "https://landing.gallery/fintech-delta", image: "https://imagedelivery.net/abc/delta/width=1024,fit=scale-down" },
  ];

  const idx = buildIndex(entries, items);
  const S = createSearch(entries, idx);

  const engine = createInspiration({
    getSearch: () => S,
    disabledHost: (u) => (u.includes("land-book.com") ? "land-book.com" : null),
  });

  const res = await engine.searchInspiration({ query: "fintech", sources: ["catalog"], limit: 4, include_images: false });
  expect(res.data.items).toHaveLength(4);
  const refs = res.data.items.map((it) => it.ref);
  // None of the excluded items appear
  expect(refs.some((r) => r.includes("mobbin") || r.includes("land-book") || r.includes("collectui") || r.includes("fintech-og") || r.includes("dup"))).toBe(false);
  // First 3 items come from 3 DISTINCT parent galleries (round-robin diversity!) before any parent repeats
  const firstThreeParents = res.data.items.slice(0, 3).map((it) => it.ref.split(":")[1].split("/")[0]);
  expect(new Set(firstThreeParents).size).toBe(3);
  expect(res.images).toEqual([]);
});

// ---------------------------------------------------------------- 9. Generic detail extraction (landing.gallery fixture)

test("extractMainPageImages returns ONLY the width=1024 full screenshot on a landing.gallery-style page", () => {
  const landingGalleryHtml = `<!doctype html><html><head>
    <title>Linear — Landing Gallery</title>
    <meta property="og:image" content="https://landing.gallery/og?title=Linear" />
  </head><body>
    <header>
      <img src="https://logo.parsew.com/landing.gallery.png" alt="Landing Gallery" />
    </header>
    <main>
      <div class="site-header">
        <img src="https://logo.parsew.com/linear.app.png" alt="Linear logo" />
        <h1>Linear</h1>
      </div>
      <figure class="preview">
        <img srcset="https://imagedelivery.net/abc123/main-shot/width=340,height=510 340w, https://imagedelivery.net/abc123/main-shot/width=1024,fit=scale-down 1024w"
             src="https://imagedelivery.net/abc123/main-shot/width=1024,fit=scale-down" alt="Linear landing page" />
      </figure>
      <section class="related-websites">
        <h2>Related Websites</h2>
        <img src="https://imagedelivery.net/abc123/rel-1/width=340,height=510" alt="Rel 1" />
        <img src="https://imagedelivery.net/abc123/rel-2/width=340,height=510" alt="Rel 2" />
        <img src="https://imagedelivery.net/abc123/rel-3/width=340,height=510" alt="Rel 3" />
        <img src="https://imagedelivery.net/abc123/rel-4/width=340,height=510" alt="Rel 4" />
      </section>
    </main>
    <footer>
      <img src="https://imagedelivery.net/abc123/footer-thumb/width=340,height=510" />
    </footer>
  </body></html>`;

  const imgs = extractMainPageImages(landingGalleryHtml, "https://landing.gallery/sites/linear", {
    fallbackImage: "https://cdn.example.com/fallback.jpg",
  });
  expect(imgs).toEqual(["https://imagedelivery.net/abc123/main-shot/width=1024,fit=scale-down"]);

  // Fallback to stored catalog image when page yields no valid images
  const emptyHtml = `<html><body><main><img src="https://logo.parsew.com/only-logo.png"></main></body></html>`;
  expect(
    extractMainPageImages(emptyHtml, "https://example.com/page", {
      fallbackImage: "https://cdn.example.com/stored-shot.jpg",
    }),
  ).toEqual(["https://cdn.example.com/stored-shot.jpg"]);
});

// ---------------------------------------------------------------- 10. Guaranteed image-fill fallback loop

test("searchInspiration skips broken/403/DNS-failed preview images and fills limit from next pool candidates", async () => {
  const html4 = `<!doctype html><html><body><script>
  window.__remixContext = ${JSON.stringify({
    state: {
      loaderData: {
        "routes/search": {
          results: [
            { id: "c1", title: "Blocked 403", imageUrl: "https://layers-r2.com/uploads/blocked.png" },
            { id: "c2", title: "DNS Fail", imageUrl: "https://layers-r2.com/uploads/dnsfail.png" },
            { id: "c3", title: "Good First", imageUrl: "https://layers-r2.com/uploads/good1.png" },
            { id: "c4", title: "Good Second", imageUrl: "https://layers-r2.com/uploads/good2.png" },
          ],
        },
      },
    },
  })};
  </script></body></html>`;

  const { fetchImpl } = makeFetchStub({
    "https://layers.to/search?q=dashboard": { status: 200, body: html4 },
  });
  const imgStub = makeImageStub({
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/blocked.png": {
      url: "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/blocked.png",
      status: 403,
      type: "text/html",
      bytes: 0,
      data: null,
      cut: false,
    },
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/dnsfail.png": {
      problem: "layers-r2.com does not resolve",
    },
  });

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
  });

  const res = await engine.searchInspiration({ query: "dashboard", sources: ["layers"], limit: 2, include_images: true });
  expect(res.data.skipped_images).toBe(2);
  expect(res.data.items).toHaveLength(2);
  expect(res.images).toHaveLength(2);
  expect(res.data.items.map((i) => i.ref)).toEqual(["layers:c3", "layers:c4"]);
  expect(res.data.items.every((i) => i.image_attached)).toBe(true);
});

// ---------------------------------------------------------------- 11. inspectInspiration: skip_cover, slice_tall, detail cache

test("inspectInspiration handles skip_cover (multi vs single), slice_tall with One Page Love desktop + mobile, and 30-min detail cache", async () => {
  let clock = 5_000_000;
  let layersDetailFetches = 0;
  let oplDetailFetches = 0;
  const sliceCalls = [];

  const { fetchImpl } = makeFetchStub((url) => {
    if (url === "https://layers.to/layers/lyr-101") {
      layersDetailFetches++;
      return { status: 200, body: LAYERS_DETAIL_CAROUSEL_HTML };
    }
    if (url === "https://onepagelove.com/mercury-banking") {
      oplDetailFetches++;
      return { status: 200, body: OPL_DETAIL_HTML };
    }
    if (url === "https://www.awwwards.com/sites/one-img") {
      return {
        status: 200,
        body: `<html><head><title>Solo Site - Awwwards</title></head><body><img src="https://assets.awwwards.com/awards/submissions/2025/01/solo.jpg" /></body></html>`,
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const imgStub = makeImageStub();
  const sliceImageImpl = async (data, opts) => {
    sliceCalls.push(opts);
    return {
      sliced: true,
      width: 1280,
      height: 4200,
      slices: [
        { label: "Hero / Top", data: FAKE_JPEG("slice-1"), width: 1280, height: 1152, bytes: 1200 },
        { label: "Middle", data: FAKE_JPEG("slice-2"), width: 1280, height: 1152, bytes: 1200 },
        { label: "Lower / Footer", data: FAKE_JPEG("slice-3"), width: 1280, height: 1152, bytes: 1200 },
      ].slice(0, opts.maxSlices || 3),
    };
  };

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl,
    getSlicer: () => ({ name: "magick", bin: "/opt/homebrew/bin/magick" }),
    now: () => clock,
  });

  // A) Layers carousel with skip_cover: true skips "Cover mockup" and returns slides 2 & 3
  const r1 = await engine.inspectInspiration({ ref: "layers:lyr-101", skip_cover: true, max_images: 4 });
  expect(layersDetailFetches).toBe(1);
  expect(r1.data.palette).toEqual(["#212120 (6%)", "#0b0d10 (58%)", "#4ade80 (12%)"]);
  expect(r1.data.images_meta.map((m) => m.label)).toEqual(["Analytics screen", "Portfolio table"]);
  expect(r1.images).toHaveLength(2);
  expect(r1.data.notes.join(" ")).toMatch(/Skipped cover/i);

  // Calling again within 30 min with skip_cover: false reuses cached detail HTML (0 extra HTML fetches!)
  clock += 10 * 60_000;
  const r2 = await engine.inspectInspiration({ ref: "layers:lyr-101", skip_cover: false, max_images: 4 });
  expect(layersDetailFetches).toBe(1);
  expect(r2.data.images_meta.map((m) => m.label)).toEqual(["Cover mockup", "Analytics screen", "Portfolio table"]);

  // Advance clock past 30 min -> detail cache expires and refetches HTML
  clock += 21 * 60_000;
  await engine.inspectInspiration({ ref: "layers:lyr-101", skip_cover: false, max_images: 2 });
  expect(layersDetailFetches).toBe(2);

  // B) skip_cover: true on a 1-image design keeps slide 0 with an honest note
  const solo = await engine.inspectInspiration({ ref: "awwwards:one-img", skip_cover: true });
  expect(solo.images).toHaveLength(1);
  expect(solo.data.notes.join(" ")).toMatch(/only 1 image/i);

  // C) One Page Love with slice_tall: true emits 3 labeled desktop slices + 1 mobile image = 4 images
  const opl = await engine.inspectInspiration({ ref: "onepagelove:mercury-banking", max_images: 4, slice_tall: true });
  expect(oplDetailFetches).toBe(1);
  expect(sliceCalls).toHaveLength(1);
  expect(sliceCalls[0].maxSlices).toBe(3); // reserved 1 slot for mobile!
  expect(opl.images).toHaveLength(4);
  expect(opl.data.images_meta.map((m) => [m.index, m.label, m.sliced])).toEqual([
    [1, "Hero / Top", true],
    [2, "Middle", true],
    [3, "Lower / Footer", true],
    [4, "Mobile view", false],
  ]);
  expect(opl.links.map((l) => l.uri)).toEqual(["https://onepagelove.com/mercury-banking", "https://mercury.example.com/"]);

  // D) One Page Love with slice_tall: false skips slicer and embeds desktop + mobile as 2 images
  const oplUnsliced = await engine.inspectInspiration({ ref: "onepagelove:mercury-banking", max_images: 4, slice_tall: false });
  expect(oplDetailFetches).toBe(1); // still served from detail cache!
  expect(sliceCalls).toHaveLength(1); // slicer NOT called again
  expect(oplUnsliced.images).toHaveLength(2);
  expect(oplUnsliced.data.images_meta.map((m) => m.sliced)).toEqual([false, false]);
});

// ---------------------------------------------------------------- 12. Layers tall slicing uses rawUrl & includes groupLayers

test("inspectInspiration on tall Layers shot fetches raw original URL when slicer is available and includes related groupLayers", async () => {
  const { fetchImpl } = makeFetchStub({
    "https://layers.to/layers/lyr-102": { status: 200, body: LAYERS_DETAIL_SINGLE_WITH_GROUP_HTML },
  });
  const imgStub = makeImageStub();
  const sliceImageImpl = async (data, opts) => {
    // Only slice the tall primary image (identified by tag in FAKE_JPEG)
    if (data.includes("tall-saas-raw.png")) {
      return {
        sliced: true,
        width: 1280,
        height: 3733,
        slices: [
          { label: "Hero / Top", data: FAKE_JPEG("t1"), width: 1280, height: 1152, bytes: 1200 },
          { label: "Lower / Footer", data: FAKE_JPEG("t2"), width: 1280, height: 1152, bytes: 1200 },
        ].slice(0, opts.maxSlices),
      };
    }
    return { sliced: false, width: 1440, height: 900 };
  };

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl,
    getSlicer: () => ({ name: "magick", bin: "/opt/homebrew/bin/magick" }),
  });

  const res = await engine.inspectInspiration({ ref: "layers:lyr-102", max_images: 4, slice_tall: true });
  // Fetched raw original URL (NOT /cdn-cgi/image/) for the tall primary image
  expect(imgStub.calls[0].url).toBe("https://layers-r2.com/uploads/tall-saas-raw.png");
  expect(res.images).toHaveLength(4);
  expect(res.data.images_meta.map((m) => m.label)).toEqual([
    "Hero / Top",
    "Lower / Footer",
    "Related in group: Pricing Section",
    "Related in group: Footer Detail",
  ]);
});

// ---------------------------------------------------------------- 13. Search TTL cache (15 min) & clearCaches()

test("searchInspiration caches per-source hits for 15 min TTL and clearCaches resets cache", async () => {
  let clock = 2_000_000;
  let hits = 0;
  const { fetchImpl } = makeFetchStub((url) => {
    if (url.startsWith("https://layers.to/search")) {
      hits++;
      return { status: 200, body: LAYERS_SEARCH_HTML };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const engine = createInspiration({ fetchImpl, now: () => clock });

  await engine.searchInspiration({ query: "fintech", sources: ["layers"], include_images: false });
  expect(hits).toBe(1);

  // Within 15 min -> cached
  clock += 14 * 60_000;
  const cached = await engine.searchInspiration({ query: "fintech", sources: ["layers"], include_images: false });
  expect(hits).toBe(1);
  expect(cached.data.sources_status.layers).toMatch(/cached/);

  // Past 15 min -> refetches
  clock += 2 * 60_000;
  await engine.searchInspiration({ query: "fintech", sources: ["layers"], include_images: false });
  expect(hits).toBe(2);

  // clearCaches() forces immediate refetch even without advancing clock
  engine.clearCaches();
  await engine.searchInspiration({ query: "fintech", sources: ["layers"], include_images: false });
  expect(hits).toBe(3);
});

// ---------------------------------------------------------------- 14. SSRF & disabledHost refusal

test("inspectInspiration refuses disabledHost, non-HTTPS, loopback/private IPs, and private DNS resolutions before any fetch", async () => {
  let networkCalls = 0;
  const fetchImpl = async () => {
    networkCalls++;
    throw new Error("Network must never be called for refused URLs");
  };

  const engine = createInspiration({
    fetchImpl,
    disabledHost: (u) => (u.includes("land-book.com") ? "land-book.com" : null),
    lookupImpl: async (host) => {
      if (host === "intranet.example.com") return [{ address: "10.0.0.5", family: 4 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });

  await expect(engine.inspectInspiration({ ref: "https://land-book.com/websites/123" })).rejects.toThrow(/disabled/i);
  await expect(engine.inspectInspiration({ ref: "http://127.0.0.1/secret" })).rejects.toThrow(/https only/i);
  await expect(engine.inspectInspiration({ ref: "https://127.0.0.1/secret" })).rejects.toThrow(/not a public host/i);
  await expect(engine.inspectInspiration({ ref: "https://[::1]/secret" })).rejects.toThrow(/not a public host/i);
  await expect(engine.inspectInspiration({ ref: "https://localhost/admin" })).rejects.toThrow(/not a public host/i);
  await expect(engine.inspectInspiration({ ref: "https://mobbin.com/apps/linear" })).rejects.toThrow(/paywalled/i);
  await expect(engine.inspectInspiration({ ref: "https://intranet.example.com/design" })).rejects.toThrow(/private address/i);

  expect(networkCalls).toBe(0);
});

// ---------------------------------------------------------------- 15. Kind routing, interleaving, pacing & Lapa unmatched category

test("searchInspiration routes sources by kind, interleaves round-robin across sources, paces per host, and skips Lapa on unmatched category", async () => {
  const pacedHosts = [];
  const { fetchImpl } = makeFetchStub((url) => {
    if (url.startsWith("https://layers.to/search")) return { status: 200, body: LAYERS_SEARCH_HTML };
    if (url.startsWith("https://www.awwwards.com/websites/")) return { status: 200, body: AWWWARDS_SEARCH_HTML };
    if (url.startsWith("https://onepagelove.com/?s=")) return { status: 200, body: OPL_SEARCH_HTML };
    if (url.startsWith("https://www.lapa.ninja/category/fintech/")) return { status: 200, body: LAPA_CATEGORY_HTML };
    if (url.startsWith("https://www.figma.com/api/search/community_resources")) return { status: 200, json: FIGMA_SEARCH_JSON };
    if (url.startsWith("https://api.search.brave.com/res/v1/images/search")) return { status: 200, json: BRAVE_DRIBBBLE_JSON };
    throw new Error(`Unexpected URL: ${url}`);
  });

  const engine = createInspiration({
    fetchImpl,
    paced: (host, fn) => {
      pacedHosts.push(host);
      return fn();
    },
    env: { BRAVE_API_KEY: "key" },
  });

  // kind: "web" -> catalog, awwwards, onepagelove, lapa, layers (no figma/dribbble)
  const web = await engine.searchInspiration({ query: "fintech", kind: "web", limit: 4, include_images: false });
  expect(Object.keys(web.data.sources_status)).toEqual(["catalog", "awwwards", "onepagelove", "lapa", "layers"]);
  // Round-robin interleaving yields 4 distinct sources in the first 4 results!
  expect(web.data.items.map((it) => it.source)).toEqual(["awwwards", "onepagelove", "lapa", "layers"]);
  expect(pacedHosts).toEqual(expect.arrayContaining(["www.awwwards.com", "onepagelove.com", "www.lapa.ninja", "layers.to"]));

  // kind: "app" with BRAVE_API_KEY -> layers, figma, catalog, dribbble
  const app = await engine.searchInspiration({ query: "fintech", kind: "app", limit: 4, include_images: false });
  expect(Object.keys(app.data.sources_status)).toEqual(["layers", "figma", "catalog", "dribbble"]);

  // kind: "component" -> catalog, layers, figma
  const comp = await engine.searchInspiration({ query: "fintech", kind: "component", limit: 4, include_images: false });
  expect(Object.keys(comp.data.sources_status)).toEqual(["catalog", "layers", "figma"]);

  // kind: "kit" -> figma, catalog
  const kit = await engine.searchInspiration({ query: "fintech", kind: "kit", limit: 4, include_images: false });
  expect(Object.keys(kit.data.sources_status)).toEqual(["figma", "catalog"]);

  // Lapa with unmatched category does zero network fetches and reports no-matching-category
  let lapaFetched = false;
  const lapaEngine = createInspiration({
    fetchImpl: async () => {
      lapaFetched = true;
      return new Response("", { status: 200 });
    },
  });
  const unmatched = await lapaEngine.searchInspiration({ query: "quantum toaster", sources: ["lapa"], include_images: false });
  expect(lapaFetched).toBe(false);
  expect(unmatched.data.sources_status.lapa).toBe("no-matching-category");
  expect(unmatched.data.items).toEqual([]);
});

// ---------------------------------------------------------------- 16. Figma WAF -> Brave fallback when BRAVE_API_KEY is set

test("Figma HTTP 202 falls back to Brave Image Search when BRAVE_API_KEY is configured and caches metadata for inspect", async () => {
  const braveFigmaJson = {
    results: [
      {
        title: "SaaS Design System Figma Kit",
        url: "https://www.figma.com/community/file/9988776655/saas-design-system",
        thumbnail: { src: "https://imgs.search.brave.com/figma/9988776655.jpg" },
        properties: { url: "https://s3-alpha.figma.com/hub/file/9988776655/cover.png" },
      },
    ],
  };

  let figmaCalls = 0;
  let braveCalls = 0;
  const { fetchImpl } = makeFetchStub((url) => {
    if (url.startsWith("https://www.figma.com/api/search/community_resources")) {
      figmaCalls++;
      return { status: 202, body: "" };
    }
    if (url.startsWith("https://api.search.brave.com/res/v1/images/search")) {
      braveCalls++;
      return { status: 200, json: braveFigmaJson };
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  const imgStub = makeImageStub();

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    env: { BRAVE_API_KEY: "brave-secret" },
    now: () => 1_000_000,
  });

  const res = await engine.searchInspiration({ query: "saas kit", sources: ["figma"], limit: 2 });
  expect(figmaCalls).toBe(1);
  expect(braveCalls).toBe(1);
  expect(res.data.sources_status.figma).toBe("waf-cooldown (brave: 1 hits)");
  expect(res.data.items[0].ref).toBe("figma:9988776655");
  expect(res.images).toHaveLength(1);

  // Inspecting the Brave-discovered Figma file serves cached metadata + full cover during WAF cooldown
  const insp = await engine.inspectInspiration({ ref: "figma:9988776655" });
  expect(figmaCalls).toBe(1);
  expect(insp.data.title).toBe("SaaS Design System Figma Kit");
  expect(insp.images).toHaveLength(1);
});

// ---------------------------------------------------------------- 17. inspectInspiration raw URLs, catalog fallback, redirect SSRF, no-slicer fallback & hot-reload

test("inspectInspiration auto-detects URLs, handles catalog fallback on HTTP 500, refuses SSRF redirects, degrades cleanly without slicer, and respects hot-reloaded getSearch", async () => {
  const entries1 = [
    { id: "landing-gallery", name: "Landing Gallery", url: "https://landing.gallery", domain: "landing.gallery", kind: "site", categories: ["inspiration"], desc: "Landing pages" },
    { id: "relume-io", name: "Relume Figma Kits", url: "https://relume.io", domain: "relume.io", kind: "site", categories: ["inspiration"], desc: "Figma kits" },
  ];
  const items1 = [
    { id: "landing-gallery/acme", parent: "landing-gallery", name: "Acme Pricing", access: "page", granularity: "example", from: "sitemap", url: "https://landing.gallery/sites/acme", image: "https://imagedelivery.net/abc/acme-stored/width=1024,fit=scale-down" },
    { id: "relume-io/kit-1", parent: "relume-io", name: "Acme Pricing Figma Kit", access: "page", granularity: "example", from: "sitemap", url: "https://relume.io/kits/acme", image: "https://cdn.relume.io/kit-1.jpg" },
  ];
  const entries2 = [
    { id: "fresh-gallery", name: "Fresh Gallery", url: "https://fresh.gallery", domain: "fresh.gallery", kind: "site", categories: ["inspiration"], desc: "Fresh gallery" },
  ];
  const items2 = [
    { id: "fresh-gallery/new-shot", parent: "fresh-gallery", name: "Acme Reloaded", access: "page", granularity: "example", from: "sitemap", url: "https://fresh.gallery/acme-reloaded", image: "https://cdn.fresh.gallery/reloaded.jpg" },
  ];

  let currentS = createSearch(entries1, buildIndex(entries1, items1));
  const { fetchImpl } = makeFetchStub((url) => {
    if (url === "https://landing.gallery/sites/acme") return { status: 500, body: "Internal error" };
    if (url === "https://www.lapa.ninja/post/ramp-finance/") return { status: 200, body: LAPA_DETAIL_HTML };
    if (url === "https://public.example.com/redir") return { status: 302, headers: { location: "http://127.0.0.1/internal" } };
    if (url === "https://layers.to/layers/lyr-102") return { status: 200, body: LAYERS_DETAIL_SINGLE_WITH_GROUP_HTML };
    throw new Error(`Unexpected URL: ${url}`);
  });
  const imgStub = makeImageStub();

  const engine = createInspiration({
    getSearch: () => currentS,
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl: async (_data, { slicer }) => (slicer ? { sliced: true, slices: [] } : { sliced: false, reason: "no magick binary" }),
    getSlicer: () => null,
  });

  // 1) kind: "kit" boosts Figma kit item ahead of plain gallery item
  const kitRes = await engine.searchInspiration({ query: "acme pricing", sources: ["catalog"], kind: "kit", limit: 2, include_images: false });
  expect(kitRes.data.items[0].ref).toBe("catalog:relume-io/kit-1");

  // 2) catalog:<itemId> falls back to stored preview image when detail page returns HTTP 500
  const catInsp = await engine.inspectInspiration({ ref: "catalog:landing-gallery/acme" });
  expect(catInsp.data.source).toBe("catalog");
  expect(catInsp.images).toHaveLength(1);
  expect(catInsp.data.images_meta[0].url).toBe("https://imagedelivery.net/abc/acme-stored/width=1024,fit=scale-down");
  expect(catInsp.data.notes.join(" ")).toMatch(/fell back to stored catalog preview/i);

  // 3) Raw Lapa URL auto-detects source: "lapa"
  const lapaInsp = await engine.inspectInspiration({ ref: "https://www.lapa.ninja/post/ramp-finance/" });
  expect(lapaInsp.data.source).toBe("lapa");
  expect(lapaInsp.data.title).toBe("Ramp Finance");
  expect(lapaInsp.images.length).toBeGreaterThanOrEqual(1);

  // 4) Redirect to private IP is refused on the redirect hop
  await expect(engine.inspectInspiration({ ref: "https://public.example.com/redir" })).rejects.toThrow(/https only|refused/i);

  // 5) Without magick slicer (getSlicer -> null), tall Layers shot fetches Cloudflare JPEG resize URL and degrades cleanly with note
  imgStub.calls.length = 0;
  const noSlicerRes = await engine.inspectInspiration({ ref: "layers:lyr-102", max_images: 2, slice_tall: true });
  expect(imgStub.calls[0].url).toBe("https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/tall-saas-raw.png");
  expect(noSlicerRes.images).toHaveLength(2);
  expect(noSlicerRes.data.notes.join(" ")).toMatch(/no magick slicer available/i);

  // 6) Hot-reloading S via getSearch() immediately serves new catalog items
  currentS = createSearch(entries2, buildIndex(entries2, items2));
  const afterReload = await engine.searchInspiration({ query: "acme", sources: ["catalog"], limit: 2, include_images: false });
  expect(afterReload.data.items.map((i) => i.ref)).toEqual(["catalog:fresh-gallery/new-shot"]);
});

// ---------------------------------------------------------------- 18. QA regression coverage: redirect policy, slicing notes, imageCache, catalog cap & fetch max

test("image fetches refuse redirects to disabledHost or paywalled hosts, and direct paywalled image URLs are skipped", async () => {
  const asked = [];
  const rawImgFetch = async (url) => {
    asked.push(url);
    if (url === "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/redir-disabled.png") {
      return new Response(null, { status: 302, headers: { location: "https://land-book.com/images/secret.png" } });
    }
    if (url === "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/redir-paywall.png") {
      return new Response(null, { status: 302, headers: { location: "https://mobbin.com/cdn/screen.png" } });
    }
    return new Response(FAKE_JPEG("ok"), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

  const searchHtml = `<!doctype html><html><body><script>
  window.__remixContext = ${JSON.stringify({
    state: {
      loaderData: {
        "routes/search": {
          results: [
            { id: "r1", title: "Redirect to disabled", imageUrl: "https://layers-r2.com/uploads/redir-disabled.png" },
            { id: "r2", title: "Redirect to paywall", imageUrl: "https://layers-r2.com/uploads/redir-paywall.png" },
            { id: "r3", title: "Direct paywall img", imageUrl: "https://cdn.mobbin.com/direct.png" },
            { id: "r4", title: "Clean shot", imageUrl: "https://layers-r2.com/uploads/clean.png" },
          ],
        },
      },
    },
  })};
  </script></body></html>`;

  const detailHtml = `<!doctype html><html><body><script>
  window.__remixContext = ${JSON.stringify({
    state: {
      loaderData: {
        "routes/layers/$layerId": {
          layer: {
            id: "r1",
            title: "Redirect Detail",
            media: [
              { type: "IMAGE", position: 0, url: "https://layers-r2.com/uploads/redir-disabled.png", width: 1200, height: 900 },
              { type: "IMAGE", position: 1, url: "https://layers-r2.com/uploads/redir-paywall.png", width: 1200, height: 900 },
              { type: "IMAGE", position: 2, url: "https://mobbin.com/direct.png", width: 1200, height: 900 },
            ],
          },
        },
      },
    },
  })};
  </script></body></html>`;

  const { fetchImpl } = makeFetchStub({
    "https://layers.to/search?q=fintech": { status: 200, body: searchHtml },
    "https://layers.to/layers/r1": { status: 200, body: detailHtml },
  });

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: (url, opts) => fetchImage(url, { ...opts, fetchImpl: rawImgFetch, lookupImpl: publicDns }),
    disabledHost: (u) => (u.includes("land-book.com") ? "land-book.com" : null),
  });

  const searchRes = await engine.searchInspiration({ query: "fintech", sources: ["layers"], limit: 2, include_images: true });
  expect(searchRes.data.items.map((i) => i.ref)).toEqual(["layers:r4"]);
  expect(searchRes.data.skipped_images).toBe(3);
  expect(asked.some((u) => u.includes("land-book.com") || u.includes("mobbin.com"))).toBe(false);

  const inspRes = await engine.inspectInspiration({ ref: "layers:r1", max_images: 3 });
  expect(inspRes.images).toHaveLength(0);
  expect(inspRes.data.notes.join(" ")).toMatch(/land-book\.com is disabled/);
  expect(inspRes.data.notes.join(" ")).toMatch(/mobbin\.com is paywalled/);
  expect(inspRes.data.notes.join(" ")).toMatch(/image URL not allowed/);
  expect(asked.some((u) => u.includes("land-book.com") || u.includes("mobbin.com"))).toBe(false);
});

test("inspectInspiration omits false slicing warning on non-tall pages and avoids contradictory note when fallback embed fails", async () => {
  const { fetchImpl } = makeFetchStub({
    "https://www.lapa.ninja/post/ramp-finance/": { status: 200, body: LAPA_DETAIL_HTML },
  });

  // Case 1: Normal non-tall image (slicer returns { sliced: false, width, height } with no reason) -> zero slicing warning!
  const imgStub1 = makeImageStub();
  const engineNormal = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub1.fetchImageImpl,
    embedPreviewImpl: imgStub1.embedPreviewImpl,
    sliceImageImpl: async () => ({ sliced: false, width: 1200, height: 1800 }),
    getSlicer: () => ({ name: "magick", bin: "/opt/homebrew/bin/magick" }),
  });
  const normalRes = await engineNormal.inspectInspiration({ ref: "lapa:ramp-finance", max_images: 2, slice_tall: true });
  expect(normalRes.images.length).toBeGreaterThanOrEqual(1);
  expect(normalRes.data.notes.join(" ")).not.toMatch(/slicing unavailable/i);

  // Case 2: No slicer available AND fallback embed fails -> note MUST NOT claim "embedded single scaled image"
  const imgStub2 = makeImageStub();
  const engineFail = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub2.fetchImageImpl,
    embedPreviewImpl: async (_got, url) => ({ note: `preview not embedded: over cap — open ${url}` }),
    sliceImageImpl: async () => ({ sliced: false, reason: "should not be called when slicer is null" }),
    getSlicer: () => null,
  });
  const failRes = await engineFail.inspectInspiration({ ref: "lapa:ramp-finance", max_images: 2, slice_tall: true });
  expect(failRes.images).toHaveLength(0);
  const notesText = failRes.data.notes.join(" ");
  expect(notesText).toMatch(/Tall-page slicing unavailable \(no magick slicer available\)\./);
  expect(notesText).not.toMatch(/embedded single scaled image/i);

  // Case 3: Slicer present but returns failure reason AND fallback embed fails -> note reports slicer reason without claiming embed
  const imgStub3 = makeImageStub();
  const engineSliceErr = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub3.fetchImageImpl,
    embedPreviewImpl: async (_got, url) => ({ note: `preview not embedded: over cap — open ${url}` }),
    sliceImageImpl: async () => ({ sliced: false, reason: "magick failed (corrupt image)" }),
    getSlicer: () => ({ name: "magick", bin: "/opt/homebrew/bin/magick" }),
  });
  const sliceErrRes = await engineSliceErr.inspectInspiration({ ref: "lapa:ramp-finance", max_images: 2, slice_tall: true });
  expect(sliceErrRes.images).toHaveLength(0);
  const errNotesText = sliceErrRes.data.notes.join(" ");
  expect(errNotesText).toMatch(/Tall-page slicing unavailable \(magick failed \(corrupt image\)\)\./);
  expect(errNotesText).not.toMatch(/embedded single scaled image/i);
});

test("createInspiration shares bounded LRU imageCache across calls without re-invoking fetchImageImpl", async () => {
  const { fetchImpl } = makeFetchStub({
    "https://www.awwwards.com/websites/?text=fintech": { status: 200, body: AWWWARDS_SEARCH_HTML },
    "https://www.awwwards.com/sites/linear-co": {
      status: 200,
      body: `<html><head><title>Linear &amp; Co - Awwwards</title></head><body><img src="https://assets.awwwards.com/awards/media/cache/thumb_880_660/submissions/2025/02/linear.jpg" /></body></html>`,
    },
  });
  const imgStub = makeImageStub();
  const sharedCache = new Map([["non-embed-key", Promise.resolve({ note: "keep me" })]]);

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    imageCache: sharedCache,
    imageCacheMax: 4,
  });

  // 1) searchInspiration fetches and caches the image under embed:180000:<url>
  const r1 = await engine.searchInspiration({ query: "fintech", sources: ["awwwards"], limit: 1, include_images: true });
  expect(r1.images).toHaveLength(1);
  expect(imgStub.calls).toHaveLength(1);

  // 2) inspectInspiration for the same non-sliced image URL hits imageCache -> 0 additional fetchImageImpl calls!
  const r2 = await engine.inspectInspiration({ ref: "awwwards:linear-co", max_images: 1 });
  expect(r2.images).toHaveLength(1);
  expect(imgStub.calls).toHaveLength(1);

  // 3) clearCaches() clears embed:* entries while preserving unrelated keys (e.g. get_resource previews)
  engine.clearCaches();
  expect(sharedCache.has("non-embed-key")).toBe(true);
  await engine.inspectInspiration({ ref: "awwwards:linear-co", max_images: 1 });
  expect(imgStub.calls).toHaveLength(2);
});

test("searchCatalog caps ranked scan and fetchImageImpl uses MULTI_IMAGE_MAX_BYTES when no converter or slicer is active", async () => {
  // 1) searchCatalog stops early rather than reading image/description across thousands of ranked items
  let imageCalls = 0;
  let descCalls = 0;
  const fakeRanked = Array.from({ length: 2000 }, (_, i) => ({ d: i, score: 2000 - i }));
  const fakeItems = Array.from({ length: 2000 }, (_, i) => ({
    id: `gallery-${i % 40}/item-${i}`,
    parent: `gallery-${i % 40}`,
    name: `Fintech Item ${i}`,
    preview: true,
    url: `https://gallery-${i % 40}.example.com/item-${i}`,
    image: `https://cdn.example.com/shot-${i}.jpg`,
  }));
  const fakeSearch = {
    rank: () => ({ ranked: fakeRanked }),
    isItem: () => true,
    itemOf: (d) => fakeItems[d],
    entryOf: (d) => ({ id: fakeItems[d].parent, name: fakeItems[d].parent, domain: `${fakeItems[d].parent}.example.com` }),
    image: (item) => {
      imageCalls++;
      return item.image;
    },
    description: () => {
      descCalls++;
      return "Fintech layout";
    },
  };

  const catEngine = createInspiration({ getSearch: () => fakeSearch });
  const catRes = await catEngine.searchInspiration({ query: "fintech", sources: ["catalog"], limit: 4, include_images: false });
  expect(catRes.data.items).toHaveLength(4);
  expect(imageCalls).toBeLessThanOrEqual(60);
  expect(descCalls).toBeLessThanOrEqual(60);

  // 2) fetchImageImpl receives max=180_000 when converter=null (and 6_000_000 when converter is present)
  const { fetchImpl } = makeFetchStub({
    "https://www.awwwards.com/websites/?text=fintech": { status: 200, body: AWWWARDS_SEARCH_HTML },
    "https://www.awwwards.com/sites/linear-co": { status: 200, body: AWWWARDS_DETAIL_HTML },
  });
  const noConvStub = makeImageStub();
  const noConvEngine = createInspiration({
    fetchImpl,
    fetchImageImpl: noConvStub.fetchImageImpl,
    embedPreviewImpl: noConvStub.embedPreviewImpl,
    converter: null,
    slicer: null,
  });
  await noConvEngine.searchInspiration({ query: "fintech", sources: ["awwwards"], limit: 1, include_images: true });
  expect(noConvStub.calls[0].opts.max).toBe(180_000);

  await noConvEngine.inspectInspiration({ ref: "awwwards:linear-co", max_images: 1 });
  expect(noConvStub.calls[1].opts.max).toBe(180_000);

  const withConvStub = makeImageStub();
  const withConvEngine = createInspiration({
    fetchImpl,
    fetchImageImpl: withConvStub.fetchImageImpl,
    embedPreviewImpl: withConvStub.embedPreviewImpl,
    converter: { name: "sips", bin: "/usr/bin/sips" },
  });
  await withConvEngine.searchInspiration({ query: "fintech", sources: ["awwwards"], limit: 1, include_images: true });
  expect(withConvStub.calls[0].opts.max).toBe(6_000_000);
});

// ---------------------------------------------------------------- 19. QA polish regressions: content-hash dedupe, slicing fetch throw guard, no-slicer cache & tall-only note

test("inspectInspiration and searchInspiration deduplicate byte-identical embedded images across distinct URLs", async () => {
  const dupPayload = FAKE_JPEG("identical-hero-bytes", 2400);
  const distinctPayload = FAKE_JPEG("distinct-section-bytes", 2400);

  const awwDetailHtml = `<!doctype html><html><head><title>Vexel SaaS - Awwwards</title></head><body>
    <img src="https://assets.awwwards.com/awards/submissions/2025/07/a.png" alt="Hero" />
    <img src="https://assets.awwwards.com/awards/element/2025/07/b.png" alt="Duplicate upload" />
    <img src="https://assets.awwwards.com/awards/element/2025/07/c.png" alt="Distinct feature section" />
  </body></html>`;

  const layersSearchHtml = `<!doctype html><html><body><script>
  window.__remixContext = ${JSON.stringify({
    state: {
      loaderData: {
        "routes/search": {
          results: [
            { id: "dup-1", title: "Vexel Primary", imageUrl: "https://layers-r2.com/uploads/submissions/a.png" },
            { id: "dup-2", title: "Vexel Mirror", imageUrl: "https://layers-r2.com/uploads/element/b.png" },
            { id: "uniq-3", title: "Distinct Shot", imageUrl: "https://layers-r2.com/uploads/element/c.png" },
          ],
        },
      },
    },
  })};
  </script></body></html>`;

  const { fetchImpl } = makeFetchStub({
    "https://www.awwwards.com/sites/vexel-saas": { status: 200, body: awwDetailHtml },
    "https://layers.to/search?q=vexel": { status: 200, body: layersSearchHtml },
  });

  const makePayloadRes = (url, data) => ({ url, status: 200, type: "image/jpeg", bytes: data.length, data, cut: false });
  const imgStub = makeImageStub({
    "https://assets.awwwards.com/awards/submissions/2025/07/a.png": (u) => makePayloadRes(u, dupPayload),
    "https://assets.awwwards.com/awards/element/2025/07/b.png": (u) => makePayloadRes(u, dupPayload),
    "https://assets.awwwards.com/awards/element/2025/07/c.png": (u) => makePayloadRes(u, distinctPayload),
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/submissions/a.png": (u) => makePayloadRes(u, dupPayload),
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/element/b.png": (u) => makePayloadRes(u, dupPayload),
    "https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/uploads/element/c.png": (u) => makePayloadRes(u, distinctPayload),
  });

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
  });

  // 1) inspectInspiration with max_images: 2 skips byte-identical element/b.png and attaches submissions/a.png + element/c.png
  const insp = await engine.inspectInspiration({ ref: "awwwards:vexel-saas", max_images: 2 });
  expect(insp.images).toHaveLength(2);
  const inspDigests = new Set(insp.images.map((im) => createHash("sha256").update(im.data).digest("hex")));
  expect(inspDigests.size).toBe(2);
  expect(insp.data.images_meta.map((m) => m.url)).toEqual([
    "https://assets.awwwards.com/awards/submissions/2025/07/a.png",
    "https://assets.awwwards.com/awards/element/2025/07/c.png",
  ]);

  // 2) searchInspiration with limit: 2 skips byte-identical dup-2 (incrementing skipped_images) and pulls uniq-3
  const search = await engine.searchInspiration({ query: "vexel", sources: ["layers"], limit: 2, include_images: true });
  expect(search.images).toHaveLength(2);
  const searchDigests = new Set(search.images.map((im) => createHash("sha256").update(im.data).digest("hex")));
  expect(searchDigests.size).toBe(2);
  expect(search.data.items.map((it) => it.ref)).toEqual(["layers:dup-1", "layers:uniq-3"]);
  expect(search.data.skipped_images).toBe(1);
});

test("inspectInspiration catches unexpected fetchImageImpl throws in the slicing branch and still embeds subsequent candidates", async () => {
  const { fetchImpl } = makeFetchStub({
    "https://onepagelove.com/mercury-banking": { status: 200, body: OPL_DETAIL_HTML },
  });

  let thrownForDesktop = false;
  const imgStub = makeImageStub({
    "https://assets.onepagelove.com/cdn-cgi/image/width=1280,fit=scale-down,format=jpg,quality=85/wp-content/uploads/2025/01/opl-master-mercury.jpg": () => {
      thrownForDesktop = true;
      throw new TypeError("Invalid redirect URL");
    },
  });

  const engine = createInspiration({
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl: async () => ({ sliced: false, width: 1200, height: 1400 }),
    getSlicer: () => ({ name: "magick", bin: "/opt/homebrew/bin/magick" }),
  });

  const res = await engine.inspectInspiration({ ref: "onepagelove:mercury-banking", max_images: 3, slice_tall: true });
  expect(thrownForDesktop).toBe(true);
  expect(res.images).toHaveLength(1);
  expect(res.data.images_meta[0].url).toBe(
    "https://assets.onepagelove.com/cdn-cgi/image/width=560,fit=scale-down,format=jpg,quality=85/wp-content/uploads/2025/01/opl-screenshot-mercury-mobile.jpg",
  );
  expect(res.data.notes.join(" ")).toMatch(/Invalid redirect URL/);
});

test("inspectInspiration with getSlicer -> null uses imageCache without false warnings on catalog items, while warning cleanly on known-tall sources", async () => {
  const entries = [
    { id: "landing-gallery", name: "Landing Gallery", url: "https://landing.gallery", domain: "landing.gallery", kind: "site", categories: ["inspiration"], desc: "Landing pages" },
  ];
  const items = [
    { id: "landing-gallery/acme", parent: "landing-gallery", name: "Acme SaaS", access: "page", granularity: "example", from: "sitemap", url: "https://landing.gallery/sites/acme", image: "https://imagedelivery.net/abc/acme-normal/width=1024,fit=scale-down" },
  ];
  const S = createSearch(entries, buildIndex(entries, items));

  const { fetchImpl } = makeFetchStub({
    "https://landing.gallery/sites/acme": {
      status: 200,
      body: `<html><head><title>Acme SaaS</title></head><body><img src="https://imagedelivery.net/abc/acme-normal/width=1024,fit=scale-down" /></body></html>`,
    },
    "https://onepagelove.com/linear-app": { status: 200, body: OPL_DETAIL_HTML },
    "https://layers.to/layers/lyr-102": { status: 200, body: LAYERS_DETAIL_SINGLE_WITH_GROUP_HTML },
  });

  const imgStub = makeImageStub();
  const sharedCache = new Map();
  let slicerCalls = 0;

  const engine = createInspiration({
    getSearch: () => S,
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl: async () => {
      slicerCalls++;
      return { sliced: false, reason: "unexpected call" };
    },
    getSlicer: () => null,
    imageCache: sharedCache,
  });

  // 1) Normal-aspect catalog item: NO slicing warning, sliceImageImpl never called, and imageCache avoids re-fetching
  const cat1 = await engine.inspectInspiration({ ref: "catalog:landing-gallery/acme", max_images: 4, slice_tall: true });
  expect(cat1.images).toHaveLength(1);
  expect(cat1.data.notes.join(" ")).not.toMatch(/slicing unavailable/i);
  expect(slicerCalls).toBe(0);
  expect(imgStub.calls).toHaveLength(1);
  expect(sharedCache.has("embed:180000:https://imagedelivery.net/abc/acme-normal/width=1024,fit=scale-down")).toBe(true);

  // Second inspection after clearing detailCache (still keeping sharedCache via a new engine) hits imageCache cleanly
  const engine2 = createInspiration({
    getSearch: () => S,
    fetchImpl,
    fetchImageImpl: imgStub.fetchImageImpl,
    embedPreviewImpl: imgStub.embedPreviewImpl,
    sliceImageImpl: async () => {
      slicerCalls++;
      return { sliced: false, reason: "unexpected call" };
    },
    getSlicer: () => null,
    imageCache: sharedCache,
  });
  const cat2 = await engine2.inspectInspiration({ ref: "catalog:landing-gallery/acme", max_images: 4, slice_tall: true });
  expect(cat2.images).toHaveLength(1);
  expect(cat2.data.notes.join(" ")).not.toMatch(/slicing unavailable/i);
  expect(imgStub.calls).toHaveLength(1); // 0 additional fetchImageImpl calls — served from imageCache!

  // 2) Known full-page source (One Page Love): warns once for desktop full-page, not for mobile, never calls sliceImageImpl
  const opl = await engine.inspectInspiration({ ref: "onepagelove:linear-app", max_images: 4, slice_tall: true });
  expect(opl.images).toHaveLength(2);
  expect(slicerCalls).toBe(0);
  const oplSlicingNotes = opl.data.notes.filter((n) => /Tall-page slicing unavailable/i.test(n));
  expect(oplSlicingNotes).toHaveLength(1);
  expect(oplSlicingNotes[0]).toMatch(/no magick slicer available/i);

  // 3) Known tall dimensions (Layers 1440×4200, ratio > 2.0): warns cleanly without calling sliceImageImpl
  const tall = await engine.inspectInspiration({ ref: "layers:lyr-102", max_images: 2, slice_tall: true });
  expect(tall.images).toHaveLength(2);
  expect(slicerCalls).toBe(0);
  expect(tall.data.notes.join(" ")).toMatch(/Tall-page slicing unavailable \(no magick slicer available\); embedded single scaled image\./);
});

test("100x inspiration hardening: noise URL filters, <picture> dedupe, Awwwards/OPL related stripping, and Lapa hyphen matching", () => {
  // Generated OG cards, concatenated broken URLs & social badges blocked; real UI component screenshots allowed
  expect(isNoiseImageUrl("https://api.placid.app/u/abc123?title=foo")).toBe(true);
  expect(isNoiseImageUrl("https://example.com/opengraph-image.png")).toBe(true);
  expect(isNoiseImageUrl("https://example.com/og/component/card.png")).toBe(true);
  expect(isNoiseImageUrl("https://cdn.example.com/logo-cloud-preview.png")).toBe(false);
  expect(isNoiseImageUrl("https://cdn.example.com/icon-grid-demo.png")).toBe(false);
  expect(isNoiseImageUrl("https://cdn.example.com/default/hero-shot.png")).toBe(false);
  expect(isNoiseImageUrl("https://assets.awwwards.com/awards/default/thumb.png")).toBe(true);

  // <picture> emits a single image unit (highest-res source) instead of duplicating 2-3x
  const picHtml = `<html><body><main><picture>
    <source srcset="https://cdn.example.com/shot-800.webp 800w, https://cdn.example.com/shot-1600.webp 1600w" type="image/webp">
    <img src="https://cdn.example.com/shot-1200.jpg" alt="Hero preview">
  </picture></main></body></html>`;
  const extracted = extractMainPageImages(picHtml, "https://example.com/item");
  expect(extracted).toHaveLength(1);
  expect(extracted[0]).toBe("https://cdn.example.com/shot-1600.webp");

  // Lapa hyphenated multi-word queries match cleanly
  expect(matchLapaCategory("e-commerce landing page")).toBe("ecommerce");
  expect(matchLapaCategory("web-app saas")).toBe("saas");
});
