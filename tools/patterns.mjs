#!/usr/bin/env bun
// Pattern guesser + filter-page fetcher (MCP-PLAN 6.2). Deterministic, no LLM.
//   bun tools/patterns.mjs --suggest <domain>                     what the sitemap could be read as, writes nothing
//   bun tools/patterns.mjs --auto briefs/phase-6/sites/auto-sites.tsv   write high-confidence auto patterns
//   bun tools/patterns.mjs --check <domain>                       items, elements, variants, samples of one pattern
//   bun tools/patterns.mjs --fetch-filters [--only=<domain>[,<domain>…]] [--refresh]
//   bun tools/patterns.mjs --probe <url|domain> [--scroll=N] [--load-more="Load more"]   one index page, plain + rendered
// Network is only touched by --fetch-filters and --probe (robots.txt respected; ≤ 2 req/s per host, ≤ 1 rendered
// page/s through chrome-devtools-axi session `catalog-render`).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { saveJSON, saveText, loadJSON, FILE, slug } from "./lib.mjs";
import { TAXONOMY, tagItem, loadTagOverrides } from "./tag.mjs";
import { COMPONENT_SEGMENT, LOCALE, SKIP_SEGMENT, buildItems, parentsByDomain, sitemapStats } from "./items.mjs";
import { join } from "node:path";
import { PATTERNS_DIR, compilePattern, elementIndex, extractAnchors, filterFile, filterJobs, filtersDir, hrefs, humanise, loadFilters, loadPattern, loadSitemap, matchingLinks, matchingRenderedLinks, pathSegments, patternFile, renderFile, sitemapScan, sourceDomainOf } from "./sitemap-items.mjs";
import { scraplingClient } from "./scrapling-backend.mjs";
import { parseRobots, robotsAllows } from "./registry-urls.mjs";
import { isChallenge } from "./sitemaps.mjs";

const UA = "Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)";
const hostOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** Listing/taxonomy pages are not items; a region locale segment (ko-kr, en-us) is a locale copy. */
const LISTING_SEGMENT = /^(tags?|categories|category|cat|collections?|topics?)$/i;
const REGION = /^[a-z]{2}-[a-z]{2}$/i;

// ---------------------------------------------------------------- guesser

const tagElements = (domain, child, overrides, taxonomy) =>
  tagItem({ reg: domain, name: child, title: humanise(child), type: "" }, { overrides, taxonomy }).elements;

/**
 * Group sitemap URLs by path prefix, the last segment being `{name}`; for deeper paths the last two segments are
 * tried too (`…/{name}/{n}` when the leaf is a number, `…/{element}/{n}` when the middle segment is an element).
 * Returns the groups with ≥ minChildren children, plus (small sites) 3–9 children under a component-like prefix,
 * most children first. Writes nothing.
 */
export function suggest(sitemap, { domain, taxonomy = TAXONOMY, overrides = loadTagOverrides(), minChildren = 10 } = {}) {
  const { bySlug } = elementIndex(taxonomy);
  const host = domain.replace(/^www\./, "");
  // key → { mode: "A"|"N"|"S", dir, entries: Map(url → name part) }
  const groups = new Map();
  const add = (mode, dir, name, url) => {
    const key = `${mode}:${dir}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { mode, dir, entries: new Map() }));
    if (!g.entries.has(url)) g.entries.set(url, name);
  };
  for (const u of sitemap?.urls || []) {
    let url;
    try {
      url = new URL(u?.loc ?? u?.url);
    } catch {
      continue;
    }
    if (url.hostname.replace(/^www\./, "") !== host) continue;
    const segs = pathSegments(url.pathname);
    if (!segs.length) continue;
    const last = segs[segs.length - 1];
    if (!slug(last) || /\.[a-z0-9]{2,4}$/i.test(last)) continue; // junk or files (.xml, .jpg, .html …)
    const loc = url.toString();
    if (!/^\d+$/.test(last)) add("A", segs.slice(0, -1).join("/"), last, loc); // /dir/{name}
    if (segs.length >= 3) {
      const mid = segs[segs.length - 2];
      const digitLeaf = /^\d+$/.test(last);
      // /dir2/{name or element}/{n} · only when the leaf is a number or the middle segment is an element already
      if (digitLeaf || bySlug.has(slug(mid))) add(digitLeaf ? "N" : "S", segs.slice(0, -2).join("/"), mid, loc);
    }
  }

  const rows = [];
  for (const g of groups.values()) {
    const entries = [...g.entries.entries()]; // [url, name]
    const names = [...new Set(entries.map(([, name]) => name))];
    const allElements = names.every((c) => bySlug.has(slug(c)));
    const template = g.mode === "A" ? `/${g.dir}/{name}` : `/${g.dir}/{${allElements ? "element" : "name"}}/${g.mode === "N" ? "{n}" : "{*}"}`;
    const literals = template.split("/").filter((s) => s && !/^\{[^}]*\}$/.test(s));
    const meta = literals.find((s) => LOCALE.test(s) || REGION.test(s) || SKIP_SEGMENT.test(s));
    const last = literals[literals.length - 1];
    const listing = !!last && LISTING_SEGMENT.test(last);
    const componentLike = !!last && (COMPONENT_SEGMENT.test(last) || bySlug.has(slug(last)));
    // small sites: a 3–9-child prefix is still a candidate when the prefix itself is component-like
    const small = entries.length < minChildren;
    if (small && !(entries.length >= 3 && componentLike)) continue;
    let tagged = 0;
    for (const name of names) if (tagElements(domain, name, overrides, taxonomy).length) tagged++;
    const elemPct = Math.round((100 * tagged) / names.length);
    let why;
    if (meta) why = `meta segment "${meta}"`;
    else if (!literals.length) why = "no literal prefix segment";
    else if (listing) why = `prefix "${last}" is a tag/category/collection listing, not items`;
    else if (small && elemPct < 60) why = `only ${entries.length} children and ${elemPct}% of them tag to an element`;
    else if (componentLike) why = `prefix "${last}" is a component segment or an element`;
    else if (elemPct >= 30) why = `${elemPct}% of children tag to an element`;
    else why = `prefix "${last}" is neither component-like nor element-tagged (${elemPct}%)`;
    const high = !meta && !listing && literals.length > 0 && (small ? elemPct >= 60 : componentLike || elemPct >= 30);
    rows.push({
      template,
      prefix: template.replace(/\/?\{[^}]*\}.*$/, ""),
      children: entries.length,
      elemPct,
      samples: entries.slice(0, 5).map(([url]) => url),
      high,
      why,
    });
  }
  return rows.sort((a, b) => b.children - a.children || (a.template < b.template ? -1 : 1));
}

function cmdSuggest(domain) {
  const sitemap = loadSitemap(domain);
  if (!sitemap) {
    console.error(`no catalog/corpus/sites/${domain}/sitemap.json (yet)`);
    process.exit(1);
  }
  const rows = suggest(sitemap, { domain });
  console.log(`${domain}: ${sitemap.urls.length} sitemap URLs${sitemap.truncated ? " (truncated)" : ""} · ${rows.length} candidate prefix groups`);
  for (const r of rows)
    console.log(
      `${r.high ? "HIGH" : "low "} ${r.template} · ${r.children} children · ${r.elemPct}% element-tagged · ${r.why}\n     ${r.samples.join("\n     ")}`,
    );
  if (!rows.length) console.log("  (no prefix with 10+ children, and none of 3–9 under a component prefix)");
}

// ---------------------------------------------------------------- --auto

export function parseDomainList(text) {
  const rows = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split("\t"));
  return rows.filter((r) => r.length > 1 && r[0] !== "entry_id").map((r) => r[1].trim()).filter(Boolean);
}

function cmdAuto(file) {
  if (!existsSync(file)) {
    console.error(`list not found: ${file}`);
    process.exit(1);
  }
  const domains = parseDomainList(readFileSync(file, "utf8"));
  const written = [];
  const queued = [];
  let existing = 0;
  for (const domain of domains) {
    if (existsSync(patternFile(domain))) {
      existing++;
      continue;
    }
    const sitemap = loadSitemap(domain);
    if (!sitemap || !sitemap.urls.length) {
      queued.push({ domain, reason: "no sitemap.json", top_prefixes: [] });
      continue;
    }
    const rows = suggest(sitemap, { domain });
    const high = rows.filter((r) => r.high);
    if (!high.length) {
      queued.push({
        domain,
        reason: rows.length ? `no high-confidence prefix (${rows.length} candidates)` : "no prefix with 10+ children, and none of 3–9 under a component prefix",
        top_prefixes: rows.slice(0, 3).map((r) => ({ template: r.template, children: r.children, elem_pct: r.elemPct })),
      });
      continue;
    }
    const match = high.slice(0, 8).map((r) => r.template);
    saveJSON(patternFile(domain), {
      match,
      granularity: "page",
      access: "page",
      status: "auto",
      note: `guesser: ${high
        .slice(0, 8)
        .map((r) => `${r.template} (${r.children} children, ${r.elemPct}% element-tagged)`)
        .join("; ")}`,
    });
    written.push({ domain, templates: match.length, children: high.reduce((n, r) => n + r.children, 0) });
  }
  // review queue: keep entries for domains this run did not see, replace the ones it did
  const reviewFile = "catalog/patterns-review.json";
  const seen = new Set([...written.map((w) => w.domain), ...queued.map((q) => q.domain)]);
  const prev = loadJSON(reviewFile, []);
  const merged = [...prev.filter((r) => r?.domain && !seen.has(r.domain)), ...queued].sort((a, b) => (a.domain < b.domain ? -1 : 1));
  saveJSON(reviewFile, merged);
  console.log(`--auto ${file}: ${domains.length} domains · pattern files written ${written.length} · queued for review ${queued.length} · already had a pattern ${existing}`);
  for (const w of written.slice(0, 40)) console.log(`  wrote ${w.domain}: ${w.templates} template(s), ${w.children} urls`);
  const byReason = {};
  for (const q of queued) byReason[q.reason.replace(/\d+/g, "#")] = (byReason[q.reason.replace(/\d+/g, "#")] || 0) + 1;
  for (const [reason, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) console.log(`  queued ${n}× ${reason}`);
  console.log(`-> ${reviewFile} (${merged.length} entries)`);
}

// ---------------------------------------------------------------- --check

function cmdCheck(domain) {
  const pattern = loadPattern(domain); // strict: a broken pattern is an error
  if (!pattern) {
    console.error(`no catalog/patterns/${domain}.json`);
    process.exit(1);
  }
  if (pattern.skip) {
    console.log(`${domain}: skip — ${pattern.skip}`);
    return;
  }
  const entries = loadJSON(FILE.catalog)?.items || [];
  const parent = parentsByDomain(entries).get(domain);
  if (!parent) {
    console.error(`${domain}: no catalog entry is the parent of this corpus folder`);
    process.exit(1);
  }
  const sitemap = loadSitemap(domain);
  const filters = loadFilters(domain, pattern, { quiet: false });
  const src = sourceDomainOf(domain, pattern);
  for (const e of filters.empty) console.error(`warn: ${domain}: filter page ${e.kind} "${e.key}" yielded 0 matching links (JS-rendered, or not fetched yet)`);
  if (existsSync(wallFile(src))) console.error(`warn: ${domain}: walled — ${loadJSON(wallFile(src), {}).reason || "?"} (${wallFile(src).replace(/^.*catalog\/corpus\//, "corpus/")})`);
  const scan = sitemapScan(domain, parent, { pattern, sitemap, filters, taken: new Map() });
  const built = buildItems(entries, { only: domain }).get(parent.id) || [];
  const items = built.filter((i) => i.from === "sitemap");
  const withEl = items.filter((i) => i.elements.length).length;
  const variants = {};
  for (const i of items) for (const [el, vs] of Object.entries(i.variants || {})) for (const v of vs) variants[`${el}:${v}`] = (variants[`${el}:${v}`] || 0) + 1;
  const vlist = Object.entries(variants).sort((a, b) => b[1] - a[1]);
  console.log(
    `${domain}${src === domain ? "" : ` → source ${src}`}: pattern ${pattern.status}${pattern.render ? ` · render${pattern.scroll ? ` + scroll ${pattern.scroll.max}` : ""}${pattern.load_more ? ` + load-more "${pattern.load_more.text}" ${pattern.load_more.max}` : ""}` : ""}${pattern.paginate ? ` · paginate ${pattern.paginate.path || `?${pattern.paginate.param}=`} ×${pattern.paginate.max}` : ""}${pattern.source_domain ? ` · source_domain ${pattern.source_domain}` : ""} · match ${JSON.stringify(pattern.match)}${pattern.element ? ` · element ${pattern.element}` : ""} · granularity ${pattern.granularity || "page"}`,
  );
  console.log(
    `${sitemap ? `${sitemap.urls.length} sitemap URLs` : "no sitemap"}${filters.urls.length ? ` + ${filters.urls.length} urls_from links` : ""}${filters.anchors.length ? ` + ${filters.anchors.length} anchors_from sections` : ""} → ${scan.candidates} candidates · ${scan.matched} matched · ${items.length} items (${scan.skipped} skipped as duplicates${scan.capped ? ` · ${scan.capped} over max_items ${pattern.max_items}` : ""}) · ${withEl} with an element (${items.length ? Math.round((100 * withEl) / items.length) : 0}%)`,
  );
  const reg = built.filter((i) => i.from === "registry");
  if (reg.length || pattern.attach_only)
    console.log(
      `registry items: ${reg.length} · ${sitemapStats.get(parent.id)?.scan.urls_attached || 0} urls attached by this pattern · ${reg.filter((i) => i.url).length} with a url · ${reg.filter((i) => !i.url).length} still without${pattern.attach_only ? " · attach_only" : ""}`,
    );
  console.log(`elements: ${[...new Set(items.flatMap((i) => i.elements))].sort().join(", ") || "— none —"}`);
  console.log(`variants: ${vlist.length ? vlist.map(([k, n]) => `${k} ${n}`).join(" · ") : "— none —"}`);
  for (const i of items.slice(0, 8)) console.log(`  ${i.id}  ${i.name}  [${i.elements.join(",")}] ${JSON.stringify(i.variants)}  ${i.url}`);
  // five urls spread over the list (first, ¼, ½, ¾, last) for the 200 + title spot check
  const spread = [...new Set([0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (items.length - 1))))].filter((n) => n >= 0);
  if (items.length) console.log(`spot check:\n${spread.map((n) => `  ${items[n].url}  (${items[n].name})`).join("\n")}`);
}

// ---------------------------------------------------------------- render (headless Chrome)

/** `catalog-render`, or `catalog-render-<suffix>` from CATALOG_RENDER_SESSION so parallel batches get a browser each. */
export function renderSession(env = process.env) {
  const want = env.CATALOG_RENDER_SESSION;
  if (want === undefined || want === "") return "catalog-render";
  if (!/^catalog-render(?:-[a-z0-9]{1,30})?$/.test(want)) throw new Error(`CATALOG_RENDER_SESSION must be catalog-render[-<suffix>]: ${JSON.stringify(want)}`);
  return want;
}
const RENDER_WAIT_MS = 3000; // the CLI's `wait`: client-rendered pages need a beat after `open`
const ROUND_WAIT_MS = 2000; // after one scroll or "load more" click: the next batch loads
const ROUND_PATIENCE = 3; // rounds in a row without a new link that end the growing
const RENDER_PACE = 1000; // ms between rendered pages of one host (≤ 1 page/s)
const EVAL_CHUNK = 200_000; // chars of the stashed result read per `eval --full`
const STASH = "__designToolsRender"; // window property the result waits in between the chunked reads
const AXI = "chrome-devtools-axi";

/** Runs inside the page (via the CLI's `eval`): absolute links + in-page sections. Mirrors `extractAnchors`. */
function browseScript() {
  const junk = (id) => {
    if (!id || id.length > 80) return true;
    if (/^(top|main|content|nav|footer|header|root|__next|app)$/i.test(id)) return true;
    if (/^(?:radix-|headlessui-|react-|mui-|base-ui-|reka-|aria-|:r)/i.test(id)) return true;
    const core = id.replace(/[^a-z0-9]/gi, "");
    if (!/[a-z]/i.test(core)) return true;
    if ((core.match(/\d/g) || []).length / core.length > 0.5) return true;
    return /^[0-9a-f]{12,}$/i.test(core);
  };
  const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const links = [];
  const seenLink = {};
  for (const a of document.querySelectorAll("a[href]")) {
    const href = a.href;
    if (/^https?:/i.test(href) && href.indexOf("#") < 0 && !seenLink[href]) {
      seenLink[href] = true;
      links.push(href);
    }
  }
  const anchors = [];
  const seen = {};
  const add = (id, name) => {
    if (!id || seen[id] || junk(id)) return;
    seen[id] = true;
    anchors.push({ id, text: name || "" });
  };
  for (const el of document.querySelectorAll("[id]")) {
    const tag = el.tagName.toLowerCase();
    let heading = null;
    if (/^h[1-4]$/.test(tag)) heading = el;
    else if (tag === "section" || tag === "article" || tag === "div") heading = el.querySelector("h1,h2,h3,h4");
    if (heading) add(el.id, text(heading));
  }
  for (const a of document.querySelectorAll('a[href^="#"]')) {
    let id = (a.getAttribute("href") || "").slice(1);
    try {
      id = decodeURIComponent(id);
    } catch (e) {
      /* keep the raw id */
    }
    if (!id) continue;
    if (seen[id]) {
      for (const row of anchors)
        if (row.id === id && !row.text) {
          row.text = text(a);
          break;
        }
      continue;
    }
    add(id, text(a));
  }
  // controls that might grow the list: what a pattern's `load_more.text` would name (for --probe)
  const controls = [];
  for (const el of document.querySelectorAll('button, a, [role="button"]')) {
    const t = text(el);
    if (t && t.length <= 40 && /\b(more|load|next|show all|older)\b/i.test(t) && controls.indexOf(t) < 0 && controls.length < 10) controls.push(t);
  }
  return JSON.stringify({ url: location.href, title: document.title || "", links, anchors, controls });
}

/** Runs inside the page: what tells a bot wall apart — title, the start of the visible text, challenge widgets. */
function wallScript() {
  const marks = [];
  const widgets = {
    turnstile: '.cf-turnstile, iframe[src*="challenges.cloudflare.com"]',
    "cf-challenge": "#challenge-form, #challenge-running, #cf-challenge-running",
    "px-captcha": "#px-captcha",
    datadome: 'iframe[src*="captcha-delivery.com"]',
    hcaptcha: 'iframe[src*="hcaptcha.com"]',
  };
  for (const k in widgets) if (document.querySelector(widgets[k])) marks.push(k);
  // Cloudflare's challenge page in any language: its options object, or the challenge script (not the jsd beacon)
  if (window._cf_chl_opt || document.querySelector('script[src*="/challenge-platform/"][src*="chl"]')) marks.push("cf-chl");
  const body = document.body ? document.body.innerText || "" : "";
  return JSON.stringify({ url: location.href, title: document.title || "", text: body.replace(/\s+/g, " ").trim().slice(0, 1500), marks });
}

/**
 * Runs inside the page (one async `eval`): grows an infinite list. Each round scrolls to the bottom — or clicks the
 * first visible, enabled control whose text is (or starts with) `text`, case-insensitive — waits `waitMs` and
 * counts the page's unique links. Stops at `max` rounds, when no such control is left, or after `patience` rounds
 * in a row that added no link.
 */
export async function growScript(kind, max, text, waitMs, patience) {
  const count = () => {
    const s = {};
    for (const a of document.querySelectorAll("a[href]")) s[String(a.href).split("#")[0]] = true;
    return Object.keys(s).length;
  };
  const click = () => {
    const w = String(text).toLowerCase();
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      const t = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (!t || !(t === w || t.indexOf(w) === 0)) continue;
      if (el.disabled || el.getAttribute("aria-disabled") === "true" || !el.getClientRects().length) continue;
      if (el.scrollIntoView) el.scrollIntoView({ block: "center" });
      el.click();
      return true;
    }
    return false;
  };
  const rounds = [];
  let last = count();
  let idle = 0;
  for (let i = 0; i < max; i++) {
    if (kind === "load_more") {
      if (!click()) break;
    } else window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise((r) => setTimeout(r, waitMs));
    const now = count();
    rounds.push({ kind, links: now });
    idle = now > last ? 0 : idle + 1;
    if (now > last) last = now;
    if (idle >= patience) break;
  }
  return JSON.stringify({ rounds });
}

const WALL_TITLE = /^(?:just a moment|attention required|access denied|security check|vercel security checkpoint|are you a robot|ddos-guard|one more step|403 forbidden|request blocked)/i;
const WALL_TEXT =
  /verify (?:you are|that you are) (?:a )?human|checking (?:if the site connection is secure|your browser)|enable javascript and cookies to continue|sorry, you have been blocked|press (?:&|and) hold|needs to review the security of your connection/i;

/**
 * A rendered page that is a bot wall (brief 23: walls are never bypassed — the site is skipped as `walled`):
 * the challenge title, a challenge sentence at the top of the page, Cloudflare's challenge script (whatever the
 * browser's language: "Bir dakika lütfen..." is "Just a moment..."), or a challenge widget on a near-empty page.
 * A widget inside a real page (a sign-up form's Turnstile) is not a wall. → reason string, or null.
 */
export function renderedWall({ title = "", text = "", marks = [] } = {}) {
  const t = String(title || "").trim();
  if (WALL_TITLE.test(t)) return `challenge page "${t.slice(0, 60)}"`;
  const body = String(text || "").slice(0, 1500);
  const said = WALL_TEXT.exec(body);
  if (said) return `challenge text "${said[0]}"`;
  if (marks?.includes("cf-chl")) return `Cloudflare challenge${t ? ` "${t.slice(0, 60)}"` : ""}`;
  if (marks?.length && body.length < 600) return `challenge widget (${marks.join(", ")})`;
  return null;
}

export class WallError extends Error {
  constructor(reason, url) {
    super(`walled: ${reason} at ${url}`);
    this.wall = reason;
  }
}

async function axi(args, timeout = 90_000) {
  // always a headless browser of our own: never attach to the user's Chrome or a remote one
  const env = { ...process.env, CHROME_DEVTOOLS_AXI_SESSION: renderSession() };
  for (const k of ["CHROME_DEVTOOLS_AXI_AUTO_CONNECT", "CHROME_DEVTOOLS_AXI_BROWSER_URL", "CHROME_DEVTOOLS_AXI_USER_DATA_DIR", "CHROME_DEVTOOLS_AXI_HEADED"]) delete env[k];
  const proc = Bun.spawn([AXI, ...args], { env, stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

/** `eval` prints `result: "<JSON string>"` — the value is JSON-encoded once or twice more by the CLI. */
export function parseEvalResult(out) {
  const line = String(out || "")
    .split("\n")
    .find((l) => l.trimStart().startsWith("result:"));
  if (!line) return null;
  let value = line.slice(line.indexOf("result:") + "result:".length).trim();
  for (let i = 0; i < 5; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
    if (value && typeof value === "object") return value;
    if (typeof value !== "string") return null;
  }
  return null;
}

/** One `eval --full` whose script returns `JSON.stringify(object)` → that object; throws on truncation or garbage. */
async function evalObject(run, js, timeout = 60_000) {
  const ev = await run(["eval", js, "--full"], timeout);
  if (/Result was truncated/i.test(ev.out)) throw new Error("eval output was truncated by chrome-devtools-axi");
  const value = parseEvalResult(ev.out);
  if (!value) throw new Error(`eval returned no parsable result (exit ${ev.code}${ev.err?.trim() ? `: ${ev.err.trim().split("\n")[0]}` : ""})`);
  return value;
}

/**
 * The page's result, read in chunks: the script's JSON waits in `window[STASH]` and comes back `chunk` chars per
 * `eval`, so a link list of any size never meets the CLI's output limit (brief 08: ~8 kB without `--full`).
 */
export async function readStashed(run, script, { chunk = EVAL_CHUNK } = {}) {
  const head = await evalObject(run, `(() => { window.${STASH} = (${script})(); return JSON.stringify({ length: window.${STASH}.length }); })()`);
  if (!Number.isInteger(head.length) || head.length < 0) throw new Error("eval returned no result length");
  let text = "";
  for (let at = 0; at < head.length; at += chunk) {
    const part = await evalObject(run, `JSON.stringify({ part: window.${STASH}.slice(${at}, ${at + chunk}) })`);
    if (typeof part.part !== "string") throw new Error(`eval chunk at ${at} is missing`);
    text += part.part;
  }
  if (text.length !== head.length) throw new Error(`eval chunks add up to ${text.length} of ${head.length} chars`);
  return JSON.parse(text);
}

/**
 * One page through headless Chrome → the cache object `{url, final_url, title, fetched_at, links, anchors,
 * controls, rounds}`. `opts.scroll` / `opts.load_more` (the pattern options) grow an infinite list first
 * (`growScript`, one `eval` each; `rounds` records the link count after every round). Throws `WallError` on a bot
 * wall and `Error` when the CLI or the page fails.
 * `deps.run` is the CLI seam (`(args, timeout) → {code, out, err}`), `deps.allowed` the robots.txt check.
 */
export async function renderPage(url, opts = {}, { run = axi, allowed = robotsAllowed, chunk = EVAL_CHUNK } = {}) {
  const ok = await allowed(url);
  if (ok !== true) throw new Error(ok === false ? "robots.txt disallows it" : `robots.txt unreadable (${ok})`);
  const firstLine = (r) => (r.err || r.out || "").trim().split("\n")[0];
  let opened = await run(["open", url]);
  if (NO_PAGE.test(firstLine(opened)) && (await selectPage(run, null))) opened = await run(["open", url]); // left pageless by an earlier timeout
  const said = firstLine(opened);
  if (NAV_TIMEOUT.test(said)) {
    // the CLI gives navigation 10 s and then leaves no page selected; a heavy page is usually rendered by then
    if (!(await selectPage(run, url))) throw new Error(`open failed: ${said}`);
    console.error(`warn: ${url}: navigation timed out — reading the page anyway`);
  } else if (opened.code !== 0 || /^error:/i.test(said)) throw new Error(`open failed: ${said || `exit ${opened.code}`}`);
  const waited = await run(["wait", String(RENDER_WAIT_MS)], RENDER_WAIT_MS + 30_000);
  if (waited.code !== 0) console.error(`warn: ${AXI} wait failed for ${url}: ${(waited.err || waited.out).trim().split("\n")[0]}`);
  const wall = renderedWall(await evalObject(run, `(${wallScript.toString()})()`));
  if (wall) throw new WallError(wall, url);

  // load more first (it may reveal a list that then scrolls), each kind in one async eval
  const rounds = [];
  for (const [kind, o] of [["load_more", opts.load_more], ["scroll", opts.scroll]]) {
    if (!o) continue;
    const args = [JSON.stringify(kind), o.max, JSON.stringify(o.text || ""), ROUND_WAIT_MS, ROUND_PATIENCE].join(", ");
    const grown = await evalObject(run, `(${growScript.toString()})(${args})`, o.max * (ROUND_WAIT_MS + 1000) + 60_000);
    rounds.push(...(grown.rounds || []));
  }

  const parsed = await readStashed(run, browseScript.toString(), { chunk });
  return {
    url,
    final_url: parsed.url || url,
    title: parsed.title || "",
    fetched_at: new Date().toISOString(),
    links: parsed.links || [],
    anchors: parsed.anchors || [],
    controls: parsed.controls || [],
    ...(rounds.length ? { rounds } : {}),
  };
}

const NAV_TIMEOUT = /navigation timeout/i;
const NO_PAGE = /no page is currently selected/i;

/** The CLI's `pages` table (`  2,https://x.dev/,false`) → [{id, url, selected}]. */
export function parsePages(out) {
  return [...String(out || "").matchAll(/^\s*(\d+),(.*),(true|false)\s*$/gm)].map((m) => ({ id: m[1], url: m[2].replace(/^"|"$/g, ""), selected: m[3] === "true" }));
}

/** Selects the tab showing `url`'s host (any non-blank tab when `url` is null) → true, or false when there is none. */
async function selectPage(run, url) {
  const tabs = parsePages((await run(["pages"])).out);
  const want = url ? hostOf(url) : null;
  const pick = tabs.filter((t) => (want ? hostOf(t.url) === want : t.url !== "about:blank")).pop() || (want ? null : tabs.pop());
  if (!pick) return false;
  if (pick.selected) return true;
  return (await run(["selectpage", pick.id])).code === 0;
}

/** Ends the `catalog-render` session (browser and bridge); the next `open` starts a fresh one. */
const stopRenderer = async (run = axi) => {
  try {
    await run(["stop"], 20_000);
  } catch {
    /* no session to stop */
  }
};

// ---------------------------------------------------------------- robots.txt

const robotsCache = new Map(); // origin → Promise(rules | reason string)

async function fetchRobots(origin) {
  try {
    const res = await fetch(`${origin}/robots.txt`, { redirect: "follow", headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    if (res.status === 200) return /<html/i.test(text.slice(0, 500)) ? [] : parseRobots(text); // an app shell has no rules
    if (res.status >= 400 && res.status < 500 && ![403, 408, 425, 429].includes(res.status)) return [];
    return `HTTP ${res.status}`;
  } catch (e) {
    return String(e?.message || e);
  }
}

/** true / false, or the reason robots.txt could not be read (then nothing on that host is fetched). Cached per origin. */
export async function robotsAllowed(url, { load = fetchRobots, cache = robotsCache } = {}) {
  const u = new URL(url);
  if (!cache.has(u.origin)) cache.set(u.origin, load(u.origin));
  const rules = await cache.get(u.origin);
  if (!Array.isArray(rules)) return rules;
  return robotsAllows(rules, u.pathname + u.search);
}

// ---------------------------------------------------------------- --fetch-filters

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACE = 500; // ms between requests → ≤ 2 req/s per host

/**
 * One filter page: the opt-in Scrapling backend when the host is enabled (brief 11), plain `fetch` otherwise.
 * Same result shape either way — `{ok, status, type, body}` (plus `error` for a backend refusal such as robots).
 */
export async function get(url, via = scraplingClient) {
  try {
    const scraped = await via?.get(url);
    if (scraped) {
      const ok = !scraped.error && scraped.status >= 200 && scraped.status < 300;
      return {
        ok,
        status: scraped.status,
        type: scraped.content_type || "",
        body: scraped.body ? scraped.body.toString("utf8") : "",
        ...(scraped.error ? { error: scraped.error } : {}),
      };
    }
  } catch (e) {
    console.error(`warn: scrapling ${url}: ${e?.message || e} — falling back to fetch`);
  }
  const res = await fetch(url, { redirect: "follow", headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" }, signal: AbortSignal.timeout(20_000) });
  const body = res.ok ? await res.text() : "";
  return { ok: res.ok, status: res.status, type: res.headers.get("content-type") || "", body };
}

/** The link to page `n` of the same listing, when the page states it plainly (`?page=2`, Webflow `?ab12_page=2`). */
export function nextPageUrl(html, base, n) {
  const baseUrl = new URL(base);
  const want = String(n);
  for (const href of hrefs(html, base)) {
    let u;
    try {
      u = new URL(href);
    } catch {
      continue;
    }
    if (u.hostname.replace(/^www\./, "") !== baseUrl.hostname.replace(/^www\./, "")) continue;
    if (u.pathname.replace(/\/+$/, "") !== baseUrl.pathname.replace(/\/+$/, "")) continue;
    if ([...u.searchParams].some(([k, v]) => /(^|_)page$/i.test(k) && v === want)) return u.toString();
  }
  return null;
}

/**
 * Page `n` of a `paginate` job: the same path at `?<param>=<n>`, merged into any query the path already has — or,
 * with `{path}`, the job's path (trailing slash dropped) + the suffix with {n} filled in: `/websites` +
 * `/page/{n}` → `/websites/page/2`, `/` + `/page{n}` → `/page2`. `paginate` may be the param name itself.
 */
export function pageUrl(base, paginate, page) {
  if (page <= 1) return base;
  const u = new URL(base);
  if (typeof paginate === "object" && paginate?.path) u.pathname = u.pathname.replace(/\/+$/, "") + paginate.path.replace("{n}", String(page));
  else u.searchParams.set(typeof paginate === "object" ? paginate.param : paginate, String(page));
  return u.toString();
}

const renderOpts = (pattern) => ({ ...(pattern.scroll ? { scroll: pattern.scroll } : {}), ...(pattern.load_more ? { load_more: pattern.load_more } : {}) });

/**
 * One filter job → its cached pages: `filters/<prefix>-<key>.html`, `.2`, `.3` … — or, for a `render` pattern, the
 * DOM result in `filters/rendered-<prefix>-<key>.json`, `.2` … A `paginate` pattern walks `<path>?<param>=2,3,…`
 * (or `<path><suffix>` for path pagination, `pageUrl`)
 * up to `max` pages and stops at the first page that adds **no new** link matching the pattern (an out-of-range
 * page repeats the last one or comes back empty); without it a plain page follows its own "next page" link
 * (≤ 20 pages) and a rendered page is one page. A rendered page that is a bot wall sets `wall` and ends the job.
 * `deps` are the seams tests replace (`get`, `render`, `allowed`, `exists`, `readFile`, `save`, `pace`).
 */
export async function fetchFilterJob(job, { domain, src, pattern, compiled = compilePattern(pattern), refresh = false, deps = {} } = {}) {
  const rendered = !!pattern.render;
  const {
    get: getPage = get,
    render = renderPage,
    exists = existsSync,
    readFile = (p) => readFileSync(p, "utf8"),
    save = saveText,
    pace = () => sleep(rendered ? RENDER_PACE : PACE),
    log = console.log,
    warn = console.error,
  } = deps;
  // robots.txt for plain pages (renderPage checks its own; a Scrapling host is checked again by fetch.py). A test
  // that replaces `get` brings its own policy.
  const allowed = deps.allowed ?? (deps.get ? null : robotsAllowed);
  const out = { fetched: 0, rendered: 0, cached: 0, failed: 0, pages: 0, stop: "", wall: "", error: "" };
  const paginate = job.kind === "anchors" ? null : pattern.paginate || null;
  const max = paginate ? paginate.max : rendered ? 1 : 20;
  const seen = new Set(); // paginate: every matching link the job has produced so far
  const short = (f) => f.replace(/^.*catalog\/corpus\//, "corpus/");
  let next = job.url;
  for (let page = 1; page <= max && next; page++) {
    const url = next;
    const file = rendered ? renderFile(src, job.kind, job.key, page) : filterFile(src, job.kind, job.key, page);
    let body;
    if (exists(file) && !refresh) {
      body = readFile(file);
      out.cached++;
    } else {
      await pace();
      try {
        if (rendered) {
          const data = await render(url, renderOpts(pattern));
          body = JSON.stringify(data, null, 2) + "\n";
          save(file, body);
          out.rendered++;
          const grew = data.rounds?.length ? ` · ${data.rounds.length} ${data.rounds[0].kind.replace("_", "-")} rounds` : "";
          log(`${domain} render ${job.kind}:${job.key}${page > 1 ? ` page ${page}` : ""} → ${short(file)} (${data.links.length} links, ${data.anchors.length} anchors${grew})`);
        } else {
          const robots = allowed ? await allowed(url) : true;
          if (robots !== true) throw new Error(robots === false ? "robots.txt disallows it" : `robots.txt unreadable (${robots})`);
          const res = await getPage(url);
          if (!res.ok) {
            out.error = `HTTP ${res.status}${res.error ? ` (${res.error})` : ""}`;
            warn(`warn: ${domain} ${job.kind} "${job.key}" page ${page}: ${out.error} — ${url}`);
            out.failed++;
            break;
          }
          body = res.body;
          save(file, body);
          out.fetched++;
          log(`${domain} ${job.kind}:${job.key} page ${page} → ${short(file)} (${(body.length / 1024).toFixed(0)} kB)`);
        }
      } catch (e) {
        out.error = String(e?.message || e);
        if (e?.wall) out.wall = e.wall;
        warn(`warn: ${domain} ${job.kind} "${job.key}" page ${page}: ${out.error}`);
        out.failed++;
        break;
      }
    }
    out.pages = page;
    if (job.kind === "anchors") {
      next = null;
    } else if (paginate) {
      let links;
      if (rendered) {
        let data = null;
        try {
          data = JSON.parse(body);
        } catch {
          data = null;
        }
        links = matchingRenderedLinks(data?.links, src, compiled);
      } else links = matchingLinks(body, url, src, compiled);
      const added = [...links].filter((u) => !seen.has(u)).length;
      for (const u of links) seen.add(u);
      if (page > 1 && !added) {
        out.stop = "no-new-links";
        break;
      }
      next = pageUrl(job.url, paginate, page + 1);
    } else {
      next = rendered ? null : nextPageUrl(body, url, page + 1);
    }
  }
  return out;
}

/** A site found walled is remembered next to its caches, so a resumed run skips it (`--refresh` tries again). */
export const wallFile = (domain) => join(filtersDir(domain), "wall.json");

/** `--only=a.com,b.com` (or one domain) → the pattern domains to visit, in the order given; all patterns otherwise. */
export function fetchDomains(only, all) {
  if (!only) return [...all].sort();
  const have = new Set(all);
  return [...new Set(String(only).split(",").map((d) => d.trim()).filter(Boolean))].filter((d) => have.has(d));
}

/**
 * Fetches (or renders) the filter pages of every pattern, or of `--only` domains. Resumable: cached pages are
 * read, not fetched, and a site found walled is skipped until `--refresh`. One rendered failure stops that site
 * for the run (MCP-PLAN 6.4) and restarts the Chrome session, so a hung page never poisons the next site.
 * One log line per site: pages fetched / rendered / cached / failed and the links that match its pattern.
 */
async function cmdFetchFilters({ only, refresh }) {
  const all = existsSync(PATTERNS_DIR)
    ? readdirSync(PATTERNS_DIR)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5))
    : [];
  const domains = fetchDomains(only, all);
  if (!domains.length) {
    console.error(only ? `no catalog/patterns/<domain>.json for ${only}` : "no pattern files yet");
    process.exit(1);
  }
  const total = { fetched: 0, rendered: 0, cached: 0, failed: 0, walled: 0 };
  let usedRender = false;
  let axiBroken = "";
  for (const domain of domains) {
    const pattern = loadPattern(domain, { strict: false });
    if (!pattern || pattern.skip) continue;
    const src = pattern.source_domain || domain; // a redirecting domain downloads into the target's folder
    if (pattern.render && existsSync(wallFile(src)) && !refresh) {
      const w = loadJSON(wallFile(src), {});
      console.log(`${domain}: skipped — walled ${w.at ? `on ${w.at.slice(0, 10)}` : "before"} (${w.reason || "?"}); --refresh tries again`);
      total.walled++;
      continue;
    }
    const compiled = compilePattern(pattern);
    const jobs = filterJobs(src, pattern, compiled);
    if (!jobs.length) {
      console.log(`${domain}: no filter pages (sitemap only)`);
      continue;
    }
    const site = { fetched: 0, rendered: 0, cached: 0, failed: 0 };
    let stopped = "";
    for (const job of jobs) {
      if (pattern.render && axiBroken) {
        site.failed++;
        stopped = `${AXI} not runnable`;
        break;
      }
      const r = await fetchFilterJob(job, { domain, src, pattern, compiled, refresh });
      for (const k of Object.keys(site)) site[k] += r[k];
      if (r.rendered) usedRender = true;
      if (r.wall) {
        saveJSON(wallFile(src), { reason: r.wall, url: job.url, at: new Date().toISOString() });
        stopped = `walled: ${r.wall}`;
        total.walled++;
        break;
      }
      if (pattern.render && r.failed) {
        if (/ENOENT|not found|spawn/i.test(r.error)) axiBroken = r.error;
        else if (!/robots/i.test(r.error)) await stopRenderer(); // a crash or timeout: the next site gets a fresh browser
        stopped = `stopped after one failure: ${r.error}`;
        break;
      }
    }
    for (const k of Object.keys(site)) total[k] += site[k];
    const f = loadFilters(domain, pattern);
    const links = f.urls.length + Object.values(f.elements).flat().length + Object.values(f.variants).flat().length;
    console.log(
      `${domain}: ${pattern.render ? "rendered" : "html"} · ${site.fetched + site.rendered} pages fetched · ${site.cached} cached · ${site.failed} failed · ${links} matching links${f.anchors.length ? ` · ${f.anchors.length} sections` : ""}${stopped ? ` · ${stopped}` : ""}`,
    );
  }
  if (usedRender) await stopRenderer();
  await scraplingClient.close();
  if (axiBroken) console.error(`warn: ${AXI} is not runnable (${axiBroken}) — rendered pages were skipped`);
  console.log(
    `--fetch-filters: ${total.fetched} pages downloaded · ${total.rendered} rendered · ${total.cached} pages already cached · ${total.failed} failed · ${total.walled} sites walled`,
  );
}

// ---------------------------------------------------------------- --probe

/** "/a/b/c" → "/a/b/*": the prefix groups of one page's same-host links, most links first. */
export function linkGroups(links, host, top = 8) {
  const want = String(host).replace(/^www\./, "");
  const groups = new Map();
  for (const l of links) {
    let u;
    try {
      u = new URL(l);
    } catch {
      continue;
    }
    if (u.hostname.replace(/^www\./, "") !== want) continue;
    const segs = pathSegments(u.pathname);
    if (!segs.length) continue;
    const key = `/${[...segs.slice(0, -1), "*"].join("/")}`;
    const g = groups.get(key) || { prefix: key, n: 0, samples: [] };
    g.n++;
    if (g.samples.length < 2) g.samples.push(u.pathname);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.n - a.n || (a.prefix < b.prefix ? -1 : 1)).slice(0, top);
}

/**
 * What one index page offers, plain and rendered — for deciding a pattern before writing it. Writes nothing.
 * Several targets (comma-separated) share one Chrome session.
 * `--scroll=N` / `--load-more="Text"` try the growth options on the rendered page and print each round.
 */
async function cmdProbe(targets, opts) {
  const list = String(targets || "").split(",").map((t) => t.trim()).filter(Boolean);
  if (!list.length) {
    console.error("usage: bun tools/patterns.mjs --probe <url|domain>[,<url|domain>…] [--scroll=N] [--load-more=\"Text\"]");
    process.exit(1);
  }
  for (const [i, target] of list.entries()) {
    if (i) await sleep(RENDER_PACE);
    if (list.length > 1) console.log(`=== ${target}`);
    await probeOne(target, opts);
  }
  await stopRenderer();
}

async function probeOne(target, { scroll, loadMore }) {
  const url = /^https?:/i.test(target) ? target : `https://${target}/`;
  const host = new URL(url).hostname;
  const robots = await robotsAllowed(url);
  if (robots !== true) {
    console.log(`${url}: ${robots === false ? "robots.txt disallows it" : `robots.txt unreadable (${robots})`} — not fetched`);
    return;
  }
  const show = (label, links) => {
    const groups = linkGroups(links, host);
    console.log(`  ${label}: ${links.filter((l) => hostOf(l) === hostOf(url)).length} same-host links`);
    for (const g of groups) console.log(`    ${String(g.n).padStart(5)}  ${g.prefix}   e.g. ${g.samples.join("  ")}`);
  };
  try {
    const res = await get(url, null);
    const title = (/<title[^>]*>([^<]*)/i.exec(res.body) || [])[1]?.trim() || "";
    console.log(`plain: HTTP ${res.status}${res.error ? ` (${res.error})` : ""}${isChallenge(res.body, res.status) ? " · CHALLENGE" : ""} · ${(res.body.length / 1024).toFixed(0)} kB · "${title.slice(0, 70)}"`);
    if (res.ok) {
      show("links", hrefs(res.body, url));
      console.log(`  sections (anchors_from): ${extractAnchors(res.body).length}`);
    }
  } catch (e) {
    console.log(`plain: ${e?.message || e}`);
  }
  await sleep(RENDER_PACE);
  const opts = { ...(scroll ? { scroll: { max: scroll } } : {}), ...(loadMore ? { load_more: { text: loadMore, max: scroll || 10 } } : {}) };
  try {
    const data = await renderPage(url, opts);
    console.log(`rendered: "${data.title.slice(0, 70)}"${data.final_url !== url ? ` · now at ${data.final_url}` : ""} · ${data.links.length} links · ${data.anchors.length} sections`);
    show("links", data.links);
    if (data.anchors.length) console.log(`  sections: ${data.anchors.slice(0, 12).map((a) => `#${a.id}`).join(" ")}${data.anchors.length > 12 ? " …" : ""}`);
    if (data.controls.length) console.log(`  controls: ${data.controls.map((c) => JSON.stringify(c)).join(" · ")}`);
    const pages = data.links.filter((l) => /[?&][a-z_]*page=\d+|\/page\/\d+/i.test(l)).slice(0, 4);
    if (pages.length) console.log(`  page links: ${pages.join("  ")}`);
    if (data.rounds) console.log(`  rounds: ${data.rounds.map((r) => `${r.kind} ${r.links}`).join(" → ")}`);
  } catch (e) {
    console.log(`rendered: ${e?.wall ? `WALLED — ${e.wall}` : e?.message || e}`);
    if (!e?.wall && !/robots/i.test(String(e?.message))) await stopRenderer(); // the next target gets a fresh browser
  }
}

// ---------------------------------------------------------------- cli

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const a = args.find((x) => x === flag);
    if (a) return args[args.indexOf(a) + 1];
    const eq = args.find((x) => x.startsWith(`${flag}=`));
    return eq ? eq.slice(flag.length + 1) : null;
  };
  if (args.includes("--suggest")) cmdSuggest(value("--suggest"));
  else if (args.includes("--auto")) await cmdAuto(value("--auto"));
  else if (args.includes("--check")) cmdCheck(value("--check"));
  else if (args.includes("--fetch-filters")) await cmdFetchFilters({ only: value("--only"), refresh: args.includes("--refresh") });
  else if (args.includes("--probe")) await cmdProbe(value("--probe"), { scroll: Number(value("--scroll")) || 0, loadMore: value("--load-more") });
  else {
    console.log(`usage:
  bun tools/patterns.mjs --suggest <domain>
  bun tools/patterns.mjs --auto briefs/phase-6/sites/auto-sites.tsv
  bun tools/patterns.mjs --check <domain>
  bun tools/patterns.mjs --fetch-filters [--only=<domain>[,<domain>…]] [--refresh]
  bun tools/patterns.mjs --probe <url|domain> [--scroll=N] [--load-more="Load more"]`);
    process.exit(1);
  }
}
