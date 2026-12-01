#!/usr/bin/env bun
// Page records → item fields (brief 30 part 2): site suffixes, boilerplate, the description an item takes, its image, dead
// pages, and tagging from a description's head noun. No network, no corpus: records are built here.
import { test, expect } from "bun:test";
import { siteSuffixes, stripSuffix, hostProfile, pageDescription, pageImage, headPhrase, descTags, applyPageInfo, BOILER_MIN } from "./page-info.mjs";

const page = (over = {}) => ({ status: 200, at: "2026-10-13", ...over });
const NO_OVERRIDES = { assetDomains: new Set(), components: {} };

test("siteSuffixes / stripSuffix: a trailing segment on most of a host's titles is the site's name; it is cut, repeatedly", () => {
  const recs = ["Linear", "Stripe", "Vercel", "Arc"].map((n) => page({ title: `${n} | Admire The Web`, og_title: `${n} – Admire The Web` }));
  const s = siteSuffixes(recs, ["Admire the web"]);
  expect(s.has("admire the web")).toBe(true);
  expect(stripSuffix("Linear | Admire The Web", s)).toBe("Linear");
  expect(stripSuffix("Aeria — Templates | Admire The Web", new Set(["admire the web", "templates"]))).toBe("Aeria");
  expect(stripSuffix("Read-only | Copy", s)).toBe("Read-only | Copy"); // not a site suffix: kept
  // a segment on only a few pages is not the site's name
  expect(siteSuffixes([page({ title: "A | Hero" }), ...["B", "C", "D", "E", "F", "G", "H"].map((n) => page({ title: n }))]).has("hero")).toBe(false);
});

test("pageDescription: boilerplate, the site's own line, the title again and short texts are refused; the rarer description wins", () => {
  const pages = {
    a: page({ title: "Linear | Gallery", description: "Daily inspiration from around the web.", og_description: "Linear's site: a calm product page with a dark hero and a dense feature grid." }),
    b: page({ title: "Stripe | Gallery", description: "Daily inspiration from around the web." }),
    c: page({ title: "Arc | Gallery", description: "Daily inspiration from around the web." }),
    d: page({ title: "Chettalbury Font | Gallery", description: "Chettalbury Font | Gallery" }),
    e: page({ title: "Tiny | Gallery", description: "A small one." }),
    f: page({ title: "Home | Gallery", description: "The best gallery of curated websites on the internet." }),
    g: page({ title: "Split pricing table with a yearly toggle | Gallery", description: "Daily inspiration from around the web." }),
  };
  const profile = hostProfile(pages, { names: ["Gallery"] });
  expect(profile.texts.get("daily inspiration from around the web")).toBeGreaterThanOrEqual(BOILER_MIN);
  const opts = { siteLines: ["The best gallery of curated websites on the internet."], siteWords: ["Gallery"] };
  expect(pageDescription(pages.a, profile, { ...opts, name: "Linear" })).toEqual({ text: "Linear's site: a calm product page with a dark hero and a dense feature grid.", from: "og_description" });
  expect(pageDescription(pages.b, profile, { ...opts, name: "Stripe" })).toEqual({ none: "boilerplate" });
  expect(pageDescription(pages.d, profile, { ...opts, name: "Chettalbury Font" })).toEqual({ none: "title again" });
  expect(pageDescription(pages.e, profile, { ...opts, name: "Tiny" })).toEqual({ none: "too short" });
  expect(pageDescription(pages.f, profile, { ...opts, name: "Home" })).toEqual({ none: "site line" });
  // boilerplate description, but the title says more than the item's name: the title is used
  expect(pageDescription(pages.g, profile, { ...opts, name: "Pricing 12" })).toEqual({ text: "Split pricing table with a yearly toggle", from: "title" });
  expect(pageDescription(page({ status: 404 }), profile, opts)).toEqual({ none: "no page" });
});

test("pageImage: a site-wide image is not the item's; a url that answered an image is its own preview", () => {
  const pages = {
    a: page({ image: "https://cdn.example/a.png" }),
    b: page({ image: "https://cdn.example/logo.png" }),
    c: page({ image: "https://cdn.example/logo.png" }),
    d: page({ image: "https://cdn.example/logo.png" }),
  };
  const profile = hostProfile(pages);
  expect(pageImage(pages.a, profile)).toBe("https://cdn.example/a.png");
  expect(pageImage(pages.b, profile)).toBeNull();
  expect(pageImage(page({ type: "image/jpeg", final: "https://x.example/shot.jpg" }), profile)).toBe("https://x.example/shot.jpg");
  expect(pageImage(page({ wall: true, image: "https://cdn.example/w.png" }), profile)).toBeNull();
});

test("headPhrase: what the thing is, up to the first clause or preposition", () => {
  expect(headPhrase("A restrained, single-row navigation bar that balances brand and links.")).toBe("A restrained, single-row navigation bar");
  expect(headPhrase("Stacked avatar row with a +N overflow chip.")).toBe("Stacked avatar row");
  expect(headPhrase("Notion is a digital workspace that lets teams …")).toBe("Notion");
  expect(headPhrase("Koulen is a Khmer font for headlines and banner designs.")).toBe("Koulen");
});

test("descTags: never asset, icon, font or rules entries, nor galleries of sites; component kits and section galleries yes", () => {
  expect(descTags({ type: "component-library", categories: ["components"] })).toBe(true);
  expect(descTags({ type: "gallery", categories: ["inspiration", "sections"] })).toBe(true);
  expect(descTags({ type: "gallery", categories: ["inspiration"] })).toBe(false);
  for (const type of ["asset-library", "icon-set", "font-foundry", "design-rules"]) expect(descTags({ type, categories: ["components"] })).toBe(false);
});

test("applyPageInfo: descriptions, images, dead pages out (registry items keep themselves), a dead host kept, safe tags", () => {
  const parent = { id: "kit", name: "Kit", domain: "kit.example", type: "component-library", categories: ["components"] };
  const caches = {
    "kit.example": {
      "https://kit.example/a": page({ description: "Stacked avatar row with a +N overflow chip.", image: "https://cdn.kit/a.png" }),
      "https://kit.example/b": page({ description: "A gift card management interface with balance lookup and history." }),
      "https://kit.example/c": page({ status: 404 }),
      "https://kit.example/r": page({ status: 410 }),
      "https://kit.example/d": page({ description: "Pricing table and FAQ with a comparison grid." }),
      ...Object.fromEntries(Array.from({ length: 12 }, (_, k) => [`https://kit.example/x${k}`, page({ description: `Item number ${k} with its own words here.` })])),
    },
    "gone.example": { "https://gone.example/1": page({ status: 404 }), "https://gone.example/2": page({ status: 404 }), "https://gone.example/3": page({ description: "One page still answers with words." }) },
  };
  const item = (id, url, extra = {}) => ({ id: `kit/${id}`, parent: "kit", name: id, url, elements: [], variants: {}, access: "page", from: "sitemap", ...extra });
  const items = [
    item("a", "https://kit.example/a#top"),
    item("b", "https://kit.example/b"),
    item("c", "https://kit.example/c"),
    item("r", "https://kit.example/r", { from: "registry", access: "code" }),
    item("d", "https://kit.example/d"),
    item("own", "https://kit.example/a", { description: "Its registry description" }),
    item("g1", "https://gone.example/1"),
    item("g2", "https://gone.example/2"),
    item("g3", "https://gone.example/3"),
    ...Array.from({ length: 12 }, (_, k) => item(`x${k}`, `https://kit.example/x${k}`)),
  ];
  const { items: out, stats, deadHosts } = applyPageInfo(items, { pagesOf: (h) => caches[h] || {}, parent, siteLines: [], overrides: NO_OVERRIDES, reg: "kit.example" });
  const byId = new Map(out.map((i) => [i.id, i]));
  expect(byId.has("kit/c")).toBe(false); // 1 of 17 read kit.example pages dead: out
  expect(byId.get("kit/r").url).toBeUndefined(); // a registry item stays, without its dead page
  expect(byId.get("kit/a")).toMatchObject({ description: "Stacked avatar row with a +N overflow chip.", desc_from: "page", image: "https://cdn.kit/a.png", elements: ["avatar"] });
  expect(byId.get("kit/b").elements).toEqual([]); // "gift card management interface": card is not its head noun
  expect(byId.get("kit/d").elements).toEqual(["pricing"]); // the phrase stops at "and": "Pricing table"
  expect(byId.get("kit/own")).toMatchObject({ description: "Its registry description", image: "https://cdn.kit/a.png" });
  expect(byId.get("kit/own").desc_from).toBeUndefined();
  expect(deadHosts).toEqual([{ host: "gone.example", dead: 2, read: 3 }]); // 2 of 3 > 20 %: kept for a pattern review
  expect(byId.has("kit/g1")).toBe(true);
  expect(stats).toMatchObject({ dead: 1, dead_urls: 1, images: 2, tagged: ["kit/a", "kit/d"] });
  // tag_names: false keeps every page's elements as they were
  const again = applyPageInfo(items.map((i) => ({ ...i, description: i.id === "kit/own" ? i.description : undefined, elements: [] })), {
    pagesOf: (h) => caches[h] || {},
    parent,
    pattern: { tag_names: false },
    overrides: NO_OVERRIDES,
    reg: "kit.example",
  });
  expect(again.stats.tagged).toEqual([]);
});
