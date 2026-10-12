#!/usr/bin/env bun
// Preview images (MCP-PLAN 6.5): og:image extraction, the crawl digest's image, and the rules get_resource include_preview
// fetches and embeds under. No network: DNS and fetch are stubbed.
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageUrlProblem, previewEmbedProblem, fetchImage, isGeneratedRepoCard, PREVIEW_MAX_BYTES } from "./lib.mjs";
import { ogImageOf, crawlPreview } from "./probe.mjs";

test("og:image: absolute, relative to the page, protocol-relative; twitter:image and image_src as fallbacks; none", () => {
  const head = (tags) => `<html><head><title>x</title>${tags}</head><body></body></html>`;
  expect(ogImageOf(head(`<meta property="og:image" content="https://cdn.example.com/og.png">`), "https://example.com/")).toBe("https://cdn.example.com/og.png");
  expect(ogImageOf(head(`<meta property="og:image" content="/img/og.png">`), "https://example.com/docs/page")).toBe("https://example.com/img/og.png");
  expect(ogImageOf(head(`<meta content="og.png" property="og:image">`), "https://example.com/docs/page")).toBe("https://example.com/docs/og.png");
  expect(ogImageOf(head(`<meta property="og:image" content="//cdn.example.com/a.jpg">`), "https://example.com/")).toBe("https://cdn.example.com/a.jpg");
  expect(ogImageOf(head(`<meta name="twitter:image" content="/tw.png">`), "https://example.com/")).toBe("https://example.com/tw.png");
  expect(ogImageOf(head(`<meta property="og:image" content=" "><meta name="twitter:image:src" content="https://x.io/t.png">`), "https://example.com/")).toBe("https://x.io/t.png");
  expect(ogImageOf(head(`<link rel="image_src" href="/src.png">`), "https://example.com/")).toBe("https://example.com/src.png");
  expect(ogImageOf(head(`<meta property="og:image" content="javascript:alert(1)">`), "https://example.com/")).toBeNull();
  expect(ogImageOf("<head><title>none</title></head>", "https://example.com/")).toBeNull();
  expect(ogImageOf(head(`<meta property="og:image" content="/a?x=1&amp;y=2">`), "https://example.com/")).toBe("https://example.com/a?x=1&y=2");
});

test("the crawl digest's image is the entry's own page's, resolved against where the page ended up", () => {
  const dir = mkdtempSync(join(tmpdir(), "previews-test-"));
  const file = join(dir, "x.json");
  writeFileSync(
    file,
    JSON.stringify({
      pages: [
        { url: "https://x.dev/llms.txt", og_image: null },
        { url: "https://x.dev/pricing", og_image: "https://x.dev/pricing.png" },
        { url: "https://x.dev/", final_url: "https://www.x.dev/home/", og_image: "og.png" },
      ],
    }),
  );
  expect(crawlPreview({ id: "x", url: "https://x.dev" }, file)).toBe("https://www.x.dev/home/og.png");
  expect(crawlPreview({ id: "y", url: "https://y.dev" }, file)).toBeNull();
  expect(crawlPreview({ id: "z", url: "https://x.dev" }, join(dir, "missing.json"))).toBeNull();
});

test("preview urls: https on 443 only, no credentials, no IP literals or internal names; GitHub's generated card is not a preview", () => {
  expect(imageUrlProblem("https://cdn.example.com/og.png")).toBeNull();
  for (const url of [
    "http://cdn.example.com/og.png",
    "https://127.0.0.1/og.png",
    "https://[::1]/og.png",
    "https://10.0.0.8/og.png",
    "https://2130706433/og.png",
    "https://localhost/og.png",
    "https://metadata.internal/og.png",
    "https://user:pw@cdn.example.com/og.png",
    "https://cdn.example.com:8443/og.png",
    "file:///etc/passwd",
    "data:image/png;base64,AAAA",
    "not a url",
  ])
    expect(imageUrlProblem(url)).not.toBeNull();
  expect(isGeneratedRepoCard("https://opengraph.githubassets.com/abc/o/r")).toBe(true);
  expect(isGeneratedRepoCard("https://repository-images.githubusercontent.com/1/2")).toBe(false);
});

test("embedding: png / jpeg / gif / webp up to 300 kB; bigger, svg or not an image is refused with a reason", () => {
  expect(previewEmbedProblem({ type: "image/png", bytes: 120_000 })).toBeNull();
  expect(previewEmbedProblem({ type: "image/webp; charset=binary", bytes: PREVIEW_MAX_BYTES })).toBeNull();
  expect(previewEmbedProblem({ type: "image/jpeg", bytes: PREVIEW_MAX_BYTES + 1 })).toMatch(/over the 300 kB cap/);
  expect(previewEmbedProblem({ type: "image/png", bytes: 400_001, cut: true })).toMatch(/over 401 kB/);
  expect(previewEmbedProblem({ type: "image/svg+xml", bytes: 2_000 })).toMatch(/not embedded/);
  expect(previewEmbedProblem({ type: "text/html", bytes: 2_000 })).toMatch(/not an image/);
  expect(previewEmbedProblem({})).toMatch(/no content type/);
});

/** A fetch stub: url → { status, headers, body } (body a Uint8Array), recording every url asked for. */
function stubFetch(routes) {
  const asked = [];
  const impl = async (url) => {
    asked.push(url);
    const r = routes[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    const body = r.body || new Uint8Array(0);
    return new Response(r.status >= 300 && r.status < 400 ? null : body, { status: r.status, headers: r.headers || {} });
  };
  return { impl, asked };
}
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

test("fetchImage: reads a small image, stops at the cap, refuses private addresses and redirects that leave the rules", async () => {
  const png = new Uint8Array(1_000).fill(7);
  const ok = stubFetch({ "https://cdn.example.com/og.png": { status: 200, headers: { "content-type": "image/png" }, body: png } });
  const got = await fetchImage("https://cdn.example.com/og.png", { lookupImpl: publicDns, fetchImpl: ok.impl });
  expect(got).toMatchObject({ status: 200, type: "image/png", bytes: 1_000, cut: false });
  expect(got.data.length).toBe(1_000);

  const big = stubFetch({ "https://cdn.example.com/big.png": { status: 200, headers: { "content-type": "image/png" }, body: new Uint8Array(PREVIEW_MAX_BYTES + 50_000) } });
  const cut = await fetchImage("https://cdn.example.com/big.png", { lookupImpl: publicDns, fetchImpl: big.impl });
  expect(cut.cut).toBe(true);
  expect(cut.data).toBeNull();
  expect(previewEmbedProblem(cut)).toMatch(/cap/);

  const declared = stubFetch({ "https://cdn.example.com/huge.png": { status: 200, headers: { "content-type": "image/png", "content-length": "5000000" }, body: png } });
  const huge = await fetchImage("https://cdn.example.com/huge.png", { lookupImpl: publicDns, fetchImpl: declared.impl });
  expect(huge).toMatchObject({ bytes: 5_000_000, data: null }); // not read at all: the declared size is over the cap
  expect(previewEmbedProblem(huge)).toMatch(/is 5000 kB, over the 300 kB cap/);

  const never = stubFetch({});
  const priv = await fetchImage("https://intranet.example.com/og.png", { lookupImpl: async () => [{ address: "10.1.2.3", family: 4 }], fetchImpl: never.impl });
  expect(priv.problem).toMatch(/private address/);
  expect((await fetchImage("http://cdn.example.com/og.png", { lookupImpl: publicDns, fetchImpl: never.impl })).problem).toMatch(/https only/);
  expect((await fetchImage("https://192.168.0.1/og.png", { lookupImpl: publicDns, fetchImpl: never.impl })).problem).toMatch(/not a public host/);
  expect(never.asked).toEqual([]);

  // every redirect hop is checked again: to plain http, to an IP literal, to a name that resolves privately
  for (const location of ["http://cdn.example.com/x.png", "https://169.254.169.254/latest", "https://inside.example.com/x.png"]) {
    const hop = stubFetch({ "https://cdn.example.com/r.png": { status: 302, headers: { location } } });
    const dns = async (host) => [{ address: host === "inside.example.com" ? "127.0.0.1" : "93.184.216.34", family: 4 }];
    const r = await fetchImage("https://cdn.example.com/r.png", { lookupImpl: dns, fetchImpl: hop.impl });
    expect(r.problem).toMatch(/redirected|private address/);
    expect(hop.asked).toEqual(["https://cdn.example.com/r.png"]);
  }
  // max: 0 reads the headers only (the probe's check)
  const head = stubFetch({ "https://cdn.example.com/og.png": { status: 200, headers: { "content-type": "image/png", "content-length": "1000" }, body: png } });
  expect(await fetchImage("https://cdn.example.com/og.png", { max: 0, lookupImpl: publicDns, fetchImpl: head.impl })).toMatchObject({ status: 200, type: "image/png", bytes: 1000, data: null, cut: false });
});
