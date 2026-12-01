// Ranked search over catalog entries and their items (MCP-PLAN 3.5–3.6). No dependencies, no network.
// buildIndex() turns catalog entries + items into BM25 postings (written by tools/index.mjs to
// catalog/search-index.json); createSearch() answers queries against it with taxonomy query expansion.
import { existsSync, statSync, openSync, readSync, closeSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { FILE, loadJSON, repoParts, slug } from "./lib.mjs";
import { TAXONOMY, elementsIn, variantsIn, tok as tokAscii, SKIP_TYPE } from "./tag.mjs";

export const INDEX_FILE = FILE.catalog.replace(/catalog\.json$/, "search-index.json");
/** Fingerprint of the catalog entries an index was built from: content, not file times (a checkout or clone resets those). */
export const catalogFingerprint = (entries) => createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
export const INDEX_SCHEMA = 9; // 3: item records carry `auto`, prior() reads it · 4: packed on disk (packIndex / unpackIndex) · 5: keywords field (Phase 2B) · 6: listed field (brief 19) · 7: descriptions side file, derived urls and names, self-delimiting postings (brief 25) · 8: page images in the side file, `preview` flag (brief 30) · 9: item `meta` field (parent stack/style/repo inheritance, bit 5) + deduplicated slug tokens + -able/-ible stemming

// ---------------------------------------------------------------- tokens

// Unicode letters stay together (Turkish queries), camelCase and letter/digit boundaries split.
// Exported for tools/sections.mjs, which tokenises with the same boundaries.
export const split = (s) =>
  String(s || "")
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

/** Light English stemming: plurals, -ing, -ed, -ation, -able/-ible (swipeable → swipe, draggable → drag). */
export function stemWord(w) {
  if (w.length < 4 || /\d/.test(w)) return w;
  if (/(ss|us|is)$/.test(w)) return w;
  if (/ies$/.test(w) && w.length > 4) w = w.slice(0, -3) + "y";
  else if (/(ches|shes|xes|zes|sses)$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 6 && w.endsWith("ation")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 6 && /(?:able|ible)$/.test(w) && !NO_ABLE.has(w) && !KEEP_ABLE_SUFFIX.test(w)) {
    let base = w.slice(0, -4);
    if (/([bdfgmnprt])\1$/.test(base)) base = base.slice(0, -1);
    if (base.length >= 3) return base;
  }
  return w;
}

export const tokens = (s) => split(s).map(stemWord);

const STOP = new Set(
  "a an the and or of for to in on with my our your their its it is are be this that these those from by at as into when what how which who has have no not any some can i we you me show find give get need want looking like".split(" "),
);

// ---------------------------------------------------------------- item / entry classifiers (pure, zero disk bloat)

export const PLATFORMS = ["web", "mobile", "react-native", "ios", "flutter", "android", "vue", "svelte", "angular", "solid", "terminal", "video", "pdf-email"];
export const ROLES = ["component", "block", "animation", "asset", "utility"];
export const STYLES = ["minimal", "brutalist", "glass", "ios-native", "material-3", "retro", "playful", "editorial", "3d", "bento", "dark-tech", "animated"];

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
];

const ANIM_ITEM_RE = /\b(?:animat\w*|shimmer|ripple|glitch|typewriter|confetti|sparkle|beam|aurora|meteor|vortex|spotlight|parallax|marquee|morph|kinetic|orbit|particle|hover[- ]?effect|text[- ]?effect|cursor|magnetic|spring|flip|bounce|scramble|decrypt|matrix|wobble|tilt)\b/i;

/** Entry-level platform, style and novelty metadata (pure, cached per entry in createSearch). */
export function entryMeta(entry) {
  if (!entry) return { platforms: ["web"], styles: [], isNoveltyTheme: false };
  const id = String(entry.id || "").toLowerCase();
  const domain = String(entry.domain || "").toLowerCase().replace(/^www\./, "");
  const name = String(entry.name || "");
  const desc = String(entry.desc || "");
  const stack = (entry.stack || []).map((s) => String(s).toLowerCase());
  const stackSet = new Set(stack);
  const idDom = `${id} ${domain}`;
  const nameDesc = `${name} ${desc}`;
  const idNameDesc = `${idDom} ${nameDesc}`;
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
      /(?:svelte|^sv-|more-shadcn-noair)/.test(idDom)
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
  for (const [styleId, re] of STYLE_PATTERNS) {
    if (re.test(idNameDesc)) styles.push(styleId);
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

  // Bare single-concept shadcn primitive (NOT blocks, animations, styled/animated libraries, or showcase widgets)
  const normName = slug(itemName);
  const normNoUi = normName.replace(/^ui-/, "");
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
function entryFields(e) {
  const cats = e.categories.map((id) => TAXONOMY.categories.find((c) => c.id === id)).filter(Boolean);
  const els = e.elements || [];
  const weak = new Set(e.elements_weak || []);
  const rec = hasRecord(e);
  const named = new Set(rec ? elementsIn(`${e.name} ${e.desc || ""}`, { field: "name" }).map((h) => h.el) : []);
  const about = (el) => !rec || named.has(el);
  const type = rec && e.type ? TAXONOMY.types.find((t) => t.id === e.type) : null;
  const aboutText = e.about && e.about !== e.desc ? e.about : "";
  return {
    elements: els,
    fields: {
      name: [...tokens(e.name), ...split(e.name).filter((w) => w.length > 2)].concat(e.name.includes(" ") ? [] : [e.name.toLowerCase()]),
      element: els.filter((el) => !weak.has(el) && about(el)).map(elTerm),
      listed: els.filter((el) => !weak.has(el) && !about(el)).map(elTerm),
      variant: rec ? Object.entries(e.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))) : [],
      description: tokens(e.desc),
      labels: rec ? [] : tokens((e.labels || []).join(" ")),
      about: tokens(aboutText),
      category: [...cats.flatMap((c) => tokens(c.label)), ...e.categories.map(catTerm), ...(type ? tokens(type.label) : [])],
      domain: tokens(e.domain.replace(/^www\./, "")),
      // a word in many keyword phrases counts each time ("navbar" in ten phrases: the entry is about navbars), as labels did
      contains: rec ? tokens((e.contains || []).join(" \n ")) : [],
      keywords: rec ? tokens([...(e.keywords || []), ...(e.stack || []), ...(e.formats || []), ...(/^free/.test(e.pricing || "") ? [e.pricing] : [])].join(" \n ")) : [],
    },
  };
}

// Generic boilerplate tokens excluded from repo owner/repo `domain` indexing (Brief 32 #1).
const REPO_GENERIC = new Set(
  "github ui component design kit web app doc site src www io dev com lib library react shadcn css tailwind nextjs next ts js typescript javascript open source awesome free core pkg lab block template starter example".split(" "),
);

// Selective stack/library tokens inherited into item `meta` (never bloated generic web tokens like react/tailwind/ts).
const INHERIT_STACKS = new Set(
  "vue nuxt svelte sveltekit solid solidjs angular astro qwik preact lit expo nativewind uniwind swift swiftui uikit flutter dart kotlin android compose remotion editframe ink opentui tui three webgl webgpu gsap lottie rive recharts tanstack reka kobalte ark mantine chakra heroui gluestack tamagui daisyui primevue flowbite tremor tiptap plate radix pdf email".split(" "),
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

function repoDomainTokens(parent) {
  const rp = repoParts(parent.url);
  if (!rp) return [];
  const raw = tokens(`${rp.owner} ${rp.repo}`);
  const kept = [...new Set(raw.filter((t) => t.length > 1 && !REPO_GENERIC.has(t)))];
  if (kept.length) return kept;
  return [...new Set(tokens(rp.repo).filter((t) => t !== "github"))];
}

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
  const description = i.desc_from === "page" ? [] : tokens(i.description);
  const page = i.desc_from === "page" ? tokens(i.description) : [];
  // Repo items index owner/repo words instead of useless "github" (Brief 32 #1); site items index domain without TLD.
  const domain = !parent
    ? []
    : parent.kind === "repo"
      ? repoDomainTokens(parent)
      : [...new Set(tokens(parent.domain.replace(/^www\./, "").replace(/\.[a-z]+$/, "")))];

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
    const owned = new Set([...name, ...domain, ...description]);
    const rawMeta = parentMetaTokens(parent, parentCache);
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
    name,
    element: els.map(elTerm),
    variant: Object.entries(i.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))),
    description,
    page,
    meta,
    domain,
  };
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
export function buildIndex(entries, items) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const parentCache = new Map();
  const entryEls = [];
  const docs = [];
  entries.forEach((e) => {
    const { elements, fields } = entryFields(e);
    entryEls.push(elements);
    docs.push({ kind: 0, fields, rec: hasRecord(e), bare: false });
  });
  for (const i of items) docs.push({ kind: 1, fields: itemFields(i, byId.get(i.parent), parentCache), bare: i.from === "registry" && !i.description });
  const postings = new Map();
  // An item's description, page description and inherited parent `meta` do not count towards its length.
  // Nor do a record-backed entry's keywords, contains and about (UNCOUNTED).
  const docLen = ({ kind, fields, rec }) =>
    Object.entries(fields).reduce((n, [f, toks]) => n + (((f === "description" || f === "page" || f === "meta") && kind === 1) || (rec && UNCOUNTED.has(f)) ? 0 : toks.length * W[f]), 0);
  const lens = docs.map(docLen);
  const avgLen = [0, 1].map((k) => {
    const l = lens.filter((_, d) => docs[d].kind === k);
    return Math.max(1, l.reduce((a, b) => a + b, 0) / Math.max(1, l.length));
  });
  docs.forEach(({ kind, fields, bare }, doc) => {
    const tf = new Map(); // term → [normalised weighted tf, mask]
    const b = kind === 1 ? B_ITEM : B;
    const norm = (1 - b + b * (lens[doc] / avgLen[kind])) * (bare ? BARE_REGISTRY_NORM : 1);
    for (const [f, toks] of Object.entries(fields)) {
      if (!toks.length) continue;
      const w = f === "description" && kind === 1 ? ITEM_DESC_WEIGHT : f === "page" ? PAGE_WEIGHT : W[f];
      const bit = 1 << FIELDS.indexOf(f);
      const counts = new Map();
      for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
      for (const [t, n] of counts) {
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
  "idea startup company new app website site web best modern clean free real good great simple nice cool awesome example project product page screen list tool tools kit build make create design ui ux".split(" "),
);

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

  // Cached per-entry and per-item classifiers (zero disk bloat) + lazy docs <-> code twin map.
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
  let codePairs = null;
  const codeTwin = (itemId) => (codePairs ??= buildCodePairs(entries, items)).get(itemId) || null;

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
  // shadcn/ui), its domain ("tailwindcss.com"), its repo name or a name it used to have ("framer motion" → Motion,
  // "successor to Framer Motion") puts that entry first. Names compare without spaces and punctuation; a one-letter
  // typo in a name of 6+ letters still matches. Saturated BM25 could not do it: Radix UI's name and domain scored below
  // repos that repeat "radix" in four fields. Pages are left out: a page named like a product is about it, not it.
  const compact = (x) => String(x || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const nameKeys = new Map(); // compact name, domain (with and without its TLD) or repo name → [entry doc]
  const formerKeys = new Map(); // compact former name → [entry doc]
  const addKey = (map, k, d) => {
    if (k.length < 3) return;
    const l = map.get(k) || [];
    if (!l.includes(d)) map.set(k, [...l, d]);
  };
  entries.forEach((e, d) => {
    if (e.kind === "page") return;
    addKey(nameKeys, compact(e.name), d);
    const dom = String(e.domain || "").replace(/^www\./, "");
    if (dom && dom !== "github.com") {
      addKey(nameKeys, compact(dom), d);
      addKey(nameKeys, compact(dom.replace(/\.[a-z]+$/, "")), d);
    }
    const repo = e.kind === "repo" && /github\.com\/[^/]+\/([^/#?]+)/.exec(e.url || "");
    if (repo) addKey(nameKeys, compact(repo[1]), d);
    for (const m of `${e.desc || ""} ${e.about || ""}`.matchAll(/\b(?:formerly(?: known as)?|previously(?: known as)?|successor to|renamed from)\s+([A-Z][\w.\-/]*(?:\s+[A-Z][\w.\-/]*){0,2})/g))
      addKey(formerKeys, compact(m[1]), d);
  });
  // words a name may carry or drop: "lucide icons" → Lucide, "aceternity" → Aceternity UI
  const GENERIC = new Set(["ui", "icons", "icon", "library", "components", "component", "css", "illustrations", "palette", "kit", "app", "website", "site"]);
  function navigational(query, concepts) {
    // a query made only of design vocabulary ("icon library") describes what it wants; it does not name a site
    if (concepts.every((c) => ["element", "variant", "category", "tr"].includes(c.kind) || (c.kind === "word" && GENERIC.has(c.word)))) return [];
    const words = split(query.replace(/^https?:\/\//, "").replace(/^www\./, ""));
    if (!words.length) return [];
    const whole = compact(words.join(""));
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
    for (const h of elementsIn(text, { field: "name" })) {
      if (els.includes(h.el) || at[h.span[0]] === undefined) continue;
      els.push(h.el);
      const word = take(at[h.span[0]], at[h.span[1] - 1]);
      const typed = split(word).filter((w) => !STOP.has(w)).map(stemWord);
      // the tag and the typed words add up: "Navbar Gallery" (tag + name) ranks above a tagged "awwwards-nav".
      // When a stopword was dropped the words no longer mean the phrase, so they count only on a tagged doc (`gated`):
      // "no items" (empty-state) types just "item", which every "List Item" has.
      const gated = typed.length < split(word).length;
      concepts.push({ word, kind: "element", el: h.el, alts: [{ terms: [elTerm(h.el), ...typed], weight: 1, gated }] });
    }
    for (const el of els)
      for (const v of variantsIn(text, el)) {
        const va = TAXONOMY.elements.find((e) => e.id === el).variants.find((x) => x.id === v);
        const alias = va.aliases.find((a) => text.includes(a)) || v;
        split(alias).forEach((w) => {
          const k = words.indexOf(w);
          if (k >= 0) used[k] = true;
        });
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
    const explicitNonUi = NON_UI_PLATFORMS.has(f.platform) || f.role === "asset" || f.role === "utility";
    const navNonUi = navHits.length > 0 && navHits.every((d) => isNonUiEntry(entries[d]));
    const wantsNonUi = explicitNonUi || navNonUi || NON_UI_QUERY_RE.test(query || "");
    return {
      wantsNonUi,
      hasElement,
      excludeNonUi: Boolean(f.excludeNonUi && !wantsNonUi),
      wantsResource: RESOURCE_QUERY_RE.test(query || ""),
      excludedRegs: normExcluded(f.exclude_registries),
    };
  };
  const DEFAULT_CTX = { wantsNonUi: false, hasElement: false, excludeNonUi: false, wantsResource: false, excludedRegs: null };

  // Prior: small, capped. Readable entries and items with code first; no popularity.
  // Items an auto pattern wrote (`auto: true`, tools/sitemap-items.mjs) are one of hundreds of
  // look-alikes on the same site: they rank just below curated and hand-mapped items.
  // An entry with mapped pages is readable through them (search_resources shows it `pages:N`, not `unreadable:`), so it
  // gets the readable prior: cta.gallery and navbar.design have no llms.txt but 504 and 29 mapped pages. An unreadable
  // entry with a record is penalised less than one without: the record describes it fully even if its pages can't be fetched.
  const AUTO_ITEM = 0.92;
  const NON_UI_PRIOR = 0.72;
  function prior(d, ctx = DEFAULT_CTX) {
    if (isItem(d)) {
      const i = itemOf(d);
      let p =
        (i.access === "code" ? 1.06 : i.access === "gated" ? 0.94 : 1) *
        (i.local ? 1.04 : 1) *
        (i.install_url ? 1.01 : 1) *
        (i.auto ? AUTO_ITEM : 1);
      if (!ctx.wantsNonUi) {
        if ((i.from !== "repo-skill" || ctx.hasElement) && isNonUiItem(d)) p *= NON_UI_PRIOR;
      }
      if (ctx.wantsResource && i.granularity === "example") p *= 0.85;
      return p;
    }
    const e = entries[d];
    let p;
    if (mapped.has(e.id)) p = 1.08;
    else if (e.reach && e.reach.ok === false) p = hasRecord(e) ? 0.95 : 0.85;
    else {
      const pr = e.probe || {};
      p = pr.registry || pr.registry_index || pr.registry_root || pr.llms || e.kind === "repo" ? 1.08 : 1;
    }
    if (ctx.wantsResource && e.kind !== "page" && RESOURCE_ENTRY_TYPES.has(e.type)) p *= 1.12;
    return p;
  }

  /**
   * Filters:
   * - element, variant, kind, category, registry, access, stack, scope ("all" | "entries" | "items")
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
      if (f.variant || f.access || f.stack || f.role) return false;
    }
    return true;
  }

  /** doc → { s, hit: count of concepts, matched } for every doc a concept scores */
  function scoreConcepts(concepts) {
    const acc = new Map();
    // Low-IDF / generic filler plain words count 0.7 of a taxonomy concept in the same query ("brand mark ideas for a
    // new startup": logo says what is asked, "ideas"/"startup"/"new" only describe it). Specific high-IDF domain
    // qualifiers ("fintech", "neobrutalism", "swipeable") get 0.9 (matching taxonomy synonyms, never outweighing 1.0 concepts).
    const hasTaxonomy = concepts.some((c) => c.kind !== "word");
    const hasTr = concepts.some((c) => c.kind === "tr");
    const maxIdf = Math.log(1 + N);
    const highThresh = N >= 1000 ? 0.53 * maxIdf : 0.72 * maxIdf;
    const plainWeight = (c) => {
      if (!hasTaxonomy) return 1;
      if (hasTr) return 0.7;
      const t = c.alts[0]?.terms?.[0];
      if (!t || GENERIC_PLAIN.has(t) || GENERIC_PLAIN.has(c.word)) return 0.7;
      const wIdf = idf(t);
      if (!wIdf || wIdf < highThresh) return 0.7;
      return 0.9;
    };
    for (const c of concepts) {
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
      const weight = c.kind === "word" ? plainWeight(c) : 1;
      for (const [d, [s, mask]] of best) {
        let a = acc.get(d);
        if (!a) acc.set(d, (a = { s: 0, hit: 0, matched: [] }));
        a.s += s * weight;
        a.hit++;
        a.matched.push([c.word, fieldNames(mask)[0] || "text"]);
      }
    }
    return acc;
  }

  /** A doc's score from its concept hits: coverage of the n concepts, all of them a bonus, times the prior. */
  const conceptScore = (d, a, n, ctx = DEFAULT_CTX) => {
    const coverage = a.hit / n;
    return a.s * (0.35 + 0.65 * coverage * coverage) * (a.hit === n && n > 1 ? 1.25 : 1) * prior(d, ctx);
  };

  /** → { analysis, ranked: [{ d, score, matched: [[word, field]] }] } over every doc that passes the filters */
  function rank(query, f = {}) {
    const analysis = analyse(query || "");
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
        f.stack ||
        f.platform ||
        f.style ||
        f.role ||
        ctx.excludeNonUi ||
        ctx.excludedRegs,
    );
    const ranked = [];
    const entryHits = new Map(); // entry doc d (< E) -> hit object (avoids 40k-item Map allocation)
    const n = concepts.length;
    for (const [d, a] of acc) {
      if (hasFilter && !passes(d, f, ctx)) continue;
      const hit = { d, score: conceptScore(d, a, n, ctx), matched: a.matched };
      ranked.push(hit);
      if (d < E) entryHits.set(d, hit);
    }
    // Brief 32 #4: root site over its subdomains when the query names the site (e.g. "21st.dev react components")
    const qLower = String(query || "").toLowerCase();
    if (qLower.includes(".")) {
      const explicitDomains = new Set([...qLower.matchAll(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/g)].map((m) => m[1].replace(/^www\./, "")));
      for (const dom of explicitDomains) {
        const roots = siteByDomain.get(dom);
        if (!roots?.length) continue;
        let maxSameDom = 0;
        for (const [d, r] of entryHits) {
          const edom = String(entries[d].domain || "").toLowerCase().replace(/^www\./, "");
          if (edom === dom || edom.endsWith("." + dom)) maxSameDom = Math.max(maxSameDom, r.score);
        }
        for (const d of roots) {
          const rr = entryHits.get(d);
          if (rr) rr.score = Math.max(rr.score * 1.15, maxSameDom * 1.02);
        }
      }
    }
    // Also when a creator/misc subdomain site ranks above its root site without the query naming the subdomain's label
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

    let top = 0;
    for (let k = 0; k < ranked.length; k++) if (ranked[k].score > top) top = ranked[k].score;
    if (!top) top = 1;
    for (const d of navHits) {
      if (hasFilter && !passes(d, f, ctx)) continue;
      const r = entryHits.get(d);
      if (r) r.score = Math.max(r.score, top * 1.01);
      else {
        const hit = { d, score: top * 1.01, matched: [[String(query), "name"]] };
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
    const nameOf = (d) => (isItem(d) ? itemOf(d).name : entries[d].name).toLowerCase();
    if (f.registry) {
      const ranked = passing.map((d) => ({ d, score: prior(d, ctx), matched: [] }));
      return ranked.sort((a, b) => b.score - a.score || nameOf(a.d).localeCompare(nameOf(b.d)));
    }
    const concepts = filterConcepts(f);
    const acc = concepts.length ? scoreConcepts(concepts) : new Map();
    const secondary = (d) => (f.category && !isItem(d) && entries[d].categories[0] !== f.category ? SECONDARY_CATEGORY : 1);
    const scored = passing.filter((d) => acc.has(d)).map((d) => ({ d, score: conceptScore(d, acc.get(d), concepts.length, ctx) * secondary(d), matched: [] }));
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
    // the rest: entries spread over their primary category (taxonomy order), items over their entry (best-ranked entry
    // first), each in the source's own order; after every scored doc
    const entryRank = new Map(ranked.filter((r) => !isItem(r.d)).map((r, n) => [entries[r.d].id, n]));
    const rest = passing.filter((d) => !acc.has(d));
    const byGroup = new Map();
    for (const d of rest) {
      const key = isItem(d) ? `i:${itemOf(d).parent}` : `e:${entries[d].categories[0] || ""}`;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(d);
    }
    const catOrder = new Map(TAXONOMY.categories.map((c, n) => [`e:${c.id}`, n]));
    const groupRank = (key) => (key.startsWith("e:") ? -1e6 + (catOrder.get(key) ?? 1e5) : entryRank.get(key.slice(2)) ?? 1e6);
    const groups = [...byGroup].sort((a, b) => groupRank(a[0]) - groupRank(b[0]) || a[0].localeCompare(b[0])).map(([, ds]) => ds);
    for (const g of groups) if (!isItem(g[0])) g.sort((a, b) => prior(b, ctx) - prior(a, ctx) || nameOf(a).localeCompare(nameOf(b)));
    for (const d of spread(groups)) ranked.push({ d, score: 0, matched: [] });
    return ranked;
  }

  return { analyse, rank, isItem, itemOf, entryOf, metaOf, codeTwin, description, image, close, entries, items, N, E, entryElements: index.entry_elements };
}
