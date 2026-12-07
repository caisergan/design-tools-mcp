// What a mapped page says about itself (brief 30 part 2): the <head> records tools/page-meta.mjs cached, turned into item
// fields at build time. Pure functions plus the cache loader; no network, no LLM (MCP-PLAN decision 8).
//
//   catalog/corpus/sites/<host>/page-meta.json   one record per page url (host without `www.`, url without `#fragment`)
//
// For an item with a url and no description (tools/items.mjs applyPageInfo, after the adapters, before item_fixes):
//   description  the page's meta or og description, whichever is more specific, unless it is boilerplate: the same text on
//                BOILER_MIN or more pages of the host, the site's own line (its catalog description, its homepage's meta),
//                only the title again, or shorter than MIN_WORDS words. The site's name is cut from the end first
//                (" | Admire The Web", " · Kage"). When no description passes, the page title is used if it says more
//                than the item's name (MIN_EXTRA words beyond the name and the site's name).
//   image        the page's og / twitter image, unless the same image is on BOILER_MIN or more pages (a site logo, a banner);
//                a url that answered an image itself is its own image.
//   dead         a page that answered 404 / 410 takes its item out of the catalog (a registry item only loses the url),
//                unless more than DEAD_SHARE of the host's read pages did: that is a changed url scheme, the items stay and
//                the host is reported for a pattern review.
//   elements     an untagged item may take the elements its new description names (whole tokens, tools/tag.mjs rules and
//                gates) — only from the head phrase of its first sentence (what the thing is: "A restrained, single-row
//                navigation bar" of "… that balances …"), one element whose alias is the phrase's head noun, never on hosts whose pattern says `tag_names: false`, never on
//                entries whose type is about assets, fonts or design rules (a "business card mockup" is not a card), nor
//                on galleries of sites and portfolios (descTags).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FILE } from "./lib.mjs";
import { tagItem, tok } from "./tag.mjs";

export const BOILER_MIN = 3;
export const MIN_WORDS = 4;
export const MIN_EXTRA = 2;
export const DEAD_SHARE = 0.2;
const SUFFIX_SHARE = 0.3; // a trailing segment on this share of a host's titles is the site's name
const SITES = join(FILE.corpus, "sites");

export const pageMetaFile = (host) => join(SITES, host, "page-meta.json");
export const pageUrl = (url) => String(url).replace(/#.*$/, "");
export const hostKey = (url) => new URL(url).hostname.toLowerCase().replace(/^www\./, "");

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

// ---------------------------------------------------------------- text (pure)

const STOP = new Set(
  "a an the and or of for to in on with by at as is are be this that from your our its it you we how what all new free best top made using use".split(" "),
);
export const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.…!:;,]+$/, "")
    .trim();
export const words = (s) => String(s || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const SEP = /\s+(?:\||·|•|–|—|-|::|»|\/)\s+/;

/** The first `segment | ...` of a text, or null. */
export function firstSegment(text) {
  const parts = String(text || "").split(SEP);
  return parts.length > 1 ? parts[0].trim() : null;
}

/** The last ` | segment` of a text (separators | · • – — - :: » /), or null. */
export function lastSegment(text) {
  const parts = String(text || "").split(SEP);
  return parts.length > 1 ? parts.at(-1).trim() : null;
}

/**
 * The site-name suffixes/prefixes of a host: trailing or leading segments of its titles, og titles and descriptions
 * that are on SUFFIX_SHARE of its read pages (≥ BOILER_MIN), plus `names` (the entry's name and domain).
 */
export function siteSuffixes(records, names = []) {
  const counts = new Map();
  let n = 0;
  for (const r of records) {
    if (r?.status !== 200) continue;
    n++;
    const seen = new Set();
    for (const t of [r.title, r.og_title, r.description, r.og_description]) {
      const seg = lastSegment(t);
      if (seg && seg.length <= 60) seen.add(norm(seg));
      const head = firstSegment(t);
      if (head && head.length <= 60) seen.add(norm(head));
    }
    for (const s of seen) counts.set(s, (counts.get(s) || 0) + 1);
  }
  const out = new Set(names.map(norm).filter(Boolean));
  for (const [s, c] of counts) if (c >= BOILER_MIN && c >= SUFFIX_SHARE * n) out.add(s);
  return out;
}

/** `text` without the site-name segments it starts or ends with (repeatedly: "Site | X | Templates"). */
export function stripSuffix(text, suffixes) {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  for (;;) {
    const seg = lastSegment(t);
    if (!seg || !suffixes.has(norm(seg))) break;
    t = t.slice(0, t.length - seg.length).replace(new RegExp(`${SEP.source}$`), "").trim();
  }
  for (;;) {
    const seg = firstSegment(t);
    if (!seg || !suffixes.has(norm(seg))) break;
    t = t.slice(seg.length).replace(new RegExp(`^${SEP.source}`), "").trim();
  }
  return t;
}

/**
 * What one host's cache says across its pages: the site suffixes and how often each description, title and image
 * occurs. `names`: the entry's name and domain.
 */
export function hostProfile(pages, { names = [] } = {}) {
  const records = Object.values(pages || {});
  const suffixes = siteSuffixes(records, names);
  const texts = new Map();
  const images = new Map();
  const bump = (m, k) => k && m.set(k, (m.get(k) || 0) + 1);
  for (const r of records) {
    if (r?.status !== 200) continue;
    const seen = new Set([r.description, r.og_description, r.title, r.og_title].map((t) => norm(stripSuffix(t, suffixes))).filter(Boolean));
    for (const t of seen) bump(texts, t);
    bump(images, r.image);
  }
  return { suffixes, texts, images };
}

const extraWords = (text, known) => words(text).filter((w) => !known.has(w) && !STOP.has(w) && !/^\d+$/.test(w));

const SOFT_404_PATTERNS = [
  // Standalone 404 / error headlines (never legitimate descriptions of 404-page design galleries or templates)
  /^(?:error\s+)?404(?:\s*[:\-–—|]\s*(?:not\s+found|page\s+not\s+found|error|this\s+page\b|the\s+page\b|oops\b|sorry\b|we\s+could)|(?:\s+(?:error|page\s+not\s+found|not\s+found))?)$/i,
  /^(?:(?:this\s+|the\s+)?(?:page|component|site|resource|item|document|file|route|content)\s+)?not\s+found$/i,
  /^(?:(?:this\s+|the\s+)?page\s+)?(?:could\s+not|cannot|can['’]?t)\s+be\s+found$/i,
  // Explicit error-page boilerplate messages
  /\b(?:this|the)\s+(?:page|url|link|resource|component|document|site)\s+(?:you(?:'re|\s+are|\s+were)?\s+(?:looking\s+for\s+)?)?(?:could\s+not\s+be\s+found|cannot\s+be\s+found|can['’]?t\s+be\s+found|was\s+not\s+found|is\s+not\s+found|does\s+not\s+exist|doesn['’]?t\s+exist|no\s+longer\s+exists|is\s+(?:currently\s+)?unavailable)\b/i,
  /\bpage\s+(?:could\s+not|cannot|can['’]?t)\s+be\s+found\b/i,
  /\bpage\s+(?:does\s+not|doesn['’]?t)\s+exist\b/i,
  /^(?:sorry[,!]?\s+|oops[,!]?\s+)?we\s+(?:could\s+not|couldn['’]?t|cannot|can['’]?t)\s+find\s+(?:the|this|that)\s+page\b/i,
  /^(?:sorry|oops)[!,.]?\s+(?:this\s+page|the\s+page|that\s+page|something\s+went\s+wrong|page\s+not\s+found)\b/i,
  // HTTP 4xx/5xx, WAF interstitial, and paused/parked placeholder boilerplate
  /^(?:error\s+)?(?:403|500|502|503|504)(?:\s*[:\-–—]?\s*(?:forbidden|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|error))?$/i,
  /^(?:internal\s+server\s+error|service\s+unavailable|bad\s+gateway|gateway\s+timeout|access\s+denied|permission\s+denied|forbidden|just\s+a\s+moment|attention\s+required|checking\s+your\s+browser|something\s+went\s+wrong|page\s+unavailable|site\s+unavailable|deployment\s+paused|temporarily\s+paused|paused|under\s+(?:construction|maintenance))$/i,
  /\b(?:is\s+temporarily\s+paused|deployment\s+paused|parked\s+domain|vercel\s+security\s+checkpoint|verifying\s+your\s+browser|(?:site|page|website)\s+(?:is\s+)?coming\s+soon)\b/i,
];

/** True when `text` is a soft-404 / error-page boilerplate message (not a description of a 404-page design or gallery). */
export function isSoft404Text(text) {
  const clean = String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[.!…\s]+$/, "")
    .trim();
  if (!clean) return false;
  return SOFT_404_PATTERNS.some((re) => re.test(clean));
}

/**
 * The description an item takes from its page record, or { none: why }. `name`: the item's name; `siteLines`: the
 * site's own descriptions (catalog entry, homepage); `siteWords`: the words of the site's name and domain.
 * → { text, from: "description" | "og_description" | "title" | "og_title" } | { none }
 */
export function pageDescription(rec, profile, { name = "", siteLines = [], siteWords = [] } = {}) {
  if (rec?.status !== 200 || rec.wall || rec.type) return { none: "no page" };
  const { suffixes, texts } = profile;
  const lines = new Set(siteLines.map(norm).filter(Boolean));
  const rawTitle = stripSuffix(rec.title, suffixes);
  const rawOgTitle = stripSuffix(rec.og_title, suffixes);
  // If the page's own <title> is a soft-404 error headline (for a non-404 item), reject the whole page's metadata
  // (e.g. jahed.21st.dev returns "Component Not Found" with a generic site meta description).
  if (!/\b(?:404|not[\s-]?found|error)\b/i.test(name) && (isSoft404Text(rawTitle) || isSoft404Text(rawOgTitle))) {
    return { none: "soft-404" };
  }
  const title = norm(rawTitle);
  const ogTitle = norm(rawOgTitle);
  const known = new Set([...words(name), ...siteWords.flatMap(words)]);
  const reasons = [];
  const ok = [];
  for (const from of ["description", "og_description"]) {
    if (!rec[from]) continue;
    const text = stripSuffix(rec[from], suffixes);
    const key = norm(text);
    let why = null;
    if (isSoft404Text(text)) why = "soft-404";
    else if ((texts.get(key) || 0) >= BOILER_MIN) why = "boilerplate";
    else if (lines.has(key)) why = "site line";
    else if (key === title || key === ogTitle || !extraWords(text, new Set([...known, ...words(rec.title), ...words(rec.og_title)])).length) why = "title again";
    else if (words(text).length < MIN_WORDS) why = "too short";
    if (why) reasons.push(why);
    else ok.push({ text, from, freq: texts.get(key) || 0, n: words(text).length });
  }
  if (ok.length) {
    // the more specific one: rarer on the host, then longer
    ok.sort((a, b) => a.freq - b.freq || b.n - a.n);
    return { text: ok[0].text, from: ok[0].from };
  }
  const titles = [];
  for (const from of ["og_title", "title"]) {
    if (!rec[from]) continue;
    const text = stripSuffix(rec[from], suffixes);
    const key = norm(text);
    if (isSoft404Text(text)) {
      reasons.push("soft-404");
      continue;
    }
    if ((texts.get(key) || 0) >= BOILER_MIN || lines.has(key)) continue;
    const extra = extraWords(text, known).length;
    if (extra >= MIN_EXTRA) titles.push({ text, from, extra });
  }
  if (titles.length) {
    titles.sort((a, b) => b.extra - a.extra);
    return { text: titles[0].text, from: titles[0].from };
  }
  return { none: reasons.includes("soft-404") ? "soft-404" : reasons[0] || "no description" };
}

/** The image an item takes from its page record (not a site-wide one), or null. */
export function pageImage(rec, profile) {
  if (rec?.status !== 200 || rec.wall) return null;
  if (rec.type && /^image\//.test(rec.type)) return rec.final || null; // the url answered an image: it is the preview
  if (!rec.image || (profile.images.get(rec.image) || 0) >= BOILER_MIN) return null;
  return rec.image;
}

export const isDead = (rec) => rec?.status === 404 || rec?.status === 410;

/** The first sentence of a description (where a page says what the thing is: "This Card was posted by …"). */
export const firstSentence = (text) => String(text || "").split(/(?<=[.!?])\s+/)[0];

// Where a description's head phrase ends: what follows says what the thing does, holds or is for, not what it is
// ("Notion is a digital workspace | that lets … teams", "Koulen is a Khmer font | for … banner designs").
const HEAD_END = /[;:.!?()–—]|\s(?:that|which|who|whose|with|without|featuring|for|from|where|when|while|to|of|in|inside|on|onto|at|by|via|using|built|made|plus|is|are|was|lets|allows|helps|showing|displaying|across|between|into|over|under|above|below|around|through|showcasing|containing|including|and|or)\s/i;
/** The head phrase of a description's first sentence. */
export const headPhrase = (text) => {
  const s = ` ${firstSentence(text)} `;
  const m = HEAD_END.exec(s.slice(1));
  return (m ? s.slice(1, m.index + 1) : s).trim();
};

// Entry types whose pages describe assets, fonts or rules: the words name what the asset shows, not a UI element.
export const NO_DESC_TAGS = new Set(["asset-library", "icon-set", "font-foundry", "design-rules"]);
// A gallery's pages describe UI only when it collects sections, components or motion; a showcase of sites and portfolios
// describes companies and people ("graphic designer creating … transport maps").
const UI_GALLERY = new Set(["sections", "components", "motion"]);
/** May an entry's items take elements from their page descriptions? */
export const descTags = (entry) =>
  !NO_DESC_TAGS.has(entry?.type) && (entry?.type !== "gallery" || (entry.categories || []).some((c) => UI_GALLERY.has(c)));

// ---------------------------------------------------------------- items

/**
 * Apply the cached page records to one entry's items. `pagesOf(host)` → the host's cache (memoised by the caller).
 * `parent`: the entry; `siteLines`: its own descriptions; `pattern`: its sitemap pattern (tag_names); `overrides`: the tag
 * overrides the entry was tagged under; `reg`: its tag reg. Mutates the items it fills and returns the ones that stay
 * plus what happened: { items, stats: { described: {from: n}, images, dead, tagged: [ids], none: {why: n} }, deadHosts }.
 */
export function applyPageInfo(items, { pagesOf, parent, siteLines = [], pattern = null, overrides, reg = parent?.domain, profiles = new Map() } = {}) {
  const stats = { described: {}, images: 0, dead: 0, dead_urls: 0, tagged: [], none: {} };
  const siteWords = [parent?.name, (parent?.domain || "").replace(/\.[a-z]+$/, "")].filter(Boolean);
  const isWeakItemName = (name) => {
    const s = String(name || "").trim();
    if (!s || s.length <= 2) return true;
    if (/^[a-z]?\d{1,6}$/i.test(s)) return true; // B150, 213, 04
    if (/[0-9a-f]{8}\s+[0-9a-f]{4}/i.test(s) || /[0-9a-f]{8}-[0-9a-f]{4}/i.test(s)) return true; // UUID slug
    return false;
  };
  const isPausedRec = (rec) =>
    rec?.status === 200 &&
    !rec.wall &&
    [rec.title, rec.og_title, rec.description, rec.og_description].some((t) => t && isSoft404Text(stripSuffix(t, new Set(siteWords.map(norm)))));
  const profileOf = (host) => {
    const key = `${parent?.id || ""}|${host}`;
    if (!profiles.has(key)) profiles.set(key, hostProfile(pagesOf(host), { names: siteWords }));
    return profiles.get(key);
  };
  const recOf = (i) => {
    if (!i.url || i.from === "repo-tree" || i.from === "repo-skill") return null;
    let host;
    try {
      host = hostKey(i.url);
    } catch {
      return null;
    }
    const u = pageUrl(i.url);
    const pages = pagesOf(host);
    let rec = pages[u];
    // Existing page-meta caches were keyed without trailing slashes: reuse live (non-404/410) slashless records,
    // but never treat a slashless 404 (e.g. preline.co) as proving the trailing-slash URL is dead.
    if (!rec && u.endsWith("/")) {
      const alt = pages[u.slice(0, -1)];
      if (alt && !isDead(alt)) rec = alt;
    }
    return rec ? { host, rec } : null;
  };
  // dead pages per host: a host past DEAD_SHARE keeps its items (a changed url scheme, reported)
  const read = new Map();
  const dead = new Map();
  for (const i of items) {
    const r = recOf(i);
    if (!r || !(r.rec.status > 0)) continue;
    read.set(r.host, (read.get(r.host) || 0) + 1);
    if (isDead(r.rec)) dead.set(r.host, (dead.get(r.host) || 0) + 1);
  }
  const deadHosts = [...dead].filter(([h, n]) => n > DEAD_SHARE * read.get(h)).map(([host, n]) => ({ host, dead: n, read: read.get(host) }));
  const keepDead = new Set(deadHosts.map((d) => d.host));
  const tagNames = pattern?.tag_names !== false && descTags(parent);
  const out = [];
  for (const i of items) {
    const r = recOf(i);
    if (!r) {
      out.push(i);
      continue;
    }
    if (isDead(r.rec) && !keepDead.has(r.host)) {
      if (i.from === "registry") {
        delete i.url; // the component stays, its page is gone
        stats.dead_urls++;
        out.push(i);
      } else stats.dead++;
      continue;
    }
    if (i.from !== "registry" && isPausedRec(r.rec)) {
      stats.dead++;
      continue;
    }
    out.push(i);
    const profile = profileOf(r.host);
    if (i.from !== "registry" && isWeakItemName(i.name)) {
      const cleanTitle = stripSuffix(r.rec.og_title || r.rec.title || "", profile.suffixes);
      if (cleanTitle && cleanTitle.length >= 3 && cleanTitle.length <= 90 && !isSoft404Text(cleanTitle) && (profile.texts.get(norm(cleanTitle)) || 0) < BOILER_MIN) {
        i.name = cleanTitle;
      }
    }
    if (!i.image) {
      const img = pageImage(r.rec, profile);
      if (img) {
        i.image = img;
        stats.images++;
      }
    }
    if (i.description) continue;
    const d = pageDescription(r.rec, profile, { name: i.name, siteLines, siteWords });
    if (!d.text) {
      stats.none[d.none] = (stats.none[d.none] || 0) + 1;
      continue;
    }
    i.description = d.text;
    i.desc_from = "page"; // indexed in its own field (tools/search.mjs `page`)
    stats.described[d.from] = (stats.described[d.from] || 0) + 1;
    if (!tagNames || i.elements?.length || (d.from !== "description" && d.from !== "og_description")) continue;
    const head = headPhrase(d.text);
    const t = tagItem({ reg, name: "", title: "", description: head, type: i.type || "" }, { useDesc: true, overrides });
    // one element, named by the phrase's head noun: its alias ends the phrase or one word before ("stacked avatar row";
    // not "gift card management interface", not a phrase naming two elements)
    const last = tok(head).length;
    if (t.elements.length !== 1 || !t.hits.some((h) => h.el === t.elements[0] && h.span[1] >= last - 1)) continue;
    i.elements = t.elements;
    i.variants = t.variants;
    stats.tagged.push(i.id);
  }
  return { items: out, stats, deadHosts };
}
