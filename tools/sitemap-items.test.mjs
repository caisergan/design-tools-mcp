#!/usr/bin/env bun
// Offline unit tests for tools/sitemap-items.mjs trailing-slash preservation and deduping.
import { test, expect } from "bun:test";
import { sitemapScan, sitemapUrl } from "./sitemap-items.mjs";

const ov = { assetDomains: new Set(), components: {} };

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
  const scan = sitemapScan("preline.co", { id: "preline-co" }, { overrides: ov, taken, pattern, sitemap, filters });
  expect(scan.items.map((i) => [i.id, i.url, i.elements])).toEqual([
    ["preline-co/application-pages", "https://preline.co/blocks/application-pages/", []],
    ["preline-co/hero-sections", "https://preline.co/blocks/marketing/hero-sections/", ["hero"]],
    ["preline-co/no-slash-item", "https://preline.co/blocks/no-slash-item", []],
  ]);
});
