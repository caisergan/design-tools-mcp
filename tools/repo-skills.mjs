#!/usr/bin/env bun
// Agent-skill repos as docs items (brief 27; the optional part of MCP-PLAN 6.12). An agent-skill repo's cached tree
// (tools/repo-trees.mjs) lists its SKILL.md files, but a folder name ("frontend-design") says too little to rank: each
// skill's YAML frontmatter (`name`, `description`) is read once, at the tree's commit, into a cache next to the tree,
// catalog/corpus/repos/<owner>__<repo>/skills.json; the build (tools/items.mjs) turns the cache into `docs` items
// (`from: "repo-skill"`) and never reads the network.
//
//   bun tools/repo-skills.mjs --fetch [--id <entry id>[,…]] [--force]   read the frontmatter (resumable)
//   bun tools/repo-skills.mjs --report                                  skills per repo: in the tree, picked, cached (no network)
//
// Reads go to raw.githubusercontent.com only, ≤ 2 requests/s (tools/registry-urls.mjs createFetcher, robots.txt included),
// and fetch the first READ_BYTES of each file (an HTTP Range request); a file that fits whole is kept whole (`text`), so
// get_content can serve it from the corpus. No token is needed.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FILE, loadJSON, saveJSON, repoParts, slug, isSafeRelPath } from "./lib.mjs";
import { tagItem, loadTagOverrides } from "./tag.mjs";
import { repoKey, repoDirOf, repoSelection, loadTree, blobUrl, rawFileUrl, readable, REPO_ITEM_CAP } from "./repo-trees.mjs";

export const SKILLS_FILE = "skills.json";
export const READ_BYTES = 8192; // the first few kB: the frontmatter, and the whole file when it is short
export const SKILL_DESC_MAX = 500; // characters of a description kept on the item
const UA = "Mozilla/5.0 (compatible; design-tools-catalog/1.0; +local)";

export const skillsFileOf = (entry) => join(repoDirOf(entry), SKILLS_FILE);

// ---------------------------------------------------------------- which SKILL.md files (pure)

const SKILL_FILE = /(^|\/)SKILL\.md$/i;
const REFERENCE_DOC = /(^|\/)reference\/([a-z0-9][a-z0-9._-]*)\.md$/i;
// build output, test fixtures, and vendored copies never; placeholder skills (a template, an example) are not skills
const NEVER_DIR = /^(node_modules|vendor|dist|build|out|coverage|tests?|__tests__|fixtures?|evals?|benchmarks?|specs?)$/i;
const PLACEHOLDER = /^(_?templates?|skill[-_]?template|readme|examples?|samples?|your[-_]skill(?:[-_]name)?)$/i;
const GENERIC_DIR = /^(skills?|src)$/i;
const dots = (p) => p.split("/").filter((s) => s.startsWith(".")).length;

/**
 * The SKILL.md files of a tree that become items → { picked: [{ path, folder, group }], total, copies, capped }.
 * One per skill folder name: a repo that mirrors its skills for several agents (.claude/skills/x, .agents/skills/x,
 * skills/x) keeps the copy outside dot folders, then the shortest path. A SKILL.md at the root is skipped when nested
 * skills exist; when `allowRoot` is set and no nested SKILL.md exists, the root SKILL.md is kept.
 */
export function skillPaths(paths, { cap = REPO_ITEM_CAP, allowRoot = false } = {}) {
  const allPaths = [...new Set(paths || [])].filter((p) => typeof p === "string" && isSafeRelPath(p));
  const found = allPaths
    .filter((p) => SKILL_FILE.test(p) && p.includes("/"))
    .filter((p) => !p.split("/").slice(0, -1).some((d) => NEVER_DIR.test(d)))
    .map((path) => {
      const dirs = path.split("/").slice(0, -1);
      // unslop-ai-code/skill/SKILL.md: a generic folder name, the skill is named by the folder above it
      const at = dirs.length > 1 && GENERIC_DIR.test(dirs.at(-1)) ? dirs.length - 2 : dirs.length - 1;
      return { path, folder: dirs[at], group: dirs.slice(0, at).join("/") };
    })
    .filter((s) => !PLACEHOLDER.test(s.folder));
  if (!found.length && allowRoot) {
    const rootSkill = allPaths.find((p) => /^SKILL\.md$/i.test(p));
    if (rootSkill) found.push({ path: rootSkill, folder: "skill", group: "" });
  }
  const byFolder = new Map();
  for (const s of found.sort((a, b) => dots(a.path) - dots(b.path) || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))) {
    const k = s.folder.toLowerCase();
    if (!byFolder.has(k)) byFolder.set(k, s);
  }
  const unique = [...byFolder.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  let picked = unique;
  if (unique.length > cap) {
    const groups = new Map();
    for (const s of unique) groups.set(s.group, [...(groups.get(s.group) || []), s]);
    const pick = new Set();
    for (let k = 0; pick.size < cap; k++) for (const g of groups.values()) if (g[k] && pick.size < cap) pick.add(g[k]);
    picked = unique.filter((s) => pick.has(s));
  }
  return { picked, total: found.length, copies: found.length - unique.length, capped: unique.length - picked.length };
}

// ---------------------------------------------------------------- frontmatter (pure)

const unquote = (v) => {
  const t = v.trim();
  if (t.length >= 2 && t[0] === '"' && t.at(-1) === '"') {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t[0] === "'" && t.at(-1) === "'") return t.slice(1, -1).replace(/''/g, "'");
  return t.replace(/\s+#.*$/, ""); // a plain scalar ends at a comment
};

/**
 * The top-level scalar keys of a SKILL.md's YAML frontmatter → { key: string }, or null when the file has none. Enough
 * YAML for what skills write: plain, single- and double-quoted scalars (also over several lines), block scalars (`|`, `>`,
 * with chomping indicators), and indented continuation lines. A frontmatter cut by the read limit gives the keys before
 * the cut. Lists and maps are skipped.
 */
export function parseFrontmatter(text) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const end = lines.findIndex((l, k) => k > 0 && /^(---|\.\.\.)\s*$/.test(l));
  const body = lines.slice(1, end < 0 ? lines.length : end);
  const out = {};
  for (let k = 0; k < body.length; k++) {
    const m = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(body[k]);
    if (!m) continue;
    const key = m[1];
    let v = m[2].trim();
    const more = [];
    while (k + 1 < body.length && (/^\s+\S/.test(body[k + 1]) || (body[k + 1].trim() === "" && /^\s+\S/.test(body[k + 2] || "")))) more.push(body[++k]);
    if (/^[|>][-+]?\d*$/.test(v)) {
      const indent = Math.min(...more.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
      const block = more.map((l) => l.slice(indent));
      // folded (>): a line break is a space, a run of n blank lines is n line breaks
      v = (v[0] === "|" ? block.join("\n") : block.join("\n").replace(/\n(\n*)/g, (m, blank) => blank || " ")).trim();
    } else if (/^["']/.test(v) && !(v.length > 1 && v.at(-1) === v[0])) {
      v = unquote([v, ...more.map((l) => l.trim())].join(" ")); // a quoted scalar over several lines
    } else if (more.length) {
      if (!v && more.every((l) => /^\s*-\s/.test(l) || /^\s*[\w-]+\s*:/.test(l))) continue; // a list or a map
      v = unquote([v, ...more.map((l) => l.trim())].filter(Boolean).join(" "));
    } else v = unquote(v);
    if (typeof v === "string" && v) out[key] = v;
  }
  return out;
}

/** The first `# heading` and the first paragraph of a markdown text (a SKILL.md without frontmatter). */
export function markdownLead(text) {
  const lines = String(text || "").split(/\r?\n/);
  const title = lines.map((l) => /^#\s+(.+)$/.exec(l)?.[1]).find(Boolean)?.trim() || null;
  const para = [];
  for (const l of lines) {
    if (/^\s*$/.test(l)) {
      if (para.length) break;
      continue;
    }
    if (/^(#|```|<|!\[|---)/.test(l.trim())) {
      if (para.length) break;
      continue;
    }
    para.push(l.trim());
  }
  return { title, text: para.join(" ") || null };
}

const clean = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/** One read of a SKILL.md → the cache record: { path, status, name?, description?, frontmatter, bytes?, text? }. */
export function skillRecord(path, { status, text = "", total = null }) {
  if (status !== 200 && status !== 206) return { path, status };
  const fm = parseFrontmatter(text);
  const lead = fm ? null : markdownLead(text);
  const rec = { path, status: 200, frontmatter: Boolean(fm) };
  const name = fm?.name || lead?.title;
  const description = fm?.description || lead?.text;
  if (name) rec.name = clean(name, 120);
  if (description) rec.description = clean(description, 1000);
  if (total !== null) rec.bytes = total;
  // the whole file arrived: keep it, get_content serves it without a request
  if (total !== null && Buffer.byteLength(text, "utf8") >= total) rec.text = text;
  return rec;
}

// ---------------------------------------------------------------- items (pure, no network)

/** The skills cache of a repo entry, or null (never fetched, unreadable, or of another commit than `sha`). */
export function loadSkills(entry, { sha = null, file = skillsFileOf(entry) } = {}) {
  if (!existsSync(file)) return null;
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (!c || !Array.isArray(c.skills) || (sha && c.sha !== sha)) return null;
    return c;
  } catch {
    return null;
  }
}

/** Extract deduplicated `reference/<topic>.md` guides from a skill/design-rules repo tree (e.g. pbakaus/impeccable). */
export function skillReferencePaths(paths, { cap = 40 } = {}) {
  const found = [...new Set(paths || [])]
    .filter((p) => typeof p === "string" && REFERENCE_DOC.test(p) && isSafeRelPath(p))
    .filter((p) => !p.split("/").slice(0, -1).some((d) => NEVER_DIR.test(d)))
    .filter((p) => !/\/degraded\//i.test(p))
    .map((path) => {
      const m = REFERENCE_DOC.exec(path);
      return { path, topic: m[2] };
    })
    .filter((s) => !PLACEHOLDER.test(s.topic) && !/^(hooks|init|doctor|live-setup|routing|region-map|index)$/i.test(s.topic));
  const byTopic = new Map();
  for (const s of found.sort((a, b) => dots(a.path) - dots(b.path) || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))) {
    const k = s.topic.toLowerCase();
    if (!byTopic.has(k)) byTopic.set(k, s);
  }
  return [...byTopic.values()].slice(0, cap);
}

/**
 * One agent-skill repo's skills → `docs` items: name and description from the frontmatter (else the folder name and the
 * file's first paragraph), the url of the SKILL.md at the tree's commit, tags from the name and the folder words.
 * Also indexes unique `reference/*.md` craft guides for `design-rules` repos (e.g. pbakaus/impeccable).
 * A skill whose file did not answer is left out. → { items, capped, total, copies }
 */
export function skillItems(entry, tree, cache, { overrides = loadTagOverrides() } = {}) {
  const { owner, repo } = repoParts(entry.url);
  const reg = `github.com/${owner}/${repo}`;
  const isDesignRules = (entry.categories || []).includes("design-rules");
  const isUiComponentSkill = !entry.categories?.length || entry.categories.some((c) => ["components", "sections", "motion"].includes(c));
  const sel = skillPaths(tree.paths || [], { allowRoot: isDesignRules });
  const got = new Map((cache?.skills || []).map((s) => [s.path, s]));
  const items = [];
  const seenIds = new Set();
  for (const s of sel.picked) {
    const rec = got.get(s.path);
    if (!rec || rec.status !== 200) continue;
    const name = rec.name || (s.folder === "skill" ? entry.name : readable(s.folder));
    const t = isUiComponentSkill
      ? tagItem({ reg, name, title: readable(s.folder), type: "" }, { overrides })
      : { elements: [], variants: {} };
    const id = `${entry.id}/${slug(s.folder === "skill" ? repo : s.folder)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    items.push({
      id,
      parent: entry.id,
      name,
      url: blobUrl(owner, repo, tree.sha, s.path),
      ...(rec.description ? { description: clean(rec.description, SKILL_DESC_MAX) } : {}),
      elements: t.elements,
      variants: t.variants,
      access: "page",
      granularity: "page",
      from: "repo-skill",
    });
  }
  // Surface curated reference/*.md guides on design-rules skill repos (e.g. pbakaus/impeccable: craft, critique, polish, typeset, colorize, delight)
  if (isDesignRules) {
    const refDocs = skillReferencePaths(tree.paths || []);
    for (const ref of refDocs) {
      const id = `${entry.id}/${slug(`ref-${ref.topic}`)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const label = readable(ref.topic.replace(/\./g, "-"));
      items.push({
        id,
        parent: entry.id,
        name: `${entry.name}: ${label}`,
        url: blobUrl(owner, repo, tree.sha, ref.path),
        description: `${label} design craft & anti-slop reference guide from ${entry.name} (${owner}/${repo}).`,
        elements: [],
        variants: {},
        access: "page",
        granularity: "page",
        from: "repo-skill",
      });
    }
  }
  return { items, capped: sel.capped, total: sel.total, copies: sel.copies };
}

/** The cached record of one skill item (its url's path in the repo's skills.json), or null. */
export function skillOf(entry, path) {
  return loadSkills(entry)?.skills.find((s) => s.path === path) || null;
}

// ---------------------------------------------------------------- fetch

/**
 * GET the first READ_BYTES of a url (a Range request; a server that ignores it is cut there) → { status, text, total }.
 * `accept-encoding: identity`: a range of a gzip stream would count compressed bytes.
 */
async function readHead(url) {
  try {
    const res = await fetch(url, { headers: { "user-agent": UA, range: `bytes=0-${READ_BYTES - 1}`, "accept-encoding": "identity" }, signal: AbortSignal.timeout(20_000) });
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, text: "" };
    }
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    while (size < READ_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
    const whole = !(size >= READ_BYTES);
    await reader.cancel().catch(() => {});
    const buf = Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, READ_BYTES);
    const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") || "");
    const total = range ? Number(range[1]) : whole ? buf.length : null;
    return { status: res.status, type: res.headers.get("content-type") || "", text: buf.toString("utf8"), total };
  } catch (e) {
    return { status: 0, text: "", error: e?.name === "TimeoutError" ? "timeout" : "network" };
  }
}

/**
 * One repo's skills cache: every picked SKILL.md read once at the tree's commit; records of a previous run at the same
 * commit are kept (a file that got no answer is tried again). `request(url)` is the run's polite fetch.
 */
export async function fetchSkills(entry, tree, { request, previous = null, now = () => new Date().toISOString() }) {
  const { owner, repo } = repoParts(entry.url);
  const sel = skillPaths(tree.paths || []);
  const old = new Map((previous?.sha === tree.sha ? previous.skills : []).filter((s) => s.status === 200 || s.status === 404).map((s) => [s.path, s]));
  const skills = [];
  let reads = 0;
  for (const s of sel.picked) {
    if (old.has(s.path)) {
      skills.push(old.get(s.path));
      continue;
    }
    const url = rawFileUrl({ owner, repo, ref: tree.sha, path: s.path });
    const r = await request(url);
    reads++;
    skills.push(skillRecord(s.path, r));
  }
  return { record: { repo: `${owner}/${repo}`, entry: entry.id, sha: tree.sha, fetched_at: now(), total: sel.total, copies: sel.copies, capped: sel.capped, skills }, reads };
}

/** The agent-skill repo entries with a cached tree. */
export function skillRepos(entries) {
  return entries.filter((e) => e.kind === "repo" && repoKey(e) && repoSelection(e).skills && loadTree(e)?.status === "ok");
}

async function fetchAll(entries, { ids = null, force = false } = {}) {
  const list = skillRepos(entries).filter((e) => !ids || ids.includes(e.id));
  const { createFetcher } = await import("./registry-urls.mjs"); // not at the top: registry-urls.mjs imports items.mjs, which imports this file
  const fetcher = createFetcher({ get: readHead });
  const request = async (url) => {
    const ok = await fetcher.allowed(url);
    if (ok !== true) return { status: 0, text: "", error: ok === "retry" ? "robots.txt unreadable" : "robots.txt disallows it" };
    return fetcher.request(url);
  };
  console.log(`skills: ${list.length} agent-skill repos with a cached tree · ≤ 2 requests/s to raw.githubusercontent.com`);
  let reads = 0;
  for (const e of list) {
    const tree = loadTree(e);
    const previous = force ? null : loadSkills(e);
    const r = await fetchSkills(e, tree, { request, previous });
    saveJSON(skillsFileOf(e), r.record);
    reads += r.reads;
    const ok = r.record.skills.filter((s) => s.status === 200);
    console.log(`  ${repoKey(e)}: ${ok.length}/${r.record.skills.length} read (${r.reads} requests)${r.record.capped ? ` · capped ${r.record.capped}` : ""}${r.record.copies ? ` · copies ${r.record.copies}` : ""} · frontmatter ${ok.filter((s) => s.frontmatter).length} · whole ${ok.filter((s) => s.text).length}`);
    if (fetcher.stopped().length) {
      console.log(`stopped: ${fetcher.stopped().join("; ")} — run again later, cached records are kept`);
      break;
    }
  }
  console.log(`done: ${reads} requests`);
}

function report(entries) {
  const overrides = loadTagOverrides();
  const rows = [];
  for (const e of skillRepos(entries)) {
    const tree = loadTree(e);
    const cache = loadSkills(e, { sha: tree.sha });
    const r = skillItems(e, tree, cache, { overrides });
    rows.push({ repo: repoKey(e).replace("__", "/"), total: r.total, copies: r.copies, capped: r.capped, items: r.items.length, element: r.items.filter((i) => i.elements.length).length, cached: Boolean(cache) });
  }
  rows.sort((a, b) => b.items - a.items || (a.repo < b.repo ? -1 : 1));
  console.log("| repo | SKILL.md in tree | copies | over cap | items | with an element |\n| --- | --- | --- | --- | --- | --- |");
  for (const r of rows) console.log(`| ${r.repo} | ${r.total} | ${r.copies || ""} | ${r.capped || ""} | ${r.cached ? r.items : "not fetched"} | ${r.element || ""} |`);
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  console.log(`${rows.length} repos · ${sum("total")} SKILL.md · ${sum("items")} items · ${sum("element")} with an element · ${rows.filter((r) => !r.cached).length} not fetched`);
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
  if (process.argv.includes("--fetch")) await fetchAll(entries, { ids: arg("--id")?.split(",") || null, force: process.argv.includes("--force") });
  else report(entries);
}
