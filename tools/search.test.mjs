#!/usr/bin/env bun
// loadIndex: the prebuilt index is used only when it was built from the same catalog entries; Phase 2B record fields.
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, packIndex, loadIndex, catalogFingerprint, createSearch } from "./search.mjs";

const entries = [{ id: "a", name: "Navbar Gallery", url: "https://navbar.gallery", domain: "navbar.gallery", categories: ["section-gallery"], desc: "navbars" }];
const items = [{ id: "a/x", parent: "a", name: "Mega menu", url: "https://navbar.gallery/x", elements: ["navbar"], variants: {}, access: "page", granularity: "example", from: "sitemap" }];

function files(index) {
  const dir = mkdtempSync(join(tmpdir(), "search-index-test-"));
  const file = join(dir, "search-index.json");
  const catalogFile = join(dir, "catalog.json");
  writeFileSync(catalogFile, JSON.stringify({ items: entries }));
  writeFileSync(file, JSON.stringify(packIndex(index)));
  return { file, catalogFile };
}

test("an index built from the same entries loads even when catalog.json is newer on disk", () => {
  const { file, catalogFile } = files(buildIndex(entries, items));
  const later = new Date(Date.now() + 60_000);
  utimesSync(catalogFile, later, later); // a git checkout / clone touches catalog.json after the build
  const idx = loadIndex(entries, { file, catalogFile });
  expect(idx).not.toBeNull();
  expect(idx.catalog).toBe(catalogFingerprint(entries));
});

test("an index built from other entries is not used", () => {
  const { file, catalogFile } = files(buildIndex(entries, items));
  expect(loadIndex([{ ...entries[0], desc: "changed" }], { file, catalogFile })).toBeNull();
});

test("an index without a fingerprint falls back to the file times", () => {
  const { catalog, ...old } = buildIndex(entries, items);
  const { file, catalogFile } = files(old);
  const earlier = new Date(Date.now() - 60_000);
  utimesSync(catalogFile, earlier, earlier);
  expect(loadIndex(entries, { file, catalogFile })).not.toBeNull();
  const later = new Date(Date.now() + 60_000);
  utimesSync(catalogFile, later, later);
  expect(loadIndex(entries, { file, catalogFile })).toBeNull();
});

// ---------------------------------------------------------------- Phase 2B: record fields, hint elements

const site = (id, over = {}) => ({ id, name: id, url: `https://${id}.test`, domain: `${id}.test`, kind: "site", categories: ["components"], desc: "", ...over });
const rank = (entries, q, f = {}) => {
  const S = createSearch(entries, buildIndex(entries, []));
  return S.rank(q, f).ranked.map((r) => ({ id: S.entryOf(r.d).id, fields: r.matched.map(([, field]) => field) }));
};

test("a record's keywords are a field of their own; its X labels are no longer indexed", () => {
  const entries = [
    site("rec", { metadata: "ok", keywords: ["frosted glass navbar"], labels: ["zebra"], contains: ["ninety widgets"], type: "gallery" }),
    site("plain", { labels: ["zebra"], keywords: ["frosted"] }), // no record: keywords are not read, labels are
  ];
  expect(rank(entries, "frosted")).toEqual([{ id: "rec", fields: ["keywords"] }]);
  expect(rank(entries, "zebra").map((r) => r.id)).toEqual(["plain"]);
  expect(rank(entries, "ninety")).toEqual([{ id: "rec", fields: ["contains"] }]);
  expect(rank(entries, "gallery", {}).map((r) => r.id)).toEqual(["rec"]); // the record's type label
});

test("weak hint elements filter but do not rank; strong ones do both", () => {
  const entries = [site("strong", { elements: ["navbar"], elements_from: "hints" }), site("weak", { elements: ["navbar"], elements_weak: ["navbar"], elements_from: "hints" })];
  expect(rank(entries, "", { element: "navbar" }).map((r) => r.id).sort()).toEqual(["strong", "weak"]);
  expect(rank(entries, "navbar").map((r) => r.id)).toEqual(["strong"]);
});

test("an entry without a record indexes exactly its source fields", () => {
  const plain = site("plain", { desc: "Navbar kit", about: "Long about", labels: ["navs"], elements: ["navbar"] });
  const a = buildIndex([plain], []);
  const b = buildIndex([{ ...plain, metadata: "missing", keywords: ["x"], contains: ["y"], type: "gallery", variants: { navbar: ["dock"] } }], []);
  expect(b.postings).toEqual(a.postings);
});

// ---------------------------------------------------------------- brief 19: ranking after the records

test("a record's elements rank fully only when its name or summary names them; listed ones still match and filter", () => {
  const entries = [
    site("onepager", { metadata: "ok", kind: "page", name: "Kevin", desc: "One-pager for a mockup tool", elements: ["hero", "cta", "pricing", "footer"] }),
    // same number of elements, and neither says "cta": only the element tags match, so what the summary names decides
    site("shelf", { metadata: "ok", name: "Conversion Shelf", desc: "Gallery of 500 call-to-action sections", elements: ["cta", "button", "form", "modal"] }),
  ];
  const r = rank(entries, "cta");
  expect(r.map((x) => x.id)).toEqual(["shelf", "onepager"]);
  expect(r[1].fields).toEqual(["element"]); // a listed element is shown as an element match
  expect(rank(entries, "", { element: "footer" }).map((x) => x.id)).toEqual(["onepager"]);
});

test("a synonym counts no more than the typed word, however rare it is", () => {
  const filler = [1, 2, 3].map((n) => site(`f${n}`, { desc: "shadcn blocks" }));
  const entries = [site("radix-repo", { desc: "radix primitives kit" }), site("shadcn-kit", { desc: "shadcn primitives kit" }), ...filler];
  expect(rank(entries, "shadcn")[0].id).toBe("shadcn-kit");
});

test("a plain word counts less than a taxonomy concept in the same query", () => {
  const entries = [site("a", { desc: "startup ideas" }), site("b", { desc: "logo gallery" })];
  const [first, second] = createSearch(entries, buildIndex(entries, [])).rank("logo startup").ranked;
  expect(first.d).toBe(1);
  expect(second.score / first.score).toBeLessThan(0.75); // equal matches, but "startup" is a plain word

});

test("an unreadable entry with mapped pages gets the readable prior", () => {
  const entries = [site("bare", { desc: "navbar shots", reach: { ok: false } }), site("mapped", { desc: "navbar shots", reach: { ok: false } })];
  const items = [{ id: "mapped/zzz", parent: "mapped", name: "Zzz", url: "https://mapped.test/zzz", elements: [], variants: {}, access: "page", granularity: "example", from: "sitemap" }];
  const S = createSearch(entries, buildIndex(entries, items));
  expect(S.rank("navbar shots", { scope: "entries" }).ranked.map((r) => S.entryOf(r.d).id)).toEqual(["mapped", "bare"]);
});

// ---------------------------------------------------------------- brief 19b: navigational queries

const ids = (entries, q) => rank(entries, q).map((x) => x.id);

test("a query that is an entry's name, domain, repo name or former name puts that entry first", () => {
  const entries = [
    site("plate", { kind: "repo", name: "Plate", desc: "radix editor on radix primitives, radix ui themes and radix icons", about: "radix radix" }),
    site("radix", { name: "Radix UI", domain: "radix-ui.com", desc: "Unstyled accessible primitives" }),
    site("motionlib", { name: "Motion", domain: "motion.dev", desc: "Animation library", about: "Production animation library (successor to Framer Motion) for React" }),
    site("fm-kit", { desc: "framer motion components built with framer motion", about: "framer motion" }),
  ];
  expect(ids(entries, "radix ui")[0]).toBe("radix");
  expect(ids(entries, "Radix-UI")[0]).toBe("radix");
  expect(ids(entries, "radix-ui.com")[0]).toBe("radix");
  expect(ids(entries, "radx ui")[0]).toBe("radix"); // one-letter typo
  expect(ids(entries, "motion.dev")[0]).toBe("motionlib");
  expect(ids(entries, "framer motion")[0]).toBe("motionlib");
  expect(ids(entries, "framer motion components")[0]).toBe("fm-kit"); // an old name counts only as the whole query
});

test("a name made of design vocabulary, or a page named like a product, is not a navigational match", () => {
  const entries = [
    site("named", { name: "Icon Library", desc: "a framer template" }),
    site("icons", { categories: ["icons"], desc: "open source icon library with 3000 icons", keywords: ["icon library"], metadata: "ok" }),
    site("fm-page", { kind: "page", name: "Framer Motion", desc: "dictionary entry" }),
    site("fm-kit", { name: "Framer Motion Kit", desc: "framer motion components built with framer motion", about: "framer motion" }),
  ];
  expect(ids(entries, "icon library")[0]).toBe("icons");
  expect(ids(entries, "framer motion")[0]).toBe("fm-kit"); // the page would be first if its name counted as navigational
});

// ---------------------------------------------------------------- filters only (brief 20b): ranked, not A–Z

const fx = (() => {
  const entry = (id, name, desc, categories, extra = {}) => ({ id, name, url: `https://${id}.dev`, domain: `${id}.dev`, kind: "site", desc, categories, ...extra });
  const entries = [
    entry("aardvark", "Aardvark Archive", "Branding archive with agency credits", ["inspiration", "fonts"]),
    entry("bento", "Bento Blocks", "Free typeface library of open fonts", ["fonts"]),
    entry("kit", "Kit UI", "React component library with navbars", ["components"], { elements: ["navbar"] }),
    entry("zed", "Zed Fonts", "Font foundry selling variable fonts", ["fonts"]),
    entry("orbit", "Orbit", "Animated React blocks", ["components"]),
  ];
  const item = (parent, slug, name, extra = {}) => ({ id: `${parent}/${slug}`, parent, name, slug, url: `https://${parent}.dev/${slug}`, elements: [], variants: {}, access: "page", granularity: "page", from: "sitemap", ...extra });
  const items = [
    ...["1", "2", "3", "4", "5"].map((n) => item("kit", `app-header-${n}`, `App Header ${n}`, { elements: ["navbar"], access: "code", granularity: "variant" })),
    item("kit", "navbar", "Navbar", { elements: ["navbar"], access: "code", granularity: "variant", description: "Responsive navbar" }),
    ...["0001", "0002", "0003"].map((n) => item("aardvark", `p${n}`, `${n} Project`)),
    ...["11 Sans", "22 Serif", "33 Mono"].map((n) => item("zed", n.toLowerCase().replace(" ", "-"), n)),
    item("bento", "aa-grotesk", "Aa Grotesk"),
    item("orbit", "orbit-header", "Orbit Animated Sticky Glass Header Bar With Search", { elements: ["navbar"], access: "code", granularity: "variant" }),
  ];
  return { entries, items, S: createSearch(entries, buildIndex(entries, items)) };
})();
const names = (ranked) => ranked.map((r) => (fx.S.isItem(r.d) ? fx.S.itemOf(r.d).name : fx.entries[r.d].name));

test("a category alone ranks the entries it is about first, not by name; items no concept scores are spread over entries", () => {
  const { ranked } = fx.S.rank("", { category: "fonts" });
  const got = names(ranked);
  // the counts never change: every doc that passes, once
  expect(got.length).toBe(3 + 7);
  expect(new Set(ranked.map((r) => r.d)).size).toBe(ranked.length);
  // the font foundry and the typeface library before the branding archive that lists fonts second
  expect(got.slice(0, 3)).toEqual(["Zed Fonts", "Bento Blocks", "Aardvark Archive"]);
  // items carry no category: they come after, one per entry per round, best-ranked entry first, each in source order
  expect(got.slice(3)).toEqual(["11 Sans", "Aa Grotesk", "0001 Project", "22 Serif", "0002 Project", "33 Mono", "0003 Project"]);
  expect(ranked.every((r) => r.matched.length === 0)).toBe(true); // the implicit words are not the agent's
  for (let i = 1; i < ranked.length; i++) expect(ranked[i].score).toBeLessThanOrEqual(ranked[i - 1].score);
});

test("an element alone ranks by the element concept, at most two items of one entry per round", () => {
  const { ranked } = fx.S.rank("", { scope: "items", element: "navbar" });
  const got = names(ranked);
  expect(got).toHaveLength(7);
  expect(got[0]).toBe("Navbar"); // named after the element, not "App Header 1"
  // Kit UI has six navbar items, Orbit one: Orbit's comes within the first three, after at most two of Kit's
  expect(got.slice(0, 3)).toContain("Orbit Animated Sticky Glass Header Bar With Search");
  expect(got.slice(0, 3).filter((n) => !n.startsWith("Orbit"))).toHaveLength(2);
  expect(new Set(got)).toEqual(new Set(["Navbar", "Orbit Animated Sticky Glass Header Bar With Search", ...["1", "2", "3", "4", "5"].map((n) => `App Header ${n}`)]));
});

test("inside one site (a registry filter) the listing stays its directory: prior, then name", () => {
  const got = names(fx.S.rank("", { scope: "items", registry: "zed" }).ranked);
  expect(got).toEqual(["11 Sans", "22 Serif", "33 Mono"]);
  const kit = names(fx.S.rank("", { scope: "items", registry: "kit" }).ranked);
  expect(kit).toEqual([...["1", "2", "3", "4", "5"].map((n) => `App Header ${n}`), "Navbar"]);
});

test("a query still ranks the way it did: filters only change query-less calls", () => {
  const q = fx.S.rank("fonts", { category: "fonts" }).ranked;
  expect(q.every((r) => r.matched.length > 0)).toBe(true);
  expect(names(q)[0]).toBe("Zed Fonts");
});
