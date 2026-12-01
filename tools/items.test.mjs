#!/usr/bin/env bun
// Item layer (MCP-PLAN 3.1–3.4): the pure rules, then checks over the generated catalog/items/.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE } from "./lib.mjs";
import { stackOf, baseName, isDemo, llmsLinks, docsPage, loadItems, htmlTwin, registryAccess, loadAccessChecks, defHasSource, localItemStatus, registryItems } from "./items.mjs";
import { SKIP_TYPE } from "./tag.mjs";

const ov = { assetDomains: new Set(), components: {} };
const page = (url, domain = new URL(url).hostname.replace(/^www\./, "")) =>
  docsPage({ title: "", url, host: new URL(url).hostname.replace(/^www\./, ""), path: new URL(url).pathname }, domain, { ov });

test("stack builds share one base name", () => {
  expect(stackOf("PillNav-TS-TW")).toBe("ts-tw");
  expect(stackOf("BlobCursor-JS-CSS")).toBe("js-css");
  expect(stackOf("navbar")).toBeNull();
  expect(baseName("PillNav-TS-TW")).toBe("PillNav");
});

test("demos are recognised by type or name", () => {
  expect(isDemo({ name: "marquee-demo", type: "registry:example" })).toBe(true);
  expect(isDemo({ name: "demo-components-animate-code", type: "registry:ui" })).toBe(true);
  expect(isDemo({ name: "demonstration-card", type: "registry:ui" })).toBe(false);
});

test("llms.txt link lines resolve relative urls", () => {
  const links = llmsLinks("# Docs\n- [Navbar](/components/navbar): A top bar\n* [Blog](https://x.dev/blog/a)\nnot a link", "x.dev");
  expect(links.map((l) => l.url)).toEqual(["https://x.dev/components/navbar", "https://x.dev/blog/a"]);
  expect(links[0].desc).toBe("A top bar");
});

test("only component docs pages become items", () => {
  expect(page("https://daisyui.com/components/navbar/")?.slug).toBe("navbar");
  expect(page("https://ui.aceternity.com/blocks/navbars/navbar-with-children")?.slug).toBe("navbar-with-children");
  expect(page("https://moduix.dev/docs/native-select.md")?.slug).toBe("native-select"); // /docs/ + an element name
  expect(page("https://moduix.dev/docs/bleed.md")).toBeNull(); // /docs/ but no element
  expect(page("https://heroui.com/cn/docs/react/components/button")).toBeNull(); // locale copy
  expect(page("https://openstatus.dev/blog/status-page-badge")).toBeNull();
  expect(page("https://x.dev/components")).toBeNull(); // the index page itself
  expect(page("https://other.dev/components/navbar", "x.dev")).toBeNull(); // another site's page
});

// ------------------------------------------------------------------ generated data (bun tools/index.mjs)

const items = loadItems();

test("a markdown llms link becomes its html twin when the sitemap lists it", () => {
  const keys = new Map([
    ["chanhdai.com/components/haptic", "https://chanhdai.com/components/haptic"],
    ["nxui.geoql.in/docs/animations/fade", "https://nxui.geoql.in/docs/animations/fade"],
    ["obsidianui.dev/docs/marquee", "https://www.obsidianui.dev/docs/marquee"],
  ]);
  expect(htmlTwin("https://chanhdai.com/components/haptic.md", keys)).toBe("https://chanhdai.com/components/haptic");
  expect(htmlTwin("https://nxui.geoql.in/raw/docs/animations/fade.md", keys)).toBe("https://nxui.geoql.in/docs/animations/fade");
  expect(htmlTwin("https://www.obsidianui.dev/markdown/docs/marquee.md", keys)).toBe("https://www.obsidianui.dev/docs/marquee");
  expect(htmlTwin("https://chanhdai.com/components/other.md", keys)).toBe("https://chanhdai.com/components/other.md"); // not in the sitemap
  expect(htmlTwin("https://chanhdai.com/components/haptic", keys)).toBe("https://chanhdai.com/components/haptic"); // already a page
  expect(htmlTwin("https://chanhdai.com/components/haptic.md", null)).toBe("https://chanhdai.com/components/haptic.md");
});

test("a gated registry keeps gated items gated and opens the ones verified free", () => {
  const gated = { url: "https://reui.io/r/agent-activity-1.json", item_status: 401 };
  const checked = { "c-button-7": "code", "agent-activity-1": "gated" };
  expect(registryAccess(gated, "c-button-7", checked)).toEqual({ access: "code", install_url: "https://reui.io/r/c-button-7.json" });
  expect(registryAccess(gated, "agent-activity-1", checked)).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(gated, "never-checked", checked)).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(gated, "c-button-7", null)).toEqual({ access: "gated", install_url: null });
  const open = { url: "https://magicui.design/r/registry.json", item_status: 200 };
  expect(registryAccess(open, "marquee")).toEqual({ access: "code", install_url: "https://magicui.design/r/marquee.json" });
  expect(registryAccess({}, "x", null, null, { kind: "repo" })).toEqual({ access: "code", install_url: null }); // repo registry: code via GitHub tree
  expect(registryAccess({}, "x")).toEqual({ access: "page", install_url: null }); // site with no live registry and no local copy: not code
});

test("a name its registry labels paid is gated, even when its JSON is served", () => {
  const open = { url: "https://bundui.io/r/registry.json", item_status: 200 };
  const checked = { "hero-sections-02": "code" }; // bundui serves its pro items' JSON
  expect(registryAccess(open, "hero-sections-02", checked, { isPro: true })).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(open, "store-hero", null, { paid: true, category: "e-commerce" })).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(open, "header-1", null, { tier: "pro" })).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(open, "dots", null, { access: "PRO" })).toEqual({ access: "gated", install_url: null });
  // free labels and kinds that only look like a tier stay code
  for (const meta of [{ paid: false }, { isPro: false }, { tier: "free" }, { tier: "chart" }, { tier: "primitive" }, null, "pro"])
    expect(registryAccess(open, "card", null, meta)).toEqual({ access: "code", install_url: "https://bundui.io/r/card.json" });
});

test("registryAccess uses verified registry-access.json base and probed item_base when indexDir returned 404/0", () => {
  const checkedShadcn = { base: "https://ui.shadcn.com/r/styles/new-york-v4", items: { sidebar: "code" } };
  const shadcnReg = { url: "https://ui.shadcn.com/r/index.json", item_status: 404 };
  // verified remote code item gets checked.base
  expect(registryAccess(shadcnReg, "sidebar", checkedShadcn)).toEqual({
    access: "code",
    install_url: "https://ui.shadcn.com/r/styles/new-york-v4/sidebar.json",
  });
  // local item with source also gets checked.base even if not listed in checked.items
  expect(registryAccess(shadcnReg, "accordion", checkedShadcn, null, { local: true })).toEqual({
    access: "code",
    install_url: "https://ui.shadcn.com/r/styles/new-york-v4/accordion.json",
  });
  // unchecked & non-local item on a registry with verified code items stays without an unverified install_url
  expect(registryAccess(shadcnReg, "toast", checkedShadcn)).toEqual({ access: "code", install_url: null });
  // http:// non-localhost base upgrades to https:// (e.g. efferd.com)
  const efferdReg = { url: "http://efferd.com/r/registry.json", item_status: 404 };
  const checkedEfferd = { base: "http://efferd.com/r/", items: { "header-1": "code", "hero-pro": "gated" } };
  expect(registryAccess(efferdReg, "header-1", checkedEfferd)).toEqual({
    access: "code",
    install_url: "https://efferd.com/r/header-1.json",
  });
  expect(registryAccess(efferdReg, "hero-pro", checkedEfferd)).toEqual({ access: "gated", install_url: null });
  // probed item_base wins over indexDir when probe verified an alternate layout
  const probed = { url: "https://tweakcn.com/r/registry.json", item_status: 200, item_base: "https://tweakcn.com/r/themes" };
  expect(registryAccess(probed, "modern-minimal")).toEqual({
    access: "code",
    install_url: "https://tweakcn.com/r/themes/modern-minimal.json",
  });
  // slash-containing names keep path separators while encoding unsafe characters
  const slashReg = { url: "https://pdfcn.dev/r/registry.json", item_status: 200 };
  expect(registryAccess(slashReg, "takumi/alert")).toEqual({
    access: "code",
    install_url: "https://pdfcn.dev/r/takumi/alert.json",
  });
  expect(registryAccess(slashReg, "takumi/my card")).toEqual({
    access: "code",
    install_url: "https://pdfcn.dev/r/takumi/my%20card.json",
  });
});

test("registryAccess gates stale local copies on gated/absent hosts and unchecked remote items on mixed freemium hosts", () => {
  // Host with absent probe.registry and gated verdicts (e.g. shadcn.io: 7,777 gated, old local popover.json):
  // unverified items are gated even when local=true.
  const gatedMap = Object.fromEntries(Array.from({ length: 10 }, (_, k) => [`block-${k}`, "gated"]));
  const shadcnIoChecked = { base: "https://shadcn.io/r", items: gatedMap };
  expect(registryAccess({}, "popover", shadcnIoChecked, null, { local: true })).toEqual({ access: "gated", install_url: null });
  expect(registryAccess({}, "popover", shadcnIoChecked, null, { local: false })).toEqual({ access: "gated", install_url: null });

  // Dead / 402 / 404 host without gated verdicts (e.g. approvals-ui, shuip, easyui-site): local stays readable code
  // with install_url: null, while non-local items downgrade to page; transient/robots-blocked status 0 stays code.
  expect(registryAccess({}, "approvals-core", null, null, { local: true })).toEqual({ access: "code", install_url: null });
  expect(registryAccess({ url: "https://approvals-ui.vercel.app/r/registry.json", item_status: 402 }, "approvals-core", null, null, { local: true })).toEqual({
    access: "code",
    install_url: null,
  });
  expect(registryAccess({ url: "https://shuip.plvo.dev/r/registry.json", item_status: 404 }, "hover-reveal", { base: "https://shuip.plvo.dev/r", items: {} }, null, { local: true })).toEqual({
    access: "code",
    install_url: null,
  });
  expect(registryAccess({ url: "https://easyui.site/registry.json", item_status: 404 }, "meteors", null, null, { local: false })).toEqual({
    access: "page",
    install_url: null,
  });
  expect(registryAccess({}, "shuip-skills", null, null, { local: false })).toEqual({
    access: "page",
    install_url: null,
  });
  expect(registryAccess({ url: "https://hextaui.com/r/registry.json", item_status: 0 }, "theme", null, null, { local: false })).toEqual({
    access: "code",
    install_url: null,
  });
  expect(registryAccess({ url: "https://raw.githubusercontent.com/org/repo/main/registry.json", item_status: 404 }, "card", null, null, { local: false, kind: "repo" })).toEqual({
    access: "code",
    install_url: null,
  });

  // Known mixed freemium host (>= 5 gated verdicts, e.g. shadcnuikit.com): unchecked remote items default to gated,
  // while explicitly verified free items and local cached items remain code with install_url.
  const freemiumReg = { url: "https://shadcnuikit.com/r/registry.json", item_status: 200 };
  const freemiumChecked = {
    base: "https://shadcnuikit.com/r",
    items: { "free-hero": "code", p1: "gated", p2: "gated", p3: "gated", p4: "gated", p5: "gated" },
  };
  expect(registryAccess(freemiumReg, "hero23", freemiumChecked, null, { local: false })).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(freemiumReg, "free-hero", freemiumChecked, null, { local: false })).toEqual({
    access: "code",
    install_url: "https://shadcnuikit.com/r/free-hero.json",
  });
  expect(registryAccess(freemiumReg, "local-free", freemiumChecked, null, { local: true })).toEqual({
    access: "code",
    install_url: "https://shadcnuikit.com/r/local-free.json",
  });
});

test("loadAccessChecks reads both base and results from registry-access.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "design-access-"));
  try {
    const okFile = join(dir, "registry-access.json");
    writeFileSync(okFile, JSON.stringify({ base: "https://tweakcn.com/r/themes", results: { "modern-minimal": "code" } }));
    expect(loadAccessChecks("tweakcn.com", { file: okFile })).toEqual({
      base: "https://tweakcn.com/r/themes",
      items: { "modern-minimal": "code" },
    });
    const badFile = join(dir, "bad.json");
    writeFileSync(badFile, "<html>broken");
    const warns = [];
    expect(loadAccessChecks("bad.com", { file: badFile, warn: (m) => warns.push(m) })).toBeNull();
    expect(warns).toHaveLength(1);
    expect(loadAccessChecks("missing.com", { file: join(dir, "missing.json") })).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defHasSource and localItemStatus catch empty stubs and corrupt HTML files", () => {
  expect(defHasSource({ files: [{ path: "a.tsx", content: "export const A = () => null;" }] })).toBe(true);
  expect(defHasSource({ css: { "@keyframes a": { to: { opacity: "1" } } } })).toBe(true);
  expect(defHasSource({ cssVars: { light: { primary: "0 0% 9%" } } })).toBe(true);
  expect(defHasSource({ files: [] })).toBe(false);
  expect(defHasSource({ files: [{ path: "a.tsx", content: "   " }], cssVars: {} })).toBe(false);
  expect(defHasSource({ cssVars: { light: {}, dark: {} } })).toBe(false);
  expect(defHasSource(null)).toBe(false);

  const dir = mkdtempSync(join(tmpdir(), "design-local-"));
  try {
    mkdirSync(join(dir, "src", "extracted", "ui"), { recursive: true });
    writeFileSync(join(dir, "src", "extracted", "ui", "card.tsx"), "export const Card = () => <div />;");
    mkdirSync(join(dir, "items"), { recursive: true });
    writeFileSync(join(dir, "items", "inline-ok.json"), JSON.stringify({ name: "inline-ok", files: [{ path: "x.tsx", content: "export default 1;" }] }));
    writeFileSync(join(dir, "items", "meta-deps.json"), JSON.stringify({ name: "meta-deps", files: [], registryDependencies: ["button"] }));
    writeFileSync(join(dir, "items", "font-item.json"), JSON.stringify({ name: "font-item", font: { family: "Inter" } }));
    writeFileSync(join(dir, "items", "empty-stub.json"), JSON.stringify({ name: "empty-stub", files: [], dependencies: ["lucide-react"] }));
    writeFileSync(join(dir, "items", "corrupt-html.json"), "<!doctype html><html><body>429 Checkpoint</body></html>");

    expect(localItemStatus(dir, "extracted")).toEqual({ local: true, emptyStub: false });
    expect(localItemStatus(dir, "inline-ok")).toEqual({ local: true, emptyStub: false });
    expect(localItemStatus(dir, "meta-deps")).toEqual({ local: false, emptyStub: false });
    expect(localItemStatus(dir, "font-item")).toEqual({ local: false, emptyStub: false });
    expect(localItemStatus(dir, "empty-stub")).toEqual({ local: false, emptyStub: true });
    expect(localItemStatus(dir, "corrupt-html")).toEqual({ local: false, emptyStub: true, corrupt: true });
    expect(localItemStatus(dir, "missing")).toEqual({ local: false, emptyStub: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catalog/items exists", () => {
  expect(items.length).toBeGreaterThan(20_000);
});

test("no hook, lib, style or theme item carries an element", () => {
  const bad = items.filter((i) => SKIP_TYPE.test(i.type || "") && i.elements.length);
  expect(bad.map((i) => i.id)).toEqual([]);
});

test("reactbits stack builds appear once, with their stacks", () => {
  const pill = items.filter((i) => i.parent === "reactbits-dev" && /^pill-?nav$/i.test(i.slug || i.name));
  expect(pill).toHaveLength(1);
  expect(pill[0].stacks).toEqual(["js-css", "js-tw", "ts-css", "ts-tw"]);
  expect(pill[0].elements).toContain("navbar");
});

test("item ids are unique and point at their parent", () => {
  const ids = items.map((i) => i.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(items.every((i) => i.id.startsWith(`${i.parent}/`))).toBe(true);
});

test("pinned navbars are items tagged navbar", () => {
  const nav = new Set(items.filter((i) => i.elements.includes("navbar")).map((i) => i.id));
  for (const id of ["ui-aceternity-com/floating-navbar", "shadcn-io/navbar-mega-menu-featured", "tailark-com/navigation-menu"]) expect(nav.has(id)).toBe(true);
});

test("generated items: verified registry-access bases fill install_url, corrupt/empty stubs are downgraded, preline.co keeps trailing slash", () => {
  const byId = new Map(items.map((i) => [i.id, i]));
  // Verified registry-access.json base supplies https install_url across the 6 previously null-base registries
  for (const [parent, prefix] of [
    ["ui-aceternity-com", "https://ui.aceternity.com/registry/"],
    ["tweakcn-com", "https://tweakcn.com/r/themes/"],
    ["efferd-com", "https://efferd.com/r/"],
    ["eldoraui-site", "https://eldoraui.site/r/"],
    ["kibo-ui-com", "https://kibo-ui.com/r/"],
    ["ui-shadcn-com", "https://ui.shadcn.com/r/styles/new-york-v4/"],
  ]) {
    const withUrl = items.filter((i) => i.parent === parent && i.access === "code" && i.install_url?.startsWith(prefix));
    expect(withUrl.length).toBeGreaterThan(20);
  }
  // Corrupt HTML files on amicro.vercel.app were purged from corpus (not local); valid card-carousel stays local code
  expect(byId.get("amicro-vercel-app/uptime-chart")?.local).toBeUndefined();
  expect(byId.get("amicro-vercel-app/card-carousel")).toMatchObject({ access: "code", local: true });
  // Empty stubs (local and inline) are downgraded to page without install_url
  for (const id of ["www-launchuicomponents-com/card", "platejs-org/tailwind-scrollbar-hide", "efferd-com/index"]) {
    const it = byId.get(id);
    if (it) {
      expect(it.access).toBe("page");
      expect(it.install_url).toBeUndefined();
    }
  }
  // preline.co trailing-slash sitemap URLs are preserved
  const preline = items.filter((i) => i.parent === "preline-co");
  expect(preline.length).toBeGreaterThan(100);
  expect(preline.every((i) => i.url.endsWith("/"))).toBe(true);
  // Dead/gated registries never emit broken remote install_urls
  const shadcnPopover = byId.get("shadcn-io/popover");
  if (shadcnPopover) {
    expect(shadcnPopover.access).toBe("gated");
    expect(shadcnPopover.install_url).toBeUndefined();
  }
  for (const deadParent of [
    "approvals-ui-vercel-app",
    "onboarding-tour-vercel-app",
    "shadcn-map-vercel-app",
    "shuip-plvo-dev",
    "ui-inference-sh",
  ]) {
    const withDeadUrl = items.filter((i) => i.parent === deadParent && i.install_url);
    expect(withDeadUrl).toEqual([]);
  }
  // Site registries with confirmed 404 / absent probe and no local copy never leak phantom access="code" items
  expect(items.filter((i) => i.parent === "easyui-site" && i.access === "code")).toEqual([]);
  expect(items.filter((i) => i.parent === "shuip-plvo-dev" && i.access === "code" && !i.local)).toEqual([]);
  expect(items.filter((i) => i.parent === "shuip-plvo-dev" && i.access === "code" && i.local).length).toBeGreaterThan(20);
});

test("the packed on-disk index unpacks to exactly what buildIndex returned, descriptions aside", async () => {
  const { buildIndex, packIndex, unpackIndex, INDEX_SCHEMA } = await import("./search.mjs");
  const entries = [{ id: "a-com", domain: "a.com", name: "A", desc: "", categories: ["components"], labels: [] }, { id: "b-io", domain: "b.io", name: "B", desc: "", categories: ["sections"], labels: [] }];
  const items = [
    { id: "a-com/navbar", parent: "a-com", name: "Navbar", slug: "navbar", access: "code", granularity: "variant", from: "registry", type: "registry:ui", install_url: "https://a.com/r/navbar.json", elements: ["navbar"], variants: { navbar: ["mega-menu"] }, description: "A navbar." },
    { id: "a-com/hero", parent: "a-com", name: "Hero", slug: "hero-x", access: "code", granularity: "variant", from: "registry", elements: ["hero"], variants: {} },
    { id: "a-com/docs-page", parent: "a-com", name: "Docs", access: "page", granularity: "page", from: "llms", url: "https://a.com/docs/page", elements: [] },
    { id: "b-io/stripe", parent: "b-io", name: "Stripe — Hero", access: "page", granularity: "example", from: "sitemap", url: "https://www.b.io/hero/stripe", elements: ["hero"], variants: {}, auto: true },
    { id: "b-io/other", parent: "b-io", name: "Other", access: "page", granularity: "example", from: "sitemap", url: "https://elsewhere.dev/x", elements: [], variants: {} },
  ];
  const idx = buildIndex(entries, items);
  const packed = JSON.parse(JSON.stringify(packIndex(idx).index));
  expect(packed.packed).toBe(1);
  expect(packed.schema).toBe(INDEX_SCHEMA);
  // descriptions live in the side file (tools/search.test.mjs), posting lists come back as Int32Arrays: the rest as it was
  const back = unpackIndex(packed);
  expect({ ...back, postings: Object.fromEntries(Object.entries(back.postings).map(([t, p]) => [t, Array.from(p)])) }).toEqual({ ...idx, items: idx.items.map(({ description, ...r }) => r) });
  expect(unpackIndex(idx)).toBe(idx); // an unpacked (in-memory) index passes through
});

test("an element's typed words count only on docs tagged with it (\"no items\" ≠ every list item)", async () => {
  const { buildIndex, createSearch } = await import("./search.mjs");
  const entries = [{ id: "a-com", domain: "a.com", name: "A", desc: "", categories: ["components"], labels: [] }];
  const items = [
    { id: "a-com/list-item", parent: "a-com", name: "List Item", access: "code", granularity: "variant", from: "registry", elements: ["list"], variants: {} },
    { id: "a-com/list-empty", parent: "a-com", name: "List Empty", access: "code", granularity: "variant", from: "registry", elements: ["empty-state", "list"], variants: {} },
  ];
  const s = createSearch(entries, buildIndex(entries, items));
  const { ranked } = s.rank("what to show when a list has no items");
  expect(s.itemOf(ranked[0].d).id).toBe("a-com/list-empty");
  const listItem = ranked.find((r) => s.isItem(r.d) && s.itemOf(r.d).id === "a-com/list-item");
  expect(listItem.matched.map(([w]) => w)).toEqual(["list"]);
});

test("localItemStatus distinguishes real local source, metadata-only items and empty stubs", () => {
  expect(defHasSource({ files: [{ path: "a.tsx", content: "export const A = () => null;" }] })).toBe(true);
  expect(defHasSource({ files: [], cssVars: { light: { bg: "#fff" } } })).toBe(true);
  expect(defHasSource({ files: [], dependencies: ["lucide-react"] })).toBe(false);

  const dir = mkdtempSync(join(tmpdir(), "items-local-status-"));
  try {
    mkdirSync(join(dir, "items"), { recursive: true });
    mkdirSync(join(dir, "src", "from-src"), { recursive: true });
    writeFileSync(join(dir, "src", "from-src", "index.tsx"), "export const X = 1;");
    writeFileSync(join(dir, "items", "real-card.json"), JSON.stringify({ name: "real-card", files: [{ path: "card.tsx", content: "export const Card = () => null;" }] }));
    writeFileSync(join(dir, "items", "font-item.json"), JSON.stringify({ name: "font-item", type: "registry:font", files: [], font: { family: "Inter" } }));
    writeFileSync(join(dir, "items", "dep-only.json"), JSON.stringify({ name: "dep-only", files: [], registryDependencies: ["marquee"] }));
    writeFileSync(join(dir, "items", "empty-stub.json"), JSON.stringify({ name: "empty-stub", type: "registry:ui", files: [], dependencies: ["lucide-react"] }));

    expect(localItemStatus(dir, "from-src")).toEqual({ local: true, emptyStub: false });
    expect(localItemStatus(dir, "real-card")).toEqual({ local: true, emptyStub: false });
    expect(localItemStatus(dir, "font-item")).toEqual({ local: false, emptyStub: false });
    expect(localItemStatus(dir, "dep-only")).toEqual({ local: false, emptyStub: false });
    expect(localItemStatus(dir, "empty-stub")).toEqual({ local: false, emptyStub: true });
    expect(localItemStatus(dir, "not-cached")).toEqual({ local: false, emptyStub: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty local stubs (files: [] with no css/font/registryDependencies) do not carry access=code or local=true", () => {
  const card = items.find((i) => i.id === "www-launchuicomponents-com/card");
  expect(card).toBeDefined();
  expect(card.access).toBe("page");
  expect(card.local).toBeUndefined();
  expect(card.install_url).toBeUndefined();
});

test("localItemStatus treats corrupt HTML SPA cached JSON files as empty stubs and ignores non-HTML parse errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "items-html-stub-"));
  try {
    mkdirSync(join(dir, "items"), { recursive: true });
    writeFileSync(join(dir, "items", "spa-doctype.json"), "<!doctype html>\n<html lang=\"en\"><head></head></html>");
    writeFileSync(join(dir, "items", "spa-html.json"), "  <HTML><BODY>Not Found</BODY></HTML>");
    writeFileSync(join(dir, "items", "truncated.json"), '{"name": "truncated", "files": [');

    expect(localItemStatus(dir, "spa-doctype")).toEqual({ local: false, emptyStub: true, corrupt: true });
    expect(localItemStatus(dir, "spa-html")).toEqual({ local: false, emptyStub: true, corrupt: true });
    expect(localItemStatus(dir, "truncated")).toEqual({ local: false, emptyStub: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registryItems downgrades corrupt HTML cached items and merges local=true across multi-stack builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "items-registry-merge-"));
  try {
    mkdirSync(join(dir, "items"), { recursive: true });
    writeFileSync(
      join(dir, "registry.json"),
      JSON.stringify({
        items: [
          { name: "broken-chart", title: "Broken Chart", type: "registry:block" },
          { name: "real-card", title: "Real Card", type: "registry:block" },
          { name: "PillNav-JS-CSS", title: "Pill Nav", type: "registry:ui" },
          { name: "PillNav-TS-TW", title: "Pill Nav", type: "registry:ui" },
        ],
      }),
    );
    writeFileSync(join(dir, "items", "broken-chart.json"), "<!doctype html><html><body>SPA</body></html>");
    writeFileSync(
      join(dir, "items", "real-card.json"),
      JSON.stringify({ name: "real-card", files: [{ path: "card.tsx", content: "export const Card = () => <div />;" }] }),
    );
    // First stack build (JS-CSS) is not cached locally; second stack build (TS-TW) IS cached locally
    writeFileSync(
      join(dir, "items", "pillnav-ts-tw.json"),
      JSON.stringify({ name: "PillNav-TS-TW", files: [{ path: "PillNav.tsx", content: "export const PillNav = () => <nav />;" }] }),
    );
    const parent = {
      id: "demo-reg",
      domain: "demo.reg",
      probe: { registry: { url: "https://demo.reg/r/registry.json", item_status: 200 } },
    };
    const out = registryItems("demo.reg", parent, ov, dir);
    const broken = out.find((i) => i.id === "demo-reg/broken-chart");
    expect(broken.access).toBe("page");
    expect(broken.install_url).toBeUndefined();
    expect(broken.local).toBeUndefined();

    const real = out.find((i) => i.id === "demo-reg/real-card");
    expect(real.access).toBe("code");
    expect(real.local).toBe(true);

    const pill = out.find((i) => i.id === "demo-reg/pillnav");
    expect(pill.stacks).toEqual(["js-css", "ts-tw"]);
    expect(pill.access).toBe("code");
    expect(pill.local).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("amicro.vercel.app's 5 corrupt HTML cached items are downgraded or purged while card-carousel stays local code", () => {
  const byId = new Map(items.filter((i) => i.parent === "amicro-vercel-app").map((i) => [i.id, i]));
  const good = byId.get("amicro-vercel-app/card-carousel");
  expect(good).toBeDefined();
  expect(good.access).toBe("code");
  expect(good.local).toBe(true);
  for (const name of ["activity-heatmap", "card-cover-flow", "dither-donut-chart", "dither-growth-chart", "uptime-chart"]) {
    const it = byId.get(`amicro-vercel-app/${name}`);
    expect(it).toBeDefined();
    expect(it.local).toBeUndefined();
    if (existsSync(join(FILE.corpus, "sites", "amicro.vercel.app", "items", `${name}.json`))) {
      expect(it.access).toBe("page");
      expect(it.install_url).toBeUndefined();
    }
  }
});
