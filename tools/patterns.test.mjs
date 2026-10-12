#!/usr/bin/env bun
// Pattern layer (MCP-PLAN 6.2): template matching, the sitemap adapter, filter pages and the guesser. No network:
// sitemaps, HTML and `taken` maps are passed in.
import { test, expect } from "bun:test";
import { compilePattern, extractAnchors, filterFile, filterJobs, hrefs, humanise, loadFilters, loadSitemap, matchUrl, renderFile, sitemapItems, sitemapScan, validatePattern } from "./sitemap-items.mjs";
import { WallError, fetchDomains, fetchFilterJob, growScript, linkGroups, nextPageUrl, pageUrl, parseDomainList, parseEvalResult, parsePages, readStashed, renderPage, renderSession, renderedWall, robotsAllowed, suggest, wallFile } from "./patterns.mjs";

const ov = { assetDomains: new Set(), components: {} };
const S = (loc, lastmod) => ({ loc, ...(lastmod ? { lastmod } : {}) });
const scan = (domain, id, opts) => sitemapScan(domain, { id }, { overrides: ov, taken: new Map(), ...opts });
const match = (pattern, url) => matchUrl(url, compilePattern(pattern, { taxonomy: undefined }));
const caps = (m) => (m ? m.captures.map(({ kind, raw, id }) => ({ kind, raw, ...(id ? { id } : {}) })) : null);

// ---------------------------------------------------------------- templates

test("navbar.gallery: /navbar/{name}, a fixed element and a trailing slash/query ignored", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", granularity: "example", status: "hand" };
  expect(caps(match(pattern, "https://navbar.gallery/navbar/stripe/"))).toEqual([{ kind: "name", raw: "stripe" }]);
  expect(match(pattern, "https://navbar.gallery/navbar/stripe?utm_source=x")?.captures[0].raw).toBe("stripe");
  expect(match(pattern, "https://navbar.gallery/navbar/a/b")).toBeNull(); // one template segment ↔ one path segment
  expect(match(pattern, "https://navbar.gallery/browse/stripe")).toBeNull();
});

test("sectionmaster: {element} never reads an element out of a company name", () => {
  const c = compilePattern({ match: "/sections/{name}-{element}-{n}", status: "hand" });
  const m = matchUrl("https://sectionmaster.com/sections/navattic-com-hero-1", c);
  expect(caps(m)).toEqual([
    { kind: "name", raw: "navattic-com" },
    { kind: "element", raw: "hero", id: "hero" },
    { kind: "n", raw: "1" },
  ]);
  const r = scan("sectionmaster.com", "sm", {
    pattern: { match: "/sections/{name}-{element}-{n}", status: "hand" },
    sitemap: { urls: [S("https://sectionmaster.com/sections/navattic-com-hero-1")] },
  });
  expect(r.items[0].elements).toEqual(["hero"]);
  expect(r.items[0].id).toBe("sm/navattic-com-hero-1");
  expect(r.items[0].name).toBe("Navattic Com Hero 1");
});

test("daisyui: /components/{element}/ matches ids and aliases, and slugs the element segment", () => {
  const pattern = { match: "/components/{element}", status: "hand" };
  expect(caps(match(pattern, "https://daisyui.com/components/navbar/"))).toEqual([{ kind: "element", raw: "navbar", id: "navbar" }]);
  expect(match(pattern, "https://daisyui.com/components/button-group/")?.captures[0].id).toBe("button");
  expect(match(pattern, "https://daisyui.com/components/not-a-thing/")).toBeNull();
  const r = scan("daisyui.com", "daisy", { pattern, sitemap: { urls: [S("https://daisyui.com/components/button-group/")] } });
  expect(r.items[0].id).toBe("daisy/button-group");
  expect(r.items[0].name).toBe("Button Group");
});

test("{author} widens the id and the display name", () => {
  const pattern = { match: "/components/{author}/{name}", status: "hand" };
  const r = scan("x.dev", "x", { pattern, sitemap: { urls: [S("https://x.dev/components/jane-doe/hero-split")] } });
  expect(r.items[0].id).toBe("x/jane-doe-hero-split");
  expect(r.items[0].name).toBe("Jane Doe Hero Split");
});

test("humanise", () => {
  expect(humanise("mega-menu-acme")).toBe("Mega Menu Acme");
  expect(humanise("404")).toBe("404");
});

test("exclude drops matching urls", () => {
  const pattern = { match: ["/components/{name}", "/blocks/{name}"], exclude: ["/components/{name}/api"], status: "hand" };
  expect(match(pattern, "https://x.dev/blocks/hero")?.captures[0].raw).toBe("hero");
  expect(match(pattern, "https://x.dev/components/card/api")).toBeNull();
  const r = scan("x.dev", "x", { pattern, sitemap: { urls: [S("https://x.dev/components/card"), S("https://x.dev/components/card/api")] } });
  expect(r.items.map((i) => i.id)).toEqual(["x/card"]);
});

// ---------------------------------------------------------------- validation

test("variants_from is validated against the pattern's element", () => {
  expect(() => validatePattern({ match: "/navbar/{name}", element: "navbar", variants_from: { "mega-menu": "/mega-menu" }, status: "hand" }, "a.com")).not.toThrow();
  expect(() => validatePattern({ match: "/navbar/{name}", element: "navbar", variants_from: { accordion: "/a" }, status: "hand" }, "a.com")).toThrow(/not a variant of navbar/);
  expect(() => validatePattern({ match: "/hero/{name}", variants_from: { nope: "/n" }, status: "hand" }, "a.com")).toThrow(/not a variant id/);
  // an alias key is not a variant either
  expect(() => validatePattern({ match: "/navbar/{name}", element: "navbar", variants_from: { "mega menu": "/m" }, status: "hand" }, "a.com")).toThrow(/not a variant of navbar/);
});

test("a broken pattern file throws with its name", () => {
  expect(() => validatePattern({ match: "/components/{slug}", status: "hand" }, "a.com")).toThrow(/a\.com.*unknown placeholder/);
  expect(() => validatePattern({ match: "components/{name}", status: "hand" }, "a.com")).toThrow(/"\/"-path/);
  expect(() => validatePattern({ match: "/components/{name}", granularity: "thing", status: "hand" }, "a.com")).toThrow(/granularity/);
  expect(() => validatePattern({ match: "/components/{name}", element: "not-an-element", status: "hand" }, "a.com")).toThrow(/not a taxonomy element/);
  expect(() => validatePattern({ match: "/components/{name}", status: "auto-ish" }, "a.com")).toThrow(/status/);
  expect(() => validatePattern({ skip: "no component pages", status: "hand" }, "a.com")).not.toThrow();
});

// ---------------------------------------------------------------- adapter

test("dedupe: registry and llms items win by id and by url", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", status: "hand" };
  const taken = new Map();
  taken.set("ng/taken-by-url", { id: "ng/taken-by-url", url: "https://navbar.gallery/navbar/shared" });
  taken.set("ng/stripe", { id: "ng/stripe", from: "registry", name: "Stripe" });
  const r = scan("navbar.gallery", "ng", {
    pattern,
    taken,
    sitemap: { urls: [S("https://navbar.gallery/navbar/shared/"), S("https://navbar.gallery/navbar/stripe"), S("https://navbar.gallery/navbar/fresh")] },
  });
  expect(r.items.map((i) => i.id)).toEqual(["ng/fresh"]);
  expect(r.skipped).toBe(2);
  expect(taken.has("ng/fresh")).toBe(true); // our items join `taken` for the next adapter
});

test("a taken registry item with no url takes the page url; other taken items are untouched", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", status: "hand" };
  const taken = new Map();
  taken.set("ng/stripe", { id: "ng/stripe", from: "registry", name: "Stripe", access: "gated", granularity: "variant" });
  taken.set("ng/kept", { id: "ng/kept", from: "registry", name: "Kept", url: "https://docs.dev/kept" });
  taken.set("ng/docs", { id: "ng/docs", from: "llms", name: "Docs", access: "page" });
  const r = scan("navbar.gallery", "ng", {
    pattern,
    taken,
    sitemap: {
      urls: [
        S("https://navbar.gallery/navbar/stripe"),
        S("https://navbar.gallery/navbar/kept"),
        S("https://navbar.gallery/navbar/docs"),
        S("https://navbar.gallery/navbar/fresh"),
      ],
    },
  });
  expect(r.items.map((i) => i.id)).toEqual(["ng/fresh"]); // attached pages stay registry items, not sitemap items
  expect(taken.get("ng/stripe")).toMatchObject({
    url: "https://navbar.gallery/navbar/stripe",
    name: "Stripe", // name, element and access of the registry item never change
    access: "gated",
  });
  expect(taken.get("ng/kept").url).toBe("https://docs.dev/kept"); // an item that already has a url keeps it
  expect(taken.get("ng/docs").url).toBeUndefined(); // a taken non-registry item is untouched
  expect(r.urls_attached).toBe(1);
  expect(r.skipped).toBe(3);
  // the attached page is consumed: the same page (www copy) cannot attach a second url
  const again = scan("navbar.gallery", "ng", {
    pattern,
    taken,
    sitemap: { urls: [S("https://www.navbar.gallery/navbar/stripe")] },
  });
  expect(again.urls_attached).toBe(0);
  expect(again.skipped).toBe(1);
});

test("a registry item takes its page even when an llms docs page under another id already links it", () => {
  const pattern = { match: "/docs/components/{author}/{name}", status: "hand", attach_only: true };
  const taken = new Map();
  taken.set("pd/takumi-alert", { id: "pd/takumi-alert", from: "registry", name: "Alert" });
  taken.set("pd/alert", { id: "pd/alert", from: "llms", name: "Alert", url: "https://pdfcn.dev/docs/components/takumi/alert" });
  const r = scan("pdfcn.dev", "pd", { pattern, taken, sitemap: { urls: [S("https://pdfcn.dev/docs/components/takumi/alert")] } });
  expect(r.urls_attached).toBe(1);
  expect(taken.get("pd/takumi-alert").url).toBe("https://pdfcn.dev/docs/components/takumi/alert");
});

test("loose_ids: a kebab page fills the url-less registry item whose id differs only in punctuation", () => {
  const pattern = { match: "/animations/{name}", status: "hand", attach_only: true, loose_ids: true };
  const taken = new Map();
  taken.set("rb/animatedcontent", { id: "rb/animatedcontent", parent: "rb", from: "registry", name: "AnimatedContent" });
  taken.set("rb/split-text", { id: "rb/split-text", parent: "rb", from: "registry", name: "Split" }); // two items share
  taken.set("rb/splittext", { id: "rb/splittext", parent: "rb", from: "registry", name: "SplitText" }); //   one loose key
  taken.set("rb/magnet", { id: "rb/magnet", parent: "rb", from: "llms", name: "Magnet" }); // not a registry item
  taken.set("rb/blobcursor", { id: "rb/blobcursor", parent: "rb", from: "registry", name: "BlobCursor" });
  taken.set("rb/blob-cursor", { id: "rb/blob-cursor", parent: "rb", from: "llms", name: "Blob Cursor", url: "https://reactbits.dev/llms/blob-cursor.md" }); // its docs page item
  const r = scan("reactbits.dev", "rb", {
    pattern,
    taken,
    sitemap: { urls: [S("https://reactbits.dev/animations/animated-content"), S("https://reactbits.dev/animations/spl-it-text"), S("https://reactbits.dev/animations/mag-net"), S("https://reactbits.dev/animations/blob-cursor")] },
  });
  expect(taken.get("rb/animatedcontent").url).toBe("https://reactbits.dev/animations/animated-content");
  expect(taken.get("rb/splittext").url).toBeUndefined(); // ambiguous key (split-text, splittext) fills neither
  expect(taken.get("rb/split-text").url).toBeUndefined();
  expect(taken.get("rb/magnet").url).toBeUndefined();
  expect(taken.get("rb/blobcursor").url).toBe("https://reactbits.dev/animations/blob-cursor"); // past its llms page item
  expect(r.urls_attached).toBe(2);
  expect(r.items).toEqual([]);
  expect(() => validatePattern({ match: "/x/{name}", loose_ids: 1, status: "hand" }, "a.com")).toThrow(/loose_ids/);
});

test("attach_only: pages fill registry urls and make no items", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", status: "hand", attach_only: true };
  const taken = new Map();
  taken.set("ng/stripe", { id: "ng/stripe", from: "registry", name: "Stripe" });
  const r = scan("navbar.gallery", "ng", {
    pattern,
    taken,
    sitemap: { urls: [S("https://navbar.gallery/navbar/stripe"), S("https://navbar.gallery/navbar/fresh")] },
    filters: { variants: {}, elements: {}, urls: [], anchors: [{ url: "https://navbar.gallery/", id: "hero", text: "Hero" }] },
  });
  expect(r.items).toEqual([]);
  expect(taken.get("ng/stripe").url).toBe("https://navbar.gallery/navbar/stripe");
  expect(r.urls_attached).toBe(1);
  expect(r.skipped).toBe(2);
  expect(r.anchors).toBe(0);
  expect(() => validatePattern({ match: "/x/{name}", attach_only: "yes", status: "hand" }, "a.com")).toThrow(/attach_only/);
});

test("ids and names come from the whole captured segment, never from sitemap order", () => {
  const pattern = { match: "/sections/{name}-{element}-{n}", granularity: "example", status: "hand" };
  const urls = [
    "https://sectionmaster.com/sections/rig-ai-hero-1",
    "https://sectionmaster.com/sections/rig-ai-hero-2",
    "https://sectionmaster.com/sections/wist-chat-hero-1",
  ];
  const a = scan("sectionmaster.com", "sm", { pattern, sitemap: { urls: urls.map((u) => S(u)) } });
  expect(a.items.map((i) => [i.id, i.name, i.elements])).toEqual([
    ["sm/rig-ai-hero-1", "Rig Ai Hero 1", ["hero"]],
    ["sm/rig-ai-hero-2", "Rig Ai Hero 2", ["hero"]],
    ["sm/wist-chat-hero-1", "Wist Chat Hero 1", ["hero"]], // chat is the company, not a second element
  ]);
  const b = scan("sectionmaster.com", "sm", { pattern, sitemap: { urls: [...urls].reverse().map((u) => S(u)) } });
  expect(b.items.map((i) => [i.id, i.name]).sort()).toEqual(a.items.map((i) => [i.id, i.name]).sort());
});

test("the same page listed twice becomes one item", () => {
  const pattern = { match: "/sections/{name}-{element}-{n}", status: "hand" };
  const r = scan("sm.dev", "sm", {
    pattern,
    sitemap: { urls: [S("https://sm.dev/sections/acme-cta-1"), S("https://sm.dev/sections/acme-cta-1/"), S("https://sm.dev/sections/acme-cta-2")] },
  });
  expect(r.items.map((i) => i.id)).toEqual(["sm/acme-cta-1", "sm/acme-cta-2"]);
});

test("www and non-www are the same page for dedupe and filter tagging", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", variants_from: { sticky: "/type/sticky" }, status: "hand" };
  const taken = new Map();
  taken.set("ng/x", { id: "ng/x", url: "https://navbar.gallery/navbar/www-page" });
  const filters = { variants: { sticky: ["https://www.navbar.gallery/navbar/sticky-one"] }, elements: {}, urls: [] };
  const r = scan("navbar.gallery", "ng", {
    pattern,
    taken,
    filters,
    sitemap: { urls: [S("https://www.navbar.gallery/navbar/www-page"), S("https://www.navbar.gallery/navbar/sticky-one")] },
  });
  expect(r.items.map((i) => [i.id, i.variants.navbar || []])).toEqual([["ng/sticky-one", ["sticky"]]]);
  expect(r.skipped).toBe(1);
});

test("auto patterns mark their items", () => {
  const r = scan("x.dev", "x", { pattern: { match: "/components/{name}", status: "auto" }, sitemap: { urls: [S("https://x.dev/components/navbar-mega")] } });
  expect(r.items[0].auto).toBe(true);
  expect(r.items[0].elements).toEqual(["navbar"]); // tagItem on the name when no element is fixed or captured
  expect(r.items[0].variants).toEqual({ navbar: ["mega-menu"] });
  const hand = scan("x.dev", "x", { pattern: { match: "/components/{name}", status: "hand" }, sitemap: { urls: [S("https://x.dev/components/navbar-mega")] } });
  expect(hand.items[0].auto).toBeUndefined();
});

test("the display name keeps the {name} capture, position decides the rest", () => {
  // a {*} before the name segment only groups the page — the path already says it
  const animista = scan("animista.net", "a", {
    pattern: { match: "/play/text/{*}/{name}", granularity: "example", status: "hand" },
    sitemap: { urls: [S("https://animista.net/play/text/bounce-in/bounce-in-fwd")] },
  });
  expect(animista.items.map((i) => [i.id, i.name])).toEqual([["a/bounce-in-fwd-bounce-in", "Bounce In Fwd"]]);

  // an {element} in a segment of its own becomes the label instead of a repeated word
  const dy = scan("dycomps.oimmi.com", "d", {
    pattern: { match: "/templates/{*}/{element}/{name}", status: "hand" },
    sitemap: { urls: [S("https://dycomps.oimmi.com/templates/c-blocks/contact/contact2")] },
  });
  expect(dy.items.map((i) => [i.id, i.name, i.elements])).toEqual([["d/contact2-c-blocks-contact", "Contact2 — Contact", ["contact"]]]);

  // {author} prefixes the name; a {*} after the name — or on the leaf — qualifies it
  const ta = scan("tailark.com", "t", {
    pattern: { match: ["/pages/{author}/{*}/{name}", "/pages/{author}/{*}/{name}/{*}"], status: "hand" },
    sitemap: {
      urls: [S("https://tailark.com/pages/quartz/dark/landing"), S("https://tailark.com/pages/quartz/grid-1/customer-story/one")],
    },
  });
  expect(ta.items.map((i) => [i.id, i.name])).toEqual([
    ["t/quartz-landing-dark", "Quartz Landing"],
    ["t/quartz-customer-story-grid-1-one", "Quartz Customer Story One"],
  ]);

  // a {*} / {n} after the name segment stays visible: it is what tells two items of one element apart
  const gov = scan("design-system.service.gov.uk", "g", {
    pattern: { match: "/components/{element}/{*}", status: "hand" },
    sitemap: { urls: [S("https://design-system.service.gov.uk/components/accordion/history")] },
  });
  expect(gov.items.map((i) => [i.id, i.name, i.elements])).toEqual([["g/accordion-history", "Accordion History", ["accordion"]]]);
  const kit = scan("originkit.dev", "k", {
    pattern: { match: "/components/{name}/{n}", status: "hand" },
    sitemap: { urls: [S("https://www.originkit.dev/components/accretion-disc/02")] },
  });
  expect(kit.items.map((i) => [i.id, i.name])).toEqual([["k/accretion-disc-02", "Accretion Disc 02"]]);

  // captures of the name's own segment all stay in the name
  const sm = scan("sectionmaster.com", "sm", {
    pattern: { match: "/sections/{name}-{element}-{n}", status: "hand" },
    sitemap: { urls: [S("https://sectionmaster.com/sections/navattic-com-hero-1")] },
  });
  expect(sm.items.map((i) => [i.id, i.name])).toEqual([["sm/navattic-com-hero-1", "Navattic Com Hero 1"]]);
});

test("a display name repeated inside one site gets its grouping segment appended", () => {
  const pattern = { match: "/templates/{*}/{element}/{name}", status: "hand" };
  const two = scan("dycomps.oimmi.com", "d", {
    pattern,
    sitemap: { urls: [S("https://dycomps.oimmi.com/templates/c-blocks/contact/contact2"), S("https://dycomps.oimmi.com/templates/s-blocks/contact/contact2")] },
  });
  expect(two.items.map((i) => [i.id, i.name])).toEqual([
    ["d/contact2-c-blocks-contact", "Contact2 C Blocks — Contact"],
    ["d/contact2-s-blocks-contact", "Contact2 S Blocks — Contact"],
  ]);
  // a name that stays unique is left alone, and no temporary field survives the scan
  const one = scan("dycomps.oimmi.com", "d", { pattern, sitemap: { urls: [S("https://dycomps.oimmi.com/templates/c-blocks/contact/contact2")] } });
  expect(one.items[0].name).toBe("Contact2 — Contact");
  expect(Object.keys(one.items[0]).filter((k) => k.startsWith("__"))).toEqual([]);

  // anchors: two sections carrying the same heading are separated by their anchor id
  const filters = { anchors: [{ url: "https://x.dev/", id: "gallery", text: "Pixel load" }, { url: "https://x.dev/", id: "pixel-load", text: "Pixel load" }] };
  const a = scan("x.dev", "x", { pattern: { anchors_from: ["/"], element: "button", status: "hand" }, filters });
  expect(a.items.map((i) => i.name)).toEqual(["Pixel Load Gallery — Button", "Pixel Load — Button"]);
  expect(new Set(a.items.map((i) => i.name)).size).toBe(2);
});

test("skip and missing parents yield nothing", () => {
  expect(sitemapItems("x.dev", { id: "x" }, { pattern: { skip: "blog only", status: "hand" }, sitemap: { urls: [S("https://x.dev/a-b")] } })).toEqual([]);
  expect(sitemapItems("x.dev", undefined, { pattern: { match: "/a/{name}", status: "hand" }, sitemap: { urls: [S("https://x.dev/a/b")] } })).toEqual([]);
});

// ---------------------------------------------------------------- filter pages and urls_from

const FILTER_HTML = `<html><body>
<a href="/navbar/acme">Acme</a>
<a href="/navbar/mega-menu-venus">Venus</a>
<a href="https://navbar.gallery/navbar/dropdown-x?utm_source=nl">X</a>
<a href="/blog/navbar-tips">blog</a>
<a href="#top">top</a>
<a href="mailto:a@b.c">mail</a>
<a href="/navbar/acme/">Acme again</a>
</body></html>`;

test("filter page links are collected, resolved and matched against the pattern", () => {
  const pattern = { match: "/navbar/{name}", element: "navbar", variants_from: { "mega-menu": "/mega-menu" }, status: "hand" };
  const filters = loadFilters("navbar.gallery", pattern, { exists: (p) => p.endsWith("v-mega-menu.html"), readFile: () => FILTER_HTML });
  expect(filters.variants["mega-menu"]).toEqual(["https://navbar.gallery/navbar/acme", "https://navbar.gallery/navbar/dropdown-x", "https://navbar.gallery/navbar/mega-menu-venus"]);
  const r = scan("navbar.gallery", "ng", {
    pattern,
    filters,
    sitemap: { urls: [S("https://navbar.gallery/navbar/acme"), S("https://navbar.gallery/navbar/mega-menu-venus"), S("https://navbar.gallery/navbar/other")] },
  });
  expect(r.items.map((i) => [i.id, i.variants.navbar || []])).toEqual([
    ["ng/acme", ["mega-menu"]],
    ["ng/mega-menu-venus", ["mega-menu"]],
    ["ng/other", []],
  ]);
});

test("elements_from tags membership, urls_from supplies the urls when there is no sitemap", () => {
  const pattern = { match: "/sections/{name}", elements_from: { footer: "/category/footers" }, status: "hand" };
  const filters = loadFilters("x.dev", pattern, { exists: (p) => p.endsWith("e-footer.html"), readFile: () => `<a href="/sections/acme-bottom">bottom</a><a href="/blog/x">b</a>` });
  expect(filters.elements.footer).toEqual(["https://x.dev/sections/acme-bottom"]);
  const r = scan("x.dev", "x", { pattern, filters, sitemap: { urls: [S("https://x.dev/sections/acme-bottom"), S("https://x.dev/sections/acme-top")] } });
  expect(r.items.map((i) => [i.id, i.elements])).toEqual([
    ["x/acme-bottom", ["footer"]],
    ["x/acme-top", []],
  ]);
});

test("urls_from is the only url source for a site without a sitemap", () => {
  const pattern = { match: "/hero/{name}", element: "hero", granularity: "example", status: "hand", urls_from: ["/"] };
  const html = `<a href="/hero/acme">a</a><a href="/hero/venus">b</a><a href="/pricing">c</a>`;
  const filters = loadFilters("supahero.io", pattern, { exists: (p) => p.endsWith("urls-1.html"), readFile: () => html });
  expect(filters.urls).toEqual(["https://supahero.io/hero/acme", "https://supahero.io/hero/venus"]);
  const r = scan("supahero.io", "supa", { pattern, sitemap: null, filters });
  expect(r.items.map((i) => i.id)).toEqual(["supa/acme", "supa/venus"]);
  expect(r.items[0].granularity).toBe("example");
});

test("pagination is followed only when the page links to it plainly", () => {
  expect(nextPageUrl(`<a href="/components?page=2">next</a>`, "https://x.dev/components", 2)).toBe("https://x.dev/components?page=2");
  expect(nextPageUrl(`<a href="https://x.dev/components?page=2">next</a>`, "https://x.dev/components?page=1", 2)).toBe("https://x.dev/components?page=2");
  expect(nextPageUrl(`<a href="/blog?page=2">next</a>`, "https://x.dev/components", 2)).toBeNull();
  expect(nextPageUrl(`<a href="/components?page=3">next</a>`, "https://x.dev/components", 2)).toBeNull();
  // Webflow's hashed pagination param (navbar.gallery's filter pages)
  expect(nextPageUrl(`<a href="?9edfe7e5_page=2" aria-label="Next Page">n</a>`, "https://navbar.gallery/type/mega-menu", 2)).toBe("https://navbar.gallery/type/mega-menu?9edfe7e5_page=2");
  expect(nextPageUrl(`<a href="?9edfe7e5_page=2">n</a>`, "https://navbar.gallery/type/mega-menu?9edfe7e5_page=1", 2)).toBe("https://navbar.gallery/type/mega-menu?9edfe7e5_page=2");
});

// ---------------------------------------------------------------- paginate (brief 11)

const paginatePattern = {
  match: "/{author}/{name}",
  elements_from: { button: "/buttons" },
  paginate: { param: "page", max: 80 },
  status: "hand",
};

/** fetchFilterJob against in-memory pages: no filesystem, no network. */
function fakePages(pages, { todo = null } = {}) {
  const asked = [];
  const saved = new Map();
  const queue = todo || [...Object.keys(pages)].map(Number);
  return {
    asked,
    saved,
    deps: {
      exists: (f) => saved.has(f),
      readFile: (f) => saved.get(f),
      save: (f, html) => saved.set(f, html),
      pace: async () => {},
      get: async (url) => {
        asked.push(url);
        const n = queue.shift();
        if (typeof n === "string") return { ok: false, status: Number(n), body: "" };
        return { ok: true, status: 200, body: pages[n] };
      },
      log: () => {},
      warn: () => {},
    },
  };
}

test("paginate: page urls merge the query string, cache files keep the page suffix", () => {
  expect(pageUrl("https://x.dev/buttons", "page", 1)).toBe("https://x.dev/buttons");
  expect(pageUrl("https://x.dev/buttons", "page", 2)).toBe("https://x.dev/buttons?page=2");
  expect(pageUrl("https://x.dev/buttons?sort=new", "page", 3)).toBe("https://x.dev/buttons?sort=new&page=3");
  expect(filterFile("uiverse.io", "element", "button", 1).endsWith("filters/e-button.html")).toBe(true);
  expect(filterFile("uiverse.io", "element", "button", 2).endsWith("filters/e-button.2.html")).toBe(true);
});

test("paginate: walks ?page=N, stops on the first page with no new link, keeps the job's element", async () => {
  const pages = {
    1: `<a href="/ann/one-a">1</a><a href="/ann/two-a">2</a>`,
    2: `<a href="/ann/three-a">3</a><a href="/ann/two-a">2</a>`,
    3: `<a href="/ann/one-a">1</a><a href="/ann/two-a">2</a>`, // nothing new: the listing is over
    4: `<a href="/ann/four-a">4</a>`,
  };
  const { asked, saved, deps } = fakePages(pages);
  const job = filterJobs("x.dev", paginatePattern)[0];
  const r = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern: paginatePattern, deps });
  expect(asked).toEqual(["https://x.dev/buttons", "https://x.dev/buttons?page=2", "https://x.dev/buttons?page=3"]);
  expect(r).toMatchObject({ fetched: 3, cached: 0, failed: 0, pages: 3, stop: "no-new-links" });
  expect([...saved.keys()].map((f) => f.replace(/^.*filters\//, ""))).toEqual(["e-button.html", "e-button.2.html", "e-button.3.html"]);

  // the loader reads every cached page and the items carry the job's element
  const pattern = { ...paginatePattern, match: "/ann/{name}", granularity: "example" };
  const filters = loadFilters("x.dev", pattern, { exists: (f) => saved.has(f), readFile: (f) => saved.get(f) });
  expect(filters.elements.button).toEqual(["https://x.dev/ann/one-a", "https://x.dev/ann/three-a", "https://x.dev/ann/two-a"]);
  const scan = sitemapScan("x.dev", { id: "x" }, { overrides: ov, taken: new Map(), pattern, filters });
  expect(scan.items.map((i) => [i.id, i.name, i.elements, i.granularity])).toEqual([
    ["x/one-a", "One A", ["button"], "example"],
    ["x/three-a", "Three A", ["button"], "example"],
    ["x/two-a", "Two A", ["button"], "example"],
  ]);
});

test("paginate: the cached pages are resumed, not refetched, and max still caps the walk", async () => {
  const pages = { 1: `<a href="/ann/one-a">1</a>`, 2: `<a href="/ann/two-a">2</a>`, 3: `<a href="/ann/three-a">3</a>` };
  const { asked, saved, deps } = fakePages(pages);
  const job = filterJobs("x.dev", paginatePattern)[0];
  const pattern = { ...paginatePattern, paginate: { param: "page", max: 3 } };
  await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps });
  expect(asked).toHaveLength(3);
  const again = fakePages(pages);
  const r2 = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps: { ...again.deps, exists: (f) => saved.has(f), readFile: (f) => saved.get(f) } });
  expect(again.asked).toEqual([]); // everything already cached
  expect(r2).toMatchObject({ fetched: 0, cached: 3, pages: 3 });
  expect(r2.stop).toBe(""); // max reached, not a stop page
});

test("paginate: an HTTP failure is reported and ends that job only", async () => {
  const pages = { 1: `<a href="/ann/one-a">1</a>` };
  const { saved, deps } = fakePages(pages, { todo: [1, "404"] });
  const job = filterJobs("x.dev", paginatePattern)[0];
  const r = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern: paginatePattern, deps });
  expect(r).toMatchObject({ fetched: 1, failed: 1, pages: 1 });
  expect([...saved.keys()].map((f) => f.replace(/^.*filters\//, ""))).toEqual(["e-button.html"]);
});

test("two elements_from categories that map to one element both tag it", () => {
  const pattern = { match: "/{author}/{name}", elements_from: { checkbox: "/checkboxes", radio: "/radio-buttons" }, status: "hand" };
  const jobs = filterJobs("x.dev", pattern);
  expect(jobs.map((j) => [j.kind, j.key, j.url])).toEqual([
    ["element", "checkbox", "https://x.dev/checkboxes"],
    ["element", "radio", "https://x.dev/radio-buttons"],
  ]);
  const files = { "e-checkbox.html": `<a href="/a/one-1">1</a>`, "e-radio.html": `<a href="/a/two-2">2</a>` };
  const readFile = (f) => files[Object.keys(files).find((k) => f.endsWith(k))];
  const filters = loadFilters("x.dev", pattern, { exists: (f) => Object.keys(files).some((k) => f.endsWith(k)), readFile });
  expect(filters.elements).toEqual({ checkbox: ["https://x.dev/a/one-1"], radio: ["https://x.dev/a/two-2"] });
  const scan = sitemapScan("x.dev", { id: "x" }, { overrides: ov, taken: new Map(), pattern, filters });
  expect(scan.items.map((i) => [i.id, i.elements])).toEqual([
    ["x/a-one-1", ["checkbox"]],
    ["x/a-two-2", ["checkbox"]], // 'radio' is a checkbox alias: the element is checkbox
  ]);
});

test("paginate is validated", () => {
  const base = { match: "/a/{name}", status: "hand" };
  expect(() => validatePattern({ ...base, paginate: { param: "page", max: 1 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...base, paginate: { param: "p", max: 500 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...base, paginate: { param: "page", max: 0 } }, "a.com")).toThrow(/paginate\.max/);
  expect(() => validatePattern({ ...base, paginate: { param: "page", max: 501 } }, "a.com")).toThrow(/paginate\.max/);
  expect(() => validatePattern({ ...base, paginate: { param: "page", max: 2.5 } }, "a.com")).toThrow(/paginate\.max/);
  expect(() => validatePattern({ ...base, paginate: { param: "page" } }, "a.com")).toThrow(/paginate\.max/);
  expect(() => validatePattern({ ...base, paginate: { param: "", max: 10 } }, "a.com")).toThrow(/paginate\.param/);
  expect(() => validatePattern({ ...base, paginate: { max: 10 } }, "a.com")).toThrow(/paginate\.param/);
  expect(() => validatePattern({ ...base, paginate: { param: "page", max: 10, per: 1 } }, "a.com")).toThrow(/unknown key/);
  expect(() => validatePattern({ ...base, paginate: "page" }, "a.com")).toThrow(/"paginate"/);
  expect(() => validatePattern({ ...base, paginate: [1] }, "a.com")).toThrow(/"paginate"/);
  expect(() => validatePattern({ ...base, paginate: null }, "a.com")).toThrow(/"paginate"/);
});

test("hrefs resolves, decodes and skips non-links", () => {
  expect(hrefs(`<a class=x href='/a?b=1&amp;c=2'>1</a><a HREF="mailto:a@b.c">m</a><a href="#x">h</a>`, "https://x.dev/root/")).toEqual(["https://x.dev/a?b=1&c=2"]);
});

// ---------------------------------------------------------------- anchors_from (one-page libraries)

const ANCHOR_HTML = `<html><body>
<div id="root"><h1>Library</h1></div>
<section id="pulse-loader"><h2>Pulse Loader</h2><p>…</p></section>
<section id="wave-loader"><div><h3>Wave Loader</h3></div></section>
<h2 id="top">Top</h2>
<div id="radix-tab-1"><h3>Radix Tab</h3></div>
<div id="section-123456789012"><h3>Hash</h3></div>
<a href="#bounce-loader">Bounce loader</a>
<a href="#footer">go</a>
<a href="#pulse-loader">Pulse again</a>
<a href="/other">elsewhere</a>
</body></html>`;

test("extractAnchors: id'd headings and sections, same-page links, junk ids dropped", () => {
  expect(extractAnchors(ANCHOR_HTML)).toEqual([
    { id: "pulse-loader", text: "Pulse Loader" },
    { id: "wave-loader", text: "Wave Loader" },
    { id: "bounce-loader", text: "Bounce loader" },
  ]);
  expect(extractAnchors(`<section><h2>no id</h2></section><div id="x-1"><span>no heading</span></div>`)).toEqual([]);
});

test("anchors_from: one item per section, the url keeps its #hash, dedupe by id and full url", () => {
  const pattern = { anchors_from: ["/"], granularity: "variant", element: "loader", status: "hand" };
  const filters = loadFilters("circleloaders.dev", pattern, { exists: (p) => p.endsWith("anchors-1.html"), readFile: () => ANCHOR_HTML });
  expect(filters.anchors.map((a) => a.id)).toEqual(["pulse-loader", "wave-loader", "bounce-loader"]);
  const r = scan("circleloaders.dev", "cl", { pattern, filters });
  expect(r.items.map((i) => [i.id, i.url, i.elements, i.granularity])).toEqual([
    ["cl/pulse-loader", "https://circleloaders.dev/#pulse-loader", ["loader"], "variant"],
    ["cl/wave-loader", "https://circleloaders.dev/#wave-loader", ["loader"], "variant"],
    ["cl/bounce-loader", "https://circleloaders.dev/#bounce-loader", ["loader"], "variant"],
  ]);
  expect(r.anchors).toBe(3);
  // an item a registry/llms pass already made — by id, and by the full url including the hash — stays theirs
  const taken = new Map([["cl/wave-loader", { id: "cl/wave-loader", url: "https://circleloaders.dev/#wave-loader" }]]);
  const r2 = scan("circleloaders.dev", "cl", { pattern, filters, taken });
  expect(r2.items.map((i) => i.id)).toEqual(["cl/pulse-loader", "cl/bounce-loader"]);
  expect(r2.skipped).toBe(1);
});

test("anchors_exclude drops sections by id", () => {
  const pattern = { anchors_from: ["/"], element: "loader", anchors_exclude: ["#wave-loader", "bounce-loader"], status: "hand" };
  const filters = loadFilters("x.dev", pattern, { exists: (p) => p.endsWith("anchors-1.html"), readFile: () => ANCHOR_HTML });
  expect(filters.anchors.map((a) => a.id)).toEqual(["pulse-loader"]);
});

test("a pattern may be anchors_from only, and the new options are validated", () => {
  expect(() => validatePattern({ anchors_from: ["/"], element: "loader", granularity: "variant", status: "hand" }, "a.com")).not.toThrow();
  expect(() => validatePattern({ anchors_from: [], status: "hand" }, "a.com")).toThrow(/anchors_from/);
  expect(() => validatePattern({ match: "/a/{name}", anchors_exclude: "x", status: "hand" }, "a.com")).toThrow(/anchors_exclude/);
  expect(() => validatePattern({ match: "/a/{name}", render: "yes", status: "hand" }, "a.com")).toThrow(/render/);
  expect(() => validatePattern({ match: "/a/{name}", source_domain: "https://x.dev", status: "hand" }, "a.com")).toThrow(/source_domain/);
  expect(() => validatePattern({ status: "hand" }, "a.com")).toThrow(/"match" must be/);
});

// ---------------------------------------------------------------- rendered caches and source_domain

test("render: the cached DOM result feeds urls_from and anchors_from like HTML does", () => {
  const pattern = { match: "/components/{name}", render: true, urls_from: ["/"], anchors_from: ["/"], status: "hand" };
  const urls = {
    url: "https://x.dev/",
    fetched_at: "2026-10-07T00:00:00.000Z",
    links: ["https://x.dev/components/acme", "https://x.dev/pricing", "https://other.dev/components/nope"],
    anchors: [{ id: "pulse", text: "Pulse" }],
  };
  const anchors = { url: "https://x.dev/", fetched_at: "2026-10-07T00:00:00.000Z", links: [], anchors: [{ id: "pulse", text: "Pulse" }, { id: "radix-tab-1", text: "Tab" }] };
  const filters = loadFilters("x.dev", pattern, {
    exists: (p) => /rendered-(urls|anchors)-1\.json$/.test(p),
    readFile: (p) => JSON.stringify(p.includes("rendered-anchors") ? anchors : urls),
  });
  expect(filters.urls).toEqual(["https://x.dev/components/acme"]);
  expect(filters.anchors).toEqual([{ url: "https://x.dev/", id: "pulse", text: "Pulse" }]);
  const r = scan("x.dev", "x", { pattern, filters });
  expect(r.items.map((i) => [i.id, i.url])).toEqual([
    ["x/acme", "https://x.dev/components/acme"],
    ["x/pulse", "https://x.dev/#pulse"],
  ]);
});

test("source_domain reads the target's sitemap and filter caches; items point at the real domain", () => {
  const pattern = { match: "/components/{name}", source_domain: "real.dev", urls_from: ["/"], status: "hand" };
  const sitemap = loadSitemap("redirect.dev", {
    pattern,
    exists: (p) => p.endsWith("sites/real.dev/sitemap.json"),
    readFile: () => ({ urls: [S("https://real.dev/components/navbar-mega")] }),
  });
  expect(sitemap.urls).toHaveLength(1);
  const filters = loadFilters("redirect.dev", pattern, {
    exists: (p) => p.endsWith("sites/real.dev/filters/urls-1.html"),
    readFile: () => `<a href="/components/footer-x">f</a><a href="https://redirect.dev/components/nope">n</a>`,
  });
  expect(filters.urls).toEqual(["https://real.dev/components/footer-x"]);
  const r = scan("redirect.dev", "rd", { pattern, sitemap, filters });
  expect(r.items.map((i) => [i.id, i.url])).toEqual([
    ["rd/navbar-mega", "https://real.dev/components/navbar-mega"],
    ["rd/footer-x", "https://real.dev/components/footer-x"],
  ]);
  expect(loadSitemap("redirect.dev", { pattern, exists: () => false })).toBeNull();
});

test("parseEvalResult reads the CLI's JSON-encoded eval line", () => {
  const payload = { links: ["https://x.dev/a"], anchors: [{ id: "pulse", text: "Pulse" }] };
  expect(parseEvalResult(`result: ${JSON.stringify(payload)}\nhelp[1]: snapshot`)).toEqual(payload); // one encoding
  expect(parseEvalResult(`result: ${JSON.stringify(JSON.stringify(payload))}`)).toEqual(payload); // two
  expect(parseEvalResult(`result: ${JSON.stringify(JSON.stringify(JSON.stringify(payload)))}`)).toEqual(payload); // the CLI's three
  expect(parseEvalResult("help[1]: nothing")).toBeNull();
  expect(parseEvalResult(`result: "not json"`)).toBeNull();
});


// ---------------------------------------------------------------- guesser

const sitemapOf = (paths) => ({ urls: paths.map((p) => S(`https://x.dev${p}`)) });
const paths = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test("guesser: a /components/* site is high confidence", () => {
  const rows = suggest(sitemapOf(paths(12, (i) => `/components/thing-${i}`)), { domain: "x.dev", overrides: ov });
  expect(rows[0]).toMatchObject({ template: "/components/{name}", children: 12, high: true });
  expect(rows[0].samples).toHaveLength(5);
});

test("guesser: an element prefix (/navbar/*) is high confidence", () => {
  const rows = suggest(sitemapOf(paths(11, (i) => `/navbar/acme-${i}`)), { domain: "x.dev", overrides: ov });
  expect(rows.find((r) => r.template === "/navbar/{name}")).toMatchObject({ high: true, children: 11 });
});

test("guesser: a blog-only site is low confidence", () => {
  const rows = suggest(sitemapOf(paths(20, (i) => `/blog/post-${i}`)), { domain: "x.dev", overrides: ov });
  expect(rows.every((r) => !r.high)).toBe(true);
  expect(rows[0].why).toMatch(/meta segment "blog"/);
});

test("guesser: few children or no element naming stays low; numeric leaves are not names", () => {
  const tiny = suggest(sitemapOf(paths(4, (i) => `/components/thing-${i}`)), { domain: "x.dev", overrides: ov });
  expect(tiny).toHaveLength(1); // a 3–9-child component prefix is still a candidate…
  expect(tiny[0]).toMatchObject({ template: "/components/{name}", children: 4, high: false, elemPct: 0 });
  expect(tiny[0].why).toMatch(/only 4 children/);
  const rand = suggest(sitemapOf(paths(12, (i) => `/misc/item-${i}`)), { domain: "x.dev", overrides: ov });
  expect(rand.every((r) => !r.high)).toBe(true);
  const numeric = suggest(sitemapOf(paths(12, (i) => `/misc/thing/${i}`)), { domain: "x.dev", overrides: ov });
  expect(numeric.map((r) => r.template)).toEqual(["/misc/{name}/{n}"]); // leaves are numbers: only the two-segment grouping
});

test("guesser: two-segment galleries become {element}/{n} or {name}/{n}", () => {
  const el = suggest(sitemapOf(paths(12, (i) => `/blocks/hero/${i + 1}`)), { domain: "x.dev", overrides: ov });
  expect(el.find((r) => r.template === "/blocks/{element}/{n}")).toMatchObject({ high: true, elemPct: 100 });
  const other = suggest(sitemapOf(paths(12, (i) => `/blocks/landing-${i}/1`)), { domain: "x.dev", overrides: ov });
  expect(other.find((r) => r.template === "/blocks/{name}/{n}")).toMatchObject({ high: true });
  expect(other.some((r) => r.template === "/blocks/{element}/{n}")).toBe(false);
});

test("guesser: tag / category / collection listing prefixes are never high", () => {
  const elements = ["navbar", "hero", "footer", "cta", "pricing", "features", "faq", "testimonials", "modal", "toast", "drawer", "tabs"];
  for (const dir of ["tag", "tags", "category", "categories", "cat", "collection", "collections", "topic", "topics"]) {
    const rows = suggest(sitemapOf(elements.map((e) => `/${dir}/${e}`)), { domain: "x.dev", overrides: ov });
    const row = rows.find((r) => r.template === `/${dir}/{name}`);
    expect(row.elemPct).toBe(100); // every child is an element name — the old rule would call this high
    expect(row.high).toBe(false);
    expect(row.why).toMatch(/listing, not items/);
  }
  // …but a component segment that merely contains the word still passes
  const ok = suggest(sitemapOf(elements.map((e) => `/components/${e}`)), { domain: "x.dev", overrides: ov });
  expect(ok.find((r) => r.template === "/components/{name}").high).toBe(true);
});

test("guesser: a region locale segment is never high, on top of LOCALE", () => {
  const rows = suggest(sitemapOf(paths(12, (i) => `/en-us/components/thing-${i}`)), { domain: "x.dev", overrides: ov });
  const row = rows.find((r) => r.template === "/en-us/components/{name}");
  expect(row.high).toBe(false);
  expect(row.why).toMatch(/meta segment "en-us"/);
  const kr = suggest(sitemapOf(paths(12, (i) => `/ko-kr/figjam/${i}`)), { domain: "x.dev", overrides: ov });
  expect(kr.every((r) => !r.high)).toBe(true);
  const de = suggest(sitemapOf(paths(12, (i) => `/de/components/thing-${i}`)), { domain: "x.dev", overrides: ov }); // plain LOCALE still applies
  expect(de.every((r) => !r.high)).toBe(true);
});

test("domain lists are read from column 2", () => {
  expect(parseDomainList("entry_id\tdomain\tcurated\nfoo\tx.dev\t\nbar\t\t\n")).toEqual(["x.dev"]);
});

// ---------------------------------------------------------------- render at scale (brief 23)

test("scroll, load_more and max_items are validated; growth options need render", () => {
  const ok = { match: "/sites/{name}", render: true, urls_from: ["/"], status: "hand" };
  expect(() => validatePattern({ ...ok, scroll: { max: 20 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...ok, load_more: { text: "Load more", max: 10 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...ok, paginate: { param: "page", max: 30 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...ok, max_items: 5000 }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...ok, render: undefined, scroll: { max: 5 } }, "a.com")).toThrow(/needs "render": true/);
  expect(() => validatePattern({ ...ok, render: false, load_more: { text: "More", max: 5 } }, "a.com")).toThrow(/needs "render": true/);
  for (const bad of [{}, { max: 0 }, { max: 51 }, { max: 2.5 }, { max: "5" }, { max: 5, wait: 100 }, [], null, true])
    expect(() => validatePattern({ ...ok, scroll: bad }, "a.com")).toThrow(/scroll/);
  for (const bad of [{ max: 5 }, { text: "", max: 5 }, { text: "x".repeat(61), max: 5 }, { text: "More" }, { text: "More", max: 5, selector: ".x" }])
    expect(() => validatePattern({ ...ok, load_more: bad }, "a.com")).toThrow(/load_more/);
  for (const bad of [0, 5001, 1.5, "100", null]) expect(() => validatePattern({ ...ok, max_items: bad }, "a.com")).toThrow(/max_items/);
});

test("max_items keeps the first N new items in sitemap order and counts the rest", () => {
  const pattern = { match: "/site/{name}", granularity: "example", max_items: 3, status: "hand" };
  const sitemap = { urls: ["c", "a", "b", "e", "d"].map((n) => S(`https://x.dev/site/${n}`)) };
  const taken = new Map([["x/a", { id: "x/a", from: "registry", url: "https://x.dev/r/a" }]]);
  const r = sitemapScan("x.dev", { id: "x" }, { overrides: ov, taken, pattern, sitemap });
  expect(r.items.map((i) => i.id)).toEqual(["x/c", "x/b", "x/e"]); // the taken one is not a new item and does not count
  expect(r).toMatchObject({ matched: 5, capped: 1 });
  const anchored = scan("x.dev", "x", { pattern: { anchors_from: ["/"], max_items: 1, status: "hand" }, filters: { anchors: [{ url: "https://x.dev/", id: "one", text: "One" }, { url: "https://x.dev/", id: "two", text: "Two" }] } });
  expect(anchored.items.map((i) => i.id)).toEqual(["x/one"]);
  expect(anchored.capped).toBe(1);
  expect(scan("x.dev", "x", { pattern: { ...pattern, max_items: undefined }, sitemap }).capped).toBe(0);
});

test("renderedWall: challenge titles, challenge sentences and widgets on empty pages are walls; real pages are not", () => {
  expect(renderedWall({ title: "Attention Required! | Cloudflare", text: "Sorry, you have been blocked" })).toMatch(/challenge page/);
  expect(renderedWall({ title: "Just a moment...", text: "" })).toMatch(/Just a moment/);
  expect(renderedWall({ title: "Vercel Security Checkpoint", text: "We're verifying your browser" })).toMatch(/Vercel Security Checkpoint/);
  expect(renderedWall({ title: "uiverse.io", text: "Verify you are human by completing the action below. uiverse.io needs to review the security of your connection" })).toMatch(/challenge text/);
  expect(renderedWall({ title: "", text: "Press & Hold to confirm you are a human (and not a bot)." })).toMatch(/Press & Hold/);
  expect(renderedWall({ title: "Gallery", text: "Loading", marks: ["turnstile"] })).toMatch(/challenge widget \(turnstile\)/);
  // the browser's language changes the words, not the script: a Turkish "Just a moment..."
  expect(renderedWall({ title: "Bir dakika lütfen...", text: "webdesign-inspiration.com ".repeat(40), marks: ["cf-chl"] })).toMatch(/Cloudflare challenge "Bir dakika/);
  // a sign-up form's Turnstile inside a real page, and the i18n "Access denied" string deep in a page, are content
  const page = "Beautiful landing pages, curated daily. ".repeat(40);
  expect(renderedWall({ title: "Landing Love — Landing page inspiration", text: page, marks: ["turnstile"] })).toBeNull();
  expect(renderedWall({ title: "Docs", text: `${page} Access denied errors are explained below.` })).toBeNull();
  expect(renderedWall({})).toBeNull();
});

/** A fake `chrome-devtools-axi`: prints `result:` lines the way the real CLI does (the script's string, JSON-encoded twice). */
function fakeAxi({ opens = [], tabs = "", wall = { title: "Gallery", text: "x".repeat(800), marks: [] }, rounds = [], payload = { url: "https://x.dev/", title: "Gallery", links: [], anchors: [], controls: [] }, truncate = false } = {}) {
  const calls = [];
  let stash = null;
  const say = (value) => ({ code: 0, out: `result: ${JSON.stringify(JSON.stringify(JSON.stringify(value)))}\nhelp[1]:\n  Run \`chrome-devtools-axi snapshot\` to see current page state\n${truncate ? "  Result was truncated — re-run with --full flag\n" : ""}`, err: "" });
  const run = async (args) => {
    const [cmd, js = ""] = args;
    const grow = /^\(async function growScript[\s\S]*\)\((.*)\)$/.exec(js);
    calls.push(cmd === "eval" ? `eval:${/widgets/.test(js) ? "wall" : grow ? `grow ${grow[1]}` : /length: window/.test(js) ? "head" : /part:/.test(js) ? "part" : "?"}` : cmd);
    if (cmd === "open" && opens.length) return opens.shift();
    if (cmd === "pages") return { code: 0, out: tabs, err: "" };
    if (cmd !== "eval") return { code: 0, out: "ok", err: "" };
    if (/widgets/.test(js)) return say(wall);
    if (grow) return say({ rounds: rounds.shift() || [] });
    if (/length: window/.test(js)) {
      stash = JSON.stringify(payload);
      return say({ length: stash.length });
    }
    const part = /slice\((\d+), (\d+)\)/.exec(js);
    if (part) return say({ part: stash.slice(Number(part[1]), Number(part[2])) });
    return { code: 1, out: "", err: "unexpected script" };
  };
  return { run, calls };
}
const allow = async () => true;

test("eval results are read in chunks, so a big link list never meets the CLI's output limit", async () => {
  const links = Array.from({ length: 3000 }, (_, i) => `https://x.dev/site/item-${i}`);
  const { run, calls } = fakeAxi({ payload: { url: "https://x.dev/", title: "All", links, anchors: [], controls: [] } });
  const data = await readStashed(run, "() => ''", { chunk: 10_000 });
  expect(data.links).toEqual(links);
  const parts = calls.filter((c) => c === "eval:part").length;
  expect(parts).toBe(Math.ceil(JSON.stringify({ url: "https://x.dev/", title: "All", links, anchors: [], controls: [] }).length / 10_000));
  expect(parts).toBeGreaterThan(9);
  await expect(readStashed(fakeAxi({ truncate: true }).run, "() => ''")).rejects.toThrow(/truncated/);
});

test("renderPage: robots.txt first, then open → wait → wall check → the stashed result", async () => {
  const payload = { url: "https://x.dev/sites", title: "Sites", links: ["https://x.dev/site/a"], anchors: [{ id: "intro", text: "Intro" }], controls: ["Load more"] };
  const { run, calls } = fakeAxi({ payload });
  const data = await renderPage("https://x.dev/sites", {}, { run, allowed: allow });
  expect(data).toMatchObject({ url: "https://x.dev/sites", final_url: "https://x.dev/sites", title: "Sites", links: payload.links, anchors: payload.anchors, controls: ["Load more"] });
  expect(data.rounds).toBeUndefined();
  expect(calls).toEqual(["open", "wait", "eval:wall", "eval:head", "eval:part"]);

  const blocked = fakeAxi();
  await expect(renderPage("https://x.dev/admin", {}, { run: blocked.run, allowed: async () => false })).rejects.toThrow(/robots.txt disallows/);
  await expect(renderPage("https://x.dev/", {}, { run: blocked.run, allowed: async () => "HTTP 503" })).rejects.toThrow(/robots.txt unreadable \(HTTP 503\)/);
  expect(blocked.calls).toEqual([]); // nothing was opened

  const walled = fakeAxi({ wall: { title: "Attention Required! | Cloudflare", text: "Sorry, you have been blocked", marks: [] } });
  const err = await renderPage("https://x.dev/", {}, { run: walled.run, allowed: allow }).catch((e) => e);
  expect(err).toBeInstanceOf(WallError);
  expect(err.wall).toMatch(/Attention Required/);
  expect(walled.calls).toEqual(["open", "wait", "eval:wall"]); // no growth rounds, no extraction on a wall
});

/** growScript against a fake DOM: `pages[i]` is the link list after round i, `controls` the clickable elements. */
async function growIn({ pages, controls = [] }, ...args) {
  let round = 0;
  const scrolled = [];
  const saved = { document: globalThis.document, window: globalThis.window, setTimeout: globalThis.setTimeout };
  globalThis.window = { scrollTo: (x, y) => scrolled.push(y) };
  globalThis.document = {
    documentElement: { scrollHeight: 1000 },
    querySelectorAll: (sel) => (sel === "a[href]" ? pages[Math.min(round, pages.length - 1)].map((href) => ({ href })) : controls),
  };
  globalThis.setTimeout = (fn) => {
    round++;
    return saved.setTimeout(fn, 0);
  };
  try {
    return { ...JSON.parse(await growScript(...args)), scrolled: scrolled.length };
  } finally {
    Object.assign(globalThis, saved);
  }
}
const page = (n) => Array.from({ length: n }, (_, i) => `https://x.dev/site/${i}`);

test("scroll: rounds run until two rounds in a row add no link, or max", async () => {
  const grown = await growIn({ pages: [page(10), page(20), page(30), page(30), page(30), page(40)] }, "scroll", 10, "", 1, 2);
  expect(grown.rounds.map((r) => r.links)).toEqual([20, 30, 30, 30]); // the 40 never comes: two idle rounds ended it
  expect(grown.scrolled).toBe(4);
  const capped = await growIn({ pages: [page(10), page(20), page(30), page(40)] }, "scroll", 2, "", 1, 2);
  expect(capped.rounds.map((r) => r.links)).toEqual([20, 30]);
  // the same link twice (and a #hash) is one link
  const dup = await growIn({ pages: [["https://x.dev/a", "https://x.dev/a#top"], ["https://x.dev/a", "https://x.dev/b"]] }, "scroll", 1, "", 1, 2);
  expect(dup.rounds).toEqual([{ kind: "scroll", links: 2 }]);
});

test("load_more: clicks the named visible control until it is gone or stops adding links", async () => {
  const clicked = [];
  const el = (text, extra = {}) => ({ textContent: text, disabled: false, getAttribute: () => null, getClientRects: () => [1], click: () => clicked.push(text), ...extra });
  const controls = [el("Load more", { getClientRects: () => [] }), el("Pricing"), el("  Load   more websites ")];
  const grown = await growIn({ pages: [page(10), page(20), page(30), page(30), page(30)], controls }, "load_more", 10, "load more", 1, 2);
  expect(clicked).toEqual(["  Load   more websites ", "  Load   more websites ", "  Load   more websites ", "  Load   more websites "]); // the hidden one is never clicked
  expect(grown.rounds.map((r) => r.links)).toEqual([20, 30, 30, 30]);
  const none = await growIn({ pages: [page(10)], controls: [el("Next"), el("Load more", { disabled: true })] }, "load_more", 10, "Load more", 1, 2);
  expect(none.rounds).toEqual([]);
  expect(none.scrolled).toBe(0);
});

test("renderPage: the growth options run in the page, load more before scroll, and their rounds are kept", async () => {
  const { run, calls } = fakeAxi({ rounds: [[{ kind: "load_more", links: 40 }], [{ kind: "scroll", links: 60 }, { kind: "scroll", links: 60 }]] });
  const data = await renderPage("https://x.dev/", { scroll: { max: 20 }, load_more: { text: "Show more", max: 5 } }, { run, allowed: allow });
  expect(calls.filter((c) => c.startsWith("eval:grow"))).toEqual(['eval:grow "load_more", 5, "Show more", 2000, 3', 'eval:grow "scroll", 20, "", 2000, 3']);
  expect(data.rounds).toEqual([{ kind: "load_more", links: 40 }, { kind: "scroll", links: 60 }, { kind: "scroll", links: 60 }]);
});

// a rendered pattern's jobs, with renderPage replaced: no browser, no filesystem
function fakeRender(results) {
  const asked = [];
  const saved = new Map();
  return {
    asked,
    saved,
    deps: {
      exists: (f) => saved.has(f),
      readFile: (f) => saved.get(f),
      save: (f, body) => saved.set(f, body),
      pace: async () => {},
      get: async () => {
        throw new Error("a rendered job never fetches plain html");
      },
      render: async (url, opts) => {
        asked.push([url, opts]);
        const r = results.shift();
        if (r instanceof Error) throw r;
        return { url, final_url: url, title: "", fetched_at: "2026-10-12T00:00:00.000Z", links: r, anchors: [], controls: [] };
      },
      log: () => {},
      warn: () => {},
    },
  };
}

test("rendered jobs: one cache per page, paginate walks rendered pages, the cache is resumed", async () => {
  const pattern = { match: "/site/{name}", render: true, scroll: { max: 8 }, urls_from: ["/sites"], paginate: { param: "page", max: 10 }, status: "hand" };
  const { asked, saved, deps } = fakeRender([
    ["https://x.dev/site/a", "https://x.dev/site/b", "https://x.dev/about"],
    ["https://x.dev/site/c", "https://x.dev/site/b"],
    ["https://x.dev/site/c"], // nothing new: the walk stops here
  ]);
  const job = filterJobs("x.dev", pattern)[0];
  const r = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps });
  expect(asked).toEqual([
    ["https://x.dev/sites", { scroll: { max: 8 } }],
    ["https://x.dev/sites?page=2", { scroll: { max: 8 } }],
    ["https://x.dev/sites?page=3", { scroll: { max: 8 } }],
  ]);
  expect(r).toMatchObject({ rendered: 3, fetched: 0, cached: 0, failed: 0, pages: 3, stop: "no-new-links" });
  expect([...saved.keys()].map((f) => f.replace(/^.*filters\//, ""))).toEqual(["rendered-urls-1.json", "rendered-urls-1.2.json", "rendered-urls-1.3.json"]);
  const filters = loadFilters("x.dev", pattern, { exists: (f) => saved.has(f), readFile: (f) => saved.get(f) });
  expect(filters.urls).toEqual(["https://x.dev/site/a", "https://x.dev/site/b", "https://x.dev/site/c"]);

  const again = fakeRender([]);
  const r2 = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps: { ...again.deps, exists: (f) => saved.has(f), readFile: (f) => saved.get(f) } });
  expect(again.asked).toEqual([]);
  expect(r2).toMatchObject({ rendered: 0, cached: 3, stop: "no-new-links" });

  // without paginate a rendered job is one page
  const one = fakeRender([["https://x.dev/site/a"]]);
  const r3 = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern: { ...pattern, paginate: undefined }, deps: one.deps });
  expect(r3).toMatchObject({ rendered: 1, pages: 1 });
  expect(one.saved.size).toBe(1);
});

test("rendered jobs: a wall ends the job with its reason, a crash ends it with the error", async () => {
  const pattern = { match: "/site/{name}", render: true, urls_from: ["/"], status: "hand" };
  const job = filterJobs("x.dev", pattern)[0];
  const walled = fakeRender([new WallError('challenge page "Just a moment..."', "https://x.dev/")]);
  const r = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps: walled.deps });
  expect(r).toMatchObject({ rendered: 0, failed: 1, wall: 'challenge page "Just a moment..."' });
  expect(walled.saved.size).toBe(0); // a wall is never cached as a page
  const crashed = fakeRender([new Error("open failed: net::ERR_TIMED_OUT")]);
  const r2 = await fetchFilterJob(job, { domain: "x.dev", src: "x.dev", pattern, deps: crashed.deps });
  expect(r2).toMatchObject({ failed: 1, wall: "", error: "open failed: net::ERR_TIMED_OUT" });
  expect(wallFile("x.dev").endsWith("sites/x.dev/filters/wall.json")).toBe(true);
  expect(renderFile("x.dev", "urls", "1", 2).endsWith("filters/rendered-urls-1.2.json")).toBe(true);
});

test("robots.txt: read once per origin, disallowed paths refused, an unreadable file says why", async () => {
  let loads = 0;
  const cache = new Map();
  const load = async (origin) => {
    loads++;
    return origin === "https://x.dev" ? [{ allow: false, path: "/search" }, { allow: true, path: "/search/ok" }] : "HTTP 503";
  };
  expect(await robotsAllowed("https://x.dev/sites?page=2", { load, cache })).toBe(true);
  expect(await robotsAllowed("https://x.dev/search?q=nav", { load, cache })).toBe(false);
  expect(await robotsAllowed("https://x.dev/search/ok", { load, cache })).toBe(true);
  expect(await robotsAllowed("https://y.dev/", { load, cache })).toBe("HTTP 503");
  expect(loads).toBe(2);
});

test("--only takes a comma list in the order given; unknown domains are dropped", () => {
  const all = ["b.dev", "a.dev", "c.dev"];
  expect(fetchDomains(null, all)).toEqual(["a.dev", "b.dev", "c.dev"]);
  expect(fetchDomains("c.dev", all)).toEqual(["c.dev"]);
  expect(fetchDomains("c.dev, a.dev,zz.dev,c.dev", all)).toEqual(["c.dev", "a.dev"]);
});

test("linkGroups: same-host links grouped by prefix, most first", () => {
  const groups = linkGroups(["https://www.x.dev/site/a", "https://x.dev/site/b", "https://x.dev/about", "https://y.dev/site/c", "https://x.dev/"], "x.dev");
  expect(groups.map((g) => [g.prefix, g.n])).toEqual([
    ["/site/*", 2],
    ["/*", 1],
  ]);
  expect(groups[0].samples).toEqual(["/site/a", "/site/b"]);
});

test("renderPage survives the CLI's 10 s navigation timeout and a session left without a selected page", async () => {
  const timeout = { code: 1, out: 'error: "Error: Navigation timeout of 10000 ms exceeded"\ncode: TIMEOUT\n', err: "" };
  const noPage = { code: 1, out: "error: No page is currently selected\ncode: BROWSER_ERROR\n", err: "" };
  const tabs = "pages[3]{id,url,selected}:\n  1,about:blank,false\n  2,https://x.dev/gallery,false\n  3,https://y.dev/,false\nhelp[2]:\n";
  expect(parsePages(tabs)).toEqual([
    { id: "1", url: "about:blank", selected: false },
    { id: "2", url: "https://x.dev/gallery", selected: false },
    { id: "3", url: "https://y.dev/", selected: false },
  ]);

  const slow = fakeAxi({ opens: [timeout], tabs });
  const data = await renderPage("https://x.dev/gallery", {}, { run: slow.run, allowed: allow });
  expect(data.url).toBe("https://x.dev/gallery");
  expect(slow.calls).toEqual(["open", "pages", "selectpage", "wait", "eval:wall", "eval:head", "eval:part"]);

  const stuck = fakeAxi({ opens: [noPage, { code: 0, out: "page:\n  title: Gallery\n", err: "" }], tabs });
  await renderPage("https://x.dev/gallery", {}, { run: stuck.run, allowed: allow });
  expect(stuck.calls.slice(0, 4)).toEqual(["open", "pages", "selectpage", "open"]); // select any tab, then open again

  const gone = fakeAxi({ opens: [timeout], tabs: "pages[1]{id,url,selected}:\n  1,about:blank,true\n" });
  await expect(renderPage("https://x.dev/gallery", {}, { run: gone.run, allowed: allow })).rejects.toThrow(/open failed: .*Navigation timeout/);
  const broken = fakeAxi({ opens: [{ code: 1, out: 'error: "net::ERR_NAME_NOT_RESOLVED"\n', err: "" }] });
  await expect(renderPage("https://x.dev/", {}, { run: broken.run, allowed: allow })).rejects.toThrow(/open failed: .*ERR_NAME_NOT_RESOLVED/);
});

test("tag_names: false keeps company names from becoming elements; fixed, captured and filter elements stay", () => {
  const sitemap = { urls: [S("https://x.dev/site/food-hero"), S("https://x.dev/site/super-chat"), S("https://x.dev/navbar/acme")] };
  const pattern = { match: ["/site/{name}", "/{element}/{name}"], granularity: "example", status: "hand" };
  const on = scan("x.dev", "x", { pattern, sitemap });
  expect(on.items.map((i) => i.elements)).toEqual([["hero"], ["chat"], ["navbar"]]);
  const off = scan("x.dev", "x", { pattern: { ...pattern, tag_names: false }, sitemap, filters: { elements: { footer: ["https://x.dev/site/super-chat"] } } });
  expect(off.items.map((i) => [i.name, i.elements])).toEqual([
    ["Food Hero", []],
    ["Super Chat", ["footer"]],
    ["Acme — Navbar", ["navbar"]],
  ]);
  expect(off.unmapped).toBe(1);
  expect(() => validatePattern({ ...pattern, tag_names: "no" }, "x.dev")).toThrow(/tag_names/);
});

test("paginate.path: page n is the job's path + the suffix; validated against param", () => {
  expect(pageUrl("https://x.dev/websites", { path: "/page/{n}", max: 9 }, 2)).toBe("https://x.dev/websites/page/2");
  expect(pageUrl("https://x.dev/websites/", { path: "/page/{n}", max: 9 }, 3)).toBe("https://x.dev/websites/page/3");
  expect(pageUrl("https://x.dev/", { path: "/page{n}", max: 9 }, 12)).toBe("https://x.dev/page12");
  expect(pageUrl("https://x.dev/", { path: "/page:{n}", max: 9 }, 2)).toBe("https://x.dev/page:2");
  expect(pageUrl("https://x.dev/fonts?sort=new", { path: "/page/{n}", max: 9 }, 2)).toBe("https://x.dev/fonts/page/2?sort=new");
  expect(pageUrl("https://x.dev/fonts", { param: "p", max: 9 }, 2)).toBe("https://x.dev/fonts?p=2");
  expect(pageUrl("https://x.dev/fonts", { path: "/page/{n}", max: 9 }, 1)).toBe("https://x.dev/fonts");
  const base = { match: "/a/{name}", status: "hand" };
  expect(() => validatePattern({ ...base, paginate: { path: "/page/{n}", max: 40 } }, "a.com")).not.toThrow();
  expect(() => validatePattern({ ...base, paginate: { path: "/page{n}", max: 40 } }, "a.com")).not.toThrow();
  for (const bad of ["page/{n}", "/page/", "/page/{n}/{n}x?", "/page/{n}?x=1", "/{name}/{n}"])
    expect(() => validatePattern({ ...base, paginate: { path: bad, max: 4 } }, "a.com")).toThrow(/paginate\.path/);
  expect(() => validatePattern({ ...base, paginate: { path: "/page/{n}", param: "page", max: 4 } }, "a.com")).toThrow(/not both/);
});

test("paginate.path: a plain job walks /page/N and stops on the first page without a new link", async () => {
  const pattern = { match: "/site/{name}", urls_from: ["/websites"], paginate: { path: "/page/{n}", max: 50 }, status: "hand" };
  const pages = { 1: `<a href="/site/a">a</a>`, 2: `<a href="/site/b">b</a>`, 3: `<a href="/site/b">b</a>` };
  const { asked, deps } = fakePages(pages);
  const r = await fetchFilterJob(filterJobs("x.dev", pattern)[0], { domain: "x.dev", src: "x.dev", pattern, deps });
  expect(asked).toEqual(["https://x.dev/websites", "https://x.dev/websites/page/2", "https://x.dev/websites/page/3"]);
  expect(r).toMatchObject({ fetched: 3, stop: "no-new-links" });
});

test("plain jobs ask robots.txt before each fetch; a disallowed page fails the job", async () => {
  const pattern = { match: "/site/{name}", urls_from: ["/sites"], status: "hand" };
  const { asked, deps } = fakePages({ 1: `<a href="/site/a">a</a>` });
  const r = await fetchFilterJob(filterJobs("x.dev", pattern)[0], { domain: "x.dev", src: "x.dev", pattern, deps: { ...deps, allowed: async () => false } });
  expect(asked).toEqual([]);
  expect(r).toMatchObject({ fetched: 0, failed: 1, error: "robots.txt disallows it" });
});

test("the render session is catalog-render, or a catalog-render-<suffix> for a parallel batch", () => {
  expect(renderSession({})).toBe("catalog-render");
  expect(renderSession({ CATALOG_RENDER_SESSION: "catalog-render-b3" })).toBe("catalog-render-b3");
  for (const bad of ["default", "catalog-shot", "catalog-render-", "catalog-render-B3", "catalog-render-x y"]) expect(() => renderSession({ CATALOG_RENDER_SESSION: bad })).toThrow(/CATALOG_RENDER_SESSION/);
});
