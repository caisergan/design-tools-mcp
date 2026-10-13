// A repo's README, whatever its file name (brief 27). GitHub renders `readme.md`, `Readme.md`, `README.markdown`, `README`,
// `docs/README.md` … as the repo's README; the network steps used to try `README.md` alone and called those repos gone.
// One finder for every step that reads a README (tools/probe.mjs, fetch.mjs, prune.mjs, crawl.mjs, and get_content's live
// fallback in tools/mcp.mjs, which uses only the offline part):
//   1. the cached tree (catalog/corpus/repos/<owner>__<repo>/tree.json, tools/repo-trees.mjs) when there is one: a
//      case-insensitive `readme` with a markdown / text extension (or none), the root first, then .github/ and docs/;
//   2. else GitHub's API, GET /repos/<owner>/<repo>/readme (its `path`);
//   3. else the common casings at raw.githubusercontent.com/<owner>/<repo>/HEAD/.
// The corpus keeps a repo's README as `README.md` whatever its name upstream, so every reader finds it there.
import { isSafeRelPath } from "./lib.mjs";
import { rawFileUrl } from "./repo-trees.mjs";

// markdown first, then plain text and the other text formats GitHub renders
const README_EXTS = ["md", "markdown", "mdown", "mkdn", "mkd", "mdx", "", "txt", "rst", "adoc", "asciidoc", "org"];
const README_FILE = new RegExp(`^readme(?:\\.(${README_EXTS.filter(Boolean).join("|")}))?$`, "i");
const README_DIRS = ["", ".github/", "docs/"];
/** What a repo without a tree and without an API answer is tried at, in this order. */
export const README_CASINGS = ["README.md", "readme.md", "Readme.md", "README.markdown", "README", "README.txt", "docs/README.md"];

/** The README of a tree's path list, or null: the root first, then .github/ and docs/; README.md before other casings and extensions. */
export function readmeInTree(paths) {
  for (const dir of README_DIRS) {
    const found = (paths || []).filter((p) => typeof p === "string" && p.startsWith(dir) && README_FILE.test(p.slice(dir.length)));
    if (!found.length) continue;
    const rank = (p) => {
      const ext = (/\.([^.]+)$/.exec(p.slice(dir.length))?.[1] || "").toLowerCase();
      return README_EXTS.indexOf(ext) * 2 + (p.slice(dir.length).startsWith("README") ? 0 : 1);
    };
    return found.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))[0];
  }
  return null;
}

/**
 * A README that is a git symlink (redux-toolkit's .github/README.md → ../packages/toolkit/README.md): raw.githubusercontent.com
 * serves the link's target path as the whole body. → the target's repo path, or null when `text` is a real file.
 */
export function symlinkTarget(path, text) {
  const t = String(text || "").trim();
  if (!t || t.length > 200 || /\s/.test(t) || !/\.[a-z]+$/i.test(t) || /^[a-z]+:/i.test(t) || t.startsWith("/")) return null;
  const parts = String(path).split("/").slice(0, -1);
  for (const seg of t.split("/")) {
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (seg && seg !== ".") parts.push(seg);
  }
  const target = parts.join("/");
  return target && target !== path && isSafeRelPath(target) ? target : null;
}

/**
 * GitHub's README endpoint over a tools/repo-trees.mjs githubClient → `(owner, repo) => { status, path? }`. A rate limit
 * or a network error answers `status: 0` (no answer: the finder goes on to the casings). Calls run one at a time, so the
 * client's ≤ 2 requests/s holds when a pool of probes asks at once.
 */
export function githubReadmeApi(gh) {
  let chain = Promise.resolve();
  return (owner, repo) => {
    const run = chain.then(() => readmeCall(gh, owner, repo));
    chain = run.catch(() => {});
    return run;
  };
}

async function readmeCall(gh, owner, repo) {
  try {
    const res = await gh.get(`/repos/${owner}/${repo}/readme`);
    if (res.status === 200) {
      const j = await res.json().catch(() => null);
      return typeof j?.path === "string" && isSafeRelPath(j.path) ? { status: 200, path: j.path } : { status: 0 };
    }
    await res.body?.cancel?.().catch(() => {});
    if ((res.status === 403 || res.status === 429) && gh.remaining === 0) return { status: 0, limited: true };
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}

/**
 * Where a repo's README is → `{ path, from }` (from: "tree" | "api" | "casing"; a casing hit also carries `res`, the answer
 * that found it), or `{ path: null, from, status?, unanswered? }`:
 *   tree — a cached tree (status "ok") answers for the repo at its commit, README or not, with no request;
 *   api  — `api(owner, repo)` (githubReadmeApi) answers 200 with the path, or 404 / 451 (no README, or no repo — the caller
 *          tells them apart); any other answer falls through to the casings;
 *   casing — `get(url)` (→ { status, text }) on README_CASINGS at HEAD, the first 200 with text; `unanswered` when a casing
 *          got no HTTP answer (a timeout, robots.txt, a stopped host) and none was found.
 */
export async function findReadme({ owner, repo, tree = null, api = null, get = null }) {
  if (tree?.status === "ok" && Array.isArray(tree.paths)) return { path: readmeInTree(tree.paths), from: "tree" };
  if (api) {
    const r = await api(owner, repo);
    if (r.status === 200 && r.path) return { path: r.path, from: "api" };
    if (r.status === 404 || r.status === 451) return { path: null, from: "api", status: r.status };
  }
  if (!get) return { path: null, from: "none" };
  let unanswered = false;
  for (const name of README_CASINGS) {
    const url = rawFileUrl({ owner, repo, ref: "HEAD", path: name });
    if (!url) break;
    const res = await get(url);
    if (res.status === 200 && String(res.text ?? res.body ?? "").trim()) return { path: name, from: "casing", res };
    if (!res.status || res.status === 429) unanswered = true;
  }
  return { path: null, from: "casing", ...(unanswered ? { unanswered: true } : {}) };
}
