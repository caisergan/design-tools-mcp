#!/usr/bin/env bun
// Page metadata (brief 30): what each mapped page says about itself in its <head>. Deterministic, no LLM (MCP-PLAN
// decision 8): the words are what the page publishes, read once per url, offline for the server.
//
//   bun tools/page-meta.mjs [--only a.com,b.com] [--max N] [--refresh-days N] [--hosts N]   fetch, resumable
//                           [--retry-cut]   …and the urls whose head was cut before any tag at a limit since raised (HEAD_LIMITS)
//   bun tools/page-meta.mjs --plan [--only …]                                               targets per host, nothing fetched
//   bun tools/page-meta.mjs --report [--only …]                                             per-host table (Markdown), nothing fetched
//
// Targets: every item in catalog/items/ with a url and no description — sitemap items first, then registry, llms and
// api items with a page url. Left out: github.com (repo-tree and repo-registry urls are blob pages whose <head> describes
// the repo, not the file), hosts catalog/scrapling-hosts.json disables (land-book.com, ui8.net, saasframe.io). A url's
// `#fragment` is dropped: one-page libraries share one page.
//
// → catalog/corpus/sites/<host>/page-meta.json (gitignored; host without `www.`), one record per url:
//   { status, at, final?, type?, title?, description?, og_title?, og_description?, image?, lang?, cut?, wall?, refused?, error? }
// (`cut`: the KB read when the head was cut there).
// `image` is og:image (og:image:url, og:image:secure_url), else twitter:image, else <link rel="image_src">, made absolute
// against the final url. Only the <head> is read: the body streams until `</head>` (or `<body`) or 64 KB, then is cancelled
// (HEAD_LIMITS: a few hosts whose title and meta tags come after more than 64 KB of inline CSS / JS).
//
// Every request goes through tools/probe.mjs politeFetcher: robots.txt once per host, ≤ 2 requests/s per host, a host
// stopped after 3× 403/429 in a row, a disabled host (or a redirect onto one) never read, the repo's user agent. A host
// that answers nothing usable (network errors, timeouts, 5xx or challenge pages) N times in a row is stopped for the run
// too. Hosts catalog/scrapling-hosts.json enables go through the Scrapling backend, as in every other network step. A bot
// wall (a challenge page, or a challenge header: AWS WAF `x-amzn-waf-action`, Cloudflare `cf-mitigated`) is recorded
// (`wall: true`), never bypassed, and stops its host like any unusable answer. Many hosts run at once (biggest first), each one url at a time.
//
// Resume: a url with a final record is not fetched again (`--refresh-days N`: unless older than N days). Final: an HTTP
// answer of 200 or 300–499 other than 403 / 408 / 425 / 429, not a wall, or a robots.txt refusal. Everything else (timeouts, network errors, stopped
// hosts, walls, 403/429/5xx) is stored with its reason and tried again by the next run.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FILE, pool } from "./lib.mjs";
import { loadItems } from "./items.mjs";
import { metaOf, attrs, decodeEntities, disabledHost } from "./crawl.mjs";
import { politeFetcher, ogImageOf } from "./probe.mjs";
import { ACCEPT } from "./registry-urls.mjs";
import { UA, isChallenge } from "./sitemaps.mjs";
import { loadHosts, scraplingClient } from "./scrapling-backend.mjs";

export const HEAD_LIMIT = 64 * 1024;
// Hosts whose head tags sit past 64 KB (inline CSS / JS first): fonts.google.com ~197 KB, siteofsites.co ~256 KB,
// designsystem.line.me ~876 KB before the <title>.
export const HEAD_LIMITS = new Map([
  ["fonts.google.com", 256 * 1024],
  ["siteofsites.co", 512 * 1024],
  ["designsystem.line.me", 1024 * 1024],
]);
export const headLimit = (url) => HEAD_LIMITS.get(hostKey(url)) || HEAD_LIMIT;
const TIMEOUT = Number(process.env.PAGE_META_TIMEOUT_MS || 15_000);
const HOSTS_AT_ONCE = 32;
const MAX_STREAK = 8; // unusable answers in a row (network, timeout, 5xx, wall) before a host is stopped for the run
const SAVE_EVERY = 200; // records between two cache writes of one host
const ROBOTS_LIMIT = 512 * 1024;
const RETRY_STATUS = new Set([403, 408, 425, 429]);
const SKIP_HOSTS = new Set(["github.com"]);
const SITES = join(FILE.corpus, "sites");
const CLIP = { title: 300, description: 600, lang: 20, image: 1000 };

export const hostKey = (url) => new URL(url).hostname.toLowerCase().replace(/^www\./, "");
export const pageMetaFile = (host) => join(SITES, host, "page-meta.json");
const pageUrl = (url) => url.replace(/#.*$/, "");

// ---------------------------------------------------------------- head parsing (pure)

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// The Latin-1 named entities (U+00A0–U+00FF, `&eacute;` …) that tools/crawl.mjs decodeEntities leaves as they are.
const LATIN1 = Object.fromEntries(
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
    .split(" ")
    .map((name, k) => [name, String.fromCharCode(0xa0 + k)]),
);
// A text some sites escape twice (`&amp;#39;`): decode once more while a known entity is left.
const LEFT_ENTITY = /&(#\d+|#x[0-9a-f]+|amp|quot|apos|lt|gt|nbsp);/i;
const text = (s, n) => {
  let t = squash(String(s || "").replace(/&([a-z]+\d?);/gi, (m, name) => LATIN1[name] ?? m));
  if (LEFT_ENTITY.test(t)) t = squash(decodeEntities(t));
  return t ? clip(t, n) : "";
};

const HEAD_END = /<\/head\s*>|<body[\s>]/i;

/**
 * The end of a page's head in `html`: the index just past `</head>`, else the index of `<body` (a page that never
 * closes its head), else -1 (not reached yet).
 */
export function headEnd(html) {
  const close = /<\/head\s*>/i.exec(html);
  if (close) return close.index + close[0].length;
  const body = /<body[\s>]/i.exec(html);
  return body ? body.index : -1;
}

/** Scripts, styles, templates and comments out of a head, an unclosed one cut by the byte limit included. */
export function stripHead(html) {
  return String(html || "")
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/<(script|style|noscript|template)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ");
}

/**
 * What a page's head says about it: { title, description, og_title, og_description, image, lang }, empty fields left out.
 * `html` is the head (or as much of the page as was read); `base` the final url, for a relative image.
 */
export function parseHead(html, base) {
  const all = stripHead(html);
  const end = headEnd(all);
  const head = end >= 0 ? all.slice(0, end) : all;
  const meta = metaOf(head);
  const out = {};
  const title = /<title\b[^>]*>([\s\S]*?)(<\/title\s*>|$)/i.exec(head);
  const put = (k, v, n) => {
    const t = text(v, n);
    if (t) out[k] = t;
  };
  put("title", title ? decodeEntities(title[1].replace(/<[^>]+>/g, " ")) : "", CLIP.title);
  put("description", meta.description, CLIP.description);
  put("og_title", meta["og:title"], CLIP.title);
  put("og_description", meta["og:description"], CLIP.description);
  const image = ogImageOf(head, base);
  if (image && image.length <= CLIP.image) out.image = image;
  const html_ = /<html\b[^>]*>/i.exec(head);
  put("lang", html_ ? attrs(html_[0]).lang : "", CLIP.lang);
  return out;
}

/** The charset a content-type header or the first bytes of a page name (`<meta charset>`, http-equiv), or "utf-8". */
export function charsetOf(type, start = "") {
  const named = /charset\s*=\s*["']?([\w:.-]+)/i.exec(type || "")?.[1] || /<meta\b[^>]*charset\s*=\s*["']?([\w:.-]+)/i.exec(start)?.[1];
  if (!named) return "utf-8";
  try {
    return new TextDecoder(named.toLowerCase()).encoding;
  } catch {
    return "utf-8";
  }
}

/**
 * Read a body stream until the head ends or `limit` bytes, then cancel it. → { html, cut, bytes }:
 * `cut` = the limit came first. Tags are found on a latin1 view of the bytes (ASCII is the same in every charset the
 * web uses), the text decoded once with the page's charset.
 */
export async function readHead(stream, { type = "", limit = HEAD_LIMIT } = {}) {
  const reader = stream.getReader();
  const parts = [];
  let size = 0;
  let seen = "";
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
      // the new bytes, with enough of the old ones before them for a tag split across two chunks
      seen = seen.slice(-16) + Buffer.from(value).toString("latin1");
      if (HEAD_END.test(seen)) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, limit);
  // cut: the limit came first — judged on the bytes kept (a last chunk may hold </head> past the limit)
  const cut = size >= limit && !HEAD_END.test(bytes.toString("latin1"));
  const charset = charsetOf(type, bytes.subarray(0, 2048).toString("latin1"));
  let html;
  try {
    html = new TextDecoder(charset).decode(bytes);
  } catch {
    html = bytes.toString("utf8");
  }
  return { html, cut, bytes: bytes.length };
}

// ---------------------------------------------------------------- records (pure)

const isHtml = (type) => /\b(text\/html|application\/xhtml\+xml)\b/i.test(type || "");

/** One fetch answer → the record stored for its url. `at` is the run's date (YYYY-MM-DD). */
export function recordOf(url, res, at) {
  if (res.refused === "robots") return { status: 0, at, refused: "robots" };
  if (res.refused) return { status: 0, at, refused: res.refused, error: res.error };
  if (!res.status) return { status: 0, at, error: String(res.error || "no answer").replace(/\. For more information.*$/s, "").slice(0, 160) };
  const rec = { status: res.status, at };
  const final = res.finalUrl || res.final;
  if (final && pageUrl(final) !== url) rec.final = final;
  if (res.wall) return { ...rec, wall: true };
  if (res.status !== 200) return rec;
  if (!isHtml(res.type)) return { ...rec, type: String(res.type || "none").split(";")[0].trim().slice(0, 80) };
  Object.assign(rec, res.meta ?? parseHead(res.text || "", final || url));
  if (res.cut) rec.cut = typeof res.cut === "number" ? res.cut : HEAD_LIMIT / 1024;
  return rec;
}

/** A record the next run need not fetch again: an HTTP answer it would not change, or a robots.txt refusal. */
export const isFinal = (rec) =>
  !!rec && (rec.refused === "robots" || ((rec.status === 200 || (rec.status >= 300 && rec.status < 500)) && !rec.wall && !RETRY_STATUS.has(rec.status)));

/** A page read up to the byte limit without one tag found: a bigger limit may find them. */
export const cutEmpty = (rec) => !!rec?.cut && !rec.title && !rec.description && !rec.og_title && !rec.og_description && !rec.image;
/** …and the limit of its host is now above what was read (`cut: true` from the first runs = 64 KB). */
const cutBelowLimit = (url, rec) => cutEmpty(rec) && headLimit(url) / 1024 > (typeof rec.cut === "number" ? rec.cut : HEAD_LIMIT / 1024);

/**
 * Urls of `urls` this run fetches: no record, an open one, or (with `refreshDays`) a final one older than that, or (with
 * `retryCut`) one whose head was cut before any tag at less than its host's limit now.
 */
export function openUrls(urls, pages = {}, { refreshDays = null, retryCut = false, now = Date.now() } = {}) {
  const old = (rec) => refreshDays != null && !(now - Date.parse(rec.at) < refreshDays * 86_400_000);
  return urls.filter((u) => !isFinal(pages[u]) || old(pages[u]) || (retryCut && cutBelowLimit(u, pages[u])));
}

/** `n` urls spread evenly over `urls` (a pilot sees the whole site, not its first sitemap page). */
export function spread(urls, n) {
  if (!n || urls.length <= n) return urls;
  return Array.from({ length: n }, (_, k) => urls[Math.floor((k * urls.length) / n)]);
}

/**
 * The urls to read, per host (www-less): items with a url and no description, sitemap items first; a url once.
 * → { byHost: Map(host → urls[]), skipped: { described, no_url, github, disabled } }
 */
export function pageTargets(items, { hosts = new Map(), only = null } = {}) {
  const skipped = { described: 0, no_url: 0, github: 0, disabled: 0 };
  const rank = (i) => (i.from === "sitemap" ? 0 : 1);
  const byHost = new Map();
  const seen = new Set();
  for (const i of [...items].sort((a, b) => rank(a) - rank(b))) {
    if (!i.url || !/^https?:\/\//i.test(i.url)) {
      skipped.no_url++;
      continue;
    }
    if (i.description) {
      skipped.described++;
      continue;
    }
    let host;
    try {
      host = hostKey(i.url);
    } catch {
      skipped.no_url++;
      continue;
    }
    if (only && !only.has(host)) continue;
    if (SKIP_HOSTS.has(host)) {
      skipped.github++;
      continue;
    }
    if (disabledHost(i.url, hosts)) {
      skipped.disabled++;
      continue;
    }
    const url = pageUrl(i.url);
    if (seen.has(url)) continue;
    seen.add(url);
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(url);
  }
  return { byHost, skipped };
}

const descriptionOf = (rec) => rec.description || rec.og_description || "";

/** One report row: what `pages` (the host's cache) holds for `urls`. */
export function hostRow(host, urls, pages = {}) {
  const row = { host, urls: urls.length, answered: 0, gone: 0, other: 0, open: 0, described: 0, distinct: 0, images: 0, cut: 0 };
  const descs = new Set();
  for (const u of urls) {
    const rec = pages[u];
    if (!rec || !isFinal(rec)) row.open++;
    if (!rec) continue;
    if (rec.status === 200 && !rec.wall && !rec.type) {
      row.answered++;
      const d = descriptionOf(rec);
      if (d) {
        row.described++;
        descs.add(d.toLowerCase());
      }
      if (rec.image) row.images++;
      if (rec.cut) row.cut++;
    } else if (rec.status === 404 || rec.status === 410) row.gone++;
    else row.other++;
  }
  row.distinct = descs.size;
  return row;
}

// ---------------------------------------------------------------- cache

/** `pages` (url → record) of one host's cache; a broken file warns and counts as empty. */
export function loadPageMeta(host, { file = pageMetaFile(host), warn = console.error } = {}) {
  if (!existsSync(file)) return {};
  try {
    const pages = JSON.parse(readFileSync(file, "utf8"))?.pages;
    if (!pages || typeof pages !== "object" || Array.isArray(pages)) throw new Error("no pages object");
    return pages;
  } catch (e) {
    warn(`warn: ${file.replace(/^.*catalog\/corpus\//, "corpus/")}: ${e.message} — starting over`);
    return {};
  }
}

/** One record per line, written to a temp file and renamed: a run killed mid-write leaves the old cache. */
export function savePageMeta(host, pages, { file = pageMetaFile(host) } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const rows = Object.keys(pages)
    .sort()
    .map((u) => `${JSON.stringify(u)}:${JSON.stringify(pages[u])}`);
  const body = `{"schema":1,"host":${JSON.stringify(host)},"updated_at":${JSON.stringify(new Date().toISOString())},"pages":{\n${rows.join(",\n")}\n}}\n`;
  writeFileSync(`${file}.tmp`, body);
  renameSync(`${file}.tmp`, file);
}

// ---------------------------------------------------------------- network

/**
 * One page's head (robots.txt: the whole file, ≤ 512 KB) in the shape tools/probe.mjs politeFetcher and
 * tools/registry-urls.mjs createFetcher expect: { status, type, finalUrl, text, cut?, wall?, error? }.
 */
/** A challenge a CDN announces in a header: AWS WAF (`x-amzn-waf-action: challenge|captcha`), Cloudflare (`cf-mitigated`). */
export const challengeHeader = (headers) => /challenge|captcha/i.test(headers.get("x-amzn-waf-action") || "") || /challenge/i.test(headers.get("cf-mitigated") || "");

export async function headGet(url, { via = scraplingClient, fetchImpl = fetch, timeout = TIMEOUT, limit = headLimit(url) } = {}) {
  const robots = new URL(url).pathname === "/robots.txt";
  try {
    const scraped = await via?.get(url);
    if (scraped) {
      if (scraped.error) return { status: 0, type: "", finalUrl: url, text: "", error: scraped.error };
      const type = scraped.content_type || "";
      const buf = scraped.body || Buffer.alloc(0);
      const html = buf.subarray(0, robots ? ROBOTS_LIMIT : limit).toString("utf8");
      const end = headEnd(html);
      const res = { status: scraped.status, type, finalUrl: scraped.final_url || url, text: robots || end < 0 ? html : html.slice(0, end) };
      if (!robots && end < 0 && buf.length > limit) res.cut = Math.round(limit / 1024);
      if (!robots && isChallenge(res.text, res.status)) res.wall = true;
      return res;
    }
  } catch (e) {
    console.error(`warn: scrapling ${url}: ${e?.message || e} — falling back to fetch`);
  }
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      headers: { "user-agent": UA, accept: robots ? "text/plain,*/*;q=0.8" : ACCEPT },
      signal: AbortSignal.timeout(timeout),
    });
    const type = res.headers.get("content-type") || "";
    const out = { status: res.status, type, finalUrl: res.url || url, text: "" };
    if (!robots && challengeHeader(res.headers)) {
      await res.body?.cancel().catch(() => {});
      return { ...out, wall: true };
    }
    const wanted = robots ? res.status === 200 : res.status === 200 || res.status === 403 || res.status === 503;
    if (!res.body || !wanted || (!robots && !isHtml(type) && res.status === 200)) {
      await res.body?.cancel().catch(() => {});
      return out;
    }
    const { html, cut } = await readHead(res.body, { type, limit: robots ? ROBOTS_LIMIT : limit });
    out.text = html;
    if (cut && !robots) out.cut = Math.round(limit / 1024);
    if (!robots && isChallenge(html, res.status)) out.wall = true;
    return out;
  } catch (e) {
    const aborted = e?.name === "AbortError" || e?.name === "TimeoutError";
    return { status: 0, type: "", finalUrl: url, text: "", error: aborted ? "timeout" : String(e?.message || e).slice(0, 160) };
  }
}

/**
 * headGet with the head already parsed (`meta`) and its text dropped: politeFetcher keeps every answer of the run, and
 * 170k heads of up to 64 KB would not fit. robots.txt keeps its text (createFetcher reads the rules from it).
 */
export async function metaGet(url, read = headGet) {
  const res = await read(url);
  if (new URL(url).pathname === "/robots.txt") return res;
  const { text: html = "", ...rest } = res;
  if (res.status === 200 && !res.wall && isHtml(res.type)) rest.meta = parseHead(html, res.finalUrl || url);
  return rest;
}

/**
 * Read `urls` of one host in order through `get` (the run's politeFetcher); `pages` is the host's cache, updated in
 * place and saved every SAVE_EVERY records by `save()`. Stops at a stopped host or MAX_STREAK unusable answers in a row.
 * → { fetched, stopped: null | reason, retry? } (`retry`: robots.txt could not be read for a network reason)
 */
export async function crawlHost(urls, pages, { get, at, save = () => {}, maxStreak = MAX_STREAK, onRecord = () => {} } = {}) {
  let fetched = 0;
  let streak = 0;
  let unsaved = 0;
  for (const url of urls) {
    const res = await get(url);
    if (res.stopped !== undefined) {
      save();
      // robots.txt unreadable for a network reason (timeout, reset): worth one more try in the run's retry pass
      return { fetched, stopped: res.error || "host stopped", retry: res.stopped === 0 && /^robots\.txt unreadable/.test(res.error || "") };
    }
    const rec = recordOf(url, res, at);
    pages[url] = rec;
    fetched++;
    onRecord(rec);
    streak = isFinal(rec) ? 0 : streak + 1;
    if (++unsaved >= SAVE_EVERY) {
      save();
      unsaved = 0;
    }
    if (streak >= maxStreak) {
      save();
      return { fetched, stopped: `${maxStreak} unusable answers in a row (last: ${rec.wall ? "bot wall" : rec.error || `http ${rec.status}`})` };
    }
  }
  save();
  return { fetched, stopped: null };
}

// ---------------------------------------------------------------- runs

function args() {
  const a = process.argv.slice(2);
  const value = (flag) => {
    const eq = a.find((x) => x.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const i = a.indexOf(flag);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith("--") ? a[i + 1] : null;
  };
  const num = (flag) => (value(flag) == null ? null : Number(value(flag)));
  const only = value("--only");
  return {
    report: a.includes("--report"),
    plan: a.includes("--plan"),
    retryCut: a.includes("--retry-cut"),
    only: only ? new Set(only.split(",").map((h) => h.trim().toLowerCase().replace(/^www\./, "")).filter(Boolean)) : null,
    max: num("--max"),
    refreshDays: num("--refresh-days"),
    hostsAtOnce: num("--hosts") || HOSTS_AT_ONCE,
  };
}

function targets(opts) {
  const hosts = loadHosts();
  const { byHost, skipped } = pageTargets(loadItems(), { hosts, only: opts.only });
  return { hosts, byHost, skipped };
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)} %` : "–");

function cmdReport(opts) {
  const { byHost, skipped } = targets(opts);
  const rows = [...byHost].map(([host, urls]) => hostRow(host, urls, loadPageMeta(host)));
  rows.sort((a, b) => b.urls - a.urls || (a.host < b.host ? -1 : 1));
  const total = rows.reduce((t, r) => {
    for (const k of Object.keys(r)) if (typeof r[k] === "number") t[k] = (t[k] || 0) + r[k];
    return t;
  }, { host: `**all ${rows.length} hosts**` });
  console.log(`targets: ${total.urls} urls on ${rows.length} hosts · left out: described ${skipped.described} · github.com ${skipped.github} · disabled hosts ${skipped.disabled} · no url ${skipped.no_url}\n`);
  console.log("| host | urls | answered | 404/410 | other | not read | with a description | distinct / answered | with an image | head cut at the limit |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of [total, ...rows])
    console.log(`| ${r.host} | ${r.urls} | ${r.answered} | ${r.gone} | ${r.other} | ${r.open} | ${r.described} (${pct(r.described, r.answered)}) | ${r.distinct} (${pct(r.distinct, r.answered)}) | ${r.images} (${pct(r.images, r.answered)}) | ${r.cut} |`);
}

function cmdPlan(opts) {
  const { byHost, skipped } = targets(opts);
  let total = 0;
  let open = 0;
  const rows = [...byHost].map(([host, urls]) => {
    const o = openUrls(urls, loadPageMeta(host), opts).length;
    total += urls.length;
    open += o;
    return [host, urls.length, o];
  });
  rows.sort((a, b) => b[2] - a[2] || b[1] - a[1]);
  console.log(`${total} urls on ${rows.length} hosts · ${open} to read · left out: described ${skipped.described} · github.com ${skipped.github} · disabled ${skipped.disabled} · no url ${skipped.no_url}`);
  for (const [host, n, o] of rows.slice(0, 60)) console.log(`  ${host} ${o}/${n}`);
  if (rows.length > 60) console.log(`  … ${rows.length - 60} more hosts`);
}

async function cmdRun(opts) {
  const t0 = Date.now();
  const { hosts, byHost, skipped } = targets(opts);
  const at = new Date().toISOString().slice(0, 10);
  const jobs = [];
  for (const [host, urls] of byHost) {
    const pages = loadPageMeta(host);
    const todo = spread(openUrls(urls, pages, opts), opts.max);
    if (todo.length) jobs.push({ host, pages, todo });
  }
  jobs.sort((a, b) => b.todo.length - a.todo.length || (a.host < b.host ? -1 : 1)); // the longest hosts start first
  const all = jobs.reduce((n, j) => n + j.todo.length, 0);
  console.log(`page-meta: ${all} urls to read on ${jobs.length} hosts · ${opts.hostsAtOnce} hosts at once · ≤ 2 req/s per host, robots.txt · left out: described ${skipped.described} · github.com ${skipped.github} · disabled hosts ${skipped.disabled}`);
  const get = politeFetcher((url) => metaGet(url), { hosts });
  const counts = { done: 0, answered: 0, described: 0, images: 0, gone: 0, other: 0 };
  const active = new Set();
  const stopped = [];
  const saves = new Map(jobs.map((j) => [j.host, () => savePageMeta(j.host, j.pages)]));
  const flushAll = () => {
    for (const j of jobs) if (active.has(j.host)) saves.get(j.host)();
  };
  const onSignal = () => {
    console.log(`\npage-meta: interrupted — saving ${active.size} open hosts`);
    flushAll();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const tick = setInterval(() => {
    const min = ((Date.now() - t0) / 60_000).toFixed(1);
    console.log(`  ${min} min · ${counts.done}/${all} · answered ${counts.answered} (described ${counts.described}, image ${counts.images}) · 404/410 ${counts.gone} · other ${counts.other} · hosts running ${active.size} · stopped ${stopped.length}`);
  }, 60_000);
  const onRecord = (rec) => {
    counts.done++;
    if (rec.status === 200 && !rec.wall && !rec.type) {
      counts.answered++;
      if (descriptionOf(rec)) counts.described++;
      if (rec.image) counts.images++;
    } else if (rec.status === 404 || rec.status === 410) counts.gone++;
    else counts.other++;
  };
  const runJob = (read) => async (job) => {
    active.add(job.host);
    const t = Date.now();
    const r = await crawlHost(job.todo, job.pages, { get: read, at, save: saves.get(job.host), onRecord });
    active.delete(job.host);
    console.log(`  done ${job.host}: ${r.fetched}/${job.todo.length} in ${Math.round((Date.now() - t) / 1000)}s${r.stopped ? ` — stopped: ${r.stopped}` : ""}`);
    return { job, r };
  };
  let results = await pool(jobs, opts.hostsAtOnce, runJob(get));
  // A host stopped because one robots.txt read timed out or was reset gets one more try, with a fresh fetcher (the
  // first one keeps the host stopped for the run) and after a pause.
  const again = results.filter(({ r }) => r.retry).map(({ job }) => ({ ...job, todo: openUrls(job.todo, job.pages) }));
  if (again.length) {
    console.log(`retry pass: ${again.length} hosts whose robots.txt read failed (${again.map((j) => j.host).join(", ")})`);
    await new Promise((r) => setTimeout(r, 30_000));
    const fresh = politeFetcher((url) => metaGet(url), { hosts });
    const retried = await pool(again, opts.hostsAtOnce, runJob(fresh));
    results = [...results.filter(({ r }) => !r.retry), ...retried];
  }
  for (const { job, r } of results) if (r.stopped) stopped.push(`${job.host}: ${r.stopped} (${job.todo.length - r.fetched} not read)`);
  clearInterval(tick);
  await scraplingClient.close();
  const sec = Math.round((Date.now() - t0) / 1000);
  console.log(`page-meta: read ${counts.done}/${all} urls in ${Math.floor(sec / 60)} min ${sec % 60} s · answered ${counts.answered} · with a description ${counts.described} · with an image ${counts.images} · 404/410 ${counts.gone} · other ${counts.other}`);
  console.log(`stopped hosts (${stopped.length})${stopped.length ? `:\n  ${stopped.join("\n  ")}` : ""}`);
}

if (import.meta.main) {
  const opts = args();
  if (opts.report) cmdReport(opts);
  else if (opts.plan) cmdPlan(opts);
  else await cmdRun(opts);
}
