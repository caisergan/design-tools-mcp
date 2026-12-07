#!/usr/bin/env bun
// Reproducible, zero-network, zero-dependency diversity, mobile, style & performance benchmark
// for tools/mcp.mjs over stdio (DESIGN_RESOURCES_STRUCTURED=1).
//
// Usage:
//   bun tools/diversity-bench.mjs           # Markdown scoreboard (exit 0)
//   bun tools/diversity-bench.mjs --json    # Machine-readable JSON (exit 0)
//   bun tools/diversity-bench.mjs --check   # Non-zero exit if hard budgets fail
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { FILE, ROOT, loadJSON } from "./lib.mjs";
import { INDEX_FILE, descriptionsFile, loadIndex, entryCraftTier } from "./search.mjs";

const ARGS = new Set(process.argv.slice(2));
const JSON_MODE = ARGS.has("--json");
const CHECK_MODE = ARGS.has("--check");

const BUDGETS = {
  indexMaxBytes: 40_000_000, // 40 MB (decimal, matching tools/index.mjs & Decision 10)
  loadIndexMaxMs: 500,
  searchMaxBytes: 3_000,
};

const CORE_ELEMENTS = [
  "card",
  "button",
  "tabs",
  "input",
  "modal",
  "drawer",
  "navbar",
  "sidebar",
  "form",
  "badge",
  "avatar",
  "list",
  "chart",
  "switch",
  "toast",
  "carousel",
  "calendar",
  "table",
  "accordion",
];

// Single-word shadcn / generic UI primitive names used to detect generic primitive saturation.
const GENERIC_PRIMITIVES = new Set([
  ...CORE_ELEMENTS,
  "alert",
  "breadcrumb",
  "checkbox",
  "collapsible",
  "combobox",
  "command",
  "dialog",
  "dropdown",
  "empty",
  "field",
  "item",
  "kbd",
  "label",
  "menu",
  "menubar",
  "pagination",
  "popover",
  "progress",
  "radio",
  "resizable",
  "select",
  "separator",
  "sheet",
  "skeleton",
  "slider",
  "sonner",
  "spinner",
  "textarea",
  "toaster",
  "toggle",
  "tooltip",
]);

const NOVELTY_THEME_RE =
  /(?:warcraftcn|8bitcn|scificn|pixelcn|retrocn|nes\.css|98\.css|xp\.css|tuicss|thegridcn|glitchcn|cybercn|arcade-?ui)/i;

const NON_UI_POLLUTION_RE =
  /(?:remocn|snapcn|framecn|reelfolio|remotion|termcn|opentui|term-ink|termui|undraw|pqoqubbw|pdfcn|pdfx|react-email|reallygoodemails|heroicons-animated|lucide-animated)/i;

const MOBILE_SIGNAL_RE =
  /\b(?:react[- ]?native|expo|swiftui|swift|ios|cupertino|uikit|flutter|dart|android|kotlin|jetpack|compose|mobile|nativewind|tamagui|gluestack|reusables|wix|mobbin|screensdesign|pageflows|appfuel|bottom[- ]?sheet|tab[- ]?bar|paywall|onboarding|material[- ]?3)\b/i;

const MOBILE_QUERIES = [
  { label: "react-native", tool: "search_components", query: "react native button" },
  { label: "ios / swiftui", tool: "search_components", query: "swiftui button" },
  { label: "flutter", tool: "search_components", query: "flutter card" },
  { label: "android / kotlin", tool: "search_components", query: "android material 3 button" },
  { label: "bottom-sheet", tool: "search_components", query: "bottom sheet" },
  { label: "tab-bar", tool: "search_components", query: "mobile bottom tab bar" },
  { label: "onboarding", tool: "search_resources", query: "ios onboarding flow" },
  { label: "paywall", tool: "search_resources", query: "mobile paywall" },
];

const MOBILE_REPOS = [
  "github-com-mrzachnugent-react-native-reusables",
  "github-com-wix-react-native-ui-lib",
];

const SPOT_CHECKS = [
  { query: "neobrutalism card", tool: "search_components", check: "style-brutalist" },
  { query: "liquid glass card", tool: "search_components", check: "style-glass" },
  { query: "BarChart tremor", tool: "search_components", check: "tremor-barchart" },
  { query: "toast svelte", tool: "search_components", check: "toast-svelte" },
  { query: "21st.dev react components", tool: "search_resources", check: "site-over-subdomain" },
  { query: "a gallery of real website footers", tool: "search_resources", check: "gallery-over-examples" },
  { query: "fintech mobile app inspiration", tool: "search_resources", check: "mobile-inspiration" },
  { query: "mobil uygulama alt menü", tool: "search_resources", check: "turkish-mobile-nav" },
  { query: "buton animasyonu", tool: "search_components", check: "turkish-button-anim" },
  { query: "tooltip", tool: "search_components", check: "tooltip-clean" },
  { query: "swipeable card", tool: "search_components", check: "swipeable-stemming" },
];

const WAVE2_FILTER_CASES = {
  platform: [
    { query: "button", platform: "mobile" },
    { query: "button", platform: "react-native" },
    { query: "button", platform: "ios" },
    { query: "card", platform: "flutter" },
    { query: "button", platform: "android" },
    { query: "toast", platform: "svelte" },
    { query: "table", platform: "vue" },
  ],
  style: [
    { query: "card", style: "brutalist" },
    { query: "card", style: "glass" },
    { query: "button", style: "retro" },
    { query: "card", style: "3d" },
  ],
  role: [
    { query: "hero", role: "block" },
    { query: "button", role: "animation" },
  ],
};

// ---------------------------------------------------------------- helpers

const byteSize = (s) => Buffer.byteLength(String(s || ""), "utf8");
const nameWords = (s) =>
  String(s || "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
const normKey = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
const pct = (n, d) => (d ? (100 * n) / d : 0);
const fmtPct = (v) => `${v.toFixed(1)}%`;
const fmtMs = (v) => `${v.toFixed(1)} ms`;
const fmtMB = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function hitTextBlob(h) {
  return [h.id, h.name, h.registry, h.host, h.description, h.summary, h.url].filter(Boolean).join(" ");
}

function isGenericSingleWordPrimitive(hit, queriedElement) {
  const words = nameWords(hit.name);
  if (words.length !== 1) return false;
  const w = words[0];
  return w === normKey(queriedElement) || GENERIC_PRIMITIVES.has(w) || hit.type === "registry:ui";
}

function isBareUndocumented(hit) {
  return !hit.description || !String(hit.description).trim();
}

function isNoveltyTheme(hit) {
  return NOVELTY_THEME_RE.test(`${hit.registry || ""} ${hit.host || ""} ${hit.id || ""}`);
}

function isNonUiPollution(hit) {
  return NON_UI_POLLUTION_RE.test(`${hit.registry || ""} ${hit.host || ""} ${hit.id || ""}`);
}

function extractResourceHits(data) {
  if (!data) return [];
  const sections = [
    ...(data.resources || []).map((x) => ({ ...x, _section: "resources" })),
    ...(data.components || []).map((x) => ({ ...x, _section: "components" })),
    ...(data.gallery || []).map((x) => ({ ...x, _section: "gallery" })),
    ...(data.docs || []).map((x) => ({ ...x, _section: "docs" })),
  ];
  return sections;
}

// ---------------------------------------------------------------- MCP stdio client

function startServer() {
  const proc = spawn(process.execPath, [join(ROOT, "tools", "mcp.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DESIGN_RESOURCES_STRUCTURED: "1" },
  });
  const stderrChunks = [];
  const stderr = () => stderrChunks.join("").trim();
  proc.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));
  const rl = createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 0;
  let closedErr = null;

  const failAll = (reason) => {
    if (closedErr) return;
    const errText = stderr();
    closedErr = new Error(errText ? `${reason}\nserver stderr:\n${errText}` : reason);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(closedErr);
    }
    pending.clear();
  };

  proc.on("error", (err) => failAll(`MCP server process error: ${err?.message || err}`));
  proc.on("exit", (code, signal) =>
    failAll(`MCP server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`),
  );

  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    }
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      if (closedErr) return reject(closedErr);
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        const errText = stderr();
        reject(new Error(`RPC ${method} timed out after 60s${errText ? `\nserver stderr:\n${errText}` : ""}`));
      }, 60_000);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  return { proc, rl, rpc, stderr };
}

// ---------------------------------------------------------------- benchmark runner

async function run() {
  const errors = [];
  const latencies = [];
  const defaultSearchBytes = [];

  // 1. Index size & loadIndex() performance (direct, zero-network)
  const indexExists = existsSync(INDEX_FILE);
  const indexBytes = indexExists ? statSync(INDEX_FILE).size : 0;
  const descPath = descriptionsFile(INDEX_FILE);
  const descBytes = existsSync(descPath) ? statSync(descPath).size : 0;

  const catalog = loadJSON(FILE.catalog);
  const catalogItems = catalog?.items || [];
  const loadStart = performance.now();
  const loadedIndex = loadIndex(catalogItems, { file: INDEX_FILE, catalogFile: FILE.catalog });
  const loadIndexMs = performance.now() - loadStart;
  if (!loadedIndex) {
    errors.push(`loadIndex() returned null for ${INDEX_FILE}`);
  }

  // 2. Spawn MCP server over stdio with DESIGN_RESOURCES_STRUCTURED=1
  const { proc, rl, rpc } = startServer();

  const callTool = async (name, args, { defaultLimitSearch = false } = {}) => {
    const t0 = performance.now();
    const res = await rpc("tools/call", { name, arguments: args });
    const ms = performance.now() - t0;
    latencies.push(ms);
    if (res.error) {
      errors.push(`${name}(${JSON.stringify(args)}): JSON-RPC error ${res.error.code}: ${res.error.message}`);
      return { text: "", bytes: 0, data: null, isError: true, ms };
    }
    const result = res.result || {};
    const text = (result.content || [])
      .filter((c) => c.type === "text")
      .map((c) => c.text || "")
      .join("\n");
    const bytes = byteSize(text);
    const isError = Boolean(result.isError);
    if (isError) {
      errors.push(`${name}(${JSON.stringify(args)}): isError=true — ${text.slice(0, 160)}`);
    }
    if (defaultLimitSearch) {
      defaultSearchBytes.push({ tool: name, args, bytes });
    }
    return { text, bytes, data: result.structuredContent || null, isError, ms };
  };

  let capabilities = {
    protocolVersion: null,
    structured: false,
    platform: false,
    style: false,
    role: false,
    exclude_registries: false,
    wave2Filters: false,
  };

  const diversity = {
    elements: CORE_ELEMENTS.length,
    slots: 0,
    genericSingleWord: 0,
    bareUndocumented: 0,
    noveltyTheme: 0,
    nonUiPollution: 0,
    dupRegistrySlots: 0,
    dupNameSlots: 0,
    uniqueRegistriesSum: 0,
    uniqueRegistriesMin: Infinity,
    uniqueRegistriesMax: 0,
    maxAnswerBytes: 0,
    perElement: [],
  };

  const mobile = {
    queries: [],
    repos: [],
  };

  const spotChecks = [];
  let tremorDocsLink = null;
  let wave2 = null;
  let tasteSuite = null;

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "diversity-bench", version: "1.0.0" },
    });
    capabilities.protocolVersion = init.result?.protocolVersion || null;

    const listed = await rpc("tools/list", {});
    const tools = listed.result?.tools || [];
    const scTool = tools.find((t) => t.name === "search_components");
    const scProps = scTool?.inputSchema?.properties || {};
    capabilities.structured = Boolean(scTool?.outputSchema);
    capabilities.platform = Object.hasOwn(scProps, "platform");
    capabilities.style = Object.hasOwn(scProps, "style");
    capabilities.role = Object.hasOwn(scProps, "role");
    capabilities.exclude_registries = Object.hasOwn(scProps, "exclude_registries");
    capabilities.wave2Filters =
      capabilities.platform || capabilities.style || capabilities.role || capabilities.exclude_registries;

    // -------------------------------------------------------- Suite 1: 19 Core UI Elements × Top 10
    for (const el of CORE_ELEMENTS) {
      const r = await callTool("search_components", { query: el }, { defaultLimitSearch: true });
      const hits = (r.data?.hits || []).slice(0, 10);
      const n = hits.length;
      const regs = new Set(hits.map((h) => h.registry));
      const names = new Set(hits.map((h) => normKey(h.name)));
      let generic = 0;
      let bare = 0;
      let novelty = 0;
      let nonUi = 0;
      for (const h of hits) {
        if (isGenericSingleWordPrimitive(h, el)) generic++;
        if (isBareUndocumented(h)) bare++;
        if (isNoveltyTheme(h)) novelty++;
        if (isNonUiPollution(h)) nonUi++;
      }
      const dupReg = Math.max(0, n - regs.size);
      const dupName = Math.max(0, n - names.size);

      diversity.slots += n;
      diversity.genericSingleWord += generic;
      diversity.bareUndocumented += bare;
      diversity.noveltyTheme += novelty;
      diversity.nonUiPollution += nonUi;
      diversity.dupRegistrySlots += dupReg;
      diversity.dupNameSlots += dupName;
      diversity.uniqueRegistriesSum += regs.size;
      diversity.uniqueRegistriesMin = Math.min(diversity.uniqueRegistriesMin, regs.size);
      diversity.uniqueRegistriesMax = Math.max(diversity.uniqueRegistriesMax, regs.size);
      diversity.maxAnswerBytes = Math.max(diversity.maxAnswerBytes, r.bytes);

      diversity.perElement.push({
        element: el,
        total: r.data?.total ?? 0,
        shown: n,
        uniqueRegistries: regs.size,
        genericSingleWord: generic,
        bareUndocumented: bare,
        noveltyTheme: novelty,
        nonUiPollution: nonUi,
        dupRegistrySlots: dupReg,
        dupNameSlots: dupName,
        bytes: r.bytes,
        ms: Number(r.ms.toFixed(1)),
        top3: hits.slice(0, 3).map((h) => `${h.name} (${h.host})`),
      });
    }
    if (diversity.uniqueRegistriesMin === Infinity) diversity.uniqueRegistriesMin = 0;

    // -------------------------------------------------------- Suite 2: Mobile Ecosystem Readiness
    for (const mq of MOBILE_QUERIES) {
      const r = await callTool(mq.tool, { query: mq.query }, { defaultLimitSearch: true });
      const hits =
        mq.tool === "search_components"
          ? (r.data?.hits || []).slice(0, 5)
          : extractResourceHits(r.data).slice(0, 5);
      const mobileMatches = hits.filter((h) => MOBILE_SIGNAL_RE.test(hitTextBlob(h))).length;
      mobile.queries.push({
        label: mq.label,
        tool: mq.tool,
        query: mq.query,
        total: r.data?.total ?? 0,
        shown: hits.length,
        mobileInTop5: mobileMatches,
        bytes: r.bytes,
        ms: Number(r.ms.toFixed(1)),
        top3: hits.slice(0, 3).map((h) => `${h.name}${h.host ? ` (${h.host})` : ""}`),
      });
    }

    for (const repoId of MOBILE_REPOS) {
      const r = await callTool("list_components", { ref: repoId, limit: 20 });
      mobile.repos.push({
        id: repoId,
        total: r.data?.total ?? 0,
        shown: (r.data?.components || []).length,
        source: r.data?.source ?? null,
        note: r.data?.note ?? null,
        ms: Number(r.ms.toFixed(1)),
        sample: (r.data?.components || []).slice(0, 5).map((c) => c.name),
      });
    }

    // -------------------------------------------------------- Suite 3: Aesthetic/Style & Brief 32 Spot Checks
    for (const sc of SPOT_CHECKS) {
      const r = await callTool(sc.tool, { query: sc.query }, { defaultLimitSearch: true });
      const hits =
        sc.tool === "search_components"
          ? (r.data?.hits || []).slice(0, 5)
          : extractResourceHits(r.data).slice(0, 5);

      let signal = "";
      let passed = false;
      if (sc.check === "style-brutalist") {
        const hit = hits.some((h) => /brutal|neobrutal|retroui/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "brutalist match in top 5" : "no brutalist match in top 5";
      } else if (sc.check === "style-glass") {
        const hit = hits.some((h) => /glass|liquid/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "glass match in top 5" : "no glass match in top 5";
      } else if (sc.check === "tremor-barchart") {
        const codeRank = hits.findIndex((h) => h.id === "github-com-tremorlabs-tremor/bar-chart");
        const anyTremor = hits.some((h) => /tremor/i.test(hitTextBlob(h)));
        passed = codeRank >= 0;
        signal = codeRank >= 0 ? `tremorlabs/tremor bar-chart at #${codeRank + 1}` : anyTremor ? "tremor docs only in top 5" : "no tremor in top 5";
      } else if (sc.check === "toast-svelte") {
        const hit = hits.some((h) => /svelte/i.test(hitTextBlob(h)) && /toast|sonner/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "svelte toast in top 5" : "no svelte toast in top 5";
      } else if (sc.check === "site-over-subdomain") {
        const res = r.data?.resources || [];
        const firstId = res[0]?.id || "";
        passed = firstId === "21st-dev";
        signal = `top resource: ${firstId || "(none)"}`;
      } else if (sc.check === "gallery-over-examples") {
        const firstSection = r.text.split("\n").find((l) => l.startsWith("## ")) || "";
        const res = r.data?.resources || [];
        const hasGallerySite = res.some((x) => /footer|sectionmaster|landing|gallery/i.test(hitTextBlob(x)));
        passed = firstSection === "## Sites & repos" && hasGallerySite;
        signal = `first section: ${firstSection || "(none)"}, resources: ${res.slice(0, 2).map((x) => x.id).join(", ")}`;
      } else if (sc.check === "mobile-inspiration") {
        const res = r.data?.resources || [];
        const hit = hits.some((h) => /mobbin|screensdesign|pageflows|appfuel|mobile|fintech/i.test(hitTextBlob(h)));
        passed = hit && res.length > 0;
        signal = `top resources: ${res.slice(0, 3).map((x) => x.id).join(", ") || "(none)"}`;
      } else if (sc.check === "turkish-mobile-nav") {
        const hit = hits.some((h) => /nav|tab|menu|bar|mobile|bottom|dock/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "nav/menu/mobile hit in top 5" : "weak match";
      } else if (sc.check === "turkish-button-anim") {
        const hit = hits.some((h) => /button/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "button component in top 5" : "no button in top 5";
      } else if (sc.check === "tooltip-clean") {
        const nonUi = hits.filter(isNonUiPollution).length;
        const regs = new Set(hits.map((h) => h.registry)).size;
        passed = nonUi === 0 && regs >= 4;
        signal = `${regs}/${hits.length} unique registries, ${nonUi} non-UI`;
      } else if (sc.check === "swipeable-stemming") {
        const hit = hits.some((h) => /swipe/i.test(hitTextBlob(h)));
        passed = hit;
        signal = hit ? "swipe/swipeable card in top 5" : "no swipe hit in top 5";
      }

      spotChecks.push({
        query: sc.query,
        tool: sc.tool,
        check: sc.check,
        passed,
        signal,
        total: r.data?.total ?? 0,
        bytes: r.bytes,
        ms: Number(r.ms.toFixed(1)),
        top3: hits.slice(0, 3).map((h) => `${h.name}${h.host ? ` (${h.host})` : ` [${h.id}]`}`),
      });
    }

    // Brief 32 docs → code link check (zero-network: tremor-so/bar-chart is access="page")
    const tremorRes = await callTool("get_component", { ref: "tremor-so/bar-chart" });
    tremorDocsLink = {
      ref: "tremor-so/bar-chart",
      pointsToCode: tremorRes.text.includes("github-com-tremorlabs-tremor/bar-chart"),
      status: tremorRes.data?.status ?? null,
      ms: Number(tremorRes.ms.toFixed(1)),
      excerpt: tremorRes.text.slice(0, 200),
    };

    // -------------------------------------------------------- Suite 4: Wave-2 Filter Suite (feature-detected)
    if (capabilities.wave2Filters) {
      const allowedEnum = (key) => {
        const schema = scProps[key];
        if (Array.isArray(schema?.enum)) return new Set(schema.enum);
        if (Array.isArray(schema?.items?.enum)) return new Set(schema.items.enum);
        return null;
      };
      const filterCases = (key) => {
        const allowed = allowedEnum(key);
        const list = WAVE2_FILTER_CASES[key] || [];
        return allowed ? list.filter((c) => allowed.has(c[key])) : list;
      };

      wave2 = {
        platform: [],
        style: [],
        role: [],
        excludeRegistries: null,
        mobileRepos: mobile.repos,
        tremorDocsLink,
      };

      if (capabilities.platform) {
        for (const args of filterCases("platform")) {
          const r = await callTool("search_components", args, { defaultLimitSearch: true });
          const hits = (r.data?.hits || []).slice(0, 5);
          wave2.platform.push({
            args,
            total: r.data?.total ?? 0,
            shown: hits.length,
            relaxed: r.data?.relaxed ?? null,
            bytes: r.bytes,
            ms: Number(r.ms.toFixed(1)),
            top3: hits.slice(0, 3).map((h) => `${h.name} (${h.host})`),
          });
        }
      }

      if (capabilities.style) {
        for (const args of filterCases("style")) {
          const r = await callTool("search_components", args, { defaultLimitSearch: true });
          const hits = (r.data?.hits || []).slice(0, 5);
          wave2.style.push({
            args,
            total: r.data?.total ?? 0,
            shown: hits.length,
            relaxed: r.data?.relaxed ?? null,
            bytes: r.bytes,
            ms: Number(r.ms.toFixed(1)),
            top3: hits.slice(0, 3).map((h) => `${h.name} (${h.host})`),
          });
        }
      }

      if (capabilities.role) {
        for (const args of filterCases("role")) {
          const r = await callTool("search_components", args, { defaultLimitSearch: true });
          const hits = (r.data?.hits || []).slice(0, 5);
          wave2.role.push({
            args,
            total: r.data?.total ?? 0,
            shown: hits.length,
            relaxed: r.data?.relaxed ?? null,
            bytes: r.bytes,
            ms: Number(r.ms.toFixed(1)),
            top3: hits.slice(0, 3).map((h) => `${h.name} (${h.host})`),
          });
        }
      }

      if (capabilities.exclude_registries) {
        const exclSchema = scProps.exclude_registries || {};
        const maxExcl =
          Number.isInteger(exclSchema.maxItems) && exclSchema.maxItems > 0 ? Math.min(5, exclSchema.maxItems) : 5;
        const expectsString =
          exclSchema.type === "string" ||
          (Array.isArray(exclSchema.anyOf) &&
            exclSchema.anyOf.some((s) => s.type === "string") &&
            !exclSchema.anyOf.some((s) => s.type === "array"));
        const base = await callTool("search_components", { query: "card" }, { defaultLimitSearch: true });
        const topRegs = [...new Set((base.data?.hits || []).map((h) => h.registry))].slice(0, maxExcl);
        const exclArg = expectsString ? topRegs.join(",") : topRegs;
        const excl = await callTool(
          "search_components",
          { query: "card", exclude_registries: exclArg },
          { defaultLimitSearch: true },
        );
        const exclHits = excl.data?.hits || [];
        const exclRegs = [...new Set(exclHits.map((h) => h.registry))];
        const overlap = exclRegs.filter((reg) => topRegs.includes(reg));
        wave2.excludeRegistries = {
          excluded: topRegs,
          returnedCount: exclHits.length,
          returnedRegistries: exclRegs,
          overlap,
          disjoint: overlap.length === 0 && exclHits.length > 0,
          bytes: excl.bytes,
          ms: Number(excl.ms.toFixed(1)),
        };
      }
    }

    // -------------------------------------------------------- Suite 6: Design Taste, Craft Tier & Real-World Neon Queries
    const hasDiscoverKits = tools.some((t) => t.name === "discover_kits");
    const neonCodeQueries = [
      "hero section",
      "pricing table",
      "dashboard sidebar",
      "animated card",
      "data table",
      "command palette",
      "login form",
      "modal dialog",
      "bento grid",
      "toast notification",
      "tabs",
      "dropdown menu",
    ];
    let totalSlots = 0;
    let freeCodeSlots = 0;
    let flagshipOrCuratedTop5 = 0;
    let top5Slots = 0;
    let demotedInTop10 = 0;
    for (const q of neonCodeQueries) {
      const r = await callTool("search_components", { query: q }, { defaultLimitSearch: true });
      const hits = (r.data?.hits || []).slice(0, 10);
      totalSlots += hits.length;
      freeCodeSlots += hits.filter((h) => h.access === "code").length;
      demotedInTop10 += hits.filter((h) => entryCraftTier(h.registry) === "demoted").length;
      const t5 = hits.slice(0, 5);
      top5Slots += t5.length;
      flagshipOrCuratedTop5 += t5.filter((h) => {
        const tier = entryCraftTier(h.registry);
        return tier === "flagship" || tier === "curated";
      }).length;
    }
    const styleRecall = [];
    for (const st of ["minimal", "editorial", "dark-saas", "glass"]) {
      const r = await callTool("search_components", { query: "card", style: st, access: "code" }, { defaultLimitSearch: true });
      styleRecall.push({
        style: st,
        total: r.data?.total ?? 0,
        relaxed: Boolean(r.data?.relaxed),
        bytes: r.bytes,
      });
    }
    const rulesRes = await callTool("search_resources", { query: "design system rules", limit: 10 }, { defaultLimitSearch: true });
    const ruleIds = (rulesRes.data?.resources || []).map((x) => x.id);
    const tasteRuleHits = ruleIds.filter((id) =>
      ["github-com-pbakaus-impeccable", "github-com-emilkowalski-skills", "github-com-voltagent-awesome-design-md", "styles-refero-design", "ui-skills-com"].includes(id),
    );
    const footerRes = await callTool("search_resources", { query: "a gallery of real website footers", limit: 5 }, { defaultLimitSearch: true });
    const footerTop3 = (footerRes.data?.resources || []).slice(0, 3).map((x) => x.id);
    let discoverCheck = null;
    if (hasDiscoverKits) {
      const dk = await callTool("discover_kits", {
        query: "editorial minimal SaaS landing page",
        style: "editorial",
        elements: ["hero", "navbar", "pricing", "footer"],
      });
      discoverCheck = {
        primaryCount: (dk.data?.primary || []).length,
        accentCount: (dk.data?.accent || []).length,
        rulesCount: (dk.data?.rules || []).length,
        topKit: dk.data?.primary?.[0]?.id || null,
        topCovers: dk.data?.primary?.[0]?.covers?.length || 0,
        bytes: dk.bytes,
      };
    }
    tasteSuite = {
      freeCodePct: Number(pct(freeCodeSlots, totalSlots).toFixed(1)),
      freeCodeSlots,
      totalSlots,
      flagshipOrCuratedTop5Pct: Number(pct(flagshipOrCuratedTop5, top5Slots).toFixed(1)),
      flagshipOrCuratedTop5,
      top5Slots,
      demotedInTop10,
      styleRecall,
      tasteRuleHits,
      footerDesignInTop3: footerTop3.includes("footer-design"),
      footerTop3,
      discoverCheck,
    };
  } finally {
    rl.close();
    proc.kill();
  }

  // -------------------------------------------------------- Budgets & Summary
  const maxSearchBytesEntry = defaultSearchBytes.reduce(
    (best, cur) => (cur.bytes > best.bytes ? cur : best),
    { bytes: 0, tool: null, args: null },
  );
  const overBudgetCalls = defaultSearchBytes.filter((x) => x.bytes > BUDGETS.searchMaxBytes);

  const summary = {
    diversity: {
      elements: diversity.elements,
      slots: diversity.slots,
      genericSingleWordPct: Number(pct(diversity.genericSingleWord, diversity.slots).toFixed(1)),
      bareUndocumentedPct: Number(pct(diversity.bareUndocumented, diversity.slots).toFixed(1)),
      uniqueRegistriesAvg: Number((diversity.uniqueRegistriesSum / diversity.elements).toFixed(2)),
      uniqueRegistriesMin: diversity.uniqueRegistriesMin,
      uniqueRegistriesMax: diversity.uniqueRegistriesMax,
      noveltyThemePct: Number(pct(diversity.noveltyTheme, diversity.slots).toFixed(1)),
      nonUiPollutionPct: Number(pct(diversity.nonUiPollution, diversity.slots).toFixed(1)),
      dupRegistryRatePct: Number(pct(diversity.dupRegistrySlots, diversity.slots).toFixed(1)),
      dupNameRatePct: Number(pct(diversity.dupNameSlots, diversity.slots).toFixed(1)),
      maxAnswerBytes: diversity.maxAnswerBytes,
    },
    performance: {
      indexBytes,
      indexMB: Number((indexBytes / 1e6).toFixed(2)),
      descriptionsBytes: descBytes,
      descriptionsMB: Number((descBytes / 1e6).toFixed(2)),
      loadIndexMs: Number(loadIndexMs.toFixed(1)),
      queryCount: latencies.length,
      p50Ms: Number(percentile(latencies, 50).toFixed(1)),
      p95Ms: Number(percentile(latencies, 95).toFixed(1)),
      maxMs: Number(Math.max(0, ...latencies).toFixed(1)),
      maxDefaultSearchBytes: maxSearchBytesEntry.bytes,
      maxDefaultSearchCall: maxSearchBytesEntry.tool
        ? `${maxSearchBytesEntry.tool}(${JSON.stringify(maxSearchBytesEntry.args)})`
        : null,
      overBudgetCalls: overBudgetCalls.length,
    },
  };

  const checks = {
    indexSizeOk: indexExists && indexBytes < BUDGETS.indexMaxBytes,
    loadIndexOk: Boolean(loadedIndex) && loadIndexMs < BUDGETS.loadIndexMaxMs,
    byteBudgetOk: overBudgetCalls.length === 0,
    noErrorsOk: errors.length === 0,
  };
  const allChecksPassed = Object.values(checks).every(Boolean);

  const report = {
    capabilities,
    budgets: BUDGETS,
    checks: { ...checks, allPassed: allChecksPassed },
    summary,
    diversity,
    mobile,
    spotChecks,
    tremorDocsLink,
    wave2,
    tasteSuite,
    errors,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printMarkdown(report);
  }

  if (CHECK_MODE && !allChecksPassed) {
    process.exit(1);
  }
}

// ---------------------------------------------------------------- Markdown formatting

function printMarkdown(r) {
  const { capabilities: cap, summary, diversity: d, mobile, spotChecks, tremorDocsLink, wave2, tasteSuite, checks, errors } = r;
  const mark = (ok) => (ok ? "PASS" : "FAIL");
  const lines = [];

  lines.push("# Diversity, Mobile, Style & Performance Benchmark");
  lines.push("");
  lines.push(
    `Server protocol: \`${cap.protocolVersion || "?"}\` · structured: \`${cap.structured}\` · Wave-2 filters detected: \`${cap.wave2Filters}\` (platform=${cap.platform}, style=${cap.style}, role=${cap.role}, exclude_registries=${cap.exclude_registries})`,
  );
  lines.push("");

  // Hard budgets & performance
  lines.push("## 1. Performance & Budget Check");
  lines.push("");
  lines.push("| Metric | Measured | Budget | Status |");
  lines.push("| --- | ---: | ---: | :---: |");
  lines.push(`| \`search-index.json\` size | ${fmtMB(summary.performance.indexBytes)} (${summary.performance.indexBytes.toLocaleString("en-US")} B) | < 40.00 MB | ${mark(checks.indexSizeOk)} |`);
  lines.push(`| \`search-index.descriptions.json\` size | ${fmtMB(summary.performance.descriptionsBytes)} | (info) | — |`);
  lines.push(`| \`loadIndex()\` latency | ${fmtMs(summary.performance.loadIndexMs)} | < 500.0 ms | ${mark(checks.loadIndexOk)} |`);
  lines.push(`| Max default-limit search answer | ${summary.performance.maxDefaultSearchBytes.toLocaleString("en-US")} B | <= 3,000 B | ${mark(checks.byteBudgetOk)} |`);
  lines.push(`| Query latency p50 / p95 / max (${summary.performance.queryCount} calls) | ${fmtMs(summary.performance.p50Ms)} / ${fmtMs(summary.performance.p95Ms)} / ${fmtMs(summary.performance.maxMs)} | — | — |`);
  lines.push(`| Unexpected tool / RPC errors | ${errors.length} | 0 | ${mark(checks.noErrorsOk)} |`);
  lines.push("");

  // Suite 1: Core diversity scoreboard
  const ds = summary.diversity;
  lines.push(`## 2. Core Component Diversity (${ds.elements} elements x Top 10 = ${ds.slots} slots)`);
  lines.push("");
  lines.push("| Metric | Value | Count |");
  lines.push("| --- | ---: | ---: |");
  lines.push(`| Generic single-word primitives | ${fmtPct(ds.genericSingleWordPct)} | ${d.genericSingleWord}/${ds.slots} |`);
  lines.push(`| Bare undocumented items | ${fmtPct(ds.bareUndocumentedPct)} | ${d.bareUndocumented}/${ds.slots} |`);
  lines.push(`| Unique registries in Top 10 (avg / min / max) | ${ds.uniqueRegistriesAvg.toFixed(2)} | min ${ds.uniqueRegistriesMin} / max ${ds.uniqueRegistriesMax} |`);
  lines.push(`| Novelty theme (\`8bitcn\`/\`warcraftcn\`/\`scificn\`) | ${fmtPct(ds.noveltyThemePct)} | ${d.noveltyTheme}/${ds.slots} |`);
  lines.push(`| Non-UI pollution (\`remocn\`/\`termcn\`/\`undraw\`/\`pqoqubbw\`/\`pdfcn\`) | ${fmtPct(ds.nonUiPollutionPct)} | ${d.nonUiPollution}/${ds.slots} |`);
  lines.push(`| Duplicate registry rate | ${fmtPct(ds.dupRegistryRatePct)} | ${d.dupRegistrySlots}/${ds.slots} |`);
  lines.push(`| Duplicate name rate | ${fmtPct(ds.dupNameRatePct)} | ${d.dupNameSlots}/${ds.slots} |`);
  lines.push(`| Max answer size (vs 3,000 B budget) | ${ds.maxAnswerBytes.toLocaleString("en-US")} B | ${mark(ds.maxAnswerBytes <= BUDGETS.searchMaxBytes)} |`);
  lines.push("");
  lines.push("| Element | Total | Uniq Regs | Generic | Bare | Novelty | Non-UI | Dup Reg | Dup Name | Bytes | Top 3 |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const row of d.perElement) {
    lines.push(
      `| ${row.element} | ${row.total} | ${row.uniqueRegistries}/${row.shown} | ${row.genericSingleWord} | ${row.bareUndocumented} | ${row.noveltyTheme} | ${row.nonUiPollution} | ${row.dupRegistrySlots} | ${row.dupNameSlots} | ${row.bytes} | ${row.top3.join("; ")} |`,
    );
  }
  lines.push("");

  // Suite 2: Mobile readiness
  lines.push("## 3. Mobile Ecosystem Readiness");
  lines.push("");
  lines.push("| Area | Tool | Query | Total | Mobile in Top 5 | Bytes | Top 3 |");
  lines.push("| --- | --- | --- | ---: | :---: | ---: | --- |");
  for (const mq of mobile.queries) {
    lines.push(
      `| ${mq.label} | \`${mq.tool}\` | \`${mq.query}\` | ${mq.total} | ${mq.mobileInTop5}/${mq.shown} | ${mq.bytes} | ${mq.top3.join("; ") || "(none)"} |`,
    );
  }
  lines.push("");
  lines.push("### Mobile Repo `list_components`");
  lines.push("");
  lines.push("| Repo ID | Total | Source | Sample / Note |");
  lines.push("| --- | ---: | --- | --- |");
  for (const mr of mobile.repos) {
    const info = mr.sample.length ? mr.sample.join(", ") : mr.note || "(none)";
    lines.push(`| \`${mr.id}\` | ${mr.total} | ${mr.source || "none"} | ${info} |`);
  }
  lines.push("");

  // Suite 3: Aesthetic/style & Brief 32 spot checks
  const spotPass = spotChecks.filter((s) => s.passed).length;
  lines.push(`## 4. Aesthetic / Style & Brief 32 Spot Checks (${spotPass}/${spotChecks.length} signals green)`);
  lines.push("");
  lines.push("| Query | Tool | Signal | Bytes | Top 3 |");
  lines.push("| --- | --- | --- | ---: | --- |");
  for (const sc of spotChecks) {
    lines.push(
      `| \`${sc.query}\` | \`${sc.tool}\` | ${sc.passed ? "OK" : "MISS"}: ${sc.signal} | ${sc.bytes} | ${sc.top3.join("; ") || "(none)"} |`,
    );
  }
  lines.push("");
  lines.push(
    `- \`get_component("${tremorDocsLink.ref}")\`: ${tremorDocsLink.pointsToCode ? "OK (points to `github-com-tremorlabs-tremor/bar-chart`)" : "MISS (no code pointer yet)"} — \`${tremorDocsLink.excerpt.replace(/\n/g, " ")}\``,
  );
  lines.push("");

  // Suite 4: Wave-2 Filter Suite
  lines.push("## 5. Wave-2 Filter Suite");
  lines.push("");
  if (!wave2) {
    lines.push("_Skipped: `search_components` does not expose `platform` / `style` / `role` / `exclude_registries` on this checkout (pre-Wave 2A)._");
    lines.push("");
  } else {
    if (wave2.platform.length) {
      lines.push("### `platform` Filter");
      lines.push("");
      lines.push("| Query | Platform | Total | Relaxed | Bytes | Top 3 |");
      lines.push("| --- | --- | ---: | --- | ---: | --- |");
      for (const p of wave2.platform) {
        lines.push(`| \`${p.args.query}\` | \`${p.args.platform}\` | ${p.total} | ${p.relaxed ? p.relaxed.dropped.join(",") : "no"} | ${p.bytes} | ${p.top3.join("; ") || "(none)"} |`);
      }
      lines.push("");
    }
    if (wave2.style.length) {
      lines.push("### `style` Filter");
      lines.push("");
      lines.push("| Query | Style | Total | Relaxed | Bytes | Top 3 |");
      lines.push("| --- | --- | ---: | --- | ---: | --- |");
      for (const s of wave2.style) {
        lines.push(`| \`${s.args.query}\` | \`${s.args.style}\` | ${s.total} | ${s.relaxed ? s.relaxed.dropped.join(",") : "no"} | ${s.bytes} | ${s.top3.join("; ") || "(none)"} |`);
      }
      lines.push("");
    }
    if (wave2.role.length) {
      lines.push("### `role` Filter");
      lines.push("");
      lines.push("| Query | Role | Total | Relaxed | Bytes | Top 3 |");
      lines.push("| --- | --- | ---: | --- | ---: | --- |");
      for (const ro of wave2.role) {
        lines.push(`| \`${ro.args.query}\` | \`${ro.args.role}\` | ${ro.total} | ${ro.relaxed ? ro.relaxed.dropped.join(",") : "no"} | ${ro.bytes} | ${ro.top3.join("; ") || "(none)"} |`);
      }
      lines.push("");
    }
    if (wave2.excludeRegistries) {
      const ex = wave2.excludeRegistries;
      lines.push("### `exclude_registries` Disjointness (`card`)");
      lines.push("");
      lines.push(`- Excluded top 5: \`${ex.excluded.join(", ")}\``);
      lines.push(`- Returned: ${ex.returnedCount} hits across ${ex.returnedRegistries.length} registries · overlap: ${ex.overlap.length} · ${ex.disjoint ? "PASS (100% disjoint)" : "FAIL"}`);
      lines.push("");
    }
    lines.push("### Wave-2 Mobile Repo Listing & Docs-to-Code Pointer");
    lines.push("");
    for (const mr of wave2.mobileRepos) {
      lines.push(`- \`list_components("${mr.id}")\`: ${mr.total > 0 ? `PASS (${mr.total} components)` : `MISS (0 components — ${mr.note || "none"})`}`);
    }
    lines.push(
      `- \`get_component("${wave2.tremorDocsLink.ref}")\`: ${wave2.tremorDocsLink.pointsToCode ? "PASS (points to `github-com-tremorlabs-tremor/bar-chart`)" : "MISS (no code pointer)"}`,
    );
    lines.push("");
  }

  if (tasteSuite) {
    lines.push("## 6. Design Taste, Craft Tier & Real-World Neon Benchmark");
    lines.push("");
    lines.push("| Metric | Value | Target |");
    lines.push("| --- | ---: | ---: |");
    lines.push(`| Unfiltered \`search_components\` free \`code\` share (12 queries) | ${fmtPct(tasteSuite.freeCodePct)} (${tasteSuite.freeCodeSlots}/${tasteSuite.totalSlots}) | >= 70.0% |`);
    lines.push(`| Flagship/Curated share in Top 5 | ${fmtPct(tasteSuite.flagshipOrCuratedTop5Pct)} (${tasteSuite.flagshipOrCuratedTop5}/${tasteSuite.top5Slots}) | >= 50.0% |`);
    lines.push(`| Demoted low-craft kits in Top 10 | ${tasteSuite.demotedInTop10}/${tasteSuite.totalSlots} | 0 |`);
    lines.push(`| \`footer-design\` in Top 3 for "a gallery of real website footers" | ${tasteSuite.footerDesignInTop3 ? "PASS" : "MISS"} (${tasteSuite.footerTop3.join(", ")}) | PASS |`);
    lines.push(`| Canonical taste rules in Top 10 for "design system rules" | ${tasteSuite.tasteRuleHits.length} (${tasteSuite.tasteRuleHits.join(", ") || "none"}) | >= 2 |`);
    for (const s of tasteSuite.styleRecall) {
      lines.push(`| \`style:"${s.style}"\` (\`card\`, free code) | ${s.total} hits (${s.relaxed ? "RELAXED" : "exact"}) | exact > 0 |`);
    }
    if (tasteSuite.discoverCheck) {
      const dk = tasteSuite.discoverCheck;
      lines.push(`| \`discover_kits\` (editorial SaaS, 4 elements) | ${dk.primaryCount} primary + ${dk.accentCount} accent + ${dk.rulesCount} rules (top: \`${dk.topKit}\`, covers ${dk.topCovers}/4, ${dk.bytes} B) | <= 3,000 B |`);
    }
    lines.push("");
  }

  if (errors.length) {
    lines.push("## Errors");
    lines.push("");
    for (const err of errors) lines.push(`- ${err}`);
    lines.push("");
  }

  console.log(lines.join("\n"));
}

try {
  await run();
} catch (err) {
  console.error(`diversity-bench failed: ${err?.stack || err?.message || err}`);
  process.exit(1);
}
