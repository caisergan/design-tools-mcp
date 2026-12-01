#!/usr/bin/env bun
// Naming + url rules of the catalog build (pure functions, no files touched).
import { test, expect } from "bun:test";
import { displayName, addSites, applyOverrides, flags, filterPageProbe, isOwnSubpathEndpoint } from "./build.mjs";
import { normalizeUrl, urlKey, isAssetUrl } from "./lib.mjs";

const entry = (url, name, title = "") => {
  const u = new URL(url);
  const kind = /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(url) ? "repo" : u.pathname === "/" ? "site" : "page";
  return { url, name, title, domain: u.hostname.replace(/^www\./, ""), kind };
};

test("a real source name is kept", () => {
  expect(displayName(entry("https://reactbits.dev", "React Bits", "Whatever — Title"))).toBe("React Bits");
});

test("repos get owner/repo instead of github.com", () => {
  expect(displayName(entry("https://github.com/pbakaus/impeccable", "github.com"))).toBe("pbakaus/impeccable");
});

test("a site takes the title segment that is its own brand, else stays the host", () => {
  expect(displayName(entry("https://navbar.gallery", "navbar.gallery", "Navbar Gallery – Navigation Design Inspiration"))).toBe("Navbar Gallery");
  expect(displayName(entry("https://mobbin.com", "mobbin.com", "Mobbin — UI & UX design inspiration"))).toBe("Mobbin");
  // the first segment is a tagline, not the brand -> keep the host rather than guess
  expect(displayName(entry("https://saaspo.com", "saaspo.com", "Best SaaS Website Designs"))).toBe("saaspo.com");
});

test("a page is named from its title plus its brand", () => {
  expect(displayName(entry("https://beui.dev/components/motion/loader", "beui.dev", "Loader · React motion component · beUI"))).toBe("Loader (beUI)");
});

test("error and bot-wall titles are never names; the path is used instead", () => {
  const e = entry("https://framer.com/marketplace/components/smooth-scroll", "framer.com", "Component unavailable | Framer Marketplace");
  expect(displayName(e)).toBe("Smooth scroll (Framer Marketplace)");
});

test("GitHub paths dedupe case-insensitively, other paths do not", () => {
  expect(urlKey("https://github.com/CapSoftware/Cap")).toBe(urlKey("https://github.com/CapSoftware/cap"));
  expect(urlKey("https://example.com/Docs")).not.toBe(urlKey("https://example.com/docs"));
});

test("normalizeUrl drops tracking, utm_* and markdown leftovers", () => {
  expect(normalizeUrl("https://7ovr.com/?utm_source=x&utm_medium=y&utm_campaign=z")).toBe("https://7ovr.com");
  expect(normalizeUrl("https://a.io/kit?view=explore](https://a.io/kit?view=explore)")).toBe("https://a.io/kit?view=explore");
  expect(normalizeUrl("https://a.io/kit?view=explore%5D%28https%3A%2F%2Fa.io")).toBe("https://a.io/kit?view=explore");
});

test("overrides sites: a domain known only through deep pages gets a site entry before its first page; misuse is refused", () => {
  const page = (url, extra = {}) => ({ ...entry(url, "x"), id: url, categories: ["media"], mentions: 1, origin: "x-community", origins: ["x-community"], ...extra });
  const items = [
    page("https://other.dev/a"),
    page("https://shop.dev/mockups/1-beanie", { mentions: 3 }),
    page("https://shop.dev/mockups/2-screen", { origins: ["awesome-lists", "x-community"], origin: "awesome-lists" }),
    { ...entry("https://has-site.dev/", "Has"), id: "has-site-dev", categories: ["media"], origins: ["curated"] },
    page("https://has-site.dev/deep"),
  ];
  const { added, problems } = addSites(items, {
    "shop.dev": { name: "Shop", desc: "Mockup marketplace", categories: ["media"] },
    "has-site.dev": { name: "Has", desc: "d", categories: ["media"] },
    "nowhere.dev": { name: "N", desc: "d", categories: ["media"] },
    "other.dev": { name: "Other", desc: "d", categories: ["not-a-category"] },
  });
  expect(added).toEqual(["shop-dev"]);
  expect(problems).toEqual([
    "has-site.dev (the domain already has a site entry)",
    "nowhere.dev (no entry on this domain)",
    "other.dev (categories must be 1–2 ids from taxonomy.json)",
  ]);
  const site = items[1];
  expect(site).toEqual({
    id: "shop-dev",
    name: "Shop",
    url: "https://shop.dev",
    domain: "shop.dev",
    kind: "site",
    desc: "Mockup marketplace",
    categories: ["media"],
    mentions: 3,
    origin: "awesome-lists",
    origins: ["awesome-lists", "x-community"],
  });
  expect(items.map((i) => i.id)).toEqual(["https://other.dev/a", "shop-dev", "https://shop.dev/mockups/1-beanie", "https://shop.dev/mockups/2-screen", "has-site-dev", "https://has-site.dev/deep"]);
});

test("kind === page entries never inherit domain-wide registry/llms flags, while keeping owned sub-path registries", () => {
  expect(isOwnSubpathEndpoint("https://coss.com/ui", "https://coss.com/ui/r/registry.json")).toBe(true);
  expect(isOwnSubpathEndpoint("https://coss.com/ui", "https://coss.com/r/registry.json")).toBe(false);
  expect(isOwnSubpathEndpoint("https://coss.com/ui", "https://coss.com/ui-kit/r/registry.json")).toBe(false);
  expect(isOwnSubpathEndpoint("https://skills.sh/blader/humanizer", "https://skills.sh/r/registry.json")).toBe(false);

  const skillPage = {
    ...entry("https://skills.sh/blader/humanizer", "Humanizer"),
    probe: {
      registry: { url: "https://skills.sh/r/registry.json", items: 50, item_status: 404 },
      registry_items: 50,
      registry_status: 200,
      registry_item_status: 404,
      llms: { url: "https://skills.sh/llms.txt", status: 200 },
      preview: { url: "https://skills.sh/blader/humanizer/og.png", type: "image/png" },
    },
    reach: { ok: false, reason: "no-endpoint" },
  };
  expect(filterPageProbe(skillPage, skillPage.probe)).toEqual({
    preview: { url: "https://skills.sh/blader/humanizer/og.png", type: "image/png" },
  });
  expect(flags(skillPage)).toBe(" `unreadable:no-endpoint`");

  // coss.com/ui owns its sub-path registry /ui/r/registry.json, while host-root llms.txt belongs to coss.com
  const cossUi = {
    ...entry("https://coss.com/ui", "coss ui"),
    probe: {
      registry: { url: "https://coss.com/ui/r/registry.json", items: 608, item_status: 200, item_base: "https://coss.com/ui/r" },
      llms: { url: "https://coss.com/llms.txt", status: 200 },
      llms_full: { url: "https://coss.com/llms-full.txt", status: 200 },
      preview: { url: "https://coss.com/ui/og.png", type: "image/png" },
    },
  };
  expect(filterPageProbe(cossUi, cossUi.probe)).toEqual({
    registry: { url: "https://coss.com/ui/r/registry.json", items: 608, item_status: 200, item_base: "https://coss.com/ui/r" },
    preview: { url: "https://coss.com/ui/og.png", type: "image/png" },
  });
  expect(flags(cossUi)).toBe(" `registry:608`");

  // site and repo entries keep host-wide registry and llms flags untouched
  const rootSite = {
    ...entry("https://skills.sh", "skills.sh"),
    probe: { registry: { url: "https://skills.sh/r/registry.json", items: 50 }, llms: { url: "https://skills.sh/llms.txt" } },
  };
  expect(flags(rootSite)).toBe(" `registry:50 llms.txt`");
});

test("isAssetUrl never drops canonical GitHub repo URLs ending in .js/.css while still catching real assets", () => {
  expect(isAssetUrl("https://github.com/chartjs/Chart.js")).toBe(false);
  expect(isAssetUrl("https://github.com/animate-css/animate.css")).toBe(false);
  expect(isAssetUrl("https://cdn.example.com/app.js")).toBe(true);
  expect(isAssetUrl("https://cdn.example.com/styles.css")).toBe(true);
  expect(isAssetUrl("https://github.com/chartjs/Chart.js/blob/master/src/index.js")).toBe(true);
});

test("applyOverrides applies explicit type even when metadata === missing", () => {
  const missingRepo = {
    ...entry("https://github.com/google-labs-code/stitch-skills", "google-labs-code/stitch-skills"),
    id: "github-com-google-labs-code-stitch-skills",
    categories: ["design-rules"],
    metadata: "missing",
  };
  const okRepo = {
    ...entry("https://github.com/o/r", "o/r"),
    id: "github-com-o-r",
    categories: ["components"],
    metadata: "ok",
    type: "tool",
  };
  const overrides = {
    items: {
      "github-com-google-labs-code-stitch-skills": { type: "agent-skill" },
      "github-com-o-r": { type: "component-library", name: "Override Name" },
    },
  };
  applyOverrides([missingRepo, okRepo], { file: overrides, afterMetadata: true });
  expect(missingRepo.type).toBe("agent-skill");
  expect(okRepo.type).toBe("component-library");
  expect(okRepo.name).toBe("Override Name");
});
