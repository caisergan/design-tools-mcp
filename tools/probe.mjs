#!/usr/bin/env bun
// Bulk-probe every catalog entry for machine-readable endpoints an LLM can pull.
//   bun tools/probe.mjs [--force]              endpoints of new entries (all with --force)
//   bun tools/probe.mjs --only <id>[,<id>…]     endpoints of these entries (re-probed)
//   bun tools/probe.mjs --previews [--force]   preview images (MCP-PLAN 6.5) → probe.preview of every entry still without one
//   bun tools/probe.mjs --previews --retry     …and again for the entries whose check failed for a passing reason (timeout, 5xx)
//
// Every request goes through politeFetcher (MCP-PLAN 6.7): hosts catalog/scrapling-hosts.json disables are never fetched,
// robots.txt is read once per host, ≤ 2 requests/s per host, a host is stopped after 3× 403/429, a url is fetched once per
// run. A re-probe keeps what it does not re-check: the `preview` of an entry, and the whole record of an entry whose host
// was disabled or never answered (every request a network error, a timeout or a stopped host).
// A repo's README is found whatever its file name (tools/readme.mjs: the cached tree, GitHub's API, the common casings).
import { existsSync } from "node:fs";
import { FILE, saveJSON, loadJSON, pool, repoParts, fetchImage, isGeneratedRepoCard, itemBaseCandidates } from "./lib.mjs";
import { loadItems, render } from "./build.mjs";
import { metaOf, attrs, disabledHost } from "./crawl.mjs";
import { digestFile } from "./metadata.mjs";
import { createFetcher } from "./registry-urls.mjs";
import { loadHosts } from "./scrapling-backend.mjs";
import { loadTree, githubClient } from "./repo-trees.mjs";
import { findReadme, githubReadmeApi, symlinkTarget } from "./readme.mjs";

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

// ---------------------------------------------------------------- polite fetching (shared with tools/prune.mjs)

/**
 * One request per url per run, under the rules every network step of the repo keeps: a host catalog/scrapling-hosts.json
 * disables (or a redirect onto one) is never read, robots.txt is read once per host, ≤ 2 requests/s per host and a host is
 * stopped after 3× 403/429 (tools/registry-urls.mjs createFetcher). `get(url)` answers in the caller's own shape and must
 * carry `status`, plus `type` / `text` for robots.txt and `final` / `finalUrl` after a redirect. A url that is not
 * fetched answers `{ status: 0, error, refused: "disabled" | "robots" }` (our choice: it says nothing about the host) or
 * `{ status: 0, error, stopped: <http status, 0 for a network error> }` (the host stopped answering usable pages).
 */
export function politeFetcher(get, { hosts = loadHosts(), fetcher = createFetcher({ get }) } = {}) {
  const seen = new Map();
  const stopCode = (why = "") => Number(/(\d{3})/.exec(why)?.[1] || 0);
  async function once(url) {
    const off = disabledHost(url, hosts);
    if (off) return { status: 0, error: `host disabled in catalog/scrapling-hosts.json (${off})`, refused: "disabled" };
    const ok = await fetcher.allowed(url);
    if (ok === "retry") {
      const host = new URL(url).host;
      const why = fetcher.stopped().find((x) => x.startsWith(`${host}: `))?.slice(host.length + 2) || "robots.txt unreadable";
      return { status: 0, error: why, stopped: stopCode(why) };
    }
    if (!ok) return { status: 0, error: "robots.txt disallows it", refused: "robots" };
    const r = await fetcher.request(url);
    if (/^host stopped \(/.test(r.error || "")) return { ...r, status: 0, stopped: stopCode(r.error) };
    const final = r.final || r.finalUrl;
    const moved = final && final !== url ? disabledHost(final, hosts) : null;
    if (moved) return { status: 0, error: `redirected to a disabled host (${new URL(final).hostname}: ${moved})`, refused: "disabled" };
    return r;
  }
  return (url) => {
    if (!seen.has(url)) seen.set(url, once(url));
    return seen.get(url);
  };
}

/** The probe's own reads through politeFetcher: `limit` bytes of the body per url (registry indexes up to 4 MB). */
export function probeFetcher({ hosts, fetcher, read = get } = {}) {
  const limits = new Map();
  const polite = politeFetcher(
    async (url) => {
      const r = await read(url, limits.get(url) ?? 65_536); // robots.txt: up to 64 KB
      return { ...r, text: r.body || "" };
    },
    { hosts, ...(fetcher ? { fetcher } : {}) },
  );
  return (url, limit = 4096) => {
    if (!limits.has(url)) limits.set(url, limit);
    return polite(url);
  };
}

const isText = (r) =>
  r.status === 200 && !/html/i.test(r.type || "") && !/^\s*<(!doctype|html)/i.test(r.head || "");
const isJson = (r) => r.status === 200 && /^\s*[{[]/.test(r.head || "");
const isXml = (r) => r.status === 200 && (/xml/i.test(r.type || "") || /^\s*<\?xml/.test(r.head || ""));
const encodeItemPath = (name) => String(name).split("/").map(encodeURIComponent).join("/");

function jsonSummary(r) {
  try {
    const data = JSON.parse(r.body);
    const list = Array.isArray(data) ? data : Array.isArray(data.items) ? data.items : null;
    if (list) {
      const first =
        list.find((i) => i?.name && i.name !== "index" && !(Array.isArray(i.files) && i.files.length === 0))?.name ||
        list.find((i) => i?.name)?.name;
      return { items: list.length, first };
    }
    if (data.$schema) return { schema: data.$schema };
    return { keys: Object.keys(data).slice(0, 8) };
  } catch {
    return { parse_error: true };
  }
}

/**
 * The endpoints of one entry. `get(url, limit)` is the run's probeFetcher. Two non-enumerable fields (never stored) say
 * what was not re-checked: `answered` — some request got an HTTP answer; `unanswered` — the endpoint keys whose url got
 * none (a timeout, a network error, a stopped host, robots.txt), whose previous record a re-probe keeps.
 * A repo's README (tools/readme.mjs findReadme): `tree` (default: its cached tree, if any), else `api` (githubReadmeApi),
 * else the common casings through `get`.
 */
export async function probeItem(item, get = probeFetcher(), { tree, api = null } = {}) {
  let answered = false;
  const unanswered = [];
  const out = { mcp: /\/mcp\b/.test(item.url) || undefined };
  const parsedUrl = new URL(item.url);
  const origin = parsedUrl.origin;
  const subPath = parsedUrl.pathname.replace(/\/+$/, "");

  const targets = [];
  if (item.kind === "repo") {
    const { owner, repo } = repoParts(item.url);
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD`;
    const readme = await findReadme({ owner, repo, tree: tree === undefined ? loadTree(item) : tree, api, get: (url) => get(url, 8192) });
    if (readme.path) targets.push(["readme", [`${raw}/${readme.path}`], isText]);
    else if (readme.unanswered) unanswered.push("readme");
    targets.push(["skill", [`${raw}/SKILL.md`], isText], ["registry", [`${raw}/registry.json`], isJson]);
  } else {
    targets.push(
      ["llms", [`${origin}/llms.txt`], isText],
      ["registry", subPath ? [`${origin}${subPath}/r/registry.json`, `${origin}/r/registry.json`] : [`${origin}/r/registry.json`], isJson],
      ["registry_index", subPath ? [`${origin}${subPath}/r/index.json`, `${origin}/r/index.json`] : [`${origin}/r/index.json`], isJson],
      ["registry_root", [`${origin}/registry.json`], isJson],
      ["skill_index", [`${origin}/.well-known/skills/index.json`], isJson],
      ["sitemap", [`${origin}/sitemap.xml`], isXml],
    );
  }

  for (const [key, urls, validate] of targets) {
    let keyUnanswered = false;
    for (const first of urls) {
      // registry indexes can be multi-MB; everything else only needs a head
      let url = first;
      let r = await get(url, key.includes("registry") ? 4 * 1024 * 1024 : 8192);
      // a README that is a git symlink: its target is the endpoint (one hop)
      const link = key === "readme" && validate(r) ? symlinkTarget(url.split("/HEAD/")[1], r.body) : null;
      if (link) r = await get((url = `${url.split("/HEAD/")[0]}/HEAD/${link}`), 8192);
      if (r.status) answered = true;
      else keyUnanswered = true;
      if (!validate(r)) continue;
      const rec = { url: r.url, status: r.status, bytes: r.declared || r.body.length };
      if (key === "llms") {
        rec.title = (/^#\s+(.+)$/m.exec(r.body) || [])[1]?.trim();
        rec.links = (r.body.match(/^\s*-\s*\[/gm) || []).length;
        const full = await get(`${origin}/llms-full.txt`, 4096);
        if (!full.status) unanswered.push("llms_full");
        if (isText(full)) out.llms_full = { url: `${origin}/llms-full.txt`, bytes: full.declared || full.body.length };
      }
      if (key.startsWith("registry")) {
        Object.assign(rec, jsonSummary(r));
        // can an agent actually pull the source, or is the registry gated?
        if (rec.items && rec.first) {
          const candidates = item.kind === "repo" ? [r.url.replace(/\/[^/]+\.json$/, "")] : itemBaseCandidates(r.url);
          const itemPath = encodeItemPath(rec.first);
          let firstRes = null;
          for (const cand of candidates) {
            const one = await get(`${cand}/${itemPath}.json`, 2048);
            if (!firstRes) firstRes = one;
            if (one.status === 200 && isJson(one)) {
              rec.item_status = 200;
              rec.item_base = cand;
              break;
            }
            if (one.status === 401 || one.status === 403) {
              rec.item_status = one.status;
              rec.item_base = cand;
              break;
            }
            if (one.refused || one.stopped !== undefined) break;
          }
          if (rec.item_status === undefined && firstRes) {
            rec.item_status = firstRes.status === 200 && !isJson(firstRes) ? "not-json" : firstRes.status;
          }
        }
      }
      if (key === "skill_index") Object.assign(rec, jsonSummary(r));
      out[key] = rec;
      break;
    }
    if (!out[key] && keyUnanswered) unanswered.push(key, ...(key === "llms" ? ["llms_full"] : []));
  }
  Object.defineProperty(out, "answered", { value: answered, enumerable: false });
  Object.defineProperty(out, "unanswered", { value: unanswered, enumerable: false });
  return out;
}

/**
 * The record a re-probe stores for one entry: the new endpoints, with the old `preview` kept (it is refreshed by
 * --previews, never by an endpoint run) and the old record of every endpoint whose url got no answer this time. A
 * disabled host, or a probe that got no HTTP answer at all, keeps the whole old record.
 * → { record, kept: null | "disabled" | "no answer", endpoints: [keys kept from the old record] }
 *   (record null: a disabled host with nothing stored yet)
 */
export function mergeProbe(previous, probe, { disabled = false } = {}) {
  if (disabled) return { record: previous || null, kept: "disabled", endpoints: [] };
  if (previous && probe?.answered === false) return { record: previous, kept: "no answer", endpoints: [] };
  const record = { ...probe };
  const endpoints = [];
  for (const k of new Set(probe?.unanswered || []))
    if (previous?.[k] && !record[k]) {
      record[k] = previous[k];
      endpoints.push(k);
    }
  if (previous?.preview) record.preview = previous.preview;
  return { record, kept: null, endpoints };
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

/**
 * An entry's preview: the crawl's og:image, else one its homepage <head> names (repos: a custom social preview only).
 * `read(url, limit)` reads the homepage (the run's probeFetcher).
 */
export async function previewOf(entry, read = get) {
  const fromCrawl = crawlPreview(entry);
  let broken = null;
  if (fromCrawl) {
    const r = await checkPreview(fromCrawl);
    if (r.url) return { ...r, from: "crawl" };
    broken = r.none;
  }
  const page = await read(entry.url, PREVIEW_HEAD);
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
  const hosts = loadHosts();
  const open = (p) => !p || (retry && p.none && !SETTLED.test(p.none));
  // a disabled host is never read (its old preview, if any, stays)
  const off = all.filter((i) => i.kind !== "repo" && disabledHost(i.url, hosts));
  const todo = all.filter((i) => !off.includes(i) && (force || open(store.items?.[i.url]?.preview)));
  const read = probeFetcher({ hosts });
  // github.com answers a few requests at a time: repo pages go through a pool of 2, everything else 16
  const repos = todo.filter((i) => i.kind === "repo");
  const rest = todo.filter((i) => i.kind !== "repo");
  console.log(`previews: ${todo.length}/${all.length} entries (${repos.length} repos) · ${off.length} on a disabled host not read`);
  let done = 0;
  const one = async (item) => {
    const preview = await previewOf(item, read).catch((e) => ({ none: String(e?.message || e).slice(0, 120) }));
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
  const onlyAt = process.argv.indexOf("--only");
  const only = onlyAt > 0 ? new Set(String(process.argv[onlyAt + 1] || "").split(",").filter(Boolean)) : null;
  const previous = loadJSON(FILE.probe, { items: {} });
  const all = loadItems();
  const hosts = loadHosts();
  const items = only ? all.filter((i) => only.has(i.id)) : force ? all : all.filter((i) => !previous.items?.[i.url]);
  console.log(`probing ${items.length}/${all.length} entries · concurrency ${CONCURRENCY} · timeout ${TIMEOUT}ms · ≤ 2 req/s per host, robots.txt`);
  const fetchUrl = probeFetcher({ hosts });
  // repos without a cached tree ask GitHub's API for their README (GITHUB_TOKEN from the environment, ≤ 2 requests/s)
  const api = githubReadmeApi(githubClient());
  let done = 0;
  const results = await pool(items, CONCURRENCY, async (item) => {
    const disabled = item.kind !== "repo" && !!disabledHost(item.url, hosts);
    const probe = disabled ? null : await probeItem(item, fetchUrl, { api });
    if (++done % 25 === 0) console.error(`  ${done}/${items.length}`);
    return [item, probe, disabled];
  });
  const map = { ...previous.items };
  const kept = {};
  const keptEndpoints = {};
  for (const [item, probe, disabled] of results) {
    const merged = mergeProbe(previous.items?.[item.url], probe, { disabled });
    if (merged.kept) (kept[merged.kept] ||= []).push(item.url);
    for (const k of merged.endpoints) keptEndpoints[k] = (keptEndpoints[k] || 0) + 1;
    if (!merged.record) continue; // a new entry on a disabled host: nothing to store
    item.probe = merged.record;
    map[item.url] = merged.record;
  }
  for (const [why, urls] of Object.entries(kept)) console.log(`kept the previous record (${why}): ${urls.length}${urls.length <= 12 ? ` — ${urls.join(" ")}` : ""}`);
  if (Object.keys(keptEndpoints).length) console.log(`kept previous endpoints whose url got no answer: ${Object.entries(keptEndpoints).map(([k, n]) => `${k} ${n}`).join(" · ")}`);
  saveJSON(FILE.probe, { generated_at: new Date().toISOString(), items: map });
  for (const item of all) if (map[item.url]) item.probe = map[item.url];

  const hits = (k) => all.filter((i) => i.probe?.[k]).length;
  console.log(
    `llms.txt:${hits("llms")} llms-full:${hits("llms_full")} registry:${hits("registry") + hits("registry_index") + hits("registry_root")} skill-index:${hits("skill_index")} readme:${hits("readme")} sitemap:${hits("sitemap")}`,
  );
  const catalog = render(all);
  console.log(`probe.json + re-rendered ROUTER.md (${catalog.stats.items} items)`);
}
