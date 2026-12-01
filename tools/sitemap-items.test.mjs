#!/usr/bin/env bun
// Sitemap adapter unit + corpus tests: trailing-slash preservation (Brief 32 #7) and page-meta compatibility.
import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import {
  TRAILING_SLASH_HOSTS,
  keepTrailingSlash,
  normalizeSitemapUrl,
  sitemapUrl,
  validatePattern,
  sitemapScan,
  loadFilters,
  loadPattern,
  loadSitemap,
  sitemapFile,
} from "./sitemap-items.mjs";
import { loadPageMeta } from "./page-info.mjs";

const NO_TAGS = { assetDomains: new Set(), components: {} };
const S = (loc) => ({ loc });

test("sitemapUrl preserves trailing slashes on non-root paths while stripping tracking params and hashes", () => {
  expect(sitemapUrl("https://preline.co/blocks/application-pages/")).toBe("https://preline.co/blocks/application-pages/");
  expect(sitemapUrl("https://preline.co/blocks/application-pages/?utm_source=x#top")).toBe("https://preline.co/blocks/application-pages/");
  expect(sitemapUrl("https://preline.co/blocks/application-pages/?tab=1")).toBe("https://preline.co/blocks/application-pages/?tab=1");
  expect(sitemapUrl("https://preline.co/blocks/application-pages")).toBe("https://preline.co/blocks/application-pages");
  expect(sitemapUrl("https://preline.co/")).toBe("https://preline.co");
});

test("sitemapScan preserves sitemap <loc> trailing slashes (preline.co) while deduping and matching filters via normalizeUrl/urlKeyOf", () => {
  const pattern = {
    match: ["/blocks/{name}", "/blocks/marketing/{name}"],
    granularity: "page",
    access: "page",
    status: "auto",
  };
  const sitemap = {
    urls: [
      { loc: "https://preline.co/blocks/application-pages/" },
      { loc: "https://preline.co/blocks/application-pages" }, // duplicate of the above
      { loc: "https://preline.co/blocks/marketing/hero-sections/" },
      { loc: "https://preline.co/blocks/no-slash-item" },
    ],
  };
  const taken = new Map([
    ["preline-co/existing", { id: "preline-co/existing", url: "https://preline.co/blocks/taken-item" }],
  ]);
  sitemap.urls.push({ loc: "https://preline.co/blocks/taken-item/" });
  const filters = {
    variants: {},
    elements: { hero: ["https://preline.co/blocks/marketing/hero-sections"] },
    urls: [],
  };
  const scan = sitemapScan("preline.co", { id: "preline-co" }, { overrides: NO_TAGS, taken, pattern, sitemap, filters });
  expect(scan.items.map((i) => [i.id, i.url, i.elements])).toEqual([
    ["preline-co/application-pages", "https://preline.co/blocks/application-pages/", []],
    ["preline-co/hero-sections", "https://preline.co/blocks/marketing/hero-sections/", ["hero"]],
    ["preline-co/no-slash-item", "https://preline.co/blocks/no-slash-item", []],
  ]);
});

test("keepTrailingSlash: preline.co defaults true; other hosts default false; pattern.trailing_slash overrides both", () => {
  expect(TRAILING_SLASH_HOSTS.has("preline.co")).toBe(true);
  expect(keepTrailingSlash("preline.co", { match: "/blocks/{name}" })).toBe(true);
  expect(keepTrailingSlash("www.preline.co", { match: "/blocks/{name}" })).toBe(true);
  expect(keepTrailingSlash("preline.co", { match: "/blocks/{name}", trailing_slash: false })).toBe(false);
  expect(keepTrailingSlash("daisyui.com", { match: "/components/{name}" })).toBe(false);
  expect(keepTrailingSlash("daisyui.com", { match: "/components/{name}", trailing_slash: true })).toBe(true);
  expect(keepTrailingSlash("redirect.dev", { match: "/blocks/{name}", source_domain: "preline.co" })).toBe(true);
});

test("normalizeSitemapUrl: preserves trailing slash only on non-root paths when keepSlash is true, still drops tracking/hash", () => {
  expect(normalizeSitemapUrl("https://preline.co/blocks/application-pages/", { keepSlash: true })).toBe(
    "https://preline.co/blocks/application-pages/",
  );
  expect(normalizeSitemapUrl("https://PRELINE.CO/blocks/application-pages/?utm_source=x#top", { keepSlash: true })).toBe(
    "https://preline.co/blocks/application-pages/",
  );
  expect(normalizeSitemapUrl("https://preline.co/blocks/application-pages/?tab=2&utm_campaign=y", { keepSlash: true })).toBe(
    "https://preline.co/blocks/application-pages/?tab=2",
  );
  // Does not invent a trailing slash when the source URL lacked one, and leaves root URLs unchanged
  expect(normalizeSitemapUrl("https://preline.co/blocks/application-pages", { keepSlash: true })).toBe(
    "https://preline.co/blocks/application-pages",
  );
  expect(normalizeSitemapUrl("https://preline.co/", { keepSlash: true })).toBe("https://preline.co");
  // Default (keepSlash: false) matches normalizeUrl
  expect(normalizeSitemapUrl("https://daisyui.com/components/button/")).toBe("https://daisyui.com/components/button");
});

test("validatePattern accepts boolean trailing_slash and rejects non-booleans", () => {
  expect(() => validatePattern({ match: "/blocks/{name}", trailing_slash: true, status: "hand" }, "preline.co")).not.toThrow();
  expect(() => validatePattern({ match: "/blocks/{name}", trailing_slash: false, status: "hand" }, "preline.co")).not.toThrow();
  expect(() => validatePattern({ match: "/blocks/{name}", trailing_slash: "yes", status: "hand" }, "preline.co")).toThrow(/trailing_slash/);
});

test("sitemapScan preserves trailing slash for preline.co and trailing_slash: true while keeping ids, dedupe and filter matching intact", () => {
  const pattern = { match: ["/blocks/{name}", "/blocks/marketing/{name}"], status: "auto" };
  const taken = new Map([
    ["preline-co/existing-by-url", { id: "preline-co/existing-by-url", url: "https://preline.co/blocks/taken-page" }],
    ["preline-co/hero-sections", { id: "preline-co/hero-sections", from: "registry", name: "Hero Sections" }],
  ]);
  const filters = {
    variants: {},
    elements: { hero: ["https://preline.co/blocks/application-pages"] }, // slash-less filter key still tags trailing-slash item
    urls: [],
  };
  const r = sitemapScan("preline.co", { id: "preline-co" }, {
    overrides: NO_TAGS,
    taken,
    pattern,
    filters,
    sitemap: {
      urls: [
        S("https://preline.co/blocks/application-pages"),
        S("https://preline.co/blocks/application-pages/"), // duplicate with slash upgrades candidate without emitting 2 items
        S("https://preline.co/blocks/taken-page/"), // deduped against slash-less taken url
        S("https://preline.co/blocks/marketing/hero-sections/"), // attaches trailing-slash url to url-less registry twin
      ],
    },
  });
  expect(r.items.map((i) => [i.id, i.url, i.elements])).toEqual([
    ["preline-co/application-pages", "https://preline.co/blocks/application-pages/", ["hero"]],
  ]);
  expect(taken.get("preline-co/hero-sections").url).toBe("https://preline.co/blocks/marketing/hero-sections/");
  expect(r.urls_attached).toBe(1);
  expect(r.skipped).toBe(2);

  // Ordinary site strips trailing slash by default (preserves slash-less page-meta.json key matching)
  const normal = sitemapScan("example.dev", { id: "ex" }, {
    overrides: NO_TAGS,
    taken: new Map(),
    pattern: { match: "/blocks/{name}", status: "hand" },
    sitemap: { urls: [S("https://example.dev/blocks/hero/")] },
  });
  expect(normal.items[0].url).toBe("https://example.dev/blocks/hero");

  // Explicit pattern.trailing_slash: true works in both sitemapScan and loadFilters (HTML & rendered)
  const optIn = { match: "/blocks/{name}", urls_from: ["/"], trailing_slash: true, status: "hand" };
  const htmlFilters = loadFilters("example.dev", optIn, {
    exists: (p) => p.endsWith("urls-1.html"),
    readFile: () => `<a href="/blocks/hero">h</a><a href="/blocks/hero/">h2</a><a href="/blocks/pricing/">p</a>`,
  });
  expect(htmlFilters.urls).toEqual(["https://example.dev/blocks/hero/", "https://example.dev/blocks/pricing/"]);
  const scanned = sitemapScan("example.dev", { id: "ex" }, { overrides: NO_TAGS, taken: new Map(), pattern: optIn, filters: htmlFilters });
  expect(scanned.items.map((i) => i.url)).toEqual(["https://example.dev/blocks/hero/", "https://example.dev/blocks/pricing/"]);

  const renderedFilters = loadFilters("example.dev", { ...optIn, render: true }, {
    exists: (p) => p.endsWith("rendered-urls-1.json"),
    readFile: () => JSON.stringify({ links: ["https://example.dev/blocks/cta/"], anchors: [] }),
  });
  expect(renderedFilters.urls).toEqual(["https://example.dev/blocks/cta/"]);
});

test("corpus sanity: preline.co keeps trailing slash on all 171 items while page-meta sites stay compatible", () => {
  if (!existsSync(sitemapFile("preline.co"))) return;
  const pat = loadPattern("preline.co");
  const sm = loadSitemap("preline.co", { pattern: pat });
  const r = sitemapScan("preline.co", { id: "preline-co" }, { overrides: NO_TAGS, taken: new Map(), pattern: pat, sitemap: sm });
  expect(r.items).toHaveLength(171);
  expect(r.items.every((i) => i.url.endsWith("/"))).toBe(true);
  expect(r.items.find((i) => i.id === "preline-co/application-pages")?.url).toBe("https://preline.co/blocks/application-pages/");

  // Existing trailing-slash sitemap sites whose page-meta.json caches 200 OK under slash-less keys keep matching page-meta
  for (const domain of ["daisyui.com", "hyperui.dev"]) {
    if (!existsSync(sitemapFile(domain))) continue;
    const p = loadPattern(domain);
    const s = loadSitemap(domain, { pattern: p });
    const res = sitemapScan(domain, { id: domain.replace(/\./g, "-") }, { overrides: NO_TAGS, taken: new Map(), pattern: p, sitemap: s });
    const pm = loadPageMeta(domain);
    const hits = res.items.filter((i) => pm[i.url]?.status === 200).length;
    expect(hits).toBeGreaterThan(50);
  }
});
