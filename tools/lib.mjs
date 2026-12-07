// Shared helpers for the design-tools catalog pipeline.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, accessSync, statSync, mkdtempSync, rmSync, constants as FS } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep, delimiter } from "node:path";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const OUT = join(ROOT, "catalog");
export const SRC = join(ROOT, "ui-design-kaynak-linkleri.md");
export const FILE = {
  catalog: join(OUT, "catalog.json"),
  probe: join(OUT, "probe.json"),
  blocklist: join(OUT, "blocklist.json"),
  reachability: join(OUT, "reachability.json"),
  router: join(OUT, "ROUTER.md"),
  llms: join(OUT, "llms.txt"),
  corpus: join(OUT, "corpus"),
  manifest: join(OUT, "corpus", "MANIFEST.md"),
  screenshots: join(OUT, "corpus", "screenshots.json"),
  sources: join(OUT, "sources"),
  overrides: join(OUT, "overrides.json"),
  curation: join(OUT, "curation.json"),
  taxonomy: join(OUT, "taxonomy.json"),
  sitemapsReport: join(OUT, "sitemaps-report.json"),
};

// ---------------------------------------------------------------- sources

/**
 * The catalog is built only from catalog/sources/<source_id>.json. Each file is written by its own
 * producer and must carry { source_id (= file name), schema_version, items: [{ url, … }] }.
 * Merge order: earlier sources win for url/name/desc; later ones add categories, labels, popularity.
 */
export const SOURCE_SCHEMA_VERSION = 1;
export const SOURCE_ORDER = ["curated", "awesome-lists", "x-community"];

export function writeSource(id, meta, items) {
  saveJSON(join(FILE.sources, `${id}.json`), {
    source_id: id,
    schema_version: SOURCE_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    ...meta,
    count: items.length,
    items,
  });
}

export function loadSources() {
  if (!existsSync(FILE.sources))
    throw new Error(
      `${FILE.sources} missing — run the source producers first: bun tools/source-curated.mjs · bun tools/ingest.mjs <awesome-list> · python3 harvest/x-ui-harvest/build_central.py`,
    );
  const rank = (id) => (SOURCE_ORDER.includes(id) ? SOURCE_ORDER.indexOf(id) : SOURCE_ORDER.length);
  return readdirSync(FILE.sources)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const id = f.slice(0, -5);
      const src = JSON.parse(readFileSync(join(FILE.sources, f), "utf8"));
      if (src.source_id !== id) throw new Error(`sources/${f}: source_id is "${src.source_id}", expected "${id}"`);
      if (src.schema_version !== SOURCE_SCHEMA_VERSION)
        throw new Error(`sources/${f}: schema_version ${src.schema_version}, this build reads ${SOURCE_SCHEMA_VERSION}`);
      if (!Array.isArray(src.items)) throw new Error(`sources/${f}: items must be an array`);
      return src;
    })
    .sort((a, b) => rank(a.source_id) - rank(b.source_id) || a.source_id.localeCompare(b.source_id));
}

// ---------------------------------------------------------------- urls

const TRACKING = ["via", "ref", "source", "r", "sa", "aff", "medium", "v", "t", "s", "fbclid", "gclid", "igshid", "mc_cid", "mc_eid", "utm_source", "utm_medium", "utm_campaign"];

/** Tracking params (incl. every utm_*) and #hash dropped, host lowercased, no trailing slash. null if not a URL. */
export function normalizeUrl(url) {
  let u;
  try {
    // markdown leftovers like `…?view=x](https://…)` are cut before parsing
    u = new URL(String(url).trim().split(/\]\(|%5D%28/i)[0].replace(/[)\]>]+$/, ""));
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  for (const k of [...u.searchParams.keys()])
    if (TRACKING.includes(k.toLowerCase()) || k.toLowerCase().startsWith("utm_")) u.searchParams.delete(k);
  u.hash = "";
  u.hostname = u.hostname.toLowerCase();
  return u.toString().replace(/\/$/, "");
}

/**
 * Dedupe key: www-less host + path, plus the query unless `ignoreQuery` (the query tells
 * `/items?itemName=a` from `?itemName=b`; a source whose query strings are noise sets merge_query_variants).
 */
export const urlKey = (url, { ignoreQuery = false } = {}) => {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  // GitHub owner/repo are case-insensitive: CapSoftware/Cap and CapSoftware/cap are one repo
  return `${host}${host === "github.com" ? path.toLowerCase() : path}${ignoreQuery ? "" : u.search}`;
};

// Asset (image/font/css/js) and junk URLs are never catalog entries: an agent can't use them as a resource.
const ASSET_HOSTS = [
  /^images\.unsplash\.com$/,
  /^fonts\.googleapis\.com$/,
  /^fonts\.gstatic\.com$/,
  /^raw\.githubusercontent\.com$/,
  /^stream\.mux\.com$/,
  /^s3[.-][a-z0-9-]+\.amazonaws\.com$/,
  /^pscp\.tv$/,
  /^drive\.google\.com$/,
  /^fb\.me$/,
  /^bit\.ly$/,
  /^(www\.)?(youtu\.be|youtube\.com|m\.youtube\.com)$/, // video
  /^amzn\.to$/, // affiliate
];
const JUNK = [/^app\.getsupers\.com\/sites\//, /^gumroad\.com\/a\//]; // affiliate, user-generated sitemaps
const ASSET_PATHS = [/\.(png|jpe?g|gif|webp|svg|mp4|mov|m3u8|pdf|zip|css|js)$/i, /^\/css2?\?/];

export function isAssetUrl(url) {
  if (isGitHubRepo(url)) return false;
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, "");
  return ASSET_HOSTS.some((re) => re.test(u.hostname)) || ASSET_PATHS.some((re) => re.test(u.pathname)) || JUNK.some((re) => re.test(host + u.pathname));
}

export const slug = (s) =>
  s
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);

/** A caller-supplied relative path is only a file name / sub-path: no `..`, no absolute path, no NUL. */
export const SAFE_REL_PATH = /^[@\w.\-]+(\/[@\w.\-]+)*$/;
export const isSafeRelPath = (rel) =>
  typeof rel === "string" && SAFE_REL_PATH.test(rel) && !rel.split("/").some((part) => part === ".." || part === ".");

/** Join `rel` under `dir`, or null when the result would land outside `dir`. */
export function safeJoin(dir, rel) {
  if (!isSafeRelPath(rel)) return null;
  const root = resolve(dir);
  const full = resolve(root, rel);
  return full.startsWith(root + sep) ? full : null;
}

// ---------------------------------------------------------------- fetching a url an agent names (SSRF guard)

const INTERNAL_SUFFIX = /(^|\.)(localhost|localdomain|local|internal|intranet|lan|home|corp|home\.arpa|arpa)$/;

/** A public DNS name: no IP literal, no localhost, no single-label or internal-only name. */
export function isPublicHostname(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h || isIP(h) || !h.includes(".")) return false;
  // numeric hosts some resolvers still read as an address (0x7f.1, 2130706433, 127.1)
  if (/^[\d.]+$/.test(h) || /^0x[0-9a-f]+(\.|$)/i.test(h)) return false;
  return !INTERNAL_SUFFIX.test(h);
}

/** Expand any valid IPv6 address (including :: and IPv4-embedded forms) into 8 16-bit hextets, or null. */
function expandIPv6(ip) {
  let s = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // Convert trailing IPv4 dotted quad (e.g. ::ffff:127.0.0.1 or ::10.0.0.1) into two hextets
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    if (isIP(v4[2]) !== 4) return null;
    const oct = v4[2].split(".").map(Number);
    s = `${v4[1]}${((oct[0] << 8) | oct[1]).toString(16)}:${((oct[2] << 8) | oct[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (parts.length !== 8) return null;
  const nums = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

const isPrivateIPv4Octets = (x, y, z = 0) =>
  x === 0 ||
  x === 10 ||
  x === 127 ||
  x >= 224 ||
  (x === 100 && y >= 64 && y <= 127) ||
  (x === 169 && y === 254) ||
  (x === 172 && y >= 16 && y <= 31) ||
  (x === 192 && (y === 168 || (y === 0 && (z === 0 || z === 2)) || (y === 88 && z === 99))) ||
  (x === 198 && (y === 18 || y === 19 || (y === 51 && z === 100))) ||
  (x === 203 && y === 0 && z === 113);

/** Loopback, private, link-local, CGNAT, multicast or reserved (full IPv4 + normalized IPv6): never fetch for an agent. */
export function isPrivateAddress(ip) {
  const a = String(ip || "").toLowerCase().trim();
  if (isIP(a) === 4) {
    const [x, y, z] = a.split(".").map(Number);
    return isPrivateIPv4Octets(x, y, z);
  }
  if (isIP(a) === 6) {
    const h = expandIPv6(a);
    if (!h) return true;
    const isAllZero = (to) => h.slice(0, to).every((v) => v === 0);
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (isAllZero(7) && (h[7] === 0 || h[7] === 1)) return true;
    // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (deprecated IPv4-compatible)
    if ((isAllZero(5) && h[5] === 0xffff) || isAllZero(6)) {
      return isPrivateIPv4Octets(h[6] >> 8, h[6] & 0xff, h[7] >> 8);
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (isPrivateIPv4Octets(h[6] >> 8, h[6] & 0xff, h[7] >> 8)) return true;
      if (h[2] === 1) return true;
    }
    // 100::/64 (discard), 2001::/32 (Teredo), 2001:db8::/32 (doc), 2002::/16 (6to4)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    if (h[0] === 0x2002) return true;
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
    if ((h[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true; // not an address at all: refuse
}

/** The form a listed url is compared in: no hash, no trailing slash. */
export function listedKey(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href.replace(/\/$/, "");
  } catch {
    return null;
  }
}

/** Every absolute url an llms.txt names, plus its root-relative markdown links resolved against `origin`. */
export function llmsUrls(text, origin) {
  const out = new Set();
  for (const m of String(text || "").matchAll(/https?:\/\/[^\s)<>\]"'`]+/g)) out.add(listedKey(m[0].replace(/[.,;:]+$/, "")));
  for (const m of String(text || "").matchAll(/\]\((\/[^\s)]*)\)/g)) out.add(listedKey(new URL(m[1], origin).href));
  out.delete(null);
  return out;
}

/**
 * May the server fetch `url` for an entry whose own url is `origin`? Only https on the default port, a public host
 * name, and either the entry's own site (with or without www.), a host in `sites` (the host of an item's own recorded
 * url, brief 29: ui.beste.co's items live on beste.dev) or a url its llms.txt lists (`listed`, from llmsUrls).
 * Returns null when allowed, else why not. Redirect targets go through the same check.
 */
export function followProblem(url, { origin, listed = new Set(), sites = [] } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return `"${String(url).slice(0, 100)}" is not a url`;
  }
  if (u.protocol !== "https:") return `${u.protocol.replace(/:$/, "")} is not allowed, https only`;
  if (u.username || u.password) return "a url with credentials is not allowed";
  if (u.port && u.port !== "443") return `port ${u.port} is not allowed`;
  if (!isPublicHostname(u.hostname)) return `${u.hostname} is not a public host name`;
  const site = (h) => h.toLowerCase().replace(/^www\./, "");
  let own = null;
  try {
    own = new URL(origin);
  } catch {
    /* no own site: only listed urls */
  }
  if (own && site(u.hostname) === site(own.hostname)) return null;
  if (sites.some((h) => site(h) === site(u.hostname))) return null;
  if (listed.has(listedKey(u.href))) return null;
  return `${u.host} is not the entry's site${own ? ` (${own.host})` : ""} and the url is not listed in its llms.txt`;
}

// ---------------------------------------------------------------- guarded fetches (get_content follow_url, item pages)

/** Read at most `max` bytes of a response body; `cut` says whether there was more. */
export async function readCapped(res, max) {
  const reader = res.body?.getReader();
  if (!reader) return { text: "", cut: false };
  const chunks = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > max) {
      cut = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, max);
  return { text: new TextDecoder("utf-8").decode(bytes), cut };
}

// The Accept of a follow_url fetch: a docs site that serves markdown sends it; heroui answers 404 to it while its html page
// is 200, so a 404 / 406 to the markdown Accept is asked once more as html (brief 29).
export const MARKDOWN_ACCEPT = "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1";
export const HTML_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";

/** A follow_url fetch that is refused or failed; the message is the agent's (tools/mcp.mjs turns it into its tool error). */
export class FetchRefusal extends Error {}

/**
 * GET one url under the follow_url rules (followProblem for every hop, the host's addresses checked against private ranges,
 * `max` body bytes, `timeout` for the whole exchange) → { url, status, type, text, cut }. A non-2xx answer throws, or with
 * `anyStatus` comes back with its status and no text. Throws a FetchRefusal named `label`. `fetchImpl` / `lookupImpl` are
 * seams (tests stub them).
 */
export async function guardedFetch(url, rule, { max = 2_000_000, timeout = 15_000, redirects = 5, markdown = true, label = "follow_url", anyStatus = false, ua = "Mozilla/5.0 (compatible; design-tools/1.0)", fetchImpl = fetch, lookupImpl } = {}) {
  const lookup = lookupImpl || (await import("node:dns/promises")).lookup;
  const signal = AbortSignal.timeout(timeout);
  let current = url;
  let accept = markdown ? MARKDOWN_ACCEPT : HTML_ACCEPT;
  for (let hop = 0; hop <= redirects; hop++) {
    const problem = followProblem(current, rule);
    if (problem) throw new FetchRefusal(`${label} refused: ${problem}${hop ? ` (redirected to ${current})` : ""}.`);
    const host = new URL(current).hostname;
    const addrs = await Promise.race([
      lookup(host, { all: true }).catch(() => []),
      new Promise((res) => {
        if (signal.aborted) return res([]);
        signal.addEventListener("abort", () => res([]), { once: true });
      }),
    ]);
    if (!addrs.length) throw new FetchRefusal(`${label}: ${host} does not resolve.`);
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new FetchRefusal(`${label} refused: ${host} resolves to a private address.`);
    let res;
    try {
      res = await fetchImpl(current, { redirect: "manual", headers: { "user-agent": ua, accept }, signal });
    } catch (e) {
      throw new FetchRefusal(`${label}: ${current} -> ${e?.name === "TimeoutError" ? `no answer within ${timeout / 1000} s` : "network error"}.`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {}); // an undrained body holds the connection the next hop needs
      const location = res.headers.get("location");
      if (!location) throw new FetchRefusal(`${label}: ${current} -> HTTP ${res.status} without a location.`);
      const from = new URL(current);
      let to;
      try {
        to = new URL(location, current);
      } catch {
        throw new FetchRefusal(`${label}: ${current} -> invalid redirect location (${location}).`);
      }
      // a site that moved (termcn.vercel.app/docs/x → www.termcn.dev/docs/x): the same path on another host joins the
      // allowed sites; the https, port, public-host and private-address checks still run on it
      if (to.host !== from.host && to.pathname === from.pathname && to.search === from.search) rule = { ...rule, sites: [...(rule.sites || []), to.hostname] };
      current = to.href;
      continue;
    }
    if ((res.status === 404 || res.status === 406) && accept === MARKDOWN_ACCEPT) {
      await res.body?.cancel().catch(() => {});
      accept = HTML_ACCEPT; // once: the same url as a browser asks for it, not a hop
      hop--;
      continue;
    }
    const type = res.headers.get("content-type") || "";
    const refuse = async (why) => {
      await res.body?.cancel().catch(() => {});
      throw new FetchRefusal(`${label}: ${current} ${why}.`);
    };
    if (!res.ok && anyStatus) {
      await res.body?.cancel().catch(() => {});
      return { url: current, status: res.status, type, text: "", cut: false };
    }
    if (!res.ok) await refuse(`-> HTTP ${res.status}${isGatedResponse(res.status) ? " (login/licence)" : ""}`);
    if (type && !/^(text\/|application\/(json|xml|xhtml\+xml|markdown|x-markdown)\b)/i.test(type)) await refuse(`is ${type.split(";")[0]}, not text`);
    const { text, cut } = await readCapped(res, max).catch(() => {
      throw new FetchRefusal(`${label}: ${current} -> the body did not arrive within ${timeout / 1000} s.`);
    });
    return { url: current, status: res.status, type, text, cut };
  }
  throw new FetchRefusal(`${label}: more than ${redirects} redirects from ${url}.`);
}


// ---------------------------------------------------------------- page heads (brief 29)

const HEAD_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeHtml = (s) =>
  String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== "#") return HEAD_ENTITIES[e.toLowerCase()] ?? m;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
const tagAttrs = (tag) => {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] = decodeHtml(m[3] ?? m[4] ?? m[5] ?? "");
  return out;
};
const HEAD_IMAGE = ["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"];

/**
 * What a page's <head> says about it: { title, description, image } (image: og:image, else twitter:image, as an absolute
 * http(s) url), each null when missing. Reads the first <meta> of each name; `base` resolves a relative image url.
 */
export function headMeta(html, base) {
  const raw = String(html || "");
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(raw);
  const headOnly = headMatch ? headMatch[1] : raw.split(/<body\b/i)[0] || raw;
  const meta = {};
  for (const m of headOnly.matchAll(/<meta\b[^>]*>/gi)) {
    const a = tagAttrs(m[0]);
    const key = (a.property || a.name || "").toLowerCase();
    if (key && typeof a.content === "string" && a.content.trim() && !(key in meta)) meta[key] = a.content.replace(/\s+/g, " ").trim();
  }
  const title = decodeHtml(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(headOnly)?.[1] || "").replace(/\s+/g, " ").trim() || meta["og:title"] || meta["twitter:title"] || null;
  const description = meta.description || meta["og:description"] || meta["twitter:description"] || null;
  let image = null;
  for (const k of HEAD_IMAGE) {
    if (!meta[k]) continue;
    try {
      const u = new URL(meta[k], base);
      if (/^https?:$/.test(u.protocol)) {
        image = u.href;
        break;
      }
    } catch {
      /* not a url: try the next tag */
    }
  }
  return { title, description, image };
}

// ---------------------------------------------------------------- preview images (MCP-PLAN 6.5)

/** get_resource include_preview embeds an image up to this size; a bigger one is converted when a tool is on PATH (embedPreview). */
export const PREVIEW_MAX_BYTES = 300_000;
export const PREVIEW_TIMEOUT = 10_000;
const EMBED_TYPES = /^image\/(png|jpeg|gif|webp)$/i;
// only what can be embedded: a CDN that negotiates (framerusercontent, imagedelivery, vimeocdn) sent avif to `image/avif` first
const EMBED_ACCEPT = "image/webp,image/png,image/jpeg,image/gif;q=0.9,image/*;q=0.5";

/** May a preview image url be fetched? https on the default port, no credentials, a public host name. null = yes, else why not. */
export function imageUrlProblem(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return `"${String(url).slice(0, 100)}" is not a url`;
  }
  if (u.protocol !== "https:") return `${u.protocol.replace(/:$/, "")} is not allowed, https only`;
  if (u.username || u.password) return "a url with credentials is not allowed";
  if (u.port && u.port !== "443") return `port ${u.port} is not allowed`;
  if (!isPublicHostname(u.hostname)) return `${u.hostname} is not a public host name`;
  return null;
}

/** GitHub's generated social card (the repo name and stats on a template), not a picture of the resource. */
export const isGeneratedRepoCard = (url) => /^https:\/\/opengraph\.githubassets\.com\//i.test(String(url));

/** Can a fetched preview be embedded as an MCP image? null = yes, else why not (the agent gets the url instead). */
export function previewEmbedProblem({ type = "", bytes = 0, cut = false } = {}, max = PREVIEW_MAX_BYTES) {
  const t = String(type).split(";")[0].trim().toLowerCase();
  if (!/^image\//.test(t)) return `it answers ${t || "no content type"}, not an image`;
  if (!EMBED_TYPES.test(t)) return `${t} is not embedded (png, jpeg, gif and webp only)`;
  if (cut || bytes > max)
    return `it is ${cut ? "over " : ""}${Math.ceil(bytes / 1000)} kB, over the ${max / 1000} kB cap`;
  return null;
}

/**
 * GET a preview image under the SSRF rules of get_content follow_url: https only, a public host name that does not resolve
 * to a private address, every redirect re-checked (including optional `urlProblem(url)` policy checks), PREVIEW_TIMEOUT for
 * the whole exchange, at most `max` body bytes read (0 = headers only). → { url, status, type, bytes, data, cut } or
 * { problem }. `lookupImpl` is node:dns lookup (tests stub it).
 */
export async function fetchImage(
  url,
  { max = PREVIEW_MAX_BYTES, timeout = PREVIEW_TIMEOUT, ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", lookupImpl, fetchImpl = fetch, redirects = 5, urlProblem = null } = {},
) {
  const lookup = lookupImpl || (await import("node:dns/promises")).lookup;
  const signal = AbortSignal.timeout(timeout);
  let current = url;
  for (let hop = 0; hop <= redirects; hop++) {
    const problem = imageUrlProblem(current) || (typeof urlProblem === "function" ? urlProblem(current) : null);
    if (problem) return { problem: `${problem}${hop ? ` (redirected to ${current})` : ""}` };
    const host = new URL(current).hostname;
    const addrs = await Promise.race([
      lookup(host, { all: true }).catch(() => []),
      new Promise((res) => {
        if (signal.aborted) return res([]);
        signal.addEventListener("abort", () => res([]), { once: true });
      }),
    ]);
    if (!addrs.length) return { problem: `${host} does not resolve` };
    if (addrs.some((a) => isPrivateAddress(a.address))) return { problem: `${host} resolves to a private address` };
    let res;
    try {
      res = await fetchImpl(current, { redirect: "manual", headers: { "user-agent": ua, accept: EMBED_ACCEPT }, signal });
    } catch (e) {
      return { problem: e?.name === "TimeoutError" || e?.name === "AbortError" ? `no answer within ${timeout / 1000} s` : "network error" };
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      if (!location) return { problem: `HTTP ${res.status} without a location` };
      try {
        current = new URL(location, current).href;
      } catch {
        return { problem: `invalid redirect location (${location})` };
      }
      continue;
    }
    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const declared = Number(res.headers.get("content-length")) || 0;
    if (!res.ok || !max || declared > max) {
      await res.body?.cancel().catch(() => {});
      return { url: current, status: res.status, type, bytes: declared, data: null, cut: false }; // a declared size is exact
    }
    const reader = res.body?.getReader();
    if (!reader) return { url: current, status: res.status, type, bytes: 0, data: Buffer.alloc(0), cut: false };
    const chunks = [];
    let size = 0;
    let cut = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.length;
        if (size > max) {
          cut = true;
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } catch {
      return { problem: `the body did not arrive within ${timeout / 1000} s` };
    }
    return { url: current, status: res.status, type, bytes: cut ? size : declared || size, data: cut ? null : Buffer.concat(chunks.map((c) => Buffer.from(c))), cut };
  }
  return { problem: `more than ${redirects} redirects` };
}

// ---------------------------------------------------------------- preview conversion (brief 31)
// Claude takes png, jpeg, gif and webp. An avif / heic preview (navbar.gallery's Webflow CDN serves every og:image as a
// literal .avif), or one over the cap, is converted to a jpeg no wider than CONVERT_STEPS[0].width px by a platform tool when
// one is on PATH — `sips` on macOS, else ImageMagick's `magick` — and embedded when it then fits the cap. No npm dependency
// (MCP-PLAN decision 1); no tool on PATH = the url, as before. The bytes go through a temp folder under the OS temp dir,
// removed after; each conversion has a time limit; only raster formats the magic bytes confirm are handed over.

/** Bytes of an image read to convert it (a bigger one keeps its url). */
export const CONVERT_INPUT_MAX = 6_000_000;
/** One conversion, every step included. */
export const CONVERT_TIMEOUT = 8_000;
// the second step only when the first is still over the cap (a tall full-page shot)
export const CONVERT_STEPS = [
  { width: 1280, quality: 80 },
  { width: 800, quality: 70 },
  { width: 640, quality: 55 },
];
const CONVERT_MAX_PIXELS = 60_000_000; // a decompression bomb is refused before it is decoded
const CONVERT_EXT = { "image/avif": "avif", "image/heic": "heic", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/tiff": "tiff" };

/** The raster type an image's first bytes show (avif, heic, png, jpeg, gif, webp, bmp, tiff), else null — never svg or html. */
export function sniffImageType(data) {
  if (!data || data.length < 12) return null;
  const ascii = (a, b) => data.toString("latin1", a, b);
  if (data[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 2) === "BM") return "image/bmp";
  if (ascii(0, 4) === "II*\0" || ascii(0, 4) === "MM\0*") return "image/tiff";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (/^avi[fs]$/.test(brand)) return "image/avif";
    // Cloudflare/libavif often sets major brand "mif1" with compatible brand "avif"/"avis" in bytes 16..boxSize.
    const boxSize = Math.min(data.length, data.readUInt32BE(0) || 32);
    if (brand === "mif1" || brand === "msf1") {
      for (let off = 16; off + 4 <= boxSize; off += 4) {
        if (/^avi[fs]$/.test(ascii(off, off + 4))) return "image/avif";
      }
      return "image/heic";
    }
    if (/^(hei[cx]|hev[cx])$/.test(brand)) return "image/heic";
  }
  return null;
}

const isExecutable = (file) => {
  try {
    accessSync(file, FS.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The converter on this machine: { name: "sips" | "magick", bin } (sips on macOS first), or null. `path` etc. are seams. */
export function findConverter({ path = process.env.PATH || "", platform = process.platform, executable = isExecutable } = {}) {
  const dirs = path.split(delimiter).filter(Boolean);
  const which = (name) => dirs.map((d) => join(d, name)).find((f) => executable(f)) || null;
  const sips = platform === "darwin" ? which("sips") : null;
  if (sips) return { name: "sips", bin: sips };
  const magick = which("magick");
  return magick ? { name: "magick", bin: magick } : null;
}

/** The tall-image slicer on this machine: { name: "magick", bin } or null (never sips: --cropOffset is broken on non-zero Y). */
export function findSlicer({ path = process.env.PATH || "", executable = isExecutable } = {}) {
  const dirs = path.split(delimiter).filter(Boolean);
  const magick = dirs.map((d) => join(d, "magick")).find((f) => executable(f)) || null;
  return magick ? { name: "magick", bin: magick } : null;
}

/** Run a tool → { stdout }; killed (SIGKILL) past `timeout` ms (the error then has `killed`). stdin is closed. */
function runTool(bin, args, { timeout }) {
  return new Promise((ok, fail) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      return fail(e);
    }
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill("SIGKILL");
    }, Math.max(1, timeout));
    child.stdout.on("data", (d) => out.length < 64 && out.push(d));
    child.stderr.on("data", (d) => err.length < 16 && err.push(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killed) return fail(Object.assign(new Error(`killed after ${timeout} ms`), { killed: true }));
      if (code !== 0) return fail(new Error(`exit ${code}: ${Buffer.concat(err).toString().trim().slice(0, 200)}`));
      ok({ stdout: Buffer.concat(out).toString() });
    });
  });
}

/**
 * Convert one image to a jpeg ≤ `max` bytes, no wider than CONVERT_STEPS[0].width px (never upscaled) → { data, width,
 * height, step } or { problem }. `run(bin, args, { timeout })` is the process seam (tests stub it); `tmp` the parent folder
 * of the temp folder, which is always removed.
 */
export async function convertImage(data, { converter, max = PREVIEW_MAX_BYTES, timeout = CONVERT_TIMEOUT, run = runTool, tmp = tmpdir(), now = Date.now } = {}) {
  if (!converter) return { problem: "no converter on this machine" };
  const type = sniffImageType(data);
  if (!type) return { problem: "its bytes are not a raster image this server converts" };
  const end = now() + timeout;
  const left = () => end - now();
  const failed = (e) => ({ problem: e?.killed ? `no result within ${timeout / 1000} s` : `${converter.name} failed (${String(e?.message || e).split("\n")[0].slice(0, 120)})` });
  let dir;
  try {
    dir = mkdtempSync(join(tmp, "design-preview-"));
    const input = join(dir, `in.${CONVERT_EXT[type]}`);
    const output = join(dir, "out.jpg");
    writeFileSync(input, data);
    let width = 0;
    let height = 0;
    if (converter.name === "sips") {
      // sips -Z / --resampleWidth also upscale: read the size first and resample only a wider image
      const { stdout } = await run(converter.bin, ["-g", "pixelWidth", "-g", "pixelHeight", input], { timeout: left() });
      width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1]) || 0;
      height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1]) || 0;
      if (!width || !height) return { problem: `${converter.name} could not read its size` };
      if (width * height > CONVERT_MAX_PIXELS) return { problem: `${width}×${height} px is too big to convert` };
    }
    for (const [n, step] of CONVERT_STEPS.entries()) {
      if (left() <= 0) return { problem: `no result within ${timeout / 1000} s` };
      rmSync(output, { force: true });
      const args =
        converter.name === "sips"
          ? ["-s", "format", "jpeg", "-s", "formatOptions", String(step.quality), ...(width > step.width ? ["--resampleWidth", String(step.width)] : []), input, "--out", output]
          : ["-limit", "width", "20000", "-limit", "height", "20000", "-limit", "area", "60MP", `${CONVERT_EXT[type].replace("jpg", "jpeg")}:${input}[0]`, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off", "-resize", `${step.width}x>`, "-strip", "-quality", String(step.quality), `jpeg:${output}`];
      await run(converter.bin, args, { timeout: left() });
      let out;
      try {
        out = readFileSync(output);
      } catch {
        return { problem: `${converter.name} wrote no file` };
      }
      if (sniffImageType(out) !== "image/jpeg") return { problem: `${converter.name} did not write a jpeg` };
      if (out.length <= max) return { data: out, width: width ? Math.min(width, step.width) : null, step: n };
      if (n === CONVERT_STEPS.length - 1) return { problem: `still ${Math.ceil(out.length / 1000)} kB as a ${step.width} px jpeg, over the ${max / 1000} kB cap` };
    }
    return { problem: "no step ran" };
  } catch (e) {
    return failed(e);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const MAGICK_LIMITS = ["-limit", "width", "20000", "-limit", "height", "40000", "-limit", "area", "60MP"];
const SLICE_TIMEOUT = 15_000;
const SLICE_ATTEMPTS = [
  { quality: 75, resizeW: null },
  { quality: 60, resizeW: null },
  { quality: 45, resizeW: null },
  { quality: 60, resizeW: 800 },
  { quality: 45, resizeW: 800 },
];

/**
 * Slice a tall raster image (height / width > minRatio) into evenly spaced viewport-sized JPEG tiles using ImageMagick
 * (`magick` only). Returns `{ sliced: true, width, height, slices: [{ label, data, width, height, bytes }] }` or
 * `{ sliced: false, width?, height?, reason? }` without throwing (omits `reason` when the image simply isn't tall).
 */
export async function sliceTallImage(
  data,
  { slicer, maxWidth = 1280, maxSlices = 3, maxBytes = 180_000, minRatio = 2.0, timeout = SLICE_TIMEOUT, run = runTool, tmp = tmpdir(), now = Date.now } = {},
) {
  if (!slicer || slicer.name !== "magick") return { sliced: false, reason: "no magick slicer available" };
  const raw = Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null;
  const type = sniffImageType(raw);
  if (!type) return { sliced: false, reason: "not a supported raster image" };
  const end = now() + timeout;
  const left = () => end - now();
  const failed = (e) => ({
    sliced: false,
    reason: e?.killed ? `no result within ${timeout / 1000} s` : `magick failed (${String(e?.message || e).split("\n")[0].slice(0, 120)})`,
  });
  let dir;
  try {
    dir = mkdtempSync(join(tmp, "design-slice-"));
    const ext = CONVERT_EXT[type];
    const fmt = ext.replace("jpg", "jpeg");
    const input = join(dir, `in.${ext}`);
    writeFileSync(input, raw);

    if (left() <= 0) return { sliced: false, reason: `no result within ${timeout / 1000} s` };
    // Place -ping before input so ImageMagick reads headers only without decoding pixels,
    // and swap dimensions manually for EXIF orientations 5–8 (LeftTop/RightTop/RightBottom/LeftBottom).
    const { stdout } = await run(
      slicer.bin,
      ["-ping", ...MAGICK_LIMITS, `${fmt}:${input}[0]`, "-format", "%w %h %[orientation]", "info:"],
      { timeout: left() },
    );
    const m = /(\d+)\s+(\d+)(?:\s+(\S+))?/.exec(String(stdout || ""));
    let width = Number(m?.[1]) || 0;
    let height = Number(m?.[2]) || 0;
    const orientation = m?.[3] || "";
    if (/^(?:LeftTop|RightTop|RightBottom|LeftBottom|[5678])$/i.test(orientation)) {
      [width, height] = [height, width];
    }
    if (!(width > 0 && height > 0)) return { sliced: false, reason: "magick could not read image dimensions" };
    if (width * height > CONVERT_MAX_PIXELS) return { sliced: false, width, height, reason: `${width}×${height} px is too big to slice` };
    if (height / width <= minRatio) return { sliced: false, width, height };

    const targetW = Math.min(width, maxWidth);
    const scaledH = Math.round(height * (targetW / width));
    const tileH = Math.min(scaledH, Math.round(targetW * 0.9));
    const capSlices = Math.max(1, Number(maxSlices) || 3);
    const count = capSlices === 1 ? 1 : Math.min(Math.max(2, Math.ceil(scaledH / tileH)), capSlices);
    const maxY = Math.max(0, scaledH - tileH);
    const offsets = count === 1 ? [0] : Array.from({ length: count }, (_, i) => Math.round((maxY * i) / (count - 1)));
    const labels =
      count === 1
        ? ["Top / Hero"]
        : count === 2
          ? ["Top / Hero", "Lower / Footer"]
          : count === 3
            ? ["Top / Hero", "Middle", "Lower / Footer"]
            : Array.from({ length: count }, (_, i) => `Section ${i + 1}`);

    let srcArgs;
    if (width > targetW) {
      if (left() <= 0) return { sliced: false, width, height, reason: `no result within ${timeout / 1000} s` };
      const work = join(dir, "work.mpc");
      await run(
        slicer.bin,
        [...MAGICK_LIMITS, `${fmt}:${input}[0]`, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off", "-resize", `${targetW}x>`, `mpc:${work}`],
        { timeout: left() },
      );
      srcArgs = [`mpc:${work}`];
    } else {
      srcArgs = [`${fmt}:${input}[0]`, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off"];
    }

    const attempts = SLICE_ATTEMPTS.filter((a) => !a.resizeW || targetW > a.resizeW);
    const slices = [];
    for (let i = 0; i < count; i++) {
      const y = offsets[i];
      const label = labels[i];
      const outPath = join(dir, `slice-${i}.jpg`);
      let picked = null;
      let lastLen = 0;
      for (const attempt of attempts) {
        if (left() <= 0) return { sliced: false, width, height, reason: `no result within ${timeout / 1000} s` };
        rmSync(outPath, { force: true });
        const resizeArgs = attempt.resizeW ? ["-resize", `${attempt.resizeW}x>`] : [];
        await run(
          slicer.bin,
          [
            ...MAGICK_LIMITS,
            ...srcArgs,
            "-crop",
            `${targetW}x${tileH}+0+${y}`,
            "+repage",
            ...resizeArgs,
            "-strip",
            "-quality",
            String(attempt.quality),
            `jpeg:${outPath}`,
          ],
          { timeout: left() },
        );
        let sliceData;
        try {
          sliceData = readFileSync(outPath);
        } catch {
          return { sliced: false, width, height, reason: "magick wrote no slice file" };
        }
        if (sniffImageType(sliceData) !== "image/jpeg") return { sliced: false, width, height, reason: "magick did not write a jpeg" };
        lastLen = sliceData.length;
        if (sliceData.length <= maxBytes) {
          const sliceW = attempt.resizeW || targetW;
          const sliceH = attempt.resizeW ? Math.round(tileH * (attempt.resizeW / targetW)) : tileH;
          picked = { label, data: sliceData, width: sliceW, height: sliceH, bytes: sliceData.length };
          break;
        }
      }
      if (!picked) {
        return {
          sliced: false,
          width,
          height,
          reason: `slice "${label}" is still ${Math.ceil(lastLen / 1000)} kB, over the ${Math.ceil(maxBytes / 1000)} kB cap`,
        };
      }
      slices.push(picked);
    }

    return { sliced: true, width, height, slices };
  } catch (e) {
    return failed(e);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Extract objective visual design DNA from a raster screenshot via one fast ImageMagick pass (~35 ms):
 * exact dimensions, quantized dominant hex palette + area %, canvas polarity (dark/light/mid),
 * dominant surface hex, accent hex, color discipline, and layout geometry. Returns null cleanly if magick is unavailable.
 */
export async function extractImageDesignDna(data, { slicer = findSlicer(), timeout = 4_000, run = runTool, tmp = tmpdir() } = {}) {
  if (!slicer || slicer.name !== "magick") return null;
  const raw = Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null;
  const type = sniffImageType(raw);
  if (!type) return null;
  let dir;
  try {
    dir = mkdtempSync(join(tmp, "design-dna-"));
    const ext = CONVERT_EXT[type];
    const fmt = ext.replace("jpg", "jpeg");
    const input = join(dir, `in.${ext}`);
    writeFileSync(input, raw);
    const { stdout } = await run(
      slicer.bin,
      [
        ...MAGICK_LIMITS,
        `${fmt}:${input}[0]`,
        "-auto-orient",
        "-format",
        "DIM %w %h\n",
        "-write",
        "info:",
        "-background",
        "white",
        "-alpha",
        "remove",
        "-alpha",
        "off",
        "-resize",
        "128x128>",
        "+dither",
        "-colors",
        "6",
        "-format",
        "%c",
        "histogram:info:",
      ],
      { timeout },
    );
    const dimMatch = /DIM\s+(\d+)\s+(\d+)/.exec(stdout || "");
    const width = Number(dimMatch?.[1]) || null;
    const height = Number(dimMatch?.[2]) || null;
    const rows = [];
    for (const m of String(stdout || "").matchAll(/^\s*(\d+):\s*\([^)]+\)\s*(#[0-9A-Fa-f]{6})/gm)) {
      rows.push({ count: Number(m[1]), hex: m[2].toUpperCase() });
    }
    const total = rows.reduce((s, r) => s + r.count, 0);
    if (!total) return width && height ? { width, height, palette: [] } : null;
    rows.sort((a, b) => b.count - a.count);
    const toHsl = (hex) => {
      const r = parseInt(hex.slice(1, 3), 16) / 255;
      const g = parseInt(hex.slice(3, 5), 16) / 255;
      const b = parseInt(hex.slice(5, 7), 16) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const l = (max + min) / 2;
      const d = max - min;
      const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return { lum, sat: s };
    };
    const palette = rows.slice(0, 6).map((r) => {
      const pct = Math.max(1, Math.round((r.count * 100) / total));
      const { lum, sat } = toHsl(r.hex);
      return { hex: r.hex, pct, lum, sat };
    });
    const surface = palette[0]?.hex || null;
    // Canvas polarity from weighted luminance of top 2 dominant surfaces
    const top2 = palette.slice(0, 2);
    const top2Weight = top2.reduce((s, c) => s + c.pct, 0) || 1;
    const avgLum = top2.reduce((s, c) => s + c.lum * c.pct, 0) / top2Weight;
    const polarity = avgLum < 0.28 ? "dark" : avgLum > 0.72 ? "light" : "mid";
    const accentCand = palette
      .filter((c) => c.sat >= 0.30 && c.pct >= 1)
      .sort((a, b) => b.sat * Math.log1p(b.pct) - a.sat * Math.log1p(a.pct))[0];
    const vividPct = palette.filter((c) => c.sat >= 0.35).reduce((s, c) => s + c.pct, 0);
    const discipline = vividPct < 12 ? "restrained-neutral" : vividPct < 35 ? "balanced-accent" : "vivid-expressive";
    const ratio = width && height ? height / width : null;
    const geometry = !ratio
      ? null
      : ratio > 2.0
        ? "full-page-tall"
        : ratio > 1.35
          ? "mobile-portrait"
          : ratio <= 0.78
            ? "desktop-viewport"
            : "card-or-square";
    return {
      width,
      height,
      polarity,
      surface,
      accent: accentCand?.hex || null,
      discipline,
      geometry,
      palette: palette.map(({ hex, pct }) => ({ hex, pct })),
    };
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A fetchImage result → { note, image? }: sniffs magic bytes so mismatched Content-Type headers never emit wrong MIME types
 * or spoofed non-image bytes; embeds png/jpeg/gif/webp as-is when within `max`, else converts when a converter is given and
 * the bytes are a supported raster image, else returns the url and why. `convert` is a seam.
 */
export async function embedPreview(got, url, { converter = null, convert = convertImage, max = PREVIEW_MAX_BYTES } = {}) {
  if (got.problem) return { note: `preview not embedded: ${got.problem} — open ${url}` };
  if (got.status !== 200) return { note: `preview not embedded: ${url} -> HTTP ${got.status}` };
  const hasBytes = Boolean(got.data && got.data.length > 0);
  const sniffed = hasBytes ? sniffImageType(got.data) : null;
  if (hasBytes && !sniffed) {
    const headerWhy = previewEmbedProblem(got, max);
    const reason = headerWhy && !/over the .* cap/.test(headerWhy) ? headerWhy : "body bytes are not a valid raster image";
    return { note: `preview not embedded: ${reason} — open ${url}` };
  }
  const effectiveType = sniffed || got.type;
  const effectiveBytes = Math.max(Number(got.bytes) || 0, got.data?.length || 0);
  const why = previewEmbedProblem({ ...got, type: effectiveType, bytes: effectiveBytes }, max);
  if (!why && hasBytes && sniffed) {
    return {
      note: `preview image attached (${sniffed}, ${Math.ceil(got.data.length / 1000)} kB)`,
      image: { data: got.data.toString("base64"), mimeType: sniffed },
    };
  }
  // a converter takes what fetchImage read whole (≤ CONVERT_INPUT_MAX) and what its bytes show to be a raster image
  if (converter && hasBytes && !got.cut && sniffed) {
    const c = await convert(got.data, { converter, max });
    const was = `${sniffed}, ${Math.ceil(got.data.length / 1000)} kB`;
    if (c.data)
      return {
        note: `preview image attached (image/jpeg, ${Math.ceil(c.data.length / 1000)} kB${c.width ? `, ${c.width} px wide` : ""}; converted from ${was} with ${converter.name})`,
        image: { data: c.data.toString("base64"), mimeType: "image/jpeg" },
      };
    return { note: `preview not embedded: ${why || "empty body"}; converting it failed: ${c.problem} — open ${url}` };
  }
  const tooBig = converter && (got.cut || got.bytes > CONVERT_INPUT_MAX) ? ` (over the ${CONVERT_INPUT_MAX / 1_000_000} MB a conversion reads)` : "";
  return { note: `preview not embedded: ${why || "empty body"}${tooBig} — open ${url}` };
}

// ---------------------------------------------------------------- screenshots (MCP-PLAN 6.6)

/**
 * The screenshot manifest tools/screenshot.mjs writes (`{ <entry id>: { file, url, taken_at, bytes, w, h, reason? } }`,
 * `file` relative to the manifest's folder) → Map(entry id → { path, taken_at, bytes, w, h }) of the rows that hold an
 * image. Rows with a `reason` (walled, blank …), without a file or with a path outside the folder are left out. A missing
 * manifest is no screenshots; an unreadable one too, with `problem` saying why.
 */
export function loadScreenshots(file = FILE.screenshots) {
  const shots = new Map();
  if (!existsSync(file)) return { shots, problem: null };
  let rows;
  try {
    rows = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { shots, problem: `${file}: ${e.message}` };
  }
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return { shots, problem: `${file}: not an object of entry ids` };
  for (const [id, r] of Object.entries(rows)) {
    if (!r || r.reason || typeof r.file !== "string" || typeof r.taken_at !== "string") continue;
    const path = safeJoin(dirname(file), r.file);
    if (path) shots.set(id, { path, taken_at: r.taken_at, bytes: Number(r.bytes) || 0, w: Number(r.w) || 0, h: Number(r.h) || 0 });
  }
  return { shots, problem: null };
}

export const loadJSON = (p, fallback = null) =>
  existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;

export function saveJSON(p, value) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value, null, 2) + "\n");
}

export function saveText(p, text) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

/** Run `fn` over `items` with at most `n` in flight. Results keep input order. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

export const isGitHubRepo = (url) =>
  /^https?:\/\/github\.com\/[^/]+\/[^/?#]+$/.test(url);

export function repoParts(url) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/?#]+)/.exec(url);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * Registry index URLs don't imply where the individual items live: shadcn serves
 * `/r/styles/<style>/<name>.json`, aceternity `/registry/<name>.json`, themes like tweakcn
 * `/r/themes/<name>.json`, most others `<index-dir>/<name>.json`. Try the known layouts in
 * order and keep the first that answers.
 */
export function itemBaseCandidates(indexUrl) {
  const u = new URL(indexUrl);
  const origin = u.origin;
  const cleanPath = u.pathname.replace(/\/[^/]+\.json$/, "").replace(/\/+$/, "");
  const dir = cleanPath ? `${origin}${cleanPath}` : origin;
  return [
    ...new Set([
      dir,
      `${dir}/themes`,
      `${origin}/r`,
      `${origin}/r/themes`,
      `${origin}/registry`,
      `${origin}/r/registry`,
      `${origin}/r/styles/new-york-v4`,
      `${origin}/r/styles/new-york`,
      `${origin}/r/styles/default`,
      origin,
    ]),
  ];
}

/** Encode a registry item name as a URL path, preserving `/` separators for nested names (e.g. `takumi/utils`). */
export const encodeItemPath = (name) => String(name).split("/").map(encodeURIComponent).join("/");

/** Strip a registry item's `/<encoded-name>.json` suffix from its install URL to recover the registry item base. */
export function stripItemPath(installUrl, name = null) {
  if (typeof installUrl !== "string" || !/^https?:\/\//i.test(installUrl)) return null;
  if (name) {
    for (const encoded of [encodeItemPath(name), encodeURIComponent(name)]) {
      const suffix = `/${encoded}.json`;
      if (installUrl.endsWith(suffix)) return installUrl.slice(0, -suffix.length);
    }
  }
  return installUrl.replace(/\/[^/]+\.json$/, "");
}

/** 401, or any status whose body names a licence / API key / login wall. */
export const isGatedResponse = (status, body = "") =>
  status === 401 || /licen[cs]e|unauthoriz|unauthorized|authentication|\bapi key\b/i.test(body);

export async function resolveItemBase(indexUrl, firstName, { ua = "Mozilla/5.0 (compatible; design-tools/1.0)", timeout = 4_500, fetchImpl = fetch, lookupImpl } = {}) {
  const lookup = lookupImpl || (await import("node:dns/promises")).lookup;
  let originHost;
  try {
    const u = new URL(indexUrl);
    if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return null;
    originHost = u.hostname;
  } catch {
    return null;
  }
  // SSRF guard: skip public-host DNS check only for explicit localhost/127.0.0.1 test stubs
  const isLoopbackStub = originHost === "127.0.0.1" || originHost === "localhost" || originHost === "::1";
  if (!isLoopbackStub) {
    if (!isPublicHostname(originHost)) return null;
    const addrs = await lookup(originHost, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) return null;
  }
  const candidates = itemBaseCandidates(indexUrl);
  const probeOne = async (base) => {
    try {
      const res = await fetchImpl(`${base}/${encodeItemPath(firstName)}.json`, {
        redirect: "follow",
        headers: { "user-agent": ua },
        signal: AbortSignal.timeout(timeout),
      });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {});
        return { base, gated: res.status };
      }
      const contentType = res.headers.get("content-type") || "";
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const isJson = /json/i.test(contentType) || /^\s*[{[]/.test(body);
        if (isJson && isGatedResponse(res.status, body)) return { base, gated: res.status };
        return null;
      }
      const body = await res.text().catch(() => "");
      if (!/json/i.test(contentType) && !/^\s*\{/.test(body)) return null;
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        return null;
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) return null;
      if (isGatedResponse(200, body) && !Array.isArray(data.files) && !data.css && !data.cssVars) return { base, gated: 403 };
      if (!data.name && !Array.isArray(data.files) && !data.css && !data.cssVars && !data.registryDependencies && !data.font) return null;
      return { base, data };
    } catch {
      return null;
    }
  };
  // Probe in parallel batches of 4 (10s worst-case instead of 90s serial hang!) while preserving candidate preference order.
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = await Promise.all(candidates.slice(i, i + 4).map(probeOne));
    const hit = batch.find(Boolean);
    if (hit) return hit;
  }
  return null;
}
