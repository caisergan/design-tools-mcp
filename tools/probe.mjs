#!/usr/bin/env bun
// Bulk-probe every catalog entry for machine-readable endpoints an LLM can pull.
//   bun tools/probe.mjs [--force]              endpoints of new entries (all with --force)
//   bun tools/probe.mjs --previews [--force]   preview images (MCP-PLAN 6.5) → probe.preview of every entry still without one
//   bun tools/probe.mjs --previews --retry     …and again for the entries whose check failed for a passing reason (timeout, 5xx)
import { existsSync } from "node:fs";
import { FILE, saveJSON, loadJSON, pool, repoParts, fetchImage, isGeneratedRepoCard } from "./lib.mjs";
import { loadItems, render } from "./build.mjs";
import { metaOf, attrs } from "./crawl.mjs";
import { digestFile } from "./metadata.mjs";

const TIMEOUT = Number(process.env.PROBE_TIMEOUT_MS || 6000);
const CONCURRENCY = Number(process.env.PROBE_CONCURRENCY || 24);
const UA = "Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)";

async function get(url, limit = 4096) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { redirect: "follow", signal: ctrl.signal, headers: { "user-agent": UA } });
    const type = (res.headers.get("content-type") || "").split(";")[0].trim();
    const declared = Number(res.headers.get("content-length") || 0);
    let body = "";
    if (res.body && res.status < 400) {
      const reader = res.body.getReader();
      const parts = [];
      let size = 0;
      while (size < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        size += value.length;
      }
      await reader.cancel().catch(() => {});
      body = Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, limit).toString("utf8");
    } else if (res.body) {
      await res.body.cancel().catch(() => {});
    }
    return { url, final: res.url || url, status: res.status, type, declared, head: body.slice(0, 300), body };
  } catch (e) {
    const reason = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : String(e?.message || e);
    return { url, status: 0, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

const isText = (r) =>
  r.status === 200 && !/html/i.test(r.type || "") && !/^\s*<(!doctype|html)/i.test(r.head || "");
const isJson = (r) => r.status === 200 && /^\s*[{[]/.test(r.head || "");
const isXml = (r) => r.status === 200 && (/xml/i.test(r.type || "") || /^\s*<\?xml/.test(r.head || ""));

function jsonSummary(r) {
  try {
    const data = JSON.parse(r.body);
    const list = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : null;
    if (list) {
      const first = list.find((i) => i?.name)?.name;
      return { items: list.length, first };
    }
    if (data.$schema) return { schema: data.$schema };
    return { keys: Object.keys(data).slice(0, 8) };
  } catch {
    return { parse_error: true };
  }
}

export async function probeItem(item) {
  const out = { mcp: /\/mcp\b/.test(item.url) || undefined };
  const origin = new URL(item.url).origin;

  const targets = [];
  if (item.kind === "repo") {
    const { owner, repo } = repoParts(item.url);
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD`;
    targets.push(["readme", `${raw}/README.md`, isText], ["skill", `${raw}/SKILL.md`, isText], ["registry", `${raw}/registry.json`, isJson]);
  } else {
    targets.push(
      ["llms", `${origin}/llms.txt`, isText],
      ["registry", `${origin}/r/registry.json`, isJson],
      ["registry_index", `${origin}/r/index.json`, isJson],
      ["registry_root", `${origin}/registry.json`, isJson],
      ["skill_index", `${origin}/.well-known/skills/index.json`, isJson],
      ["sitemap", `${origin}/sitemap.xml`, isXml],
    );
  }

  for (const [key, url, validate] of targets) {
    // registry indexes can be multi-MB; everything else only needs a head
    const r = await get(url, key.includes("registry") ? 4 * 1024 * 1024 : 8192);
    if (!validate(r)) continue;
    const rec = { url: r.url, status: r.status, bytes: r.declared || r.body.length };
    if (key === "llms") {
      rec.title = (/^#\s+(.+)$/m.exec(r.body) || [])[1]?.trim();
      rec.links = (r.body.match(/^\s*-\s*\[/gm) || []).length;
      const full = await get(`${origin}/llms-full.txt`, 4096);
      if (isText(full)) out.llms_full = { url: `${origin}/llms-full.txt`, bytes: full.declared || full.body.length };
    }
    if (key.startsWith("registry")) {
      Object.assign(rec, jsonSummary(r));
      // can an agent actually pull the source, or is the registry gated?
      if (rec.items && rec.first) {
        const base = r.url.replace(/\/[^/]+\.json$/, "");
        const one = await get(`${base}/${rec.first}.json`, 2048);
        rec.item_status = one.status;
        if (one.status === 200 && !isJson(one)) rec.item_status = "not-json";
      }
    }
    if (key === "skill_index") Object.assign(rec, jsonSummary(r));
    out[key] = rec;
  }
  return out;
}

// ---------------------------------------------------------------- preview images (MCP-PLAN 6.5)

const PREVIEW_HEAD = 64 * 1024; // a homepage's <head> is read, never the page
const PREVIEW_META = ["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"];

/** The preview image a page's HTML names — og:image, else twitter:image, else <link rel="image_src"> — as an absolute url, or null. */
export function ogImageOf(html, base) {
  const meta = metaOf(html);
  const link = [...String(html).matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0])).find((a) => /(^|\s)image_src(\s|$)/i.test(a.rel || "") && a.href);
  for (const raw of [...PREVIEW_META.map((k) => meta[k]), link?.href]) {
    if (!raw?.trim()) continue;
    try {
      const u = new URL(raw.trim(), base);
      if (/^https?:$/.test(u.protocol)) return u.href;
    } catch {
      /* not a url: try the next tag */
    }
  }
  return null;
}

/** The og:image of an entry's own page in its Phase 2B digest (catalog/crawl/<id>.json, gitignored), resolved, or null. */
export function crawlPreview(entry, file = digestFile(entry.id)) {
  if (!existsSync(file)) return null;
  const same = (a, b) => String(a || "").replace(/\/+$/, "").toLowerCase() === String(b || "").replace(/\/+$/, "").toLowerCase();
  let digest;
  try {
    digest = loadJSON(file);
  } catch {
    return null;
  }
  const page = (digest?.pages || []).find((p) => p.og_image && (same(p.url, entry.url) || same(p.final_url, entry.url)));
  if (!page) return null;
  try {
    return new URL(page.og_image, page.final_url || page.url).href;
  } catch {
    return null;
  }
}

/** Check one image url once: https (an http url is tried as https), answers 200 image/*. → { url, type, bytes? } or { none }. */
async function checkPreview(url) {
  if (isGeneratedRepoCard(url)) return { none: "generated GitHub card" };
  const candidates = /^http:/i.test(url) ? [url.replace(/^http:/i, "https:")] : [url];
  for (const u of candidates) {
    const r = await fetchImage(u, { max: 0, ua: UA });
    if (r.problem) return { none: r.problem };
    if (r.status !== 200) return { none: `HTTP ${r.status}` };
    if (!/^image\//.test(r.type)) return { none: `${r.type || "no content type"}, not an image` };
    return { url: u, type: r.type, ...(r.bytes ? { bytes: r.bytes } : {}) };
  }
  return { none: "no url" };
}

/** An entry's preview: the crawl's og:image, else one its homepage <head> names (repos: a custom social preview only). */
export async function previewOf(entry) {
  const fromCrawl = crawlPreview(entry);
  let broken = null;
  if (fromCrawl) {
    const r = await checkPreview(fromCrawl);
    if (r.url) return { ...r, from: "crawl" };
    broken = r.none;
  }
  const page = await get(entry.url, PREVIEW_HEAD);
  if (page.status !== 200 || !page.body) return { none: page.error || `homepage HTTP ${page.status}` };
  const found = ogImageOf(page.body.split(/<\/head\s*>/i)[0], page.final);
  if (!found) return { none: "no og:image" };
  if (found === fromCrawl) return { none: `crawl og:image: ${broken}` };
  const r = await checkPreview(found);
  return r.url ? { ...r, from: "probe" } : r;
}

// a reason that a second try will not change; every other one (timeouts, 5xx, resets) is retried by --retry
const SETTLED = /^generated GitHub card$|^no og:image$|https only|not an image|not a public host name|port \d+ is not allowed/;

async function previews(force, retry) {
  const store = loadJSON(FILE.probe, { items: {} });
  const all = loadItems();
  const open = (p) => !p || (retry && p.none && !SETTLED.test(p.none));
  const todo = all.filter((i) => force || open(store.items?.[i.url]?.preview));
  // github.com answers a few requests at a time: repo pages go through a pool of 2, everything else 16
  const repos = todo.filter((i) => i.kind === "repo");
  const rest = todo.filter((i) => i.kind !== "repo");
  console.log(`previews: ${todo.length}/${all.length} entries (${repos.length} repos)`);
  let done = 0;
  const one = async (item) => {
    const preview = await previewOf(item).catch((e) => ({ none: String(e?.message || e).slice(0, 120) }));
    if (++done % 100 === 0) console.error(`  ${done}/${todo.length}`);
    return [item, preview];
  };
  const results = [...(await pool(rest, retry ? 4 : 16, one)), ...(await pool(repos, 2, one))];
  for (const [item, preview] of results) store.items[item.url] = { ...(store.items[item.url] || {}), preview };
  saveJSON(FILE.probe, { generated_at: store.generated_at, items: store.items });
  const n = { crawl: 0, probe: 0, none: 0 };
  const why = {};
  for (const i of all) {
    const p = store.items[i.url]?.preview;
    if (p?.url) n[p.from]++;
    else {
      n.none++;
      const k = String(p?.none || "not checked").replace(/\d{3}/, "NNN").slice(0, 60);
      why[k] = (why[k] || 0) + 1;
    }
  }
  console.log(`preview: crawl ${n.crawl} · probe ${n.probe} · none ${n.none}`);
  for (const [k, c] of Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  none: ${k} ${c}`);
}

if (import.meta.main && process.argv.includes("--previews")) {
  await previews(process.argv.includes("--force"), process.argv.includes("--retry"));
} else if (import.meta.main) {
  const force = process.argv.includes("--force");
  const previous = loadJSON(FILE.probe, { items: {} });
  const all = loadItems();
  const items = force ? all : all.filter((i) => !previous.items?.[i.url]);
  console.log(`probing ${items.length}/${all.length} entries · concurrency ${CONCURRENCY} · timeout ${TIMEOUT}ms`);
  let done = 0;
  const results = await pool(items, CONCURRENCY, async (item) => {
    const probe = await probeItem(item);
    if (++done % 25 === 0) console.error(`  ${done}/${items.length}`);
    return [item, probe];
  });
  const map = { ...previous.items };
  for (const [item, probe] of results) {
    item.probe = probe;
    map[item.url] = probe;
  }
  saveJSON(FILE.probe, { generated_at: new Date().toISOString(), items: map });
  for (const item of all) if (map[item.url]) item.probe = map[item.url];

  const hits = (k) => all.filter((i) => i.probe?.[k]).length;
  console.log(
    `llms.txt:${hits("llms")} llms-full:${hits("llms_full")} registry:${hits("registry") + hits("registry_index") + hits("registry_root")} skill-index:${hits("skill_index")} readme:${hits("readme")} sitemap:${hits("sitemap")}`,
  );
  const catalog = render(all);
  console.log(`probe.json + re-rendered ROUTER.md (${catalog.stats.items} items)`);
}
