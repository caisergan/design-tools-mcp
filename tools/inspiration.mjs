// Zero-dependency design inspiration search + deep-inspection engine.
// Searches the local curated catalog and verified live showcase platforms (Layers.to, Awwwards,
// One Page Love, Lapa.ninja, Figma Community, and optional Brave-backed Dribbble), guarantees
// embedded raster images, and supports deep multi-screen / tall-page inspection.
import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  imageUrlProblem,
  isPrivateAddress,
  isGeneratedRepoCard,
  headMeta,
  readCapped,
  fetchImage,
  embedPreview,
  extractImageDesignDna,
  CONVERT_INPUT_MAX,
} from "./lib.mjs";
import { loadCuration } from "./search.mjs";

// ---------------------------------------------------------------- constants

export const INSPIRATION_SOURCES = ["catalog", "layers", "awwwards", "onepagelove", "lapa", "figma", "dribbble"];
export const INSPIRATION_KINDS = ["all", "app", "web", "component", "kit"];

/** Verified category slugs on lapa.ninja (`/category/<slug>/`). */
export const LAPA_CATEGORIES = [
  "saas",
  "business",
  "minimal",
  "agency",
  "portfolio",
  "studio",
  "web3",
  "3d-websites",
  "ecommerce",
  "technology",
  "corporate",
  "productivity",
  "product",
  "artificial-intelligence",
  "app",
  "software",
  "development-tools",
  "design-tools",
  "no-code",
  "open-source",
  "finance",
  "fintech",
  "cryptocurrency",
  "blockchain",
  "defi",
  "marketing",
  "ventures",
  "product-management",
  "creative",
  "design",
  "illustration",
  "photography",
  "art",
  "typography",
  "gradient",
  "pattern",
  "bento-grid",
  "isometric",
  "retro-style",
  "blog",
  "landing-page",
  "mobile-app",
  "startup",
  "education",
  "health",
  "food",
  "travel",
  "music",
  "gaming",
  "real-estate",
  "fashion",
  "sports",
  "news",
  "social",
  "dark",
  "light",
  "colorful",
  "black-and-white",
  "pastel",
  "editorial",
  "brutalist",
  "glassmorphism",
  "3d",
];

const LAPA_CATEGORY_SET = new Set(LAPA_CATEGORIES);

// Broad/structural categories yield to domain/style categories when both appear in one query
// (e.g. "ai landing page" -> "artificial-intelligence", "fintech app" -> "fintech").
const LAPA_GENERIC = new Set(["landing-page", "app", "design", "product", "creative", "dark", "light", "minimal", "business"]);

const LAPA_ALIASES = {
  ai: "artificial-intelligence",
  llm: "artificial-intelligence",
  genai: "artificial-intelligence",
  gpt: "artificial-intelligence",
  ml: "artificial-intelligence",
  "machine-learning": "artificial-intelligence",
  agent: "artificial-intelligence",
  agents: "artificial-intelligence",
  chatbot: "artificial-intelligence",
  crypto: "cryptocurrency",
  bitcoin: "cryptocurrency",
  ethereum: "cryptocurrency",
  nft: "cryptocurrency",
  wallet: "cryptocurrency",
  dev: "development-tools",
  developer: "development-tools",
  devtools: "development-tools",
  "dev-tools": "development-tools",
  coding: "development-tools",
  cli: "development-tools",
  api: "development-tools",
  sdk: "development-tools",
  ide: "development-tools",
  "e-commerce": "ecommerce",
  shop: "ecommerce",
  store: "ecommerce",
  storefront: "ecommerce",
  retail: "ecommerce",
  bento: "bento-grid",
  retro: "retro-style",
  vintage: "retro-style",
  bw: "black-and-white",
  monochrome: "black-and-white",
  "black-white": "black-and-white",
  vc: "ventures",
  venture: "ventures",
  "venture-capital": "ventures",
  banking: "fintech",
  bank: "fintech",
  neobank: "fintech",
  payments: "fintech",
  payment: "fintech",
  billing: "fintech",
  trading: "fintech",
  wealth: "fintech",
  ios: "mobile-app",
  android: "mobile-app",
  mobile: "mobile-app",
  landing: "landing-page",
  nocode: "no-code",
  "low-code": "no-code",
  lowcode: "no-code",
  opensource: "open-source",
  oss: "open-source",
  pm: "product-management",
  roadmap: "product-management",
  "dark-mode": "dark",
  darkmode: "dark",
  "light-mode": "light",
  lightmode: "light",
  minimalist: "minimal",
  tech: "technology",
  b2b: "saas",
  game: "gaming",
  games: "gaming",
  esports: "gaming",
  healthcare: "health",
  medical: "health",
  wellness: "health",
  fitness: "health",
  realestate: "real-estate",
  property: "real-estate",
  restaurant: "food",
  coffee: "food",
  cafe: "food",
  edtech: "education",
  learning: "education",
  course: "education",
  courses: "education",
  glass: "glassmorphism",
  frosted: "glassmorphism",
  brutalism: "brutalist",
  magazine: "editorial",
  journal: "editorial",
  "3d-website": "3d-websites",
  webgl: "3d-websites",
  threejs: "3d-websites",
  "design-tool": "design-tools",
  photo: "photography",
  font: "typography",
  fonts: "typography",
  typeface: "typography",
  illustrations: "illustration",
  gradients: "gradient",
  patterns: "pattern",
  agencies: "agency",
  studios: "studio",
  portfolios: "portfolio",
  startups: "startup",
  blogs: "blog",
  audio: "music",
  podcast: "music",
  podcasts: "music",
  hotels: "travel",
  tourism: "travel",
  apparel: "fashion",
  clothing: "fashion",
  luxury: "fashion",
  beauty: "fashion",
};

const SOURCE_TIMEOUT_MS = 6_000;
const DETAIL_TIMEOUT_MS = 10_000;
const SEARCH_CACHE_TTL_MS = 15 * 60_000;
const DETAIL_CACHE_TTL_MS = 30 * 60_000;
const FIGMA_COOLDOWN_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 64;
const MULTI_IMAGE_MAX_BYTES = 180_000;
const GENERIC_HTML_MAX_BYTES = 512 * 1024;
const PLATFORM_HTML_MAX_BYTES = 1_500_000;
const DEFAULT_UA = "Mozilla/5.0 (compatible; design-tools/1.0)";
const HTML_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";

const PAYWALLED_HOSTS = ["mobbin.com", "mobbin.design"];
const SOCIAL_SHARE_HOSTS = new Set([
  "twitter.com",
  "x.com",
  "facebook.com",
  "instagram.com",
  "pinterest.com",
  "linkedin.com",
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "reddit.com",
  "t.me",
  "wa.me",
]);

// ---------------------------------------------------------------- small utils

const HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  rsquo: "\u2019",
  lsquo: "\u2018",
  rdquo: "\u201d",
  ldquo: "\u201c",
  hellip: "\u2026",
};

function decodeHtml(s) {
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== "#") return HTML_ENTITIES[e.toLowerCase()] ?? m;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

function stripTags(html) {
  return decodeHtml(String(html || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function clipText(s, n) {
  const str = String(s || "").trim();
  return str.length > n ? str.slice(0, n - 1).trimEnd() + "…" : str;
}

function parseTagAttrs(tag) {
  const out = {};
  for (const m of String(tag || "").matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeHtml(m[3] ?? m[4] ?? m[5] ?? "");
  }
  return out;
}

function resolveHttpUrl(raw, base) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:data|javascript|mailto|tel|blob):/i.test(trimmed)) return null;
  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function canonicalUrlKey(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${path}${u.search}`;
  } catch {
    return String(url || "").trim().toLowerCase();
  }
}

function hostOfUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isPaywalledHost(url) {
  const h = hostOfUrl(url);
  if (!h) return false;
  return PAYWALLED_HOSTS.some((p) => h === p || h.endsWith(`.${p}`));
}

/**
 * Parse an HTML srcset attribute without splitting commas inside Cloudflare / imagedelivery
 * transformation segments (e.g. `width=1024,fit=scale-down`).
 */
function parseSrcset(srcset, base) {
  if (!srcset || typeof srcset !== "string") return [];
  const raw = srcset.trim();
  if (!raw) return [];
  // Split on commas that start a new candidate (a URL scheme/root path or a whitespace-separated non-key=val token).
  const parts = raw.split(/,\s*(?=https?:\/\/|\/\/|\/)|,\s+(?=[^\s,=]+(?:\s|$))/);
  const out = [];
  for (const part of parts) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const url = resolveHttpUrl(tokens[0], base);
    if (!url) continue;
    const desc = tokens[1] || "";
    let score = 0;
    const wm = /^(\d+(?:\.\d+)?)w$/i.exec(desc);
    const xm = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
    if (wm) score = Number(wm[1]);
    else if (xm) score = Number(xm[1]) * 1000;
    else {
      const urlW = /(?:^|[/?,&_])(?:width|w)=(\d+)/i.exec(url);
      if (urlW) score = Number(urlW[1]);
    }
    out.push({ url, descriptor: desc, score });
  }
  return out;
}

/** String-aware balanced-brace JSON extractor starting at `{`. */
function extractBalancedJson(text, openBraceIdx) {
  if (openBraceIdx < 0 || text[openBraceIdx] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(openBraceIdx, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function extractRemixContext(html) {
  const s = String(html || "");
  const m = /window\.__remixContext\s*=\s*\{/.exec(s);
  if (!m) return null;
  const openIdx = s.indexOf("{", m.index);
  return extractBalancedJson(s, openIdx);
}

/** Extract outer HTML of balanced elements whose opening tag matches `openRe`. */
function extractMatchedBlocks(html, openRe) {
  const s = String(html || "");
  const blocks = [];
  const re = new RegExp(openRe.source, openRe.flags.includes("g") ? openRe.flags : openRe.flags + "g");
  let match;
  let lastEnd = 0;
  while ((match = re.exec(s))) {
    if (match.index < lastEnd) continue;
    const tagName = (match[1] || /^<([a-z0-9]+)/i.exec(match[0])?.[1] || "").toLowerCase();
    if (!tagName) continue;
    const start = match.index;
    const tagScan = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, "gi");
    tagScan.lastIndex = start;
    let depth = 0;
    let end = -1;
    let tm;
    while ((tm = tagScan.exec(s))) {
      const isClose = Boolean(tm[1]);
      const isSelfClose = !isClose && /\/\s*>$/.test(tm[0]);
      if (isSelfClose) continue;
      if (isClose) {
        depth--;
        if (depth === 0) {
          end = tagScan.lastIndex;
          break;
        }
      } else {
        depth++;
      }
    }
    if (end > start) {
      blocks.push(s.slice(start, end));
      lastEnd = end;
      re.lastIndex = end;
    }
  }
  return blocks;
}

/** Remove all balanced `<tagName ...>...</tagName>` blocks (optionally only when opening tag matches `pred`). */
function stripBalancedTag(html, tagName, pred = null) {
  const s = String(html || "");
  const openTagRe = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  const allTagRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, "gi");
  let out = "";
  let cursor = 0;
  let m;
  while ((m = openTagRe.exec(s))) {
    if (m.index < cursor) continue;
    if (pred && !pred(m[0])) continue;
    if (/\/\s*>$/.test(m[0])) {
      out += s.slice(cursor, m.index);
      cursor = openTagRe.lastIndex;
      continue;
    }
    allTagRe.lastIndex = m.index;
    let depth = 0;
    let end = -1;
    let tm;
    while ((tm = allTagRe.exec(s))) {
      const isClose = Boolean(tm[1]);
      const isSelfClose = !isClose && /\/\s*>$/.test(tm[0]);
      if (isSelfClose) continue;
      if (isClose) {
        depth--;
        if (depth === 0) {
          end = allTagRe.lastIndex;
          break;
        }
      } else {
        depth++;
      }
    }
    if (end > m.index) {
      out += s.slice(cursor, m.index);
      cursor = end;
      openTagRe.lastIndex = end;
    }
  }
  out += s.slice(cursor);
  return out;
}

// ---------------------------------------------------------------- noise filter

const NOISE_PATH_SEGMENT =
  /\/(avatars?|favicons?|badges?|emojis?|sprites?|loaders?|spinners?)\//i;
const NOISE_FILENAME =
  /(?:^|\/)(?:favicon|apple-touch-icon|thumb_user|user[_-]?avatar|profile[_-]?pic|gravatar|brand[_-]?logo|site[_-]?logo|wordmark|spinner|loader|placeholder|spacer|pixel|1x1)(?:[._/-]|$)/i;
const NOISE_EXACT_ASSET_NAME =
  /(?:^|\/)(?:logo|icon|avatar)(?:[_-](?!cloud|grid|group)[a-z0-9-]+)?\.(?:png|jpe?g|webp|gif|svg|ico)$/i;
const NON_IMAGE_MEDIA_EXT = /\.(?:mp4|webm|mov|m4v|avi|mkv|ogv|mp3|wav)(?:$|[?#])/i;
const NOISE_HOST_RE = /^(?:logo\.|logos\.|icons?\.|favicon\.|avatars?\.|api\.placid\.|placid\.|media\d*\.giphy\.|og\.railway\.)/i;
const NOISE_EXPLICIT_HOSTS = new Set([
  "logo.parsew.com",
  "logo.clearbit.com",
  "og-image.vercel.app",
  "og-image.vercel.sh",
  "placid.app",
  "api.placid.app",
  "media.giphy.com",
  "images.bannerbear.com",
]);
// Malformed concatenated hostnames from bad relative URL joins (e.g. jiro.buildlightspeed, site.comfoo)
const MALFORMED_HOST_RE = /\.(?:build|com|io|dev|org|net|app|design)[a-z]{3,}$/i;

/**
 * Filter generated text OG cards, favicons, avatars, logos, icons, non-image video/audio URLs,
 * and tiny related-site grid thumbnails so only real UI/web design imagery is returned.
 */
export function isNoiseImageUrl(url) {
  if (!url || typeof url !== "string") return true;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return true;
  }
  if (!/^https?:$/.test(u.protocol)) return true;
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  const pathAndQuery = `${path}${u.search}`;

  if (MALFORMED_HOST_RE.test(host)) return true;
  if (isGeneratedRepoCard(u.href)) return true;
  if (NOISE_EXPLICIT_HOSTS.has(host) || NOISE_HOST_RE.test(host)) return true;
  if (/^og-image\.vercel\./i.test(host) || /(?:^|\.)placid\.app$/i.test(host)) return true;

  // Generated text OG banners (/og?title=..., Next.js /opengraph-image, /og/component/..., /api/og)
  if (/\/(?:og|og-image)(?:\.[a-z]+)?(?:\/)?\?(?:[^#]*&)?(?:title|heading|text)=/i.test(pathAndQuery)) return true;
  if (/\/opengraph-image(?:\.[a-z]+)?(?:\?|$|\/)/i.test(pathAndQuery)) return true;
  if (/\/(?:images\/)?og\/(?:component|block|docs|post|blog)\b/i.test(path)) return true;
  if (/\/api\/og(?:\?|$|\/)/i.test(pathAndQuery)) return true;

  // Non-raster icons/favicons and video/audio media files
  if (/\.(?:ico|svg)(?:$|\?)/i.test(path)) return true;
  if (NON_IMAGE_MEDIA_EXT.test(path) || NON_IMAGE_MEDIA_EXT.test(pathAndQuery)) return true;

  // Awwwards user avatars / defaults (scoped to awwwards so Drupal /sites/default/files/ is not falsely dropped)
  if (/\/avatar\//i.test(path) || (host.includes("awwwards") && /\/default\//i.test(path))) return true;
  if (/thumb_user/i.test(pathAndQuery) || /gridCard/i.test(pathAndQuery)) return true;
  if (NOISE_PATH_SEGMENT.test(path)) return true;
  if (NOISE_FILENAME.test(path)) return true;
  if (/\/(?:logos?|icons?)\//i.test(path)) return true;
  if (NOISE_EXACT_ASSET_NAME.test(path)) return true;

  // Small related-site card thumbnails (e.g. Cloudflare imagedelivery `width=340,height=510`)
  const widthParam = /(?:^|[/,&?])(?:width|w)=(\d+)/i.exec(pathAndQuery);
  const heightParam = /(?:^|[/,&?])(?:height|h)=(\d+)/i.exec(pathAndQuery);
  if (widthParam) {
    const w = Number(widthParam[1]);
    const h = heightParam ? Number(heightParam[1]) : null;
    if (w > 0 && w <= 360 && !(h && h >= 600 && w >= 320)) return true;
    if (w > 0 && w < 400 && h && h <= 540) return true;
  }
  if (heightParam && !widthParam) {
    const h = Number(heightParam[1]);
    if (h > 0 && h <= 120) return true;
  }
  const dimMatch = /(?:^|[/_-])(\d{2,3})x(\d{2,3})(?:@\dx)?(?:[._/-]|$)/i.exec(path);
  if (dimMatch) {
    const w = Number(dimMatch[1]);
    const h = Number(dimMatch[2]);
    if (w > 0 && h > 0 && w <= 256 && h <= 256) return true;
  }

  return false;
}

// ---------------------------------------------------------------- Layers.to

function optimizeLayersImageUrl(url) {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (/^https:\/\/layers-r2\.com\/cdn-cgi\/image\//i.test(trimmed)) return trimmed;
  const m = /^https:\/\/layers-r2\.com\/(.+)$/i.exec(trimmed);
  if (m) return `https://layers-r2.com/cdn-cgi/image/width=1280,quality=85,format=jpeg/${m[1]}`;
  return resolveHttpUrl(trimmed);
}

function normalizeLayersTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const name = typeof t === "string" ? t : t?.tag?.name || t?.name || t?.slug || "";
    if (name && !out.includes(name)) out.push(String(name).trim());
  }
  return out;
}

function normalizeLayersPalette(palette) {
  const raw = Array.isArray(palette) ? palette : Array.isArray(palette?.colors) ? palette.colors : [];
  if (!raw.length) return [];
  const numericVals = raw
    .map((c) => (typeof c === "object" && c ? c.percentage ?? c.weight ?? c.ratio ?? c.area : null))
    .filter((v) => typeof v === "number" && Number.isFinite(v));
  const sum = numericVals.reduce((a, b) => a + b, 0);
  const isFraction = numericVals.length > 0 && sum > 0 && sum <= 1.05;

  const out = [];
  for (const c of raw) {
    let hex = typeof c === "string" ? c : c?.hex || c?.color || null;
    if (!hex || typeof hex !== "string") continue;
    hex = hex.trim();
    if (/^[0-9a-f]{3,8}$/i.test(hex)) hex = `#${hex}`;
    const rawPct = typeof c === "object" && c ? c.percentage ?? c.weight ?? c.ratio ?? c.area : null;
    const pct = typeof rawPct === "number" && Number.isFinite(rawPct) ? Math.round(isFraction ? rawPct * 100 : rawPct) : null;
    out.push({
      hex: hex.toLowerCase(),
      percentage: pct,
      label: pct !== null ? `${hex.toLowerCase()} (${pct}%)` : hex.toLowerCase(),
    });
  }
  return out;
}

/** Parse Layers.to search HTML (`window.__remixContext` -> `routes/search`). */
export function parseLayersSearch(html) {
  const ctx = extractRemixContext(html);
  const loaderData = ctx?.state?.loaderData;
  if (!loaderData || typeof loaderData !== "object") return [];
  const route = loaderData["routes/search"] || Object.entries(loaderData).find(([k]) => k.includes("search"))?.[1];
  const results = Array.isArray(route?.results) ? route.results : Array.isArray(route?.layers) ? route.layers : [];
  const out = [];
  const seen = new Set();

  for (const r of results) {
    if (!r || r.id == null) continue;
    const id = String(r.id).trim();
    if (!id || seen.has(id)) continue;
    const rawImageUrl = r.imageUrl || r.media?.[0]?.url || r.media?.[0]?.imageUrl || null;
    const imageUrl = optimizeLayersImageUrl(rawImageUrl);
    if (!imageUrl || imageUrlProblem(imageUrl) || isNoiseImageUrl(imageUrl)) continue;
    seen.add(id);

    const mediaCount = Number(r.mediaCount) || (Array.isArray(r.media) && r.media.length ? r.media.length : 1);
    const imageWidth = Number(r.imageWidth) || Number(r.media?.[0]?.width) || null;
    const imageHeight = Number(r.imageHeight) || Number(r.media?.[0]?.height) || null;
    const media_hint =
      mediaCount > 1
        ? `${mediaCount} slides`
        : imageWidth && imageHeight && imageHeight / imageWidth > 2.0
          ? `tall full-page (${imageWidth}x${imageHeight})`
          : "palette + full-res detail";

    out.push({
      ref: `layers:${id}`,
      source: "layers",
      id,
      title: String(r.title || r.name || "Untitled").trim(),
      url: `https://layers.to/layers/${encodeURIComponent(id)}`,
      imageUrl,
      rawImageUrl: resolveHttpUrl(rawImageUrl) || imageUrl,
      author: r.user?.username || r.user?.name || null,
      tags: normalizeLayersTags(r.tags),
      mediaCount,
      imageWidth,
      imageHeight,
      media_hint,
    });
  }
  return out;
}

/** Parse Layers.to detail HTML (`window.__remixContext` -> `routes/layers/$layerId`). */
export function parseLayersDetail(html) {
  const ctx = extractRemixContext(html);
  const loaderData = ctx?.state?.loaderData;
  if (!loaderData || typeof loaderData !== "object") return null;
  const route =
    loaderData["routes/layers/$layerId"] ||
    Object.entries(loaderData).find(([k]) => /^routes\/layers\//.test(k))?.[1];
  if (!route || typeof route !== "object") return null;
  const layer = route.layer || (route.id ? route : null);
  if (!layer) return null;

  const id = layer.id != null ? String(layer.id) : null;
  const title = String(layer.title || layer.name || "Untitled").trim();
  const description = layer.description ? stripTags(layer.description) || null : null;
  const author = layer.user?.username || layer.user?.name || null;
  const tags = normalizeLayersTags(layer.tags);
  const palette = normalizeLayersPalette(layer.palette);

  const rawMedia = Array.isArray(layer.media) ? layer.media : [];
  const imageMedia = rawMedia
    .filter((m) => m && (!m.type || String(m.type).toUpperCase() === "IMAGE") && (m.url || m.imageUrl || m.src))
    .map((m, idx) => ({ m, pos: Number.isFinite(Number(m.position)) ? Number(m.position) : idx, idx }))
    .sort((a, b) => a.pos - b.pos || a.idx - b.idx)
    .map(({ m }, i, arr) => {
      const rawUrl = resolveHttpUrl(m.url || m.imageUrl || m.src);
      const url = optimizeLayersImageUrl(rawUrl);
      const width = Number(m.width || m.imageWidth) || null;
      const height = Number(m.height || m.imageHeight) || null;
      return {
        rawUrl: rawUrl || url,
        url,
        width,
        height,
        label: m.caption || m.title || (arr.length > 1 ? `Slide ${i + 1}` : "Main design"),
      };
    })
    .filter((m) => m.url && !imageUrlProblem(m.url));

  if (!imageMedia.length && layer.imageUrl) {
    const rawUrl = resolveHttpUrl(layer.imageUrl);
    const url = optimizeLayersImageUrl(rawUrl);
    if (url && !imageUrlProblem(url)) {
      imageMedia.push({
        rawUrl: rawUrl || url,
        url,
        width: Number(layer.imageWidth) || null,
        height: Number(layer.imageHeight) || null,
        label: "Main design",
      });
    }
  }

  const seenImgs = new Set(imageMedia.map((m) => canonicalUrlKey(m.rawUrl || m.url)));
  const rawGroupLayers = Array.isArray(route.groupLayers)
    ? route.groupLayers
    : Array.isArray(layer.groupLayers)
      ? layer.groupLayers
      : Array.isArray(layer.group?.layers)
        ? layer.group.layers
        : [];
  const groupLayers = [];
  for (const gl of rawGroupLayers) {
    if (!gl || (id && String(gl.id) === id)) continue;
    const rawUrl = resolveHttpUrl(gl.imageUrl || gl.media?.[0]?.url || gl.media?.[0]?.imageUrl);
    const url = optimizeLayersImageUrl(rawUrl);
    if (!url || imageUrlProblem(url) || isNoiseImageUrl(url)) continue;
    const key = canonicalUrlKey(rawUrl || url);
    if (seenImgs.has(key)) continue;
    seenImgs.add(key);
    groupLayers.push({
      id: gl.id != null ? String(gl.id) : null,
      title: String(gl.title || gl.name || "Related shot").trim(),
      url: gl.id != null ? `https://layers.to/layers/${encodeURIComponent(String(gl.id))}` : null,
      imageUrl: url,
      rawImageUrl: rawUrl || url,
      width: Number(gl.imageWidth) || null,
      height: Number(gl.imageHeight) || null,
    });
  }

  const liveUrl = resolveHttpUrl(layer.link || layer.liveUrl || layer.websiteUrl || null);

  return {
    id,
    title,
    description,
    author,
    tags,
    palette,
    media: imageMedia,
    groupLayers,
    liveUrl,
  };
}

// ---------------------------------------------------------------- Awwwards

function awwwardsAssetKey(url) {
  const noQuery = String(url || "").split(/[?#]/)[0];
  const m = /assets\.awwwards\.com\/awards\/(?:media\/cache\/[^/]+\/)?(?:awards\/)?((?:submissions|element)\/.+)$/i.exec(noQuery);
  if (m) {
    return m[1].toLowerCase().replace(/(?:\.(?:png|jpe?g|webp|gif|avif))+$/i, "");
  }
  const m2 = /assets\.awwwards\.com\/awards\/(?:media\/cache\/[^/]+\/)?(.+)$/i.exec(noQuery);
  if (m2) {
    return m2[1].toLowerCase().replace(/(?:\.(?:png|jpe?g|webp|gif|avif))+$/i, "");
  }
  return canonicalUrlKey(url);
}

function awwwardsResolutionRank(url) {
  if (/\/awards\/(?:submissions|element)\//i.test(url) && !/\/media\/cache\//i.test(url)) return 100;
  if (/\/media\/cache\/optimize\//i.test(url)) return 95;
  if (/thumb_880_660/i.test(url)) return 80;
  const m = /thumb_(\d+)_(\d+)/i.exec(url);
  if (m) return Math.min(79, Math.round(Number(m[1]) / 12));
  return 50;
}

function isValidAwwwardsImage(url) {
  if (!url || !/assets\.awwwards\.com\//i.test(url)) return false;
  if (NON_IMAGE_MEDIA_EXT.test(url)) return false;
  if (/\/avatar\//i.test(url) || /\/default\//i.test(url) || /thumb_user/i.test(url)) return false;
  return !isNoiseImageUrl(url);
}

function pickBestAwwwardsImage(fragment) {
  const candidates = [];
  const considerImgTag = (attrs) => {
    for (const key of ["data-srcset", "srcset"]) {
      if (!attrs[key]) continue;
      for (const entry of parseSrcset(attrs[key], "https://www.awwwards.com/")) {
        if (isValidAwwwardsImage(entry.url)) candidates.push({ url: entry.url, rank: awwwardsResolutionRank(entry.url) + (entry.score > 1000 ? 10 : 0) });
      }
    }
    for (const key of ["data-src", "src"]) {
      const u = resolveHttpUrl(attrs[key], "https://www.awwwards.com/");
      if (isValidAwwwardsImage(u)) candidates.push({ url: u, rank: awwwardsResolutionRank(u) });
    }
  };
  for (const tagMatch of fragment.matchAll(/<img\b[^>]*>/gi)) {
    considerImgTag(parseTagAttrs(tagMatch[0]));
  }
  for (const pic of extractMatchedBlocks(fragment, /<(picture)\b[^>]*>/gi)) {
    for (const srcMatch of pic.matchAll(/<source\b[^>]*>/gi)) {
      const attrs = parseTagAttrs(srcMatch[0]);
      if (/^(?:video|audio)\//i.test(attrs.type || "")) continue;
      considerImgTag(attrs);
    }
  }
  for (const vidMatch of fragment.matchAll(/<video\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(vidMatch[0]);
    for (const key of ["data-poster", "poster"]) {
      const u = resolveHttpUrl(attrs[key], "https://www.awwwards.com/");
      if (isValidAwwwardsImage(u)) candidates.push({ url: u, rank: awwwardsResolutionRank(u) });
    }
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates[0]?.url || null;
}

/** Parse Awwwards search HTML (`https://www.awwwards.com/websites/?text=...`). */
export function parseAwwwardsSearch(html) {
  const s = String(html || "");
  const out = [];
  const seen = new Set();

  // Match elements carrying Stimulus `data-collectable-model-value=` or legacy `data-model=`;
  // if those are small inner controls (e.g. a button without an image or site link), fall back
  // to enclosing <li> cards containing the model attribute.
  const directBlocks = extractMatchedBlocks(
    s,
    /<([a-z0-9]+)\b[^>]*\bdata-(?:collectable-)?model(?:-value)?\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/gi,
  );
  const hasRichDirect = directBlocks.some((b) => /\/sites\/|<img\b|<video\b/i.test(b));
  const blocks = hasRichDirect
    ? directBlocks
    : extractMatchedBlocks(s, /<(li)\b[^>]*>/gi).filter((b) => /\bdata-(?:collectable-)?model(?:-value)?\s*=/i.test(b));

  for (const block of blocks) {
    const modelTag = /<[^>]*\bdata-(?:collectable-)?model(?:-value)?\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/i.exec(block)?.[0] || "";
    const attrs = parseTagAttrs(modelTag);
    const rawModel = attrs["data-collectable-model-value"] || attrs["data-model"] || null;
    let model = null;
    if (rawModel) {
      try {
        model = JSON.parse(rawModel);
      } catch {
        model = null;
      }
    }
    const hrefMatch = /href\s*=\s*["']((?:https?:\/\/(?:www\.)?awwwards\.com)?\/sites\/([^/"'?#]+))\/?["']/i.exec(block);
    const slugFromModel =
      (typeof model?.slug === "string" && model.slug.trim()) ||
      (typeof model?.url === "string" && /\/sites\/([^/"'?#]+)/i.exec(model.url)?.[1]) ||
      null;
    const slug = (slugFromModel || hrefMatch?.[2] || "").trim();
    if (!slug || seen.has(slug)) continue;

    let imageUrl = pickBestAwwwardsImage(block);
    if (!imageUrl && model?.images) {
      const raw = model.images.thumbnail || model.images.cover || model.image;
      if (typeof raw === "string") {
        const resolved = /^https?:\/\//i.test(raw)
          ? raw
          : `https://assets.awwwards.com/awards/media/cache/thumb_880_660/${raw.replace(/^\/+/, "")}`;
        if (isValidAwwwardsImage(resolved)) imageUrl = resolved;
      }
    }
    if (!imageUrl || imageUrlProblem(imageUrl)) continue;
    seen.add(slug);

    const title = String(
      model?.title ||
        model?.name ||
        stripTags(/<a\b[^>]*href\s*=\s*["'][^"']*\/sites\/[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1] || "") ||
        slug.replace(/-/g, " "),
    ).trim();

    const tags = (Array.isArray(model?.tags) ? model.tags : [])
      .map((t) => (typeof t === "string" ? t : t?.name || t?.title || t?.slug || ""))
      .filter(Boolean);

    const author =
      model?.user?.username ||
      model?.user?.name ||
      model?.users?.[0]?.username ||
      model?.users?.[0]?.name ||
      model?.author?.name ||
      model?.creators?.[0]?.name ||
      null;

    out.push({
      ref: `awwwards:${slug}`,
      source: "awwwards",
      slug,
      title,
      url: `https://www.awwwards.com/sites/${encodeURIComponent(slug)}`,
      imageUrl,
      author,
      tags,
      media_hint: "detail gallery + element screenshots",
    });
  }

  return out;
}

/** Parse Awwwards site detail HTML (`/sites/<slug>`). Never scrapes CSS colors. */
export function parseAwwwardsDetail(html, url = "https://www.awwwards.com/") {
  const s = String(html || "");
  const meta = headMeta(s, url);
  const h1 = stripTags(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(s)?.[1] || "");
  const rawTitle = h1 || (meta.title ? meta.title.replace(/\s*[-–|]\s*Awwwards.*$/i, "").trim() : "");
  const title = rawTitle || "Awwwards Site";

  // Extract tags from tag links / data-model
  const tags = [];
  const skipTags = new Set(["websites", "nominees", "winners", "elements", "directory", "academy", "jobs", "pro", "market", "collections", "sites of the day"]);
  for (const m of s.matchAll(/<a\b([^>]*href\s*=\s*["']\/websites\/([^/"'?#]+)\/?["'][^>]*)>([\s\S]*?)<\/a>/gi)) {
    const tagText = stripTags(m[3]);
    if (!tagText || tagText.length > 40 || skipTags.has(tagText.toLowerCase())) continue;
    if (!tags.includes(tagText)) tags.push(tagText);
    if (tags.length >= 12) break;
  }

  // Extract live external URL ("Visit Site")
  let liveUrl = null;
  for (const m of s.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseTagAttrs(`<a ${m[1]}>`);
    const href = resolveHttpUrl(attrs.href, url);
    if (!href) continue;
    const host = hostOfUrl(href);
    if (!host || host === "awwwards.com" || host.endsWith(".awwwards.com") || SOCIAL_SHARE_HOSTS.has(host)) continue;
    const text = stripTags(m[2]);
    const isVisit =
      /visit\s*(?:site|website)?/i.test(text) ||
      /visit/i.test(attrs["aria-label"] || "") ||
      /visit/i.test(attrs["data-type"] || "") ||
      /js-visit|visit-site|btn-visit/i.test(attrs.class || "");
    if (isVisit) {
      liveUrl = href;
      break;
    }
  }

  // Extract author/studio if present in JSON-LD or creator markup
  let author = null;
  const authorMatch = /class\s*=\s*["'][^"']*(?:box-user|avatar-name|by-user|creator)[^"']*["'][^>]*>[\s\S]{0,200}?<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(s);
  if (authorMatch) {
    const name = stripTags(authorMatch[1]);
    if (name && name.length <= 80) author = name;
  }

  // Collect cover (`awards/submissions/`) and detail (`awards/element/`) raster images;
  // strictly exclude /avatar/, /default/, thumb_user, and video/audio URLs.
  const byAsset = new Map(); // assetKey -> { url, kind, rank, alt }
  const consider = (rawUrl, alt = "") => {
    const u = resolveHttpUrl(rawUrl, url);
    if (!isValidAwwwardsImage(u)) return;
    const isSubmission = /\/awards\/(?:media\/cache\/[^/]+\/)?(?:awards\/)?submissions\//i.test(u);
    const isElement = /\/awards\/(?:media\/cache\/[^/]+\/)?(?:awards\/)?element\//i.test(u);
    if (!isSubmission && !isElement) return;
    const kind = isElement ? "element" : "submission";
    const key = awwwardsAssetKey(u);
    const rank = awwwardsResolutionRank(u);
    const prev = byAsset.get(key);
    if (!prev || rank > prev.rank) {
      byAsset.set(key, { url: u, kind, rank, alt: (alt || prev?.alt || "").trim() });
    } else if (!prev.alt && alt.trim()) {
      prev.alt = alt.trim();
    }
  };

  const considerImageAttrs = (attrs) => {
    const alt = attrs.alt || attrs["aria-label"] || attrs.title || "";
    for (const k of ["data-srcset", "srcset"]) {
      if (!attrs[k]) continue;
      for (const entry of parseSrcset(attrs[k], url)) consider(entry.url, alt);
    }
    for (const k of ["data-src", "src"]) {
      if (attrs[k]) consider(attrs[k], alt);
    }
  };

  // Scope to primary content (strip nav/footer/aside & related/similar sections so other sites' thumbnails never leak in).
  let primaryHtml = s;
  for (const tag of ["nav", "footer", "aside"]) primaryHtml = stripBalancedTag(primaryHtml, tag);
  primaryHtml = stripRelatedSections(primaryHtml);

  for (const tagMatch of primaryHtml.matchAll(/<img\b[^>]*>/gi)) {
    considerImageAttrs(parseTagAttrs(tagMatch[0]));
  }
  for (const pic of extractMatchedBlocks(primaryHtml, /<(picture)\b[^>]*>/gi)) {
    for (const srcMatch of pic.matchAll(/<source\b[^>]*>/gi)) {
      const attrs = parseTagAttrs(srcMatch[0]);
      if (/^(?:video|audio)\//i.test(attrs.type || "")) continue;
      considerImageAttrs(attrs);
    }
  }
  for (const vidMatch of primaryHtml.matchAll(/<video\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(vidMatch[0]);
    const alt = attrs["aria-label"] || attrs.title || "";
    for (const k of ["data-poster", "poster"]) {
      if (attrs[k]) consider(attrs[k], alt);
    }
  }
  if (meta.image) consider(meta.image, "");

  const submissions = [];
  const elements = [];
  for (const item of byAsset.values()) {
    if (item.kind === "submission") submissions.push(item);
    else elements.push(item);
  }

  // Keep only the primary submission cover (avoiding stray nominee cards) followed by the inspected site's UI elements
  const images = [
    ...submissions.slice(0, 2).map((item, idx) => ({
      url: item.url,
      kind: "submission",
      label: idx === 0 ? "Cover screenshot" : `Submission view ${idx + 1}`,
    })),
    ...elements.map((item, idx) => ({
      url: item.url,
      kind: "element",
      label: item.alt && item.alt.length > 2 && item.alt.length <= 80 ? item.alt : `Element screenshot ${idx + 1}`,
    })),
  ];

  return {
    title,
    description: meta.description || null,
    author,
    tags,
    liveUrl,
    palette: [], // Intentionally never scrape Awwwards CSS colors
    images,
  };
}

// ---------------------------------------------------------------- One Page Love

function normalizeOplImageUrl(url, width) {
  if (!url || typeof url !== "string") return null;
  const u = resolveHttpUrl(url, "https://onepagelove.com/");
  if (!u) return null;
  const cdn = /^https:\/\/assets\.onepagelove\.com\/cdn-cgi\/image\/[^/]+\/(.+)$/i.exec(u);
  if (cdn) return `https://assets.onepagelove.com/cdn-cgi/image/width=${width},fit=scale-down,format=jpg,quality=85/${cdn[1]}`;
  const raw = /^https:\/\/assets\.onepagelove\.com\/(wp-content\/.+)$/i.exec(u);
  if (raw) return `https://assets.onepagelove.com/cdn-cgi/image/width=${width},fit=scale-down,format=jpg,quality=85/${raw[1]}`;
  return u;
}

function oplAssetKey(url) {
  const m = /assets\.onepagelove\.com\/(?:cdn-cgi\/image\/[^/]+\/)?(.+?)(?:\?|$)/i.exec(url);
  return m ? m[1].toLowerCase() : canonicalUrlKey(url);
}

function oplWidthOf(url) {
  const m = /width=(\d+)/i.exec(url);
  return m ? Number(m[1]) : 0;
}

const OPL_SKIP_SLUGS = new Set(["tag", "inspiration", "templates", "blog", "go", "about", "submit", "search", "category", "author", "page"]);

/** Parse One Page Love search HTML (`https://onepagelove.com/?s=...`). */
export function parseOnePageLoveSearch(html) {
  const s = String(html || "");
  const out = [];
  const seen = new Set();

  const hasThumbInsp = /class\s*=\s*["'][^"']*\bthumb-inspiration\b/i.test(s);
  const blockRe = hasThumbInsp
    ? /<(div|article|li)\b[^>]*class\s*=\s*["'][^"']*\bthumb-inspiration\b[^"']*["'][^>]*>/gi
    : /<(div|article|li)\b[^>]*class\s*=\s*["'][^"']*\bthumb-wrap\b[^"']*["'][^>]*>/gi;
  const blocks = extractMatchedBlocks(s, blockRe);

  for (const block of blocks) {
    // Find detail link in <h2><a href="...">Title</a></h2> (or fallback <h3> / primary link)
    let title = "";
    let detailUrl = null;
    const hMatch = /<h[23]\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>[\s\S]*?<\/h[23]>/i.exec(block);
    if (hMatch) {
      const aAttrs = parseTagAttrs(`<a ${hMatch[1]}>`);
      detailUrl = resolveHttpUrl(aAttrs.href, "https://onepagelove.com/");
      title = stripTags(hMatch[2]);
    }
    if (!detailUrl) {
      for (const aMatch of block.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
        const aAttrs = parseTagAttrs(`<a ${aMatch[1]}>`);
        const href = resolveHttpUrl(aAttrs.href, "https://onepagelove.com/");
        if (!href) continue;
        const u = new URL(href);
        if (u.hostname.replace(/^www\./, "") !== "onepagelove.com") continue;
        const segs = u.pathname.split("/").filter(Boolean);
        if (segs.length === 1 && !OPL_SKIP_SLUGS.has(segs[0].toLowerCase())) {
          detailUrl = href;
          title = title || stripTags(aMatch[2]) || aAttrs.title || "";
          break;
        }
      }
    }
    if (!detailUrl) continue;

    const u = new URL(detailUrl);
    if (u.hostname.replace(/^www\./, "") !== "onepagelove.com") continue;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length !== 1 || OPL_SKIP_SLUGS.has(segs[0].toLowerCase())) continue;
    const slug = segs[0];
    if (seen.has(slug)) continue;

    // Collect assets.onepagelove.com images; prefer width=840, then width=420
    const imgCandidates = [];
    for (const tagMatch of block.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
      const attrs = parseTagAttrs(tagMatch[0]);
      for (const k of ["data-srcset", "srcset"]) {
        if (!attrs[k]) continue;
        for (const entry of parseSrcset(attrs[k], "https://onepagelove.com/")) {
          if (/assets\.onepagelove\.com\//i.test(entry.url) && !isNoiseImageUrl(entry.url)) {
            imgCandidates.push(entry.url);
          }
        }
      }
      for (const k of ["data-src", "src"]) {
        const img = resolveHttpUrl(attrs[k], "https://onepagelove.com/");
        if (img && /assets\.onepagelove\.com\//i.test(img) && !isNoiseImageUrl(img)) {
          imgCandidates.push(img);
        }
      }
    }
    if (!imgCandidates.length) continue;

    imgCandidates.sort((a, b) => {
      const score = (x) => {
        const w = oplWidthOf(x);
        if (w === 840) return 100;
        if (w >= 600 && w <= 1280) return 90;
        if (w === 420) return 80;
        return w > 0 ? Math.min(79, w / 20) : 70;
      };
      return score(b) - score(a);
    });
    const imageUrl = imgCandidates[0];
    if (imageUrlProblem(imageUrl)) continue;
    seen.add(slug);

    // Optional live site URL inside card
    let liveUrl = null;
    for (const aMatch of block.matchAll(/<a\b([^>]*)>/gi)) {
      const aAttrs = parseTagAttrs(`<a ${aMatch[1]}>`);
      const href = resolveHttpUrl(aAttrs.href, "https://onepagelove.com/");
      if (!href) continue;
      const h = hostOfUrl(href);
      if (h && h !== "onepagelove.com" && !h.endsWith(".onepagelove.com") && !SOCIAL_SHARE_HOSTS.has(h)) {
        liveUrl = href;
        break;
      }
    }

    out.push({
      ref: `onepagelove:${slug}`,
      source: "onepagelove",
      slug,
      title: title || slug.replace(/-/g, " "),
      url: `https://onepagelove.com/${encodeURIComponent(slug)}`,
      liveUrl,
      imageUrl,
      author: null,
      tags: [],
      media_hint: "full-page desktop + mobile",
    });
  }

  return out;
}

/** Parse One Page Love detail HTML (`https://onepagelove.com/<slug>`). */
export function parseOnePageLoveDetail(html) {
  const s = String(html || "");
  const meta = headMeta(s, "https://onepagelove.com/");
  const h1 = stripTags(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(s)?.[1] || "");
  const title = h1 || (meta.title ? meta.title.replace(/\s*[-–|]\s*One Page Love.*$/i, "").trim() : "One Page Love Site");

  // Tags
  const tags = [];
  for (const m of s.matchAll(/<a\b[^>]*href\s*=\s*["']https?:\/\/(?:www\.)?onepagelove\.com\/(?:tag|inspiration)\/([^/"'?#]+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = stripTags(m[2]);
    if (t && t.length <= 40 && !tags.includes(t)) tags.push(t);
    if (tags.length >= 10) break;
  }

  // Live URL
  let liveUrl = null;
  for (const m of s.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseTagAttrs(`<a ${m[1]}>`);
    const href = resolveHttpUrl(attrs.href, "https://onepagelove.com/");
    if (!href) continue;
    const h = hostOfUrl(href);
    if (!h || h === "onepagelove.com" || h.endsWith(".onepagelove.com") || SOCIAL_SHARE_HOSTS.has(h)) continue;
    const text = stripTags(m[2]);
    if (/launch|visit|live|demo|website/i.test(text) || /launch|visit|demo/i.test(attrs.class || "") || /launch|visit/i.test(attrs.title || "")) {
      liveUrl = href;
      break;
    }
  }

  // Scope to primary content (strip nav/footer/aside & related sections so "Similar One Pagers" never leak in).
  let oplPrimary = s;
  for (const tag of ["nav", "footer", "aside"]) oplPrimary = stripBalancedTag(oplPrimary, tag);
  oplPrimary = stripRelatedSections(oplPrimary);

  // Extract assets.onepagelove.com URLs
  const rawUrls = [];
  const collect = (u) => {
    const resolved = resolveHttpUrl(u, "https://onepagelove.com/");
    if (resolved && /assets\.onepagelove\.com\//i.test(resolved) && !isNoiseImageUrl(resolved)) {
      rawUrls.push(resolved);
    }
  };
  for (const tagMatch of oplPrimary.matchAll(/<(?:img|source|a)\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(tagMatch[0]);
    for (const k of ["data-srcset", "srcset"]) {
      if (attrs[k]) for (const entry of parseSrcset(attrs[k], "https://onepagelove.com/")) collect(entry.url);
    }
    for (const k of ["data-src", "src", "href"]) {
      if (attrs[k]) collect(attrs[k]);
    }
  }

  let desktopRaw = null;
  let mobileRaw = null;
  const fallbackShots = [];
  const seenKeys = new Set();

  for (const u of rawUrls) {
    const key = oplAssetKey(u);
    if (/opl-master-/i.test(key)) {
      if (!desktopRaw) {
        desktopRaw = u;
        seenKeys.add(key);
      }
      continue;
    }
    if (/opl-screenshot-.*-mobile/i.test(key) || /-mobile\.(?:jpg|jpeg|png|webp)$/i.test(key)) {
      if (!mobileRaw) {
        mobileRaw = u;
        seenKeys.add(key);
      }
      continue;
    }
    if (/opl-screenshot-/i.test(key) && !seenKeys.has(key)) {
      seenKeys.add(key);
      fallbackShots.push(u);
    }
  }

  if (!desktopRaw && fallbackShots.length) {
    desktopRaw = fallbackShots.shift();
  }

  const desktopImage = desktopRaw ? normalizeOplImageUrl(desktopRaw, 1280) : null;
  const mobileImage = mobileRaw ? normalizeOplImageUrl(mobileRaw, 560) : null;

  const images = [];
  if (desktopImage) {
    images.push({
      url: desktopImage,
      rawUrl: desktopImage,
      label: "Desktop full-page",
      role: "desktop",
    });
  }
  if (mobileImage) {
    images.push({
      url: mobileImage,
      rawUrl: mobileImage,
      label: "Mobile view",
      role: "mobile",
    });
  }
  for (const extra of fallbackShots.slice(0, 2)) {
    const normExtra = normalizeOplImageUrl(extra, 1280);
    images.push({
      url: normExtra,
      rawUrl: normExtra,
      label: "Additional screenshot",
      role: "extra",
    });
  }

  return {
    title,
    description: meta.description || null,
    liveUrl,
    tags,
    desktopImage,
    desktopRawUrl: desktopRaw,
    mobileImage,
    mobileRawUrl: mobileRaw,
    images,
  };
}

// ---------------------------------------------------------------- Lapa.ninja

const MULTI_WORD_SLUGS = [...new Set([...LAPA_CATEGORIES.filter((c) => c.includes("-")), ...Object.keys(LAPA_ALIASES).filter((k) => k.includes("-"))])].sort(
  (a, b) => b.length - a.length,
);

/** Match a free-text query to a verified Lapa.ninja category slug, or null if none matches. */
export function matchLapaCategory(query) {
  const raw = String(query || "").toLowerCase().trim();
  if (!raw) return null;

  // Normalize query to space-separated tokens and hyphenated form
  const cleaned = raw.replace(/[^a-z0-9-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const hyphenated = cleaned.replace(/\s+/g, "-");

  // 1. Exact full-query match against categories or aliases
  if (LAPA_CATEGORY_SET.has(hyphenated)) return hyphenated;
  if (Object.hasOwn(LAPA_ALIASES, hyphenated)) return LAPA_ALIASES[hyphenated];

  const paddedSpaces = ` ${cleaned.replace(/-/g, " ")} `;
  const paddedHyphens = ` ${cleaned} `;

  // Collect candidate matches with priority: specific > generic, multi-word > single-word, exact slug > alias
  const matches = [];
  const addMatch = (slug, specificity, kindScore) => {
    if (!LAPA_CATEGORY_SET.has(slug)) return;
    const genericPenalty = LAPA_GENERIC.has(slug) ? 0 : 100;
    matches.push({ slug, score: genericPenalty + specificity + kindScore });
  };

  // 2. Multi-word slugs and aliases (phrase boundary match)
  for (const phrase of MULTI_WORD_SLUGS) {
    const asSpaces = phrase.replace(/-/g, " ");
    if (paddedSpaces.includes(` ${asSpaces} `) || paddedHyphens.includes(` ${phrase} `)) {
      const target = LAPA_CATEGORY_SET.has(phrase) ? phrase : LAPA_ALIASES[phrase];
      addMatch(target, 40 + phrase.length, LAPA_CATEGORY_SET.has(phrase) ? 10 : 5);
    }
  }

  // 3. Individual tokens (split hyphens too so "ai-powered" / "fintech-app" match!)
  const tokens = cleaned.split(/[\s-]+/).filter(Boolean);
  for (const tok of tokens) {
    if (LAPA_CATEGORY_SET.has(tok)) {
      addMatch(tok, 20, 10);
    } else if (Object.hasOwn(LAPA_ALIASES, tok)) {
      addMatch(LAPA_ALIASES[tok], 20, 5);
    }
  }

  if (!matches.length) return null;
  matches.sort((a, b) => b.score - a.score);
  return matches[0].slug;
}

function extractJsonLdScripts(html) {
  const out = [];
  for (const m of String(html || "").matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      out.push(parsed);
    } catch {
      /* skip invalid JSON-LD */
    }
  }
  return out;
}

function findItemListElements(jsonLdNodes) {
  const items = [];
  const visited = new Set();
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 12 || visited.has(node)) return;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const x of node) visit(x, depth + 1);
      return;
    }
    const type = node["@type"];
    const isItemList = type === "ItemList" || (Array.isArray(type) && type.includes("ItemList"));
    if (isItemList && Array.isArray(node.itemListElement)) {
      for (const el of node.itemListElement) {
        const inner = el?.item && typeof el.item === "object" ? el.item : el;
        const url = inner?.url || el?.url || inner?.["@id"] || null;
        const name = inner?.name || el?.name || null;
        if (url) items.push({ url: String(url), name: name ? String(name) : null });
      }
    }
    if (node["@graph"]) visit(node["@graph"], depth + 1);
    if (node.mainEntity) visit(node.mainEntity, depth + 1);
    if (node.hasPart) visit(node.hasPart, depth + 1);
    if (node.mainEntityOfPage) visit(node.mainEntityOfPage, depth + 1);
  };
  visit(jsonLdNodes, 0);
  return items;
}

/** Parse Lapa.ninja category HTML (`https://www.lapa.ninja/category/<slug>/`). */
export function parseLapaCategory(html, category = "") {
  const s = String(html || "");
  const jsonLd = extractJsonLdScripts(s);
  const listItems = findItemListElements(jsonLd);
  if (!listItems.length) return [];

  // Index every cdn.lapa.ninja/assets/images/... URL found in the HTML by normalized slug
  // Priority: 2x-thumb (30+) > 1x-thumb (25+) > 2x-full (10) > 1x-full (5)
  const imageBySlug = new Map();
  const lapaImgScore = (url) => {
    const m = /^https:\/\/cdn\.lapa\.ninja\/assets\/images\/(2x|1x)\/([^/"'?#]+?)\.(png|jpe?g|webp)$/i.exec(url);
    if (!m) return null;
    const scale = m[1].toLowerCase();
    const base = m[2].toLowerCase();
    const thumbMatch = /-thumb(\d*)$/i.exec(base);
    const isThumb = Boolean(thumbMatch);
    const slugKey = isThumb ? base.slice(0, -thumbMatch[0].length) : base;
    const thumbTie = isThumb ? (thumbMatch[1] === "" ? 2 : thumbMatch[1] === "1" ? 1 : 0) : 0;
    const rank = (isThumb ? 20 + thumbTie : 0) + (scale === "2x" ? 10 : 5);
    return { slugKey, rank };
  };
  const considerImg = (url) => {
    const info = lapaImgScore(url);
    if (!info) return;
    const prev = imageBySlug.get(info.slugKey);
    if (!prev || info.rank > prev.rank) imageBySlug.set(info.slugKey, { url, rank: info.rank });
  };

  for (const m of s.matchAll(/https:\/\/cdn\.lapa\.ninja\/assets\/images\/(?:2x|1x)\/[^\s"'<>]+/gi)) {
    considerImg(m[0]);
  }

  // Also index card containers (e.g. `<div class="group">...<img ...><a href="/post/<slug>/">`)
  // so posts whose CDN image filename differs from the post slug still pair with their exact 2x thumbnail.
  const cardImageBySlug = new Map();
  for (const card of extractMatchedBlocks(s, /<(div|article|li)\b[^>]*class\s*=\s*["'][^"']*\bgroup\b[^"']*["'][^>]*>/gi)) {
    const postMatch = /href\s*=\s*["'](?:https?:\/\/(?:www\.)?lapa\.ninja)?\/post\/([^/"'?#]+)\/?["']/i.exec(card);
    if (!postMatch) continue;
    const cardSlug = postMatch[1].toLowerCase();
    for (const im of card.matchAll(/https:\/\/cdn\.lapa\.ninja\/assets\/images\/(?:2x|1x)\/[^\s"'<>]+/gi)) {
      const info = lapaImgScore(im[0]);
      if (!info) continue;
      const prev = cardImageBySlug.get(cardSlug);
      if (!prev || info.rank > prev.rank) cardImageBySlug.set(cardSlug, { url: im[0], rank: info.rank });
    }
  }

  const out = [];
  const seen = new Set();

  for (const entry of listItems) {
    const slugMatch = /\/post\/([^/"'?#]+)\/?/i.exec(entry.url);
    if (!slugMatch) continue;
    const slug = slugMatch[1];
    const slugLower = slug.toLowerCase();
    if (seen.has(slugLower)) continue;

    let imageUrl =
      cardImageBySlug.get(slugLower)?.url ||
      imageBySlug.get(slugLower)?.url ||
      imageBySlug.get(slugLower.replace(/-\d+$/, ""))?.url ||
      null;
    if (!imageUrl) {
      // Fallback: check if an <img> sits inside an anchor linking to /post/<slug>/
      const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const linkImgRe = new RegExp(`href\\s*=\\s*["'][^"']*\\/post\\/${escapedSlug}\\/?["'][^>]*>[\\s\\S]{0,600}?(https:\\/\\/cdn\\.lapa\\.ninja\\/assets\\/images\\/(?:2x|1x)\\/[^\\s"'<>]+)`, "i");
      const lm = linkImgRe.exec(s);
      if (lm && !isNoiseImageUrl(lm[1])) imageUrl = lm[1];
    }
    if (!imageUrl || imageUrlProblem(imageUrl) || isNoiseImageUrl(imageUrl)) continue;
    seen.add(slugLower);

    out.push({
      ref: `lapa:${slug}`,
      source: "lapa",
      slug,
      title: (entry.name || slug.replace(/-/g, " ")).trim(),
      url: `https://www.lapa.ninja/post/${encodeURIComponent(slug)}/`,
      imageUrl,
      author: null,
      tags: category ? [category] : [],
      media_hint: "full-page screenshot (sliceable)",
    });
  }

  return out;
}

/** Parse Lapa.ninja detail HTML (`https://www.lapa.ninja/post/<slug>/`). */
export function parseLapaDetail(html) {
  const s = String(html || "");
  const meta = headMeta(s, "https://www.lapa.ninja/");
  const h1 = stripTags(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(s)?.[1] || "");
  const title =
    h1 ||
    (meta.title
      ? meta.title.replace(/\s*[-–|]\s*Lapa(?:\s+Ninja)?.*$/i, "").replace(/\s+Landing Page Design$/i, "").trim()
      : "Lapa.ninja Site");

  // Detect post slug from canonical/og:url if present
  const canonMatch =
    /<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["'][^"']*\/post\/([^/"'?#]+)/i.exec(s) ||
    /<meta\b[^>]*property\s*=\s*["']og:url["'][^>]*content\s*=\s*["'][^"']*\/post\/([^/"'?#]+)/i.exec(s);
  const postSlug = canonMatch ? canonMatch[1].toLowerCase() : null;

  // Scope main content so related posts in footer/sidebar don't pollute images or tags
  const mainBlocks = extractMatchedBlocks(s, /<(main|article)\b[^>]*>/gi);
  let scope = mainBlocks[0] || s;
  scope = stripBalancedTag(scope, "nav");
  scope = stripBalancedTag(scope, "footer");
  scope = stripBalancedTag(scope, "aside");
  scope = stripRelatedSections(scope);

  // Tags from /category/<slug>/ links inside scope
  const tags = [];
  for (const m of scope.matchAll(/<a\b[^>]*href\s*=\s*["'](?:https?:\/\/(?:www\.)?lapa\.ninja)?\/category\/([^/"'?#]+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const cat = m[1].toLowerCase();
    if (!tags.includes(cat)) tags.push(cat);
    if (tags.length >= 10) break;
  }

  // Live website URL
  let liveUrl = null;
  for (const m of scope.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseTagAttrs(`<a ${m[1]}>`);
    const href = resolveHttpUrl(attrs.href, "https://www.lapa.ninja/");
    if (!href) continue;
    const h = hostOfUrl(href);
    if (!h || h === "lapa.ninja" || h.endsWith(".lapa.ninja") || SOCIAL_SHARE_HOSTS.has(h)) continue;
    const text = stripTags(m[2]);
    if (/visit|live|website|preview|open/i.test(text) || /visit|live|external/i.test(attrs.class || "") || /nofollow/i.test(attrs.rel || "")) {
      liveUrl = href;
      break;
    }
  }

  // Collect cdn.lapa.ninja/assets/images/... inside main scope
  const found = [];
  const seenUrl = new Set();
  for (const m of scope.matchAll(/https:\/\/cdn\.lapa\.ninja\/assets\/images\/(1x|2x)\/([^/"'?#\s<>]+)\.(png|jpe?g|webp)/gi)) {
    const url = m[0];
    if (seenUrl.has(url) || isNoiseImageUrl(url)) continue;
    seenUrl.add(url);
    found.push({ url, scale: m[1].toLowerCase(), base: m[2].toLowerCase() });
  }

  // Identify primary full-page screenshot (non-thumb, matching postSlug if known, preferring 1x or 2x full-page)
  const nonThumbs = found.filter((f) => !/-thumb\d*$/i.test(f.base) && ((postSlug && f.base === postSlug) || !/-\d+$/.test(f.base)));
  let fullEntry =
    (postSlug && nonThumbs.find((f) => f.base === postSlug && f.scale === "1x")) ||
    (postSlug && nonThumbs.find((f) => f.base === postSlug)) ||
    nonThumbs.find((f) => f.scale === "1x") ||
    nonThumbs[0] ||
    null;

  // Fallback to primary thumb if no full non-thumb image found
  if (!fullEntry) {
    const postThumbRe = postSlug ? new RegExp(`^${postSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-thumb\\d*$`, "i") : null;
    fullEntry =
      (postThumbRe && found.find((f) => postThumbRe.test(f.base))) ||
      found[0] ||
      null;
  }

  const fullImage = fullEntry?.url || null;
  const primaryBase = postSlug || (fullEntry ? fullEntry.base.replace(/-thumb\d*$/i, "") : null);

  // Extra section thumbs belonging to the same page (e.g. `<slug>-1-thumb.png`, `<slug>-2-thumb.png`)
  const extraImages = [];
  const seenExtraBase = new Set();
  const primaryThumbRe = primaryBase ? new RegExp(`^${primaryBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-thumb\\d*$`, "i") : null;
  for (const f of found) {
    if (f.url === fullImage) continue;
    if (primaryBase && (f.base === primaryBase || primaryThumbRe.test(f.base))) continue;
    const isNumberedSection = primaryBase
      ? new RegExp(`^${primaryBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d+(?:-thumb\\d*)?$`, "i").test(f.base)
      : /-\d+(?:-thumb\d*)?$/i.test(f.base);
    if (!isNumberedSection) continue;
    const sectionKey = f.base.replace(/-thumb\d*$/i, "");
    if (seenExtraBase.has(sectionKey)) continue;
    seenExtraBase.add(sectionKey);
    extraImages.push(f.url);
  }

  const images = [];
  if (fullImage) {
    images.push({ url: fullImage, label: "Full-page screenshot", role: "full" });
  }
  extraImages.forEach((u, i) => {
    images.push({ url: u, label: `Section ${i + 1}`, role: "section" });
  });

  return {
    title,
    description: meta.description || null,
    liveUrl,
    tags,
    fullImage,
    extraImages,
    images,
  };
}

// ---------------------------------------------------------------- Figma Community

/** Parse Figma Community search JSON (`/api/search/community_resources`). */
export function parseFigmaSearch(json) {
  const results = Array.isArray(json?.meta?.results) ? json.meta.results : Array.isArray(json?.results) ? json.results : [];
  const out = [];
  const seen = new Set();

  for (const entry of results) {
    const m = entry?.model || entry;
    if (!m || m.id == null) continue;
    const id = String(m.id).trim();
    if (!id || seen.has(id)) continue;

    // Resolve latest version metadata
    let ver = null;
    if (m.versions && typeof m.versions === "object") {
      if (Array.isArray(m.versions)) {
        ver = [...m.versions].sort((a, b) => String(b?.created_at || "").localeCompare(String(a?.created_at || "")))[0] || null;
      } else {
        ver =
          (m.current_hub_file_version_id && m.versions[m.current_hub_file_version_id]) ||
          Object.values(m.versions).sort((a, b) => String(b?.created_at || "").localeCompare(String(a?.created_at || "")))[0] ||
          null;
      }
    }

    const thumb800 = m.resized_thumbnail_urls?.["800"] || m.resized_thumbnail_urls?.[800] || null;
    const fullThumb = m.thumbnail_url || null;
    const imageUrl = resolveHttpUrl(thumb800 || fullThumb);
    const fullImageUrl = resolveHttpUrl(fullThumb || thumb800);
    if (!imageUrl || imageUrlProblem(imageUrl)) continue;
    seen.add(id);

    const title = String(ver?.name || m.name || "Untitled Figma File").trim();
    const rawDesc = ver?.description || m.description || "";
    const description = rawDesc ? stripTags(rawDesc) || null : null;
    const author = m.creator?.handle || m.publisher?.handle || m.creator?.name || m.publisher?.name || null;
    const tags = (Array.isArray(m.tags) ? m.tags : [])
      .map((t) => (typeof t === "string" ? t : t?.text || t?.name || ""))
      .filter(Boolean);

    out.push({
      ref: `figma:${id}`,
      source: "figma",
      id,
      title,
      description,
      url: `https://www.figma.com/community/file/${encodeURIComponent(id)}`,
      imageUrl,
      fullImageUrl: fullImageUrl || imageUrl,
      author,
      like_count: Number(m.like_count) || 0,
      duplicate_count: Number(m.duplicate_count) || 0,
      version: ver?.version || (ver?.id != null ? String(ver.id) : null),
      tags,
      media_hint: "Figma Community file (cover + metadata)",
    });
  }

  return out;
}

// ---------------------------------------------------------------- Brave Image Search Bridge

/** Parse Brave Image Search API JSON (`/res/v1/images/search`), optionally filtered by site prefix. */
export function parseBraveImageResults(json, siteFilter = "") {
  const results = Array.isArray(json?.results) ? json.results : [];
  const normFilter = String(siteFilter || "")
    .replace(/^site:/i, "")
    .trim()
    .toLowerCase();
  const out = [];
  const seen = new Set();

  for (const r of results) {
    if (!r) continue;
    const pageUrl = resolveHttpUrl(r.url);
    if (!pageUrl || imageUrlProblem(pageUrl) || isPaywalledHost(pageUrl)) continue;
    if (normFilter) {
      const hostPath = canonicalUrlKey(pageUrl).toLowerCase();
      if (!hostPath.includes(normFilter)) continue;
    }
    const imageUrl = resolveHttpUrl(r.thumbnail?.src || r.properties?.url);
    if (!imageUrl || imageUrlProblem(imageUrl) || isPaywalledHost(imageUrl) || isNoiseImageUrl(imageUrl)) continue;
    const key = canonicalUrlKey(pageUrl);
    if (seen.has(key)) continue;
    seen.add(key);

    const figmaMatch = /figma\.com\/community\/file\/(\d+)/i.exec(pageUrl);
    const isDribbble = /dribbble\.com\/shots\//i.test(pageUrl);
    let source = "web";
    let ref = `url:${pageUrl}`;
    let media_hint = "Image search result (via Brave)";
    if (figmaMatch) {
      source = "figma";
      ref = `figma:${figmaMatch[1]}`;
      media_hint = "Figma Community file (via Brave)";
    } else if (isDribbble) {
      source = "dribbble";
      ref = `url:${pageUrl}`;
      media_hint = "Dribbble shot (via Brave)";
    } else if (normFilter.includes("dribbble")) {
      source = "dribbble";
      media_hint = "Dribbble shot (via Brave)";
    } else if (normFilter.includes("figma")) {
      source = "figma";
      media_hint = "Figma Community file (via Brave)";
    }

    out.push({
      ref,
      source,
      id: figmaMatch?.[1] || null,
      title: String(r.title || pageUrl).trim(),
      url: pageUrl,
      imageUrl,
      fullImageUrl: resolveHttpUrl(r.properties?.url) || imageUrl,
      author: null,
      tags: [],
      media_hint,
    });
  }

  return out;
}

// ---------------------------------------------------------------- Generic Detail Page Images

const RELATED_ATTR_RE =
  /\b(?:related[-_ ]?(?:posts?|sites?|websites?|designs?|items?|section|grid)?|similar[-_ ]?(?:posts?|sites?|websites?|designs?|one[-_ ]?pagers?)?|more[-_ ]?(?:websites?|sites?|designs?|inspiration|examples?)|also[-_ ]?like|you[-_ ]?may|explore[-_ ]?more|other[-_ ]?(?:websites?|sites?))\b/i;
const RELATED_HEADING_RE =
  /<h[2-5]\b[^>]*>[\s\S]{0,120}?\b(?:related|similar|more\s+(?:websites?|sites?|designs?|inspiration|examples?)|you\s+may\s+also|explore\s+more)\b[\s\S]{0,120}?<\/h[2-5]>/i;

function stripRelatedSections(html) {
  let s = String(html || "");
  for (const tag of ["section", "div", "article", "aside", "ul"]) {
    s = stripBalancedTag(s, tag, (openTag) => {
      const attrs = parseTagAttrs(openTag);
      const sig = `${attrs.class || ""} ${attrs.id || ""} ${attrs["aria-label"] || ""} ${attrs["data-section"] || ""}`;
      return RELATED_ATTR_RE.test(sig);
    });
  }
  const headingMatch = RELATED_HEADING_RE.exec(s);
  if (headingMatch && headingMatch.index > 0 && /<(?:img|picture|video)\b/i.test(s.slice(0, headingMatch.index))) {
    s = s.slice(0, headingMatch.index);
  }
  return s;
}

function isSmallOrLogoTag(attrs) {
  const w = Number(attrs.width) || 0;
  const h = Number(attrs.height) || 0;
  if ((w > 0 && w <= 120) || (h > 0 && h <= 120)) return true;
  const sig = `${attrs.class || ""} ${attrs.id || ""}`;
  if (/\b(?:logo|favicon|avatar|site-icon|brand-icon)\b/i.test(sig) && (!w || w < 400)) return true;
  const alt = (attrs.alt || "").trim();
  if (/^(?:logo|favicon|avatar|icon)$/i.test(alt) && (!w || w < 400)) return true;
  return false;
}

/**
 * Extract primary design screenshot URL(s) from a generic detail page HTML (such as catalog gallery
 * pages), preferring `<main>` / `<article>`, stripping nav/footer/aside/related sections, supporting
 * extensionless CDNs like `imagedelivery.net`, and filtering logos/avatars/text-OG/small thumbnails.
 */
export function extractMainPageImages(html, pageUrl, { fallbackImage = null } = {}) {
  const s = String(html || "");
  const meta = headMeta(s, pageUrl);

  let cleaned = s;
  for (const tag of ["script", "style", "template", "svg"]) {
    cleaned = stripBalancedTag(cleaned, tag);
  }

  // Prefer <main>, then <article>, then <body>
  const mains = extractMatchedBlocks(cleaned, /<(main)\b[^>]*>/gi);
  const articles = !mains.length ? extractMatchedBlocks(cleaned, /<(article)\b[^>]*>/gi) : [];
  let scope = mains[0] || articles[0] || cleaned;

  // Strip site chrome (keep <header> when it contains no <nav> and holds a hero screenshot)
  for (const tag of ["nav", "footer", "aside"]) {
    scope = stripBalancedTag(scope, tag);
  }
  scope = stripBalancedTag(scope, "header", (openTag) => !/\bhero\b/i.test(openTag));
  scope = stripRelatedSections(scope);

  const out = [];
  const seen = new Set();
  const pushValid = (u) => {
    if (!u || imageUrlProblem(u) || isPaywalledHost(u) || isNoiseImageUrl(u)) return;
    const key = canonicalUrlKey(u);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };

  const candidatesFromAttrs = (attrs) => {
    const cands = [];
    if (/^(?:video|audio)\//i.test(attrs.type || "")) return cands;
    if (isSmallOrLogoTag(attrs)) return cands;
    // Prefer standard web raster (jpeg/webp/png) slightly over avif when dimensions tie
    const fmtBonus = /image\/(?:jpeg|png|webp)/i.test(attrs.type || "") ? 20 : /image\/avif/i.test(attrs.type || "") ? -20 : 0;
    for (const k of ["data-srcset", "srcset"]) {
      if (!attrs[k]) continue;
      for (const entry of parseSrcset(attrs[k], pageUrl)) {
        if (!imageUrlProblem(entry.url) && !isPaywalledHost(entry.url) && !isNoiseImageUrl(entry.url)) {
          cands.push({ url: entry.url, score: entry.score + fmtBonus });
        }
      }
    }
    for (const k of ["data-original", "data-src", "src"]) {
      const u = resolveHttpUrl(attrs[k], pageUrl);
      if (u && !imageUrlProblem(u) && !isPaywalledHost(u) && !isNoiseImageUrl(u)) {
        const wm = /(?:^|[/?,&_])(?:width|w)=(\d+)/i.exec(u);
        cands.push({ url: u, score: (wm ? Number(wm[1]) : 500) + fmtBonus });
      }
    }
    return cands;
  };

  // Parse each <picture> block as ONE image unit (prevents duplicating the exact same screenshot across avif/webp/jpg!)
  const pictureBlocks = extractMatchedBlocks(scope, /<(picture)\b[^>]*>/gi);
  for (const pic of pictureBlocks) {
    const picCands = [];
    for (const tagMatch of pic.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
      picCands.push(...candidatesFromAttrs(parseTagAttrs(tagMatch[0])));
    }
    if (picCands.length) {
      picCands.sort((a, b) => b.score - a.score);
      pushValid(picCands[0].url);
    }
  }
  const withoutPictures = stripBalancedTag(scope, "picture");
  for (const tagMatch of withoutPictures.matchAll(/<img\b[^>]*>/gi)) {
    const cands = candidatesFromAttrs(parseTagAttrs(tagMatch[0]));
    if (!cands.length) continue;
    cands.sort((a, b) => b.score - a.score);
    pushValid(cands[0].url);
  }
  for (const vidMatch of withoutPictures.matchAll(/<video\b[^>]*>/gi)) {
    const attrs = parseTagAttrs(vidMatch[0]);
    for (const k of ["data-poster", "poster"]) {
      const u = resolveHttpUrl(attrs[k], pageUrl);
      if (u) pushValid(u);
    }
  }

  // Fallback to og:image / twitter:image if main body yielded nothing
  if (!out.length && meta.image) {
    pushValid(meta.image);
  }
  // Final fallback to catalog's stored HTTPS preview image
  if (!out.length && fallbackImage) {
    pushValid(resolveHttpUrl(fallbackImage, pageUrl));
  }

  return out;
}

// ---------------------------------------------------------------- TTL LRU cache

function createTtlCache({ max = CACHE_MAX_ENTRIES, ttlMs, now }) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const entry = map.get(key);
      if (now() >= entry.expiresAt) {
        map.delete(key);
        return undefined;
      }
      map.delete(key);
      map.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      while (map.size >= max) map.delete(map.keys().next().value);
      map.set(key, { value, expiresAt: now() + ttlMs });
    },
    clear() {
      map.clear();
    },
  };
}

// ---------------------------------------------------------------- response helpers

function headerOf(res, name) {
  if (!res?.headers) return "";
  if (typeof res.headers.get === "function") return res.headers.get(name) || "";
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(res.headers)) {
    if (k.toLowerCase() === lower) return String(v || "");
  }
  return "";
}

async function readResponseTextCapped(res, max) {
  if (res?.body && typeof res.body.getReader === "function") {
    const { text } = await readCapped(res, max);
    return text;
  }
  if (typeof res?.text === "function") {
    const t = await res.text();
    return t.length > max ? t.slice(0, max) : t;
  }
  return "";
}

function imageDataDigest(data) {
  return createHash("sha256").update(String(data || "")).digest("hex");
}

function roundRobinGroups(groups) {
  const out = [];
  for (let i = 0, more = true; more; i++) {
    more = false;
    for (const g of groups) {
      if (i < g.length) {
        out.push(g[i]);
        more = true;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- factory

/**
 * Build the design inspiration engine with injectable seams for deterministic offline testing
 * and hot-reload safe access to the catalog search instance.
 */
export function createInspiration({
  getSearch = () => null,
  S: directSearch = null,
  fetchImpl = fetch,
  lookupImpl = null,
  fetchImageImpl = fetchImage,
  embedPreviewImpl = embedPreview,
  sliceImageImpl = null,
  getConverter = () => null,
  getSlicer = () => null,
  converter: directConverter = undefined,
  slicer: directSlicer = undefined,
  imageCache = null,
  imageCacheMax = 80,
  disabledHost = () => null,
  paced = (_host, fn) => fn(),
  ua = DEFAULT_UA,
  env = process.env,
  now = Date.now,
} = {}) {
  const resolveSearch = () => (typeof getSearch === "function" ? getSearch() : null) || directSearch;
  const resolveConverter = () => (directConverter !== undefined ? directConverter : typeof getConverter === "function" ? getConverter() : null);
  const resolveSlicer = () => (directSlicer !== undefined ? directSlicer : typeof getSlicer === "function" ? getSlicer() : null);
  const imgCacheMax = Math.max(1, Math.floor(Number(imageCacheMax) || 80));

  const searchCache = createTtlCache({ max: CACHE_MAX_ENTRIES, ttlMs: SEARCH_CACHE_TTL_MS, now });
  const detailCache = createTtlCache({ max: CACHE_MAX_ENTRIES, ttlMs: DETAIL_CACHE_TTL_MS, now });
  const figmaMetaCache = createTtlCache({ max: 128, ttlMs: DETAIL_CACHE_TTL_MS * 2, now });
  const braveMetaCache = createTtlCache({ max: 128, ttlMs: DETAIL_CACHE_TTL_MS * 2, now });
  let figmaCooldownUntil = 0;

  const TRANSIENT_IMAGE_NOTE = /no answer within|no result within|network error|did not arrive|could not be read|does not resolve/;

  function imagePolicyProblem(url) {
    const off = disabledHost(url);
    if (off) return `${off} is disabled (owner decision)`;
    if (isPaywalledHost(url)) return `${hostOfUrl(url)} is paywalled`;
    return null;
  }

  function storeImageCache(key, value) {
    if (!imageCache) return;
    if (!value || TRANSIENT_IMAGE_NOTE.test(value?.note || "")) return;
    if (imageCache.has(key)) imageCache.delete(key);
    while (imageCache.size >= imgCacheMax) imageCache.delete(imageCache.keys().next().value);
    imageCache.set(key, Promise.resolve(value));
  }

  async function fetchAndEmbedCached(fetchUrl, { maxBytes, fetchMax, conv }) {
    const run = async () => {
      const got = await fetchImageImpl(fetchUrl, { ua, max: fetchMax, urlProblem: imagePolicyProblem });
      return await embedPreviewImpl(got, fetchUrl, { converter: conv, max: maxBytes });
    };
    if (!imageCache) return run();
    const key = `embed:${maxBytes}:${fetchUrl}`;
    if (imageCache.has(key)) {
      const existing = imageCache.get(key);
      imageCache.delete(key);
      imageCache.set(key, existing);
      return await existing;
    }
    while (imageCache.size >= imgCacheMax) {
      imageCache.delete(imageCache.keys().next().value);
    }
    const pending = run().then(
      (res) => {
        if (!res || TRANSIENT_IMAGE_NOTE.test(res.note || "")) {
          if (imageCache.get(key) === pending) imageCache.delete(key);
        }
        return res;
      },
      (err) => {
        if (imageCache.get(key) === pending) imageCache.delete(key);
        throw err;
      },
    );
    imageCache.set(key, pending);
    return await pending;
  }

  // Hot-reload safe O(1) indexes keyed weakly by S.items / S.entries arrays
  const itemMapByArray = new WeakMap();
  const entryMapByArray = new WeakMap();
  function lookupCatalogItem(S, itemId) {
    if (!S?.items) return null;
    let map = itemMapByArray.get(S.items);
    if (!map) {
      map = new Map(S.items.map((it) => [it.id, it]));
      itemMapByArray.set(S.items, map);
    }
    return map.get(itemId) || null;
  }
  function lookupCatalogEntry(S, entryId) {
    if (!S?.entries) return null;
    let map = entryMapByArray.get(S.entries);
    if (!map) {
      map = new Map(S.entries.map((e) => [e.id, e]));
      entryMapByArray.set(S.entries, map);
    }
    return map.get(entryId) || null;
  }

  function hasBraveKey() {
    return Boolean(env?.BRAVE_API_KEY && String(env.BRAVE_API_KEY).trim());
  }

  function assertAllowedUrl(url, label = "URL") {
    const problem = imageUrlProblem(url);
    if (problem) throw new Error(`${label} refused: ${problem}.`);
    const off = disabledHost(url);
    if (off) throw new Error(`${label} refused: ${off} is disabled (owner decision).`);
    if (isPaywalledHost(url)) throw new Error(`${label} refused: ${hostOfUrl(url)} is paywalled.`);
  }

  /**
   * Guarded GET for HTML/JSON endpoints: enforces https + public hostname + disabledHost on every
   * hop, DNS private-IP check when real network or lookupImpl is active, timeout, and byte cap.
   */
  async function guardedGet(url, { timeout = SOURCE_TIMEOUT_MS, max = PLATFORM_HTML_MAX_BYTES, accept = HTML_ACCEPT, headers = {}, redirects = 5 } = {}) {
    const checkDns = Boolean(lookupImpl) || fetchImpl === fetch;
    const lookup = lookupImpl || dnsLookup;
    const signal = AbortSignal.timeout(timeout);
    let current = url;

    for (let hop = 0; hop <= redirects; hop++) {
      assertAllowedUrl(current, hop ? `Redirect (${current})` : "URL");
      if (checkDns) {
        const host = new URL(current).hostname;
        const addrs = await Promise.race([
          lookup(host, { all: true }).catch(() => []),
          new Promise((res) => {
            if (signal.aborted) return res([]);
            signal.addEventListener("abort", () => res([]), { once: true });
          }),
        ]);
        if (!addrs.length) throw new Error(`${host} does not resolve`);
        if (addrs.some((a) => isPrivateAddress(a.address))) throw new Error(`${host} resolves to a private address`);
      }

      const res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "user-agent": ua, accept, ...headers },
        signal,
      });

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel?.().catch(() => {});
        const loc = headerOf(res, "location");
        if (!loc) throw new Error(`HTTP ${res.status} without location`);
        try {
          current = new URL(loc, current).href;
        } catch {
          throw new Error(`Invalid redirect location (${loc})`);
        }
        continue;
      }

      const contentType = headerOf(res, "content-type");
      const text = await readResponseTextCapped(res, max);
      // Treat HTTP 202 (AWS WAF JS challenge on Dribbble/Figma) and Cloudflare challenge interstitials as non-OK
      const isWaf202 = res.status === 202;
      const isWafHtml =
        res.status === 200 &&
        /text\/html/i.test(contentType) &&
        text.length < 30_000 &&
        /<title[^>]*>\s*(?:just a moment|attention required|access denied|robot check)/i.test(text);
      return {
        url: current,
        status: res.status,
        ok: res.status >= 200 && res.status < 300 && !isWaf202 && !isWafHtml,
        contentType,
        text,
      };
    }
    throw new Error(`more than ${redirects} redirects`);
  }

  // ---------------------------------------------------------------- source adapters

  async function searchCatalog(query, kind, { style = null, platform = null, theme = null } = {}) {
    const S = resolveSearch();
    if (!S || typeof S.rank !== "function") return { items: [], status: "unavailable" };

    const inspTiers = loadCuration().inspiration;
    const rankOpts = { scope: "items", access: "page", preview: true, excludeNonUi: true };
    if (style) rankOpts.style = style;
    if (platform && platform !== "web") rankOpts.platform = platform;
    const effectiveQuery = [query, theme === "dark" && !/\bdark\b/i.test(query) ? "dark" : "", theme === "light" && !/\blight\b/i.test(query) ? "light" : ""]
      .filter(Boolean)
      .join(" ");
    let { ranked } = S.rank(effectiveQuery, rankOpts);
    // Graceful fallback if strict style/platform filter returned nothing on catalog galleries
    if ((!ranked || !ranked.length) && (style || platform)) {
      ({ ranked } = S.rank(effectiveQuery, { scope: "items", access: "page", preview: true, excludeNonUi: true }));
    }
    const qLower = effectiveQuery.toLowerCase();
    const seenImg = new Set();
    const seenParents = new Set();
    const filtered = [];
    let scanned = 0;
    let checked = 0;

    for (const r of ranked || []) {
      if (scanned >= 400 || checked >= 4000 || (seenParents.size >= 30 && filtered.length >= 60)) break;
      checked++;
      if (typeof S.isItem === "function" && !S.isItem(r.d)) continue;
      const item = typeof S.itemOf === "function" ? S.itemOf(r.d) : null;
      if (!item || !item.preview || !item.url) continue;
      scanned++;
      if (imageUrlProblem(item.url) || disabledHost(item.url) || isPaywalledHost(item.url)) continue;
      if (/mobbin|gumroad/i.test(item.parent || "")) continue;

      const parentId = item.parent || "";
      // Exclude non-UI assets, template mills, broken-OG, paused, and dated freebie farms from visual inspiration
      if (inspTiers.excluded.has(parentId)) continue;
      const tier2Rule = inspTiers.tier2[parentId];
      if (tier2Rule) {
        const trigOk = Array.isArray(tier2Rule.triggers) && tier2Rule.triggers.some((t) => qLower.includes(t));
        const kindOk = Array.isArray(tier2Rule.kinds) && tier2Rule.kinds.includes(kind);
        if (!trigOk && !kindOk) continue;
      }

      const img = typeof S.image === "function" ? S.image(item) : item.image || null;
      if (!img || !img.startsWith("https://")) continue;
      if (imageUrlProblem(img) || disabledHost(img) || isPaywalledHost(img) || isNoiseImageUrl(img)) continue;

      const imgKey = canonicalUrlKey(img);
      if (seenImg.has(imgKey)) continue;
      seenImg.add(imgKey);

      const entry =
        (typeof S.entryOf === "function" ? S.entryOf(r.d) : null) ||
        lookupCatalogEntry(S, item.parent);
      const isTier1 = inspTiers.tier1.has(parentId);
      // Skip non-gallery asset/font/tool/template docs unless explicitly kit/component or Tier 1 curated
      if (
        entry &&
        !isTier1 &&
        kind !== "kit" &&
        kind !== "component" &&
        ["asset-library", "icon-set", "font-foundry", "tool", "generator", "plugin", "article", "course"].includes(entry.type)
      ) {
        continue;
      }
      const desc = typeof S.description === "function" ? S.description(item) : item.description || "";
      const haystack = `${item.name || ""} ${item.parent || ""} ${entry?.name || ""} ${desc || ""} ${(item.elements || []).join(" ")}`;

      let score = Number(r.score) || 1;
      if (isTier1 && kind !== "kit" && kind !== "component") score *= 1.4;
      if (entry?.type === "gallery" && kind !== "kit" && kind !== "component") score *= 1.15;
      if (kind === "kit" && /\b(?:figma|kit|kits|relume|template|templates|uikit|ui\s+kit|design\s+system)\b/i.test(haystack)) {
        score *= 1.6;
      } else if (kind === "app" && /\b(?:app|mobile|ios|android|dashboard|screen|screens|saas)\b/i.test(haystack)) {
        score *= 1.5;
      } else if (kind === "web" && /\b(?:landing|website|homepage|hero|saas|portfolio|agency)\b/i.test(haystack)) {
        score *= 1.25;
      }
      if (theme === "dark" && (parentId === "darkmodedesign-com" || /\bdark\b/i.test(haystack))) score *= 1.3;
      if (theme === "light" && /\blight\b/i.test(haystack)) score *= 1.2;

      const tags = [
        ...(Array.isArray(item.elements) ? item.elements : []),
        ...Object.values(item.variants || {}).flat(),
      ]
        .filter(Boolean)
        .slice(0, 6);

      const parent = item.parent || hostOfUrl(item.url);
      seenParents.add(parent);
      filtered.push({
        score,
        parent,
        candidate: {
          ref: `catalog:${item.id}`,
          source: "catalog",
          id: item.id,
          title: item.name || item.id,
          url: item.url,
          imageUrl: img,
          author: entry?.name || item.parent || null,
          tags,
          media_hint: entry?.domain ? `catalog gallery (${entry.domain})` : "catalog gallery",
        },
      });
    }

    filtered.sort((a, b) => b.score - a.score);

    // Tiered per-site diversity: strong hits (>= 55% of top score) round-robin before weak hits
    // so a score=2 junk parent never jumps ahead of a score=24 curated gallery hit.
    const topScore = filtered[0]?.score || 0;
    const strongCut = topScore * 0.55;
    const strongByParent = new Map();
    const weakByParent = new Map();
    for (const row of filtered) {
      const bucket = row.score >= strongCut ? strongByParent : weakByParent;
      if (!bucket.has(row.parent)) bucket.set(row.parent, []);
      bucket.get(row.parent).push(row.candidate);
    }
    const items = [
      ...roundRobinGroups([...strongByParent.values()]),
      ...roundRobinGroups([...weakByParent.values()]),
    ].slice(0, 24);
    return { items, status: `${items.length} hits` };
  }

  async function searchBrave(query, siteFilter) {
    const key = String(env?.BRAVE_API_KEY || "").trim();
    if (!key) return { items: [], status: "needs BRAVE_API_KEY" };
    const q = `site:${siteFilter} ${query}`;
    const url = `https://api.search.brave.com/res/v1/images/search?q=${encodeURIComponent(q)}&count=10`;
    const res = await paced("api.search.brave.com", () =>
      guardedGet(url, {
        timeout: SOURCE_TIMEOUT_MS,
        max: 1_000_000,
        accept: "application/json",
        headers: { "X-Subscription-Token": key },
      }),
    );
    if (!res.ok) return { items: [], status: `http-${res.status}` };
    let json;
    try {
      json = JSON.parse(res.text);
    } catch {
      return { items: [], status: "invalid-json" };
    }
    const items = parseBraveImageResults(json, siteFilter);
    for (const item of items) {
      if (item.url) braveMetaCache.set(canonicalUrlKey(item.url), item);
    }
    return { items, status: `${items.length} hits` };
  }

  async function searchLayers(query) {
    const key = `layers:${query.toLowerCase()}`;
    const hit = searchCache.get(key);
    if (hit) return { items: hit, status: `${hit.length} hits (cached)` };

    const url = `https://layers.to/search?q=${encodeURIComponent(query)}`;
    const res = await paced("layers.to", () => guardedGet(url, { timeout: SOURCE_TIMEOUT_MS }));
    if (!res.ok) return { items: [], status: `http-${res.status}` };
    const items = parseLayersSearch(res.text);
    if (items.length) searchCache.set(key, items);
    return { items, status: `${items.length} hits` };
  }

  async function searchAwwwards(query) {
    const key = `awwwards:${query.toLowerCase()}`;
    const hit = searchCache.get(key);
    if (hit) return { items: hit, status: `${hit.length} hits (cached)` };

    const url = `https://www.awwwards.com/websites/?text=${encodeURIComponent(query)}`;
    const res = await paced("www.awwwards.com", () => guardedGet(url, { timeout: SOURCE_TIMEOUT_MS }));
    if (!res.ok) return { items: [], status: `http-${res.status}` };
    const items = parseAwwwardsSearch(res.text);
    if (items.length) searchCache.set(key, items);
    return { items, status: `${items.length} hits` };
  }

  async function searchOnePageLove(query) {
    const key = `onepagelove:${query.toLowerCase()}`;
    const hit = searchCache.get(key);
    if (hit) return { items: hit, status: `${hit.length} hits (cached)` };

    const url = `https://onepagelove.com/?s=${encodeURIComponent(query)}`;
    const res = await paced("onepagelove.com", () => guardedGet(url, { timeout: SOURCE_TIMEOUT_MS }));
    if (!res.ok) return { items: [], status: `http-${res.status}` };
    const items = parseOnePageLoveSearch(res.text);
    if (items.length) searchCache.set(key, items);
    return { items, status: `${items.length} hits` };
  }

  function rankLapaByQuery(items, query, cat) {
    const qToks = String(query || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && t !== cat);
    if (!qToks.length || items.length <= 1) return items;
    return items
      .map((item, idx) => {
        const hay = `${item.title || ""} ${item.id || ""} ${(item.tags || []).join(" ")}`.toLowerCase();
        let hits = 0;
        for (const t of qToks) if (hay.includes(t)) hits++;
        return { item, hits, idx };
      })
      .sort((a, b) => b.hits - a.hits || a.idx - b.idx)
      .map((x) => x.item);
  }

  async function searchLapa(query) {
    const cat = matchLapaCategory(query);
    if (!cat) return { items: [], status: "no-matching-category" };

    const key = `lapa:${cat}`;
    const hit = searchCache.get(key);
    if (hit) return { items: rankLapaByQuery(hit, query, cat), status: `${hit.length} hits (${cat}, cached)` };

    const url = `https://www.lapa.ninja/category/${encodeURIComponent(cat)}/`;
    const res = await paced("www.lapa.ninja", () => guardedGet(url, { timeout: SOURCE_TIMEOUT_MS }));
    if (!res.ok) return { items: [], status: `http-${res.status}` };
    const items = parseLapaCategory(res.text, cat);
    if (items.length) searchCache.set(key, items);
    return { items: rankLapaByQuery(items, query, cat), status: `${items.length} hits (${cat})` };
  }

  async function searchFigma(query) {
    const key = `figma:${query.toLowerCase()}`;
    const hit = searchCache.get(key);
    if (hit) {
      for (const item of hit) figmaMetaCache.set(item.id, item);
      return { items: hit, status: `${hit.length} hits (cached)` };
    }

    const triggerCooldown = async () => {
      figmaCooldownUntil = now() + FIGMA_COOLDOWN_MS;
      if (hasBraveKey()) {
        const fb = await searchBrave(query, "figma.com/community/file");
        for (const item of fb.items) if (item.id) figmaMetaCache.set(item.id, item);
        if (fb.items.length) searchCache.set(key, fb.items);
        return {
          items: fb.items,
          status: fb.items.length ? `waf-cooldown (brave: ${fb.items.length} hits)` : "waf-cooldown",
        };
      }
      return { items: [], status: "waf-cooldown" };
    };

    if (now() < figmaCooldownUntil) {
      if (hasBraveKey()) {
        const fb = await searchBrave(query, "figma.com/community/file");
        for (const item of fb.items) if (item.id) figmaMetaCache.set(item.id, item);
        if (fb.items.length) searchCache.set(key, fb.items);
        return {
          items: fb.items,
          status: fb.items.length ? `waf-cooldown (brave: ${fb.items.length} hits)` : "waf-cooldown",
        };
      }
      return { items: [], status: "waf-cooldown" };
    }

    const url = `https://www.figma.com/api/search/community_resources?query=${encodeURIComponent(query)}&editor_type=figma&price=all&resource_type=files&sort_by=relevancy&creators=all`;
    const res = await paced("www.figma.com", () =>
      guardedGet(url, { timeout: SOURCE_TIMEOUT_MS, accept: "application/json" }),
    );
    if (res.status === 202 || res.status === 403 || res.status === 429) {
      return triggerCooldown();
    }
    if (!res.ok) return { items: [], status: `http-${res.status}` };

    let json;
    try {
      json = JSON.parse(res.text);
    } catch {
      return triggerCooldown();
    }
    const items = parseFigmaSearch(json);
    for (const item of items) figmaMetaCache.set(item.id, item);
    if (items.length) searchCache.set(key, items);
    return { items, status: `${items.length} hits` };
  }

  async function searchDribbble(query) {
    if (!hasBraveKey()) return { items: [], status: "needs BRAVE_API_KEY" };
    const key = `dribbble:${query.toLowerCase()}`;
    const hit = searchCache.get(key);
    if (hit) return { items: hit, status: `${hit.length} hits (cached)` };

    const res = await searchBrave(query, "dribbble.com/shots");
    if (res.items.length) searchCache.set(key, res.items);
    return res;
  }

  function resolveActiveSources(sources, kind) {
    const req = Array.isArray(sources) && sources.length ? sources : ["all"];
    const brave = hasBraveKey();
    if (req.includes("all")) {
      switch (kind) {
        case "web":
          return ["catalog", "awwwards", "onepagelove", "lapa", "layers"];
        case "app":
          return ["layers", "figma", "catalog", ...(brave ? ["dribbble"] : [])];
        case "component":
          return ["catalog", "layers", "figma"];
        case "kit":
          return ["figma", "catalog"];
        default:
          return ["catalog", "layers", "awwwards", "onepagelove", "lapa", "figma", ...(brave ? ["dribbble"] : [])];
      }
    }
    const valid = [...new Set(req.filter((s) => INSPIRATION_SOURCES.includes(s)))];
    if (!valid.length) {
      throw new Error(`Unknown sources: ${req.join(", ")}. Valid sources: all, ${INSPIRATION_SOURCES.join(", ")}.`);
    }
    return valid;
  }

  // ---------------------------------------------------------------- searchInspiration

  async function searchInspiration({ query, sources = ["all"], kind = "all", style = null, platform = null, theme = null, limit = 4, include_images = true } = {}) {
    const q = String(query ?? "").trim();
    if (!q) throw new Error("Pass a non-empty search query.");
    const normKind = INSPIRATION_KINDS.includes(kind) ? kind : "all";
    const normStyle = style ? String(style).trim().toLowerCase() : null;
    const normPlatform = platform ? String(platform).trim().toLowerCase() : null;
    const normTheme = theme === "dark" || theme === "light" ? theme : null;
    const L = Math.max(1, Math.min(8, Math.floor(Number(limit) || 4)));
    const attachImages = include_images !== false;
    // Enrich live showcase queries with explicit aesthetic/theme qualifiers when not already in q
    const liveQ = [
      q,
      normStyle && !q.toLowerCase().includes(normStyle.replace(/-/g, " ")) ? normStyle.replace(/-/g, " ") : "",
      normTheme && !new RegExp(`\\b${normTheme}\\b`, "i").test(q) ? normTheme : "",
    ]
      .filter(Boolean)
      .join(" ");

    const activeSources = resolveActiveSources(sources, normKind);
    const sources_status = {};
    const notes = [];

    const runAdapter = (src) => {
      switch (src) {
        case "catalog":
          return searchCatalog(q, normKind, { style: normStyle, platform: normPlatform, theme: normTheme });
        case "layers":
          return searchLayers(liveQ);
        case "awwwards":
          return searchAwwwards(liveQ);
        case "onepagelove":
          return searchOnePageLove(liveQ);
        case "lapa":
          return searchLapa(liveQ);
        case "figma":
          return searchFigma(liveQ);
        case "dribbble":
          return searchDribbble(liveQ);
        default:
          return Promise.resolve({ items: [], status: "unknown" });
      }
    };

    const settled = await Promise.allSettled(activeSources.map((src) => runAdapter(src)));
    const perSourceHits = [];

    settled.forEach((res, idx) => {
      const src = activeSources[idx];
      if (res.status === "fulfilled") {
        sources_status[src] = res.value.status;
        if (src === "dribbble" && res.value.status === "needs BRAVE_API_KEY") {
          notes.push("Dribbble requires BRAVE_API_KEY in the environment (Brave Image Search bridge).");
        }
        if (res.value.items?.length) perSourceHits.push(res.value.items);
      } else {
        const msg = String(res.reason?.name === "TimeoutError" || res.reason?.name === "AbortError" ? "timeout" : res.reason?.message || "error");
        sources_status[src] = msg.slice(0, 80);
      }
    });

    // Interleave round-robin across sources, deduplicating by canonical URL and image URL
    const interleaved = [];
    const seenUrls = new Set();
    const seenImgs = new Set();
    for (const c of roundRobinGroups(perSourceHits)) {
      const uKey = canonicalUrlKey(c.url);
      const iKey = canonicalUrlKey(c.imageUrl);
      if (seenUrls.has(uKey) || seenImgs.has(iKey)) continue;
      seenUrls.add(uKey);
      seenImgs.add(iKey);
      interleaved.push(c);
    }

    let skipped_images = 0;
    const collected = [];

    if (attachImages) {
      const maxAttempts = Math.min(interleaved.length, Math.max(L * 4, 20));
      const pool = interleaved.slice(0, maxAttempts);
      let cursor = 0;
      const conv = resolveConverter();
      const fetchMax = conv ? CONVERT_INPUT_MAX : MULTI_IMAGE_MAX_BYTES;
      const seenImageData = new Set();

      while (collected.length < L && cursor < pool.length) {
        const batchSize = Math.min(L - collected.length, pool.length - cursor);
        const batch = pool.slice(cursor, cursor + batchSize);
        cursor += batch.length;

        const fetched = await Promise.all(
          batch.map(async (c) => {
            if (!c.imageUrl || imageUrlProblem(c.imageUrl) || imagePolicyProblem(c.imageUrl) || isNoiseImageUrl(c.imageUrl)) {
              return { c, image: null };
            }
            try {
              const emb = await fetchAndEmbedCached(c.imageUrl, { maxBytes: MULTI_IMAGE_MAX_BYTES, fetchMax, conv });
              return { c, image: emb?.image || null };
            } catch {
              return { c, image: null };
            }
          }),
        );

        for (const r of fetched) {
          if (r.image && collected.length < L) {
            const digest = imageDataDigest(r.image.data);
            if (seenImageData.has(digest)) {
              skipped_images++;
              continue;
            }
            seenImageData.add(digest);
            collected.push({ ...r.c, image: r.image });
          } else if (!r.image) {
            skipped_images++;
          }
        }
      }

      if (!collected.length && interleaved.length) {
        for (const c of interleaved.slice(0, L)) collected.push({ ...c, image: null });
        notes.push("Preview images could not be embedded; returning top candidates with direct URLs.");
      }
    } else {
      for (const c of interleaved.slice(0, L)) collected.push({ ...c, image: null });
    }

    const items = collected.map((c, i) => ({
      index: i + 1,
      ref: c.ref,
      source: c.source,
      title: c.title,
      url: c.url,
      image_url: c.imageUrl,
      image_attached: Boolean(c.image),
      author: c.author || null,
      tags: Array.isArray(c.tags) ? c.tags : [],
      media_hint: c.media_hint || null,
    }));

    const images = collected.filter((c) => c.image).map((c) => ({ data: c.image.data, mimeType: c.image.mimeType }));
    const links = items.map((it) => ({ uri: it.url, name: it.title }));
    const note = notes.length ? notes.join(" ") : null;

    const lines = [
      `# Design inspiration: "${q}" (${items.length} result${items.length === 1 ? "" : "s"}${normKind !== "all" ? `, kind: ${normKind}` : ""})`,
      `sources: ${Object.entries(sources_status)
        .map(([k, v]) => `${k} (${v})`)
        .join(" · ")}`,
    ];

    for (const it of items) {
      const metaParts = [
        it.author ? `by ${it.author}` : null,
        it.tags.length ? `tags: ${it.tags.slice(0, 5).join(", ")}` : null,
        it.media_hint ? `media: ${it.media_hint}` : null,
      ].filter(Boolean);
      lines.push(`[${it.index}] ${it.title} — ${it.source} · ref: ${it.ref}`);
      lines.push(`    ${metaParts.length ? `${metaParts.join(" · ")} · ` : ""}${it.url}`);
    }
    if (!items.length) {
      lines.push("No matching visual inspiration found. Try broader keywords or different sources.");
    }
    if (skipped_images > 0) {
      lines.push(`skipped_images: ${skipped_images} (unavailable previews replaced from pool)`);
    }
    if (note) lines.push(`note: ${note}`);
    if (items.length) {
      lines.push(`→ inspect_inspiration("${items[0].ref}") for full-res screens, carousels, palette & tall-page slices.`);
    }

    return {
      text: lines.join("\n"),
      images,
      data: {
        query: q,
        kind: normKind,
        sources_status,
        items,
        skipped_images,
        note,
      },
      links,
    };
  }

  // ---------------------------------------------------------------- inspectInspiration

  function parseInspectRef(rawRef) {
    const trimmed = String(rawRef || "").trim();
    if (!trimmed) {
      throw new Error("Pass a ref from search_inspiration (e.g. layers:<id>, awwwards:<slug>, onepagelove:<slug>, lapa:<slug>, figma:<id>, catalog:<itemId>) or a public https:// URL.");
    }

    const prefixMatch = /^(layers|awwwards|onepagelove|lapa|figma|catalog|url):(.+)$/i.exec(trimmed);
    if (prefixMatch) {
      const prefix = prefixMatch[1].toLowerCase();
      const value = prefixMatch[2].trim();
      if (!value) throw new Error(`Invalid ref "${trimmed}": missing identifier after "${prefix}:".`);

      if (prefix === "url") return parseInspectUrl(value);
      if (prefix === "catalog") {
        return { source: "catalog", id: value, url: null, cacheKey: `catalog:${value}` };
      }
      if (/[\s\\]/.test(value) || value.includes("..")) {
        throw new Error(`Invalid ref "${trimmed}": unsafe identifier.`);
      }
      switch (prefix) {
        case "layers": {
          const url = `https://layers.to/layers/${encodeURIComponent(value)}`;
          assertAllowedUrl(url, "Ref URL");
          return { source: "layers", id: value, url, cacheKey: `layers:${value}` };
        }
        case "awwwards": {
          const url = `https://www.awwwards.com/sites/${encodeURIComponent(value)}`;
          assertAllowedUrl(url, "Ref URL");
          return { source: "awwwards", id: value, url, cacheKey: `awwwards:${value}` };
        }
        case "onepagelove": {
          const url = `https://onepagelove.com/${encodeURIComponent(value)}`;
          assertAllowedUrl(url, "Ref URL");
          return { source: "onepagelove", id: value, url, cacheKey: `onepagelove:${value}` };
        }
        case "lapa": {
          const url = `https://www.lapa.ninja/post/${encodeURIComponent(value)}/`;
          assertAllowedUrl(url, "Ref URL");
          return { source: "lapa", id: value, url, cacheKey: `lapa:${value}` };
        }
        case "figma": {
          const url = `https://www.figma.com/community/file/${encodeURIComponent(value)}`;
          assertAllowedUrl(url, "Ref URL");
          return { source: "figma", id: value, url, cacheKey: `figma:${value}` };
        }
      }
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      return parseInspectUrl(trimmed);
    }

    // Accept bare catalog item IDs (e.g. "minimal-gallery/some-slug" copied from search_resources / list_pages)
    if (trimmed.includes("/") && !/[\s\\]/.test(trimmed) && !trimmed.includes("..")) {
      const S = resolveSearch();
      if (lookupCatalogItem(S, trimmed)) {
        return { source: "catalog", id: trimmed, url: null, cacheKey: `catalog:${trimmed}` };
      }
    }

    throw new Error(`Unsupported ref "${trimmed}". Use a prefixed ref (layers:, awwwards:, onepagelove:, lapa:, figma:, catalog:) or a public https:// URL.`);
  }

  function parseInspectUrl(rawUrl) {
    assertAllowedUrl(rawUrl, "URL");
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);

    if (host === "layers.to" && segs[0] === "layers" && segs[1]) {
      return { source: "layers", id: segs[1], url: u.href, cacheKey: `layers:${segs[1]}` };
    }
    if (host === "awwwards.com" && segs[0] === "sites" && segs[1]) {
      return { source: "awwwards", id: segs[1], url: u.href, cacheKey: `awwwards:${segs[1]}` };
    }
    if (host === "onepagelove.com" && segs.length === 1 && !OPL_SKIP_SLUGS.has(segs[0].toLowerCase())) {
      return { source: "onepagelove", id: segs[0], url: u.href, cacheKey: `onepagelove:${segs[0]}` };
    }
    if (host === "lapa.ninja" && segs[0] === "post" && segs[1]) {
      return { source: "lapa", id: segs[1], url: u.href, cacheKey: `lapa:${segs[1]}` };
    }
    if (host === "figma.com" && segs[0] === "community" && segs[1] === "file" && segs[2]) {
      return { source: "figma", id: segs[2], url: u.href, cacheKey: `figma:${segs[2]}` };
    }
    return { source: "web", id: u.href, url: u.href, cacheKey: `url:${canonicalUrlKey(u.href)}` };
  }

  async function loadDetailMetadata(target) {
    const cached = detailCache.get(target.cacheKey);
    if (cached) return cached;

    let detail;
    if (target.source === "layers") {
      const res = await paced("layers.to", () => guardedGet(target.url, { timeout: DETAIL_TIMEOUT_MS }));
      if (!res.ok) throw new Error(`Layers.to returned HTTP ${res.status} for ${target.url}`);
      const parsed = parseLayersDetail(res.text);
      if (parsed) {
        const candidates = parsed.media.map((m) => ({
          url: m.url,
          rawUrl: m.rawUrl,
          label: m.label,
          width: m.width,
          height: m.height,
          preferSlice: m.width && m.height ? m.height / m.width > 2.0 : undefined,
        }));
        if (candidates.length <= 1 && parsed.groupLayers.length) {
          for (const gl of parsed.groupLayers.slice(0, 2)) {
            candidates.push({
              url: gl.imageUrl,
              rawUrl: gl.rawImageUrl,
              label: `Related in group: ${gl.title}`,
              width: gl.width,
              height: gl.height,
              preferSlice: gl.width && gl.height ? gl.height / gl.width > 2.0 : undefined,
            });
          }
        }
        detail = {
          source: "layers",
          title: parsed.title,
          url: target.url,
          live_url: parsed.liveUrl,
          author: parsed.author,
          description: parsed.description,
          tags: parsed.tags,
          palette: parsed.palette.map((p) => p.label),
          candidates,
          baseNotes: [],
        };
      } else {
        const meta = headMeta(res.text, target.url);
        const imgs = extractMainPageImages(res.text, target.url);
        detail = {
          source: "layers",
          title: meta.title || target.id,
          url: target.url,
          live_url: null,
          author: null,
          description: meta.description || null,
          tags: [],
          palette: [],
          candidates: imgs.map((u, i) => ({ url: u, rawUrl: u, label: i === 0 ? "Main design" : `Image ${i + 1}`, preferSlice: i === 0 })),
          baseNotes: [],
        };
      }
    } else if (target.source === "awwwards") {
      const res = await paced("www.awwwards.com", () => guardedGet(target.url, { timeout: DETAIL_TIMEOUT_MS }));
      if (!res.ok) throw new Error(`Awwwards returned HTTP ${res.status} for ${target.url}`);
      const parsed = parseAwwwardsDetail(res.text, target.url);
      detail = {
        source: "awwwards",
        title: parsed.title,
        url: target.url,
        live_url: parsed.liveUrl,
        author: parsed.author,
        description: parsed.description,
        tags: parsed.tags,
        palette: [],
        candidates: parsed.images.map((img) => ({ url: img.url, rawUrl: img.url, label: img.label, preferSlice: false })),
        baseNotes: [],
      };
    } else if (target.source === "onepagelove") {
      const res = await paced("onepagelove.com", () => guardedGet(target.url, { timeout: DETAIL_TIMEOUT_MS }));
      if (!res.ok) throw new Error(`One Page Love returned HTTP ${res.status} for ${target.url}`);
      const parsed = parseOnePageLoveDetail(res.text);
      detail = {
        source: "onepagelove",
        title: parsed.title,
        url: target.url,
        live_url: parsed.liveUrl,
        author: null,
        description: parsed.description,
        tags: parsed.tags,
        palette: [],
        candidates: parsed.images.map((img) => ({
          url: img.url,
          rawUrl: img.rawUrl || img.url,
          label: img.label,
          preferSlice: img.role === "desktop",
          isDesktop: img.role === "desktop",
          isMobile: img.role === "mobile",
        })),
        baseNotes: [],
      };
    } else if (target.source === "lapa") {
      const res = await paced("www.lapa.ninja", () => guardedGet(target.url, { timeout: DETAIL_TIMEOUT_MS }));
      if (!res.ok) throw new Error(`Lapa.ninja returned HTTP ${res.status} for ${target.url}`);
      const parsed = parseLapaDetail(res.text);
      detail = {
        source: "lapa",
        title: parsed.title,
        url: target.url,
        live_url: parsed.liveUrl,
        author: null,
        description: parsed.description,
        tags: parsed.tags,
        palette: [],
        candidates: parsed.images.map((img) => ({
          url: img.url,
          rawUrl: img.url,
          label: img.label,
          preferSlice: img.role === "full",
        })),
        baseNotes: [],
      };
    } else if (target.source === "figma") {
      const figmaNote = "Figma Community's public endpoint exposes only the cover image; open the URL in Figma to inspect the full canvas.";
      const metaCached = figmaMetaCache.get(target.id);
      if (metaCached) {
        const stats = [
          metaCached.like_count ? `${metaCached.like_count} likes` : null,
          metaCached.duplicate_count ? `${metaCached.duplicate_count} duplicates` : null,
          metaCached.version ? `version ${metaCached.version}` : null,
        ].filter(Boolean);
        detail = {
          source: "figma",
          title: metaCached.title,
          url: metaCached.url,
          live_url: null,
          author: metaCached.author,
          description: [metaCached.description, stats.length ? `(${stats.join(" · ")})` : null].filter(Boolean).join(" ") || null,
          tags: metaCached.tags || [],
          palette: [],
          candidates: [
            {
              url: metaCached.fullImageUrl || metaCached.imageUrl,
              rawUrl: metaCached.fullImageUrl || metaCached.imageUrl,
              label: "Figma Community cover",
              preferSlice: false,
            },
          ],
          baseNotes: [figmaNote],
        };
      } else if (now() < figmaCooldownUntil) {
        return {
          source: "figma",
          title: `Figma Community File ${target.id}`,
          url: target.url,
          live_url: null,
          author: null,
          description: null,
          tags: [],
          palette: [],
          candidates: [],
          baseNotes: ["Figma Community is currently in WAF cooldown; open the URL directly in Figma.", figmaNote],
        };
      } else {
        const res = await paced("www.figma.com", () =>
          guardedGet(target.url, { timeout: DETAIL_TIMEOUT_MS, max: 256 * 1024 }),
        );
        if (res.status === 202 || res.status === 403 || res.status === 429) {
          figmaCooldownUntil = now() + FIGMA_COOLDOWN_MS;
          return {
            source: "figma",
            title: `Figma Community File ${target.id}`,
            url: target.url,
            live_url: null,
            author: null,
            description: null,
            tags: [],
            palette: [],
            candidates: [],
            baseNotes: [`Figma Community returned HTTP ${res.status} (WAF cooldown started); open the URL directly in Figma.`, figmaNote],
          };
        }
        if (!res.ok) throw new Error(`Figma Community returned HTTP ${res.status} for ${target.url}`);
        const meta = headMeta(res.text, target.url);
        const candidates =
          meta.image && !imageUrlProblem(meta.image)
            ? [{ url: meta.image, rawUrl: meta.image, label: "Figma Community cover", preferSlice: false }]
            : [];
        detail = {
          source: "figma",
          title: (meta.title || `Figma Community File ${target.id}`).replace(/\s*\|\s*Figma.*$/i, "").trim(),
          url: target.url,
          live_url: null,
          author: null,
          description: meta.description || null,
          tags: [],
          palette: [],
          candidates,
          baseNotes: [figmaNote],
        };
      }
    } else {
      // catalog:<itemId> or generic public https:// URL
      let pageUrl = target.url;
      let storedTitle = null;
      let storedDesc = null;
      let storedImage = null;
      let storedAuthor = null;
      let storedTags = [];

      if (target.source === "catalog") {
        const S = resolveSearch();
        const item = lookupCatalogItem(S, target.id);
        if (!item) throw new Error(`Catalog item not found: "${target.id}".`);
        if (!item.url) throw new Error(`Catalog item "${target.id}" has no page URL.`);
        assertAllowedUrl(item.url, "Catalog item URL");
        if (/mobbin/i.test(item.parent || "")) throw new Error(`Catalog item "${target.id}" is on a paywalled host.`);

        pageUrl = item.url;
        storedTitle = item.name || item.id;
        storedDesc = typeof S.description === "function" ? S.description(item) : item.description || null;
        const img = typeof S.image === "function" ? S.image(item) : item.image || null;
        if (img && !imageUrlProblem(img) && !imagePolicyProblem(img) && !isNoiseImageUrl(img)) {
          storedImage = img;
        }
        const entry = lookupCatalogEntry(S, item.parent);
        storedAuthor = entry?.name || item.parent || null;
        storedTags = [...(item.elements || []), ...Object.values(item.variants || {}).flat()].filter(Boolean).slice(0, 8);

        // Delegate catalog items pointing at known showcase platforms (awwwards, onepagelove, lapa, layers) to their dedicated parsers!
        try {
          const delegated = parseInspectUrl(pageUrl);
          if (delegated.source !== "web") {
            const sub = await loadDetailMetadata(delegated);
            if (sub?.candidates?.length) return { ...sub, source: "catalog" };
          }
        } catch {
          /* fall through to generic catalog inspection */
        }
      }

      // Check Brave metadata cache first for WAF-protected URLs (e.g. Dribbble shots discovered via Brave)
      const braveCached = braveMetaCache.get(canonicalUrlKey(pageUrl));
      const host = new URL(pageUrl).host;
      let html = "";
      let fetchNote = null;
      try {
        const res = await paced(host, () => guardedGet(pageUrl, { timeout: DETAIL_TIMEOUT_MS, max: GENERIC_HTML_MAX_BYTES }));
        if (res.ok) html = res.text;
        else fetchNote = `Page returned HTTP ${res.status}`;
      } catch (e) {
        fetchNote = e?.message || "page fetch failed";
      }

      const fallbackImg = storedImage || braveCached?.fullImageUrl || braveCached?.imageUrl || null;
      if (!html && !fallbackImg) {
        throw new Error(`Could not inspect ${pageUrl}: ${fetchNote || "empty response"}.`);
      }

      const meta = html ? headMeta(html, pageUrl) : { title: null, description: null, image: null };
      const imgs = html
        ? extractMainPageImages(html, pageUrl, { fallbackImage: fallbackImg })
        : fallbackImg
          ? [fallbackImg]
          : [];

      detail = {
        source: target.source,
        title: storedTitle || braveCached?.title || meta.title || pageUrl,
        url: pageUrl,
        live_url: null,
        author: storedAuthor || braveCached?.author || null,
        description: storedDesc || meta.description || null,
        tags: storedTags,
        palette: [],
        candidates: imgs.map((u, i) => ({
          url: u,
          rawUrl: u,
          label: i === 0 ? "Primary screenshot" : `Screenshot ${i + 1}`,
          preferSlice: i === 0,
        })),
        baseNotes: fetchNote && fallbackImg ? [`${fetchNote}; fell back to stored catalog preview image.`] : [],
        _cacheable: Boolean(imgs.length && !fetchNote),
      };
    }

    if (detail.candidates?.length && detail._cacheable !== false) {
      detailCache.set(target.cacheKey, detail);
    }
    return detail;
  }

  async function inspectInspiration({ ref, max_images = 4, skip_cover = false, slice_tall = true } = {}) {
    const rawRef = String(ref ?? "").trim();
    const target = parseInspectRef(rawRef);
    const maxImgs = Math.max(1, Math.min(6, Math.floor(Number(max_images) || 4)));
    const skipCover = Boolean(skip_cover);
    const sliceTall = slice_tall !== false;

    const detail = await loadDetailMetadata(target);
    const notes = [...(detail.baseNotes || [])];
    let pool = [...(detail.candidates || [])];

    if (skipCover) {
      if (pool.length > 1) {
        pool = pool.slice(1);
        notes.push("Skipped cover image (started from image 2).");
      } else if (pool.length === 1) {
        notes.push("skip_cover requested, but only 1 image was available; showing it.");
      }
    }

    const conv = resolveConverter();
    const slicer = resolveSlicer();
    const attachedImages = [];
    const images_meta = [];
    const seenImageData = new Set();
    // Cap candidate pool and enforce an overall wall-clock budget so broken galleries never hang inspect_inspiration
    pool = pool.slice(0, Math.max(maxImgs * 3, 12));
    const inspectDeadline = now() + 18_000;

    for (const cand of pool) {
      if (attachedImages.length >= maxImgs) break;
      if (now() >= inspectDeadline && attachedImages.length > 0) {
        notes.push("Stopped fetching additional images after 18 s budget.");
        break;
      }

      const remaining = maxImgs - attachedImages.length;
      const shouldTrySlice =
        sliceTall &&
        typeof sliceImageImpl === "function" &&
        remaining >= 2 &&
        cand.preferSlice !== false &&
        !cand.isMobile;
      const canSlice = Boolean(shouldTrySlice && slicer);
      const useRawForSlicing = Boolean(canSlice && cand.preferSlice && cand.rawUrl);
      const fetchMax = conv || canSlice ? CONVERT_INPUT_MAX : MULTI_IMAGE_MAX_BYTES;

      let fetchUrl = useRawForSlicing ? cand.rawUrl : cand.url;
      if ((!fetchUrl || imageUrlProblem(fetchUrl) || imagePolicyProblem(fetchUrl)) && fetchUrl !== cand.url) {
        fetchUrl = cand.url;
      }
      if (!fetchUrl || imageUrlProblem(fetchUrl) || imagePolicyProblem(fetchUrl)) {
        notes.push(`Skipped ${cand.label}: image URL not allowed.`);
        continue;
      }

      if (!canSlice) {
        let emb;
        try {
          emb = await fetchAndEmbedCached(fetchUrl, { maxBytes: MULTI_IMAGE_MAX_BYTES, fetchMax, conv });
        } catch (e) {
          notes.push(`Could not fetch ${cand.label}: ${e?.message || "fetch error"}.`);
          continue;
        }
        const isKnownTall =
          Boolean(cand.width && cand.height && cand.height / cand.width > 2.0) ||
          ((detail.source === "onepagelove" || detail.source === "lapa") && cand.preferSlice === true);
        const sliceUnavailableReason =
          sliceTall && remaining >= 2 && !cand.isMobile && isKnownTall
            ? !slicer
              ? "no magick slicer available"
              : typeof sliceImageImpl !== "function"
                ? "no slicer configured"
                : null
            : null;
        if (emb?.image) {
          const digest = imageDataDigest(emb.image.data);
          if (seenImageData.has(digest)) continue;
          seenImageData.add(digest);
          if (sliceUnavailableReason) {
            notes.push(`Tall-page slicing unavailable (${sliceUnavailableReason}); embedded single scaled image.`);
          }
          attachedImages.push({ data: emb.image.data, mimeType: emb.image.mimeType });
          images_meta.push({
            index: attachedImages.length,
            label: cand.label,
            url: fetchUrl,
            width: cand.width || null,
            height: cand.height || null,
            sliced: false,
            attached: true,
          });
        } else {
          if (sliceUnavailableReason) {
            notes.push(`Tall-page slicing unavailable (${sliceUnavailableReason}).`);
          }
          notes.push(`${cand.label}: ${emb?.note || "could not embed image"}`);
        }
        continue;
      }

      let got;
      try {
        got = await fetchImageImpl(fetchUrl, { ua, max: fetchMax, urlProblem: imagePolicyProblem });
      } catch (e) {
        got = { problem: e?.message || "image fetch failed" };
      }
      if (
        (!got || got.problem || got.status !== 200 || !got.data) &&
        fetchUrl !== cand.url &&
        cand.url &&
        !imageUrlProblem(cand.url) &&
        !imagePolicyProblem(cand.url)
      ) {
        fetchUrl = cand.url;
        try {
          got = await fetchImageImpl(fetchUrl, { ua, max: fetchMax, urlProblem: imagePolicyProblem });
        } catch (e) {
          got = { problem: e?.message || "image fetch failed" };
        }
      }
      if (!got || got.problem || got.status !== 200 || !got.data) {
        notes.push(`Could not fetch ${cand.label}: ${got?.problem || `HTTP ${got?.status ?? "error"}`}.`);
        continue;
      }

      let slicedResult = null;
      const hasMobileLater = cand.isDesktop && pool.some((p) => p.isMobile) && remaining >= 3;
      const maxSlices = Math.min(3, remaining - (hasMobileLater ? 1 : 0));
      try {
        slicedResult = await sliceImageImpl(got.data, { slicer, maxSlices, maxBytes: MULTI_IMAGE_MAX_BYTES });
      } catch (e) {
        slicedResult = { sliced: false, reason: e?.message || "slicer error" };
      }

      if (slicedResult?.sliced && Array.isArray(slicedResult.slices) && slicedResult.slices.length) {
        for (const s of slicedResult.slices) {
          if (attachedImages.length >= maxImgs) break;
          const b64 = Buffer.isBuffer(s.data)
            ? s.data.toString("base64")
            : s.data instanceof Uint8Array
              ? Buffer.from(s.data).toString("base64")
              : String(s.data);
          const digest = imageDataDigest(b64);
          if (seenImageData.has(digest)) continue;
          seenImageData.add(digest);
          const sliceLabel = s.label || `${cand.label} slice`;
          const sliceW = Number(s.width) || null;
          const sliceH = Number(s.height) || null;
          const sliceIdx = attachedImages.length + 1;
          const sliceDims = sliceW && sliceH ? ` (${sliceW}×${sliceH})` : "";
          attachedImages.push({
            data: b64,
            mimeType: s.mimeType || "image/jpeg",
            caption: `[${sliceIdx}] ${sliceLabel}${sliceDims} [sliced]`,
          });
          images_meta.push({
            index: attachedImages.length,
            label: sliceLabel,
            url: fetchUrl,
            width: sliceW,
            height: sliceH,
            sliced: true,
            attached: true,
          });
        }
        continue;
      }

      const sliceUnavailableReason = slicedResult && !slicedResult.sliced && slicedResult.reason && cand.preferSlice ? slicedResult.reason : null;
      const emb = await embedPreviewImpl(got, fetchUrl, { converter: conv, max: MULTI_IMAGE_MAX_BYTES });
      storeImageCache(`embed:${MULTI_IMAGE_MAX_BYTES}:${fetchUrl}`, emb);
      if (emb?.image) {
        const digest = imageDataDigest(emb.image.data);
        if (seenImageData.has(digest)) continue;
        seenImageData.add(digest);
        if (sliceUnavailableReason) {
          notes.push(`Tall-page slicing unavailable (${sliceUnavailableReason}); embedded single scaled image.`);
        }
        const imgW = Number(slicedResult?.width) || cand.width || null;
        const imgH = Number(slicedResult?.height) || cand.height || null;
        const imgIdx = attachedImages.length + 1;
        const imgDims = imgW && imgH ? ` (${imgW}×${imgH})` : "";
        attachedImages.push({
          data: emb.image.data,
          mimeType: emb.image.mimeType,
          caption: `[${imgIdx}] ${cand.label}${imgDims}`,
        });
        images_meta.push({
          index: attachedImages.length,
          label: cand.label,
          url: fetchUrl,
          width: imgW,
          height: imgH,
          sliced: false,
          attached: true,
        });
      } else {
        if (sliceUnavailableReason) {
          notes.push(`Tall-page slicing unavailable (${sliceUnavailableReason}).`);
        }
        notes.push(`${cand.label}: ${emb?.note || "could not embed image"}`);
      }
    }

    // Pixel-derived Design DNA extraction on the primary attached screenshot (fills palette/polarity/accent/dims for ALL sources!)
    let designDna = null;
    if (attachedImages.length > 0 && slicer) {
      try {
        const primaryBuf = Buffer.from(attachedImages[0].data, "base64");
        designDna = await extractImageDesignDna(primaryBuf, { slicer, timeout: 3_500 });
      } catch {
        designDna = null;
      }
    }
    const effectivePalette =
      detail.palette?.length
        ? detail.palette
        : designDna?.palette?.length
          ? designDna.palette.map((p) => `${p.hex} (${p.pct}%)`)
          : [];
    if (designDna?.width && designDna?.height && images_meta[0] && !images_meta[0].width) {
      images_meta[0].width = designDna.width;
      images_meta[0].height = designDna.height;
    }

    const links = [{ uri: detail.url, name: detail.title }];
    if (detail.live_url && canonicalUrlKey(detail.live_url) !== canonicalUrlKey(detail.url)) {
      links.push({ uri: detail.live_url, name: `${detail.title} (live site)` });
    }

    const lines = [
      `# ${detail.title} (${detail.source})`,
      `ref: ${rawRef} · url: ${detail.url}`,
    ];
    if (detail.live_url) lines.push(`live_url: ${detail.live_url}`);
    if (detail.author) lines.push(`author: ${detail.author}`);
    if (effectivePalette.length) lines.push(`palette: ${effectivePalette.join(", ")}`);
    if (designDna?.polarity) {
      const dnaParts = [
        `polarity: ${designDna.polarity}`,
        designDna.surface ? `surface: ${designDna.surface}` : null,
        designDna.accent ? `accent: ${designDna.accent}` : "accent: monochrome/neutral",
        designDna.discipline ? `discipline: ${designDna.discipline}` : null,
        designDna.geometry ? `geometry: ${designDna.geometry}` : null,
      ].filter(Boolean);
      lines.push(`design_dna: ${dnaParts.join(" · ")}`);
    }
    if (detail.tags?.length) lines.push(`tags: ${detail.tags.join(", ")}`);
    if (detail.description) lines.push(`description: ${clipText(detail.description, 400)}`);

    if (images_meta.length) {
      lines.push(`images (${images_meta.length}):`);
      for (const m of images_meta) {
        const dims = m.width && m.height ? ` (${m.width}×${m.height})` : "";
        lines.push(`[${m.index}] ${m.label}${dims}${m.sliced ? " [sliced]" : ""}`);
      }
      const nextStyle = designDna?.polarity === "dark" ? "dark-saas" : "minimal";
      lines.push(
        `taste_brief: Study the pixels before coding — extract (1) surface/border/ink hierarchy + 1 accent from palette, (2) display-to-body type contrast & generous whitespace, (3) focal asymmetry over default 3-card grids → next: discover_kits({ style: "${nextStyle}" }) to commit to ONE cohesive kit.`,
      );
    } else {
      lines.push("images (0): none embedded.");
    }
    if (notes.length) {
      lines.push(`notes: ${notes.join(" ")}`);
    }

    return {
      text: lines.join("\n"),
      images: attachedImages,
      data: {
        ref: rawRef,
        source: detail.source,
        title: detail.title,
        url: detail.url,
        live_url: detail.live_url || null,
        author: detail.author || null,
        description: detail.description || null,
        tags: detail.tags || [],
        palette: effectivePalette,
        images_meta,
        notes,
      },
      links,
    };
  }

  function clearCaches() {
    searchCache.clear();
    detailCache.clear();
    figmaMetaCache.clear();
    braveMetaCache.clear();
    figmaCooldownUntil = 0;
    if (imageCache) {
      for (const key of [...imageCache.keys()]) {
        if (typeof key === "string" && key.startsWith("embed:")) imageCache.delete(key);
      }
    }
  }

  return {
    searchInspiration,
    inspectInspiration,
    clearCaches,
    SOURCES: INSPIRATION_SOURCES,
    KINDS: INSPIRATION_KINDS,
  };
}
