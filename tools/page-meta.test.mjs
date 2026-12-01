#!/usr/bin/env bun
// Page metadata (brief 30): head parsing, the head-only stream reader, records and resume, targets, the report row and
// one host's crawl under the polite fetcher. No network: fixtures and fake `get`s.
import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetcher } from "./registry-urls.mjs";
import { politeFetcher } from "./probe.mjs";
import {
  HEAD_LIMIT,
  headLimit,
  parseHead,
  headEnd,
  readHead,
  charsetOf,
  recordOf,
  isFinal,
  openUrls,
  spread,
  pageTargets,
  hostRow,
  loadPageMeta,
  savePageMeta,
  metaGet,
  headGet,
  crawlHost,
} from "./page-meta.mjs";

const fixture = (name) => readFileSync(join(import.meta.dir, "fixtures", "page-meta", name), "utf8");

/** A body stream that hands out `chunks` (strings or byte arrays) and records whether it was cancelled. */
function stream(chunks) {
  const state = { pulled: 0, cancelled: false };
  const enc = new TextEncoder();
  const s = new ReadableStream({
    pull(ctrl) {
      if (state.pulled >= chunks.length) return ctrl.close();
      const c = chunks[state.pulled++];
      ctrl.enqueue(typeof c === "string" ? enc.encode(c) : c);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { s, state };
}

test("parseHead: attributes in any order, the first description wins, scripts and the body are never read", () => {
  const m = parseHead(fixture("attr-order.html"), "https://uiverse.example/alice/glow-switch");
  expect(m).toEqual({
    title: "Glowing switch | Example UI",
    description: "A switch with a glowing knob, made with CSS.",
    og_title: "Glowing switch by alice",
    og_description: "Glowing toggle in pure CSS. Tagged with: switch, glow.",
    image: "https://cdn.example.com/shots/glow.png",
    lang: "en-GB",
  });
});

test("parseHead: named and numeric entities, double-escaped text, twitter:image when there is no og:image", () => {
  const m = parseHead(fixture("entities.html"), "https://site.example/p/pricing");
  expect(m.title).toBe("Café & Bar — Landing / Hero");
  expect(m.description).toBe('Tom\'s "pricing" page & FAQ — 3 < 4');
  expect(m.og_title).toBe("Tom's pricing");
  expect(m.image).toBe("https://site.example/img/card.jpg?w=1200&h=630");
  expect(m.lang).toBe("fr");
  expect(m.og_description).toBeUndefined();
});

test("parseHead: a relative og:image is made absolute against the final url; comments and styles are not tags", () => {
  const m = parseHead(fixture("relative-image.html"), "https://gallery.example/examples/hero/");
  expect(m.image).toBe("https://gallery.example/examples/shots/hero.webp");
  expect(m.description).toBeUndefined();
  expect(m.title).toBe("Hero section");
  expect(m.lang).toBeUndefined();
});

test("parseHead: a page without <head> is read up to <body>; a protocol-relative image takes the page's scheme", () => {
  const m = parseHead(fixture("no-head.html"), "https://jp.example/x");
  expect(m).toEqual({
    title: "見出し · Headless page",
    description: "A page that never opens or closes its head.",
    image: "https://cdn.example.org/a.png",
    lang: "ja",
  });
  expect(headEnd("<html><meta name=a content=b>")).toBe(-1);
  expect(parseHead("", "https://x.example/")).toEqual({});
  expect(parseHead("<html><head><title>  </title><meta property='og:image' content='data:image/png;base64,AAA'></head>", "https://x.example/")).toEqual({});
});

test("parseHead: long texts are clipped", () => {
  const m = parseHead(`<head><title>${"t".repeat(400)}</title><meta name="description" content="${"word ".repeat(300)}"></head>`, "https://x.example/");
  expect(m.title.length).toBe(300);
  expect(m.title.endsWith("…")).toBe(true);
  expect(m.description.length).toBeLessThanOrEqual(600);
});

test("readHead: stops at </head> (split across chunks) and cancels the body", async () => {
  const { s, state } = stream(['<html><head><title>A</title><meta name="description" content="d"></he', "ad><body>", "x".repeat(1000), "never"]);
  const r = await readHead(s, { type: "text/html; charset=utf-8" });
  expect(r.cut).toBe(false);
  expect(state.pulled).toBeLessThan(4); // the stream may have pulled one chunk ahead, never the rest
  expect(state.cancelled).toBe(true);
  expect(parseHead(r.html, "https://x.example/")).toEqual({ title: "A", description: "d" });
});

test("readHead: a head longer than 64 KB is cut there; what came before the cut is kept, a cut script is dropped", async () => {
  const before = '<html lang="en"><head><meta property="og:title" content="Kept"><script>';
  const filler = "var a = 1;\n".repeat(Math.ceil(HEAD_LIMIT / 11) + 100);
  const after = '</script><meta name="description" content="Past the cut"></head><body>';
  const big = before + filler + after;
  const chunks = [];
  for (let i = 0; i < big.length; i += 8192) chunks.push(big.slice(i, i + 8192));
  const { s, state } = stream(chunks);
  const r = await readHead(s);
  expect(r.cut).toBe(true);
  expect(r.bytes).toBe(HEAD_LIMIT);
  expect(state.cancelled).toBe(true);
  expect(state.pulled).toBeLessThan(chunks.length);
  expect(parseHead(r.html, "https://x.example/")).toEqual({ og_title: "Kept", lang: "en" });
});

test("readHead / charsetOf: the header's charset, else <meta charset>, else utf-8", async () => {
  const latin = Uint8Array.from([...Buffer.from('<head><meta charset="iso-8859-1"><title>Caf'), 0xe9, ...Buffer.from("</title></head>")]);
  const r = await readHead(stream([latin]).s);
  expect(parseHead(r.html, "https://x.example/").title).toBe("Café");
  expect(charsetOf("text/html; charset=Shift_JIS")).toBe("shift_jis");
  expect(charsetOf("text/html", '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">')).toBe("windows-1252");
  expect(charsetOf("text/html; charset=nonsense")).toBe("utf-8");
});

test("recordOf / isFinal: what is stored per url, and what the next run reads again", () => {
  const at = "2026-10-13";
  const ok = recordOf("https://x.example/a", { status: 200, type: "text/html", finalUrl: "https://x.example/a/", text: "<head><title>A</title></head>" }, at);
  expect(ok).toEqual({ status: 200, at, final: "https://x.example/a/", title: "A" });
  expect(recordOf("https://x.example/a", { status: 200, type: "text/html", finalUrl: "https://x.example/a#top", meta: { title: "M" } }, at)).toEqual({ status: 200, at, title: "M" });
  expect(recordOf("https://x.example/b", { status: 404, type: "text/html", text: "<title>404</title>" }, at)).toEqual({ status: 404, at });
  expect(recordOf("https://x.example/c", { status: 200, type: "application/pdf" }, at)).toEqual({ status: 200, at, type: "application/pdf" });
  const wall = recordOf("https://x.example/d", { status: 200, type: "text/html", wall: true, text: "<title>Just a moment...</title>" }, at);
  expect(wall).toEqual({ status: 200, at, wall: true });
  const robots = recordOf("https://x.example/e", { status: 0, refused: "robots", error: "robots.txt disallows it" }, at);
  const timeout = recordOf("https://x.example/f", { status: 0, error: "timeout" }, at);
  expect(timeout).toEqual({ status: 0, at, error: "timeout" });
  expect([ok, robots, { status: 404 }, { status: 410 }, { status: 401 }, { status: 200, type: "image/png" }].every(isFinal)).toBe(true);
  expect(recordOf("https://x.example/g", { status: 202, type: "text/html", wall: true }, at)).toEqual({ status: 202, at, wall: true });
  expect([wall, timeout, { status: 202 }, { status: 403 }, { status: 429 }, { status: 503 }, { status: 0, refused: "disabled" }, undefined].some(isFinal)).toBe(false);
});

test("openUrls: no record or an open one; with --refresh-days also a final one older than that; spread() samples evenly", () => {
  const now = Date.parse("2026-10-13");
  const pages = {
    a: { status: 200, at: "2026-10-12" },
    b: { status: 404, at: "2026-09-01" },
    c: { status: 0, at: "2026-10-12", error: "timeout" },
    d: { status: 429, at: "2026-10-12" },
  };
  expect(openUrls(["a", "b", "c", "d", "e"], pages, { now })).toEqual(["c", "d", "e"]);
  expect(openUrls(["a", "b", "c", "d", "e"], pages, { now, refreshDays: 30 })).toEqual(["b", "c", "d", "e"]);
  const [gf, gf2, gf3, other] = ["https://fonts.google.com/specimen/A", "https://fonts.google.com/specimen/B", "https://fonts.google.com/specimen/C", "https://x.example/d"];
  const cut = {
    [gf]: { status: 200, at: "2026-10-12", cut: true, lang: "en" }, // the first runs' 64 KB cut, before HEAD_LIMITS
    [gf2]: { status: 200, at: "2026-10-12", cut: 64, title: "B" }, // cut, but its tags were found
    [gf3]: { status: 200, at: "2026-10-12", cut: 256 }, // already read at the host's limit
    [other]: { status: 200, at: "2026-10-12", cut: 64 }, // a host without a bigger limit: reading again finds nothing new
  };
  expect(openUrls([gf, gf2, gf3, other], cut, { now })).toEqual([]);
  expect(openUrls([gf, gf2, gf3, other], cut, { now, retryCut: true })).toEqual([gf]);
  expect(spread(["a", "b", "c", "d", "e", "f"], 3)).toEqual(["a", "c", "e"]);
  expect(spread(["a", "b"], 5)).toEqual(["a", "b"]);
});

test("pageTargets: url and no description, sitemap items first, github.com and disabled hosts out, a url once", () => {
  const hosts = new Map([["walled.example", { mode: "http", enabled: false, note: "owner decision" }]]);
  const items = [
    { id: "r/a", from: "registry", url: "https://www.lib.example/docs/a" },
    { id: "s/a", from: "sitemap", url: "https://lib.example/examples/a" },
    { id: "s/b", from: "sitemap", url: "https://lib.example/page#b" },
    { id: "s/c", from: "sitemap", url: "https://lib.example/page#c" },
    { id: "s/d", from: "sitemap", url: "https://lib.example/d", description: "has one" },
    { id: "s/e", from: "sitemap", url: "https://lib.example/e", description: "from its page", desc_from: "page" }, // still read on a refresh
    { id: "t/x", from: "repo-tree", url: "https://github.com/o/r/blob/sha/x.tsx" },
    { id: "w/x", from: "sitemap", url: "https://walled.example/x" },
    { id: "n/x", from: "registry" },
  ];
  const { byHost, skipped } = pageTargets(items, { hosts });
  expect([...byHost]).toEqual([["lib.example", ["https://lib.example/examples/a", "https://lib.example/page", "https://lib.example/e", "https://www.lib.example/docs/a"]]]);
  expect(skipped).toEqual({ described: 1, no_url: 1, github: 1, disabled: 1 });
  expect(pageTargets(items, { hosts, only: new Set(["other.example"]) }).byHost.size).toBe(0);
});

test("hostRow: answered, gone, other, open, distinct descriptions (the boilerplate signal), images", () => {
  const pages = {
    a: { status: 200, description: "Same line for every page" },
    b: { status: 200, og_description: "same line for every page", image: "https://i/b.png" },
    c: { status: 200, description: "Its own words", image: "https://i/c.png", cut: 64 },
    d: { status: 404 },
    e: { status: 0, error: "timeout" },
    f: { status: 200, wall: true },
    g: { status: 200 },
  };
  expect(hostRow("h", ["a", "b", "c", "d", "e", "f", "g", "z"], pages)).toEqual({
    host: "h", urls: 8, answered: 4, gone: 1, other: 2, open: 3, described: 3, distinct: 2, images: 2, cut: 1,
  });
});

test("savePageMeta / loadPageMeta: round trip; a broken file counts as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "page-meta-"));
  const file = join(dir, "x.example", "page-meta.json");
  const pages = { "https://x.example/b": { status: 404, at: "2026-10-13" }, "https://x.example/a": { status: 200, at: "2026-10-13", title: 'A "q"' } };
  savePageMeta("x.example", pages, { file });
  expect(loadPageMeta("x.example", { file })).toEqual(pages);
  expect(JSON.parse(readFileSync(file, "utf8")).host).toBe("x.example");
  writeFileSync(file, "{ broken");
  const warnings = [];
  expect(loadPageMeta("x.example", { file, warn: (m) => warnings.push(m) })).toEqual({});
  expect(warnings.length).toBe(1);
});

test("headGet: reads only the head of a page, all of robots.txt, nothing of a non-html body; a challenge is a wall", async () => {
  const bodies = [];
  const fake = (pages) => async (url) => {
    const p = pages[url];
    if (!p) throw new TypeError("network down");
    const { s, state } = stream(p.chunks || []);
    bodies.push([url, state]);
    return { status: p.status ?? 200, url: p.final || url, headers: new Headers({ "content-type": p.type ?? "text/html", ...p.headers }), body: s };
  };
  const fetchImpl = fake({
    "https://x.example/a": { chunks: ["<head><title>A</title></head><body>", "rest", "more", "end"] },
    "https://x.example/robots.txt": { type: "text/plain", chunks: ["User-agent: *\n", "Disallow: /private\n"] },
    "https://x.example/img": { type: "image/png", chunks: ["PNG"] },
    "https://x.example/cf": { status: 403, chunks: ["<html><head><title>Just a moment...</title></head>"] },
    "https://x.example/waf": { status: 202, headers: { "x-amzn-waf-action": "challenge" }, chunks: [""] },
    "https://x.example/cfm": { status: 403, headers: { "cf-mitigated": "challenge" }, chunks: ["<html>"] },
  });
  const a = await headGet("https://x.example/a", { via: null, fetchImpl });
  expect(a).toMatchObject({ status: 200, finalUrl: "https://x.example/a", text: "<head><title>A</title></head><body>" });
  expect(bodies.find(([u]) => u === "https://x.example/a")[1]).toMatchObject({ cancelled: true });
  expect(bodies.find(([u]) => u === "https://x.example/a")[1].pulled).toBeLessThan(3);
  expect((await headGet("https://x.example/robots.txt", { via: null, fetchImpl })).text).toBe("User-agent: *\nDisallow: /private\n");
  expect(await headGet("https://x.example/img", { via: null, fetchImpl })).toMatchObject({ status: 200, type: "image/png", text: "" });
  expect(bodies.find(([u]) => u === "https://x.example/img")[1]).toMatchObject({ cancelled: true });
  expect(await headGet("https://x.example/cf", { via: null, fetchImpl })).toMatchObject({ status: 403, wall: true });
  expect(await headGet("https://x.example/waf", { via: null, fetchImpl })).toMatchObject({ status: 202, wall: true });
  expect(await headGet("https://x.example/cfm", { via: null, fetchImpl })).toMatchObject({ status: 403, wall: true });
  expect(await headGet("https://x.example/down", { via: null, fetchImpl })).toMatchObject({ status: 0, error: "network down" });
  // the Scrapling backend (an enabled host) answers whole bodies: only the head is kept
  const via = { get: async () => ({ status: 200, content_type: "text/html", final_url: "https://x.example/s", body: Buffer.from("<head><title>S</title></head><body>big</body>") }) };
  expect(await headGet("https://x.example/s", { via })).toMatchObject({ status: 200, text: "<head><title>S</title></head>" });
  // a host in HEAD_LIMITS reads further before it gives up on </head>
  const css = `<head><style>${"a{}".repeat(30_000)}</style><title>Far</title></head>`;
  const far = async (limit) => headGet("https://x.example/far", { via: null, limit, fetchImpl: fake({ "https://x.example/far": { chunks: [css] } }) });
  expect(await far(HEAD_LIMIT)).toMatchObject({ cut: 64 });
  expect(parseHead((await far(256 * 1024)).text, "https://x.example/far")).toEqual({ title: "Far" });
  expect(headLimit("https://fonts.google.com/specimen/Inter")).toBe(256 * 1024);
  expect(headLimit("https://uiverse.io/a/b")).toBe(HEAD_LIMIT);
});

test("metaGet: the parsed head replaces its text (the polite fetcher keeps every answer); robots.txt keeps its text", async () => {
  const read = async (url) =>
    url.endsWith("/robots.txt") ? { status: 200, type: "text/plain", text: "User-agent: *" } : { status: 200, type: "text/html", finalUrl: url, text: "<head><title>T</title></head>" };
  expect(await metaGet("https://x.example/p", read)).toEqual({ status: 200, type: "text/html", finalUrl: "https://x.example/p", meta: { title: "T" } });
  expect((await metaGet("https://x.example/robots.txt", read)).text).toBe("User-agent: *");
});

/** One fake host behind the real politeFetcher + createFetcher (no waiting). */
function politeHost(pages, robots = "") {
  const log = [];
  const read = async (url) => {
    log.push(url);
    if (new URL(url).pathname === "/robots.txt") return { status: 200, type: "text/plain", text: robots };
    return pages[url] ?? { status: 404, type: "text/html", finalUrl: url, text: "" };
  };
  const get = politeFetcher((url) => metaGet(url, read), { hosts: new Map(), fetcher: createFetcher({ get: (url) => metaGet(url, read), wait: async () => {} }) });
  return { get, log };
}

test("crawlHost: records every url, obeys robots.txt, saves, and stops a host after 3× 429", async () => {
  const html = (t) => ({ status: 200, type: "text/html", text: `<head><title>${t}</title></head>` });
  const { get, log } = politeHost(
    {
      "https://h.example/a": html("A"),
      "https://h.example/c": { status: 429, type: "text/html", text: "" },
      "https://h.example/d": { status: 429, type: "text/html", text: "" },
      "https://h.example/e": { status: 429, type: "text/html", text: "" },
    },
    "User-agent: *\nDisallow: /private",
  );
  const pages = {};
  let saves = 0;
  const urls = ["https://h.example/a", "https://h.example/private/b", "https://h.example/gone", "https://h.example/c", "https://h.example/d", "https://h.example/e", "https://h.example/f"];
  const r = await crawlHost(urls, pages, { get, at: "2026-10-13", save: () => saves++ });
  expect(r.fetched).toBe(6);
  expect(r.stopped).toMatch(/host stopped \(3× 429 in a row\)/);
  expect(r.retry).toBe(false);
  expect(pages["https://h.example/a"]).toEqual({ status: 200, at: "2026-10-13", title: "A" });
  expect(pages["https://h.example/private/b"]).toEqual({ status: 0, at: "2026-10-13", refused: "robots" });
  expect(pages["https://h.example/gone"]).toEqual({ status: 404, at: "2026-10-13" });
  expect(pages["https://h.example/f"]).toBeUndefined();
  expect(log).not.toContain("https://h.example/private/b");
  expect(log).not.toContain("https://h.example/f");
  expect(saves).toBeGreaterThan(0);
  expect(openUrls(urls, pages)).toEqual(["https://h.example/c", "https://h.example/d", "https://h.example/e", "https://h.example/f"]);
});

test("crawlHost: a robots.txt read that timed out stops the host and asks for the retry pass; an HTTP error does not", async () => {
  const host = (robots) => {
    const read = (url) => metaGet(url, async (u) => (new URL(u).pathname === "/robots.txt" ? robots : { status: 200, type: "text/html", text: "" }));
    return politeFetcher(read, { hosts: new Map(), fetcher: createFetcher({ get: read, wait: async () => {} }) });
  };
  const timedOut = await crawlHost(["https://t.example/a"], {}, { get: host({ status: 0, type: "", error: "timeout" }), at: "2026-10-13" });
  expect(timedOut).toEqual({ fetched: 0, stopped: "robots.txt unreadable (timeout)", retry: true });
  const down = await crawlHost(["https://t.example/a"], {}, { get: host({ status: 522, type: "text/html" }), at: "2026-10-13" });
  expect(down).toEqual({ fetched: 0, stopped: "robots.txt unreadable (http 522)", retry: false });
});

test("crawlHost: a walled host (AWS WAF 202 challenges) is stopped after 8 walls", async () => {
  const get = async () => ({ status: 202, type: "text/html", wall: true });
  const pages = {};
  const r = await crawlHost(Array.from({ length: 30 }, (_, i) => `https://waf.example/${i}`), pages, { get, at: "2026-10-13" });
  expect(r).toEqual({ fetched: 8, stopped: "8 unusable answers in a row (last: bot wall)" });
});

test("crawlHost: a host that answers nothing usable 8 times in a row is stopped for the run", async () => {
  const get = async (url) => ({ status: 0, error: "timeout", url });
  const pages = {};
  const urls = Array.from({ length: 20 }, (_, i) => `https://slow.example/${i}`);
  const r = await crawlHost(urls, pages, { get, at: "2026-10-13" });
  expect(r).toEqual({ fetched: 8, stopped: "8 unusable answers in a row (last: timeout)" });
  expect(Object.keys(pages).length).toBe(8);
});
