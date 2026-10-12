#!/usr/bin/env bun
// Screenshots (MCP-PLAN 6.6, decision 5: opt-in, capped): a 1280×800 above-the-fold picture of the visual entries that
// have no preview image (6.5), for get_resource include_preview. A local tool: the server only reads what it writes.
//
//   bun tools/screenshot.mjs --plan [--max 300] [--only <id,…>]   the selection table, no browser, no network
//   bun tools/screenshot.mjs [--max 300] [--only <id,…>]          shoot what is not shot yet (resumable)
//   bun tools/screenshot.mjs --stale <days>                       …and again what was taken more than <days> ago (monthly)
//   bun tools/screenshot.mjs --retry                              …and again what has a reason instead of an image
//   --facts prints what the page said about itself (the input of the wall / blank rules)
//
// Headless Chrome through chrome-devtools-axi, in its own session (CHROME_DEVTOOLS_AXI_SESSION=catalog-shot; never the
// user's browser). Per entry: robots.txt, open, settle, hide consent banners with CSS, read the page's facts (walls,
// parked and error pages are not shot), screenshot as webp, then the image's statistics (a flat picture is blank) and,
// over 200 kB, a re-encode at a lower quality, both in an about:blank page of the same browser. One page at a time,
// ≥ 1 s apart per host. Writes catalog/corpus/sites/<domain>/screenshots/<id>.webp and catalog/corpus/screenshots.json.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FILE, OUT, loadJSON } from "./lib.mjs";

export const SHOT_MAX = 300; // decision 5
export const SHOT_MAX_BYTES = 200_000;
export const VIEWPORT = { w: 1280, h: 800 };
export const SESSION = "catalog-shot";
const AXI = "chrome-devtools-axi";
const ITEMS_DIR = join(OUT, "items"); // catalog/items/<entry id>.json exists when the entry has items
const UA = "Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)";
const ROBOTS_AGENT = "design-tools-catalog";
const HOST_GAP_MS = 1_000; // ≤ 1 page/s per host
const SETTLE = { minWait: 1_200, quietMs: 800, maxWait: 12_000 }; // in the page, after `open` returns
const REENCODE = [0.7, 0.6, 0.5, 0.4]; // webp qualities tried when the CLI's (80) is over SHOT_MAX_BYTES

// ---------------------------------------------------------------- which entries

/** Owner decision: never fetched by any tool (briefs 11, 23, 24). */
export const DISABLED_HOSTS = ["land-book.com", "ui8.net", "saasframe.io"];
/** A social, chat or code-hosting page is not a design. */
const NOT_DESIGN_HOSTS = ["github.com", "gist.github.com", "linkedin.com", "discord.gg", "discord.com", "x.com", "twitter.com", "reddit.com", "youtube.com", "instagram.com", "facebook.com", "threads.net"];
// Phase 2B record types: what an agent looks at vs what it reads or runs
const VISUAL_TYPES = new Set(["gallery", "template", "component-library", "block-library", "design-system", "registry", "font-foundry", "icon-set", "asset-library"]);
const NON_VISUAL_TYPES = new Set(["article", "course", "tool", "directory", "app", "agent-skill", "design-rules", "plugin"]);
// an entry without a record (or a generator) is judged by its first category
const VISUAL_CATEGORIES = new Set(["components", "sections", "inspiration", "templates", "motion", "fonts", "icons", "color-effects", "layout", "media", "registries"]);
const ORIGIN_RANK = ["curated", "awesome-lists", "x-community"];

const onHost = (host, list) => list.some((h) => host === h || host.endsWith(`.${h}`));
const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** Why an entry is not a screenshot target, or null when it is one. */
export function targetProblem(e) {
  const host = hostOf(e.url);
  if (e.kind === "repo") return "repo";
  if (onHost(host, DISABLED_HOSTS)) return "disabled host";
  if (onHost(host, NOT_DESIGN_HOSTS)) return "social / code-hosting page";
  if (typeof e.probe?.preview?.url === "string") return "has a preview image";
  if (["dead", "repo-gone"].includes(e.reach?.reason) || e.metadata === "dead") return "dead";
  if (NON_VISUAL_TYPES.has(e.type)) return `type ${e.type}`;
  if (VISUAL_TYPES.has(e.type)) return null;
  const first = e.categories?.[0];
  return VISUAL_CATEGORIES.has(first) ? null : `category ${first || "none"}`;
}

const originRank = (e) => {
  const o = e.origins || [e.origin];
  const r = ORIGIN_RANK.findIndex((x) => o.includes(x));
  return r < 0 ? ORIGIN_RANK.length : r;
};
const hasRecord = (e) => ["ok", "partial", "login-required"].includes(e.metadata);

/** Days since an ISO time, Infinity when there is none. */
const ageDays = (iso, now) => {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? (now - t) / 86_400_000 : Infinity;
};

/**
 * The capped selection, in order (curated, then awesome-lists, then x-community; entries with items or a record first,
 * then by mentions and id), each with what this run does to it: `new`, `done` (kept), `stale` or `retry` (shot again).
 * `hasItems(id)` says whether catalog/items/<id>.json exists. `only` picks ids (still through the target rules).
 */
export function selectTargets(entries, { hasItems = () => false, manifest = {}, max = SHOT_MAX, only = null, stale = null, retry = false, now = Date.now() } = {}) {
  const excluded = {};
  const pool = [];
  for (const e of entries) {
    if (only && !only.includes(e.id)) continue;
    const why = targetProblem(e);
    if (why) excluded[why.replace(/^(type|category) .*/, "$1 not visual")] = (excluded[why.replace(/^(type|category) .*/, "$1 not visual")] || 0) + 1;
    else pool.push(e);
  }
  const rich = (e) => (hasItems(e.id) || hasRecord(e) ? 0 : 1);
  pool.sort((a, b) => originRank(a) - originRank(b) || rich(a) - rich(b) || (b.mentions || 0) - (a.mentions || 0) || a.id.localeCompare(b.id));
  const targets = pool.slice(0, max).map((e) => {
    const row = manifest[e.id];
    let action = "new";
    if (row) action = stale !== null && ageDays(row.taken_at, now) > stale ? "stale" : retry && row.reason ? "retry" : "done";
    return { entry: e, action, row: row || null };
  });
  return { targets, candidates: pool.length, excluded };
}

// ---------------------------------------------------------------- the manifest

/** Rows of this run over the stored ones: an entry's newest row wins, entries not shot this run keep theirs. */
export const mergeManifest = (stored, fresh) => Object.fromEntries(Object.entries({ ...(stored || {}), ...fresh }).sort(([a], [b]) => a.localeCompare(b)));

/** Written whole to a temporary file and renamed, so a server reading it (hot reload) never sees half of it. */
function saveManifest(rows, file = FILE.screenshots) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Where an entry's screenshot lives, relative to the manifest's folder (catalog/corpus/). */
export const shotFile = (e) => `sites/${e.domain}/screenshots/${e.id}.webp`;

// ---------------------------------------------------------------- robots.txt (RFC 9309)

/** robots.txt → groups of { agents: [lowercase tokens], rules: [{ allow, path }] }. */
export function parseRobots(text) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if (key === "allow" || key === "disallow") {
      lastWasAgent = false;
      if (cur && value) cur.rules.push({ allow: key === "allow", path: value });
    } else lastWasAgent = false;
  }
  return groups;
}

/** A robots path pattern (`*` any run, a closing `$` the end) as a RegExp over path + query. */
function robotsPattern(p) {
  const end = p.endsWith("$");
  const body = (end ? p.slice(0, -1) : p).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}${end ? "$" : ""}`);
}

/** May `agent` fetch `url` under these groups? A group naming the agent replaces `*`; the longest matching rule wins, allow on a tie. */
export function robotsAllows(groups, url, agent = ROBOTS_AGENT) {
  const u = new URL(url);
  const target = (u.pathname || "/") + u.search;
  const mine = groups.filter((g) => g.agents.includes(agent.toLowerCase())); // the product token, case-insensitive (RFC 9309 2.2.1)
  const rules = (mine.length ? mine : groups.filter((g) => g.agents.includes("*"))).flatMap((g) => g.rules);
  let best = null;
  for (const r of rules) {
    if (!robotsPattern(r.path).test(target)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

/** An answer for robots.txt ({ status, text }) → { ok } or { reason, detail }. 4xx = no rules; 5xx = do not crawl (RFC 9309 2.3.1). */
export function robotsVerdict({ status, text }, url) {
  if (status >= 500) return { reason: "robots", detail: `robots.txt answers HTTP ${status}` };
  if (status >= 400) return { ok: true };
  return robotsAllows(parseRobots(String(text || "").slice(0, 500_000)), url) ? { ok: true } : { reason: "robots", detail: "robots.txt disallows it" };
}

/**
 * robots.txt of the url's origin. Read with fetch; a host that drops that connection (some refuse non-browser clients)
 * is asked through the browser instead. No answer from either: the site is unreachable.
 */
async function robotsCheck(url) {
  const robots = `${new URL(url).origin}/robots.txt`;
  try {
    const res = await fetch(robots, { redirect: "follow", headers: { "user-agent": UA }, signal: AbortSignal.timeout(10_000) });
    return robotsVerdict({ status: res.status, text: res.status < 400 ? await res.text().catch(() => "") : "" }, url);
  } catch {
    /* ask the browser */
  }
  await paced(robots);
  const got = await runScript(
    `const o = await page.open(${JSON.stringify(robots)});
const text = await page.eval(() => (document.body ? document.body.innerText : "").slice(0, 500000));
console.log("SHOT " + JSON.stringify({ url: o.url, status: o.status, text }));`,
    60_000,
  );
  if (got.error || /^chrome-error:/.test(got.url || "") || !got.status) return { reason: "error", detail: `unreachable (robots.txt: ${String(got.error || got.url || "no answer").slice(0, 120)})` };
  return robotsVerdict(got, url);
}

// ---------------------------------------------------------------- what the page is

// A bot challenge or a login in front of the page. Markers are DOM selectors (language-independent; the page's text is
// localised), titles are the English and the headless browser's own.
export const WALL_SELECTORS = [
  "#challenge-form",
  "#challenge-running",
  "#cf-challenge-running",
  ".cf-browser-verification",
  "#cf-please-wait",
  "iframe[src*='challenges.cloudflare.com']",
  "script[src*='/cdn-cgi/challenge-platform/']",
  "#px-captcha",
  "iframe[src*='captcha-delivery.com']",
  "#sec-if-cpt-container",
  "#ddos-guard",
];
const WALL_TITLE = /^(just a moment|attention required|access denied|security check|vercel security checkpoint|ddos-guard|checking your browser|verifying you are human|one more step|please wait)\b|captcha|are you a robot|bot verification/i;
const WALL_TEXT = /verify(ing)? (that )?you are (a )?human|checking (if the site connection is secure|your browser)|enable javascript and cookies to continue|press (&|and) hold|performing security verification/i;
const CAPTCHA_SELECTORS = ["iframe[src*='hcaptcha.com']", "iframe[src*='recaptcha']", ".g-recaptcha", ".h-captcha", ".cf-turnstile"];
const LOGIN_PATH = /\/(log-?in|sign-?in|signin|auth|sso|session\/new|users\/sign_in|account\/login)(\/|$|\?)/i;
// A parked or for-sale domain: what the page says, or the parking service it ended up on.
const PARKED_TEXT = /(this|the) domain (name )?(is|may be) (for sale|available|parked)|buy this domain|domain (is )?for sale|this domain has (been registered|expired)|parked (free|domain)|is parked free|courtesy of godaddy|hugedomains|domain parking|make an offer on this domain|the domain .{0,60} is for sale/i;
const PARKING_HOSTS = ["sedoparking.com", "parkingcrew.net", "bodis.com", "dan.com", "afternic.com", "hugedomains.com", "sedo.com", "undeveloped.com", "parklogic.com", "above.com", "domainmarket.com", "atom.com", "spaceship.com"];
// An error page: a host's own "not found", a dead deployment, the browser's error page.
const ERROR_TEXT = /^(404|403|500|502|503)\b|page not found|not found|bad gateway|service (temporarily )?unavailable|application error|deployment[_ ]not[_ ]found|deployment (has been|is) (paused|disabled)|site not found|there isn.t a github pages site here|no such app|this site can.t be reached|err_[a-z_]+|internal server error|this page could not be found|domain (is )?not configured|project not found|web server is down|origin is unreachable|no site configured at this address|account (has been )?suspended/i;

/**
 * The facts `pageFacts` read in the page → { reason, detail } when it must not be shot (walled, parked, error, blank), else
 * null. Pure: the tests feed it fixtures. `entryUrl` is the catalog url and `entryText` its name and description: an entry
 * that is a login page (or a login block demo) shows a login form as its content, not as a wall.
 */
export function pageProblem(f, entryUrl = "", entryText = "") {
  if (!f || typeof f !== "object") return { reason: "error", detail: "the page returned no facts" };
  const url = String(f.url || "");
  if (/^chrome-error:|^about:blank/.test(url)) return { reason: "error", detail: "the page did not load (DNS, TLS or connection)" };
  const title = String(f.title || "").trim();
  const text = String(f.text || "");
  const length = Number(f.textLength) || 0;
  if ((f.walls || []).length) return { reason: "walled", detail: `bot challenge (${f.walls[0]})` };
  if (WALL_TITLE.test(title) || (length < 1_500 && WALL_TEXT.test(text))) return { reason: "walled", detail: `bot challenge ("${title.slice(0, 60) || text.slice(0, 60)}")` };
  if ([401, 403, 407, 429].includes(f.status)) return { reason: "walled", detail: `HTTP ${f.status}` };
  if ((f.captchas || []).length && length < 800) return { reason: "walled", detail: `captcha (${f.captchas[0]})` };
  let path = "";
  try {
    path = new URL(url).pathname + new URL(url).search;
  } catch {
    /* no url: no path rule */
  }
  const isLoginEntry = LOGIN_PATH.test(entryUrl) || /\b(log-?in|sign-?in|sign-?up|auth(entication)?)\b/i.test(entryText);
  if (LOGIN_PATH.test(path) && !isLoginEntry) return { reason: "walled", detail: `login (${path.slice(0, 60)})` };
  if (f.passwords > 0 && length < 800 && !isLoginEntry) return { reason: "walled", detail: "login form" };
  if (onHost(hostOf(url), NOT_DESIGN_HOSTS) && !onHost(hostOf(entryUrl), NOT_DESIGN_HOSTS)) return { reason: "redirected", detail: `to ${url.slice(0, 100)}` };
  if (onHost(hostOf(url), PARKING_HOSTS) || PARKED_TEXT.test(`${title}\n${text.slice(0, 3_000)}`)) return { reason: "parked", detail: title.slice(0, 80) || "parked domain" };
  if (Number(f.status) >= 400) return { reason: "error", detail: `HTTP ${f.status}${title ? ` (${title.slice(0, 60)})` : ""}` };
  if (ERROR_TEXT.test(title) && length < 2_000) return { reason: "error", detail: `error page ("${title.slice(0, 60)}")` };
  if (length < 600 && ERROR_TEXT.test(text.slice(0, 600))) return { reason: "error", detail: `error page ("${text.replace(/\s+/g, " ").trim().slice(0, 60)}")` };
  // a few words (a one-button demo) are content: the screenshot's statistics judge those (imageProblem)
  if (length < 5 && !(f.media > 0)) return { reason: "blank", detail: `no text and no images (${length} chars)` };
  return null;
}

/** The screenshot's statistics (`imageStats`, luma standard deviation and the share of its most common color) → blank or null. */
export function imageProblem(s) {
  if (!s || !(s.w > 0)) return { reason: "error", detail: "the screenshot could not be decoded" };
  if (s.dominant >= 0.995 || s.sd < 1.5) return { reason: "blank", detail: `one flat color (sd ${s.sd.toFixed(1)}, ${(s.dominant * 100).toFixed(1)}% one color)` };
  return null;
}

// ---------------------------------------------------------------- consent banners

// Hidden with injected CSS (display:none), never clicked: the common consent managers' containers.
export const CONSENT_SELECTORS = [
  "#onetrust-banner-sdk", "#onetrust-consent-sdk", ".onetrust-pc-dark-filter",
  "#CybotCookiebotDialog", "#CybotCookiebotDialogBodyUnderlay",
  "#usercentrics-root", "#usercentrics-cmp-ui", "#uc-banner",
  "#didomi-host", ".didomi-popup-backdrop",
  ".qc-cmp2-container", "#qc-cmp2-container", ".fc-consent-root", "[id^='sp_message_container']",
  "#truste-consent-track", "#consent_blackbar", ".truste_overlay", ".truste_box_overlay",
  ".osano-cm-window", ".osano-cm-dialog", "#iubenda-cs-banner", ".iubenda-cs-container",
  "#klaro", ".klaro", "#cmpbox", "#cmpbox2", ".cmpboxBG", "#cookiescript_injected", "#cookiescript_injected_wrapper",
  ".cky-consent-container", ".cky-overlay", "#cookie-law-info-bar", ".cli-modal-backdrop", "#moove_gdpr_cookie_info_bar",
  "#cookie-notice", ".cookie-notice", "#hs-eu-cookie-confirmation", "#termly-code-snippet-support",
  ".cc-window", ".cc-banner", "#cc-main", "#cc--main", ".cc_banner-wrapper", "#gdpr-cookie-message",
  "#cookieConsent", "#cookie-consent", ".cookie-consent", "#cookie-banner", ".cookie-banner", "#cookies-banner",
  ".cookies-banner", "#cookieBanner", ".cookieBanner", ".js-cookie-consent", "[aria-label='cookieconsent']",
  "#axeptio_overlay", "#tarteaucitronRoot", "#cookie-bar", ".cookie-bar", ".cmplz-cookiebanner", "#BorlabsCookieBox",
  "#ccc", "#ccc-overlay", "#shopify-pc__banner", "[data-cookiebanner]", "[data-cookie-banner]", "[fs-cc='banner']",
  "[data-framer-name*='cookie' i]", "[class*='CookieBanner']", "[class*='cookie-popup']",
];

/**
 * Runs in the page (chrome-devtools-axi `run` → page.eval): settle, hide consent banners, read the facts pageProblem
 * judges. Settled = fonts loaded, the images in view complete and no new resource for `quietMs`, after `minWait`; at most
 * `maxWait`. Self-contained: it is sent as source.
 */
export async function pageFacts(o) {
  const t0 = performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastResource = performance.now();
  try {
    new PerformanceObserver(() => (lastResource = performance.now())).observe({ type: "resource" });
  } catch (e) {
    /* no observer: the quiet check only waits for fonts and images */
  }
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const visible = (el) => {
    if (!inView(el)) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0.05;
  };
  while (document.readyState === "loading" && performance.now() - t0 < o.maxWait) await sleep(100);
  await sleep(o.minWait);
  let settled = false;
  while (performance.now() - t0 < o.maxWait) {
    const imgs = [...document.images].filter(inView);
    const ready = (!document.fonts || document.fonts.status === "loaded") && imgs.every((i) => i.complete);
    if (ready && performance.now() - lastResource >= o.quietMs) {
      settled = true;
      break;
    }
    await sleep(100);
  }
  // consent banners: the known containers by CSS, then fixed boxes that talk about cookies and offer a button
  const known = o.consent.filter((sel) => {
    try {
      return [...document.querySelectorAll(sel)].some(visible);
    } catch (e) {
      return false;
    }
  });
  const style = document.createElement("style");
  style.textContent = `${o.consent.join(",\n")} { display: none !important; }`;
  (document.head || document.documentElement).appendChild(style);
  let heuristic = 0;
  const words = /\b(cookies?|consent|gdpr|ccpa|we use (cookies|tracking)|privacy (settings|preferences|choices))\b/i;
  const buttons = /^(accept|accept all|allow|allow all|agree|i agree|got it|ok|okay|reject|reject all|decline|deny|manage|preferences|settings|customi[sz]e)\b/i;
  const all = document.body ? [...document.body.querySelectorAll("*")].slice(0, 5000) : [];
  for (const el of all) {
    const cs = getComputedStyle(el);
    if ((cs.position !== "fixed" && cs.position !== "sticky") || !visible(el)) continue;
    const text = (el.innerText || "").trim();
    if (text.length > 2_000 || !words.test(text)) continue;
    if (![...el.querySelectorAll("button, a, [role=button], input[type=button], input[type=submit]")].some((b) => buttons.test((b.innerText || b.value || "").trim()))) continue;
    el.style.setProperty("display", "none", "important");
    heuristic++;
  }
  if (known.length || heuristic) await sleep(300);
  const found = (sels) =>
    sels.filter((sel) => {
      try {
        return document.querySelector(sel) !== null;
      } catch (e) {
        return false;
      }
    });
  let media = 0;
  for (const el of document.querySelectorAll("img, svg, canvas, video, picture, iframe, object, embed")) {
    if (media >= 50) break;
    const r = el.getBoundingClientRect();
    if (r.width * r.height >= 64 * 64 && visible(el)) media++;
  }
  for (const el of all) {
    if (media >= 50) break;
    const r = el.getBoundingClientRect();
    if (r.width * r.height < 100 * 100 || !inView(el)) continue;
    if (getComputedStyle(el).backgroundImage.includes("url(")) media++;
  }
  const text = document.body ? document.body.innerText || "" : "";
  const nav = performance.getEntriesByType("navigation")[0];
  return JSON.stringify({
    url: location.href,
    status: nav && nav.responseStatus ? nav.responseStatus : null,
    title: document.title || "",
    text: text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").slice(0, 3_000),
    textLength: text.trim().length,
    html: document.documentElement.outerHTML.length,
    media,
    passwords: [...document.querySelectorAll("input[type=password]")].filter(visible).length,
    walls: found(o.walls),
    captchas: found(o.captchas),
    consent: { known: known.slice(0, 5), heuristic },
    settle: { ms: Math.round(performance.now() - t0), settled },
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
  });
}

/**
 * Runs in an about:blank page: decodes the screenshot, measures it (luma sd, the most common 4-bit color's share, on
 * every 4th pixel) and, when it is over `max` bytes, re-encodes it as webp at the first quality that fits.
 */
export async function imageStats(src, max, qualities) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const counts = new Map();
  let n = 0;
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < d.length; i += 16) {
    const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += y;
    sq += y * y;
    n++;
    const k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const mean = sum / n;
  const out = { w: c.width, h: c.height, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)), dominant: Math.max(...counts.values()) / n, reencoded: null };
  const bytes = Math.floor(((src.length - src.indexOf(",") - 1) * 3) / 4);
  if (bytes > max)
    for (const q of qualities) {
      const url = c.toDataURL("image/webp", q);
      out.reencoded = { quality: q, data: url.slice(url.indexOf(",") + 1) };
      if (((url.length - url.indexOf(",") - 1) * 3) / 4 <= max) break;
    }
  return JSON.stringify(out);
}

// ---------------------------------------------------------------- the browser (chrome-devtools-axi)

const AXI_ENV = {
  ...process.env,
  CHROME_DEVTOOLS_AXI_SESSION: SESSION,
  // the sites in English where they can, whatever this machine's locale is
  CHROME_DEVTOOLS_AXI_CHROME_ARGS: "--lang=en-US --accept-lang=en-US,en --hide-scrollbars --mute-audio",
};
delete AXI_ENV.CHROME_DEVTOOLS_AXI_AUTO_CONNECT; // never the user's Chrome
delete AXI_ENV.CHROME_DEVTOOLS_AXI_BROWSER_URL;
delete AXI_ENV.CHROME_DEVTOOLS_AXI_USER_DATA_DIR;

async function axi(args, { stdin, timeout = 60_000 } = {}) {
  const proc = Bun.spawn([AXI, ...args], { env: AXI_ENV, stdin: stdin ? Buffer.from(stdin) : "ignore", stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const firstLine = (r) => (r.err || r.out).trim().split("\n")[0] || `exit ${r.code}`;

/** A `run` script that prints its result on a `SHOT ` line → the parsed value, or { error }. */
async function runScript(body, timeout) {
  const script = `try {\n${body}\n} catch (e) { console.log("SHOT " + JSON.stringify({ error: String((e && e.message) || e).slice(0, 300) })); }`;
  const r = await axi(["run"], { stdin: script, timeout });
  const line = r.out.split("\n").find((l) => l.startsWith("SHOT "));
  if (!line) return { error: `run printed no result (exit ${r.code}${r.code === null || r.code === 137 ? ", killed after the timeout" : ""}): ${firstLine(r).slice(0, 200)}` };
  try {
    const v = JSON.parse(line.slice(5));
    return typeof v === "string" ? JSON.parse(v) : v;
  } catch {
    return { error: "run printed an unreadable result" };
  }
}

/** A fresh headless browser for this session, one selected tab at 1280×800. */
async function startBrowser() {
  await axi(["stop"], { timeout: 20_000 }).catch(() => {});
  const started = await axi(["start"], { timeout: 60_000 });
  if (started.code !== 0) throw new Error(`${AXI} start failed: ${firstLine(started)}`);
  await selectTab();
}

async function selectTab() {
  const pages = await axi(["pages"], { timeout: 20_000 });
  const id = /^\s*(\d+),/m.exec(pages.out)?.[1];
  if (!id) throw new Error(`${AXI} pages: no tab (${firstLine(pages)})`);
  const sel = await axi(["selectpage", id], { timeout: 20_000 });
  if (sel.code !== 0) throw new Error(`${AXI} selectpage ${id}: ${firstLine(sel)}`);
  const size = await axi(["resize", String(VIEWPORT.w), String(VIEWPORT.h)], { timeout: 20_000 });
  if (size.code !== 0) throw new Error(`${AXI} resize: ${firstLine(size)}`);
}

const blank = () => runScript(`await page.open("about:blank"); console.log("SHOT " + JSON.stringify({ ok: true }));`, 30_000);

/** Open → settle → facts. A navigation timeout is not fatal: what has loaded by then is judged. */
async function openAndRead(url) {
  const opts = { ...SETTLE, consent: CONSENT_SELECTORS, walls: WALL_SELECTORS, captchas: CAPTCHA_SELECTORS };
  return runScript(
    `let opened = null;
try { opened = await page.open(${JSON.stringify(url)}); } catch (e) { opened = { error: String((e && e.message) || e) }; }
// a challenge or a client-side redirect can navigate while the facts are read: read them again, at most twice
let facts = null, failed = null;
for (let i = 0; i < 3 && !facts; i++) {
  try { facts = JSON.parse(await page.eval(${JSON.stringify(`(${pageFacts.toString()})(${JSON.stringify(opts)})`)})); }
  catch (e) { failed = e; await new Promise((r) => setTimeout(r, 2000)); }
}
if (!facts) throw failed;
// an empty page may still be rendering: one more look before it is called blank
if (facts.textLength < 5 && !facts.media) {
  await new Promise((r) => setTimeout(r, 3000));
  try { facts = JSON.parse(await page.eval(${JSON.stringify(`(${pageFacts.toString()})(${JSON.stringify({ ...opts, minWait: 0 })})`)})); facts.looked_twice = true; } catch (e) { /* keep the first look */ }
}
facts.open = opened;
console.log("SHOT " + JSON.stringify(facts));`,
    90_000,
  );
}

/** The screenshot file → stats (+ a smaller re-encode when it is over SHOT_MAX_BYTES), in an about:blank page. */
async function measure(file) {
  const src = `data:image/webp;base64,${readFileSync(file).toString("base64")}`;
  return runScript(
    `await page.open("about:blank");
console.log("SHOT " + await page.eval(${JSON.stringify(`(${imageStats.toString()})(${JSON.stringify(src)}, ${SHOT_MAX_BYTES}, ${JSON.stringify(REENCODE)})`)}));`,
    60_000,
  );
}

// ---------------------------------------------------------------- one entry

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastHit = new Map();

async function paced(url) {
  const host = hostOf(url);
  const wait = (lastHit.get(host) || 0) + HOST_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastHit.set(host, Date.now());
}

/** One entry → its manifest row (+ stats for the run's report). Writes the webp only for a good shot. */
async function shoot(e, tmp) {
  const at = () => new Date().toISOString();
  const fail = (reason, detail, extra = {}) => ({ row: { file: null, url: e.url, taken_at: at(), reason, detail }, ...extra });
  const robots = await robotsCheck(e.url);
  if (!robots.ok) return fail(robots.reason, robots.detail);
  await paced(e.url);
  const t0 = Date.now();
  const facts = await openAndRead(e.url);
  if (facts.error) {
    await selectTab().catch(() => {});
    return fail("error", `browser: ${facts.error}`);
  }
  const why = pageProblem(facts, e.url, `${e.name || ""} ${e.desc || ""}`);
  if (why) {
    await blank();
    return fail(why.reason, why.detail, { facts });
  }
  // a killed capture can leave the tab at another size (seen once: 1200×2029 for the next nine pages)
  const vp = facts.viewport || {};
  if (vp.w !== VIEWPORT.w || vp.h !== VIEWPORT.h || vp.dpr !== 1) {
    await axi(["resize", String(VIEWPORT.w), String(VIEWPORT.h)], { timeout: 20_000 });
    await sleep(1_000);
  }
  const raw = join(tmp, `${e.id}.webp`);
  rmSync(raw, { force: true });
  let shot = await axi(["screenshot", raw, "--format", "webp"], { timeout: 45_000 });
  if (shot.code !== 0 || !existsSync(raw)) {
    await sleep(2_000); // a busy page (WebGL, video) can stall one capture
    shot = await axi(["screenshot", raw, "--format", "webp"], { timeout: 45_000 });
  }
  if (shot.code !== 0 || !existsSync(raw)) {
    await blank();
    return fail("error", `screenshot failed: ${firstLine(shot).slice(0, 160)}`, { facts });
  }
  const stats = await measure(raw);
  if (stats.error) return fail("error", `could not measure the screenshot: ${stats.error}`, { facts });
  if (stats.w !== VIEWPORT.w || stats.h !== VIEWPORT.h) {
    await selectTab().catch(() => {}); // back to one tab at 1280×800 for the next entry
    return fail("error", `the screenshot is ${stats.w}×${stats.h}, not ${VIEWPORT.w}×${VIEWPORT.h}`, { facts, stats });
  }
  const flat = imageProblem(stats);
  if (flat) return fail(flat.reason, flat.detail, { facts, stats });
  const data = stats.reencoded ? Buffer.from(stats.reencoded.data, "base64") : readFileSync(raw);
  if (data.length > SHOT_MAX_BYTES) return fail("too-big", `${Math.ceil(data.length / 1000)} kB even at webp quality ${REENCODE.at(-1)}`, { facts, stats });
  const rel = shotFile(e);
  const out = join(dirname(FILE.screenshots), rel);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, data);
  const row = { file: rel, url: e.url, taken_at: at(), bytes: data.length, w: stats.w, h: stats.h };
  if (hostOf(facts.url) && hostOf(facts.url) !== hostOf(e.url)) row.final_url = facts.url;
  if (stats.reencoded) row.quality = stats.reencoded.quality;
  return { row, facts, stats, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- CLI

const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};

function planTable(sel) {
  const lines = sel.targets.map(({ entry: e, action, row }, n) => {
    const origin = ORIGIN_RANK[originRank(e)] || "other";
    const what = e.type || e.categories?.[0] || "?";
    const last = row ? ` · last: ${row.reason ? `${row.reason}` : `${Math.ceil(row.bytes / 1000)} kB`} ${String(row.taken_at).slice(0, 10)}` : "";
    return `${String(n + 1).padStart(3)}  ${action.padEnd(5)}  ${origin.padEnd(13)}  ${what.padEnd(17)}  ${e.id}  ${e.url}${last}`;
  });
  return lines.join("\n");
}

if (import.meta.main) {
  const entries = loadJSON(FILE.catalog)?.items;
  if (!Array.isArray(entries)) throw new Error(`${FILE.catalog} is missing — bun tools/build.mjs first`);
  const manifest = loadJSON(FILE.screenshots, {}) || {};
  const max = arg("--max") ? Number(arg("--max")) : SHOT_MAX;
  if (!(max > 0 && max <= SHOT_MAX)) throw new Error(`--max must be 1–${SHOT_MAX} (decision 5)`);
  const stale = arg("--stale") !== undefined ? Number(arg("--stale")) : null;
  if (stale !== null && !(stale >= 0)) throw new Error("--stale takes a number of days");
  const sel = selectTargets(entries, {
    hasItems: (id) => existsSync(join(ITEMS_DIR, `${id}.json`)),
    manifest,
    max,
    only: arg("--only")?.split(",").map((s) => s.trim()).filter(Boolean) || null,
    stale,
    retry: process.argv.includes("--retry"),
  });
  const todo = sel.targets.filter((t) => t.action !== "done");
  const byAction = Object.entries(Object.groupBy(sel.targets, (t) => t.action)).map(([k, v]) => `${k} ${v.length}`).join(" · ");
  console.log(`screenshots: ${sel.candidates} candidates → ${sel.targets.length} selected (cap ${max}) · ${byAction || "nothing"}`);
  console.log(`excluded: ${Object.entries(sel.excluded).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ")}`);
  if (process.argv.includes("--plan")) {
    console.log(planTable(sel));
  } else if (todo.length) {
    const tmp = join(tmpdir(), `catalog-shot-${process.pid}`);
    mkdirSync(tmp, { recursive: true });
    await startBrowser();
    const t0 = Date.now();
    const tally = {};
    const verbose = process.argv.includes("--facts"); // the page facts of every entry, for checking the rules
    let consentHits = 0;
    let rows = { ...manifest };
    try {
      for (const [n, t] of todo.entries()) {
        let got;
        try {
          got = await shoot(t.entry, tmp);
        } catch (err) {
          got = { row: { file: null, url: t.entry.url, taken_at: new Date().toISOString(), reason: "error", detail: String(err?.message || err).slice(0, 200) } };
          await startBrowser().catch(() => {});
        }
        const c = got.facts?.consent;
        const consent = c && (c.known.length || c.heuristic) ? ` · consent hidden: ${[...c.known, c.heuristic ? `${c.heuristic} by text` : ""].filter(Boolean).join(", ")}` : "";
        if (consent && !got.row.reason) consentHits++;
        const k = got.row.reason || "ok";
        tally[k] = (tally[k] || 0) + 1;
        const settle = got.facts?.settle ? ` · settle ${got.facts.settle.ms} ms${got.facts.settle.settled ? "" : " (cap)"}` : "";
        const what = got.row.reason ? `${got.row.reason}: ${got.row.detail}` : `${Math.ceil(got.row.bytes / 1000)} kB${got.row.quality ? ` (q${got.row.quality * 100})` : ""}`;
        console.log(`[${n + 1}/${todo.length}] ${t.entry.id} → ${what}${settle}${consent}`);
        if (verbose && got.facts) console.log(JSON.stringify({ ...got.facts, text: got.facts.text?.slice(0, 300) }));
        // a shot that failed this time takes the old image with it: the manifest and the folder agree
        if (got.row.reason && t.row?.file) rmSync(join(dirname(FILE.screenshots), t.row.file), { force: true });
        rows = mergeManifest(rows, { [t.entry.id]: got.row });
        // every 10 entries: a stopped run resumes about where it was, and a running server (hot reload) reloads rarely
        if ((n + 1) % 10 === 0) saveManifest(rows);
      }
    } finally {
      saveManifest(rows);
      await axi(["stop"], { timeout: 20_000 }).catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
    console.log(`done in ${Math.round((Date.now() - t0) / 1000)} s: ${Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(" · ")} · consent banners hidden on ${consentHits} shots`);
  } else console.log("nothing to shoot (--stale <days> or --retry to shoot again)");
}
