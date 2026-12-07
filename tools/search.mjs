// Ranked search over catalog entries and their items (MCP-PLAN 3.5–3.6). No dependencies, no network.
// buildIndex() turns catalog entries + items into BM25 postings (written by tools/index.mjs to
// catalog/search-index.json); createSearch() answers queries against it with taxonomy query expansion.
import { existsSync, statSync, openSync, readSync, closeSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FILE, loadJSON, repoParts, slug } from "./lib.mjs";
import { TAXONOMY, elementsIn, variantsIn, findSpans, tok as tokAscii, SKIP_TYPE } from "./tag.mjs";

export const INDEX_FILE = FILE.catalog.replace(/catalog\.json$/, "search-index.json");
/** Fingerprint of the catalog entries an index was built from: content, not file times (a checkout or clone resets those). */
export const catalogFingerprint = (entries) => createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
export const INDEX_SCHEMA = 11; // 11: NFKC normalization, capped item desc TF, normalized item domainBaseLen, registry page-desc weight, explicitWebFrameworks in meta, curated craft/aesthetic profiles

// ---------------------------------------------------------------- curation & craft tiers

const EMPTY_CURATION = {
  tiers: { flagship: [], demoted: [] },
  aesthetics: {},
  inspiration_tiers: { tier1: [], tier2: {}, excluded: [] },
  taste_canon: { principles: [], canonical_rules: [] },
};
let curationCache = null;
export function loadCuration({ reload = false } = {}) {
  if (!reload && curationCache) return curationCache;
  const raw = existsSync(FILE.curation) ? loadJSON(FILE.curation, EMPTY_CURATION) : EMPTY_CURATION;
  const flagship = new Set(raw?.tiers?.flagship || []);
  const demoted = new Set(raw?.tiers?.demoted || []);
  const aesthetics = raw?.aesthetics || {};
  const inspiration = {
    tier1: new Set(raw?.inspiration_tiers?.tier1 || []),
    tier2: raw?.inspiration_tiers?.tier2 || {},
    excluded: new Set(raw?.inspiration_tiers?.excluded || []),
  };
  const tasteCanon = raw?.taste_canon || EMPTY_CURATION.taste_canon;
  curationCache = { raw, flagship, demoted, aesthetics, inspiration, tasteCanon };
  return curationCache;
}
export const entryCraftTier = (id) => {
  const c = loadCuration();
  if (c.flagship.has(id)) return "flagship";
  if (c.demoted.has(id)) return "demoted";
  return "standard";
};
export const entryAesthetic = (id) => loadCuration().aesthetics[id] || null;

// ---------------------------------------------------------------- tokens

// Unicode letters stay together (Turkish queries), NFKC normalizes mathematical fancy letters (𝙳𝙴𝚂𝙸𝙶𝙽.𝙼𝙳 → design.md),
// camelCase and letter/digit boundaries split. Exported for tools/sections.mjs, which tokenises with the same boundaries.
export const split = (s) =>
  String(s || "")
    .normalize("NFKC")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{L})(\d)/gu, "$1 $2")
    .replace(/(\d)(\p{L})/gu, "$1 $2")
    .toLocaleLowerCase("en")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

// Words ending in -able/-ible that must NOT be stripped (non-verb roots or distinct meanings).
const NO_ABLE = new Set(
  "disable enable variable nullable table label mobile visible flexible accessible compatible available capable portable reliable suitable notable probable possible impossible responsible sensible tangible invisible inflexible incompatible unavailable unstable mutable immutable durable payable readable unreadable terrible horrible credible audible legible eligible syllable parable".split(" "),
);
const KEEP_ABLE_SUFFIX = /(?:table|label|mobile|enable|disable|visible|possible)$/;
const NO_ING = new Set("spring string thing bring swing rating".split(" "));
const IRREGULAR_STEMS = {
  pricing: "price",
  styling: "style",
  styled: "style",
  sliding: "slide",
  animate: "animat",
  minimalist: "minimal",
  minimalism: "minimal",
};

/** Light English stemming: plurals, -ing, -ed, -ation, -able/-ible (swipeable → swipe, draggable → drag). */
export function stemWord(w) {
  if (w.length < 4 || /\d/.test(w)) return w;
  if (/(ss|us|is)$/.test(w)) return w;
  if (/ies$/.test(w) && w.length > 4) w = w.slice(0, -3) + "y";
  else if (/(ches|shes|xes|zes|sses|oes)$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (IRREGULAR_STEMS[w]) return IRREGULAR_STEMS[w];
  if (w.length > 6 && w.endsWith("ation")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ing") && !NO_ING.has(w)) {
    let base = w.slice(0, -3);
    if (/([bdfgmnprt])\1$/.test(base)) base = base.slice(0, -1);
    return base;
  }
  if (w.length > 5 && w.endsWith("ed")) {
    let base = w.slice(0, -2);
    if (/([bdfgmnprt])\1$/.test(base)) base = base.slice(0, -1);
    return base;
  }
  if (w.length > 6 && /(?:able|ible)$/.test(w) && !NO_ABLE.has(w) && !KEEP_ABLE_SUFFIX.test(w)) {
    let base = w.slice(0, -4);
    if (/([bdfgmnprt])\1$/.test(base)) base = base.slice(0, -1);
    if (base.length >= 3) return base;
  }
  return w;
}

export const tokens = (s) => split(s).map(stemWord);

const STOP = new Set(
  "a an the and or of for to in on with without my our your their its it is are be this that these those from by at as into when what how which who has have no not any some can i we you me show find give get need want looking like".split(" "),
);

// ---------------------------------------------------------------- framework detection

const FW_ALIASES = {
  react: "react", reactjs: "react", "react.js": "react", nextjs: "react", "next.js": "react", "react-aria": "react",
  svelte: "svelte", sveltekit: "svelte", "bits-ui": "svelte", "motion-sv": "svelte", "shadcn-svelte": "svelte",
  vue: "vue", vuejs: "vue", "vue.js": "vue", nuxt: "vue", "shadcn-vue": "vue", "reka-ui": "vue", "motion-v": "vue",
  solid: "solid", solidjs: "solid", "solid-js": "solid", kobalte: "solid",
  angular: "angular", "angular.js": "angular", analogjs: "angular",
  astro: "astro",
  "react-native": "react-native", rn: "react-native", expo: "react-native", nativewind: "react-native", uniwind: "react-native",
  swift: "swift", swiftui: "swift", "swift-ui": "swift",
  flutter: "flutter", dart: "flutter",
  kotlin: "kotlin", "jetpack-compose": "kotlin",
  go: "go", golang: "go", templ: "go",
  remotion: "remotion", editframe: "remotion", video: "remotion",
  tui: "tui", ink: "tui", opentui: "tui", bubbletea: "tui", ratatui: "tui", textual: "tui", terminal: "tui",
  pdf: "pdf", forme: "pdf", "react-pdf": "pdf",
  html: "html", bootstrap: "html", nunjucks: "html", jinja: "html",
};
// Query/filter-side aliases (never applied inside frameworkOf where multi-port repos may list "shadcn"/"radix").
const QUERY_FW_ALIASES = {
  ...FW_ALIASES,
  shadcn: "react",
  "shadcn-ui": "react",
  "shadcn/ui": "react",
  radix: "react",
  "radix-ui": "react",
  "base-ui": "react",
  next: "react",
  ios: "swift",
  android: "kotlin",
  compose: "kotlin",
};
const WEB_FRAMEWORKS = new Set(["react", "svelte", "vue", "solid", "angular", "astro"]);
const NATIVE_FRAMEWORKS = new Set(["react-native", "swift", "flutter", "kotlin", "go"]);
const SPECIALTY_FW = new Set(["remotion", "tui", "pdf"]);
const SPECIALTY_QUERY = {
  remotion: /\b(remotion|video|remocn|framecn|snapcn|editframe|reelfolio|mp4|motion\s+graphics)\b/i,
  tui: /\b(terminal|cli|tui|ink|opentui|termcn|termui|console|command[- ]?line|bubbletea|ratatui|ascii)\b/i,
  pdf: /\b(pdf|pdfcn|forme|print|invoice|document)\b/i,
};

const normalizeFramework = (s) => {
  const k = String(s || "").toLowerCase().trim().replace(/\s+/g, "-");
  return QUERY_FW_ALIASES[k] || k || null;
};

/**
 * Canonical framework/runtime label for an entry when it clearly targets one platform or non-standard runtime
 * ("svelte", "vue", "solid", "go", "remotion", "tui", "pdf", "react-native", "swift", "flutter", "angular", "astro",
 * "html", or "react"), else null when unknown or multi-framework / framework-agnostic.
 */
export function frameworkOf(entry) {
  if (!entry) return null;
  const stack = [...(entry.stack || []), ...(entry.record?.stack || [])].map((s) => String(s).toLowerCase().trim()).filter(Boolean);
  const idDomainName = [entry.id, entry.name, entry.domain, entry.url].filter(Boolean).join(" ");
  const metaText = [idDomainName, ...(entry.labels || [])].filter(Boolean).join(" ");

  // Specialty non-web-UI runtimes first (they often list "react" alongside remotion/ink/forme).
  if (/\b(remocn|framecn|snapcn|remotion|reelfolio|editframe)\b/i.test(idDomainName) || (stack.some((s) => s === "remotion" || s === "editframe") && !stack.some((s) => s === "astro" || s === "nextjs"))) return "remotion";
  if (stack.some((s) => s === "ink" || s === "opentui" || s === "bubbletea" || s === "ratatui" || s === "textual") || /\b(termcn|opentui|termui|bubbletea|ratatui|tui)\b/i.test(idDomainName)) return "tui";
  if (stack.some((s) => s === "forme" || s === "react-pdf") || /\b(pdfcn|react-pdf)\b/i.test(idDomainName)) return "pdf";

  const webFws = new Set();
  const nativeFws = new Set();
  let hasHtml = false;
  for (const s of stack) {
    const f = FW_ALIASES[s];
    if (!f) continue;
    if (WEB_FRAMEWORKS.has(f)) webFws.add(f);
    else if (NATIVE_FRAMEWORKS.has(f)) nativeFws.add(f);
    else if (f === "html") hasHtml = true;
  }

  // Mobile / native platforms (RN often lists "react" too, so only exclude other web/native frameworks & Next.js).
  const nonReactWeb = [...webFws].some((f) => f !== "react");
  if (nativeFws.has("react-native") && nativeFws.size === 1 && !nonReactWeb && !stack.includes("nextjs")) return "react-native";
  if (nativeFws.has("swift") && nativeFws.size === 1 && webFws.size === 0) return "swift";
  if (nativeFws.has("flutter") && nativeFws.size === 1 && webFws.size === 0) return "flutter";
  if (nativeFws.has("go") && nativeFws.size === 1 && webFws.size === 0 && (stack.includes("templ") || !stack.some((s) => s === "python" || s === "rust" || s === "ruby" || s === "java" || s === "php"))) return "go";

  if (webFws.size === 1 && nativeFws.size === 0) return [...webFws][0];

  // Fallback for entries without a stack record (domain, name, url, labels).
  if (webFws.size === 0 && nativeFws.size === 0) {
    if (/\b(svelte|sveltekit)\b/i.test(metaText) || /^sv-(blocks|animations|table|particles|matrix|agentation)/i.test(entry.domain || "")) return "svelte";
    if (/\b(vue|vuejs|nuxt|primevue|vuetify|shadcn-vue)\b/i.test(metaText)) return "vue";
    if (/\b(solidjs|solid-js|shadcn-solid|kobalte)\b/i.test(metaText)) return "solid";
    if (/\b(react[- ]?native|nativewind|nativecn|reacticx|nativebloom)\b/i.test(metaText)) return "react-native";
    if (/\b(swiftui|swift-ui|swiftcn|shipswift)\b/i.test(metaText)) return "swift";
    if (/\bflutter\b/i.test(metaText)) return "flutter";
    if (/\bangular\b/i.test(metaText)) return "angular";
    if (/\bastro\b/i.test(metaText)) return "astro";
    if (/\b(templ|templui|golang)\b/i.test(metaText)) return "go";
    if (hasHtml) return "html";
    if (/\b(react|nextjs|next\.js)\b/i.test(metaText)) return "react";
  }

  return null;
}

/** Full set of canonical frameworks an entry supports (for multi-framework filtering like Ark UI or Headless UI). */
function frameworksOf(entry) {
  const primary = frameworkOf(entry);
  if (primary && SPECIALTY_FW.has(primary)) return new Set([primary]);
  const out = new Set();
  if (primary) out.add(primary);
  const stack = [...(entry?.stack || []), ...(entry?.record?.stack || [])];
  for (const s of stack) {
    const f = FW_ALIASES[String(s).toLowerCase().trim()];
    if (f && !SPECIALTY_FW.has(f)) out.add(f);
  }
  if (primary === "react-native") out.delete("react");
  return out;
}

// ---------------------------------------------------------------- item / entry classifiers (pure, zero disk bloat)

export const PLATFORMS = ["web", "mobile", "react-native", "ios", "flutter", "android", "vue", "svelte", "angular", "solid", "terminal", "video", "pdf-email"];
export const ROLES = ["component", "block", "animation", "asset", "utility"];
export const STYLES = ["minimal", "brutalist", "glass", "ios-native", "material-3", "retro", "playful", "editorial", "3d", "bento", "dark-tech", "animated", "dark-saas", "enterprise", "data-viz", "ai-ui"];

const NON_UI_PLATFORMS = new Set(["video", "terminal", "pdf-email"]);
const MOBILE_PLATFORMS = new Set(["react-native", "ios", "flutter", "android"]);
const STANDARD_WEB_STACK = [
  "nextjs",
  "tailwind",
  "radix",
  "base-ui",
  "vue",
  "svelte",
  "angular",
  "shadcn",
  "vite",
  "astro",
  "nuxt",
  "sveltekit",
  "lit",
];
const DISTINCTIVE_STYLES = new Set(["brutalist", "retro", "animated", "glass", "3d", "playful"]);
const PURE_ASSET_REGISTRIES = new Set([
  "undraw-cn-vaatun-com",
  "icons-pqoqubbw-dev",
  "heroicons-animated-vercel-app",
  "lucide-animated-com",
]);
const HYBRID_ASSET_CATEGORIES = new Set(["components", "sections", "templates", "registries", "color-effects"]);
const SHADCN_PRIMITIVES = new Set(
  "accordion alert alert-dialog aspect-ratio avatar badge breadcrumb button button-group calendar card carousel chart checkbox collapsible combobox command context-menu dialog drawer dropdown-menu empty field form hover-card input input-group input-otp item kbd label menubar native-select navigation-menu pagination popover progress radio-group resizable scroll-area select separator sheet sidebar skeleton slider sonner spinner switch table tabs textarea toast toaster toggle toggle-group tooltip".split(" "),
);
const NOVELTY_THEME_RE = /(?:warcraftcn|8bitcn|scificn|pixelcn|retrocn|nes\.css|98\.css|xp\.css|tuicss|thegridcn|glitchcn|cybercn|arcade-?ui)/i;

const STYLE_PATTERNS = [
  ["minimal", /\b(?:minimal|minimalist|clean[\s-]+ui|swiss[\s-]+design|monochrome|zen[\s-]+ui)\b/i],
  ["brutalist", /\b(?:neo[\s-]?brutalis[mt]|brutalis[mt]|raw[\s-]+ui)\b/i],
  [
    "glass",
    /\b(?:glassmorph\w*|(?:liquid|frosted|fluid|fluted|fractal|distorted)[\s-]?glass|glasscn|acrylic|glass[\s-]?(?:surfaces?|icons?|objects?|refraction\w*)|glass[\s-]+(?:cards?|buttons?|modals?|nav(?:bar)?|panels?|ui|effects?|kit|components?|docks?|tabs?|badges?|inputs?|alerts?|bars?|menus?|overlays?|drawers?|sheets?|hero|calendar|clock|switch|toggle|pagination|radio|chart|code|shader|otp|react|vue|svelte|solid|preact|vanilla|angular)|(?:cards?|buttons?|modals?|nav(?:bar)?|panels?|docks?|tabs?|surfaces?|bars?|menus?|switch|toggle|group|input|hero)[\s-]+glass)\b/i,
  ],
  ["ios-native", /\b(?:ios|cupertino|apple[\s-]+(?:hig|design|style|ui)|swiftui|macos|visionos|sf[\s-]+symbols?|dynamic[\s-]+island|liquid[\s-]+glass)\b/i],
  ["material-3", /\b(?:material[\s-]*(?:design[\s-]*)?3|material[\s-]+you|m3\.material|md3|material[\s-]+design)\b/i],
  ["retro", /\b(?:retro(?:ui)?|8[\s-]?bit|8bitcn|pixel[\s-]*(?:art|ui)?|win9[58]|windows[\s-]*9[58]|xp\.css|nes\.css|crt\b|arcade|synthwave|vaporwave|vintage|warcraft)\b/i],
  ["playful", /\b(?:playful|claymorph\w*|bouncy|cartoon|doodle|hand[\s-]?drawn|sketchy|comic|kawaii|pastel|candy|confetti)\b/i],
  ["editorial", /\b(?:editorial|magazine|typograph\w*[\s-]+driven|newspaper|swiss[\s-]+grid|print[\s-]?inspired|bookish)\b/i],
  ["3d", /\b(?:3d|three\.?js|webgl|webgpu|r3f|spline|isometric|shader)\b/i],
  ["bento", /\bbento\b/i],
  ["dark-tech", /\b(?:cyberpunk|sci[\s-]?fi|scificn|futuristic|neon|matrix|holograph\w*|hud\b|dark[\s-]?tech|gridcn|tron|obsidian|stealth|dark[\s-]+mode[\s-]+design)\b/i],
  ["animated", /\b(?:animat\w*|motion|micro[\s-]?interaction|kinetic|spring|shimmer|ripple|glitch|typewriter|marquee|sparkle|beam|aurora|meteor|particle|morph|parallax|magnetic)\b/i],
  ["dark-saas", /\b(?:dark[\s-]?saas|linear[\s-]+style|vercel[\s-]+style|raycast[\s-]+style|dark[\s-]+mode[\s-]+saas|dark[\s-]+dashboard)\b/i],
  ["enterprise", /\b(?:enterprise|b2b|fintech|admin[\s-]+dashboard|data[\s-]+dense|backoffice)\b/i],
  ["data-viz", /\b(?:data[\s-]?viz|chart(?:s|ing)?|sparkline|heatmap|analytics[\s-]+dashboard|kpi|telemetry)\b/i],
  ["ai-ui", /\b(?:ai[\s-]+(?:ui|sdk|chat|agent|assistant|elements)|prompt[\s-]+input|chat[\s-]+interface|generative[\s-]+ui)\b/i],
];

const ANIM_ITEM_RE = /\b(?:animat\w*|shimmer|ripple|glitch|typewriter|confetti|sparkle|beam|aurora|meteor|vortex|spotlight|parallax|marquee|morph|kinetic|orbit|particle|hover[- ]?effect|text[- ]?effect|cursor|magnetic|spring|flip|bounce|scramble|decrypt|matrix|wobble|tilt)\b/i;

/** Entry-level platform, style and novelty metadata (pure, cached per entry in createSearch). */
export function entryMeta(entry) {
  if (!entry) return { platforms: ["web"], styles: [], isNoveltyTheme: false };
  const id = String(entry.id || "").toLowerCase();
  const domain = String(entry.domain || "").toLowerCase().replace(/^www\./, "");
  const name = String(entry.name || "");
  const desc = String(entry.desc || "");
  const stack = [...(entry.stack || []), ...(entry.record?.stack || [])].map((s) => String(s).toLowerCase());
  const stackSet = new Set(stack);
  const idDom = `${id} ${domain}`;
  const nameDesc = `${name} ${desc}`;
  const idNameDesc = `${idDom} ${nameDesc}`;
  const styleText = `${idNameDesc} ${entry.about || ""} ${(entry.keywords || []).join(" ")}`;
  const hasStandardWebStack = STANDARD_WEB_STACK.some((s) => stackSet.has(s));

  const platforms = [];
  const addP = (p) => {
    if (!platforms.includes(p)) platforms.push(p);
  };

  // Exclusive non-UI platforms first (video, terminal, pdf-email):
  // Use authoritative signals only (known non-UI registries, dedicated stack tags, or explicit name/desc — never broad keywords),
  // and never mark standard web UI libraries as exclusively non-UI unless they are explicit known video/TUI/PDF registries.
  const isVideo =
    /(?:remocn|snapcn|framecn|reelfolio|remotion)/.test(idDom) ||
    (!hasStandardWebStack && (stackSet.has("remotion") || stackSet.has("editframe")));
  const isTerminal =
    /(?:termcn|opentui|term-ink|termui)/.test(idDom) ||
    (!hasStandardWebStack &&
      (stackSet.has("ink") ||
        stackSet.has("opentui") ||
        stackSet.has("bubbletea") ||
        /\b(?:terminal\s+(?:ui|user\s+interface)|tui\s+components?|cli\s+ui\s+components?)\b/i.test(nameDesc)));
  const isPdfEmail =
    /(?:pdfcn|pdfx|react-email|reallygoodemails)/.test(idDom) ||
    (!hasStandardWebStack &&
      (stackSet.has("react-pdf") ||
        stackSet.has("takumi") ||
        stackSet.has("forme") ||
        /\b(?:pdf\s+components?|email\s+(?:components?|templates?)|react\s+email)\b/i.test(nameDesc)));

  if (isVideo) addP("video");
  if (isTerminal) addP("terminal");
  if (isPdfEmail) addP("pdf-email");

  if (!platforms.length) {
    // Mobile platforms
    if (
      stackSet.has("react-native") ||
      stackSet.has("expo") ||
      stackSet.has("nativewind") ||
      stackSet.has("uniwind") ||
      /(?:react[- ]?native|nativecn|nativebloom|animatereactnative|gluestack|tamagui|rn-reusables|tetra-ui)/.test(idDom)
    )
      addP("react-native");
    const hasAppleStack = stackSet.has("swiftui") || stackSet.has("swift") || stackSet.has("swift-ui");
    const hasCssWeb = stackSet.has("css") || stackSet.has("tailwind") || stackSet.has("lit") || stackSet.has("html");
    const hasAppleContext =
      hasAppleStack ||
      stackSet.has("ios") ||
      stackSet.has("apple") ||
      stackSet.has("xcode") ||
      stackSet.has("cocoa") ||
      /\b(?:ios|swift|swiftui|apple|xcode|cocoa)\b/i.test(idNameDesc);
    if (
      hasAppleStack ||
      (!hasCssWeb &&
        entry.type !== "tool" &&
        entry.type !== "plugin" &&
        entry.type !== "generator" &&
        ((stackSet.has("uikit") && hasAppleContext) ||
          /\bswiftui\b/i.test(idNameDesc) ||
          (/\buikit\b/i.test(nameDesc) && hasAppleContext)))
    )
      addP("ios");
    if (stackSet.has("flutter") || stackSet.has("dart") || /(?:flutter|forui)/.test(idDom)) addP("flutter");
    if (stackSet.has("kotlin") || stackSet.has("android") || stackSet.has("jetpack-compose") || /\b(?:jetpack\s+compose|android\s+(?:components?|ui|kit))\b/i.test(nameDesc))
      addP("android");

    if (
      platforms.some((p) => MOBILE_PLATFORMS.has(p)) ||
      /\b(?:mobile\s+(?:and\s+web\s+)?apps?|mobile\s+app\s+(?:design|screens?|inspiration|ui)|ios\s+(?:and\s+android\s+)?apps?|ios\/android)\b/i.test(nameDesc)
    ) {
      addP("mobile");
    }

    // Web frameworks
    if (
      stackSet.has("vue") ||
      stackSet.has("nuxt") ||
      stackSet.has("reka-ui") ||
      stackSet.has("shadcn-vue") ||
      stackSet.has("primevue") ||
      stackSet.has("vuetify") ||
      stackSet.has("motion-v") ||
      /(?:vue|nuxt|inspira-ui|primevue)/.test(idDom)
    )
      addP("vue");
    if (
      stackSet.has("svelte") ||
      stackSet.has("sveltekit") ||
      stackSet.has("bits-ui") ||
      stackSet.has("shadcn-svelte") ||
      stackSet.has("motion-sv") ||
      /(?:svelte|(?:^|[\s.])sv-|more-shadcn-noair)/.test(idDom)
    )
      addP("svelte");
    if (stackSet.has("angular") || stackSet.has("analogjs") || /(?:angular|spartan)/.test(idDom)) addP("angular");
    if (stackSet.has("solid") || stackSet.has("solidjs") || stackSet.has("kobalte") || /(?:shadcn-solid|solid-ui)/.test(idDom)) addP("solid");

    // Default web UI unless exclusively a native mobile kit
    const hasWebFramework =
      platforms.some((p) => p === "vue" || p === "svelte" || p === "angular" || p === "solid") ||
      ["nextjs", "astro", "html", "css", "scss", "sass", "radix", "base-ui", "ark-ui", "qwik", "preact", "lit"].some((s) => stackSet.has(s));
    const isMobileOnly =
      platforms.some((p) => MOBILE_PLATFORMS.has(p)) &&
      !hasWebFramework &&
      (/(?:react-native|nativecn|nativebloom|animatereactnative|tetra-ui|forui|flutter|swiftui|ios|android)/.test(idDom) ||
        stackSet.has("expo") ||
        stackSet.has("nativewind") ||
        stackSet.has("uniwind") ||
        stackSet.has("flutter") ||
        stackSet.has("swiftui"));
    if (!isMobileOnly) addP("web");
  }

  const styles = [];
  const curatedAes = entryAesthetic(entry.id);
  if (curatedAes?.styles) {
    for (const s of curatedAes.styles) if (STYLES.includes(s) && !styles.includes(s)) styles.push(s);
  }
  for (const [styleId, re] of STYLE_PATTERNS) {
    if (!styles.includes(styleId) && re.test(styleId === "glass" ? idNameDesc : styleText)) styles.push(styleId);
  }
  if (!styles.includes("animated") && (entry.categories || []).includes("motion")) {
    styles.push("animated");
  }
  if (!styles.includes("brutalist") && /(?:neobrutal|retroui-dev)/.test(idDom)) styles.push("brutalist");

  const isNoveltyTheme = NOVELTY_THEME_RE.test(idDom) || NOVELTY_THEME_RE.test(name);
  return { platforms, styles, isNoveltyTheme };
}

const isAssetParentEntry = (parent) => {
  if (!parent) return false;
  if (PURE_ASSET_REGISTRIES.has(parent.id)) return true;
  const pType = parent.type || "";
  const pCats = parent.categories || [];
  if (pType === "icon-set" || pType === "asset-library") {
    return !pCats.some((c) => HYBRID_ASSET_CATEGORIES.has(c));
  }
  return pCats.length > 0 && pCats.every((c) => c === "icons" || c === "media");
};

const isAssetItemName = (item) => {
  const name = item?.name || "";
  const sl = item?.slug || (item?.id && item?.parent ? item.id.slice(item.parent.length + 1) : "");
  if (/^icons?[-_/]/i.test(name) || /^icons?[-_/]/i.test(sl) || /^components-animate-icons/i.test(sl)) return true;
  if (item?.elements?.length) return false;
  return /(?:^|[-_\s])icons?$/i.test(name) || /(?:^|[-_])icons?$/i.test(sl);
};

const isUtilityItem = (item) => {
  const t = item?.type || "";
  if (!t) return false;
  if (SKIP_TYPE.test(t)) return true;
  return t === "registry:example" && !(item?.elements?.length);
};

/** Fast non-UI check matching itemMeta().isNonUi without running style regexes (used in hot scoring loops). */
function itemIsNonUiFast(item, parent, base) {
  if (item?.from === "repo-skill") return true;
  if (isUtilityItem(item)) return true;
  if (base.platforms.length > 0 && base.platforms.every((p) => NON_UI_PLATFORMS.has(p))) return true;
  if (isAssetParentEntry(parent)) return true;
  return isAssetItemName(item);
}

const WEB_FW_PLATFORMS = new Set(["vue", "svelte", "angular", "solid"]);
const ALL_WEB_FWS = new Set(["react", "vue", "svelte", "solid", "angular", "preact", "vanilla"]);
const normWebFw = (s) => {
  const x = String(s || "").toLowerCase();
  if (x === "solidjs") return "solid";
  return ALL_WEB_FWS.has(x) ? x : null;
};

/**
 * Detect explicit web-framework scoping on a single item (e.g. "React: Toast", "AsciiObject (Svelte, WebGPU)",
 * "ascii-object-react", "/react/" URL path, or item.stacks=["react"]) so single-framework items on multi-framework
 * parents (ark-ui.com, canvasui.dev, motion.dev, storefront-ui) do not inherit sibling framework tags.
 */
function explicitWebFrameworks(item, itemName, itemSlug, hasParentWebFw) {
  const found = new Set();
  const add = (tok) => {
    const fw = normWebFw(tok);
    if (fw) found.add(fw);
  };
  // 1. Leading prefix in name: "React: Toast", "React & Vue: Toast"
  const pre = /^(react(?!\s+native)|vue|svelte|solid(?:js)?|angular|preact|vanilla)(?:\s*(?:&|\/|,|\+|and)\s*(react(?!\s+native)|vue|svelte|solid(?:js)?|angular|preact|vanilla))*\s*:/i.exec(itemName);
  if (pre) {
    for (const m of pre[0].matchAll(/\b(react(?!\s+native)|vue|svelte|solid(?:js)?|angular|preact|vanilla)\b/gi)) add(m[1]);
  }
  // 2. Parenthetical framework list in name: "AsciiObject (React)", "AsciiObject (Svelte, WebGPU)", "Toast (React & Vue)"
  for (const pm of itemName.matchAll(/\(([^)]+)\)/g)) {
    for (const m of pm[1].matchAll(/\b(react(?!\s*-?\s*native)|vue|svelte|solid(?:js)?|angular|preact|vanilla)\b/gi)) add(m[1]);
  }
  if (hasParentWebFw) {
    // 3. Explicit framework token in slug on multi-framework parents:
    //    leading "react-carousel", trailing "ascii-object-react" / "ascii-object-react-webgpu", or "/react/" path segment
    const slugLead = /^(react(?!-native)|vue|svelte|solid|angular|preact|vanilla)[-_\/]/i.exec(itemSlug);
    if (slugLead) add(slugLead[1]);
    const slugTail = /(?:^|[-_/])(react(?!-native)|vue|svelte|solid|angular|preact|vanilla)(?:$|[-_](?:webgpu|webgl)$)/i.exec(itemSlug);
    if (slugTail) add(slugTail[1]);
    for (const sm of itemSlug.matchAll(/(?:^|\/)(react(?!-native)|vue|svelte|solid|angular|preact|vanilla)(?:\/|$)/gi)) add(sm[1]);
    // 4. Explicit framework segment in URL path on multi-framework parents (skip GitHub owner/repo prefix)
    const url = String(item?.url || "");
    if (url) {
      let path = "";
      try {
        path = new URL(url).pathname;
      } catch {}
      if (path) {
        const checkPath = /github\.com$/i.test(new URL(url).hostname) ? (path.split(/\/(?:blob|tree)\/[^/]+/)[1] || "") : path;
        for (const um of checkPath.matchAll(/\/(react|vue|svelte|solid|angular)(?:\/|$)/gi)) add(um[1]);
      }
    }
    // 5. Explicit web framework(s) in item.stacks (e.g. storefront-ui items with stacks: ["react"])
    for (const st of item?.stacks || []) {
      const s = String(st).toLowerCase();
      if (s !== "react-native") add(s);
    }
  }
  return found;
}

/**
 * Pure item classifier (zero disk bloat): derives platforms, role, styles, isNonUi, isGenericPrimitive, isNoveltyTheme
 * from `(item, parent)` and optional cached `parentBase = entryMeta(parent)`.
 */
export function itemMeta(item, parent = null, parentBase = null) {
  const base = parentBase || entryMeta(parent);
  const platforms = [...base.platforms];
  const baseExclusiveNonUi = platforms.length > 0 && platforms.every((p) => NON_UI_PLATFORMS.has(p));
  const addP = (p) => {
    if (!platforms.includes(p)) platforms.push(p);
  };

  const itemName = String(item?.name || "");
  const itemSlug = String(item?.slug || (item?.id && item?.parent ? item.id.slice(item.parent.length + 1) : "") || "");
  // Keep itemText independent of item.description (packIndex moves descriptions to the side file, so loaded indexes omit them).
  const itemText = `${itemName} ${itemSlug}`;
  const els = item?.elements || [];

  if (!baseExclusiveNonUi) {
    const hasParentWebFw = base.platforms.some((p) => WEB_FW_PLATFORMS.has(p));
    const scoped = explicitWebFrameworks(item, itemName, itemSlug, hasParentWebFw);
    if (scoped.size > 0) {
      // Narrow inherited web frameworks to ONLY the item's explicitly scoped web framework(s)
      for (let k = platforms.length - 1; k >= 0; k--) {
        if (WEB_FW_PLATFORMS.has(platforms[k]) && !scoped.has(platforms[k])) platforms.splice(k, 1);
      }
      for (const fw of scoped) {
        if (WEB_FW_PLATFORMS.has(fw)) addP(fw);
      }
      addP("web");
    } else {
      for (const st of item?.stacks || []) {
        const s = String(st).toLowerCase();
        if (WEB_FW_PLATFORMS.has(s)) {
          addP(s);
          addP("web");
        }
      }
    }
  }

  // Role
  const pType = parent?.type || "";
  const pCats = parent?.categories || [];
  const isAssetParent = isAssetParentEntry(parent);
  const isAssetName = isAssetItemName(item);

  let role = "component";
  if (isUtilityItem(item)) role = "utility";
  else if (isAssetParent || isAssetName) role = "asset";
  else if (item?.type === "registry:block" || item?.type === "registry:page" || (pType === "block-library" && item?.type !== "registry:ui")) role = "block";
  else if (
    pCats[0] === "motion" ||
    /(?:animat|motion|kinetic|transition)/i.test(parent?.domain || "") ||
    els.includes("text-effect") ||
    els.includes("cursor") ||
    ANIM_ITEM_RE.test(itemText)
  )
    role = "animation";

  // Styles (parent base + item text/elements/variants)
  const styles = [...base.styles];
  for (const [styleId, re] of STYLE_PATTERNS) {
    if (!styles.includes(styleId) && re.test(itemText)) styles.push(styleId);
  }
  const hasVariant = (v) => Object.values(item?.variants || {}).some((vs) => vs.includes(v));
  if (!styles.includes("3d") && (els.includes("3d") || hasVariant("3d"))) styles.push("3d");
  if (!styles.includes("bento") && (els.includes("bento") || els.includes("bento-grid") || hasVariant("bento"))) styles.push("bento");
  if (!styles.includes("glass") && hasVariant("glass")) styles.push("glass");
  if (!styles.includes("animated") && role === "animation") styles.push("animated");

  const exclusiveNonUiPlatform = platforms.length > 0 && platforms.every((p) => NON_UI_PLATFORMS.has(p));
  const isNonUi = role === "asset" || role === "utility" || exclusiveNonUiPlatform || item?.from === "repo-skill";

  const isNoveltyTheme = base.isNoveltyTheme || NOVELTY_THEME_RE.test(itemName);

  // Bare single-concept shadcn primitive (including numbered/basic clones like "Card 01", "Basic Button", "Custom Input")
  const normName = slug(itemName);
  const normNoUi = normName.replace(/^(?:ui|basic|simple|default|standard|custom)-/, "").replace(/-(?:0?\d+)$/, "");
  const isStyledOrAnimated = isNoveltyTheme || styles.some((s) => DISTINCTIVE_STYLES.has(s));
  const isGenericPrimitive =
    role !== "block" &&
    role !== "animation" &&
    item?.type !== "registry:block" &&
    item?.type !== "registry:page" &&
    !isStyledOrAnimated &&
    (SHADCN_PRIMITIVES.has(normName) || SHADCN_PRIMITIVES.has(normNoUi));

  return { platforms, role, styles, isNonUi, isGenericPrimitive, isNoveltyTheme };
}

// ---------------------------------------------------------------- docs <-> code pair map (Brief 32 #2)

const GENERIC_PAIR_NAMES = new Set(
  "ui components component blocks block design kit web app docs icons icon templates template library starter theme themes styles style core primitives react vue svelte angular solid next nextjs tailwind shadcn motion animate animation charts chart forms form table tables buttons cards layout layouts grid colors fonts tools utils hooks cli mcp skills rules examples demo demos website site landing dashboard admin blog portfolio gallery showcase".split(" "),
);
const hostOfUrl = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};
const repoUrlKey = (u) => String(u || "").toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");
const compactAlnum = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Pure, zero-network docs ↔ code pair map (Brief 32 #2).
 * Maps `page` item IDs (`tremor-so/bar-chart`, etc.) → their matching `code` item IDs
 * (`github-com-tremorlabs-tremor/bar-chart`, etc.) when parent site & repo are paired and slugs match cleanly.
 */
export function buildCodePairs(entries, items) {
  const pairs = new Map();
  if (!entries?.length || !items?.length) return pairs;

  const pageItemsByParent = new Map();
  const codeByParent = new Map(); // parentId -> { bySlug: Map, byName: Map }
  for (const i of items) {
    if (i.access === "page") {
      let arr = pageItemsByParent.get(i.parent);
      if (!arr) pageItemsByParent.set(i.parent, (arr = []));
      arr.push(i);
    } else if (i.access === "code") {
      let maps = codeByParent.get(i.parent);
      if (!maps) codeByParent.set(i.parent, (maps = { bySlug: new Map(), byName: new Map() }));
      const rawSlug = slug(i.slug || i.id.slice(i.parent.length + 1));
      if (rawSlug && !maps.bySlug.has(rawSlug)) maps.bySlug.set(rawSlug, i.id);
      const rawName = slug(i.name || "");
      if (rawName && !maps.byName.has(rawName)) maps.byName.set(rawName, i.id);
    }
  }
  if (!pageItemsByParent.size || !codeByParent.size) return pairs;

  const repoEntries = entries.filter((e) => e.kind === "repo" && codeByParent.has(e.id));
  const siteEntries = entries.filter((e) => e.kind !== "repo" && pageItemsByParent.has(e.id));
  const repoByUrl = new Map(repoEntries.map((r) => [repoUrlKey(r.url), r]));
  const siteByHost = new Map();
  for (const s of siteEntries) {
    const h = String(s.domain || "").replace(/^www\./, "").toLowerCase();
    if (h && !siteByHost.has(h)) siteByHost.set(h, s);
  }

  // Pair site -> candidate repos (ordered by signal strength: related.repo > related.docs > unique name match)
  const siteRepo = new Map(); // site.id -> repo
  const setPair = (siteId, repo) => {
    if (!siteRepo.has(siteId)) siteRepo.set(siteId, repo);
  };

  // 1. site.related.repo
  for (const s of siteEntries) {
    if (!s.related?.repo) continue;
    const r = repoByUrl.get(repoUrlKey(s.related.repo));
    if (r) setPair(s.id, r);
  }
  // 2. repo.related.docs
  for (const r of repoEntries) {
    if (!r.related?.docs) continue;
    const h = hostOfUrl(r.related.docs);
    if (!h) continue;
    const hosts = [h];
    const parts = h.split(".");
    if (parts.length > 2) hosts.push(parts.slice(1).join("."));
    for (const c of hosts) {
      const s = siteByHost.get(c);
      if (s) setPair(s.id, r);
    }
  }
  // 3. unique non-generic site <-> repo name match
  const repoByName = new Map();
  for (const r of repoEntries) {
    const rp = repoParts(r.url);
    if (!rp) continue;
    const rn = compactAlnum(rp.repo);
    if (rn.length < 4 || GENERIC_PAIR_NAMES.has(rn)) continue;
    const list = repoByName.get(rn) || [];
    list.push(r);
    repoByName.set(rn, list);
  }
  for (const s of siteEntries) {
    if (siteRepo.has(s.id)) continue;
    const h = String(s.domain || "").replace(/^www\./, "").toLowerCase();
    const base = compactAlnum(h.split(".")[0]);
    const candidates = [base];
    const ename = compactAlnum(s.name);
    if (ename.length >= 5 && ename !== base) candidates.push(ename);
    for (const key of candidates) {
      if (key.length < 4 || GENERIC_PAIR_NAMES.has(key)) continue;
      const matches = repoByName.get(key);
      if (matches?.length === 1) {
        setPair(s.id, matches[0]);
        break;
      }
    }
  }

  for (const [siteId, repo] of siteRepo) {
    const sItems = pageItemsByParent.get(siteId);
    const { bySlug, byName } = codeByParent.get(repo.id);
    for (const si of sItems) {
      const sSlug = slug(si.slug || si.id.slice(si.parent.length + 1));
      const sName = slug(si.name || "");
      const hit =
        (sSlug && bySlug.get(sSlug)) ||
        (sSlug && sSlug.endsWith("-primitives") && bySlug.get(sSlug.slice(0, -11))) ||
        (sName && bySlug.get(sName)) ||
        (sName && byName.get(sName)) ||
        null;
      if (hit) pairs.set(si.id, hit);
    }
  }
  return pairs;
}

// ---------------------------------------------------------------- index

// Field ids and their BM25F weights. `matched` names the field a query word hit.
// Phase 2B record fields: `keywords` holds a record's keywords, stack, formats and pricing; `contains` its content facts
// (the about field's weight). Entries without a record leave both empty.
// `listed` holds the elements a record lists but its entry is not about (see entryFields); `matched` shows it as element.
// `page`: an item description taken from its page's <head> (brief 30), apart from the descriptions sources give. Its bit stays
// low: an item posting's mask is one posting digit up to 63, and 127k items match through it (bit 11 cost 5 MB).
// `meta`: selective inherited parent metadata (stack/platform/style keywords) on component/docs items — bit 5 (mask 32,
// 1 posting digit), uncounted in docLen and excluded from global idf (DF_EXCLUDE) so it never distorts term weights.
export const FIELDS = ["name", "element", "variant", "description", "page", "meta", "labels", "about", "category", "domain", "keywords", "contains", "listed"];
const W = { name: 3, element: 3, variant: 2, description: 2, labels: 2, about: 1, category: 1, domain: 1, keywords: 3, contains: 1, listed: 0.5, page: 1, meta: 0.9 };
// Fields of a record-backed entry that do not count towards its length: its keywords and content facts are dense lists and
// its description is written to be complete, not a longer page. Counted, an entry with a record loses to the same entry
// without one (navbar-gallery 17.7 → 14.3 on "navbar", magicui 35.7 → 30.0 on "magic ui components").
const UNCOUNTED = new Set(["keywords", "contains", "about"]);
const ITEM_DESC_WEIGHT = 1; // item descriptions are long and generic: they count less than an entry's one-liner
// Page descriptions (brief 30, ~127k items) weigh half an item description: a gallery's marketing line about one example
// ("A real footer section design from …") otherwise outranks the gallery or component a query asks for (tuned on the
// tuning splits: weight 1 lost "brand mark ideas for a new startup" from the headline; 0.5 and 0.25 keep it, 0.5 has the
// better tuning MRR — brief 30 report). They do not count towards a term's document frequency (pageFreeDf): 127k pages
// saying "design", "font" or "template" would otherwise lower those words' idf for every entry and item named with them
// (designmd.app left the design-rules answer, Google Fonts the fonts one).
const PAGE_WEIGHT = 0.5;
const PAGE_BIT = 1 << FIELDS.indexOf("page");
const META_BIT = 1 << FIELDS.indexOf("meta");
const DF_EXCLUDE = PAGE_BIT | META_BIT;

const K1 = 1.2;
const B = 0.75;
// Items carry short titles (1–4 words): keeping B=0.75 lets 1-word generic primitives ("Card", "Button") dominate
// multi-word distinctive components ("Glowing Card", "Cutout Border Card"), while too low a B lets titles that
// repeat the element word ("Navbar1 — Navbar") crowd out clean ones. Entries stay at B=0.75.
const B_ITEM = 0.4;
// Undocumented bare registry items (no description) rank slightly below documented ones; repo-tree items have no
// descriptions by design and are untouched.
const BARE_REGISTRY_NORM = 1.12;

const elTerm = (id) => `el:${id}`;
const vaTerm = (el, v) => `va:${el}/${v}`;
const catTerm = (id) => `cat:${id}`;

/** An entry whose content comes from a Phase 2B record (tools/build.mjs applyRecord), not from its source hints. */
export const hasRecord = (e) => e.metadata === "ok" || e.metadata === "partial" || e.metadata === "login-required";

/**
 * Entry elements are computed by the build (catalog.json `elements`: a record's, or provisional ones from the source
 * hints — tools/metadata.mjs hintElements). All of them filter (`element`); the weak hint ones (`elements_weak`, named
 * only in labels / about / note) are not ranked: indexed even at the about field's weight they lift true but
 * unexpected hits over the eval's answers (brief 18 report). An entry with a record indexes its summary (description
 * field), description (about), keywords, contains, type and kinds, and no longer its X labels (they were hints for the
 * extractor); an entry without one indexes exactly its source fields.
 * A record lists every element an entry shows — a one-pager its hero, cta, pricing and footer, a broad gallery or kit a
 * dozen — so only the elements its name or summary names rank as what the entry is about (`element`); the rest are
 * `listed`, at a sixth of the weight. Equal weight put three One Page Love award pages above CTA galleries for "cta
 * inspiration" and an icon set among the first navbar resources (brief 19).
 */
const REPO_DOMAIN_NOISE = new Set([
  "ui", "component", "components", "design", "kit", "library", "libraries",
  "web", "app", "doc", "docs", "www", "com", "github", "io", "dev", "org", "net", "co", "so", "sh",
  "skill", "skills",
]);
const TAX_SINGLE_WORDS = new Set(
  [TAXONOMY.categories, TAXONOMY.types, TAXONOMY.elements, TAXONOMY.synonyms]
    .flat()
    .flatMap((x) => x.aliases || [])
    .filter((a) => split(a).length === 1)
    .map((a) => stemWord(split(a)[0])),
);
const SITE_NAME_NOISE = new Set(
  [
    ...REPO_DOMAIN_NOISE,
    "ux", "designs", "kits", "apps", "ai", "site", "sites", "website", "websites",
    "page", "pages", "free", "pro", "open", "source", "studio", "system", "systems",
    "collection", "collections", "css", "html", "js", "ts", "react", "tailwind", "shadcn",
    "made", "use", "get", "good", "really", "best", "modern", "daily", "world", "society",
    "base", "cloud", "store", "pure", "game", "interface", "brand", "branding", "email", "emails",
    "freebies", "saas", "dark", "light", "mode", "three", "flow", "flows", "mag", "wtf", "make", "state", "states",
  ].flatMap((w) => [w, stemWord(w)]),
);
const MULTI_TENANT_HOST_RE = /\.(?:vercel\.app|framer\.website|framer\.ai|netlify\.app|github\.io|pages\.dev|onrender\.com|fly\.dev|workers\.dev|railway\.app|web\.app|firebaseapp\.com|surge\.sh|herokuapp\.com)$/i;
const stripHostTld = (domain) => {
  const clean = String(domain || "").replace(/^www\./i, "");
  if (MULTI_TENANT_HOST_RE.test(clean)) return clean.replace(MULTI_TENANT_HOST_RE, "");
  return clean.replace(/\.[a-z]+$/i, "");
};

function repoOwnerRepo(e) {
  if (e?.kind !== "repo") return null;
  return repoParts(e.url || "") || repoParts(e.related?.repo || e.record?.related?.repo || "");
}

function parentDomainTokens(parent) {
  if (!parent) return { toks: [], baseLen: 0 };
  const fw = frameworkOf(parent);
  const spec = fw === "remotion" ? ["remotion"] : fw === "tui" ? ["tui", "terminal"] : fw === "pdf" ? ["pdf"] : [];
  if (parent.kind === "repo") {
    const rp = repoOwnerRepo(parent);
    if (!rp) return { toks: spec, baseLen: 1 };
    const kept = [...split(rp.owner), ...split(rp.repo)].filter((w) => w.length >= 2 && !STOP.has(w) && !REPO_DOMAIN_NOISE.has(w)).map(stemWord);
    const fallback = kept.length ? kept : tokens(rp.repo).filter((t) => t !== "github");
    const toks = [...new Set([...fallback, ...spec])];
    return { toks, baseLen: 1 };
  }
  const dom = tokens(stripHostTld(parent.domain));
  const seen = new Set(dom);
  const extra = [];
  const rawName = split(parent.name);
  if (rawName.length <= 4) {
    for (const w of rawName) {
      if (w.length < 3 || STOP.has(w) || SITE_NAME_NOISE.has(w)) continue;
      const t = stemWord(w);
      if (!t || seen.has(t) || TAX_SINGLE_WORDS.has(t) || SITE_NAME_NOISE.has(t)) continue;
      seen.add(t);
      extra.push(t);
    }
  }
  for (const t of spec) if (!seen.has(t)) { seen.add(t); extra.push(t); }
  // Fixed baseLen = 1 stops penalizing 2-token flagship domains (ui.shadcn.com, cult-ui.com, kibo-ui.com) vs 1-token clones.
  return { toks: extra.length ? [...dom, ...extra] : dom, baseLen: dom.length ? 1 : 0 };
}

function entryFields(e) {
  const cats = e.categories.map((id) => TAXONOMY.categories.find((c) => c.id === id)).filter(Boolean);
  const els = e.elements || [];
  const weak = new Set(e.elements_weak || []);
  const rec = hasRecord(e);
  const named = new Set(rec ? elementsIn(`${e.name} ${e.desc || ""}`, { field: "name" }).map((h) => h.el) : []);
  const about = (el) => !rec || named.has(el);
  const type = rec && e.type ? TAXONOMY.types.find((t) => t.id === e.type) : null;
  const aboutText = e.about && e.about !== e.desc ? e.about : "";
  const stemmedName = tokens(e.name);
  const nameSeen = new Set(stemmedName);
  const nameExtra = [];
  const wholeName = String(e.name || "").normalize("NFKC").toLocaleLowerCase("en").trim();
  if (wholeName && !wholeName.includes(" ") && !nameSeen.has(wholeName) && /^[\p{L}\p{N}]+$/u.test(wholeName)) {
    nameSeen.add(wholeName);
    nameExtra.push(wholeName);
  }
  for (const w of String(e.name || "").split(/[\s/()]+/)) {
    if (!/\p{Ll}\p{Lu}/u.test(w)) continue;
    const clean = w.normalize("NFKC").toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (clean.length > 2 && !nameSeen.has(clean)) {
      nameSeen.add(clean);
      nameExtra.push(clean);
    }
  }
  const nameToks = nameExtra.length ? [...stemmedName, ...nameExtra] : stemmedName;
  const baseDom = tokens(stripHostTld(e.domain));
  const rp = repoOwnerRepo(e);
  const domainToks = rp
    ? [...new Set([...baseDom, ...tokens(rp.owner), ...tokens(rp.repo)])]
    : baseDom;
  const aes = entryAesthetic(e.id);
  const aesToks = aes ? tokens([...(aes.styles || []), ...(aes.vibes || [])].join(" ")) : [];
  return {
    elements: els,
    nameBaseLen: stemmedName.length,
    domainBaseLen: baseDom.length,
    fields: {
      name: nameToks,
      element: els.filter((el) => !weak.has(el) && about(el)).map(elTerm),
      listed: els.filter((el) => !weak.has(el) && !about(el)).map(elTerm),
      variant: rec ? Object.entries(e.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))) : [],
      description: tokens(e.desc),
      labels: rec ? [] : tokens((e.labels || []).join(" ")),
      about: tokens(aboutText),
      category: [...cats.flatMap((c) => tokens(c.label)), ...e.categories.map(catTerm), ...(type ? tokens(type.label) : [])],
      domain: domainToks,
      // a word in many keyword phrases counts each time ("navbar" in ten phrases: the entry is about navbars), as labels did
      contains: rec ? tokens((e.contains || []).join(" \n ")) : [],
      keywords: [
        ...(rec ? tokens([...(e.keywords || []), ...(e.stack || []), ...(e.formats || []), ...(/^free/.test(e.pricing || "") ? [e.pricing] : [])].join(" \n ")) : []),
        ...aesToks,
      ],
    },
  };
}

// Generic boilerplate tokens excluded from repo owner/repo `domain` indexing (Brief 32 #1).
const REPO_GENERIC = new Set(
  "github ui component design kit web app doc site src www io dev com lib library react shadcn css tailwind nextjs next ts js typescript javascript open source awesome free core pkg lab block template starter example"
    .split(" ")
    .flatMap((w) => [w, stemWord(w)]),
);

// Selective stack/library tokens inherited into item `meta` (never bloated generic web tokens like react/tailwind/ts).
const INHERIT_STACKS = new Set(
  "vue nuxt svelte sveltekit solid solidjs angular astro qwik preact lit expo nativewind uniwind swift swiftui uikit flutter dart kotlin android compose remotion editframe ink opentui tui three webgl webgpu gsap lottie rive recharts tanstack reka kobalte ark mantine chakra heroui gluestack tamagui daisyui primevue flowbite tremor tiptap plate radix base pdf email"
    .split(" ")
    .flatMap((w) => [w, stemWord(w)]),
);
const COMPONENT_PARENT_TYPES = new Set(["component-library", "registry", "block-library", "design-system"]);
const META_STYLE_TRIGGERS = [
  [/\b(?:neobrutal\w*|neo[- ]?brutalis[mt]|brutalis[mt])\b/i, ["neobrutalism", "brutalist"]],
  [/\b(?:glassmorph\w*|glasscn)\b/i, ["glassmorphism", "glass"]],
  [/\bliquid[- ]?glass\b/i, ["liquid", "glass", "glassmorphism"]],
  [/\bfrosted[- ]?glass\b/i, ["frosted", "glass"]],
  [/\bclaymorph\w*\b/i, ["claymorphism", "playful"]],
  [/\bneumorph\w*\b/i, ["neumorphism"]],
  [/\b(?:retro|8[- ]?bit|8bitcn|pixel[- ]?art|warcraft|arcade|crt)\b/i, ["retro"]],
  [/\b8[- ]?bit|8bitcn\b/i, ["8", "bit"]],
  [/\bpixel(?:cn|[- ]?art|[- ]?ui)\b/i, ["pixel"]],
  [/\bbento\b/i, ["bento"]],
  [/\bcyberpunk\b/i, ["cyberpunk"]],
  [/\b(?:sci[- ]?fi|scificn)\b/i, ["sci", "fi", "scifi"]],
  [/\b(?:material\s*(?:design\s*)?3|material\s+you|md3)\b/i, ["material"]],
  [/\bminimal(?:ist)?\b/i, ["minimal"]],
  [/\beditorial\b/i, ["editorial"]],
  [/\bpastel\b/i, ["pastel"]],
  [/\b(?:3d|three\.?js|webgl|webgpu|spline)\b/i, ["3", "d"]],
  [/\bdark[- ]?(?:mode|theme|ui)\b/i, ["dark"]],
];

function parentMetaTokens(parent, parentCache) {
  if (!parent) return [];
  const cached = parentCache?.get(parent.id);
  if (cached) return cached;
  const out = new Set();
  const em = entryMeta(parent);
  const stack = (parent.stack || []).map((s) => String(s).toLowerCase());
  for (const s of stack) {
    if (s === "react-native" || s === "expo" || s === "nativewind" || s === "uniwind") {
      out.add("react");
      out.add("native");
      out.add("mobile");
    }
    for (const t of tokens(s)) {
      if (INHERIT_STACKS.has(t)) out.add(t);
    }
  }
  if (em.platforms.includes("react-native")) {
    out.add("react");
    out.add("native");
    out.add("mobile");
  }
  if (em.platforms.includes("ios")) {
    out.add("ios");
    out.add("mobile");
  }
  if (em.platforms.includes("flutter")) {
    out.add("flutter");
    out.add("mobile");
  }
  if (em.platforms.includes("android")) {
    out.add("android");
    out.add("mobile");
  }
  for (const p of ["vue", "svelte", "angular", "solid"]) if (em.platforms.includes(p)) out.add(p);
  if (em.platforms.includes("video")) out.add("remotion");
  if (em.platforms.includes("terminal")) {
    out.add("terminal");
    out.add("tui");
  }

  const text = `${parent.name || ""} ${(parent.keywords || []).join(" ")} ${parent.desc || ""} ${parent.domain || ""}`;
  for (const [re, words] of META_STYLE_TRIGGERS) {
    if (re.test(text)) for (const w of words) out.add(stemWord(w));
  }
  if ((parent.categories || [])[0] === "motion" || /(?:animat|motion|kinetic)/i.test(`${parent.name || ""} ${parent.domain || ""}`)) {
    out.add("animat");
    out.add("motion");
  }
  // Inherit curated aesthetic/vibe tokens from catalog/curation.json so aesthetic queries match flagship kits
  // (never leak mobile platform tokens like "native"/"ios"/"android"/"mobile" onto web-only kits).
  const aes = entryAesthetic(parent.id);
  if (aes) {
    const isMobileParent = em.platforms.some((p) => MOBILE_PLATFORMS.has(p) || p === "mobile");
    const MOBILE_ONLY_TOK = new Set(["nativ", "native", "io", "ios", "android", "mobil", "mobile", "expo", "swiftui", "swift", "flutter"]);
    for (const s of [...(aes.styles || []), ...(aes.vibes || [])]) {
      for (const t of tokens(s)) {
        if (t.length >= 2 && !STOP.has(t) && (isMobileParent || !MOBILE_ONLY_TOK.has(t))) out.add(t);
      }
    }
  }
  // Distinctive brand words from parent name (e.g. retroui.dev named "NeoBrutalism")
  let brandAdded = 0;
  for (const t of tokens(parent.name || "")) {
    if (brandAdded >= 2) break;
    if (t.length >= 4 && !REPO_GENERIC.has(t) && !STOP.has(t)) {
      out.add(t);
      brandAdded++;
    }
  }
  const arr = [...out];
  parentCache?.set(parent.id, arr);
  return arr;
}

function itemFields(i, parent, parentCache) {
  const els = i.elements || [];
  // Deduplicate slug tokens already present in name (prevents 2x TF double-counting vs repo-tree items).
  const nameToks = tokens(i.name);
  const nameSet = new Set(nameToks);
  const slugExtra = [];
  if (i.slug) {
    for (const t of tokens(i.slug)) {
      if (!nameSet.has(t)) {
        nameSet.add(t);
        slugExtra.push(t);
      }
    }
  }
  const name = slugExtra.length ? [...nameToks, ...slugExtra] : nameToks;
  // Component docs-page descriptions (ui.shadcn.com, ui.aceternity.com) deserve full item description weight,
  // while 127k gallery example marketing blurbs stay in `page` at half weight (PAGE_WEIGHT) without polluting DF.
  const isGalleryPageDesc = i.desc_from === "page" && i.from !== "registry" && i.from !== "llms";
  const description = isGalleryPageDesc ? [] : tokens(i.description);
  const page = isGalleryPageDesc ? tokens(i.description) : [];
  // For repos: distinctive owner + repo tokens (instead of useless "github").
  // For sites: domain without TLD + distinctive parent.name tokens ("Magic UI" → "magic", generic UI/design noise stripped).
  const dom = parentDomainTokens(parent);

  // Selective parent stack & style inheritance on code/gated/llms/repo/component-docs items (skipping 108k gallery examples).
  let meta = [];
  const inheritMeta =
    parent &&
    (i.access === "code" ||
      i.access === "gated" ||
      i.from === "llms" ||
      i.from === "repo-tree" ||
      i.from === "repo-skill" ||
      (i.granularity !== "example" &&
        (COMPONENT_PARENT_TYPES.has(parent.type) || (parent.categories || []).some((c) => c === "components" || c === "registries" || c === "motion"))));
  if (inheritMeta) {
    const owned = new Set([...name, ...dom.toks, ...description]);
    let rawMeta = parentMetaTokens(parent, parentCache);
    // Strip sibling frameworks on single-framework items of multi-framework parents (fixes "React: Toast" matching "svelte"!).
    const em = entryMeta(parent);
    const hasParentWebFw = em.platforms.some((p) => WEB_FW_PLATFORMS.has(p));
    const itemSlug = String(i.slug || (i.id && i.parent ? i.id.slice(i.parent.length + 1) : "") || "");
    const scoped = explicitWebFrameworks(i, String(i.name || ""), itemSlug, hasParentWebFw);
    if (scoped.size > 0) {
      rawMeta = rawMeta.filter((t) => !WEB_FW_PLATFORMS.has(t) || scoped.has(t));
    }
    if (i.stacks?.length) {
      const mset = new Set(rawMeta);
      for (const st of i.stacks) {
        const t = stemWord(String(st).toLowerCase());
        if (INHERIT_STACKS.has(t)) mset.add(t);
      }
      meta = [...mset].filter((t) => !owned.has(t));
    } else {
      meta = rawMeta.filter((t) => !owned.has(t));
    }
  }

  return {
    domainBaseLen: dom.baseLen,
    fields: {
      name,
      element: els.map(elTerm),
      variant: Object.entries(i.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))),
      description,
      page,
      meta,
      domain: dom.toks,
    },
  };
}

// ---------------------------------------------------------------- docs ↔ code pairing (brief 32)

const PAIR_IGNORE_HOSTS = new Set(["github.com", "github.io", "npmjs.com", "vercel.com", "twitter.com", "x.com"]);
const DOCS_SUBDOMAIN = /^(?:docs|ui|components|app)\./;
const GENERIC_BRAND = new Set([
  "ui", "docs", "doc", "design", "components", "component", "blocks", "block", "kit", "library",
  "web", "app", "site", "theme", "themes", "icons", "icon", "react", "vue", "svelte", "solid",
  "tailwind", "shadcn", "css", "html", "studio", "core", "pro", "next", "nextjs", "starter",
  "template", "templates", "demo", "demos", "example", "examples", "gallery", "motion", "animation",
  "charts", "forms", "tables", "buttons", "cards", "inputs", "layouts", "primitives", "elements",
  "widgets", "patterns", "assets", "tools", "utils", "cli", "sdk", "api", "mcp", "ai", "skills", "skill", "agent", "agents",
]);

const hostFromUrl = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};
const brandSlug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const domainBrandSlug = (domain) => {
  const labels = String(domain || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (labels.length < 2) return brandSlug(labels[0] || "");
  const clean = labels.length > 2 && /^(vercel|netlify|github|pages|herokuapp)$/.test(labels.at(-2)) ? labels.slice(0, -2) : labels.slice(0, -1);
  const useful = clean.filter((l) => !GENERIC_BRAND.has(l));
  return brandSlug(useful.join(""));
};

/**
 * Pair docs/page site entries with their code-bearing repo entry at index build time (zero network at query time).
 * Priority: (1) site.related.repo / repo.related.docs (exact host before docs/ui subdomain fallback),
 * (2) cached repo tree.json homepage (guarded so pure/sandbox tests stay safe),
 * (3) unique non-generic brand match between a page-only site and a code-bearing repo.
 */
function buildPairs(entries, items, { reposDir = join(FILE.corpus, "repos") } = {}) {
  const codeParents = new Set();
  const pageParents = new Set();
  for (const i of items) {
    if (i.access === "code") codeParents.add(i.parent);
    else if (i.access === "page" || i.access === "docs") pageParents.add(i.parent);
  }
  const codeRepos = entries.filter((e) => e.kind === "repo" && codeParents.has(e.id));
  if (!codeRepos.length) return {};

  const repoByKey = new Map();
  for (const r of codeRepos) {
    const rp = repoOwnerRepo(r);
    if (rp) repoByKey.set(`${rp.owner}/${rp.repo}`.toLowerCase(), r);
  }

  const nonRepoByHost = new Map();
  for (const e of entries) {
    if (e.kind === "repo" || !e.domain) continue;
    const h = e.domain.replace(/^www\./, "").toLowerCase();
    let list = nonRepoByHost.get(h);
    if (!list) nonRepoByHost.set(h, (list = []));
    list.push(e);
  }
  const siteRank = (e) => (pageParents.has(e.id) && !codeParents.has(e.id) ? 0 : 2) + (e.kind === "site" ? 0 : 1);
  for (const list of nonRepoByHost.values()) list.sort((a, b) => siteRank(a) - siteRank(b));

  const pickSiteForHost = (host, { allowSubdomainFallback = false } = {}) => {
    if (!host || PAIR_IGNORE_HOSTS.has(host)) return null;
    const exact = (nonRepoByHost.get(host) || []).find((e) => !codeParents.has(e.id));
    if (exact) return exact;
    if (allowSubdomainFallback && DOCS_SUBDOMAIN.test(host)) {
      const apex = host.replace(DOCS_SUBDOMAIN, "");
      if (apex && !PAIR_IGNORE_HOSTS.has(apex)) {
        const hit = (nonRepoByHost.get(apex) || []).find((e) => !codeParents.has(e.id));
        if (hit) return hit;
      }
    }
    return null;
  };

  const pairs = {};
  const setPair = (siteId, repoId) => {
    if (siteId && repoId && !pairs[siteId] && !codeParents.has(siteId)) pairs[siteId] = repoId;
  };

  // 1a. site.related.repo (or site.record.related.repo) → code-bearing repo
  for (const s of entries) {
    if (s.kind === "repo" || codeParents.has(s.id)) continue;
    const rel = s.related?.repo || s.record?.related?.repo;
    const rp = rel && repoParts(rel);
    if (!rp) continue;
    const r = repoByKey.get(`${rp.owner}/${rp.repo}`.toLowerCase());
    if (r) setPair(s.id, r.id);
  }

  // 1b. repo.related.docs (or repo.record.related.docs) → site (exact host pass first, then docs/ui subdomain pass)
  for (const allowSubdomainFallback of [false, true]) {
    for (const r of codeRepos) {
      const docs = r.related?.docs || r.record?.related?.docs;
      const host = docs && hostFromUrl(docs);
      const s = host && pickSiteForHost(host, { allowSubdomainFallback });
      if (s) setPair(s.id, r.id);
    }
  }

  // 2. Cached repo tree.json homepage (optional, guarded so unit tests & sandbox stay pure)
  if (reposDir) {
    const treeHomepages = [];
    for (const r of codeRepos) {
      const rp = repoOwnerRepo(r);
      if (!rp) continue;
      const treeFile = join(reposDir, `${rp.owner}__${rp.repo}`, "tree.json");
      try {
        if (!existsSync(treeFile)) continue;
        const tree = JSON.parse(readFileSync(treeFile, "utf8"));
        const host = typeof tree?.homepage === "string" && hostFromUrl(tree.homepage);
        if (host) treeHomepages.push([r, host]);
      } catch {
        /* unreadable or outside sandbox: skip */
      }
    }
    for (const allowSubdomainFallback of [false, true]) {
      for (const [r, host] of treeHomepages) {
        const s = pickSiteForHost(host, { allowSubdomainFallback });
        if (s) setPair(s.id, r.id);
      }
    }
  }

  // 3. Unique non-generic brand match between a page-only site and a code-bearing repo
  const reposByBrand = new Map();
  for (const r of codeRepos) {
    const rp = repoOwnerRepo(r);
    if (!rp) continue;
    const rb = brandSlug(rp.repo);
    const ob = brandSlug(rp.owner);
    const key = rb.length >= 3 && !GENERIC_BRAND.has(rb) ? rb : ob.length >= 3 && !GENERIC_BRAND.has(ob) ? ob : "";
    if (!key) continue;
    let list = reposByBrand.get(key);
    if (!list) reposByBrand.set(key, (list = []));
    list.push(r);
  }
  for (const s of entries) {
    if (s.kind === "repo" || pairs[s.id] || codeParents.has(s.id) || !pageParents.has(s.id)) continue;
    const keys = [...new Set([domainBrandSlug(s.domain), brandSlug(s.name)].filter((k) => k.length >= 3 && !GENERIC_BRAND.has(k)))];
    const matched = new Set();
    for (const k of keys) {
      const list = reposByBrand.get(k);
      if (list?.length === 1) matched.add(list[0].id);
    }
    if (matched.size === 1) setPair(s.id, [...matched][0]);
  }

  return Object.fromEntries(Object.entries(pairs).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

// Item records as the server shows them: short description, no per-stack registry names unless needed.
const clipText = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s || "");
function itemRecord(i) {
  const r = { id: i.id, parent: i.parent, name: i.name, access: i.access, granularity: i.granularity, from: i.from };
  if (i.auto) r.auto = true;
  for (const k of ["slug", "url", "type", "install_url", "stacks", "examples", "local"]) if (i[k] !== undefined) r[k] = i[k];
  if (i.description) r.description = clipText(i.description, 200);
  // the page's og image (brief 30): the url lives in the side file with the description, the record only says there is one
  if (i.image) {
    r.preview = true;
    r.image = i.image;
  }
  if (i.elements?.length) r.elements = i.elements;
  if (i.variants && Object.keys(i.variants).length) r.variants = i.variants;
  if (i.names && (i.names.length > 1 || i.names[0] !== (i.slug || i.name))) r.names = i.names;
  return r;
}

/**
 * docs 0 … entries.length-1 are entries (same order as catalog.json), then the items.
 * postings: term → flat [doc, tf×100, fieldMask, …]; tf is the field-weighted count, already
 * length-normalised (BM25, against the average of its own doc kind), so a query only adds idf and saturation.
 */
export function buildIndex(entries, items, { reposDir = join(FILE.corpus, "repos") } = {}) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const parentCache = new Map();
  const entryEls = [];
  const docs = [];
  entries.forEach((e) => {
    const { elements, fields, nameBaseLen, domainBaseLen } = entryFields(e);
    entryEls.push(elements);
    docs.push({ kind: 0, fields, nameBaseLen, domainBaseLen, rec: hasRecord(e), bare: false });
  });
  for (const i of items) {
    const { fields, domainBaseLen } = itemFields(i, byId.get(i.parent), parentCache);
    const descStr = String(i.description || "");
    // Fold deprecated & auto-generated boilerplate penalties into index norm (zero bytes on disk, 100% in-memory/packed parity).
    const qualityNorm = /^\s*deprecated\b/i.test(descStr)
      ? 2.2
      : /\b(?:variant for (?:component|block)|proof[- ]of[- ]concept)\b/i.test(descStr)
        ? 1.38
        : 1;
    docs.push({ kind: 1, fields, domainBaseLen, bare: i.from === "registry" && !i.description, qualityNorm });
  }
  const postings = new Map();
  // An item's description, page description and inherited parent `meta` do not count towards its length.
  // Nor do a record-backed entry's keywords, contains and about (UNCOUNTED).
  // Keep each doc's original name/domain length (`nameBaseLen`, `domainBaseLen`) so adding CamelCase alias tokens,
  // repo owner/name, and parent-name alias tokens never inflates or shrinks docLen relative to the baseline length distribution.
  const docLen = ({ kind, fields, nameBaseLen, domainBaseLen, rec }) =>
    Object.entries(fields).reduce((n, [f, toks]) => {
      if (((f === "description" || f === "page" || f === "meta") && kind === 1) || (rec && UNCOUNTED.has(f))) return n;
      const len = f === "domain" ? domainBaseLen : f === "name" && nameBaseLen !== undefined ? nameBaseLen : toks.length;
      return n + len * W[f];
    }, 0);
  const lens = docs.map(docLen);
  const avgLen = [0, 1].map((k) => {
    const l = lens.filter((_, d) => docs[d].kind === k);
    return Math.max(1, l.reduce((a, b) => a + b, 0) / Math.max(1, l.length));
  });
  docs.forEach(({ kind, fields, bare, qualityNorm = 1 }, doc) => {
    const tf = new Map(); // term → [normalised weighted tf, mask]
    const b = kind === 1 ? B_ITEM : B;
    const norm = (1 - b + b * (lens[doc] / avgLen[kind])) * (bare ? BARE_REGISTRY_NORM : 1) * qualityNorm;
    for (const [f, toks] of Object.entries(fields)) {
      if (!toks.length) continue;
      const w = f === "description" && kind === 1 ? ITEM_DESC_WEIGHT : f === "page" ? PAGE_WEIGHT : W[f];
      const bit = 1 << FIELDS.indexOf(f);
      const counts = new Map();
      for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
      // Cap per-term TF in uncounted item description/page fields at 2 to prevent keyword-stuffing exploits
      // (e.g. repeating "Card" 9x in a description outranking flagship libraries).
      const capTf = kind === 1 && (f === "description" || f === "page");
      for (const [t, rawN] of counts) {
        const n = capTf ? Math.min(rawN, 2) : rawN;
        const cur = tf.get(t) || [0, 0];
        cur[0] += (w * n) / norm;
        cur[1] |= bit;
        tf.set(t, cur);
      }
    }
    for (const [t, [w, mask]] of tf) {
      let p = postings.get(t);
      if (!p) postings.set(t, (p = []));
      p.push(doc, Math.max(1, Math.round(w * 100)), mask);
    }
  });
  return {
    schema: INDEX_SCHEMA,
    built_at: new Date().toISOString(),
    catalog: catalogFingerprint(entries),
    entries: entries.length,
    docs: docs.length,
    entry_ids: entries.map((e) => e.id),
    entry_elements: entryEls,
    pairs: buildPairs(entries, items, { reposDir }),
    items: items.map(itemRecord),
    postings: Object.fromEntries(postings),
  };
}

// ---------------------------------------------------------------- on-disk form
// The file keeps the 40 MB budget (MCP-PLAN decision 10; brief 25 brought it from 45 to 24 MB). Item records are grouped
// by parent: the id loses its "<parent>/" prefix, urls their shared origin, and fields equal to the group's most common
// value are left out. A group can also derive fields (`derive`): a url or install url that is a fixed prefix + the item's
// id suffix, slug or registry name + a fixed suffix, and a name that is the title-cased id suffix (or the suffix itself)
// are left out of every record they fit. Keys are short. Each posting list is one string of self-delimiting digits
// (POSTING_DIGITS) with delta-coded doc ids, decoded to an Int32Array at load. Item descriptions are not in the file: a
// side file (descriptionsFile) holds them and the server reads, a chunk at a time, only those of the items an answer
// prints; their words are in the postings like every other field. unpackIndex() rebuilds exactly what buildIndex()
// returned, descriptions aside, and packIndex() checks that per group: a group that does not round-trip keeps the plain form.
const PACK_KEYS = [["id", "i"], ["name", "n"], ["access", "a"], ["granularity", "g"], ["from", "f"], ["auto", "au"], ["slug", "s"], ["url", "u"], ["type", "t"], ["install_url", "iu"], ["stacks", "st"], ["examples", "ex"], ["local", "l"], ["elements", "e"], ["variants", "v"], ["names", "ns"], ["preview", "pv"]];
const GROUP_DEFAULTS = ["access", "granularity", "from", "type", "preview"];
const mostCommon = (vals) => {
  const n = new Map();
  for (const v of vals) if (v !== undefined) n.set(v, (n.get(v) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
};
const originOf = (url) => /^https?:\/\/[^/]+/.exec(url || "")?.[0] || null;

// What a derived field is built from: the id suffix, the slug, the first registry name.
const DERIVE_FROM = { i: (r, parent) => r.id.slice(parent.length + 1), s: (r) => r.slug, ns: (r) => r.names?.[0] };
// "radio-group" → "Radio Group", from char codes: a string grown a char at a time stays a rope of every piece (150 MB for
// 157k names) and split/map/join takes twice as long. Only a-z are capitalised; packIndex() checks every name it leaves out.
const TITLE_BUF = Buffer.allocUnsafe(256);
function titleCase(suffix) {
  const len = suffix.length;
  if (len <= 256) {
    let ascii = true;
    for (let k = 0, start = true; k < len; k++) {
      const c = suffix.charCodeAt(k);
      if (c > 127) {
        ascii = false;
        break;
      }
      TITLE_BUF[k] = c === 45 ? 32 : start && c >= 97 && c <= 122 ? c - 32 : c;
      start = c === 45;
    }
    if (ascii) return TITLE_BUF.toString("latin1", 0, len);
  }
  const codes = new Array(len);
  for (let k = 0, start = true; k < len; k++) {
    const c = suffix.charCodeAt(k);
    codes[k] = c === 45 ? 32 : start && c >= 97 && c <= 122 ? c - 32 : c;
    start = c === 45;
  }
  return String.fromCharCode(...codes);
}
const NAME_RULES = { title: titleCase, id: (suffix) => suffix };
const DERIVED_URLS = ["url", "install_url"];
const expand = ([pre, from, post], r, parent) => {
  const v = DERIVE_FROM[from](r, parent);
  return typeof v === "string" && v ? pre + v + post : undefined;
};

/** The group's most common `prefix + <id suffix | slug | registry name> + suffix` form of one url field, or undefined. */
function urlTemplate(recs, parent, k) {
  const n = new Map();
  for (const r of recs) {
    const v = r[k];
    if (typeof v !== "string") continue;
    for (const from of Object.keys(DERIVE_FROM)) {
      const part = DERIVE_FROM[from](r, parent);
      const at = typeof part === "string" && part ? v.lastIndexOf(part) : -1;
      if (at < 0) continue;
      const key = JSON.stringify([v.slice(0, at), from, v.slice(at + part.length)]);
      n.set(key, (n.get(key) || 0) + 1);
    }
  }
  const [best, count] = [...n].sort((a, b) => b[1] - a[1])[0] || [];
  return count > 1 ? JSON.parse(best) : undefined;
}

function nameRule(recs, parent) {
  const n = new Map();
  for (const r of recs) for (const [rule, f] of Object.entries(NAME_RULES)) if (r.name === f(DERIVE_FROM.i(r, parent))) n.set(rule, (n.get(rule) || 0) + 1);
  const [best, count] = [...n].sort((a, b) => b[1] - a[1])[0] || [];
  return count > 1 ? best : undefined;
}

function packGroup(parent, items, derive) {
  const origin = mostCommon(items.map((r) => originOf(r.url)));
  const defaults = Object.fromEntries(GROUP_DEFAULTS.map((k) => [k, mostCommon(items.map((r) => r[k]))]).filter(([, v]) => v !== undefined));
  const recs = items.map((r) => {
    const o = {};
    for (const [k, short] of PACK_KEYS) {
      let v = r[k];
      if (v === undefined) continue;
      if (k === "id") v = v.slice(parent.length + 1);
      else if (k === "name" && derive.name && v === NAME_RULES[derive.name](DERIVE_FROM.i(r, parent))) continue;
      else if (DERIVED_URLS.includes(k) && derive[k] && v === expand(derive[k], r, parent)) continue;
      else if (k === "slug" && r.id === `${parent}/${v}`) v = 1; // same as the id's suffix
      else if (k === "url" && origin && v.startsWith(origin + "/")) v = v.slice(origin.length);
      else if (k in defaults && defaults[k] === v) continue;
      o[short] = v;
    }
    for (const k of Object.keys(defaults)) if (r[k] === undefined) o["-" + k] = 1; // a default the record does not have
    for (const k of DERIVED_URLS) if (derive[k] && r[k] === undefined) o["-" + k] = 1; // nor a derived url
    return o;
  });
  return [parent, origin, defaults, recs, derive];
}

// What a derived url is built from, read from a packed record (the slug may be 1: the id suffix).
const PACKED_FROM = { i: (o) => o.i, s: (o) => (o.s === 1 ? o.i : o.s), ns: (o) => o.ns?.[0] };

function unpackGroup([parent, origin, defaults, recs, derive = {}], out = []) {
  // Unrolled in exact PACK_KEYS order (avoiding 3.5M inner-loop dynamic property lookups over 216k items).
  const prefix = `${parent}/`;
  const nameFn = derive.name ? NAME_RULES[derive.name] : null;
  const defAccess = "access" in defaults ? defaults.access : undefined;
  const defGran = "granularity" in defaults ? defaults.granularity : undefined;
  const defFrom = "from" in defaults ? defaults.from : undefined;
  const defType = "type" in defaults ? defaults.type : undefined;
  const defPreview = "preview" in defaults ? defaults.preview : undefined;
  const urlDer = derive.url;
  const urlPre = urlDer ? urlDer[0] : "";
  const urlFrom = urlDer ? PACKED_FROM[urlDer[1]] : null;
  const urlPost = urlDer ? urlDer[2] : "";
  const iuDer = derive.install_url;
  const iuPre = iuDer ? iuDer[0] : "";
  const iuFrom = iuDer ? PACKED_FROM[iuDer[1]] : null;
  const iuPost = iuDer ? iuDer[2] : "";

  for (let idx = 0; idx < recs.length; idx++) {
    const o = recs[idx];
    const idSuf = o.i;
    const r = { id: prefix + idSuf, parent };
    let v = o.n;
    if (v !== undefined) r.name = v;
    else if (nameFn && !o["-name"]) r.name = nameFn(idSuf);

    v = o.a;
    if (v !== undefined) r.access = v;
    else if (defAccess !== undefined && !o["-access"]) r.access = defAccess;

    v = o.g;
    if (v !== undefined) r.granularity = v;
    else if (defGran !== undefined && !o["-granularity"]) r.granularity = defGran;

    v = o.f;
    if (v !== undefined) r.from = v;
    else if (defFrom !== undefined && !o["-from"]) r.from = defFrom;

    if (o.au !== undefined) r.auto = o.au;

    v = o.s;
    if (v !== undefined) r.slug = v === 1 ? idSuf : v;

    v = o.u;
    if (v !== undefined) r.url = origin && v.charCodeAt(0) === 47 ? origin + v : v;
    else if (urlFrom && !o["-url"]) {
      const part = urlFrom(o);
      if (typeof part === "string" && part) r.url = urlPre + part + urlPost;
    }

    v = o.t;
    if (v !== undefined) r.type = v;
    else if (defType !== undefined && !o["-type"]) r.type = defType;

    v = o.iu;
    if (v !== undefined) r.install_url = v;
    else if (iuFrom && !o["-install_url"]) {
      const part = iuFrom(o);
      if (typeof part === "string" && part) r.install_url = iuPre + part + iuPost;
    }

    if (o.st !== undefined) r.stacks = o.st;
    if (o.ex !== undefined) r.examples = o.ex;
    if (o.l !== undefined) r.local = o.l;
    if (o.e !== undefined) r.elements = o.e;
    if (o.v !== undefined) r.variants = o.v;
    if (o.ns !== undefined) r.names = o.ns;

    v = o.pv;
    if (v !== undefined) r.preview = v;
    else if (defPreview !== undefined && !o["-preview"]) r.preview = defPreview;

    out.push(r);
  }
  return out;
}

const sameRecord = (a, b) => {
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  return ka.length === Object.keys(b).filter((k) => b[k] !== undefined).length && ka.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
};

// Posting numbers in self-delimiting digits: JSON-safe ASCII ('#' … '~' without the backslash), the last digit of a
// number from the first 64, the digits before it from the other 27 (base 27). No separators: 8.7 MB instead of 14.7 MB
// of base-36 numbers and commas (brief 25).
const POSTING_DIGITS = Array.from({ length: 0x7f - 0x23 }, (_, k) => String.fromCharCode(0x23 + k)).filter((c) => c !== "\\").join("");
const LAST = 64;
const MORE = POSTING_DIGITS.length - LAST;
const DIGIT_VALUE = new Int16Array(128).fill(-1);
for (let k = 0; k < POSTING_DIGITS.length; k++) DIGIT_VALUE[POSTING_DIGITS.charCodeAt(k)] = k;

function encodeNumber(v) {
  let s = POSTING_DIGITS[v % LAST];
  for (v = Math.floor(v / LAST); v > 0; v = Math.floor(v / MORE)) s = POSTING_DIGITS[LAST + (v % MORE)] + s;
  return s;
}

export function encodePostings(p) {
  let s = "";
  for (let k = 0, last = 0; k < p.length; k += 3) {
    s += encodeNumber(p[k] - last) + encodeNumber(p[k + 1]) + encodeNumber(p[k + 2]);
    last = p[k];
  }
  return s;
}

let DECODE_BUF = new Int32Array(65536);
/** One posting list → Int32Array [doc, tf×100, mask, …] (half the memory of a JS array of the same numbers). */
export function decodePostings(s) {
  const len = s.length;
  if (DECODE_BUF.length < len) DECODE_BUF = new Int32Array(len);
  let j = 0;
  let acc = 0;
  let last = 0;
  let rem = 0;
  for (let k = 0; k < len; k++) {
    const d = DIGIT_VALUE[s.charCodeAt(k)];
    if (d >= LAST) acc = acc * MORE + d - LAST;
    else {
      const v = acc * LAST + d;
      if (rem === 0) {
        last += v; // doc ids are delta-coded
        DECODE_BUF[j++] = last;
        rem = 1;
      } else {
        DECODE_BUF[j++] = v;
        rem = rem === 1 ? 2 : 0;
      }
      acc = 0;
    }
  }
  return DECODE_BUF.slice(0, j);
}

// ---------------------------------------------------------------- item descriptions (side file)
// `<index>.descriptions.json`: {"stamp": …, "chunks": [[stamp, {<id suffix>: description | [description, image url], …}], …]}
// (an item with a page image, brief 30, has the pair; its description may be ""). A chunk holds ~4 kB
// of one group's descriptions (ids in sort order); the index keeps, per group, each chunk's first id suffix and its byte
// range, so one description costs one small read (~25 µs) and the reader caches the last DESC_CACHE chunks. Every chunk
// carries the stamp: a side file written by a newer build is never read as this index's descriptions.
const DESC_CHUNK = 4_000;
const DESC_CACHE = 256;
export const descriptionsFile = (indexFile) => indexFile.replace(/\.json$/, "") + ".descriptions.json";

function packDescriptions(items) {
  const byGroup = new Map();
  for (const r of items) {
    if (!r.description && !r.image) continue;
    if (!byGroup.has(r.parent)) byGroup.set(r.parent, []);
    byGroup.get(r.parent).push([r.id.slice(r.parent.length + 1), r.image ? [r.description || "", r.image] : r.description]);
  }
  for (const list of byGroup.values()) list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const stamp = createHash("sha1").update(JSON.stringify([...byGroup])).digest("hex").slice(0, 16);
  const head = `{"stamp":"${stamp}","chunks":[`;
  const parts = [head];
  let at = Buffer.byteLength(head);
  const groups = {};
  for (const [parent, list] of byGroup) {
    groups[parent] = [];
    for (let k = 0; k < list.length; ) {
      const chunk = {};
      let size = 0;
      const first = list[k][0];
      for (; k < list.length && (size === 0 || size < DESC_CHUNK); k++) {
        chunk[list[k][0]] = list[k][1];
        size += Buffer.byteLength(list[k][0]) + Buffer.byteLength(JSON.stringify(list[k][1])) + 4;
      }
      const text = (parts.length > 1 ? "," : "") + JSON.stringify([stamp, chunk]);
      const start = at + (parts.length > 1 ? 1 : 0);
      const length = Buffer.byteLength(text) - (parts.length > 1 ? 1 : 0);
      groups[parent].push([first, start, length]);
      parts.push(text);
      at += Buffer.byteLength(text);
    }
  }
  parts.push("]}");
  return { table: { stamp, groups }, text: parts.join("") };
}

/** The stamp a side file starts with, or null when it is missing or not one. */
function descriptionsStamp(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, 64, 0);
    return /^\{"stamp":"([0-9a-f]+)"/.exec(buf.toString("utf8", 0, n))?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * → { get(item): its description (clipped as itemRecord clips it) or null, image(item): its page image url or null, close() },
 * read from the side file a chunk at
 * a time. The file is opened on the first read and kept open until close() (a close costs more than the read itself);
 * the server closes it when a reload replaces the state. A file rewritten since is caught by the chunk's stamp.
 */
export function descriptionReader(table, file, { cache = DESC_CACHE, log = console.error } = {}) {
  const chunks = new Map(); // `<parent>#<n>` → { suffix: description }, least recently used first
  let fd = null;
  let warned = false;
  const read = (start, length) => {
    try {
      fd ??= openSync(file, "r");
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, start);
      const [stamp, chunk] = JSON.parse(buf.toString("utf8"));
      if (stamp !== table.stamp) throw new Error("written by another build");
      return chunk;
    } catch (e) {
      if (!warned) log(`design-resources: item descriptions unavailable — ${file}: ${e.message}`);
      warned = true;
      return null;
    }
  };
  const lookup = (item) => {
    const list = table.groups[item.parent];
    if (!list) return null;
    const suffix = item.id.slice(item.parent.length + 1);
    // the last chunk whose first id is ≤ this one (binary search: 21st.dev has hundreds of chunks)
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][0] <= suffix) lo = mid + 1;
      else hi = mid;
    }
    const n = lo - 1;
    if (n < 0) return null;
    const key = `${item.parent}#${n}`;
    let chunk = chunks.get(key);
    if (chunk) chunks.delete(key);
    else {
      chunk = read(list[n][1], list[n][2]);
      if (!chunk) return null;
      if (chunks.size >= cache) chunks.delete(chunks.keys().next().value);
    }
    chunks.set(key, chunk);
    return Object.hasOwn(chunk, suffix) ? chunk[suffix] : null;
  };
  const get = (item) => {
    const v = lookup(item);
    return Array.isArray(v) ? v[0] || null : v;
  };
  const image = (item) => {
    if (!item.preview) return null; // the record says whether the side file holds one: no read for the rest
    const v = lookup(item);
    return Array.isArray(v) ? v[1] || null : null;
  };
  const close = () => {
    if (fd !== null) closeSync(fd);
    fd = null;
  };
  return { get, image, close };
}

/** → { index: the packed index (JSON-ready), descriptions: the side file's text }. */
export function packIndex(idx) {
  const groups = [];
  for (const r of idx.items) {
    const g = groups.at(-1);
    if (g && g.parent === r.parent) g.items.push(r);
    else groups.push({ parent: r.parent, items: [r] });
  }
  const items = groups.map(({ parent, items }) => {
    const recs = items.map(({ description, image, ...r }) => r);
    const derive = {};
    for (const k of DERIVED_URLS) {
      const t = urlTemplate(recs, parent, k);
      if (t) derive[k] = t;
    }
    const rule = nameRule(recs, parent);
    if (rule) derive.name = rule;
    const packed = packGroup(parent, recs, derive);
    if (!Object.keys(derive).length) return packed;
    // exactness: a group whose records do not all come back as they went in keeps the plain form
    const back = unpackGroup(JSON.parse(JSON.stringify(packed)));
    return back.every((r, n) => sameRecord(r, recs[n])) ? packed : packGroup(parent, recs, {});
  });
  const postings = {};
  for (const [t, p] of Object.entries(idx.postings)) postings[t] = encodePostings(p);
  const { table, text } = packDescriptions(idx.items);
  return { index: { ...idx, packed: 1, items, postings, descriptions: table }, descriptions: text };
}

/** Writes the packed index and its descriptions side file (the side file first: the index is what a reload waits for). */
export function writeIndexFiles(idx, file = INDEX_FILE) {
  const { index, descriptions } = packIndex(idx);
  writeFileSync(descriptionsFile(file), descriptions);
  writeFileSync(file, JSON.stringify(index));
  return { bytes: statSync(file).size, descriptionBytes: statSync(descriptionsFile(file)).size };
}

export function unpackIndex(idx) {
  if (!idx?.packed) return idx;
  const items = [];
  for (const g of idx.items) unpackGroup(g, items);
  // Every posting list is decoded at load (~75 ms, ~40 MB for 1.9M postings). Decoding a term on its first use instead
  // put that cost on the first queries after a start (search_components' p95 +10 % over the eval queries, brief 25).
  const postings = {};
  for (const t in idx.postings) postings[t] = decodePostings(idx.postings[t]);
  const { packed, descriptions, ...rest } = idx; // the descriptions table is loadIndex()'s (its reader)
  return { ...rest, items, postings };
}

/**
 * The prebuilt index when it was built from these catalog entries and its descriptions side file is the one written
 * with it, else null (the caller builds one in memory). An index without a fingerprint (written before it had one)
 * falls back to "newer than catalog.json". The index carries `describe`, the lazy description reader.
 */
export function loadIndex(entries = null, { file = INDEX_FILE, catalogFile = FILE.catalog } = {}) {
  if (!existsSync(file)) return null;
  const idx = loadJSON(file);
  if (idx?.schema !== INDEX_SCHEMA) return null;
  if (entries && idx.catalog) {
    if (idx.catalog !== catalogFingerprint(entries)) return null;
  } else if (statSync(file).mtimeMs < statSync(catalogFile).mtimeMs) return null;
  const side = descriptionsFile(file);
  if (!idx.descriptions || descriptionsStamp(side) !== idx.descriptions.stamp) return null;
  return { ...unpackIndex(idx), describe: descriptionReader(idx.descriptions, side) };
}

// ---------------------------------------------------------------- query


// Phrase lookup tables built once from the taxonomy. Each row's alts are scored as the sum of their terms,
// so "free fonts" rewards a fonts-category entry that says "fonts" over a release page named "Free … Fonts".
function phraseTable() {
  const rows = [];
  const seen = new Set();
  const push = (phrase, row) => {
    const p = split(phrase);
    const key = p.join(" ") + "|" + row.kind;
    if (!p.length || seen.has(key)) return;
    seen.add(key);
    rows.push({ phrase: p, ...row });
  };
  const elementIds = new Set(TAXONOMY.elements.map((e) => e.id));
  for (const s of TAXONOMY.synonyms) {
    // a synonym group named after an element (pricing-plans, toggle-switch, modal-dialog) also means that element
    const el = s.id.split("-").find((p) => elementIds.has(p));
    const tag = el ? [elTerm(el)] : [];
    for (const a of s.aliases)
      push(a, {
        kind: "synonym",
        group: s.id,
        alts: [{ terms: [...tokens(a), ...tag], weight: 1 }, ...s.aliases.filter((x) => x !== a).map((x) => ({ terms: [...tokens(x), ...tag], weight: 0.7 }))],
      });
  }
  for (const c of TAXONOMY.categories)
    for (const a of c.aliases) push(a, { kind: "category", alts: [{ terms: [...tokens(a), catTerm(c.id)], weight: 1 }] });
  for (const a of TAXONOMY.aliases_tr) {
    const isCat = a.target === "categories";
    const target = (isCat ? TAXONOMY.categories : a.target === "elements" ? TAXONOMY.elements : TAXONOMY.types).find((x) => x.id === a.id);
    if (!target) continue;
    const tag = isCat ? catTerm(a.id) : a.target === "elements" ? elTerm(a.id) : null;
    if (a.target === "elements") {
      // Avoid expanding single-word Turkish element terms ("buton", "kart", "grafik") into multi-word English
      // sub-components ("button group", "profile card", "bar chart") whose additive multi-word BM25 score beats
      // the base element itself.
      const labelParts = String(target.label || "")
        .split(/\s*[/&]\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
      const hasSingleLabel = labelParts.some((x) => split(x).length === 1);
      const rawEnglish = [...labelParts, ...(target.aliases || []).slice(0, 4)];
      const singleEnglish = rawEnglish.filter((x) => split(x).length === 1);
      const buildAlts = (phraseWords) => {
        const chosen = hasSingleLabel && singleEnglish.length > 0 && phraseWords.length === 1 ? singleEnglish : rawEnglish;
        const seenAlt = new Set();
        const alts = [];
        for (const x of chosen) {
          const toks = tokens(x);
          if (!toks.length) continue;
          const k = toks.join(" ");
          if (seenAlt.has(k)) continue;
          seenAlt.add(k);
          alts.push({ terms: [...toks, ...(tag ? [tag] : [])], weight: 0.9 });
        }
        if (tag) alts.push({ terms: [tag], weight: 0.9 });
        return alts;
      };
      for (const p of a.aliases) push(p, { kind: "tr", alts: [{ terms: tokens(p), weight: 1 }, ...buildAlts(split(p))] });
    } else {
      const english = [target.label, ...(target.aliases || []).slice(0, 4)];
      const alts = english.map((x) => ({ terms: [...tokens(x), ...(tag ? [tag] : [])], weight: 0.9 }));
      if (tag) alts.push({ terms: [tag], weight: 0.9 });
      for (const p of a.aliases) push(p, { kind: "tr", alts: [{ terms: tokens(p), weight: 1 }, ...alts] });
    }
  }
  return rows.sort((a, b) => b.phrase.length - a.phrase.length || (a.kind === "tr" ? 1 : 0) - (b.kind === "tr" ? 1 : 0));
}

const TR_SUFFIXES = ["ları", "leri", "lar", "ler", "su", "sü", "sı", "si", "nu", "nü", "nı", "ni", "da", "de", "ta", "te", "u", "ü", "ı", "i"];
const NON_UI_QUERY_RE =
  /\b(?:video|remotion|editframe|remocn|snapcn|framecn|reelfolio|terminal|cli|tui|ink|opentui|termcn|termui|icons?|ikon\w*|simge\w*|illustrations?|illüstrasyon\w*|undraw|svgs?|pdfs?|pdfcn|pdfx|emails?|reallygoodemails|hooks?|themes?|styles?|fonts?|yazı\s+tipi|tipografi|skills?|prompts?|rules?|design\.md|agents?|mcp|mockups?|stock\s+photos?|vectors?|pqoqubbw|lucide[- ]?animated|heroicons[- ]?animated|tweakcn|polyhaven|pixelbuddha|wannathis|boomlibrary|iconbuddy|nucleo|hugeicons)\b/i;
const RESOURCE_QUERY_RE =
  /\b(?:galler(?:y|ies)|collections?|librar(?:y|ies)|director(?:y|ies)|inspiration|showcases?|catalog(?:ue)?s?|archives?|examples?\s+of|list\s+of|sets?\s+of|packs?\s+of)\b/i;
const RESOURCE_ENTRY_TYPES = new Set([
  "gallery",
  "directory",
  "component-library",
  "block-library",
  "registry",
  "icon-set",
  "asset-library",
  "font-foundry",
  "design-system",
]);
const GENERIC_PLAIN = new Set(
  "idea startup company new app website site web best modern clean free real good great simple nice cool awesome example project product page screen list tool tools kit build make create design ui ux style"
    .split(" ")
    .flatMap((w) => [w, stemWord(w)]),
);
// Core aesthetic, craft, and domain qualifiers that should NEVER be crushed to low-IDF filler weight (0.7).
const AESTHETIC_PLAIN = new Set(
  "minimal minimalist dark light saas editorial glass spring apple linear vercel stripe raycast fintech swiss craft rule rules subtle interactive retro brutalist bento tactile monochrome typography serif dashboard landing mobile ios android animation motion microcopy taste slop"
    .split(" ")
    .flatMap((w) => [w, stemWord(w)]),
);
const PRIMITIVE_QUERY_RE = /\b(?:primitives?|unstyled|headless|base[- ]?ui|radix|react[- ]?aria|shadcn\/ui)\b/i;
const NON_REACT_FW_RE = /\b(?:svelte|sveltekit|vue|vuejs|nuxt|angular|solid|solidjs|astro|go|golang|templ|flutter|dart|swift|swiftui|kotlin|jetpack|react[- ]?native|expo|mobile)\b/i;

const editDistance1 = (a, b) => {
  if (Math.abs(a.length - b.length) > 1 || a === b) return a === b;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
};

export function createSearch(entries, index) {
  const N = index.docs;
  const E = index.entries;
  const P = index.postings;
  const items = index.items;
  const byEntryId = new Map(entries.map((e, n) => [e.id, n]));
  const entryOfItem = items.map((i) => byEntryId.get(i.parent));
  const mapped = new Set(items.map((i) => i.parent));
  const PHRASES = phraseTable();
  const vocab = Object.keys(P).filter((t) => !t.includes(":"));
  // a loaded index reads item descriptions lazily (loadIndex); one built in memory has them on its items
  const description = index.describe?.get || ((i) => i.description || null);
  const image = index.describe?.image || ((i) => i.image || null);
  const close = () => index.describe?.close();
  // document frequency without the docs that hold the term only in a page description or inherited parent `meta`
  // (PAGE_WEIGHT / DF_EXCLUDE notes); a term no other field has keeps its full count. Counted once per term and kept.
  const dfs = new Map();
  const pageFreeDf = (t, p) => {
    let df = dfs.get(t);
    if (df === undefined) {
      df = 0;
      for (let k = 2; k < p.length; k += 3) if (p[k] & ~DF_EXCLUDE) df++;
      if (!df) df = p.length / 3;
      dfs.set(t, df);
    }
    return df;
  };
  const idf = (t) => {
    const p = P[t];
    if (!p) return 0;
    const df = pageFreeDf(t, p);
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  };
  const isItem = (d) => d >= E;
  const itemOf = (d) => items[d - E];
  const entryOf = (d) => (d < E ? entries[d] : entries[entryOfItem[d - E]]);
  const entryFramework = entries.map(frameworkOf);
  const entryFrameworks = entries.map(frameworksOf);

  // Docs ↔ code twin lookup (brief 32): index.pairs maps site entry id → code-bearing repo entry id.
  // Only items of paired entries are indexed here (< 2k items, < 0.5 ms at startup, O(1) at query time).
  const siteRepoPairs = new Map(Object.entries(index.pairs || {}));
  const pairedTargets = new Set(siteRepoPairs.values());
  const pairedSourceItems = new Map();
  const pairedTargetCode = new Map();
  const normSlug = (s) => split(s).join("-");
  const compactKey = (x) => String(x || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  if (siteRepoPairs.size) {
    for (const i of items) {
      if (siteRepoPairs.has(i.parent)) pairedSourceItems.set(i.id, i);
      if (pairedTargets.has(i.parent) && i.access === "code") {
        let idxMap = pairedTargetCode.get(i.parent);
        if (!idxMap) pairedTargetCode.set(i.parent, (idxMap = { bySlug: new Map(), byNorm: new Map(), byCompact: new Map() }));
        const suffix = i.id.slice(i.parent.length + 1);
        if (!idxMap.bySlug.has(suffix)) idxMap.bySlug.set(suffix, i.id);
        if (i.slug && !idxMap.bySlug.has(i.slug)) idxMap.bySlug.set(i.slug, i.id);
        const ns = normSlug(i.name);
        if (ns && !idxMap.byNorm.has(ns)) idxMap.byNorm.set(ns, i.id);
        const cs = compactKey(suffix);
        if (cs && !idxMap.byCompact.has(cs)) idxMap.byCompact.set(cs, i.id);
        const cn = compactKey(i.name);
        if (cn && !idxMap.byCompact.has(cn)) idxMap.byCompact.set(cn, i.id);
      }
    }
  }
  let fallbackCodePairs = null;
  function codeTwin(itemId) {
    if (typeof itemId !== "string") return null;
    const slash = itemId.indexOf("/");
    if (slash <= 0) return null;
    const parent = itemId.slice(0, slash);
    const repoId = siteRepoPairs.get(parent);
    if (repoId) {
      const src = pairedSourceItems.get(itemId);
      if (src && (src.access === "page" || src.access === "docs")) {
        const target = pairedTargetCode.get(repoId);
        if (target) {
          const suffix = itemId.slice(slash + 1);
          const hit =
            target.bySlug.get(suffix) ||
            (suffix.endsWith("-primitives") && target.bySlug.get(suffix.slice(0, -11))) ||
            (src.slug && target.bySlug.get(src.slug)) ||
            target.byNorm.get(normSlug(src.name)) ||
            target.bySlug.get(normSlug(src.name)) ||
            target.byCompact.get(compactKey(suffix)) ||
            target.byCompact.get(compactKey(src.name)) ||
            null;
          if (hit) return hit;
        }
      }
    }
    return (fallbackCodePairs ??= buildCodePairs(entries, items)).get(itemId) || null;
  }

  // Cached per-entry and per-item classifiers (zero disk bloat).
  const entryMetaCache = new Map();
  const itemMetaCache = new Map();
  const nonUiFlags = new Uint8Array(items.length); // 0 = unknown, 1 = UI, 2 = non-UI (hot-loop fast path)
  const getEntryMeta = (e) => {
    if (!e) return { platforms: ["web"], styles: [], isNoveltyTheme: false };
    let m = entryMetaCache.get(e.id);
    if (!m) entryMetaCache.set(e.id, (m = entryMeta(e)));
    return m;
  };
  const isNonUiItem = (d) => {
    const idx = d - E;
    let flag = nonUiFlags[idx];
    if (!flag) {
      const i = items[idx];
      const p = entries[entryOfItem[idx]];
      flag = itemIsNonUiFast(i, p, getEntryMeta(p)) ? 2 : 1;
      nonUiFlags[idx] = flag;
    }
    return flag === 2;
  };
  const metaOf = (d) => {
    if (!isItem(d)) return getEntryMeta(entries[d]);
    let m = itemMetaCache.get(d);
    if (!m) {
      const i = itemOf(d);
      const p = entryOf(d);
      m = itemMeta(i, p, getEntryMeta(p));
      itemMetaCache.set(d, m);
    }
    return m;
  };

  // Root-site <-> subdomain map (Brief 32 #4): site entry docs indexed by www-less domain, and subdomain entries pointing to their root site.
  const siteByDomain = new Map(); // domain -> [entry doc]
  entries.forEach((e, d) => {
    if (e.kind !== "site") return;
    const dom = String(e.domain || "").toLowerCase().replace(/^www\./, "");
    if (!dom) return;
    const list = siteByDomain.get(dom) || [];
    list.push(d);
    siteByDomain.set(dom, list);
  });
  const subOf = new Map(); // entry doc -> { rootDomain, subLabel }
  entries.forEach((e, d) => {
    const dom = String(e.domain || "").toLowerCase().replace(/^www\./, "");
    if (!dom) return;
    const parts = dom.split(".");
    for (let i = 1; i < parts.length - 1; i++) {
      const root = parts.slice(i).join(".");
      if (siteByDomain.has(root)) {
        subOf.set(d, { rootDomain: root, subLabel: parts.slice(0, i).join(".") });
        break;
      }
    }
  });

  // Navigational queries (brief 19b): a query that is a site's or repo's name ("radix ui" → Radix UI, "shadcn ui" →
  // shadcn/ui), its domain ("tailwindcss.com"), its repo name or owner/repo ("emilkowalski skills") or a name it used
  // to have ("framer motion" → Motion, "successor to Framer Motion") puts that entry first. Names compare without spaces
  // and punctuation; a one-letter typo in a name of 6+ letters still matches. Pages are left out: a page named like a
  // product is about it, not it.
  const compact = compactKey;
  const nameKeys = new Map(); // compact name, domain (with and without its TLD), repo name or owner+repo → [entry doc]
  const formerKeys = new Map(); // compact former name → [entry doc]
  const brandSiteKeys = new Map(); // exact single-brand sites whose compact name === compact domain without TLD ("figma" → figma.com)
  const addKey = (map, k, d) => {
    if (k.length < 3) return;
    const l = map.get(k) || [];
    if (!l.includes(d)) map.set(k, [...l, d]);
  };
  entries.forEach((e, d) => {
    if (e.kind === "page") return;
    const cName = compact(e.name);
    addKey(nameKeys, cName, d);
    // Also index primary brand before a parenthetical suffix ("Base UI (mui/base-ui)" → "baseui")
    // or explicit slash-separated dual names ("React Aria / Adobe React Spectrum" → "reactaria", "adobereactspectrum").
    const baseLabel = String(e.name || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
    if (baseLabel && baseLabel !== e.name) addKey(nameKeys, compact(baseLabel), d);
    if (baseLabel.includes(" / ")) {
      for (const part of baseLabel.split(/\s+\/\s+/)) {
        const k = compact(part);
        if (k.length >= 4) addKey(nameKeys, k, d);
      }
    }
    const dom = String(e.domain || "").replace(/^www\./, "").toLowerCase();
    if (dom && dom !== "github.com") {
      addKey(nameKeys, compact(dom), d);
      const domStem = compact(dom.replace(/\.[a-z]+$/, ""));
      addKey(nameKeys, domStem, d);
      if (e.kind === "site" && cName && cName === domStem) addKey(brandSiteKeys, cName, d);
    }
    const rp = repoOwnerRepo(e);
    if (rp) {
      addKey(nameKeys, compact(rp.repo), d);
      addKey(nameKeys, compact(`${rp.owner}${rp.repo}`), d);
    }
    for (const m of `${e.desc || ""} ${e.about || ""}`.matchAll(/\b(?:formerly(?: known as)?|previously(?: known as)?|successor to|renamed from)\s+([A-Z][\w.\-/]*(?:\s+[A-Z][\w.\-/]*){0,2})/g))
      addKey(formerKeys, compact(m[1]), d);
  });
  // words a name may carry or drop: "lucide icons" → Lucide, "aceternity" → Aceternity UI
  const GENERIC = new Set(["ui", "icons", "icon", "library", "components", "component", "css", "illustrations", "palette", "kit", "app", "website", "site"]);
  const ELEMENT_IDS = new Set(TAXONOMY.elements.map((e) => e.id));
  const CATEGORY_IDS = new Set(TAXONOMY.categories.map((c) => c.id));
  function navigational(query, concepts) {
    const words = split(query.replace(/^https?:\/\//, "").replace(/^www\./, ""));
    if (!words.length) return [];
    const whole = compact(words.join(""));
    // a query made only of design vocabulary ("icon library") describes what it wants; it does not name a site —
    // EXCEPT a single-word exact brand whose own site name AND domain brand both equal the word ("figma" → figma.com,
    // "spline" → spline.design), when that word is not itself an element or category id (so "footer", "cursor", "motion",
    // "figma plugins", "figma templates" stay descriptive).
    if (concepts.every((c) => ["element", "variant", "category", "tr"].includes(c.kind) || (c.kind === "word" && GENERIC.has(c.word)))) {
      if (
        words.length === 1 &&
        concepts.length === 1 &&
        !GENERIC.has(whole) &&
        !ELEMENT_IDS.has(whole) &&
        !CATEGORY_IDS.has(whole) &&
        !ELEMENT_IDS.has(stemWord(whole)) &&
        !CATEGORY_IDS.has(stemWord(whole))
      ) {
        return brandSiteKeys.get(whole) || [];
      }
      return [];
    }
    const keys = [whole];
    if (words.length === 1) keys.push(whole + "ui");
    if (words.length > 1 && GENERIC.has(words.at(-1))) keys.push(compact(words.slice(0, -1).join("")));
    const hit = [...keys.flatMap((k) => nameKeys.get(k) || []), ...(formerKeys.get(whole) || [])]; // an old name only as a whole
    if (!hit.length && whole.length >= 6) for (const [k, ds] of nameKeys) if (k.length >= 6 && editDistance1(whole, k)) hit.push(...ds);
    return [...new Set(hit)];
  }

  function trWordMatches(word, target, stemOfWord) {
    if (word === target) return true;
    if (word.length < 5) return false;
    // Never strip Turkish suffixes off established English words in the index (e.g. "palette")
    const p = P[stemOfWord];
    if (p && p.length >= 15 && !/[çğıöşü]/i.test(word)) return false;
    for (const suf of TR_SUFFIXES) {
      if (word.endsWith(suf) && word.length - suf.length >= 3 && word.slice(0, -suf.length) === target) return true;
    }
    return false;
  }

  /** One query → concepts: [{ word, alts: [{ terms: [term], weight }] }] (score of a concept = best alt). */
  function analyse(query) {
    // Phrases are matched on every word ("list has no items" → empty-state); stopwords only never score alone.
    const words = split(query);
    const used = words.map(() => false);
    const concepts = [];
    const els = [];
    // tag.mjs tokenises ASCII-only: map its token positions back to our words
    const at = [];
    words.forEach((w, k) => tokAscii(w).forEach(() => at.push(k)));
    const text = words.join(" ");
    const take = (a, b) => {
      for (let k = a; k <= b; k++) used[k] = true;
      return words.slice(a, b + 1).join(" ");
    };
    // 1. taxonomy elements and variants ("nav menu" → el:navbar, "mega menu navbar" → + va:navbar/mega-menu)
    // Pass allowWithTail: true so multi-part user queries ("dark saas landing page with bento grid",
    // "navbar with command palette") keep every UI element named after "with".
    for (const h of elementsIn(text, { field: "name", allowWithTail: true })) {
      if (els.includes(h.el) || at[h.span[0]] === undefined) continue;
      els.push(h.el);
      const word = take(at[h.span[0]], at[h.span[1] - 1]);
      const typed = split(word).filter((w) => !STOP.has(w)).map(stemWord);
      // the tag and the typed words add up: "Navbar Gallery" (tag + name) ranks above a tagged "awwwards-nav".
      // When a stopword was dropped the words no longer mean the phrase, so they count only on a tagged doc (`gated`):
      // "no items" (empty-state) types just "item", which every "List Item" has.
      const gated = typed.length < split(word).length;
      const alts = [{ terms: [elTerm(h.el), ...typed], weight: 1, gated }];
      // Enrich element concepts with matching synonym/category expansions so synonyms like slider→carousel,
      // modal↔dialog, toggle↔switch, and bento grid→cat:layout are never dead/shadowed.
      const wToks = split(word);
      for (const row of PHRASES) {
        if (row.kind !== "synonym" && row.kind !== "category") continue;
        if (row.phrase.length !== wToks.length) continue;
        if (row.phrase.some((pw, j) => wToks[j] !== pw && stemWord(wToks[j]) !== stemWord(pw))) continue;
        for (const a of row.alts) {
          if (a.terms.some((t) => t !== elTerm(h.el) && !typed.includes(t))) {
            alts.push({ terms: a.terms, weight: Math.min(0.85, a.weight) });
          }
        }
      }
      concepts.push({ word, kind: "element", el: h.el, alts });
    }
    for (const el of els)
      for (const v of variantsIn(text, el)) {
        const va = TAXONOMY.elements.find((e) => e.id === el).variants.find((x) => x.id === v);
        const textToks = tokAscii(text);
        const matchedSpan = va.aliases.map((a) => ({ a, spans: findSpans(textToks, a) })).find((x) => x.spans.length > 0);
        const alias = matchedSpan?.a || v;
        if (matchedSpan) {
          for (const [s0, s1] of matchedSpan.spans) {
            if (at[s0] !== undefined && at[s1 - 1] !== undefined) take(at[s0], at[s1 - 1]);
          }
        } else {
          split(alias).forEach((w) => {
            const k = words.indexOf(w);
            if (k >= 0) used[k] = true;
          });
        }
        concepts.push({ word: alias, kind: "variant", el, variant: v, alts: [{ terms: [vaTerm(el, v), ...tokens(alias)], weight: 1 }] });
      }
    // 2. synonyms, categories and Turkish aliases, longest phrase first; one concept per synonym group
    const stems = words.map(stemWord);
    const groups = new Set();
    for (const row of PHRASES)
      for (let i = 0; i + row.phrase.length <= words.length; i++) {
        const mismatch = row.phrase.some((w, j) =>
          used[i + j] ||
          (row.kind === "tr" ? !trWordMatches(words[i + j], w, stems[i + j]) : words[i + j] !== w && stems[i + j] !== stemWord(w)),
        );
        if (mismatch) continue;
        if (row.phrase.every((w) => STOP.has(w))) continue;
        const word = take(i, i + row.phrase.length - 1);
        if (row.group && groups.has(row.group)) continue;
        if (row.group) groups.add(row.group);
        concepts.push({ word, kind: row.kind, alts: row.alts });
      }
    // 3. the remaining words, with a fuzzy fallback for unknown words of 5+ letters
    words.forEach((w, k) => {
      if (used[k] || STOP.has(w)) return;
      const t = stemWord(w);
      const alts = [{ terms: [t], weight: 1 }];
      if (!P[t] && w.length >= 5) for (const v of vocab) if (editDistance1(t, v)) alts.push({ terms: [v], weight: 0.6 });
      concepts.push({ word: w, kind: "word", alts });
    });
    return { concepts, elements: els, empty: !words.length };
  }

  // BM25F contribution of one term: Map(doc → [score, mask])
  function termScores(t) {
    const p = P[t];
    const out = new Map();
    if (!p) return out;
    const w = idf(t);
    for (let k = 0; k < p.length; k += 3) {
      const d = p[k];
      const tf = p[k + 1] / 100;
      out.set(d, [(w * tf * (K1 + 1)) / (tf + K1), p[k + 2]]);
    }
    return out;
  }

  const wordIdf = (alt) => alt.terms.filter((t) => !t.includes(":")).reduce((n, t) => n + idf(t), 0);

  const termCache = new Map();
  const scoresOf = (t) => {
    if (!termCache.has(t)) {
      if (termCache.size > 2000) termCache.clear();
      termCache.set(t, termScores(t));
    }
    return termCache.get(t);
  };

  // the field names of a posting mask ("listed" shows as element, "page" as description, "meta" as parent), made once per mask value
  const maskNames = new Map();
  const fieldNames = (mask) => {
    let names = maskNames.get(mask);
    if (!names)
      maskNames.set(
        mask,
        (names = [
          ...new Set(
            FIELDS.filter((_, i) => mask & (1 << i)).map((f) => (f === "listed" ? "element" : f === "page" ? "description" : f === "meta" ? "parent" : f)),
          ),
        ]),
      );
    return names;
  };

  const normExcluded = (ex) => {
    if (!ex) return null;
    const list = ex instanceof Set ? [...ex] : Array.isArray(ex) ? ex : [ex];
    if (!list.length) return null;
    return new Set(list.map((x) => String(x || "").trim().toLowerCase().replace(/^www\./, "")).filter(Boolean));
  };
  const isNonUiEntry = (e) => {
    if (!e) return false;
    if (isAssetParentEntry(e)) return true;
    const em = getEntryMeta(e);
    if (em.platforms.length > 0 && em.platforms.every((p) => NON_UI_PLATFORMS.has(p))) return true;
    return e.type === "tool" || e.type === "generator" || e.type === "plugin" || e.type === "agent-skill";
  };
  const buildCtx = (query, f, hasElement = false, navHits = []) => {
    const wantFw = f.framework ? normalizeFramework(f.framework) : null;
    const explicitNonUi =
      NON_UI_PLATFORMS.has(f.platform) ||
      SPECIALTY_FW.has(wantFw) ||
      f.role === "asset" ||
      f.role === "utility";
    const navNonUi = navHits.length > 0 && navHits.every((d) => isNonUiEntry(entries[d]));
    const wantsNonUi = explicitNonUi || navNonUi || NON_UI_QUERY_RE.test(query || "");
    const wantsOtherFw =
      Boolean(wantFw && wantFw !== "react") ||
      Boolean(f.platform && f.platform !== "web") ||
      NON_REACT_FW_RE.test(query || "");
    return {
      wantsNonUi,
      hasElement,
      excludeNonUi: Boolean(f.excludeNonUi && !wantsNonUi),
      wantsResource: RESOURCE_QUERY_RE.test(query || ""),
      excludedRegs: normExcluded(f.exclude_registries),
      itemScope: f.scope === "items",
      wantsPrimitive: PRIMITIVE_QUERY_RE.test(query || ""),
      wantsOtherFw,
    };
  };
  const DEFAULT_CTX = {
    wantsNonUi: false,
    hasElement: false,
    excludeNonUi: false,
    wantsResource: false,
    excludedRegs: null,
    itemScope: false,
    wantsPrimitive: false,
    wantsOtherFw: false,
  };

  // Precompute per-entry craft & authority prior (bounded, deterministic, zero disk cost).
  // Flagship craft kits/galleries/taste canon rise above 1-mention weekend clones and template mills;
  // unreadable skills.sh wrappers whose canonical GitHub repo exists in the catalog stay behind the readable repo.
  const curation = loadCuration();
  const skillsDupSet = new Set();
  for (const e of entries) {
    if (e.domain !== "skills.sh") continue;
    const m = /^https?:\/\/skills\.sh\/([^/]+)\/([^/?#]+)/i.exec(e.url || "");
    if (!m) continue;
    const repoId = `github-com-${m[1].toLowerCase()}-${m[2].toLowerCase()}`.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-");
    if (byEntryId.has(repoId)) skillsDupSet.add(e.id);
  }
  const entryCraftPrior = entries.map((e) => {
    let c = 1;
    if (curation.flagship.has(e.id)) c *= 1.09;
    else if (curation.demoted.has(e.id)) c *= 0.76;
    if ((e.origins || []).includes("curated") || e.origin === "curated") c *= 1.02;
    if (e.mentions > 1) c *= 1 + 0.016 * Math.log1p(Math.min(e.mentions - 1, 50));
    if (skillsDupSet.has(e.id)) c *= 0.65;
    return c;
  });
  const itemCraftPrior = entries.map((e) => {
    let c = 1;
    if (curation.flagship.has(e.id)) c *= 1.11;
    else if (curation.demoted.has(e.id)) c *= 0.62;
    if ((e.origins || []).includes("curated") || e.origin === "curated") c *= 1.02;
    if (e.mentions > 1) c *= 1 + 0.015 * Math.log1p(Math.min(e.mentions - 1, 50));
    return c;
  });

  const AUTO_ITEM = 0.92;
  const NON_UI_PRIOR = 0.72;
  const UTIL_TYPES = new Set(["registry:lib", "registry:style"]);
  const UTIL_NAMES = new Set(["utils", "util", "index", "cn", "style", "styles", "cli"]);
  const UTIL_QUERY = /\b(utils?|utilit(?:y|ies)|styles?|themes?|configs?|index|cn)\b/i;
  const isGenericUtilItem = (i) => {
    if (i.type && UTIL_TYPES.has(i.type)) return true;
    const nm = i.name;
    if (nm && nm.length <= 8 && UTIL_NAMES.has(nm.trim().toLowerCase())) return true;
    const sl = i.slug;
    if (sl) return sl.length <= 6 && UTIL_NAMES.has(sl.toLowerCase());
    const sLen = i.id.length - i.parent.length - 1;
    return sLen >= 2 && sLen <= 6 && UTIL_NAMES.has(i.id.slice(i.parent.length + 1).toLowerCase());
  };
  const DOMAIN_LITERAL = /(?:^|[\s/])(?:www\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?=$|[\s/?#])/gi;

  function prior(d, ctx = DEFAULT_CTX) {
    if (isItem(d)) {
      const i = itemOf(d);
      const eIdx = entryOfItem[d - E];
      const accessW = ctx.itemScope
        ? i.access === "code"
          ? 1.24
          : i.access === "gated"
            ? 0.74
            : i.granularity === "example"
              ? 0.66
              : 0.90
        : i.access === "code"
          ? 1.12
          : i.access === "gated"
            ? 0.84
            : 1;
      let p =
        accessW *
        (eIdx !== undefined ? itemCraftPrior[eIdx] : 1) *
        (i.install_url ? 1.02 : 1) *
        (i.auto ? AUTO_ITEM : 1);
      if (!ctx.wantsNonUi) {
        if ((i.from !== "repo-skill" || ctx.hasElement) && isNonUiItem(d)) p *= NON_UI_PRIOR;
      }
      if (ctx.itemScope) {
        if (!ctx.wantsOtherFw) {
          const fw = eIdx !== undefined ? entryFramework[eIdx] : null;
          if (fw && fw !== "react" && fw !== "html" && !SPECIALTY_FW.has(fw)) p *= 0.80;
        }
      }
      if (ctx.wantsResource && i.granularity === "example") p *= 0.85;
      return p;
    }
    const e = entries[d];
    let p;
    if (mapped.has(e.id)) p = 1.08;
    else if (e.reach && e.reach.ok === false) p = hasRecord(e) ? 0.92 : 0.80;
    else {
      const pr = e.probe || {};
      p = pr.registry || pr.registry_index || pr.registry_root || pr.llms || e.kind === "repo" ? 1.08 : 1;
    }
    p *= entryCraftPrior[d] ?? 1;
    if (ctx.wantsResource && e.kind !== "page" && RESOURCE_ENTRY_TYPES.has(e.type)) p *= 1.12;
    return p;
  }

  /**
   * Filters:
   * - element, variant, kind, category, registry, access, stack, framework, scope ("all" | "entries" | "items")
   * - platform (PLATFORMS; "mobile" matches react-native/ios/flutter/android)
   * - style (STYLES)
   * - role (ROLES; "component" matches component+animation, "animation" matches animation role or animated style,
   *         "block"/"asset"/"utility" match exact role)
   * - exclude_registries (Array/Set of entry ids or domains, case-insensitive, www-stripped)
   * - excludeNonUi (boolean; skips isNonUi items unless platform/role/query explicitly requests non-UI)
   */
  function passes(d, f, ctx = DEFAULT_CTX) {
    if (f.scope === "entries" && isItem(d)) return false;
    if (f.scope === "items" && !isItem(d)) return false;
    const entry = entryOf(d);
    if (f.kind && (isItem(d) || entry.kind !== f.kind)) return false;
    if (f.category && !entry?.categories.includes(f.category)) return false;
    if (f.registry && (!isItem(d) || (entry.id !== f.registry && entry.domain !== f.registry))) return false;
    if (f.framework) {
      const want = normalizeFramework(f.framework);
      if (want) {
        const eIdx = isItem(d) ? entryOfItem[d - E] : d;
        const parentFw = entryFramework[eIdx];
        if (parentFw && SPECIALTY_FW.has(parentFw)) {
          if (parentFw !== want) return false;
        } else {
          const item = isItem(d) ? itemOf(d) : null;
          const itemStacks = item ? (item.stacks || []).map(normalizeFramework).filter(Boolean) : [];
          const hasItemFw = itemStacks.some((s) => WEB_FRAMEWORKS.has(s) || NATIVE_FRAMEWORKS.has(s) || SPECIALTY_FW.has(s));
          let fws;
          if (hasItemFw) {
            fws = new Set(itemStacks);
          } else if (item) {
            const em = getEntryMeta(entry);
            const hasParentWebFw = em.platforms.some((p) => WEB_FW_PLATFORMS.has(p));
            const itemSlug = String(item.slug || (item.id && item.parent ? item.id.slice(item.parent.length + 1) : "") || "");
            const scoped = explicitWebFrameworks(item, String(item.name || ""), itemSlug, hasParentWebFw);
            if (scoped.size > 0) {
              fws = scoped;
            } else {
              fws = entryFrameworks[eIdx];
              // Untagged shadcn registries default to React unless classified under another platform/framework.
              if ((!fws || !fws.size) && item.from === "registry" && !parentFw && em.platforms.includes("web") && !em.platforms.some((p) => WEB_FW_PLATFORMS.has(p) || MOBILE_PLATFORMS.has(p) || NON_UI_PLATFORMS.has(p))) {
                fws = new Set(["react"]);
              }
            }
          } else {
            fws = entryFrameworks[eIdx];
          }
          if (!fws || !fws.has(want)) return false;
        }
      }
    }
    const ex = ctx.excludedRegs;
    if (ex && entry) {
      const eid = String(entry.id || "").toLowerCase();
      const edom = String(entry.domain || "").toLowerCase().replace(/^www\./, "");
      if (ex.has(eid) || (edom && ex.has(edom))) return false;
    }
    if (f.platform && !metaOf(d).platforms.includes(f.platform)) return false;
    if (f.style && !metaOf(d).styles.includes(f.style)) return false;
    if (isItem(d)) {
      const i = itemOf(d);
      if (f.element && !(i.elements || []).includes(f.element)) return false;
      if (f.variant && !Object.values(i.variants || {}).some((vs) => vs.includes(f.variant))) return false;
      if (f.access && i.access !== f.access) return false;
      if (f.preview && !i.preview) return false;
      if (f.stack && !(i.stacks || []).includes(f.stack)) return false;
      if (f.role) {
        const m = metaOf(d);
        if (f.role === "component") {
          if (m.role !== "component" && m.role !== "animation") return false;
        } else if (f.role === "animation") {
          if (m.role !== "animation" && !m.styles.includes("animated")) return false;
        } else if (m.role !== f.role) return false;
      }
      if (ctx.excludeNonUi && isNonUiItem(d)) return false;
    } else {
      if (f.element && !index.entry_elements[d].includes(f.element)) return false;
      if (f.variant || f.access || f.preview || f.stack || f.role) return false;
    }
    return true;
  }

  /** doc → { s, hit, hitW, coreHit, matched } + { totalW, coreCount } for every doc a concept scores */
  function scoreConcepts(concepts) {
    const acc = new Map();
    const hasTaxonomy = concepts.some((c) => c.kind !== "word");
    const hasTr = concepts.some((c) => c.kind === "tr");
    const maxIdf = Math.log(1 + N);
    const highThresh = N >= 1000 ? 0.53 * maxIdf : 0.72 * maxIdf;
    const conceptMeta = (c) => {
      if (c.kind !== "word") return { weight: 1, core: true };
      const t = c.alts[0]?.terms?.[0];
      if (t && (AESTHETIC_PLAIN.has(t) || AESTHETIC_PLAIN.has(c.word))) {
        return { weight: hasTaxonomy ? (hasTr ? 0.75 : 0.95) : 1, core: true };
      }
      if (!t || GENERIC_PLAIN.has(t) || GENERIC_PLAIN.has(c.word)) {
        return { weight: hasTaxonomy ? 0.40 : 0.75, core: false };
      }
      if (!hasTaxonomy) return { weight: 1, core: true };
      if (hasTr) return { weight: 0.7, core: false };
      const wIdf = idf(t);
      if (!wIdf || wIdf < highThresh) return { weight: 0.72, core: false };
      return { weight: 0.9, core: true };
    };
    let totalW = 0;
    let coreCount = 0;
    for (const c of concepts) {
      const { weight, core } = conceptMeta(c);
      totalW += weight;
      if (core) coreCount++;
      const best = new Map(); // doc → [score, mask]
      // A synonym's words count at most as much as the typed words would: their idf is capped at the typed alt's.
      // Uncapped, a rarer synonym outweighs the word itself ("radix" for "shadcn": every Radix repo above shadcn/ui).
      const typedIdf = wordIdf(c.alts[0]);
      for (const alt of c.alts) {
        const scale = typedIdf && alt !== c.alts[0] ? Math.min(1, typedIdf / (wordIdf(alt) || typedIdf)) : 1;
        // tags (el:, va:, cat:) add up on their own; the words of an alt count only when all of them are there,
        // so "no items" (empty state) does not reward every "list item"
        const tags = alt.terms.filter((t) => t.includes(":")).map(scoresOf);
        const words = alt.terms.filter((t) => !t.includes(":")).map(scoresOf);
        const docs = new Set([...tags, ...words].flatMap((m) => [...m.keys()]));
        for (const d of docs) {
          let s = 0;
          let mask = 0;
          for (const m of tags) {
            const v = m.get(d);
            if (v) {
              s += v[0];
              mask |= v[1];
            }
          }
          if ((!alt.gated || s) && words.every((m) => m.has(d)))
            for (const m of words) {
              const v = m.get(d);
              s += v[0] * scale;
              mask |= v[1];
            }
          if (!s) continue;
          s *= alt.weight;
          const cur = best.get(d);
          if (!cur || s > cur[0]) best.set(d, [s, mask]);
        }
      }
      for (const [d, [s, mask]] of best) {
        let a = acc.get(d);
        if (!a) acc.set(d, (a = { s: 0, hit: 0, hitW: 0, coreHit: 0, matched: [] }));
        a.s += s * weight;
        a.hit++;
        a.hitW += weight;
        if (core) a.coreHit++;
        a.matched.push([c.word, fieldNames(mask)[0] || "text"]);
      }
    }
    acc._totalW = totalW || concepts.length || 1;
    acc._coreCount = coreCount;
    return acc;
  }

  /**
   * A doc's score from its concept hits: importance-weighted coverage (missing a low-weight filler word like "real" or
   * "style" never causes a -43% cliff), bonus when all core concepts match, times the craft/readability prior.
   */
  const conceptScore = (d, a, n, ctx = DEFAULT_CTX, totalW = n, coreCount = n) => {
    const coverage = totalW > 0 ? Math.min(1, (a.hitW ?? a.hit) / totalW) : a.hit / n;
    const allCore = coreCount > 1 ? (a.coreHit ?? a.hit) >= coreCount : a.hit === n && n > 1;
    const allBonus = a.hit === n && n > 1 ? 1.2 : allCore ? 1.17 : 1;
    return a.s * (0.42 + 0.58 * coverage * coverage) * allBonus * prior(d, ctx);
  };

  /** → { analysis, ranked: [{ d, score, matched: [[word, field]] }] } over every doc that passes the filters */
  function rank(query, f = {}) {
    const rawQuery = String(query || "");
    const analysis = analyse(rawQuery);
    const { concepts } = analysis;
    const navHits = concepts.length ? navigational(query || "", concepts) : [];
    const ctx = buildCtx(query || "", f, analysis.elements.length > 0 || Boolean(f.element), navHits);
    if (!concepts.length) return { analysis, ranked: rankFilters(f, ctx) };
    const acc = scoreConcepts(concepts);
    const hasFilter = Boolean(
      f.scope ||
        f.kind ||
        f.category ||
        f.registry ||
        f.element ||
        f.variant ||
        f.access ||
        f.preview ||
        f.stack ||
        f.framework ||
        f.platform ||
        f.style ||
        f.role ||
        ctx.excludeNonUi ||
        ctx.excludedRegs,
    );
    const ranked = [];
    const entryHits = new Map(); // entry doc d (< E) -> hit object (avoids 40k-item Map allocation)
    const n = concepts.length;
    const wantsUtil = UTIL_QUERY.test(rawQuery);
    const wantFw = f.framework ? normalizeFramework(f.framework) : null;
    const allowSpecialty = {
      remotion: wantFw === "remotion" || SPECIALTY_QUERY.remotion.test(rawQuery),
      tui: wantFw === "tui" || SPECIALTY_QUERY.tui.test(rawQuery),
      pdf: wantFw === "pdf" || SPECIALTY_QUERY.pdf.test(rawQuery),
    };
    const matchedDomains = new Set();
    for (const m of rawQuery.matchAll(DOMAIN_LITERAL)) {
      const dom = m[1].toLowerCase();
      if (siteByDomain.has(dom)) matchedDomains.add(dom);
    }
    for (const [d, a] of acc) {
      if (hasFilter && !passes(d, f, ctx)) continue;
      let score = conceptScore(d, a, n, ctx, acc._totalW, acc._coreCount);
      if (isItem(d)) {
        const i = itemOf(d);
        if (!wantsUtil && isGenericUtilItem(i)) score *= 0.55;
        const fw = entryFramework[entryOfItem[d - E]];
        if (fw && SPECIALTY_FW.has(fw) && !allowSpecialty[fw] && (ctx.wantsNonUi || !isNonUiItem(d))) score *= 0.72;
      } else if (matchedDomains.size) {
        const e = entries[d];
        const dom = String(e.domain || "").replace(/^www\./, "").toLowerCase();
        if (e.kind === "site" && matchedDomains.has(dom)) score *= 1.25;
        else if (dom && !matchedDomains.has(dom) && [...matchedDomains].some((root) => dom.endsWith("." + root))) score *= 0.85;
      }
      const hit = { d, score, matched: a.matched };
      ranked.push(hit);
      if (d < E) entryHits.set(d, hit);
    }
    // Brief 32 #4: root site over its subdomains when the query names the site (e.g. "21st.dev react components")
    if (matchedDomains.size) {
      for (const dom of matchedDomains) {
        const roots = siteByDomain.get(dom);
        if (!roots?.length) continue;
        let maxSub = 0;
        for (const [d, r] of entryHits) {
          const edom = String(entries[d].domain || "").toLowerCase().replace(/^www\./, "");
          if (edom.endsWith("." + dom) && !matchedDomains.has(edom) && r.score > maxSub) maxSub = r.score;
        }
        if (maxSub > 0) {
          for (const rootDoc of roots) {
            if (hasFilter && !passes(rootDoc, f, ctx)) continue;
            const cur = entryHits.get(rootDoc);
            if (cur) cur.score = Math.max(cur.score, maxSub * 1.02);
            else {
              const hit = { d: rootDoc, score: maxSub * 1.02, matched: [[dom, "domain"]] };
              ranked.push(hit);
              entryHits.set(rootDoc, hit);
            }
          }
        }
      }
    }
    // Also when a creator/misc subdomain site ranks above its root site without the query naming the subdomain's label
    const qLower = rawQuery.toLowerCase();
    const STANDARD_SUB = new Set(["ui", "docs", "pro", "app", "styles", "blog", "api", "cdn", "web"]);
    let qWords = null;
    for (const [d, r] of entryHits) {
      if (entries[d].kind !== "site") continue;
      const sub = subOf.get(d);
      if (!sub || STANDARD_SUB.has(sub.subLabel)) continue;
      qWords ??= new Set(split(qLower));
      if (split(sub.subLabel).some((t) => qWords.has(t))) continue; // query explicitly asks for this subdomain
      const rootBrand = sub.rootDomain.split(".")[0];
      if (!split(rootBrand).every((t) => qWords.has(t))) continue;
      for (const rd of siteByDomain.get(sub.rootDomain) || []) {
        const rr = entryHits.get(rd);
        if (rr && rr.score < r.score && rr.score >= r.score * 0.75) rr.score = r.score * 1.02;
      }
    }
    // When the query combines an exact root site/repo brand name with an element/topic (e.g. "base ui popover",
    // "numberflow animated counter", "react aria components"), keep matching root site/repo entries ahead of
    // incidental `kind: "page"` docs pages and third-party wrappers that mention the brand in passing.
    if (concepts.length > 1) {
      const brandParts = concepts.filter((c) => c.kind === "word" || (c.kind === "synonym" && !ELEMENT_IDS.has(c.word)));
      const nonBrandCount = concepts.length - brandParts.length;
      const singleWordNoise = brandParts.length === 1 && (GENERIC.has(brandParts[0].word) || SITE_NAME_NOISE.has(brandParts[0].word));
      if (brandParts.length >= 1 && nonBrandCount >= 1 && !singleWordNoise && brandParts.some((c) => !GENERIC.has(c.word))) {
        const brandKey = compact(brandParts.map((c) => c.word).join(""));
        const isTaxWord =
          SITE_NAME_NOISE.has(brandKey) ||
          ELEMENT_IDS.has(brandKey) ||
          CATEGORY_IDS.has(brandKey) ||
          ELEMENT_IDS.has(stemWord(brandKey)) ||
          CATEGORY_IDS.has(stemWord(brandKey));
        const brandDocs = brandKey.length >= 4 && !isTaxWord ? nameKeys.get(brandKey) || [] : [];
        if (brandDocs.length) {
          let topEntry = 0;
          for (const r of entryHits.values()) if (r.score > topEntry) topEntry = r.score;
          if (topEntry > 0) {
            for (const d of brandDocs) {
              if (hasFilter && !passes(d, f, ctx)) continue;
              const a = acc.get(d);
              const hasAllEls =
                analysis.elements.length > 0 && analysis.elements.every((el) => index.entry_elements[d].includes(el));
              if (!a || (a.hit < n && !hasAllEls)) continue;
              const r = entryHits.get(d);
              if (r) r.score = Math.max(r.score, topEntry * 1.05);
            }
          }
        }
      }
    }

    let top = 0;
    for (let k = 0; k < ranked.length; k++) if (ranked[k].score > top) top = ranked[k].score;
    if (!top) top = 1;
    for (const d of navHits) {
      if (hasFilter && !passes(d, f, ctx)) continue;
      const r = entryHits.get(d);
      if (r) r.score = Math.max(r.score, top * 1.01);
      else {
        const hit = { d, score: top * 1.01, matched: [[rawQuery, "name"]] };
        ranked.push(hit);
        entryHits.set(d, hit);
      }
    }
    ranked.sort((a, b) => b.score - a.score || a.d - b.d);
    return { analysis, ranked };
  }

  // ---------------------------------------------------------------- filters only (brief 20b)
  // `{category: "fonts"}`, `{element: "navbar"}`, `{kind: "repo"}` with no query words. Sorting every passing doc by
  // name put "1942 Report" and "20 Db" first. Now the filters themselves are the query: an element or variant is its
  // taxonomy concept, a category its tag plus its own aliases (as the query path builds them), scored the same way;
  // matched stays empty (the words are not the agent's). Items are spread: at most ITEMS_PER_ENTRY of one entry before
  // any entry's next ones. What nothing scores (a category's items have no category of their own, a weak entry tag,
  // every doc of a kind-only call) comes last, spread over entries (items) or primary categories (entries) instead
  // of A–Z; the counts never change. Inside one site (a registry filter: list_pages, search_components {registry}) the
  // name order stays: it is that site's directory.
  const ITEMS_PER_ENTRY = 2;
  // An entry that lists the category second or later (a branding archive under fonts) counts this much of one whose
  // primary category it is (a record names its primary category first).
  const SECONDARY_CATEGORY = 0.6;

  function filterConcepts(f) {
    const out = [];
    if (f.element) {
      const c = analyse(f.element.replace(/-/g, " ")).concepts.find((x) => x.kind === "element" && x.el === f.element);
      out.push(c || { word: f.element, kind: "element", el: f.element, alts: [{ terms: [elTerm(f.element)], weight: 1 }] });
    }
    if (f.variant) {
      const owners = TAXONOMY.elements.filter((e) => (!f.element || e.id === f.element) && (e.variants || []).some((v) => v.id === f.variant));
      if (owners.length) out.push({ word: f.variant, kind: "variant", alts: owners.map((e) => ({ terms: [vaTerm(e.id, f.variant), ...tokens(f.variant.replace(/-/g, " "))], weight: 1 })) });
    }
    if (f.category) {
      const c = TAXONOMY.categories.find((x) => x.id === f.category);
      if (c) out.push({ word: c.id, kind: "category", alts: [c.id.replace(/-/g, " "), ...c.aliases].map((a) => ({ terms: [...tokens(a), catTerm(c.id)], weight: 1 })) });
    }
    return out;
  }

  /** Round-robin over groups (in the order given): the first of each, then the second of each … */
  function spread(groups) {
    const out = [];
    for (let k = 0, more = true; more; k++) {
      more = false;
      for (const g of groups)
        if (k < g.length) {
          out.push(g[k]);
          more = true;
        }
    }
    return out;
  }

  function rankFilters(f, ctx = buildCtx("", f)) {
    const passing = [];
    for (let d = 0; d < N; d++) if (passes(d, f, ctx)) passing.push(d);
    const nameOf = (d) => String(isItem(d) ? itemOf(d).name || itemOf(d).id : entries[d].name || entries[d].id).toLowerCase();
    if (f.registry) {
      const ranked = passing.map((d) => ({ d, score: prior(d, ctx), matched: [] }));
      return ranked.sort((a, b) => b.score - a.score || nameOf(a.d).localeCompare(nameOf(b.d)));
    }
    const concepts = filterConcepts(f);
    const acc = concepts.length ? scoreConcepts(concepts) : new Map();
    const secondary = (d) => (f.category && !isItem(d) && entries[d].categories[0] !== f.category ? SECONDARY_CATEGORY : 1);
    const scored = passing
      .filter((d) => acc.has(d))
      .map((d) => ({ d, score: conceptScore(d, acc.get(d), concepts.length, ctx, acc._totalW, acc._coreCount) * secondary(d), matched: [] }));
    scored.sort((a, b) => b.score - a.score || a.d - b.d);
    // at most ITEMS_PER_ENTRY items of one entry, then the next round: the order inside each round stays by score
    const rounds = [];
    const seen = new Map();
    for (const r of scored) {
      let k = 0;
      if (isItem(r.d)) {
        const parent = itemOf(r.d).parent;
        const n = seen.get(parent) || 0;
        seen.set(parent, n + 1);
        k = Math.floor(n / ITEMS_PER_ENTRY);
      }
      (rounds[k] ||= []).push(r);
    }
    const ranked = rounds.flat();
    // scores stay non-increasing down the list (the answer's "strong hit" cut reads them in order)
    for (let i = 1; i < ranked.length; i++) ranked[i].score = Math.min(ranked[i].score, ranked[i - 1].score);
    // the rest: entries spread over their primary category (taxonomy order), items over their entry (ordered by
    // craft prior, NOT alphabetical ID — fixes filter-only style/platform/role/framework returning A-Z clones!)
    const entryRank = new Map(ranked.filter((r) => !isItem(r.d)).map((r, n) => [entries[r.d].id, n]));
    const rest = passing.filter((d) => !acc.has(d));
    const byGroup = new Map();
    const groupPrior = new Map();
    for (const d of rest) {
      const key = isItem(d) ? `i:${itemOf(d).parent}` : `e:${entries[d].categories[0] || ""}`;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(d);
      if (isItem(d) && !groupPrior.has(key)) {
        const eIdx = entryOfItem[d - E];
        groupPrior.set(key, eIdx !== undefined ? itemCraftPrior[eIdx] : 1);
      }
    }
    const catOrder = new Map(TAXONOMY.categories.map((c, n) => [`e:${c.id}`, n]));
    const groupRank = (key) => (key.startsWith("e:") ? -1e6 + (catOrder.get(key) ?? 1e5) : entryRank.get(key.slice(2)) ?? 1e6);
    const groups = [...byGroup]
      .sort((a, b) => groupRank(a[0]) - groupRank(b[0]) || (groupPrior.get(b[0]) || 1) - (groupPrior.get(a[0]) || 1) || a[0].localeCompare(b[0]))
      .map(([, ds]) => ds);
    const itemRichness = (d) => {
      const i = itemOf(d);
      const m = metaOf(d);
      return prior(d, ctx) * (i.preview ? 1.08 : 1) * (i.elements?.length ? 1.06 : 1) * (m.isGenericPrimitive ? 0.84 : 1) * (m.isNoveltyTheme ? 0.72 : 1);
    };
    for (const g of groups) {
      if (!isItem(g[0])) g.sort((a, b) => prior(b, ctx) - prior(a, ctx) || nameOf(a).localeCompare(nameOf(b)));
      else g.sort((a, b) => itemRichness(b) - itemRichness(a) || nameOf(a).localeCompare(nameOf(b)));
    }
    const baseCap = ranked.length ? ranked[ranked.length - 1].score * 0.5 : 10;
    const spreadRest = spread(groups);
    for (let k = 0; k < spreadRest.length; k++) {
      const d = spreadRest[k];
      const sc = concepts.length ? 0 : Number(((isItem(d) ? itemRichness(d) : prior(d, ctx)) * baseCap).toFixed(4));
      ranked.push({ d, score: sc, matched: [] });
    }
    return ranked;
  }

  return { analyse, rank, isItem, itemOf, entryOf, metaOf, codeTwin, siteRepoPairs, description, image, close, entries, items, N, E, entryElements: index.entry_elements };
}
