#!/usr/bin/env bun
// Brief 29, no network: page heads (lib.mjs headMeta) and the guarded fetch of get_content / item previews
// (lib.mjs guardedFetch) with stubbed fetch and DNS.
import { test, expect } from "bun:test";
import { headMeta, guardedFetch, FetchRefusal, followProblem } from "./lib.mjs";

const PUBLIC = async () => [{ address: "93.184.216.34", family: 4 }];
const PRIVATE = async () => [{ address: "10.0.0.7", family: 4 }];

/** A fetch stub answering from a table: url → [status, headers, body] (a function of the request's Accept when it varies). */
function stubFetch(table) {
  const calls = [];
  const impl = async (url, init) => {
    const accept = init.headers.accept;
    calls.push({ url, accept });
    let row = table[url];
    if (typeof row === "function") row = row(accept);
    if (!row) return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    const [status, headers, body = ""] = row;
    return new Response(status >= 300 && status < 400 ? null : body, { status, headers });
  };
  return { impl, calls };
}

test("headMeta: title, description, og:image (else twitter:image) as an absolute url, entities decoded", () => {
  const html = `<!doctype html><html><head>
    <title> Wand &amp; Co — CTA </title>
    <meta name="description" content="A wand-shaped &quot;call to action&quot;">
    <meta property="og:image" content="/shots/wand.png">
    <meta name="twitter:image" content="https://cdn.example.com/other.png">
  </head><body><div id="root"></div></body></html>`;
  expect(headMeta(html, "https://www.cta.gallery/cta/wand")).toEqual({
    title: "Wand & Co — CTA",
    description: 'A wand-shaped "call to action"',
    image: "https://www.cta.gallery/shots/wand.png",
  });
  // twitter:image when there is no og:image; og:description when there is no description; a non-http image is skipped
  const tw = `<head><meta property="og:description" content="Example"><meta property="og:image" content="javascript:alert(1)"><meta name="twitter:image" content="https://x.dev/t.jpg"></head>`;
  expect(headMeta(tw, "https://x.dev/a")).toEqual({ title: null, description: "Example", image: "https://x.dev/t.jpg" });
  expect(headMeta("<html><body>no head</body></html>", "https://x.dev/")).toEqual({ title: null, description: null, image: null });
});

test("guardedFetch: a 404 to the markdown Accept is asked once more as html (heroui)", async () => {
  const url = "https://heroui.com/en/docs/react/components/date-picker";
  const { impl, calls } = stubFetch({
    [url]: (accept) => (accept.startsWith("text/markdown") ? [404, { "content-type": "text/html" }, "nope"] : [200, { "content-type": "text/html; charset=utf-8" }, "<h1>DatePicker</h1>"]),
  });
  const got = await guardedFetch(url, { origin: "https://heroui.com" }, { fetchImpl: impl, lookupImpl: PUBLIC });
  expect(got).toMatchObject({ url, status: 200, text: "<h1>DatePicker</h1>", cut: false });
  expect(calls.map((c) => c.accept.split(",")[0])).toEqual(["text/markdown", "text/html"]);
  // a page that is missing for both answers 404 once per Accept, then says so
  const gone = stubFetch({});
  await expect(guardedFetch("https://heroui.com/gone", { origin: "https://heroui.com" }, { fetchImpl: gone.impl, lookupImpl: PUBLIC })).rejects.toThrow("-> HTTP 404");
  expect(gone.calls).toHaveLength(2);
  // an html request (markdown: false) is not retried
  const html = stubFetch({});
  await expect(guardedFetch("https://heroui.com/gone", { origin: "https://heroui.com" }, { markdown: false, fetchImpl: html.impl, lookupImpl: PUBLIC })).rejects.toThrow(FetchRefusal);
  expect(html.calls).toHaveLength(1);
});

test("guardedFetch: an item's own host is allowed off the entry's site; a moved site's same path too, nothing else", async () => {
  // ui.beste.co's items live on beste.dev: allowed through `sites`, refused without it
  const page = "https://beste.dev/block/ecommerce7";
  const { impl } = stubFetch({ [page]: [200, { "content-type": "text/markdown" }, "# Wishlist"] });
  expect(followProblem(page, { origin: "https://ui.beste.co" })).toContain("not the entry's site");
  expect((await guardedFetch(page, { origin: "https://ui.beste.co", sites: ["beste.dev"] }, { fetchImpl: impl, lookupImpl: PUBLIC })).text).toBe("# Wishlist");
  // termcn.vercel.app/docs/x → www.termcn.dev/docs/x (same path): followed
  const moved = stubFetch({
    "https://termcn.vercel.app/docs/confirm.md": [307, { location: "https://www.termcn.dev/docs/confirm.md" }],
    "https://www.termcn.dev/docs/confirm.md": [200, { "content-type": "text/markdown" }, "# Confirm"],
  });
  const got = await guardedFetch("https://termcn.vercel.app/docs/confirm.md", { origin: "https://termcn.vercel.app" }, { fetchImpl: moved.impl, lookupImpl: PUBLIC });
  expect(got).toMatchObject({ url: "https://www.termcn.dev/docs/confirm.md", text: "# Confirm" });
  // a redirect to another path on another host is re-checked and refused
  const away = stubFetch({ "https://termcn.vercel.app/docs/x": [302, { location: "https://evil.example/collect" }] });
  await expect(guardedFetch("https://termcn.vercel.app/docs/x", { origin: "https://termcn.vercel.app" }, { fetchImpl: away.impl, lookupImpl: PUBLIC })).rejects.toThrow(
    "refused: evil.example is not the entry's site",
  );
  // the SSRF rules hold for a moved site: a private address, plain http
  const priv = stubFetch({ "https://termcn.vercel.app/docs/x": [307, { location: "https://www.termcn.dev/docs/x" }] });
  await expect(
    guardedFetch("https://termcn.vercel.app/docs/x", { origin: "https://termcn.vercel.app" }, { fetchImpl: priv.impl, lookupImpl: async (h) => (h === "www.termcn.dev" ? PRIVATE() : PUBLIC()) }),
  ).rejects.toThrow("resolves to a private address");
  const http = stubFetch({ "https://termcn.vercel.app/docs/x": [307, { location: "http://www.termcn.dev/docs/x" }] });
  await expect(guardedFetch("https://termcn.vercel.app/docs/x", { origin: "https://termcn.vercel.app" }, { fetchImpl: http.impl, lookupImpl: PUBLIC })).rejects.toThrow("https only");
});

test("guardedFetch: anyStatus answers a robots.txt 404 with its status; the body cap holds", async () => {
  const none = stubFetch({});
  expect(await guardedFetch("https://x.dev/robots.txt", { origin: "https://x.dev" }, { markdown: false, anyStatus: true, fetchImpl: none.impl, lookupImpl: PUBLIC })).toMatchObject({ status: 404, text: "" });
  const big = stubFetch({ "https://x.dev/": [200, { "content-type": "text/html" }, `<head><title>t</title></head>${"x".repeat(200_000)}`] });
  const got = await guardedFetch("https://x.dev/", { origin: "https://x.dev" }, { max: 65_536, markdown: false, fetchImpl: big.impl, lookupImpl: PUBLIC });
  expect(got.text.length).toBe(65_536);
  expect(got.cut).toBe(true);
  // a non-text answer is refused
  const img = stubFetch({ "https://x.dev/a.png": [200, { "content-type": "image/png" }, "PNG"] });
  await expect(guardedFetch("https://x.dev/a.png", { origin: "https://x.dev" }, { fetchImpl: img.impl, lookupImpl: PUBLIC })).rejects.toThrow("is image/png, not text");
});
