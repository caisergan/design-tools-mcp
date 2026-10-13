#!/usr/bin/env bun
// Naming + url rules of the catalog build (pure functions, no files touched).
import { test, expect } from "bun:test";
import { displayName, addSites } from "./build.mjs";
import { normalizeUrl, urlKey } from "./lib.mjs";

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
