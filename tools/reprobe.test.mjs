#!/usr/bin/env bun
// The 6.7 re-probe (brief 26): the polite fetch tools/probe.mjs and tools/prune.mjs share, the probe merge that keeps
// previews and unanswered records, the sweep's verdicts under it, and the marked-vs-effective unreadable report.
// No network: every request goes to a fake `get`.
import { test, expect } from "bun:test";
import { createFetcher } from "./registry-urls.mjs";
import { politeFetcher, probeItem, probeFetcher, mergeProbe } from "./probe.mjs";
import { sweepFetcher, verdict, reachReport } from "./prune.mjs";

const HOSTS = new Map([["walled.example", { mode: "http", enabled: false, note: "owner decision" }]]);
const noWait = async () => {};

/** A fake site: `pages` maps url → answer; robots.txt per origin from `robots`; every request is logged. */
function fakeWeb(pages = {}, robots = {}) {
  const log = [];
  const get = async (url) => {
    log.push(url);
    const u = new URL(url);
    if (u.pathname === "/robots.txt") {
      const r = robots[u.origin];
      if (r && typeof r === "object") return r;
      return r === undefined ? { status: 404, type: "text/html", text: "" } : { status: 200, type: "text/plain", text: r };
    }
    return pages[url] ?? { status: 404, type: "text/html", text: "", ok: false };
  };
  return { get, log, fetcher: (opts = {}) => createFetcher({ get, wait: noWait, ...opts }) };
}

test("politeFetcher: a disabled host (or a redirect onto one) is never read, robots.txt is obeyed, a url is fetched once", async () => {
  const web = fakeWeb(
    {
      "https://ok.example/llms.txt": { status: 200, type: "text/plain", text: "# ok" },
      "https://ok.example/moved": { status: 200, type: "text/html", text: "", finalUrl: "https://www.walled.example/x" },
    },
    { "https://ok.example": "User-agent: *\nDisallow: /private" },
  );
  const get = politeFetcher(web.get, { hosts: HOSTS, fetcher: web.fetcher() });
  const off = await get("https://walled.example/llms.txt");
  expect(off).toMatchObject({ status: 0, refused: "disabled" });
  expect(await get("https://shop.walled.example/")).toMatchObject({ refused: "disabled" });
  expect(await get("https://ok.example/private/llms.txt")).toMatchObject({ status: 0, refused: "robots" });
  expect((await get("https://ok.example/llms.txt")).status).toBe(200);
  await get("https://ok.example/llms.txt");
  expect(await get("https://ok.example/moved")).toMatchObject({ status: 0, refused: "disabled" });
  // nothing on the disabled host, robots.txt once, the allowed url once
  expect(web.log.filter((u) => u.includes("walled.example") && !u.startsWith("https://ok."))).toEqual([]);
  expect(web.log).toEqual(["https://ok.example/robots.txt", "https://ok.example/llms.txt", "https://ok.example/moved"]);
});

test("politeFetcher: a host stops after 3× 403, and an unreadable robots.txt stops it before any page", async () => {
  const wall = { status: 403, type: "text/html", text: "", ok: false };
  const web = fakeWeb(
    { "https://w.example/a": wall, "https://w.example/b": wall, "https://w.example/c": wall },
    { "https://down.example": { status: 0, error: "timeout" }, "https://cf.example": { status: 403, type: "text/html", text: "" }, "https://err.example": { status: 503, type: "text/html", text: "" } },
  );
  const get = politeFetcher(web.get, { hosts: new Map(), fetcher: web.fetcher() });
  for (const p of ["a", "b", "c"]) expect((await get(`https://w.example/${p}`)).status).toBe(403);
  expect(await get("https://w.example/d")).toMatchObject({ status: 0, stopped: 403 });
  expect(await get("https://down.example/")).toMatchObject({ status: 0, stopped: 0 });
  expect(await get("https://cf.example/")).toMatchObject({ status: 0, stopped: 403 });
  expect(await get("https://err.example/")).toMatchObject({ status: 0, stopped: 503 });
  expect(web.log.filter((u) => /down|cf\.|err\./.test(u))).toEqual(["https://down.example/robots.txt", "https://cf.example/robots.txt", "https://err.example/robots.txt"]);
});

test("probe: a re-probe keeps the preview, a disabled host or an unanswered probe keeps the old record", async () => {
  const old = { llms: { url: "https://a.example/llms.txt", status: 200, bytes: 10 }, preview: { url: "https://a.example/og.png", type: "image/png", from: "crawl" } };
  const fresh = { sitemap: { url: "https://a.example/sitemap.xml", status: 200, bytes: 99 } };
  Object.defineProperty(fresh, "answered", { value: true });
  expect(mergeProbe(old, fresh)).toEqual({ record: { sitemap: fresh.sitemap, preview: old.preview }, kept: null, endpoints: [] });
  expect(mergeProbe(undefined, fresh).record).toEqual({ sitemap: fresh.sitemap });
  const silent = {};
  Object.defineProperty(silent, "answered", { value: false });
  expect(mergeProbe(old, silent)).toEqual({ record: old, kept: "no answer", endpoints: [] });
  expect(mergeProbe(undefined, silent)).toEqual({ record: {}, kept: null, endpoints: [] });
  expect(mergeProbe(old, null, { disabled: true })).toEqual({ record: old, kept: "disabled", endpoints: [] });
  expect(mergeProbe(undefined, null, { disabled: true })).toEqual({ record: null, kept: "disabled", endpoints: [] });
  // llms.txt timed out (or robots.txt refused it) this time: the old llms record stays, a 404 answer does drop one
  const partly = { sitemap: fresh.sitemap };
  Object.defineProperty(partly, "answered", { value: true });
  Object.defineProperty(partly, "unanswered", { value: ["llms", "llms_full", "registry"] });
  expect(mergeProbe({ ...old, registry: { url: "x" }, skill_index: { url: "y" } }, partly)).toEqual({
    record: { sitemap: fresh.sitemap, llms: old.llms, registry: { url: "x" }, preview: old.preview },
    kept: null,
    endpoints: ["llms", "registry"],
  });
});

test("probe: endpoints come through the polite fetch; a host that never answers is reported as such", async () => {
  const read = async (url) => {
    if (url.endsWith("/robots.txt")) return { url, status: 200, type: "text/plain", body: url.includes("b.example") ? "User-agent: *\nDisallow: /" : "" };
    if (url === "https://a.example/llms.txt") return { url, status: 200, type: "text/plain", head: "# A\n- [x](/x)", body: "# A\n- [x](/x)" };
    if (url.startsWith("https://c.example")) return { url, status: 0, error: "timeout" };
    return { url, status: 404, type: "text/html", head: "", body: "" };
  };
  const fetchUrl = probeFetcher({ hosts: new Map(), fetcher: createFetcher({ get: async (url) => ({ ...(await read(url)), text: (await read(url)).body || "" }), wait: noWait }) });
  const a = await probeItem({ url: "https://a.example", kind: "site" }, fetchUrl);
  expect(a.llms).toMatchObject({ url: "https://a.example/llms.txt", title: "A", links: 1 });
  expect(a.answered).toBe(true);
  expect(a.unanswered).toEqual([]);
  expect(Object.keys(a)).not.toContain("answered");
  const b = await probeItem({ url: "https://b.example", kind: "site" }, fetchUrl); // robots.txt disallows everything
  expect(b.answered).toBe(false);
  expect(b.unanswered).toContain("registry");
  const c = await probeItem({ url: "https://c.example", kind: "site" }, fetchUrl); // robots.txt times out → host stopped
  expect(c.answered).toBe(false);
});

test("probe: falls back through itemBaseCandidates and discovers sub-path registries (e.g. coss.com/ui)", async () => {
  const regJson = JSON.stringify({
    items: [
      { name: "index", type: "registry:style", files: [] },
      { name: "accordion", type: "registry:ui", files: [{ path: "accordion.tsx" }] },
    ],
  });
  const itemJson = JSON.stringify({ name: "accordion", files: [{ path: "accordion.tsx", content: "export {}" }] });
  const pages = {
    // ui.shadcn.com style: /r/index.json exists, /r/accordion.json is 404, /r/styles/new-york-v4/accordion.json is 200
    "https://sh.example/r/index.json": { status: 200, type: "application/json", head: regJson.slice(0, 300), body: regJson },
    "https://sh.example/r/styles/new-york-v4/accordion.json": { status: 200, type: "application/json", head: itemJson.slice(0, 300), body: itemJson },
    // coss.com/ui style: sub-path registry at /ui/r/registry.json + item at /ui/r/accordion.json
    "https://coss.example/ui/r/registry.json": { status: 200, type: "application/json", head: regJson.slice(0, 300), body: regJson },
    "https://coss.example/ui/r/accordion.json": { status: 200, type: "application/json", head: itemJson.slice(0, 300), body: itemJson },
  };
  const read = async (url) => {
    if (url.endsWith("/robots.txt")) return { url, status: 404, type: "text/html", head: "", body: "" };
    const hit = pages[url];
    return hit ? { url, ...hit } : { url, status: 404, type: "text/html", head: "", body: "" };
  };
  const fetchUrl = probeFetcher({
    hosts: new Map(),
    fetcher: createFetcher({ get: async (url) => { const r = await read(url); return { ...r, text: r.body || "" }; }, wait: noWait }),
  });

  const sh = await probeItem({ url: "https://sh.example", kind: "site" }, fetchUrl);
  expect(sh.registry_index).toMatchObject({
    url: "https://sh.example/r/index.json",
    first: "accordion",
    item_status: 200,
    item_base: "https://sh.example/r/styles/new-york-v4",
  });

  const coss = await probeItem({ url: "https://coss.example/ui", kind: "page" }, fetchUrl);
  expect(coss.registry).toMatchObject({
    url: "https://coss.example/ui/r/registry.json",
    first: "accordion",
    item_status: 200,
    item_base: "https://coss.example/ui/r",
  });
});

test("prune verdicts under the polite fetch: disabled host walled unfetched, robots-refused home is not dead, stopped host walled, timeout dead", async () => {
  const entry = (domain, extra = {}) => ({ id: domain, url: `https://${domain}`, domain, kind: "site", categories: [], ...extra });
  const web = fakeWeb(
    {
      "https://good.example/llms.txt": { status: 200, ok: true, type: "text/plain", text: "# Good docs" },
      "https://quiet.example/": { status: 200, ok: true, type: "text/html", text: "" },
      "https://cf.example/llms.txt": { status: 403, ok: false, type: "text/html", text: "", challenge: true },
      "https://cf.example/llms-full.txt": { status: 403, ok: false, type: "text/html", text: "" },
      "https://cf.example/": { status: 403, ok: false, type: "text/html", text: "" },
    },
    { "https://closed.example": "User-agent: *\nDisallow: /", "https://gone.example": { status: 0, error: "timeout" } },
  );
  const deps = { hosts: HOSTS, get: sweepFetcher({ hosts: HOSTS, fetcher: web.fetcher() }) };
  expect(await verdict(entry("good.example"), deps)).toMatchObject({ reachable: true, how: "llms.txt" });
  expect(await verdict(entry("quiet.example"), deps)).toMatchObject({ reachable: false, reason: "no-endpoint" });
  expect(await verdict(entry("closed.example"), deps)).toMatchObject({ reachable: false, reason: "no-endpoint" });
  expect(await verdict(entry("cf.example"), deps)).toMatchObject({ reachable: false, reason: "bot-walled" });
  expect(await verdict(entry("gone.example"), deps)).toMatchObject({ reachable: false, reason: "dead" });
  const off = await verdict(entry("walled.example"), deps);
  expect(off).toMatchObject({ reachable: false, reason: "bot-walled" });
  expect(off.detail).toContain("not fetched");
  expect(web.log.some((u) => u.includes("walled.example"))).toBe(false);
  // never fetched, so never re-checked: a previous mark stands
  const marked = await verdict(entry("walled.example", { reach: { ok: true, how: "llms.txt" } }), deps);
  expect(marked).toMatchObject({ reachable: true, how: "llms.txt", kept: true });
  expect(marked.detail).toContain("host disabled");
  expect(web.log.filter((u) => u.startsWith("https://closed.example"))).toEqual(["https://closed.example/robots.txt"]);
});

test("prune: an entry robots.txt keeps the sweep from is not re-checked — its previous mark stands", async () => {
  const web = fakeWeb(
    { "https://reg.example/llms.txt": { status: 404, ok: false, type: "text/html", text: "" }, "https://reg.example/": { status: 200, ok: true, type: "text/html", text: "" } },
    { "https://reg.example": "User-agent: *\nDisallow: /r/" },
  );
  const deps = { hosts: new Map(), get: sweepFetcher({ hosts: new Map(), fetcher: web.fetcher() }) };
  const it = {
    id: "reg-example",
    url: "https://reg.example",
    domain: "reg.example",
    kind: "site",
    probe: { registry: { url: "https://reg.example/r/registry.json", items: 3 } },
    reach: { ok: true, how: "registry item", checked_at: "2026-09-23T18:48:28.971Z" },
  };
  const v = await verdict(it, deps);
  expect(v).toMatchObject({ reachable: true, how: "registry item", kept: true });
  expect(v.detail).toContain("robots.txt disallows https://reg.example/r/registry.json");
  expect(web.log).not.toContain("https://reg.example/r/registry.json");
  // without a previous mark the sweep's own answer stands
  expect(await verdict({ ...it, reach: undefined }, deps)).toMatchObject({ reachable: false, reason: "no-endpoint" });
});

test("prune: a check without an answer on a host that answers keeps the previous mark; a host that never answers is dead", async () => {
  const web = fakeWeb({
    "https://raw.githubusercontent.com/o/r/HEAD/SKILL.md": { status: 404, ok: false, type: "text/plain", text: "" },
    "https://raw.githubusercontent.com/o/r/HEAD/README.md": { status: 0, ok: false, error: "timeout" },
    "https://github.com/o/r": { status: 200, ok: true, type: "text/html", text: "" },
  });
  const deps = { hosts: new Map(), get: sweepFetcher({ hosts: new Map(), fetcher: web.fetcher() }) };
  const repo = { id: "o-r", url: "https://github.com/o/r", domain: "github.com", kind: "repo", reach: { ok: true, how: "repo:README.md" } };
  const v = await verdict(repo, deps);
  expect(v).toMatchObject({ reachable: true, how: "repo:README.md", kept: true });
  expect(v.detail).toContain("no answer from https://raw.githubusercontent.com/o/r/HEAD/README.md");
  // the repo page answers: the repo exists, so no README is no-endpoint, not repo-gone (brief 27)
  expect(await verdict({ ...repo, reach: undefined }, deps)).toMatchObject({ reachable: false, reason: "no-endpoint" });
  const gone = fakeWeb({}, { "https://gone.example": { status: 0, error: "timeout" } });
  const site = { id: "gone", url: "https://gone.example", domain: "gone.example", kind: "site", reach: { ok: true, how: "llms.txt" } };
  expect(await verdict(site, { hosts: new Map(), get: sweepFetcher({ hosts: new Map(), fetcher: gone.fetcher() }) })).toMatchObject({ reachable: false, reason: "dead" });
});

test("reachReport: marked by reason; effective leaves out entries with mapped items or a corpus copy", () => {
  const e = (id, reason, extra = {}) => ({ id, kind: "site", origin: "x-community", ...(reason ? { reach: { ok: false, reason } } : { reach: { ok: true } }), ...extra });
  const entries = [
    e("a", "no-endpoint", { type: "gallery" }),
    e("b", "no-endpoint", { origin: "curated" }),
    e("c", "dead", { kind: "page" }),
    e("d", "bot-walled"),
    e("e", null),
    { id: "f", kind: "site", origin: "curated" },
  ];
  const r = reachReport(entries, { items: (id) => (id === "b" ? 12 : 0), local: (x) => (x.id === "d" ? "llms.txt" : null) });
  expect(r).toMatchObject({ entries: 6, unreadable: 4, viaItems: 1, viaCorpus: 1, effective: 2 });
  expect(r.marked).toEqual({ "no-endpoint": 2, dead: 1, "bot-walled": 1 });
  expect(r.by).toEqual({
    reason: { "no-endpoint": 1, dead: 1 },
    origin: { "x-community": 2 },
    kind: { site: 1, page: 1 },
    type: { gallery: 1, "(no record type)": 1 },
  });
  expect(r.list.map((x) => x.id)).toEqual(["a", "c"]);
});
