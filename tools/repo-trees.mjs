#!/usr/bin/env bun
// Repo-tree adapter (MCP-PLAN 6.2, adapter 4): the component files of a GitHub repo become `code` items.
// One recursive tree request per repo (plus the repo's metadata and the commit sha it is read at), cached in
// catalog/corpus/repos/<owner>__<repo>/tree.json; the build (tools/items.mjs) reads only the cache, never the network.
//
//   GITHUB_TOKEN=… bun tools/repo-trees.mjs --fetch [--force] [--limit n] [--id <entry id>[,…]]   fetch the trees (resumable)
//   bun tools/repo-trees.mjs --report                     which repos qualify, skip reasons, items per repo (no network)
//   bun tools/repo-trees.mjs --sample <owner__repo>       the items one cached tree gives, with their files and examples
//   bun tools/repo-trees.mjs --survey                     per tree repo: items, element share, API-part / app-screen names, roots
//
// Without GITHUB_TOKEN the API allows 60 requests an hour: the run stops at the limit and resumes on the next one.
// The token is read from the environment only; it is never written anywhere.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FILE, loadJSON, saveJSON, repoParts, slug, isSafeRelPath } from "./lib.mjs";
import { tagItem, loadTagOverrides } from "./tag.mjs";

export const REPOS = join(FILE.corpus, "repos");
const UA = "Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)";
const API = "https://api.github.com";
const GAP_MS = 500; // ≤ 2 requests/s

// ---------------------------------------------------------------- which repos

// Repo types (Phase 2B records) whose files are components; the skipped ones are whole apps, templates, tools or icons.
const TREE_TYPES = new Set(["component-library", "registry", "block-library"]);
const SKIP_TYPES = new Set(["template", "tool", "app", "icon-set"]);
const TREE_CATEGORIES = new Set(["components", "sections"]);
const DESIGN_SKILL_CATEGORIES = new Set(["design-rules", "components", "motion", "sections", "inspiration", "fonts", "icons", "color-effects", "layout", "design-tools"]);

/** owner__repo of a repo entry (the corpus folder name, as tools/fetch.mjs writes it), or null. */
export function repoKey(entry) {
  const p = entry?.kind === "repo" ? repoParts(entry.url) : null;
  return p ? `${p.owner}__${p.repo}` : null;
}
export const repoDirOf = (entry) => join(REPOS, repoKey(entry));
export const treeFileOf = (entry) => join(repoDirOf(entry), "tree.json");

/** Does a repo entry get tree items? → { take, reason }; design agent-skill and design-rules repos are taken for their skills/docs. */
export function repoSelection(entry) {
  if (entry.kind !== "repo") return { take: false, reason: "not a repo" };
  if (entry.reach && entry.reach.ok === false) return { take: false, reason: `unreachable (${entry.reach.reason})` };
  const type = entry.type || null;
  if (TREE_TYPES.has(type)) return { take: true, reason: type };
  if (type === "agent-skill") {
    const cats = entry.categories || [];
    if (cats.length && !cats.some((c) => DESIGN_SKILL_CATEGORIES.has(c))) {
      return { take: false, reason: `non-design agent-skill (${cats.join(",")})` };
    }
    return { take: true, reason: "agent-skill", skills: true };
  }
  if (type === "design-rules") return { take: true, reason: "design-rules", skills: true, rules: true };
  if (SKIP_TYPES.has(type)) return { take: false, reason: `type ${type}` };
  const cat = (entry.categories || []).find((c) => TREE_CATEGORIES.has(c));
  if (cat) return { take: true, reason: `category ${cat}` };
  return { take: false, reason: `type ${type || "unknown"}, not components` };
}

// ---------------------------------------------------------------- per-repo overrides (catalog/overrides.json `repo_trees`)
// Where a repo's tree misleads the general rules: "owner/repo": { skip: "<reason>" } (no tree items), roots: [paths] (only
// these folders, in place of the automatic choice), exclude: [path prefixes] (left out), max: N (the item cap); `note` is
// for people. A repo registry (adapter 1) reads only `skip`.

const REPO_OVERRIDE_KEYS = new Set(["skip", "roots", "exclude", "max", "note"]);

/**
 * The `repo_trees` section → { byRepo: Map(lower-case "owner/repo" → override), warnings: [text] }. `repos` (the catalog's repo
 * entries) names the repos that exist: an unknown repo, an unknown key or a value of the wrong shape is a warning, and that
 * repo's override (or that key) is not used.
 */
export function repoOverrides(section, repos = null) {
  const byRepo = new Map();
  const warnings = [];
  if (section === undefined || section === null) return { byRepo, warnings };
  if (typeof section !== "object" || Array.isArray(section)) return { byRepo, warnings: ["repo_trees must be an object of \"owner/repo\": { … }"] };
  const known = repos ? new Set(repos.map((e) => repoKey(e)?.replace("__", "/").toLowerCase()).filter(Boolean)) : null;
  const paths = (v) => Array.isArray(v) && v.length && v.every((p) => typeof p === "string" && isSafeRelPath(p.replace(/\/+$/, "")));
  for (const [repo, o] of Object.entries(section)) {
    const where = `repo_trees["${repo}"]`;
    if (known && !known.has(repo.toLowerCase())) {
      warnings.push(`${where}: no repo entry is ${repo}`);
      continue;
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      warnings.push(`${where}: must be an object`);
      continue;
    }
    const ok = {};
    for (const [k, v] of Object.entries(o)) {
      if (!REPO_OVERRIDE_KEYS.has(k)) warnings.push(`${where}: unknown key "${k}" (skip, roots, exclude, max, note)`);
      else if (k === "skip" && !(typeof v === "string" && v.trim())) warnings.push(`${where}.skip: give the reason as a string`);
      else if ((k === "roots" || k === "exclude") && !paths(v)) warnings.push(`${where}.${k}: a list of relative repo paths`);
      else if (k === "max" && !(Number.isInteger(v) && v > 0)) warnings.push(`${where}.max: a positive integer`);
      else if (k === "note" && typeof v !== "string") warnings.push(`${where}.note: a string`);
      else ok[k] = Array.isArray(v) ? v.map((p) => p.replace(/\/+$/, "")) : v;
    }
    if (ok.skip && Object.keys(ok).some((k) => k !== "skip" && k !== "note")) warnings.push(`${where}: skip leaves the repo out, its other keys do nothing`);
    if (Object.keys(ok).some((k) => k !== "note")) byRepo.set(repo.toLowerCase(), ok);
  }
  return { byRepo, warnings };
}

/** The repo_trees overrides of catalog/overrides.json, checked against `repos` (warnings are the caller's to print). */
export function loadRepoOverrides(repos = null, file = FILE.overrides) {
  return repoOverrides(loadJSON(file, {})?.repo_trees, repos);
}

/** One repo entry's override, or null. */
export const repoOverrideOf = (entry, byRepo) => byRepo?.get(repoKey(entry)?.replace("__", "/").toLowerCase()) || null;

// Non-React-web framework/platform ports and explicit themed restyle kits whose core components ARE restyled
// primitives (not vendored shadcn/ui dependencies of a React web app/editor/block repo).
const NON_REACT_STACKS = new Set([
  "react-native",
  "expo",
  "nativewind",
  "uniwind",
  "flutter",
  "dart",
  "swiftui",
  "swift",
  "kotlin",
  "jetpack-compose",
  "solid",
  "solidjs",
  "solid-js",
  "vue",
  "vuejs",
  "vue.js",
  "nuxt",
  "nuxtjs",
  "svelte",
  "sveltekit",
  "angular",
  "templ",
  "blazor",
  "htmx",
]);
const PORT_IDENTITY_RE =
  /\b(react[- ]?native|nativewind|uniwind|expo|flutter|swiftui|swiftcn|nativecn|jetpack[- ]?compose|solidjs|solid-js|shadcn[- ]?(?:solid|vue|svelte|angular|kotlin|templ|flutter|blazor|htmx)|vue(?:\.?js)?|nuxt|svelte(?:kit)?|angular|blazor|htmx|templui)\b/i;
const PORT_KEYWORD_RE =
  /^(react[- ]?native|nativewind|uniwind|flutter|swiftui|jetpack[- ]?compose|solidjs|solid-js|shadcn[- ]?(?:solid|vue|svelte|angular|kotlin|templ|flutter|blazor|htmx)|nuxt|sveltekit|blazor|htmx)$/i;
const PORT_DESC_RE =
  /\b(?:port of shadcn|for (?:react native|expo|flutter|swiftui|jetpack compose|solidjs|vue|nuxt|svelte|angular|blazor|htmx)|(?:react native|expo|flutter|swiftui|jetpack compose|solidjs|vue|svelte|angular|blazor|htmx)\s+(?:port|component library|ui library|ui kit))\b/i;
const THEME_IDENTITY_RE =
  /\b(neobrutal\w*|neo[- ]?brutalis\w*|brutalist|retro(?!spect\w*)|8-?bit|pixel(?!-?perfect\b|s\b)|warcraft|scificn|sci-?fi|glasscn|liquid[- ]?glass|glassmorph\w*|neumorph\w*|claymorph\w*|skeuomorph\w*)\b/i;
const THEME_KEYWORD_RE =
  /\b(neobrutal\w*|neo[- ]?brutalis\w*|brutalist|8-?bit|warcraft|scificn|sci-?fi\s+ui|retro\s+(?:ui|component|design|theme|style|styled|gaming)|pixel\s+(?:ui|art|component|design|theme|style|styled)|glassmorph\w*|neumorph\w*|claymorph\w*|skeuomorph\w*|liquid[- ]?glass)\b/i;
const THEME_DESC_RE =
  /\b(neobrutal\w*|neo[- ]?brutalis\w*|brutalist|retro[- ]?(?:styled|themed|ui|gaming|8-?bit|sci-?fi)|8-?bit|pixel[- ]?(?:art|styled|themed|ui)|warcraft|scificn|sci-?fi[- ]?(?:themed|styled|ui|components?)|liquid[- ]?glass|glassmorph\w*|neumorph\w*|claymorph\w*|skeuomorph\w*)\b/i;

/**
 * Should a repo keep SHADCN_PRIMITIVES (button, card, tabs, dialog …) instead of stripping them as vendored dependencies?
 * True for non-React-web framework/platform ports (React Native, Expo, Flutter, SwiftUI, Kotlin, Solid, Vue, Svelte,
 * Angular, templ, Blazor, htmx) and explicit themed restyle kits (neobrutalism, retro/8-bit/pixel, warcraft, scificn,
 * liquid-glass/glassmorphism, neumorphism, claymorphism, skeuomorphic). Ordinary React/Next.js repos stay false.
 */
export function shouldKeepPrimitives(entry) {
  if (!entry || typeof entry !== "object") return false;
  const stacks = (Array.isArray(entry.stack) ? entry.stack : []).map((s) => String(s).toLowerCase().trim());
  if (stacks.some((s) => NON_REACT_STACKS.has(s))) return true;
  const idText = [entry.name, entry.url].filter((s) => typeof s === "string").join(" ");
  if (idText && (PORT_IDENTITY_RE.test(idText) || THEME_IDENTITY_RE.test(idText))) return true;
  const kws = (Array.isArray(entry.keywords) ? entry.keywords : []).map((k) => String(k).trim());
  if (kws.some((k) => PORT_KEYWORD_RE.test(k) || THEME_KEYWORD_RE.test(k))) return true;
  const desc = typeof entry.desc === "string" ? entry.desc : "";
  if (desc && (PORT_DESC_RE.test(desc) || THEME_DESC_RE.test(desc))) return true;
  return false;
}

/** treeComponents options for a repo's override (and optional catalog entry): its roots, exclusions, cap and keepPrimitives. */
export const repoTreeOptions = (o, entry = null) => ({
  cap: o?.max ?? REPO_ITEM_CAP,
  roots: o?.roots || null,
  exclude: o?.exclude || null,
  keepPrimitives: shouldKeepPrimitives(entry),
});

// ---------------------------------------------------------------- fetch

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A GitHub API client: ≤ 2 requests/s, the catalog's user agent, the token only in the Authorization header. */
export function githubClient({ token = process.env.GITHUB_TOKEN || "", fetchImpl = fetch } = {}) {
  let last = 0;
  let left = null;
  return {
    get remaining() {
      return left;
    },
    async get(path, accept = "application/vnd.github+json") {
      const wait = last + GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      const headers = { "user-agent": UA, accept, "x-github-api-version": "2022-11-28" };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetchImpl(`${API}${path}`, { headers, signal: AbortSignal.timeout(60_000) });
      const rl = res.headers.get("x-ratelimit-remaining");
      if (rl !== null) left = Number(rl);
      return res;
    },
  };
}

class RateLimited extends Error {}

/**
 * One repo → the tree.json record: { repo, status, fetched_at, … }. status ok | not-found | archived | truncated | empty.
 * Transient failures throw (nothing is cached, the next run retries); a rate limit throws RateLimited.
 */
export async function fetchTree(entry, gh) {
  const { owner, repo } = repoParts(entry.url);
  const base = { repo: `${owner}/${repo}`, entry: entry.id, fetched_at: new Date().toISOString() };
  const check = async (res, what) => {
    if ((res.status === 403 || res.status === 429) && gh.remaining === 0) throw new RateLimited(`rate limit reached at ${what}`);
    if (res.status >= 500 || res.status === 403 || res.status === 429) throw new Error(`${what}: HTTP ${res.status}`);
    return res;
  };
  const meta = await check(await gh.get(`/repos/${owner}/${repo}`), "repo");
  if (meta.status === 404 || meta.status === 451) return { ...base, status: "not-found", http: meta.status };
  if (!meta.ok) throw new Error(`repo: HTTP ${meta.status}`);
  const m = await meta.json();
  const info = { ...base, full_name: m.full_name, default_branch: m.default_branch, pushed_at: m.pushed_at || null };
  if (m.archived) return { ...info, status: "archived" };
  const branch = encodeURIComponent(m.default_branch);
  const commit = await check(await gh.get(`/repos/${m.full_name}/commits/${branch}`, "application/vnd.github.sha"), "commit");
  if (commit.status === 409) return { ...info, status: "empty" }; // a repo without commits
  if (!commit.ok) throw new Error(`commit: HTTP ${commit.status}`);
  const sha = (await commit.text()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`commit: unexpected answer "${sha.slice(0, 60)}"`);
  const tree = await check(await gh.get(`/repos/${m.full_name}/git/trees/${sha}?recursive=1`), "tree");
  if (tree.status === 404 || tree.status === 409) return { ...info, sha, status: "empty" };
  if (!tree.ok) throw new Error(`tree: HTTP ${tree.status}`);
  const t = await tree.json();
  const paths = (t.tree || []).filter((n) => n.type === "blob" && typeof n.path === "string").map((n) => n.path);
  if (t.truncated) return { ...info, sha, status: "truncated", truncated: true, count: paths.length };
  return { ...info, sha, status: "ok", truncated: false, count: paths.length, paths };
}

/** The cached tree of a repo entry, or null (never fetched, or unreadable). */
export function loadTree(entry, file = treeFileOf(entry)) {
  if (!existsSync(file)) return null;
  try {
    const t = JSON.parse(readFileSync(file, "utf8"));
    return t && typeof t === "object" && typeof t.status === "string" ? t : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- which files are components (pure)
// A tree is a flat path list. Component files sit under a root: a registry folder (anywhere, also docs/registry/…), a
// package's src/, or a components / ui / blocks / sections folder outside the docs site and app routes; a repo uses its best
// tier only (a registry beats the packages it also publishes, a package beats the website around it). Under a root, a
// folder that names one component (button/Button.tsx + index.ts, data-grid/data-grid-*.tsx, hero-01/…) is one item with
// all its files; any other folder only groups items. Demo and example files attach to their component as `examples`.

const COMPONENT_EXT = /\.(tsx|jsx|vue|svelte|astro|swift|dart|kt)$/i;
const ANGULAR = /\.component\.ts$/i; // the one .ts file that is clearly a component
const MOBILE_EXT = /\.(swift|dart|kt)$/i;
const SOURCE_EXT = /\.(tsx|jsx|vue|svelte|astro|swift|dart|kt|ts|js|mjs|css|scss)$/i; // files that travel inside a component folder
const COMPONENT_DIR = /^(components?|ui|blocks?|sections?|elements|primitives|widgets)$/i;
const EXAMPLE_DIR = /^(examples?|demos?|previews?|samples?|showcase)$/i;
const DEMO_FILE = /(^|[-_.])(demos?|examples?|previews?)([-_.]|$)/i;
const MOBILE_DEMO_FILE = /(?:Demo|Example|Preview)s?$/;
// Never the library's components, wherever they sit: build output, tests, stories, hooks, helpers, docs-site chrome.
const SKIP_DIR =
  /^(node_modules|dist|build|out|coverage|\..*|_.*|tests?|androidTest|e2e|cypress|playwright|mocks?|fixtures?|stories|storybook|generated|types|typings|utils?|helpers?|hooks|composables|lib|libs|config|configs|constants|scripts|i18n|l10n|locales?|localizations?|assets|public|static|styles?|css|icons?|logos?|images|fonts|app|pages|routes|layouts?|landing|marketing|site|website|www|docs?|mdx|seo|og|emails?|providers?|contexts?|stores?|api|server|playground|sandbox|benchmarks?|templates?|internal)$/i;
// Mobile-only non-component directories (theme tokens, Swift extensions, Xcode test targets); kept separate from web repos.
const MOBILE_SKIP_DIR = /^(themes?|extensions?|l10n|localizations?|androidTest)$/i;
const MOBILE_TEST_DIR = /(?:Tests|UITests)$/;
// File names that are never components: routes, entry points, helpers, providers, generated indexes.
const SKIP_FILE =
  /^(index|__.*__|.*[-_]chunk[-_]?\d+|.*[-_]icons|.*[-_]logos?|page|layout|loading|error|not-found|template|default|route|middleware|app|main|root|_app|_document|\+.*|providers?|.*[-_]provider|context|constants?|variants|styles?|theme|types?|utils?|helpers?|config|registry|icons?|logo|mdx-components|metadata|sitemap|robots|opengraph-image|twitter-image|icon|apple-icon|env)$/i;
// Mobile-only boilerplate / app-shell / theme token files (checked only on .swift, .dart, .kt).
const MOBILE_SKIP_FILE =
  /^(package|app-delegate|scene-delegate|content-view|my-app|main-activity|main-application|.*-theme|theme-.*|.*-style|.*-styles|color|colors|type|typography)$/i;
const TEST_FILE =
  /\.(test|spec|test-utils|stories|story|e2e|bench)\.[a-z]+$|\.d\.ts$|\.config\.[a-z]+$|_test\.dart$|\.(?:g|freezed)(?:\.[a-z0-9_]+)?\.dart$| copy(?: \d+)?\.[^.]+$/i;
const MOBILE_TEST_FILE = /(?:Tests?|UITests?)\.swift$|(?:Tests?|Spec|InstrumentedTest)\.kt$/;
const HOOK_FILE = /^use[-_A-Z]/;
// Repo paths may contain `@` (scoped npm packages like packages/@mantine/...) or single interior spaces (Swift Playgrounds
// "Swiftcn Playground.swiftpm/…"), while still rejecting path traversal, percent-encoding, backslashes, leading/double slashes and NUL.
const SAFE_TREE_PATH = /^[@\w.\-]+(?: [@\w.\-]+)*(?:\/[@\w.\-]+(?: [@\w.\-]+)*)*$/;
const isSafeTreePath = (rel) =>
  typeof rel === "string" && SAFE_TREE_PATH.test(rel) && !rel.split("/").some((part) => part === ".." || part === ".");
const encodeTreePath = (path) => path.replace(/ /g, "%20");
const decodeTreePath = (path) => path.replace(/%20/gi, " ");
// A website around the library: components under these prefixes are its chrome, not its components (registries excepted).
// Build output, vendored packages and dot folders, wherever they sit.
const NEVER_DIR = /^(node_modules|vendor|dist|build|out|coverage|\..+)$/i;
// …and a folder word on the way to the root that says the same (packages-internal/core-docs, packages/astro-example, packages/@docs/…)
const CHROME_WORD = /(^|[-_@])(docs?|website|www|site|internal|examples?|demos?|playground|sandbox|starters?|templates?|e2e|tests?|fixtures?|playwright|cypress)($|[-_])/i;
const SKIP_PKG = /^(docs?|website|www|web|site|config|eslint.*|tsconfig|typescript-config|utils?|icons?|.*-icons?|logos?|.*-logos?|hooks|types|codemod.*|.*-codemod)$/i;
const FRAMEWORK_PKG = /^(react|vue|svelte|solid|angular)$/i;
const SITE_PREFIX = /^(?:(?:apps|sites?)\/[^/]+\/|docs?\/|website\/|www\/|site\/|examples?\/|demos?\/|playground\/|sandbox\/|templates?\/|starters?\/|src\/app\/|app\/)/i;
// shadcn/ui primitives a repo copies in as its own dependencies
const SHADCN_PRIMITIVES = new Set(
  "accordion alert alert-dialog aspect-ratio avatar badge breadcrumb button button-group calendar card carousel chart checkbox collapsible combobox command context-menu dialog drawer dropdown-menu empty field form hover-card input input-group input-otp item kbd label menubar native-select navigation-menu pagination popover progress radio-group resizable scroll-area select separator sheet sidebar skeleton slider sonner spinner switch table tabs textarea toast toaster toggle toggle-group tooltip".split(" "),
);
export const REPO_ITEM_CAP = 150;
const EXAMPLES_MAX = 10;
const FILES_MAX = 30;

const baseOf = (file) => file.replace(/\.component\.ts$/i, "").replace(/\.[^.]+$/, "");
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
const kebab = (s) => slug(String(s).replace(/([a-z0-9])([A-Z])/g, "$1-$2"));
/** "data-grid" → "Data Grid", "AnimatedButton" → "Animated Button", "hero_01" → "Hero 01". */
export const readable = (s) =>
  kebab(s)
    .split("-")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
const stackOfPath = (p) =>
  /\.vue$/i.test(p)
    ? "vue"
    : /\.svelte$/i.test(p)
      ? "svelte"
      : /\.astro$/i.test(p)
        ? "astro"
        : ANGULAR.test(p)
          ? "angular"
          : /\.swift$/i.test(p)
            ? "swiftui"
            : /\.dart$/i.test(p)
              ? "flutter"
              : /\.kt$/i.test(p)
                ? "kotlin"
                : "react";
const isTestFile = (p) => TEST_FILE.test(p) || MOBILE_TEST_FILE.test(p);
const isComponentFile = (p) => (COMPONENT_EXT.test(p) || ANGULAR.test(p)) && !isTestFile(p);
const isDemoFile = (name) => DEMO_FILE.test(baseOf(name)) || (MOBILE_EXT.test(name) && MOBILE_DEMO_FILE.test(baseOf(name)));
const itemFile = (name) => {
  const b = kebab(baseOf(name));
  return !SKIP_FILE.test(b) && !(MOBILE_EXT.test(name) && MOBILE_SKIP_FILE.test(b)) && !HOOK_FILE.test(name) && !isDemoFile(name);
};

/** The root a component file sits under, or null: { root, tier, rest } (tier 1 registry · 2 packages/<pkg>/src · 3 component folder · 4 src / Sources/<Pkg>). */
export function rootOf(path) {
  const segs = path.split("/");
  const dirs = segs.slice(0, -1);
  const at = (k) => ({ root: dirs.slice(0, k + 1).join("/"), rest: segs.slice(k + 1) });
  if (dirs.some((d) => NEVER_DIR.test(d))) return null;
  if (MOBILE_EXT.test(path) && dirs.some((d) => MOBILE_SKIP_DIR.test(d) || MOBILE_TEST_DIR.test(d))) return null;
  const reg = dirs.findIndex((d) => /^registry([-_][a-z0-9-]+)?$/i.test(d));
  if (reg >= 0) return { ...at(reg), tier: 1 };
  if (SITE_PREFIX.test(path)) return null;
  const firstRoot = dirs.findIndex((d) => COMPONENT_DIR.test(d) || d === "src");
  if (dirs.slice(0, firstRoot < 0 ? dirs.length : firstRoot).some((d) => CHROME_WORD.test(d))) return null;
  const comp = dirs.findIndex((d) => COMPONENT_DIR.test(d));
  if (dirs[0] === "packages") {
    // a package's component folder, a one-component package (packages/<pkg>/src/*.tsx or packages/<group>/<pkg>/src/*.tsx),
    // or a framework-grouped multi-component package (packages/react/src/<Component>/…); the package's own name is not its
    // component folder (packages/ui/src/components/…)
    if (dirs.length < 3 || SKIP_PKG.test(dirs[1])) return null;
    const twoLevel = dirs.length >= 4 && dirs[2] !== "src" && dirs[3] === "src";
    if (twoLevel && SKIP_PKG.test(dirs[2])) return null;
    const inPkg = dirs.findIndex((d, k) => k >= (twoLevel ? 3 : 2) && COMPONENT_DIR.test(d));
    if (inPkg >= 2) return { ...at(inPkg), tier: 2 };
    if (dirs[2] === "src" && dirs.length === 3) return { ...at(2), tier: 2 };
    if (twoLevel && dirs.length === 4) return { ...at(3), tier: 2 };
    if (dirs[2] === "src" && dirs.length >= 4 && FRAMEWORK_PKG.test(dirs[1])) return { ...at(2), tier: 2.5 };
    return null;
  }
  if (comp >= 0) return { ...at(comp), tier: 3 };
  if (dirs[0] === "src" && dirs.length === 1) return { ...at(0), tier: 4 };
  if (dirs[0] === "src" && dirs[1] === "lib" && /\.svelte$/i.test(path)) return { ...at(1), tier: 4 };
  if (dirs[0] === "Sources" && dirs.length >= 2 && /\.swift$/i.test(path)) return { ...at(1), tier: 4 };
  return null;
}

/**
 * Component items of one tree's path list → { items: [{ slug, name, path, files, examples, stack, context }], capped, primitives }.
 * `path` is the main file (the item's url), `files` every file of the component, `context` the folder words between the
 * root and the item (tagging: components/navbar/… names the element). Order is stable: by path.
 * A repo's overrides (repoTreeOptions) give `roots` (only these, in place of the automatic choice), `exclude` (path
 * prefixes left out), `cap`, and `keepPrimitives` (exempts non-React ports and themed restyle kits from SHADCN_PRIMITIVES stripping).
 */
export function treeComponents(paths, { cap = REPO_ITEM_CAP, roots = null, exclude = null, keepPrimitives = false } = {}) {
  const sorted = [...new Set(paths)].filter((p) => isSafeTreePath(p) && !(exclude || []).some((x) => underPath(p, x))).sort();
  // 1. roots: the best tier present wins
  const placed = [];
  for (const p of sorted) {
    if (!isComponentFile(p)) continue;
    const r = roots ? givenRoot(p, roots) : rootOf(p);
    if (r) placed.push({ p, ...r });
  }
  // the best tier that gives items: a registry folder of hooks only falls through to the components next to it
  for (const tier of [...new Set(placed.map((x) => x.tier))].sort((a, b) => a - b)) {
    const out = componentsUnder(sorted, new Set(placed.filter((x) => x.tier === tier).map((x) => x.root)), cap, tier, keepPrimitives);
    if (out.items.length) return { ...out, tier };
  }
  return { items: [], capped: 0, primitives: 0, tier: null };
}

const underPath = (p, prefix) => p === prefix || p.startsWith(`${prefix.replace(/\/+$/, "")}/`);
/** The override root a file sits under (the first that holds it), as one tier; build output and vendored folders never. */
function givenRoot(path, roots) {
  const root = roots.find((r) => underPath(path, r));
  return root && !path.split("/").slice(0, -1).some((d) => NEVER_DIR.test(d)) ? { root: root.replace(/\/+$/, ""), tier: 1 } : null;
}

// Docs-site utilities a component repo's website keeps next to its component (brief 22 survey: theme / mode toggles in 13
// website repos; code blocks, copy buttons, snippets, tailwind-indicator, shell … in 27 of them in all).
const SITE_UTILITY =
  /^((color-|theme-)?(mode|theme)-(toggle|toggler|switch|switcher)|toggle-(mode|theme)|tailwind-indicator|shell|site-(header|footer|nav)|main-nav|mobile-nav|copy-(code-)?button|code-(block|snippet|preview|copy|sheet|display-block|block-wrapper|block-command)|codeblock-buttons|snippet|pre|code|github-(stars|stars-button|corner)|git-hub-stars|buy-me-a-coffee|socials|npm-label|component-install|how-to|contribute|theme-provider-context)$/;
const WEBSITE_ROUTE = /^(src\/)?(app|pages)\/(.+\/)?(page|layout|_app|index)\.(tsx|jsx|js)$/;
// Generic folder names say which variant, not which component: "dialog/standard" is the item "dialog-standard".
const GENERIC = /^(\d+|v\d+|standard|default|basic|simple|base|primary|secondary|main|minimal|classic|modern)$/i;

function componentsUnder(sorted, found, cap, tier, keepPrimitives = false) {
  // a root inside another root is part of it (packages/x and packages/x/src)
  const roots = new Set([...found].filter((r) => ![...found].some((o) => o !== r && r.startsWith(`${o}/`))));
  // 2. one nested node per root, over every file under it (folder components carry their .ts / .css too)
  const nodes = new Map();
  const nodeFor = (root) => nodes.get(root) || nodes.set(root, { files: [], dirs: new Map() }).get(root);
  for (const p of sorted) {
    for (const root of roots) {
      if (!p.startsWith(`${root}/`)) continue;
      let n = nodeFor(root);
      const rest = p.slice(root.length + 1).split("/");
      for (const d of rest.slice(0, -1)) n = n.dirs.get(d) || n.dirs.set(d, { files: [], dirs: new Map() }).get(d);
      n.files.push(p);
      break;
    }
  }
  const items = [];
  const demos = [];
  const bySlug = new Map();
  const add = (it) => {
    if (bySlug.has(it.slug)) return; // the same component in a second style folder (new-york / default, radix / base)
    bySlug.set(it.slug, it);
    items.push(it);
  };
  const all = (n) => [...n.files, ...[...n.dirs.values()].flatMap(all)];
  const fileName = (p) => p.split("/").pop();
  const isFolderComponent = (name, n) => {
    const own = n.files.filter((p) => isComponentFile(p) && !isDemoFile(fileName(p)));
    if (!own.length && !all(n).some(isComponentFile)) return false;
    if (n.files.some((p) => norm(baseOf(fileName(p))) === norm(name) || /^index\.[a-z]+$/i.test(fileName(p)))) return true;
    if (/\d$/.test(name)) return true; // hero-01, sidebar-02: a numbered block
    const numbered = new RegExp(`^${norm(name)}\\d+$`);
    return own.length > 1 && own.every((p) => norm(baseOf(fileName(p))).startsWith(norm(name)) && !numbered.test(norm(baseOf(fileName(p)))));
  };
  let root = null;
  const visit = (n, context) => {
    for (const p of n.files) {
      if (!isComponentFile(p)) continue;
      const f = fileName(p);
      if (isDemoFile(f)) demos.push(p);
      else if (itemFile(f)) add({ slug: kebab(baseOf(f)), name: readable(baseOf(f)), path: p, files: [p], examples: [], stack: stackOfPath(p), context, root });
    }
    for (const [d, child] of [...n.dirs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (EXAMPLE_DIR.test(d)) {
        demos.push(...all(child).filter(isComponentFile));
        continue;
      }
      if (SKIP_DIR.test(d)) continue;
      if ((MOBILE_SKIP_DIR.test(d) || MOBILE_TEST_DIR.test(d)) && all(child).every((p) => !isComponentFile(p) || MOBILE_EXT.test(p))) continue;
      if (isFolderComponent(d, child)) {
        const files = all(child).filter((p) => SOURCE_EXT.test(p) && !isTestFile(p) && !p.split("/").some((s) => /^(__tests__|tests?|stories)$/i.test(s)));
        const own = files.filter((p) => !isDemoFile(fileName(p)) && !EXAMPLE_DIR.test(p.split("/").at(-2)));
        const comps = own.filter(isComponentFile);
        const main =
          comps.find((p) => norm(baseOf(fileName(p))) === norm(d) && p.split("/").length === child.files[0]?.split("/").length) ||
          comps.find((p) => norm(baseOf(fileName(p))) === norm(d)) ||
          comps.find((p) => /^index\./i.test(fileName(p))) ||
          own.find((p) => /^index\.(ts|js)$/i.test(fileName(p))) ||
          child.files.find(isComponentFile) ||
          comps[0];
        if (!main || !itemFile(d)) continue;
        const ex = files.filter((p) => !own.includes(p) && isComponentFile(p));
        const word = GENERIC.test(d) && context.length ? `${context.at(-1)}-${d}` : d;
        add({ slug: kebab(word), name: readable(word), path: main, files: own.slice(0, FILES_MAX), examples: ex.slice(0, EXAMPLES_MAX), stack: stackOfPath(main), context, root });
      } else visit(child, [...context, d]);
    }
  };
  // Visit styled/primary roots before headless radix-* companion roots so overlapping slugs point at the styled components.
  const isRadixRoot = (r) => /(^|\/)radix([-_/]|$)/i.test(r);
  for (const r of [...roots].sort((a, b) => Number(isRadixRoot(a)) - Number(isRadixRoot(b)) || (a < b ? -1 : 1))) {
    root = r;
    if (nodes.has(r)) visit(nodes.get(r), []);
  }
  // 3. vendored shadcn/ui primitives are dependencies, not the repo's components: button.tsx … in the CLI's components/ui
  //    folder, or in a registry's ui folder when the registry has components of its own (non-React ports & restyle kits keep them)
  const prim = (i) => SHADCN_PRIMITIVES.has(i.slug) && /\/ui\/[^/]+$/.test(`/${i.path}`);
  const inRegistry = (i) => /(^|\/)registry([-_][a-z0-9-]+)?\//i.test(i.path);
  const cli = (i) => /(^|\/)components\/ui\/[^/]+$/.test(i.path) && !inRegistry(i);
  const own = items.some((i) => !/(^|\/)ui\//.test(i.path));
  let kept = keepPrimitives ? items : items.filter((i) => !(prim(i) && (cli(i) || (inRegistry(i) && own))));
  const primitives = items.length - kept.length;
  // a website around its library: of several component folders, one with under a third of the biggest one's items is the
  // site's own chrome (components/header.tsx next to content/components/ with 150 blocks)
  // site chrome, as is a repo-level components/ folder of a website (app/ or pages/ routes) whose library sits elsewhere
  if (tier >= 3) {
    const per = new Map();
    for (const i of kept) per.set(i.root, (per.get(i.root) || 0) + 1);
    const most = Math.max(0, ...per.values());
    const site = sorted.some((p) => WEBSITE_ROUTE.test(p));
    const chrome = (r) => tier === 3 && per.get(r) < most && (per.get(r) * 3 < most || (site && /^(src\/)?components$/.test(r)));
    kept = kept.filter((i) => !chrome(i.root));
    // a website's own utilities next to the component it shows (theme toggle, copy button, tailwind indicator …), unless
    // that is all the repo has
    const own = site ? kept.filter((i) => !SITE_UTILITY.test(i.slug)) : kept;
    if (own.length) kept = own;
  }
  // 4. demos and examples attach to the component whose slug is their longest prefix
  const slugs = [...kept].sort((a, b) => b.slug.length - a.slug.length);
  for (const p of demos.concat(sorted.filter((p) => isComponentFile(p) && isDemoFile(fileName(p)) && !demos.includes(p)))) {
    const s = kebab(baseOf(fileName(p))).replace(/(^|-)(demos?|examples?|previews?)(?=-|$)/g, "").replace(/^-+|-+$/g, "");
    const target = slugs.find((i) => s === i.slug || s.startsWith(`${i.slug}-`));
    // the same demo in a second style folder (bases/base and bases/radix) is shown once
    const seen = (t) => t.examples.some((x) => fileName(x) === fileName(p));
    if (target && !seen(target) && !target.files.includes(p) && target.examples.length < EXAMPLES_MAX) target.examples.push(p);
  }
  // 5. over the cap: a few from every folder (round robin), not the alphabetically first 150
  let out = kept;
  if (kept.length > cap) {
    const groups = new Map();
    for (const i of kept) groups.set(i.context.join("/"), [...(groups.get(i.context.join("/")) || []), i]);
    const pick = new Set();
    for (let k = 0; pick.size < cap; k++) for (const g of groups.values()) if (g[k] && pick.size < cap) pick.add(g[k]);
    out = kept.filter((i) => pick.has(i));
  }
  return { items: out, capped: kept.length - out.length, primitives };
}

/**
 * The shadcn/ui primitive a file vendors in the CLI layout, else null: `components/ui/button.tsx` → "button", and the
 * folder form of the Vue / Svelte ports (`components/ui/button/index.ts`). A registry folder's ui/ is the registry's own.
 */
export function vendoredPrimitive(path) {
  const m = /(?:^|\/)components\/ui\/([^/]+?)(?:\.(?:tsx|jsx)|\/[^/]+)$/.exec(String(path || ""));
  if (!m || /(^|\/)registry([-_][a-z0-9-]+)?\//i.test(path)) return null;
  const name = kebab(m[1]);
  return SHADCN_PRIMITIVES.has(name) ? name : null;
}

// ---------------------------------------------------------------- items (adapter 4) and dedupe

const BLOB_REF = /^[0-9a-f]{40}$/;
/** The GitHub page of one file at a commit (or HEAD), or null when a part is not safe to put in a url. */
export function blobUrl(owner, repo, ref, path) {
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) || !isSafeTreePath(path)) return null;
  return `https://github.com/${owner}/${repo}/blob/${BLOB_REF.test(ref || "") ? ref : "HEAD"}/${encodeTreePath(path)}`;
}
/** A blob url's parts → { owner, repo, ref, path }, or null for anything else. */
export function blobParts(url) {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/blob\/([0-9a-f]{40}|HEAD)\/(.+)$/.exec(String(url || ""));
  const path = m ? decodeTreePath(m[4]) : null;
  return m && isSafeTreePath(path) ? { owner: m[1], repo: m[2], ref: m[3], path } : null;
}
/**
 * The raw file url get_component reads, or null: only raw.githubusercontent.com, an owner / repo name, a commit sha or HEAD,
 * and a path that passes the safe-path rule (no `..`, no absolute path, no NUL or encoded tricks; literal spaces encoded as %20).
 */
export function rawFileUrl({ owner, repo, ref, path }) {
  if (!/^[\w.-]+$/.test(owner || "") || !/^[\w.-]+$/.test(repo || "") || /^\.+$/.test(owner) || /^\.+$/.test(repo)) return null;
  if (!isSafeTreePath(path)) return null;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${BLOB_REF.test(ref || "") ? ref : "HEAD"}/${encodeTreePath(path)}`;
}
/** get_component fetches only from GitHub: null when `url` may be fetched (redirects included), else why not. */
export function githubFetchProblem(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return "not a url";
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return "https on the default port only";
  if (u.hostname !== "raw.githubusercontent.com" && u.hostname !== "github.com") return `${u.hostname} is not github.com or raw.githubusercontent.com`;
  return null;
}

// Folder words that say where a file sits, not what it is; the rest (navbar, pricing, marketing/hero …) help tagging.
const PLACE = /^(src|components?|ui|registry.*|bases?|radix|reka|base-ui|default|new-york(-v\d+)?|styles?|v\d+|packages?|core|shared|common|apps?)$/i;

const STACK_LABELS = { react: "React", vue: "Vue", svelte: "Svelte", solid: "Solid", swift: "SwiftUI", flutter: "Flutter", kotlin: "Kotlin", astro: "Astro" };

/** Synthesize a compact, accurate context description for a repo-tree item so elite repos are never starved in BM25. */
function repoItemDescription(entry, c, ctxWords) {
  const libName = String(entry.name || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  const stackLabel = STACK_LABELS[c.stack] || c.stack || "";
  const ctx = ctxWords.filter((w) => w.toLowerCase() !== c.name.toLowerCase()).slice(0, 2).join(" ");
  const parts = [];
  if (ctx) parts.push(`${c.name} (${ctx})`);
  else parts.push(c.name);
  const roleWord = (entry.categories || []).includes("sections") ? "section block" : (entry.categories || []).includes("motion") ? "animated primitive" : "UI element";
  const tail = [stackLabel, roleWord, libName ? `from ${libName}` : ""].filter(Boolean).join(" ");
  return `${parts.join(" ")} — ${tail}`.replace(/\s+/g, " ").trim();
}

/** One repo's tree → its items (`code`, from repo-tree), plus the counts the report prints. `repoOverride`: its repo_trees entry. */
export function treeItems(entry, tree, { overrides, repoOverride = null } = {}) {
  const { owner, repo } = repoParts(entry.url);
  const reg = `github.com/${owner}/${repo}`; // the overrides.json components key of a repo item: "github.com/o/r/<name>"
  const r = treeComponents(tree.paths || [], repoTreeOptions(repoOverride, entry));
  const access = entry.pricing === "paid" ? "gated" : "code";
  const items = r.items.map((c) => {
    const ctxWords = c.context.filter((w) => !PLACE.test(w)).map(readable);
    const t = tagItem({ reg, name: c.name, title: ctxWords.join(" "), type: "" }, { overrides });
    const description = repoItemDescription(entry, c, ctxWords);
    return {
      id: `${entry.id}/${c.slug}`,
      parent: entry.id,
      name: c.name,
      url: blobUrl(owner, repo, tree.sha, c.path),
      ...(description ? { description } : {}),
      elements: t.elements,
      variants: t.variants,
      access,
      granularity: "variant",
      stacks: [c.stack],
      ...(c.examples.length ? { examples: c.examples } : {}),
      from: "repo-tree",
    };
  });
  return { items, capped: r.capped, primitives: r.primitives };
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};
const repoUrlKey = (url) => String(url || "").toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "");

/**
 * The sites that are the same project as a repo: its record's docs url, the homepage its registry.json names, and every
 * site whose record names this repo (related.repo). → Map(repo entry id → [domain]). GitHub itself never counts.
 */
export function siteTwins(entries, { homepages = new Map() } = {}) {
  const byRepo = new Map();
  for (const e of entries) if (e.kind !== "repo" && e.related?.repo) {
    const k = repoUrlKey(e.related.repo);
    byRepo.set(k, [...(byRepo.get(k) || []), e.domain]);
  }
  const out = new Map();
  for (const e of entries) {
    if (e.kind !== "repo") continue;
    // docs.shadcnblocks.com is shadcnblocks.com's docs: the host without its first label counts too
    const hosts = [hostOf(e.related?.docs), hostOf(homepages.get(e.id))].filter(Boolean).flatMap((h) => [h, h.split(".").length > 2 ? h.split(".").slice(1).join(".") : null]);
    const domains = [...hosts, ...(byRepo.get(repoUrlKey(e.url)) || [])].filter((d) => d && d !== "github.com" && d !== "github.io");
    if (domains.length) out.set(e.id, [...new Set(domains)]);
  }
  return out;
}

const OVERLAP_MIN_ITEMS = 10;
const OVERLAP_SHARE = 0.6;
const slugKey = (id) => String(id).slice(String(id).indexOf("/") + 1).replace(/[^a-z0-9]/g, "");
/**
 * A site that ships the same components as a repo's tree, by name: ≥ 60 % of the repo's ≥ 10 distinctive item slugs are
 * registry item slugs of that one site (a repo no record links to its site, publishing that site's components).
 * `sites` = Map(site entry id → Set of its registry item ids). → the site id, or null.
 */
export function registryOverlap(itemIds, sites) {
  // primitives and numbered generic blocks (hero1, feature12) are in every block library: they say nothing about which one
  const keys = [...new Set(itemIds.map(slugKey))].filter((k) => !/^[a-z]+\d+$/.test(k) && ![...SHADCN_PRIMITIVES].some((p) => p.replace(/-/g, "") === k));
  if (keys.length < OVERLAP_MIN_ITEMS) return null;
  let best = null;
  for (const [id, ids] of sites) {
    const own = new Set([...ids].map(slugKey));
    const share = keys.filter((k) => own.has(k)).length / keys.length;
    if (share >= OVERLAP_SHARE && (!best || share > best.share)) best = { id, share };
  }
  return best?.id || null;
}

// Survey signals (brief 22): compound-component parts and helpers (ThreadPrimitive.Root, mcp-add-form-trigger) say "API piece",
// a page / screen / panel name or an app folder on the way says "app screen"; neither decides anything, they are for people.
const PART_NAME = /(^|-)(root|trigger|content|portal|viewport|primitives?|scope|slot|anchor|thumb|context|impl|wrapper|renderers?|override|provider)$/;
const APP_NAME = /(^|-)(page|screen|view|panel|tab|layout|settings|modal)$/;
const APP_DIR = /(^|\/)(app|pages|routes|views|screens|studio)(\/|$)/;

/**
 * Every repo that gets tree items, as the build makes them (overrides included): items, over the cap, share with an
 * element, API-part and app-screen names, and the roots used → rows sorted by items.
 */
export function repoSurvey(entries, { byRepo = loadRepoOverrides(entries.filter((e) => e.kind === "repo")).byRepo, overrides = loadTagOverrides() } = {}) {
  const rows = [];
  // the build drops a repo whose site has the registry (tools/items.mjs); a saved registry.json stands for "has registry items"
  const twins = siteTwins(entries);
  const deduped = (e) => (twins.get(e.id) || []).some((d) => existsSync(join(FILE.corpus, "sites", d, "registry.json")));
  for (const e of entries) {
    if (e.kind !== "repo" || !repoKey(e) || existsSync(join(repoDirOf(e), "registry.json")) || deduped(e)) continue;
    const sel = repoSelection(e);
    const tree = sel.take && !sel.skills ? loadTree(e) : null;
    if (tree?.status !== "ok") continue;
    const o = repoOverrideOf(e, byRepo);
    const r = treeComponents(tree.paths || [], repoTreeOptions(o, e));
    const t = o?.skip ? { items: [] } : treeItems(e, tree, { overrides, repoOverride: o });
    if (!r.items.length && !o) continue;
    const roots = new Map();
    for (const c of r.items) roots.set(c.root, (roots.get(c.root) || 0) + 1);
    rows.push({
      repo: repoKey(e).replace("__", "/"),
      items: t.items.length,
      capped: o?.skip ? 0 : r.capped,
      element: t.items.length ? Math.round((100 * t.items.filter((i) => i.elements.length).length) / t.items.length) : 0,
      parts: r.items.filter((c) => PART_NAME.test(c.slug)).length,
      app: r.items.filter((c) => APP_NAME.test(c.slug) || APP_DIR.test(c.path.slice(c.root.length))).length,
      roots: [...roots].sort((a, b) => b[1] - a[1]),
      override: o ? Object.keys(o).filter((k) => k !== "note").join("+") : "",
    });
  }
  return rows.sort((a, b) => b.items - a.items || (a.repo < b.repo ? -1 : 1));
}

/** Repo entries whose tree is fetched: the ones that get tree items, and every repo with a saved registry.json (its sha). */
export function fetchList(entries) {
  return entries.filter((e) => e.kind === "repo" && repoKey(e) && (repoSelection(e).take || existsSync(join(repoDirOf(e), "registry.json"))));
}

async function fetchAll(entries, { force = false, limit = Infinity, ids = null } = {}) {
  let list = fetchList(entries);
  if (ids) list = entries.filter((e) => ids.includes(e.id) && repoKey(e));
  const open = list.filter((e) => force || !loadTree(e));
  const todo = open.slice(0, limit);
  const gh = githubClient();
  console.log(`trees: ${list.length} repos · ${list.length - open.length} cached · fetching ${todo.length}${process.env.GITHUB_TOKEN ? "" : " (no GITHUB_TOKEN: 60 requests an hour)"}`);
  const n = {};
  for (const [k, e] of todo.entries()) {
    let rec;
    try {
      rec = await fetchTree(e, gh);
    } catch (err) {
      if (err instanceof RateLimited) {
        console.log(`stopped: ${err.message} — run again later, cached trees are kept`);
        break;
      }
      console.error(`  ${repoKey(e)}: ${err.message} (not cached, retried next run)`);
      n.error = (n.error || 0) + 1;
      continue;
    }
    saveJSON(treeFileOf(e), rec);
    n[rec.status] = (n[rec.status] || 0) + 1;
    if (rec.status !== "ok") console.log(`  ${repoKey(e)}: ${rec.status}`);
    if ((k + 1) % 25 === 0) console.log(`  ${k + 1}/${todo.length} · API requests left ${gh.remaining ?? "?"}`);
  }
  console.log(`done: ${Object.entries(n).map(([s, c]) => `${s} ${c}`).join(" · ") || "nothing fetched"}`);
}

if (import.meta.main) {
  const arg = (k) => {
    const i = process.argv.indexOf(k);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const entries = loadJSON(FILE.catalog)?.items;
  if (!entries) {
    console.error("catalog.json missing — run: bun tools/build.mjs");
    process.exit(1);
  }
  if (process.argv.includes("--fetch"))
    await fetchAll(entries, { force: process.argv.includes("--force"), limit: Number(arg("--limit")) || Infinity, ids: arg("--id")?.split(",") || null });
  else if (arg("--sample")) {
    const e = entries.find((x) => repoKey(x)?.toLowerCase() === arg("--sample").toLowerCase());
    const tree = e && loadTree(e);
    if (!tree || tree.status !== "ok") {
      console.error(`${arg("--sample")}: ${!e ? "no such repo entry" : tree ? tree.status : "no tree cached"}`);
      process.exit(1);
    }
    const { byRepo } = loadRepoOverrides(entries.filter((x) => x.kind === "repo"));
    const r = treeComponents(tree.paths, repoTreeOptions(repoOverrideOf(e, byRepo), e));
    for (const c of r.items) console.log(`${c.slug} · ${c.path}${c.files.length > 1 ? ` (+${c.files.length - 1} files)` : ""}${c.examples.length ? ` · ${c.examples.length} examples` : ""}${c.context.length ? ` · in ${c.context.join("/")}` : ""}`);
    console.log(`${r.items.length} items · capped ${r.capped} · vendored primitives left out ${r.primitives} (the build may still drop the repo as a twin of its site)`);
  } else if (process.argv.includes("--survey")) {
    const rows = repoSurvey(entries);
    console.log("| repo | items | over cap | with element | API-part names | app-screen names | roots (items) | override |\n| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const r of rows)
      console.log(`| ${r.repo} | ${r.items} | ${r.capped || ""} | ${r.element}% | ${r.parts || ""} | ${r.app || ""} | ${r.roots.slice(0, 3).map(([k, v]) => `${k} ${v}`).join(", ")}${r.roots.length > 3 ? ` +${r.roots.length - 3}` : ""} | ${r.override} |`);
    console.log(`${rows.length} tree repos · ${rows.reduce((t, r) => t + r.items, 0)} items`);
  } else if (process.argv.includes("--report")) {
    // no network and no site build: selection, cache status and tree items before the build's dedupe against sites
    const rows = { take: {}, skip: {}, cache: {} };
    let items = 0;
    const { byRepo } = loadRepoOverrides(entries.filter((x) => x.kind === "repo"));
    for (const e of entries) {
      if (e.kind !== "repo" || !repoKey(e)) continue;
      const sel = repoSelection(e);
      rows[sel.take ? "take" : "skip"][sel.reason] = (rows[sel.take ? "take" : "skip"][sel.reason] || 0) + 1;
      if (!sel.take) continue;
      const tree = loadTree(e);
      const st = tree?.status || "not fetched";
      rows.cache[st] = (rows.cache[st] || 0) + 1;
      if (st === "ok" && !sel.skills) items += treeComponents(tree.paths, repoTreeOptions(repoOverrideOf(e, byRepo), e)).items.length;
    }
    const line = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(" · ");
    console.log(`taken: ${line(rows.take)}\nskipped: ${line(rows.skip)}\ntrees: ${line(rows.cache)}\ntree items before dedupe: ${items} (bun tools/items.mjs --dry prints the build's numbers)`);
  }
}
