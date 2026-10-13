#!/usr/bin/env bun
// A repo's README whatever its file name (brief 27, tools/readme.mjs), as the probe and the sweep use it, and
// the symlinked README. No network: every request goes to a fake `get` or a fake GitHub client.
import { test, expect } from "bun:test";
import { createFetcher } from "./registry-urls.mjs";
import { readmeInTree, findReadme, githubReadmeApi, symlinkTarget, README_CASINGS } from "./readme.mjs";
import { probeItem, probeFetcher } from "./probe.mjs";
import { sweepFetcher, verdict } from "./prune.mjs";

const RAW = "https://raw.githubusercontent.com/o/r/HEAD";
const noWait = async () => {};
const text = (t) => ({ status: 200, ok: true, type: "text/plain", text: t });
const missing = { status: 404, ok: false, type: "text/plain", text: "" };

test("readmeInTree: the root first (any casing, markdown before text), then .github/ and docs/; nested READMEs are not the repo's", () => {
  expect(readmeInTree(["src/a.ts", "readme.md", "docs/README.md"])).toBe("readme.md");
  expect(readmeInTree(["Readme.md"])).toBe("Readme.md");
  expect(readmeInTree(["README.markdown", "README.txt"])).toBe("README.markdown");
  expect(readmeInTree(["README", "README.rst"])).toBe("README");
  expect(readmeInTree(["README.rst", "readme.txt"])).toBe("readme.txt");
  expect(readmeInTree(["README.md", "readme.md"])).toBe("README.md");
  expect(readmeInTree(["packages/core/README.md", ".github/README.md", "docs/README.md"])).toBe(".github/README.md");
  expect(readmeInTree(["packages/core/README.md", "docs/readme.md"])).toBe("docs/readme.md");
  expect(readmeInTree(["packages/core/README.md", "README.png", "readme-assets/x.md", "READMEs.md"])).toBe(null);
  expect(readmeInTree(null)).toBe(null);
});

test("findReadme: a cached tree answers without a request; then the API; then the casings at HEAD", async () => {
  const log = [];
  const get = async (url) => {
    log.push(url);
    return url === `${RAW}/Readme.md` ? text("# R") : missing;
  };
  const calls = [];
  const api = (answer) => async (owner, repo) => (calls.push(`${owner}/${repo}`), answer);
  // tree: the answer, README or none, and nothing is fetched
  expect(await findReadme({ owner: "o", repo: "r", tree: { status: "ok", paths: ["readme.md"] }, api: api({ status: 200, path: "X.md" }), get })).toEqual({ path: "readme.md", from: "tree" });
  expect(await findReadme({ owner: "o", repo: "r", tree: { status: "ok", paths: ["src/x.ts"] }, get })).toEqual({ path: null, from: "tree" });
  expect(log).toEqual([]);
  expect(calls).toEqual([]);
  // a tree that is not "ok" (archived, truncated) does not answer: the API does
  expect(await findReadme({ owner: "o", repo: "r", tree: { status: "truncated" }, api: api({ status: 200, path: "docs/README.md" }), get })).toEqual({ path: "docs/README.md", from: "api" });
  // the API's 404 / 451 is final (no README, or no repo: the caller tells them apart)
  expect(await findReadme({ owner: "o", repo: "r", api: api({ status: 404 }), get })).toEqual({ path: null, from: "api", status: 404 });
  expect(await findReadme({ owner: "o", repo: "r", api: api({ status: 451 }), get })).toMatchObject({ path: null, status: 451 });
  expect(log).toEqual([]);
  // no answer from the API (rate limit, network): the casings, in order, the first that answers with text
  const found = await findReadme({ owner: "o", repo: "r", api: api({ status: 0 }), get });
  expect(found).toMatchObject({ path: "Readme.md", from: "casing" });
  expect(found.res.text).toBe("# R");
  expect(log).toEqual([`${RAW}/README.md`, `${RAW}/readme.md`, `${RAW}/Readme.md`]);
  // none found; a casing without an answer says so
  const quiet = async (url) => (url.endsWith("/README") ? { status: 0, error: "timeout" } : missing);
  expect(await findReadme({ owner: "o", repo: "r", get: quiet })).toEqual({ path: null, from: "casing", unanswered: true });
  expect(await findReadme({ owner: "o", repo: "r", get: async () => missing })).toEqual({ path: null, from: "casing" });
  expect(README_CASINGS).toContain("docs/README.md");
});

test("githubReadmeApi: one call at a time, the path of a 200, a status otherwise, a rate limit as no answer", async () => {
  let inFlight = 0;
  let most = 0;
  const answers = {
    "/repos/a/r/readme": { status: 200, body: { path: "readme.md" } },
    "/repos/b/r/readme": { status: 404 },
    "/repos/c/r/readme": { status: 451 },
    "/repos/d/r/readme": { status: 403 },
    "/repos/e/r/readme": { status: 200, body: { path: "../etc/passwd" } },
  };
  const gh = {
    remaining: 10,
    async get(path) {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const a = answers[path];
      return { status: a.status, json: async () => a.body, body: null };
    },
  };
  const api = githubReadmeApi(gh);
  const got = await Promise.all(["a", "b", "c", "d", "e"].map((o) => api(o, "r")));
  expect(most).toBe(1);
  expect(got).toEqual([{ status: 200, path: "readme.md" }, { status: 404 }, { status: 451 }, { status: 403 }, { status: 0 }]);
  gh.remaining = 0;
  expect(await api("d", "r")).toEqual({ status: 0, limited: true });
});

test("probe: a repo's README endpoint is the file its tree names, read at HEAD", async () => {
  const seen = [];
  const read = async (url) => {
    seen.push(url);
    if (url.endsWith("/robots.txt")) return { url, status: 404, type: "text/html", body: "" };
    if (url === `${RAW}/docs/README.md`) return { url, status: 200, type: "text/plain", head: "# Docs", body: "# Docs" };
    if (url === `${RAW}/.github/README.md`) return { url, status: 200, type: "text/plain", head: "../pkg/README.md", body: "../pkg/README.md" };
    if (url === `${RAW}/pkg/README.md`) return { url, status: 200, type: "text/plain", head: "# Pkg", body: "# Pkg" };
    return { url, status: 404, type: "text/plain", head: "", body: "" };
  };
  const once = async (url) => {
    const r = await read(url);
    return { ...r, text: r.body || "" };
  };
  const fetchUrl = probeFetcher({ hosts: new Map(), fetcher: createFetcher({ get: once, wait: noWait }) });
  const repo = { url: "https://github.com/o/r", kind: "repo" };
  const p = await probeItem(repo, fetchUrl, { tree: { status: "ok", paths: ["docs/README.md", "src/index.ts"] } });
  expect(p.readme).toMatchObject({ url: `${RAW}/docs/README.md`, status: 200 });
  expect(seen).not.toContain(`${RAW}/README.md`);
  // a README that is a git symlink: the endpoint is its target
  const linked = await probeItem(repo, fetchUrl, { tree: { status: "ok", paths: [".github/README.md"] } });
  expect(linked.readme).toMatchObject({ url: `${RAW}/pkg/README.md`, status: 200 });
  // no tree, no API: the casings; none answers → no readme endpoint, and README.md is not asked twice
  seen.length = 0;
  const none = "https://raw.githubusercontent.com/o/none/HEAD";
  const q = await probeItem({ url: "https://github.com/o/none", kind: "repo" }, fetchUrl, { tree: null });
  expect(q.readme).toBeUndefined();
  expect(seen.filter((u) => u.startsWith(none) && !u.endsWith("SKILL.md") && !u.endsWith("registry.json"))).toEqual(README_CASINGS.map((f) => `${none}/${f}`));
});

test("prune: a live repo whose README is readme.md is readable; one with no README is no-endpoint; 404 / 451 is repo-gone", async () => {
  const web = (pages) => {
    const get = async (url) => (url.endsWith("/robots.txt") ? { status: 404, type: "text/html", text: "" } : pages[url] ?? missing);
    return { hosts: new Map(), get: sweepFetcher({ hosts: new Map(), fetcher: createFetcher({ get, wait: noWait }) }), treeOf: () => null };
  };
  const repo = (owner) => ({ id: owner, url: `https://github.com/${owner}/r`, domain: "github.com", kind: "repo" });
  const raw = (owner, f) => `https://raw.githubusercontent.com/${owner}/r/HEAD/${f}`;
  const home = (owner, status) => ({ [`https://github.com/${owner}/r`]: { status, ok: status === 200, type: "text/html", text: "" } });
  expect(await verdict(repo("a"), web({ [raw("a", "readme.md")]: text("# lower case"), ...home("a", 200) }))).toEqual({ reachable: true, how: "repo:readme.md" });
  expect(await verdict(repo("b"), web(home("b", 200)))).toMatchObject({ reachable: false, reason: "no-endpoint" });
  expect(await verdict(repo("c"), web(home("c", 404)))).toMatchObject({ reachable: false, reason: "repo-gone" });
  expect(await verdict(repo("d"), web(home("d", 451)))).toMatchObject({ reachable: false, reason: "repo-gone" });
  // the cached tree names the README: one read, no casings
  const log = [];
  const deps = web({ [raw("e", "docs/README.md")]: text("# in docs") });
  const get = deps.get;
  deps.get = async (url) => (log.push(url), get(url));
  deps.treeOf = () => ({ status: "ok", paths: ["docs/README.md"] });
  expect(await verdict(repo("e"), deps)).toEqual({ reachable: true, how: "repo:docs/README.md" });
  expect(log).toEqual([raw("e", "SKILL.md"), raw("e", "docs/README.md")]);
  // the API said "no README": no casings, and the repo page decides gone or not
  const viaApi = { ...web(home("f", 200)), api: async () => ({ status: 404 }) };
  expect(await verdict(repo("f"), viaApi)).toMatchObject({ reachable: false, reason: "no-endpoint" });
});

test("symlinkTarget: a README that is a git symlink names its target; a real file does not", () => {
  expect(symlinkTarget(".github/README.md", "../packages/toolkit/README.md")).toBe("packages/toolkit/README.md");
  expect(symlinkTarget("README.md", "docs/README.md\n")).toBe("docs/README.md");
  expect(symlinkTarget("README.md", "# Title\n\nText.")).toBe(null);
  expect(symlinkTarget("README.md", "../../etc/passwd.md")).toBe(null);
  expect(symlinkTarget("README.md", "https://example.com/x.md")).toBe(null);
  expect(symlinkTarget("README.md", "README.md")).toBe(null);
});
