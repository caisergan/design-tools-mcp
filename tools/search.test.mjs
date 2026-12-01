#!/usr/bin/env bun
// loadIndex: the prebuilt index is used only when it was built from the same catalog entries; Phase 2B record fields.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, packIndex, unpackIndex, writeIndexFiles, loadIndex, catalogFingerprint, createSearch, descriptionsFile, descriptionReader, encodePostings, decodePostings, frameworkOf, INDEX_SCHEMA } from "./search.mjs";

const entries = [{ id: "a", name: "Navbar Gallery", url: "https://navbar.gallery", domain: "navbar.gallery", categories: ["section-gallery"], desc: "navbars" }];
const items = [{ id: "a/x", parent: "a", name: "Mega menu", url: "https://navbar.gallery/x", elements: ["navbar"], variants: {}, access: "page", granularity: "example", from: "sitemap" }];

function files(index) {
  const dir = mkdtempSync(join(tmpdir(), "search-index-test-"));
  const file = join(dir, "search-index.json");
  const catalogFile = join(dir, "catalog.json");
  writeFileSync(catalogFile, JSON.stringify({ items: entries }));
  writeIndexFiles(index, file);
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

// ---------------------------------------------------------------- brief 25: the on-disk form (schema 7)

// what unpackIndex() gives back: no descriptions (the side file has them), posting lists as Int32Arrays
const unpacked = (idx) => ({ ...idx, items: idx.items.map(({ description, ...r }) => r), postings: Object.fromEntries(Object.entries(idx.postings).map(([t, p]) => [t, Int32Array.from(p)])) });
const roundTrip = (idx) => {
  const { index, descriptions } = packIndex(idx);
  return { packed: JSON.parse(JSON.stringify(index)), descriptions };
};
const groupOf = (packed, parent) => packed.items.find((g) => g[0] === parent);

const fxEntries = ["a-com", "b-io", "c-dev", "d-net"].map((id) => ({ id, domain: id.replace("-", "."), name: id, desc: "", categories: ["components"], labels: [] }));
const fxItems = [
  // a registry: urls and install urls are prefix + id suffix / registry name + suffix, names the title-cased suffix
  ...["radio-group", "select", "date-picker"].map((s) => ({ id: `a-com/${s}`, parent: "a-com", name: s.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" "), names: [s], access: "code", granularity: "variant", from: "registry", url: `https://www.a.com/docs/${s}`, install_url: `https://a.com/r/${s}.json`, elements: [], variants: {}, description: `The ${s}.` })),
  { id: "a-com/odd", parent: "a-com", name: "Odd One", names: ["odd-v2"], access: "code", granularity: "variant", from: "registry", url: "https://www.a.com/elsewhere/odd", install_url: "https://a.com/r/odd-v2.json", elements: [], variants: {} },
  { id: "a-com/no-page", parent: "a-com", name: "No Page", names: ["no-page"], access: "code", granularity: "variant", from: "registry", install_url: "https://a.com/r/no-page.json", elements: [], variants: {} },
  // a gallery whose urls follow the slug, not the id
  ...["one", "two"].map((s) => ({ id: `b-io/${s}-shot`, parent: "b-io", name: `Shot ${s}`, slug: s, access: "page", granularity: "example", from: "sitemap", url: `https://b.io/shots/${s}/`, elements: [], variants: {}, auto: true })),
  // no template fits: plain urls on several hosts, names the suffix itself
  ...["x-1", "y-2"].map((s, n) => ({ id: `c-dev/${s}`, parent: "c-dev", name: s, access: "page", granularity: "page", from: "llms", url: n ? `https://c.dev/${s}` : `https://other.host/p/q`, elements: [], variants: {} })),
  // an item without a name: a derived name would invent one, so the group keeps the plain form
  ...["alpha", "beta", "gamma"].map((s) => ({ id: `d-net/${s}`, parent: "d-net", ...(s === "beta" ? {} : { name: s[0].toUpperCase() + s.slice(1) }), access: "page", granularity: "page", from: "sitemap", url: `https://d.net/${s}`, elements: [], variants: {} })),
];

test("schema 7 round trip: derived urls, install urls and names are left out where they fit, and come back exactly", () => {
  const idx = buildIndex(fxEntries, fxItems);
  const { packed } = roundTrip(idx);
  expect(packed.schema).toBe(INDEX_SCHEMA);
  expect(unpackIndex(packed)).toEqual(unpacked(idx));
  const [, , , recs, derive] = groupOf(packed, "a-com");
  // install urls follow the registry name (odd-v2 too), page urls the id suffix
  expect(derive).toEqual({ url: ["https://www.a.com/docs/", "i", ""], install_url: ["https://a.com/r/", "ns", ".json"], name: "title" });
  expect(recs[0]).toEqual({ i: "radio-group", ns: ["radio-group"] }); // everything else is derived or a group default
  expect(recs[3]).toEqual({ i: "odd", n: "Odd One", u: "/elsewhere/odd", ns: ["odd-v2"] }); // off-template: stored
  expect(recs[4]).toEqual({ i: "no-page", ns: ["no-page"], "-url": 1 }); // no url although the group derives one
  expect(groupOf(packed, "b-io")[4]).toEqual({ url: ["https://b.io/shots/", "s", "/"] });
  expect(groupOf(packed, "c-dev")[4]).toEqual({ name: "id" });
  expect(groupOf(packed, "c-dev")[3].map((r) => r.u)).toEqual(["/p/q", "https://c.dev/y-2"]); // two origins, one url each
});

test("a group whose records would not come back exactly keeps the plain form", () => {
  const { packed } = roundTrip(buildIndex(fxEntries, fxItems));
  const [, , , recs, derive] = groupOf(packed, "d-net");
  expect(derive).toEqual({});
  expect(recs.map((r) => r.n)).toEqual(["Alpha", undefined, "Gamma"]);
  expect(unpackIndex(packed).items.find((i) => i.id === "d-net/beta").name).toBeUndefined();
});

test("posting lists: self-delimiting digits, JSON-safe, every number back", () => {
  const p = [0, 1, 1, 63, 64, 2047, 64, 1727, 1728, 100_000, 99_999_999, 3, 100_001, 1, 0];
  const s = encodePostings(p);
  expect(s).not.toMatch(/[\\",\s]/);
  expect(JSON.parse(JSON.stringify(s))).toBe(s);
  expect(Array.from(decodePostings(s))).toEqual(p);
  const idx = buildIndex(fxEntries, fxItems);
  const P = unpackIndex(roundTrip(idx).packed).postings;
  expect(Object.keys(P)).toEqual(Object.keys(idx.postings)); // the same terms in the same order (the fuzzy vocabulary)
  for (const t of Object.keys(idx.postings)) expect(Array.from(P[t])).toEqual(idx.postings[t]);
});

test("a loaded index ranks exactly as the one built in memory", () => {
  const idx = buildIndex(fxEntries, fxItems);
  const a = createSearch(fxEntries, idx);
  const b = createSearch(fxEntries, unpackIndex(roundTrip(idx).packed));
  for (const q of ["radio group", "shot", "odd", "datepicker", "selectt", ""]) expect(b.rank(q).ranked).toEqual(a.rank(q).ranked);
});

test("descriptions: read lazily from the side file, a chunk at a time and cached; a missing or rewritten side file is no descriptions", () => {
  const many = Array.from({ length: 300 }, (_, n) => ({ id: `a-com/c${String(n).padStart(3, "0")}`, parent: "a-com", name: `C${n}`, access: "code", granularity: "variant", from: "registry", elements: [], variants: {}, description: `${n} `.repeat(120) }));
  const items = [...many, ...fxItems.filter((i) => i.parent !== "a-com")];
  const idx = buildIndex(fxEntries, items);
  const { index, descriptions } = packIndex(idx);
  expect(index.descriptions.groups["a-com"].length).toBeGreaterThan(10); // ~200-char descriptions, ~4 kB a chunk
  expect(index.descriptions.groups["b-io"]).toBeUndefined(); // a group without descriptions has no chunk
  const dir = mkdtempSync(join(tmpdir(), "search-desc-test-"));
  const side = join(dir, "x.descriptions.json");
  writeFileSync(side, descriptions);
  expect(JSON.parse(readFileSync(side, "utf8")).stamp).toBe(index.descriptions.stamp); // the side file is plain JSON too
  const logs = [];
  const reader = descriptionReader(index.descriptions, side, { cache: 1, log: (m) => logs.push(m) });
  const byId = new Map(idx.items.map((i) => [i.id, i]));
  for (const i of idx.items) expect(reader.get(i)).toBe(byId.get(i.id).description ?? null); // clipped to 200 like the index was
  expect(reader.get({ id: "zz-top/x", parent: "zz-top" })).toBeNull(); // an unknown group
  expect(reader.get({ id: "a-com/zzz", parent: "a-com" })).toBeNull(); // an unknown item
  // a side file another build rewrote (its stamp): the one cached chunk (cache: 1) still answers, a chunk read now is no description
  const last = many.at(-1);
  expect(reader.get(last)).toBe(byId.get(last.id).description);
  writeFileSync(side, descriptions.replaceAll(index.descriptions.stamp, "0".repeat(16)));
  expect(reader.get(last)).toBe(byId.get(last.id).description);
  expect(reader.get(many[0])).toBeNull();
  expect(logs).toEqual([`design-resources: item descriptions unavailable — ${side}: written by another build`]);
  // the right file again: read through the open handle; after close() the next read opens it again
  writeFileSync(side, descriptions);
  expect(reader.get(many[0])).toBe(byId.get(many[0].id).description);
  reader.close();
  expect(reader.get(many[150])).toBe(byId.get(many[150].id).description); // another chunk
  reader.close();
  // no side file: no description, one log line
  rmSync(side);
  const none = descriptionReader(index.descriptions, side, { log: (m) => logs.push(m) });
  expect(none.get(many[0])).toBeNull();
  expect(none.get(many[200])).toBeNull();
  expect(logs).toHaveLength(2);
  expect(logs[1]).toContain("item descriptions unavailable");
});

test("loadIndex: no side file, another build's side file or an older schema → null (the caller builds or keeps its state)", () => {
  const idx = buildIndex(entries, [{ ...items[0], description: "Mega menu with columns" }]);
  const { file, catalogFile } = files(idx);
  const loaded = loadIndex(entries, { file, catalogFile });
  expect(createSearch(entries, loaded).description(loaded.items[0])).toBe("Mega menu with columns");
  const side = descriptionsFile(file);
  const good = readFileSync(side, "utf8");
  writeFileSync(side, packIndex(buildIndex(entries, items)).descriptions); // no description at all: another stamp
  expect(loadIndex(entries, { file, catalogFile })).toBeNull();
  rmSync(side);
  expect(loadIndex(entries, { file, catalogFile })).toBeNull();
  writeFileSync(side, good);
  expect(loadIndex(entries, { file, catalogFile })).not.toBeNull();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), schema: 6 })); // a schema-6 file on disk
  expect(loadIndex(entries, { file, catalogFile })).toBeNull();
});

test("an index built in memory answers descriptions from its items", () => {
  const S = createSearch(fxEntries, buildIndex(fxEntries, fxItems));
  expect(S.description(S.items[0])).toBe("The radio-group.");
  expect(S.description(S.items[3])).toBeNull();
});

test("page images (brief 30): in the side file with the description, a preview flag in the record, read only when flagged", () => {
  const pageItems = [
    { ...items[0], id: "a/x", description: "Mega menu with columns", desc_from: "page", image: "https://cdn.test/x.png" },
    { ...items[0], id: "a/y", name: "Plain", image: "https://cdn.test/y.webp" }, // an image, no description
    { ...items[0], id: "a/z", name: "Bare" },
  ];
  const { file, catalogFile } = files(buildIndex(entries, pageItems));
  const loaded = loadIndex(entries, { file, catalogFile });
  const S = createSearch(entries, loaded);
  const [x, y, z] = loaded.items;
  expect([x.preview, y.preview, z.preview]).toEqual([true, true, undefined]);
  expect(x.image).toBeUndefined(); // the url is not in the hot index
  expect([S.image(x), S.image(y), S.image(z)]).toEqual(["https://cdn.test/x.png", "https://cdn.test/y.webp", null]);
  expect([S.description(x), S.description(y), S.description(z)]).toEqual(["Mega menu with columns", null, null]);
  const side = JSON.parse(readFileSync(descriptionsFile(file), "utf8"));
  expect(side.chunks[0][1]).toEqual({ x: ["Mega menu with columns", "https://cdn.test/x.png"], y: ["", "https://cdn.test/y.webp"] });
  // built in memory: the same answers from the items
  const M = createSearch(entries, buildIndex(entries, pageItems));
  expect([M.image(M.items[0]), M.image(M.items[2])]).toEqual(["https://cdn.test/x.png", null]);
});

test("page descriptions (brief 30) match as descriptions but do not lower other docs' idf the way source descriptions do", () => {
  const es = [site("rules", { name: "Design Rules", desc: "design rules for agents" }), site("other", { name: "Other kit", desc: "components" })];
  const filler = (over) => Array.from({ length: 60 }, (_, n) => ({ id: `other/p${n}`, parent: "other", name: `Page ${n}`, url: `https://other.test/p${n}`, elements: [], variants: {}, access: "page", granularity: "example", from: "sitemap", description: `a design example number ${n}`, ...over }));
  const score = (its) => {
    const S = createSearch(es, buildIndex(es, its));
    const r = S.rank("design").ranked;
    return { entry: r.find((h) => S.entryOf(h.d).id === "rules" && !S.isItem(h.d)), S, r };
  };
  const page = score(filler({ desc_from: "page" }));
  const source = score(filler({}));
  expect(page.entry.score).toBeGreaterThan(source.entry.score);
  // a page item still matches, and says its word hit the description
  const hit = page.r.find((h) => page.S.isItem(h.d));
  expect(hit.matched).toEqual([["design", "description"]]);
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

// ---------------------------------------------------------------- brief 32 / Wave 2: repo words, docs↔code twins, framework filter, navigational & taxonomy upgrades

test("INDEX_SCHEMA is 9 and rejects schema-8 index files on load", () => {
  expect(INDEX_SCHEMA).toBe(9);
  const { file, catalogFile } = files(buildIndex(entries, items));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), schema: 8 }));
  expect(loadIndex(entries, { file, catalogFile })).toBeNull();
});

test("repo entries and repo items index owner/repo tokens; site items index distinctive parent.name tokens", () => {
  const es = [
    { id: "github-com-tremorlabs-tremor", kind: "repo", name: "Tremor", domain: "github.com", url: "https://github.com/tremorlabs/tremor", categories: ["components"], desc: "React chart components" },
    { id: "tremor-so", kind: "site", name: "Tremor", domain: "tremor.so", url: "https://tremor.so", categories: ["components"], desc: "React chart docs" },
    { id: "github-com-huntabyte-shadcn-svelte", kind: "repo", name: "shadcn-svelte", domain: "github.com", url: "https://github.com/huntabyte/shadcn-svelte", categories: ["components"], desc: "Svelte components" },
    { id: "github-com-emilkowalski-skills", kind: "repo", name: "Skills for Designers", domain: "github.com", url: "https://github.com/emilkowalski/skills", categories: ["design-rules"], desc: "Animation design skills" },
    { id: "skillsagentes-emil", kind: "page", name: "Skills de emilkowalski", domain: "skillsagentes.com", url: "https://skillsagentes.com/creators/emilkowalski", categories: ["design-rules"], desc: "Creator page listing emilkowalski skills" },
    { id: "magicui-design", kind: "site", name: "Magic UI", domain: "magicui.design", url: "https://magicui.design", categories: ["components"], desc: "Animated components" },
    { id: "kibo-ui-com", kind: "site", name: "Kibo UI", domain: "kibo-ui.com", url: "https://kibo-ui.com", categories: ["components"], desc: "Components" },
  ];
  const its = [
    { id: "github-com-tremorlabs-tremor/bar-chart", parent: "github-com-tremorlabs-tremor", name: "Bar Chart", access: "code", granularity: "variant", from: "repo-tree", elements: ["chart"], variants: {} },
    { id: "tremor-so/bar-chart", parent: "tremor-so", name: "Bar Chart", access: "page", granularity: "page", from: "llms", elements: ["chart"], variants: {} },
    { id: "github-com-huntabyte-shadcn-svelte/sonner", parent: "github-com-huntabyte-shadcn-svelte", name: "Sonner", access: "code", granularity: "variant", from: "repo-tree", elements: ["toast"], variants: {} },
    { id: "kibo-ui-com/toast", parent: "kibo-ui-com", name: "Toast", access: "code", granularity: "variant", from: "registry", elements: ["toast"], variants: {} },
    { id: "magicui-design/marquee", parent: "magicui-design", name: "Marquee", access: "code", granularity: "variant", from: "registry", elements: ["marquee"], variants: {} },
    { id: "kibo-ui-com/marquee", parent: "kibo-ui-com", name: "Marquee", access: "code", granularity: "variant", from: "registry", elements: ["marquee"], variants: {} },
  ];
  const S = createSearch(es, buildIndex(es, its, { reposDir: null }));
  expect(S.itemOf(S.rank("BarChart tremor", { scope: "items" }).ranked[0].d).id).toBe("github-com-tremorlabs-tremor/bar-chart");
  expect(S.itemOf(S.rank("toast svelte", { scope: "items" }).ranked[0].d).id).toBe("github-com-huntabyte-shadcn-svelte/sonner");
  expect(S.itemOf(S.rank("magic ui marquee", { scope: "items" }).ranked[0].d).id).toBe("magicui-design/marquee");
  expect(S.entryOf(S.rank("emilkowalski skills").ranked[0].d).id).toBe("github-com-emilkowalski-skills");
  // "emilkowalski" is indexed into the repo entry's domain for non-navigational queries too
  expect(S.rank("emilkowalski animation").ranked.some((r) => !S.isItem(r.d) && S.entryOf(r.d).id === "github-com-emilkowalski-skills")).toBe(true);
});

test("docs ↔ code pairing: related.repo, related.docs, tree.json homepage, unique brand match, pack/unpack round-trip, codeTwin", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-pairs-test-"));
  try {
    mkdirSync(join(dir, "acme__tree-kit"), { recursive: true });
    writeFileSync(join(dir, "acme__tree-kit", "tree.json"), JSON.stringify({ status: "ok", homepage: "https://treekit.dev/docs" }));

    const es = [
      // 1a. site.record.related.repo
      { id: "site-rel", kind: "site", name: "RelKit", domain: "relkit.dev", url: "https://relkit.dev", categories: ["components"], desc: "", record: { related: { repo: "https://github.com/org/rel-kit" } } },
      { id: "repo-rel", kind: "repo", name: "RelKit", domain: "github.com", url: "https://github.com/org/rel-kit", categories: ["components"], desc: "" },
      // 1b. repo.related.docs (exact host wins over subdomain; non-docs subdomain npm.* does not overwrite)
      { id: "tremor-so", kind: "site", name: "Tremor", domain: "tremor.so", url: "https://tremor.so", categories: ["components"], desc: "" },
      { id: "github-com-tremorlabs-tremor", kind: "repo", name: "Tremor", domain: "github.com", url: "https://github.com/tremorlabs/tremor", categories: ["components"], desc: "", related: { docs: "https://tremor.so" } },
      { id: "github-com-tremorlabs-tremor-npm", kind: "repo", name: "Tremor NPM", domain: "github.com", url: "https://github.com/tremorlabs/tremor-npm", categories: ["components"], desc: "", related: { docs: "https://npm.tremor.so/docs" } },
      // 2. tree.json homepage
      { id: "treekit-dev", kind: "site", name: "TreeKit", domain: "treekit.dev", url: "https://treekit.dev", categories: ["components"], desc: "" },
      { id: "repo-treekit", kind: "repo", name: "TreeKit", domain: "github.com", url: "https://github.com/acme/tree-kit", categories: ["components"], desc: "" },
      // 3. unique brand match (no related fields)
      { id: "zephyr-ui", kind: "site", name: "Zephyr", domain: "zephyr.dev", url: "https://zephyr.dev", categories: ["components"], desc: "" },
      { id: "repo-zephyr", kind: "repo", name: "Zephyr", domain: "github.com", url: "https://github.com/zephyrlabs/zephyr", categories: ["components"], desc: "" },
      // generic brand rejected ("ui")
      { id: "generic-ui", kind: "site", name: "UI", domain: "ui.dev", url: "https://ui.dev", categories: ["components"], desc: "" },
      { id: "repo-generic", kind: "repo", name: "UI", domain: "github.com", url: "https://github.com/foo/ui", categories: ["components"], desc: "" },
    ];
    const its = [
      { id: "site-rel/data-table-docs", parent: "site-rel", name: "Data Table", access: "page", granularity: "page", from: "llms", elements: ["table"], variants: {} },
      { id: "repo-rel/data-table", parent: "repo-rel", name: "Data Table", access: "code", granularity: "variant", from: "repo-tree", elements: ["table"], variants: {} },
      { id: "tremor-so/bar-chart", parent: "tremor-so", name: "Bar Chart", access: "page", granularity: "page", from: "llms", elements: ["chart"], variants: {} },
      { id: "github-com-tremorlabs-tremor/bar-chart", parent: "github-com-tremorlabs-tremor", name: "Bar Chart", access: "code", granularity: "variant", from: "repo-tree", elements: ["chart"], variants: {} },
      { id: "github-com-tremorlabs-tremor-npm/bar-chart", parent: "github-com-tremorlabs-tremor-npm", name: "Bar Chart", access: "code", granularity: "variant", from: "repo-tree", elements: ["chart"], variants: {} },
      { id: "treekit-dev/tree-view", parent: "treekit-dev", name: "Tree View", access: "page", granularity: "page", from: "llms", elements: [], variants: {} },
      { id: "repo-treekit/tree-view", parent: "repo-treekit", name: "Tree View", access: "code", granularity: "variant", from: "repo-tree", elements: [], variants: {} },
      { id: "zephyr-ui/badge", parent: "zephyr-ui", name: "Badge", access: "page", granularity: "page", from: "llms", elements: ["badge"], variants: {} },
      { id: "repo-zephyr/badge", parent: "repo-zephyr", name: "Badge", access: "code", granularity: "variant", from: "repo-tree", elements: ["badge"], variants: {} },
      { id: "generic-ui/button", parent: "generic-ui", name: "Button", access: "page", granularity: "page", from: "llms", elements: ["button"], variants: {} },
      { id: "repo-generic/button", parent: "repo-generic", name: "Button", access: "code", granularity: "variant", from: "repo-tree", elements: ["button"], variants: {} },
    ];
    const idx = buildIndex(es, its, { reposDir: dir });
    expect(idx.pairs).toEqual({
      "site-rel": "repo-rel",
      "treekit-dev": "repo-treekit",
      "tremor-so": "github-com-tremorlabs-tremor",
      "zephyr-ui": "repo-zephyr",
    });
    // exact pack/unpack round trip
    const unpackedIdx = unpackIndex(roundTrip(idx).packed);
    expect(unpackedIdx.pairs).toEqual(idx.pairs);

    const S = createSearch(es, unpackedIdx);
    expect(S.siteRepoPairs.get("tremor-so")).toBe("github-com-tremorlabs-tremor");
    expect(S.siteRepoPairs.has("generic-ui")).toBe(false);
    expect(S.codeTwin("tremor-so/bar-chart")).toBe("github-com-tremorlabs-tremor/bar-chart");
    expect(S.codeTwin("site-rel/data-table-docs")).toBe("repo-rel/data-table"); // matched via normalized name
    expect(S.codeTwin("treekit-dev/tree-view")).toBe("repo-treekit/tree-view");
    expect(S.codeTwin("zephyr-ui/badge")).toBe("repo-zephyr/badge");
    expect(S.codeTwin("github-com-tremorlabs-tremor/bar-chart")).toBeNull(); // already code
    expect(S.codeTwin("generic-ui/button")).toBeNull(); // unpaired
    expect(S.codeTwin("nonexistent/foo")).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frameworkOf detects frameworks cleanly; passes(d, { framework }) filters accurately and rejects unrecognized values", () => {
  expect(frameworkOf({ id: "remocn-dev", name: "remocn", domain: "remocn.dev", stack: ["react", "remotion"] })).toBe("remotion");
  expect(frameworkOf({ id: "termcn-vercel-app", name: "termcn", domain: "termcn.vercel.app", stack: ["react", "ink", "opentui"] })).toBe("tui");
  expect(frameworkOf({ id: "pdfcn-dev", name: "pdfcn", domain: "pdfcn.dev", stack: ["react", "takumi", "forme"] })).toBe("pdf");
  expect(frameworkOf({ id: "svelte-kit", name: "shadcn-svelte", domain: "github.com", record: { stack: ["svelte", "tailwind"] } })).toBe("svelte");
  expect(frameworkOf({ id: "inspira", name: "Inspira UI", domain: "inspira-ui.com", stack: ["vue", "nuxt", "tailwind"] })).toBe("vue");
  expect(frameworkOf({ id: "solid-kit", name: "shadcn-solid", domain: "github.com", stack: ["solid", "kobalte"] })).toBe("solid");
  expect(frameworkOf({ id: "templ", name: "shadcn-templ", domain: "github.com", stack: ["go", "templ", "tailwind"] })).toBe("go");
  expect(frameworkOf({ id: "rn", name: "nativecn", domain: "github.com", stack: ["react", "react-native", "expo"] })).toBe("react-native");
  expect(frameworkOf({ id: "swift-kit", name: "swiftcn", domain: "github.com", stack: ["swift", "swiftui"] })).toBe("swift");
  expect(frameworkOf({ id: "flut", name: "Forui", domain: "forui.dev", stack: ["flutter", "dart"] })).toBe("flutter");
  expect(frameworkOf({ id: "ng", name: "spartan", domain: "github.com", stack: ["angular", "tailwind"] })).toBe("angular");
  expect(frameworkOf({ id: "astro-kit", name: "Astro UI", domain: "astro.test", stack: ["astro", "css"] })).toBe("astro");
  expect(frameworkOf({ id: "plain-html", name: "Plain", domain: "plain.test", stack: ["html", "css"] })).toBe("html");
  expect(frameworkOf({ id: "react-kit", name: "React Kit", domain: "reactkit.dev", stack: ["react", "tailwind"] })).toBe("react");
  expect(frameworkOf({ id: "ark-ui", name: "Ark UI", domain: "ark-ui.com", stack: ["react", "vue", "svelte", "solid"] })).toBeNull();
  expect(frameworkOf({ id: "multi-sdk", name: "Firecrawl", domain: "firecrawl.dev", stack: ["python", "node", "go", "rust"] })).toBeNull();

  const es = [
    site("react-kit", { name: "React Kit", stack: ["react", "tailwind"] }),
    site("svelte-kit", { name: "Svelte Kit", stack: ["svelte", "tailwind"] }),
    site("ark-ui", { name: "Ark UI", stack: ["react", "vue", "svelte", "solid"] }),
    site("remocn-dev", { name: "remocn", domain: "remocn.dev", stack: ["react", "remotion"] }),
    site("termcn-vercel-app", { name: "termcn", domain: "termcn.vercel.app", stack: ["react", "ink", "opentui"] }),
  ];
  const its = [
    { id: "react-kit/tooltip", parent: "react-kit", name: "Tooltip", access: "code", granularity: "variant", from: "registry", elements: ["tooltip"], variants: {} },
    { id: "svelte-kit/tooltip", parent: "svelte-kit", name: "Tooltip", access: "code", granularity: "variant", from: "registry", elements: ["tooltip"], variants: {} },
    { id: "ark-ui/tooltip", parent: "ark-ui", name: "Tooltip", access: "page", granularity: "page", from: "llms", elements: ["tooltip"], variants: {} },
    { id: "remocn-dev/tooltip", parent: "remocn-dev", name: "Tooltip", access: "code", granularity: "variant", from: "registry", elements: ["tooltip"], variants: {} },
    { id: "termcn-vercel-app/bar-chart", parent: "termcn-vercel-app", name: "Bar Chart", access: "code", granularity: "variant", from: "registry", elements: ["chart"], variants: {} },
  ];
  const S = createSearch(es, buildIndex(es, its, { reposDir: null }));
  // Unrecognized framework returns empty list (Worker 2C auto-detection probe)
  expect(S.rank("", { scope: "items", framework: "__none__" }).ranked).toEqual([]);
  expect(S.rank("tooltip", { scope: "items", framework: "__none__" }).ranked).toEqual([]);
  // Framework filter matches single-framework + multi-framework, and excludes specialty runtimes from "react"
  expect(S.rank("tooltip", { scope: "items", framework: "svelte" }).ranked.map((r) => S.itemOf(r.d).id).sort()).toEqual(["ark-ui/tooltip", "svelte-kit/tooltip"]);
  expect(S.rank("tooltip", { scope: "items", framework: "react" }).ranked.map((r) => S.itemOf(r.d).id)).not.toContain("remocn-dev/tooltip");
  expect(S.rank("tooltip", { scope: "items", framework: "remotion" }).ranked.map((r) => S.itemOf(r.d).id)).toEqual(["remocn-dev/tooltip"]);
  // Specialty demotion on generic web queries, but #1 when query names the specialty
  expect(S.itemOf(S.rank("tooltip", { scope: "items" }).ranked[0].d).id).not.toBe("remocn-dev/tooltip");
  expect(S.itemOf(S.rank("remotion tooltip", { scope: "items" }).ranked[0].d).id).toBe("remocn-dev/tooltip");
  expect(S.itemOf(S.rank("terminal bar chart", { scope: "items" }).ranked[0].d).id).toBe("termcn-vercel-app/bar-chart");
});

test("site over subdomain, single-brand navigational fix for figma, utility demotion, and code > gated prior", () => {
  const es = [
    site("21st-dev", { name: "21st", domain: "21st.dev", desc: "Community registry of React and Tailwind components" }),
    site("jahed-21st-dev", { name: "Jahed's UI components", domain: "jahed.21st.dev", desc: "React components published on 21st.dev" }),
    site("figma-com", { name: "Figma", domain: "figma.com", categories: ["design-tools"], desc: "Collaborative design canvas" }),
    site("figma-to-code", { kind: "repo", name: "Figma to Code", domain: "github.com", url: "https://github.com/a/figma-to-code", categories: ["design-tools"], desc: "Figma plugin that converts Figma designs to code" }),
    site("footer-design", { name: "Footer", domain: "footer.design", categories: ["sections"], desc: "Footer gallery", elements: ["footer"] }),
    site("rareui-com", { name: "Rare UI", domain: "rareui.com", desc: "Animated React components" }),
  ];
  const its = [
    { id: "rareui-com/utils", parent: "rareui-com", name: "Utils", type: "registry:lib", access: "code", granularity: "variant", from: "registry", elements: [], variants: {} },
    { id: "rareui-com/fluid-orb", parent: "rareui-com", name: "Fluid Orb", type: "registry:ui", access: "code", granularity: "variant", from: "registry", elements: [], variants: {} },
    { id: "21st-dev/pricing-pro", parent: "21st-dev", name: "Pricing Card", access: "gated", granularity: "variant", from: "api", elements: ["pricing"], variants: {} },
    { id: "rareui-com/pricing-free", parent: "rareui-com", name: "Pricing Card", access: "code", granularity: "variant", from: "registry", elements: ["pricing"], variants: {} },
  ];
  const S = createSearch(es, buildIndex(es, its, { reposDir: null }));
  // Site over subdomain when query names apex domain, without breaking explicit subdomain lookup
  expect(S.entryOf(S.rank("21st.dev react components", { scope: "entries" }).ranked[0].d).id).toBe("21st-dev");
  expect(S.entryOf(S.rank("jahed.21st.dev", { scope: "entries" }).ranked[0].d).id).toBe("jahed-21st-dev");
  // "figma" boosts figma-com to #1, while "figma plugins" remains descriptive
  expect(S.entryOf(S.rank("figma", { scope: "entries" }).ranked[0].d).id).toBe("figma-com");
  expect(S.entryOf(S.rank("figma plugins", { scope: "entries" }).ranked[0].d).id).toBe("figma-to-code");
  // Utility item demoted on brand query, kept when explicitly asking for utils
  expect(S.itemOf(S.rank("rareui", { scope: "items" }).ranked[0].d).id).toBe("rareui-com/fluid-orb");
  expect(S.itemOf(S.rank("rareui utils", { scope: "items" }).ranked[0].d).id).toBe("rareui-com/utils");
  // Free code ranks ahead of identical gated item
  expect(S.itemOf(S.rank("pricing card", { scope: "items" }).ranked[0].d).id).toBe("rareui-com/pricing-free");
});

test("unstyled/headless synonym + 'without' stopword surface headless primitives; agent skills do not fire ai-agent-ui", () => {
  const es = [
    site("radix-ui", { name: "Radix UI", domain: "radix-ui.com", desc: "Unstyled accessible React primitives for building design systems" }),
    site("headless-ui", { name: "Headless UI", domain: "headlessui.com", desc: "Headless accessible React primitives" }),
    site("styled-kit", { name: "Styled Kit", domain: "styled.test", desc: "Styled React cards without hassle" }),
  ];
  const S = createSearch(es, buildIndex(es, [], { reposDir: null }));
  const top2 = S.rank("accessible react primitives without styles").ranked.slice(0, 2).map((r) => S.entryOf(r.d).id);
  expect(new Set(top2)).toEqual(new Set(["radix-ui", "headless-ui"]));
  expect(S.analyse("agent skills for design").elements).toEqual([]);
  expect(S.analyse("coding agent design rules").elements).toEqual([]);
  expect(S.analyse("data table sorting pagination filter").elements).toEqual(["table", "pagination"]);
});
