#!/usr/bin/env bun
// Item layer (MCP-PLAN 3.1–3.4): one record per component or docs page inside a catalog entry.
// Adapters 1–2 only read what is already on disk (no network, no LLM):
//   1 registry — catalog/corpus/sites/<domain>/registry.json   → access code | gated
//   2 llms.txt — link lines of catalog/corpus/sites/<domain>/llms.txt that point at component pages → access page
// After the sitemap (3) and api (5) adapters, a registry item still without a url takes the page url that
// tools/registry-urls.mjs verified for it (catalog/corpus/sites/<domain>/registry-urls.json).
// Repos (MCP-PLAN 6.2): a repo's saved registry.json goes through adapter 1; a repo without one gets adapter 4, the component
// files of its cached GitHub tree (tools/repo-trees.mjs, catalog/corpus/repos/<owner>__<repo>/tree.json). A repo whose own
// site already has registry items gets neither: the site's items carry install urls and docs pages. An agent-skill repo's
// SKILL.md files are `docs` items (tools/repo-skills.mjs: the frontmatter cached in catalog/corpus/repos/<o>__<r>/skills.json).
// Tags come from tools/tag.mjs (taxonomy aliases); an entry whose 2B record types it an asset set (icon-set, asset-library)
// is re-tagged without elements when tag.mjs recordAssetGate's guard agrees. A site's items with a url and no description then
// take what their page's <head> says (tools/page-info.mjs over the tools/page-meta.mjs cache): a description, an og image,
// out when the page is gone, elements from the description where that is safe. Output: catalog/items/<entry-id>.json
// (generated, never edit).
//
//   bun tools/items.mjs            build + write catalog/items/, print items per entry and the change since last build
//   bun tools/items.mjs --dry      build + print the report only
import { readdirSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { FILE, OUT, loadJSON, saveJSON, slug, repoParts, encodeItemPath } from "./lib.mjs";
import { tagItem, loadTagOverrides, SKIP_TYPE, recordAssetGate, withAssetReg, regOf } from "./tag.mjs";
import { loadFilters, loadPattern, loadSitemap, sitemapScan } from "./sitemap-items.mjs";
import { apiItems } from "./api-21st.mjs";
import { repoKey, repoDirOf, repoSelection, loadTree, treeItems, siteTwins, registryOverlap, blobUrl, loadRepoOverrides, repoOverrideOf } from "./repo-trees.mjs";
import { loadSkills, skillItems } from "./repo-skills.mjs";
import { applyPageInfo, loadPageMeta } from "./page-info.mjs";
import { digestFile } from "./metadata.mjs";

export const ITEMS_DIR = join(OUT, "items");
const SITES = join(FILE.corpus, "sites");

const directRegistryOf = (e) => e.probe?.registry || e.probe?.registry_index || e.probe?.registry_root || null;
// Shared multi-project hosts where a single page entry (e.g. akveo.github.io/eva-icons) must never hijack another project's sitemap.
const SHARED_PROJECT_HOST = /(?:^|\.)(?:github\.io|substack\.com|itch\.io|medium\.com|notion\.site|notion\.so)$|^marketplace\.visualstudio\.com$/i;

/** The entry that owns a corpus folder: the root site of the domain, else the first entry with a registry, else the first. */
export function parentsByDomain(entries) {
  const byDomain = new Map();
  const subpathReg = new Map();
  for (const e of entries) {
    if (e.kind === "page" && directRegistryOf(e) && !subpathReg.has(e.domain)) subpathReg.set(e.domain, directRegistryOf(e));
    const cur = byDomain.get(e.domain);
    const rank = (x) => (x.kind === "site" ? 0 : directRegistryOf(x) ? 1 : 2);
    if (!cur || rank(e) < rank(cur)) byDomain.set(e.domain, e);
  }
  byDomain._subpathReg = subpathReg;
  return byDomain;
}

const registryOf = (e, subpathReg = null) =>
  directRegistryOf(e) || (e?.kind === "site" && subpathReg?.get(e.domain)) || null;

// ---------------------------------------------------------------- adapter 1: registries

// reactbits ships every component four times: Name-TS-TW, -TS-CSS, -JS-TW, -JS-CSS.
const STACK = /[-_](ts|js)[-_](tw|css)$/i;
export const stackOf = (name) => (STACK.exec(name) || []).slice(1, 3).join("-").toLowerCase() || null;
export const baseName = (name) => name.replace(STACK, "");
// demo-* / *-demo / registry:example items illustrate a component; they attach to it instead of being items.
const DEMO = /(^|[-_])demos?([-_]|$)/i;
export const isDemo = (raw) => raw.type === "registry:example" || DEMO.test(raw.name);
const demoBase = (name) => name.replace(/(^|[-_])demos?(?=[-_]|$)/i, "").replace(/^[-_]+|[-_]+$/g, "");

/** Cache of tools/registry-access.mjs: which items of a gated registry install freely. */
export const registryAccessFile = (domain) => join(SITES, domain, "registry-access.json");

/**
 * A registry item its own index labels paid (shadcnstore `meta.paid`, bundui `meta.isPro`, shadcncraft `meta.tier: "pro"`,
 * snapcn `meta.access: "pro"`). The vendor's licence holds even where the item JSON is served openly (bundui's is), and it
 * is the only signal for registries whose robots.txt forbids checking ahead (shadcnstore). `tier` alone is not access:
 * ds.interlace uses it for kinds (chart, effect …), so only pro / paid / premium values count.
 */
export const paidByMeta = (meta) =>
  !!meta &&
  typeof meta === "object" &&
  (["paid", "isPaid", "pro", "isPro", "premium", "isPremium"].some((k) => meta[k] === true) ||
    ["tier", "access", "plan", "license"].some((k) => /^(pro|paid|premium)$/i.test(String(meta[k] ?? ""))));

const normalizeInstallBase = (base) => {
  const clean = String(base).replace(/\/+$/, "");
  return /^http:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/i.test(clean) ? clean.replace(/^http:\/\//i, "https://") : clean;
};

const hasNonEmptyValues = (obj) => {
  if (typeof obj === "string") return obj.trim().length > 0;
  if (!obj || typeof obj !== "object") return false;
  return Object.values(obj).some((v) =>
    typeof v === "string" ? v.trim().length > 0 : v && typeof v === "object" ? hasNonEmptyValues(v) : Boolean(v),
  );
};

/** True when a registry item definition carries real inline source (non-empty file content, css, or cssVars). */
export function defHasSource(def) {
  if (!def || typeof def !== "object" || Array.isArray(def)) return false;
  if (Array.isArray(def.files) && def.files.some((f) => typeof f?.content === "string" && f.content.trim().length > 0)) return true;
  if (hasNonEmptyValues(def.css)) return true;
  if (hasNonEmptyValues(def.cssVars)) return true;
  return false;
}

function dirHasFiles(dir) {
  if (!existsSync(dir)) return false;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (dirHasFiles(p)) return true;
      } else if (e.isFile() && statSync(p).size > 0) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Inspect local corpus files for one registry item: extracted `src/<slug>/` files, or `items/<slug>.json`.
 * Empty stubs (no inline content/css/cssVars and no font/registryDependencies) and cached HTML SPA/error pages
 * are flagged as `emptyStub: true` so they are never advertised as code. Non-HTML truncated JSON parse errors
 * return `{ local: false, emptyStub: false }` so an interrupted cache write does not downgrade a live remote item.
 */
export function localItemStatus(dir, name) {
  const s = slug(name);
  if (dirHasFiles(join(dir, "src", s))) return { local: true, emptyStub: false };
  const itemFile = join(dir, "items", `${s}.json`);
  if (!existsSync(itemFile)) return { local: false, emptyStub: false };
  let rawText;
  try {
    rawText = readFileSync(itemFile, "utf8");
  } catch {
    return { local: false, emptyStub: false };
  }
  let def;
  try {
    def = JSON.parse(rawText);
  } catch {
    if (/^\s*<(!doctype|html|head|body)\b/i.test(rawText.slice(0, 512))) {
      return { local: false, emptyStub: true, corrupt: true };
    }
    return { local: false, emptyStub: false };
  }
  if (!def || typeof def !== "object" || Array.isArray(def)) return { local: false, emptyStub: true, corrupt: true };
  if (defHasSource(def)) return { local: true, emptyStub: false };
  if (def.font || (Array.isArray(def.registryDependencies) && def.registryDependencies.length > 0)) {
    return { local: false, emptyStub: false };
  }
  return { local: false, emptyStub: true };
}

const isInlineEmptyStub = (raw, local) =>
  !local &&
  Array.isArray(raw?.files) &&
  raw.files.length === 0 &&
  !defHasSource(raw) &&
  !raw.font &&
  !(Array.isArray(raw.registryDependencies) && raw.registryDependencies.length > 0);

const accessCountsCache = new WeakMap();

/**
 * Access and install url of one registry name. A name its registry labels paid (`meta`, paidByMeta) is `gated`. A registry
 * the probe saw gated keeps `gated` unless registry-access.json verified that name's JSON as free (then `code`, installed
 * from the registry's verified base); one it saw free stays `code` unless registry-access.json (--all-code, brief 29) found
 * that name gated. `checked` accepts either `{ base, items }` (from loadAccessChecks) or a plain `{ name: "code"|"gated" }` map.
 */
export function registryAccess(reg, name, checked = null, meta = null, { local = false, kind = "site" } = {}) {
  if (paidByMeta(meta)) return { access: "gated", install_url: null };
  const checkedMap =
    checked && typeof checked === "object"
      ? checked.items && typeof checked.items === "object"
        ? checked.items
        : checked.results && typeof checked.results === "object"
          ? checked.results
          : checked
      : null;
  const checkedBase =
    checked && typeof checked === "object" && typeof checked.base === "string" && /^https?:\/\//i.test(checked.base)
      ? checked.base
      : null;
  const gated = reg?.item_status === 401 || reg?.item_status === 403;
  const verdict = checkedMap?.[name];
  const verifiedCode = verdict === "code" || verdict === 200;
  const cachedCounts = checkedMap ? accessCountsCache.get(checkedMap) : null;
  const gatedCount = cachedCounts ? cachedCounts.gatedCount : checkedMap ? Object.values(checkedMap).filter((v) => v === "gated").length : 0;
  const codeCount = cachedCounts ? cachedCounts.codeCount : checkedMap ? Object.values(checkedMap).filter((v) => v === "code" || v === 200).length : 0;
  const mixedFreemium = gatedCount >= 5;
  const probeLive = reg?.item_status === 200;
  const deadOrAbsent = !reg?.url || !probeLive;
  // On a host with absent/non-200 probe.registry whose access cache proves it is gated (e.g. shadcn.io: 7,777 gated),
  // any item not explicitly verified "code" is gated — even if an old cached copy exists on disk.
  const gatedByAccessCache = deadOrAbsent && ((!reg?.url && gatedCount > 0) || mixedFreemium) && !verifiedCode;
  // On a known mixed freemium host (>= 5 gated verdicts), never optimistically tag unchecked remote items as free code.
  const uncheckedFreemiumRemote = mixedFreemium && !local && verdict === undefined;
  const free = gated && verifiedCode;
  const pro = !gated && (verdict === "gated" || gatedByAccessCache || uncheckedFreemiumRemote);
  const access = (gated && !free) || pro ? "gated" : "code";
  if (access !== "code") return { access, install_url: null };
  const probedItemBase = typeof reg?.item_base === "string" && /^https?:\/\//i.test(reg.item_base) ? reg.item_base : null;
  const indexDir = reg?.url ? reg.url.replace(/\/[^/]+\.json$/, "") : null;
  const probeBase =
    probeLive
      ? probedItemBase || indexDir
      : free
        ? probedItemBase || checkedBase || indexDir
        : null;
  // When probe.registry is absent or dead/402/404, only trust checkedBase for explicitly verifiedCode items,
  // or for local items when probe found a live registry index at a different directory (e.g. ui.shadcn.com /r vs /r/styles/new-york-v4).
  const altVerifiedBase =
    Boolean(checkedBase && indexDir) &&
    reg?.item_status !== 402 &&
    normalizeInstallBase(checkedBase) !== normalizeInstallBase(indexDir);
  const base = probeBase || (checkedBase && (verifiedCode || (local && altVerifiedBase)) ? checkedBase : null);
  // A non-repo registry item with neither a local source copy nor a live/verified remote base cannot be fetched as code
  // when the probe confirmed no public item JSON (404 / 402 / absent registry, e.g. easyui-site, shuip-plvo-dev non-local).
  // Repo registries (kind === "repo") fetch from GitHub trees, and transient/robots-blocked sites (item_status === 0, e.g.
  // hextaui.com) stay code because live fetches still work.
  if (kind !== "repo" && !base && !local && codeCount === 0 && (!reg?.url || reg?.item_status === 404 || reg?.item_status === 402)) {
    return { access: "page", install_url: null };
  }
  return {
    access: "code",
    install_url: base ? `${normalizeInstallBase(base)}/${encodeItemPath(name)}.json` : null,
  };
}

export function loadAccessChecks(domain, { file = registryAccessFile(domain), warn = console.error } = {}) {
  if (!existsSync(file)) return null;
  try {
    const data = loadJSON(file);
    if (!data || typeof data !== "object") return null;
    const items = data.results && typeof data.results === "object" && !Array.isArray(data.results) ? data.results : null;
    const base = typeof data.base === "string" && /^https?:\/\//i.test(data.base) ? data.base : null;
    if (!items && !base) return null;
    const itemMap = items || {};
    let gatedCount = 0;
    let codeCount = 0;
    for (const v of Object.values(itemMap)) {
      if (v === "gated") gatedCount++;
      else if (v === "code" || v === 200) codeCount++;
    }
    accessCountsCache.set(itemMap, { gatedCount, codeCount });
    return { base, items: itemMap };
  } catch (e) {
    warn(`warn: ${file}: ${e.message} — access checks ignored`);
    return null;
  }
}

/** `dir` is the corpus folder (a site's by default; a repo's for repo entries, whose `domain` is "github.com/<o>/<r>"). */
export function registryItems(domain, parent, ov, dir = join(SITES, domain), subpathReg = null) {
  const file = join(dir, "registry.json");
  let data;
  try {
    data = loadJSON(file);
  } catch {
    return [];
  }
  const list = (Array.isArray(data) ? data : data?.items || []).filter((r) => r?.name);
  const reg = registryOf(parent, subpathReg) || {};
  const checked = loadAccessChecks(domain);
  const out = new Map(); // id -> item
  const demos = [];
  for (const raw of list) {
    if (isDemo(raw) && !SKIP_TYPE.test(raw.type || "")) {
      demos.push(raw);
      continue;
    }
    const stack = stackOf(raw.name);
    const name = stack ? baseName(raw.name) : raw.name;
    const id = `${parent.id}/${slug(name)}`;
    const prev = out.get(id);
    if (prev) {
      // stack builds of one component (or a name that slugs the same): one item, every registry name kept
      if (stack && !prev.stacks?.includes(stack)) (prev.stacks ||= []).push(stack);
      if (!prev.local && localItemStatus(dir, raw.name).local) {
        prev.local = true;
        if (prev.access === "page") {
          const ra = registryAccess(reg, raw.name, checked, raw.meta, { local: true, kind: parent.kind });
          if (ra.access === "code") {
            prev.access = "code";
            if (ra.install_url) prev.install_url = ra.install_url;
          }
        }
      }
      prev.names.push(raw.name);
      continue;
    }
    const t = tagItem({ reg: domain, name, title: raw.title || "", description: raw.description || "", type: raw.type || "" }, { overrides: ov });
    const status = localItemStatus(dir, raw.name);
    const emptyStub = status.emptyStub || isInlineEmptyStub(raw, status.local);
    let { access, install_url } = registryAccess(reg, raw.name, checked, raw.meta, { local: status.local, kind: parent.kind });
    if (emptyStub && (access === "code" || (access === "gated" && !paidByMeta(raw.meta) && checked?.items?.[raw.name] !== "gated"))) {
      access = "page";
      install_url = null;
    }
    out.set(id, {
      id,
      parent: parent.id,
      name: raw.title || name,
      ...(raw.title && raw.title !== name ? { slug: name } : {}),
      names: [raw.name], // registry names to fetch (get_component); several when stack builds merged
      ...(raw.description ? { description: String(raw.description).replace(/\s+/g, " ").trim() } : {}),
      elements: t.elements,
      variants: t.variants,
      access,
      granularity: "variant",
      ...(stack ? { stacks: [stack] } : {}),
      ...(raw.type ? { type: raw.type } : {}),
      ...(install_url ? { install_url } : {}),
      ...(status.local && access === "code" ? { local: true } : {}),
      from: "registry",
    });
  }
  // demos attach to the component they show (by name), else stay items of their own
  const byName = new Map([...out.values()].map((i) => [(i.slug || i.name).toLowerCase(), i]));
  for (const raw of demos) {
    const target = byName.get(baseName(demoBase(raw.name)).toLowerCase()) || out.get(`${parent.id}/${slug(baseName(demoBase(raw.name)))}`);
    if (target) (target.examples ||= []).push(raw.name);
    else {
      const id = `${parent.id}/${slug(raw.name)}`;
      if (out.has(id)) continue;
      const t = tagItem({ reg: domain, name: demoBase(raw.name) || raw.name, title: raw.title || "", type: "" }, { overrides: ov });
      const status = localItemStatus(dir, raw.name);
      const emptyStub = status.emptyStub || isInlineEmptyStub(raw, status.local);
      let { access, install_url } = registryAccess(reg, raw.name, checked, raw.meta, { local: status.local, kind: parent.kind });
      if (emptyStub && (access === "code" || (access === "gated" && !paidByMeta(raw.meta) && checked?.items?.[raw.name] !== "gated"))) {
        access = "page";
        install_url = null;
      }
      out.set(id, {
        id,
        parent: parent.id,
        name: raw.title || raw.name,
        names: [raw.name],
        ...(raw.description ? { description: String(raw.description).replace(/\s+/g, " ").trim() } : {}),
        elements: t.elements,
        variants: t.variants,
        access,
        granularity: "example",
        ...(raw.type ? { type: raw.type } : {}),
        ...(install_url ? { install_url } : {}),
        ...(status.local && access === "code" ? { local: true } : {}),
        from: "registry",
      });
    }
  }
  for (const i of out.values()) for (const k of ["stacks", "examples"]) if (i[k]?.length > 1) i[k].sort();
  return [...out.values()];
}

// ---------------------------------------------------------------- adapter 2: llms.txt link lines

// A docs page is an item when its path sits under a component-ish segment, or under /docs/ and its slug names an element.
// Locale copies (/cn/, /ja/ …) and blog, changelog, guide and API pages are not.
const COMPONENT_SEGMENT = /^(components?|blocks?|ui|sections?|elements|primitives|effects|animations?|backgrounds|text-animations|widgets|patterns|charts|buttons|cards|inputs|layouts?|navigation|overlays?|feedback|forms?|data-display)$/i;
const SKIP_SEGMENT = /^(blog|posts?|news|changelog|releases?|careers|jobs|legal|privacy|terms|pricing|about|contact|press|showcase|customers|stories|compare|vs|alternatives|glossary|api|reference|llms|guides?|tutorials?|articles|help|support|faq|getting-started|installation|introduction|migration|cli|mcp|theming|themes?)$/i;
const LOCALE = /^(cn|zh|zh-cn|zh-hans|zh-hant|zh-tw|ja|jp|ko|kr|fr|de|es|pt|pt-br|ru|it|id|tr|vi|th|pl|nl|ar|hi|uk|he|sv|da|fi|no|nb|cs|hu|ro|el|bg|fa|ms)$/i;
export { COMPONENT_SEGMENT, SKIP_SEGMENT, LOCALE };
// Only design entries get docs-page items: a Stripe API reference or a support centre also has "elements" and "contact" pages.
const UI_CATEGORIES = new Set(["components", "sections", "inspiration", "templates", "motion", "color-effects", "layout", "registries", "design-rules"]);
const LINK = /^\s*[-*]\s*\[([^\]]+)\]\(([^)\s]+)\)(?:\s*[:—–-]\s*(.*))?$/gm;
// Structured skill blocks (e.g. ui-skills.com/llms.txt): `- Title (owner/slug)\n  page: /skills/...\n  description: ...`
const STRUCTURED_SKILL = /^-\s+([^\n]+)\n((?:  [a-z]+:[^\n]+\n?)+)/gm;

export function llmsLinks(text, domain) {
  const out = [];
  for (const m of text.matchAll(LINK)) {
    let u;
    try {
      u = new URL(m[2], `https://${domain}/`);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    out.push({ title: m[1].trim(), url: u.toString(), host: u.hostname.replace(/^www\./, ""), path: u.pathname, desc: (m[3] || "").trim() });
  }
  for (const m of text.matchAll(STRUCTURED_SKILL)) {
    const fields = {};
    for (const line of m[2].split(/\r?\n/)) {
      const kv = /^\s+([a-z]+):\s*(.+)$/.exec(line);
      if (kv) fields[kv[1]] = kv[2].trim();
    }
    if (!fields.page) continue;
    let u;
    try {
      u = new URL(fields.page, `https://${domain}/`);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    out.push({ title: m[1].trim(), url: u.toString(), host: u.hostname.replace(/^www\./, ""), path: u.pathname, desc: (fields.description || "").trim(), structuredSkill: true });
  }
  return out;
}

/** null when the link is not a component docs page; else { slug, segs } */
export function docsPage(link, domain, { ov }) {
  if (link.host !== domain.replace(/^www\./, "")) return null;
  const segs = link.path
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s).replace(/\.(md|mdx|txt|html?)$/i, ""));
  if (segs.length < 2) return null;
  if (segs.some((s) => LOCALE.test(s) || SKIP_SEGMENT.test(s))) return null;
  const last = segs[segs.length - 1];
  if (!/[a-z]/i.test(last) || last === "index" || COMPONENT_SEGMENT.test(last)) return null; // section index pages
  if (link.structuredSkill && segs[0] === "skills") return { slug: segs.slice(1).join("-"), segs, isSkill: true };
  const under = segs.slice(0, -1).some((s) => COMPONENT_SEGMENT.test(s));
  if (under) return { slug: last, segs };
  if (segs.includes("docs") || segs.includes("skills") || segs.includes("rules")) {
    if (segs.includes("skills") || segs.includes("rules")) return { slug: last, segs, isSkill: true };
    const t = tagItem({ reg: domain, name: last, title: "", type: "" }, { overrides: ov });
    if (t.elements.length) return { slug: last, segs };
  }
  return null;
}

const pageKey = (u) => {
  try {
    const x = new URL(u);
    return x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
};

/**
 * An llms.txt link to a raw markdown file (`/components/haptic.md`, `/raw/docs/…/x.md`, `/markdown/docs/x.md`) is
 * what an agent reads, not the page a person opens. When the site's own sitemap lists the html twin — the path
 * without the extension, without a /raw[/en] or /markdown prefix, or under /docs — that page is the url.
 * `sitemapKeys` = Map(pageKey → sitemap loc). Anything else keeps the link as it is.
 */
export function htmlTwin(url, sitemapKeys) {
  if (!sitemapKeys?.size || !/\.mdx?$/i.test(new URL(url).pathname)) return url;
  const x = new URL(url);
  const host = x.hostname.replace(/^www\./, "");
  const path = x.pathname.replace(/\.mdx?$/i, "").replace(/\/+$/, "");
  const paths = [path];
  for (const pre of ["/raw/en", "/raw", "/markdown", "/md"])
    if (path.startsWith(`${pre}/`)) paths.push(path.slice(pre.length), `/docs${path.slice(pre.length)}`);
  for (const p of paths) {
    const loc = sitemapKeys.get(host + p);
    if (loc) return loc;
  }
  return url;
}

const cleanTitle = (t) => t.replace(/\s*\(\d+\)\s*$/, "").replace(/\s+/g, " ").trim();

function llmsItems(domain, parent, ov, taken, subpathReg = null) {
  const file = join(SITES, domain, "llms.txt");
  if (!existsSync(file)) return [];
  if (!parent.categories.some((c) => UI_CATEGORIES.has(c)) && !registryOf(parent, subpathReg)) return [];
  const out = [];
  let keys; // pageKey → loc of the site's sitemap, read only when a markdown link shows up
  const pageUrl = (u) => {
    if (!/\.mdx?$/i.test(new URL(u).pathname)) return u;
    keys ??= new Map((loadSitemap(domain)?.urls || []).map((x) => x?.loc ?? x?.url ?? x).filter((l) => typeof l === "string").map((l) => [pageKey(l), l]));
    return htmlTwin(u, keys);
  };
  for (const link of llmsLinks(readFileSync(file, "utf8"), domain)) {
    const page = docsPage(link, domain, { ov });
    if (!page) continue;
    link.url = pageUrl(link.url);
    const id = `${parent.id}/${slug(page.slug)}`;
    const reg = taken.get(id);
    if (reg) {
      // the registry already has this component: the docs page becomes its url
      if (reg.from === "registry" && !reg.url) reg.url = link.url;
      continue;
    }
    const name = cleanTitle(link.title) || page.slug;
    const t = page.isSkill || parent.type === "design-rules"
      ? { elements: [], variants: {} }
      : tagItem({ reg: domain, name: page.slug, title: name, type: "" }, { overrides: ov });
    const item = {
      id,
      parent: parent.id,
      name,
      url: link.url,
      ...(link.desc ? { description: link.desc.replace(/\s+/g, " ") } : {}),
      elements: t.elements,
      variants: t.variants,
      access: "page",
      granularity: "page",
      from: "llms",
    };
    taken.set(id, item);
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------- registry url templates (brief 16)

/** Cache of tools/registry-urls.mjs: verified page urls of registry items no sitemap lists. */
export const registryUrlsFile = (domain) => join(SITES, domain, "registry-urls.json");

/** `results` (item id → url | null) of one domain's cache, or null; a broken file warns and counts as none. */
export function loadTemplateUrls(domain, { file = registryUrlsFile(domain), warn = console.error } = {}) {
  if (!existsSync(file)) return null;
  try {
    const results = JSON.parse(readFileSync(file, "utf8"))?.results;
    if (!results || typeof results !== "object" || Array.isArray(results)) throw new Error("no results object");
    return results;
  } catch (e) {
    warn(`warn: ${file.replace(/^.*catalog\/corpus\//, "corpus/")}: ${e.message} — template urls ignored`);
    return null;
  }
}

/** A url-less registry item takes `results[item.id]` when it is an http(s) url; nothing else changes. Returns the count. */
export function applyTemplateUrls(items, results) {
  if (!results) return 0;
  let n = 0;
  for (const i of items) {
    const url = results[i.id];
    if (i.from !== "registry" || i.url || typeof url !== "string" || !/^https?:\/\//.test(url)) continue;
    i.url = url;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- build

/** Per-entry stats of the last buildItems() run: entry id → { domain, scan, auto }. */
export const sitemapStats = new Map();
/** Per-entry count of urls the last buildItems() run took from registry-urls.json: entry id → { domain, filled }. */
export const templateStats = new Map();
/** Per-repo outcome of the last buildItems() run: entry id → { key, from, items, capped, primitives, skip, twins }. */
export const repoStats = new Map();
/**
 * The record-type asset gate of the last buildItems() run, for every asset-typed entry with items: entry id →
 * { reg, type, gate, why, tagged, items, after?, changed?, lost? } (after: items with an element once gated; changed: items
 * whose elements changed; lost: element → items that lost it).
 */
export const assetGateStats = new Map();
/** Per-entry outcome of the page records (tools/page-info.mjs) in the last buildItems() run: entry id → stats. */
export const pageInfoStats = new Map();
/** Hosts whose pages answered 404 / 410 for more than DEAD_SHARE of their items: kept, for a pattern review. */
export const deadHostStats = [];

/** An entry's own lines (catalog description, title, about, its homepage's meta description): never an item's description. */
function siteLines(entry) {
  const lines = [entry.desc, entry.title, entry.about];
  const file = digestFile(entry.id);
  if (existsSync(file)) {
    try {
      lines.push(loadJSON(file)?.pages?.[0]?.description);
    } catch {
      /* no digest line */
    }
  }
  return lines.filter(Boolean);
}

/**
 * The record type's asset gate (tools/tag.mjs recordAssetGate) on one entry's items: the overrides to re-tag them with
 * when it gates, else null. A hand gate (overrides.json items.<id>.type) already holds, so it is not asked.
 */
function assetGateOf(entry, items, overrides) {
  const reg = regOf(entry);
  if (!items.length || overrides.assetDomains.has(reg)) return null;
  const g = recordAssetGate(entry, items);
  if (g.why !== "not an asset type") assetGateStats.set(entry.id, { reg, type: entry.type, ...g });
  return g.gate ? withAssetReg(overrides, reg) : null;
}

/** What the gate changed: the entry's stats get `after`, `changed` and `lost` (element → items that lost it). */
function noteAssetGate(entry, before, after) {
  const was = new Map(before.map((i) => [i.id, i.elements]));
  const lost = {};
  let changed = 0;
  for (const i of after) {
    const old = was.get(i.id) || [];
    if (old.join() === i.elements.join()) continue;
    changed++;
    for (const el of old) if (!i.elements.includes(el)) lost[el] = (lost[el] || 0) + 1;
  }
  Object.assign(assetGateStats.get(entry.id), { after: after.filter((i) => i.elements.length).length, changed, lost });
}

/** A repo registry item's page: the first file its registry.json lists, at the cached tree's commit (HEAD without one). */
function repoRegistryUrls(entry, items, tree) {
  let data;
  try {
    data = loadJSON(join(repoDirOf(entry), "registry.json"));
  } catch {
    return;
  }
  const { owner, repo } = repoParts(entry.url);
  const files = new Map((Array.isArray(data) ? data : data?.items || []).filter((r) => r?.name).map((r) => [r.name, (r.files || []).map((f) => f?.path).find((x) => typeof x === "string")]));
  for (const i of items) {
    const path = files.get(i.names?.[0]);
    const url = path && blobUrl(owner, repo, tree?.status === "ok" ? tree.sha : null, path);
    if (url && !i.url) i.url = url;
  }
}

/** Items of every repo entry (adapter 1 on a registry.json, else adapter 4), after the sites: `byEntry` holds the site items. */
function repoItems(entries, byEntry, parents, overrides) {
  const homepages = new Map();
  for (const e of entries) {
    if (e.kind !== "repo" || !repoKey(e)) continue;
    const file = join(repoDirOf(e), "registry.json");
    if (!existsSync(file)) continue;
    try {
      const home = loadJSON(file)?.homepage;
      if (typeof home === "string") homepages.set(e.id, home);
    } catch {
      /* a broken registry.json gives no items either */
    }
  }
  const twins = siteTwins(entries, { homepages });
  // catalog/overrides.json repo_trees: per-repo skip, roots, exclude, max (tools/repo-trees.mjs)
  const { byRepo, warnings } = loadRepoOverrides(entries.filter((e) => e.kind === "repo"));
  for (const w of warnings) console.error(`warn: overrides.json ${w} — ignored`);
  const siteRegistries = new Map(); // site entry id → its registry item ids (a tree that repeats one site's names is that site)
  for (const [id, items] of byEntry) {
    const ids = items.filter((i) => i.from === "registry").map((i) => i.id);
    if (ids.length) siteRegistries.set(id, new Set(ids));
  }
  for (const e of entries) {
    if (e.kind !== "repo" || !repoKey(e)) continue;
    const stat = { key: repoKey(e), from: null, items: 0, capped: 0, primitives: 0, skip: null, twins: [] };
    const override = repoOverrideOf(e, byRepo);
    const sites = (twins.get(e.id) || []).map((d) => parents.get(d)).filter(Boolean);
    stat.twins = sites.filter((p) => (byEntry.get(p.id) || []).some((i) => i.from === "registry")).map((p) => p.id);
    const hasRegistry = existsSync(join(repoDirOf(e), "registry.json"));
    const sel = repoSelection(e);
    const tree = hasRegistry || sel.take ? loadTree(e) : null;
    // the repo's items under one set of tag overrides → { items, info } (info: the stat fields it decides)
    const build = (ov) => {
      let items = [];
      const info = {};
      if (stat.twins.length) info.skip = "site has the registry";
      else if (override?.skip) info.skip = `override: ${override.skip}`;
      else if (hasRegistry && (items = registryItems(regOf(e), e, ov, repoDirOf(e))).length) {
        repoRegistryUrls(e, items, tree);
        info.from = "registry";
      } else if (!sel.take) info.skip = sel.reason;
      else if (!tree && !sel.rules) info.skip = "no tree cached";
      else if (tree && tree.status !== "ok" && !sel.rules) info.skip = tree.status;
      else if (sel.skills) {
        // agent-skill or design-rules repo: SKILL.md frontmatter cache + design-rules README DESIGN.md collections
        const cache = tree ? loadSkills(e, { sha: tree.sha }) : null;
        if (cache) {
          const s = skillItems(e, tree, cache, { overrides: ov });
          items = s.items;
          Object.assign(info, { from: "repo-skill", capped: s.capped });
          if (!items.length) info.skip = "agent-skill (no SKILL.md files)";
        } else if (sel.rules) {
          const readmeFile = join(repoDirOf(e), "README.md");
          if (existsSync(readmeFile)) {
            const md = readFileSync(readmeFile, "utf8");
            const seen = new Set();
            let heading = "";
            for (const line of md.split(/\r?\n/)) {
              const hm = /^###\s+(.+)$/.exec(line);
              if (hm) { heading = hm[1].trim(); continue; }
              const lm = /^\s*[-*]\s+\[\*\*([^*]+)\*\*\]\((https?:\/\/[^)\s]+)\)\s*[-—–:]\s*(.+)$/.exec(line) ||
                /^\s*[-*]\s+\[([^\]]+)\]\((https?:\/\/[^)\s]+design-md[^)\s]*)\)\s*[-—–:]\s*(.+)$/i.exec(line);
              if (!lm) continue;
              const brand = lm[1].trim();
              const url = lm[2].trim();
              const desc = lm[3].trim();
              const id = `${e.id}/${slug(brand)}`;
              if (!brand || seen.has(id) || !/design[-_.]?md/i.test(url + " " + heading + " " + e.name)) continue;
              seen.add(id);
              items.push({
                id,
                parent: e.id,
                name: `${brand} DESIGN.md`,
                url,
                description: `${heading ? `[${heading}] ` : ""}${desc}`.slice(0, 400),
                elements: [],
                variants: {},
                access: "page",
                granularity: "page",
                from: "repo-skill",
              });
            }
          }
          if (items.length) Object.assign(info, { from: "repo-skill", capped: 0 });
          else info.skip = "design-rules (no cached tree or DESIGN.md entries)";
        } else {
          info.skip = "agent-skill (no skills cache: bun tools/repo-skills.mjs --fetch)";
        }
      } else {
        const t = treeItems(e, tree, { overrides: ov, repoOverride: override });
        const same = registryOverlap(t.items.map((i) => i.id), siteRegistries);
        items = same ? [] : t.items;
        Object.assign(info, { from: "repo-tree", capped: same ? 0 : t.capped, primitives: t.primitives });
        if (same) Object.assign(info, { skip: "site has the same components", twins: [same] });
        else if (!items.length) info.skip = "no component files";
      }
      return { items, info };
    };
    let { items, info } = build(overrides);
    const gated = assetGateOf(e, items, overrides);
    if (gated) {
      const before = items;
      ({ items, info } = build(gated));
      noteAssetGate(e, before, items);
    }
    Object.assign(stat, info);
    stat.items = items.length;
    repoStats.set(e.id, stat);
    if (items.length) byEntry.set(e.id, items);
  }
}

/** The items of one corpus folder (adapters 1, 2, 3, 5 and the registry url templates), tagged under `overrides`. */
function domainItems(domain, parent, overrides, { templateUrls = true, warn = true, subpathReg = null } = {}) {
  const reg = existsSync(join(SITES, domain, "registry.json")) ? registryItems(domain, parent, overrides, join(SITES, domain), subpathReg) : [];
  const taken = new Map(reg.map((i) => [i.id, i]));
  const docs = llmsItems(domain, parent, overrides, taken, subpathReg);
  const maps = [];
  const pattern = loadPattern(domain, { strict: false }); // adapter 3: catalog/patterns/<domain>.json
  // Guard shared multi-project hosts (e.g. akveo.github.io/eva-icons vs /nebular) so one project's page entry never steals another project's sitemap.
  const sharedHostMismatch =
    SHARED_PROJECT_HOST.test(domain) &&
    parent.kind === "page" &&
    (() => {
      try {
        const firstSeg = new URL(parent.url).pathname.split("/").filter(Boolean)[0]?.toLowerCase();
        const patRe = String(pattern?.match || pattern?.include || "");
        return Boolean(firstSeg && patRe && !patRe.toLowerCase().includes(firstSeg));
      } catch {
        return false;
      }
    })();
  if (pattern && !pattern.skip && !sharedHostMismatch) {
    const filters = loadFilters(domain, pattern);
    if (warn)
      for (const e of filters.empty)
        console.error(`warn: ${domain}: filter page ${e.kind} "${e.key}" yielded 0 matching links (JS-rendered, or not fetched)`);
    const scan = sitemapScan(domain, parent, { overrides, taken, pattern, sitemap: loadSitemap(domain), filters });
    maps.push(...scan.items);
    sitemapStats.set(parent.id, { domain, scan, auto: pattern.status === "auto" });
  }
  const api = apiItems(domain, parent, { overrides, taken }); // adapter 5: 21st.dev component pages (gated)
  const filled = templateUrls ? applyTemplateUrls(reg, loadTemplateUrls(domain)) : 0;
  if (filled) templateStats.set(parent.id, { domain, filled });
  return [...reg, ...docs, ...maps, ...api];
}

/**
 * entries = catalog.json items → Map(entry id → items[]); `only` limits the build to one corpus folder;
 * `templateUrls: false` leaves the registry-urls.json cache out (tools/registry-urls.mjs decides what to check);
 * `pageInfo: false` leaves the page records out (tools/page-info.mjs).
 */
export function buildItems(entries, { overrides = loadTagOverrides(), only = null, templateUrls = true, pageInfo = true } = {}) {
  const parents = parentsByDomain(entries);
  const byEntry = new Map();
  sitemapStats.clear();
  templateStats.clear();
  repoStats.clear();
  assetGateStats.clear();
  pageInfoStats.clear();
  deadHostStats.length = 0;
  const pageCaches = new Map(); // host → page-meta records, read once per build
  const pagesOf = (host) => {
    if (!pageCaches.has(host)) pageCaches.set(host, loadPageMeta(host));
    return pageCaches.get(host);
  };
  const profiles = new Map();
  const itemFixes = loadJSON(FILE.overrides, {})?.item_fixes || {};
  if (!existsSync(SITES)) return byEntry;
  for (const domain of readdirSync(SITES).sort()) {
    if (only && domain !== only) continue; // --check: one corpus folder
    const parent = parents.get(domain);
    if (!parent) continue;
    let all = domainItems(domain, parent, overrides, { templateUrls, subpathReg: parents._subpathReg });
    const gated = assetGateOf(parent, all, overrides);
    if (gated) {
      const before = all;
      all = domainItems(domain, parent, gated, { templateUrls, warn: false, subpathReg: parents._subpathReg });
      noteAssetGate(parent, before, all);
    }
    if (pageInfo) {
      const pattern = loadPattern(domain, { strict: false });
      const got = applyPageInfo(all, { pagesOf, parent, siteLines: siteLines(parent), pattern, overrides: gated || overrides, reg: regOf(parent), profiles });
      all = got.items;
      pageInfoStats.set(parent.id, { domain, ...got.stats });
      deadHostStats.push(...got.deadHosts.map((d) => ({ ...d, entry: parent.id })));
    }
    for (const i of all) if (itemFixes[i.id]) Object.assign(i, itemFixes[i.id]);
    if (all.length) byEntry.set(parent.id, all);
  }
  if (!only) repoItems(entries, byEntry, parents, overrides);
  for (const [id, items] of byEntry) if (repoStats.has(id)) for (const i of items) if (itemFixes[i.id]) Object.assign(i, itemFixes[i.id]);
  return byEntry;
}

export function writeItems(byEntry) {
  rmSync(ITEMS_DIR, { recursive: true, force: true });
  for (const [id, items] of byEntry) saveJSON(join(ITEMS_DIR, `${id}.json`), { parent: id, count: items.length, items });
}

export function loadItems() {
  if (!existsSync(ITEMS_DIR)) return [];
  return readdirSync(ITEMS_DIR)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => loadJSON(join(ITEMS_DIR, f)).items);
}

function report(byEntry, previous) {
  const all = [...byEntry.values()].flat();
  const n = (f) => all.filter(f).length;
  console.log(`items ${all.length} in ${byEntry.size} entries · registry ${n((i) => i.from === "registry")} · llms ${n((i) => i.from === "llms")} · sitemap ${n((i) => i.from === "sitemap")} (auto ${n((i) => i.auto)}) · api ${n((i) => i.from === "api")} · repo-tree ${n((i) => i.from === "repo-tree")} · repo-skill ${n((i) => i.from === "repo-skill")}`);
  console.log(`access: code ${n((i) => i.access === "code")} · gated ${n((i) => i.access === "gated")} · page ${n((i) => i.access === "page")} · with an element ${n((i) => i.elements.length)}`);
  console.log(`stack-merged ${n((i) => i.stacks?.length > 1)} · with demos attached ${n((i) => i.examples?.length)} · registry items with a docs url ${n((i) => i.from === "registry" && i.url)}`);
  const siteRows = [...sitemapStats.entries()]
    .map(([id, s]) => ({ id, ...s, items: (byEntry.get(id) || []).filter((i) => i.from === "sitemap") }))
    .sort((a, b) => b.items.length - a.items.length);
  if (siteRows.length) {
    // top sites by item count, plus any site below the cut that attached urls to registry items: a site
    // whose pages all belong to registry items makes no sitemap items and would never be shown otherwise
    const shown = siteRows.slice(0, 80);
    for (const s of siteRows.slice(80)) if (s.scan.urls_attached) shown.push(s);
    console.log(`sitemap sites ${siteRows.length}:`);
    for (const s of shown)
      console.log(
        `  ${s.domain} ${s.items.length} items · ${s.scan.matched}/${s.scan.candidates} urls matched · ${s.scan.urls_attached} urls attached · ${s.items.filter((i) => i.elements.length).length} with an element · ${s.items.reduce((t, i) => t + Object.values(i.variants).flat().length, 0)} variant tags · ${s.auto ? "auto" : "hand"}`,
      );
    if (shown.length < siteRows.length) console.log(`  … ${siteRows.length - shown.length} more sites with sitemap items`);
  }
  const tplRows = [...templateStats.values()].sort((a, b) => b.filled - a.filled || (a.domain < b.domain ? -1 : 1));
  if (tplRows.length) {
    console.log(`registry url templates ${tplRows.length} sites · ${tplRows.reduce((t, s) => t + s.filled, 0)} urls from templates:`);
    for (const s of tplRows) console.log(`  ${s.domain} ${s.filled} urls from templates`);
  }
  const repoRows = [...repoStats.values()];
  if (repoRows.length) {
    const n = (f) => repoRows.filter(f).length;
    const sum = (f) => repoRows.filter(f).reduce((t, r) => t + r.items, 0);
    console.log(`repos ${repoRows.length}: registry ${n((r) => r.from === "registry")} (${sum((r) => r.from === "registry")} items) · tree ${n((r) => r.from === "repo-tree" && r.items)} (${sum((r) => r.from === "repo-tree")} items) · skills ${n((r) => r.from === "repo-skill" && r.items)} (${sum((r) => r.from === "repo-skill")} items)`);
    const why = {};
    for (const r of repoRows) if (r.skip) why[r.skip] = (why[r.skip] || 0) + 1;
    console.log(`  skipped: ${Object.entries(why).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
    const twins = repoRows.filter((r) => r.twins.length);
    if (twins.length) console.log(`  deduped (${twins.length}): ${twins.map((r) => `${r.key} → ${r.twins.join(", ")}`).join(" · ")}`);
    const capped = repoRows.filter((r) => r.capped);
    if (capped.length) console.log(`  capped (${capped.length}): ${capped.map((r) => `${r.key} ${r.items} (+${r.capped})`).join(" · ")}`);
    const prim = repoRows.filter((r) => r.primitives);
    if (prim.length) console.log(`  vendored shadcn/ui primitives left out: ${prim.reduce((t, r) => t + r.primitives, 0)} in ${prim.length} repos`);
  }
  const gates = [...assetGateStats.entries()].sort((a, b) => Number(b[1].gate) - Number(a[1].gate) || b[1].tagged - a[1].tagged);
  if (gates.length) {
    console.log(`record-type asset gate (${gates.filter(([, g]) => g.gate).length} of ${gates.length} asset-typed entries with items gated):`);
    for (const [id, g] of gates)
      console.log(
        `  ${g.gate ? "gated" : "kept "} ${id} (${g.type}) · ${g.why}` +
          (g.gate ? ` → ${g.after} · ${g.changed} items changed${Object.keys(g.lost).length ? ` (lost: ${Object.entries(g.lost).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}` : ""),
      );
  }
  const pages = [...pageInfoStats.values()];
  if (pages.length) {
    const sum = (f) => pages.reduce((t, s) => t + f(s), 0);
    const from = {};
    const none = {};
    for (const s of pages) {
      for (const [k, v] of Object.entries(s.described)) from[k] = (from[k] || 0) + v;
      for (const [k, v] of Object.entries(s.none)) none[k] = (none[k] || 0) + v;
    }
    const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
    console.log(`page records (tools/page-info.mjs): descriptions ${sum((s) => Object.values(s.described).reduce((a, b) => a + b, 0))} (${list(from)}) · images ${sum((s) => s.images)} · dead pages out ${sum((s) => s.dead)} · registry urls dropped ${sum((s) => s.dead_urls)} · newly tagged ${sum((s) => s.tagged.length)}`);
    if (Object.keys(none).length) console.log(`  no description taken: ${list(none)}`);
    for (const d of deadHostStats) console.log(`  kept for a pattern review: ${d.host} (${d.entry}) — ${d.dead} of ${d.read} read pages answered 404/410`);
  }
  const nav = all.filter((i) => i.elements.includes("navbar"));
  console.log(`navbar: ${nav.length} items · ${new Set(nav.filter((i) => i.from === "registry").map((i) => i.parent)).size} registries · ${nav.filter((i) => i.from === "llms").length} docs pages · ${nav.filter((i) => i.from === "sitemap").length} sitemap pages`);
  if (previous.size) {
    const changes = [];
    for (const id of new Set([...previous.keys(), ...byEntry.keys()])) {
      const a = previous.get(id) || 0;
      const b = byEntry.get(id)?.length || 0;
      if (a !== b) changes.push(`${id} ${a} → ${b}`);
    }
    console.log(changes.length ? `changed since last build (${changes.length}):\n  ${changes.slice(0, 40).join("\n  ")}` : "no change since last build");
  }
}

if (import.meta.main) {
  const entries = loadJSON(FILE.catalog)?.items;
  if (!entries) {
    console.error("catalog.json missing — run: bun tools/build.mjs");
    process.exit(1);
  }
  const previous = new Map();
  if (existsSync(ITEMS_DIR))
    for (const f of readdirSync(ITEMS_DIR)) if (f.endsWith(".json")) previous.set(f.slice(0, -5), loadJSON(join(ITEMS_DIR, f)).count);
  const byEntry = buildItems(entries);
  report(byEntry, previous);
  if (!process.argv.includes("--dry")) {
    writeItems(byEntry);
    console.log(`-> ${ITEMS_DIR.replace(OUT + "/", "catalog/")}/ (${byEntry.size} files)`);
  }
}
