#!/usr/bin/env bun
// Offline unit tests for tools/prune.mjs (robots.txt 5xx vs homepage liveness, 429 security checkpoints)
// and tools/fetch.mjs (JSON validation before writing registry payloads to corpus).
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetcher } from "./registry-urls.mjs";
import { sweepFetcher, verdict, isBotChallenge } from "./prune.mjs";
import { validateJsonPayload, download } from "./fetch.mjs";

const noWait = async () => {};
const entry = (domain, extra = {}) => ({ id: domain.replace(/\./g, "-"), url: `https://${domain}`, domain, kind: "site", categories: [], ...extra });

function fakeSite(pages = {}, robots = {}) {
  const log = [];
  const get = async (url) => {
    log.push(url);
    const u = new URL(url);
    if (u.pathname === "/robots.txt") {
      const r = robots[u.origin];
      if (r && typeof r === "object") return r;
      return r === undefined ? { status: 404, ok: false, type: "text/html", text: "" } : { status: 200, ok: true, type: "text/plain", text: r };
    }
    return pages[url] ?? { status: 404, ok: false, type: "text/html", text: "" };
  };
  return { get, log, fetcher: () => createFetcher({ get, wait: noWait }) };
}

test("prune: robots.txt HTTP 500 on a live site (vaul/sonner) is NOT dead; genuinely 500 homepage stays dead", async () => {
  const web = fakeSite(
    {
      "https://vaul.example/": { status: 200, ok: true, type: "text/html", text: "<html><body>Live</body></html>" },
      "https://broken.example/": { status: 500, ok: false, type: "text/html", text: "Internal Server Error" },
    },
    {
      "https://vaul.example": { status: 500, ok: false, type: "text/html", text: "Internal Server Error" },
      "https://broken.example": { status: 500, ok: false, type: "text/html", text: "Internal Server Error" },
    },
  );
  const get = sweepFetcher({ get: web.get, hosts: new Map(), wait: noWait });

  // Live homepage: NOT dead, and does not crawl /llms.txt after /robots.txt failed
  const live = await verdict(entry("vaul.example"), { get, hosts: new Map() });
  expect(live).toMatchObject({ reachable: false, reason: "no-endpoint" });
  expect(live.detail).toContain("home -> 200");
  expect(web.log.filter((u) => u.startsWith("https://vaul.example"))).toEqual([
    "https://vaul.example/robots.txt",
    "https://vaul.example/",
  ]);

  // Stale "dead" mark is replaced once homepage proves live
  const staleDead = await verdict(entry("vaul.example", { reach: { ok: false, reason: "dead" } }), { get, hosts: new Map() });
  expect(staleDead).toMatchObject({ reachable: false, reason: "no-endpoint" });
  expect(staleDead.kept).toBeUndefined();

  // Genuinely dead homepage (both /robots.txt and / return 500) is still "dead"
  const broken = await verdict(entry("broken.example"), { get, hosts: new Map() });
  expect(broken).toMatchObject({ reachable: false, reason: "dead" });
  expect(broken.detail).toContain("home -> 500");

  // Even when only an opaque fetcher is passed (no checkHome fallback), robots.txt 500 never forges "dead"
  const opaqueWeb = fakeSite({}, { "https://opaque.example": { status: 500, ok: false, type: "text/html", text: "" } });
  const opaqueGet = sweepFetcher({ hosts: new Map(), fetcher: opaqueWeb.fetcher() });
  const opaqueRes = await verdict(entry("opaque.example"), { get: opaqueGet, hosts: new Map() });
  expect(opaqueRes).toMatchObject({ reachable: false, reason: "no-endpoint" });
});

test("prune: HTTP 429 Vercel Security Checkpoint and WAF HTML challenges classify as bot-walled", async () => {
  const vercel429 = {
    status: 429,
    ok: false,
    type: "text/html; charset=utf-8",
    text: "<!DOCTYPE html><html><head><title>Vercel Security Checkpoint</title></head><body>We're verifying your browser</body></html>",
  };
  const cf429 = {
    status: 429,
    ok: false,
    type: "text/html",
    text: "<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>",
  };
  const plainRateLimit = {
    status: 429,
    ok: false,
    type: "application/json",
    text: '{"error":"too many requests"}',
  };

  expect(isBotChallenge(vercel429)).toBe(true);
  expect(isBotChallenge(cf429)).toBe(true);
  expect(isBotChallenge(plainRateLimit)).toBe(false);
  expect(isBotChallenge({ status: 200, ok: true, type: "text/html", text: "<html><body>Normal page</body></html>" })).toBe(false);

  // Case 1: /robots.txt itself serves HTTP 429 Vercel Security Checkpoint (stops host immediately)
  const w1 = fakeSite({}, { "https://sona.example": vercel429 });
  const g1 = sweepFetcher({ get: w1.get, hosts: new Map(), wait: noWait });
  const r1 = await verdict(entry("sona.example"), { get: g1, hosts: new Map() });
  expect(r1).toMatchObject({ reachable: false, reason: "bot-walled" });
  // Overrides a previously mislabeled no-endpoint mark
  const r1Fixed = await verdict(entry("sona.example", { reach: { ok: false, reason: "no-endpoint" } }), { get: g1, hosts: new Map() });
  expect(r1Fixed).toMatchObject({ reachable: false, reason: "bot-walled" });
  expect(r1Fixed.kept).toBeUndefined();

  // Case 2: /robots.txt is 404, /llms.txt + / serve HTTP 429 Vercel Security Checkpoint
  const w2 = fakeSite({
    "https://typeui.example/llms.txt": vercel429,
    "https://typeui.example/llms-full.txt": vercel429,
    "https://typeui.example/": vercel429,
  });
  const g2 = sweepFetcher({ get: w2.get, hosts: new Map(), wait: noWait });
  expect(await verdict(entry("typeui.example"), { get: g2, hosts: new Map() })).toMatchObject({
    reachable: false,
    reason: "bot-walled",
  });

  // Case 3: single plain non-HTML 429 rate limit on a previously reachable site keeps previous mark
  const w3 = fakeSite({
    "https://rate.example/llms.txt": plainRateLimit,
    "https://rate.example/llms-full.txt": { status: 404, ok: false, type: "text/html", text: "" },
    "https://rate.example/": { status: 200, ok: true, type: "text/html", text: "<html>ok</html>" },
  });
  const g3 = sweepFetcher({ get: w3.get, hosts: new Map(), wait: noWait });
  expect(await verdict(entry("rate.example", { reach: { ok: true, how: "llms.txt" } }), { get: g3, hosts: new Map() })).toMatchObject({
    reachable: true,
    how: "llms.txt",
    kept: true,
  });
});

test("fetch: validateJsonPayload and download reject HTML/invalid JSON without writing to disk", async () => {
  expect(validateJsonPayload('{"name":"card","files":[]}', "application/json")).toEqual({
    ok: true,
    data: { name: "card", files: [] },
  });
  expect(validateJsonPayload("<!doctype html><html><body>429</body></html>", "text/html")).toEqual({
    ok: false,
    reason: "html-not-json",
  });
  expect(validateJsonPayload("<html><body>error</body></html>", "application/json")).toEqual({
    ok: false,
    reason: "html-not-json",
  });
  expect(validateJsonPayload('{"broken":', "application/json")).toEqual({
    ok: false,
    reason: "invalid-json",
  });

  const dir = mkdtempSync(join(tmpdir(), "design-fetch-"));
  try {
    const htmlDest = join(dir, "items", "bad.json");
    const htmlRes = await download("https://x.example/r/bad.json", htmlDest, {
      expectJson: true,
      fetchImpl: async () => new Response("<!doctype html><html><body>Not JSON</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
    });
    expect(htmlRes).toEqual({ ok: false, reason: "html-not-json" });
    expect(existsSync(htmlDest)).toBe(false);

    const badJsonDest = join(dir, "items", "trunc.json");
    const badJsonRes = await download("https://x.example/r/trunc.json", badJsonDest, {
      expectJson: true,
      fetchImpl: async () => new Response('{"name": "trunc"', { status: 200, headers: { "content-type": "application/json" } }),
    });
    expect(badJsonRes).toEqual({ ok: false, reason: "invalid-json" });
    expect(existsSync(badJsonDest)).toBe(false);

    const okDest = join(dir, "items", "card.json");
    const okRes = await download("https://x.example/r/card.json", okDest, {
      expectJson: true,
      fetchImpl: async () => new Response('{"name":"card","files":[{"path":"card.tsx","content":"export {}"}]}', { status: 200, headers: { "content-type": "application/json" } }),
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.data.name).toBe("card");
    expect(existsSync(okDest)).toBe(true);
    expect(JSON.parse(readFileSync(okDest, "utf8")).name).toBe("card");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
