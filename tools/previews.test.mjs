#!/usr/bin/env bun
// Preview images (MCP-PLAN 6.5): og:image extraction, the crawl digest's image, and the rules get_resource include_preview
// fetches and embeds under. No network: DNS and fetch are stubbed.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  imageUrlProblem,
  previewEmbedProblem,
  fetchImage,
  isGeneratedRepoCard,
  PREVIEW_MAX_BYTES,
  sniffImageType,
  findConverter,
  findSlicer,
  convertImage,
  sliceTallImage,
  embedPreview,
  CONVERT_INPUT_MAX,
  isPrivateAddress,
  extractImageDesignDna,
} from "./lib.mjs";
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

  // urlProblem policy hook is checked on initial URL and every redirect hop
  const policy = (u) => (u.includes("land-book.com") ? "land-book.com is disabled (owner decision)" : null);
  const blockedInit = stubFetch({});
  expect((await fetchImage("https://land-book.com/shot.png", { lookupImpl: publicDns, fetchImpl: blockedInit.impl, urlProblem: policy })).problem).toMatch(
    /land-book\.com is disabled/,
  );
  expect(blockedInit.asked).toEqual([]);

  const blockedRedir = stubFetch({
    "https://cdn.example.com/jump.png": { status: 302, headers: { location: "https://land-book.com/shot.png" } },
  });
  const redirRes = await fetchImage("https://cdn.example.com/jump.png", { lookupImpl: publicDns, fetchImpl: blockedRedir.impl, urlProblem: policy });
  expect(redirRes.problem).toMatch(/land-book\.com is disabled.*redirected to https:\/\/land-book\.com\/shot\.png/);
  expect(blockedRedir.asked).toEqual(["https://cdn.example.com/jump.png"]);

  // malformed redirect Location returns { problem } cleanly instead of throwing TypeError
  const malformedRedir = stubFetch({
    "https://cdn.example.com/bad-loc.png": { status: 302, headers: { location: "http://[::1" } },
  });
  const badLocRes = await fetchImage("https://cdn.example.com/bad-loc.png", { lookupImpl: publicDns, fetchImpl: malformedRedir.impl });
  expect(badLocRes.problem).toMatch(/invalid redirect location \(http:\/\/\[::1\)/);
  expect(malformedRedir.asked).toEqual(["https://cdn.example.com/bad-loc.png"]);
});

// ------------------------------------------------------------------ conversion (brief 31): avif / heic / over the cap → jpeg

const bytes = (head, size = 64) => {
  const b = Buffer.alloc(size);
  Buffer.from(head, "latin1").copy(b);
  return b;
};
const AVIF = bytes("\0\0\0\x20ftypavif");
const HEIC = bytes("\0\0\0\x18ftypheic");
const PNG = bytes("\x89PNG\r\n\x1a\n");
const JPEG = (size = 5_000) => bytes("\xff\xd8\xff\xe0", size);

test("sniffImageType: raster formats by their magic bytes; svg, html and short bodies are none", () => {
  expect(sniffImageType(AVIF)).toBe("image/avif");
  expect(sniffImageType(bytes("\0\0\0\x20ftypavis"))).toBe("image/avif");
  expect(sniffImageType(HEIC)).toBe("image/heic");
  expect(sniffImageType(bytes("\0\0\0\x18ftypmif1"))).toBe("image/heic");
  expect(sniffImageType(PNG)).toBe("image/png");
  expect(sniffImageType(JPEG())).toBe("image/jpeg");
  expect(sniffImageType(bytes("GIF89a"))).toBe("image/gif");
  expect(sniffImageType(bytes("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  expect(sniffImageType(bytes("\0\0\0\x20ftypmp42"))).toBeNull(); // a video
  expect(sniffImageType(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
  expect(sniffImageType(bytes("<!doctype html>"))).toBeNull();
  expect(sniffImageType(Buffer.from("GIF8"))).toBeNull();
  expect(sniffImageType(null)).toBeNull();
});

test("findConverter: sips on macOS, else magick, else none — looked up on PATH only", () => {
  const on = (...files) => (f) => files.includes(f);
  expect(findConverter({ path: "/usr/bin:/opt/homebrew/bin", platform: "darwin", executable: on("/usr/bin/sips", "/opt/homebrew/bin/magick") })).toEqual({ name: "sips", bin: "/usr/bin/sips" });
  expect(findConverter({ path: "/usr/bin:/opt/homebrew/bin", platform: "darwin", executable: on("/opt/homebrew/bin/magick") })).toEqual({ name: "magick", bin: "/opt/homebrew/bin/magick" });
  // sips only counts on macOS
  expect(findConverter({ path: "/usr/bin", platform: "linux", executable: on("/usr/bin/sips", "/usr/bin/magick") })).toEqual({ name: "magick", bin: "/usr/bin/magick" });
  expect(findConverter({ path: "/usr/bin", platform: "darwin", executable: on() })).toBeNull();
  expect(findConverter({ path: "", platform: "darwin", executable: () => true })).toBeNull();
});

/** A converter stub: records each call, answers `sips -g` with `size`, writes `out(step)` where the args say the output goes. */
function stubRun({ size = [2000, 1000], out = () => JSON_JPEG(5_000), fail = null } = {}) {
  const calls = [];
  const run = async (bin, args, { timeout }) => {
    calls.push({ bin, args, timeout });
    if (fail) throw fail;
    if (args[0] === "-g") return { stdout: `/tmp/in.avif\n  pixelWidth: ${size[0]}\n  pixelHeight: ${size[1]}\n` };
    const dest = args.includes("--out") ? args[args.indexOf("--out") + 1] : args[args.length - 1].replace(/^jpeg:/, "");
    writeFileSync(dest, out(calls.filter((c) => c.args[0] !== "-g").length - 1));
    return { stdout: "" };
  };
  return { run, calls };
}
const JSON_JPEG = (n) => JPEG(n);

test("convertImage with sips: reads the size, resamples only a wider image, steps down when over the cap, cleans up", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "convert-test-"));
  const sips = { name: "sips", bin: "/usr/bin/sips" };
  const wide = stubRun();
  const got = await convertImage(AVIF, { converter: sips, run: wide.run, tmp });
  expect(got.data && sniffImageType(got.data)).toBe("image/jpeg");
  expect(got).toMatchObject({ width: 1280, step: 0 });
  expect(wide.calls[0].args.slice(0, 4)).toEqual(["-g", "pixelWidth", "-g", "pixelHeight"]);
  expect(wide.calls[1].args).toEqual(["-s", "format", "jpeg", "-s", "formatOptions", "80", "--resampleWidth", "1280", expect.stringMatching(/in\.avif$/), "--out", expect.stringMatching(/out\.jpg$/)]);
  expect(wide.calls.every((c) => c.timeout > 0 && c.timeout <= 8_000)).toBe(true);
  // a narrow image is never upscaled
  const narrow = stubRun({ size: [600, 400] });
  expect((await convertImage(HEIC, { converter: sips, run: narrow.run, tmp })).width).toBe(600);
  expect(narrow.calls[1].args).not.toContain("--resampleWidth");
  // over the cap at 1280 px → 800 px, quality 70; still over → the reason
  const tall = stubRun({ out: (step) => JPEG(step === 0 ? PREVIEW_MAX_BYTES + 1 : 200_000) });
  expect(await convertImage(PNG, { converter: sips, run: tall.run, tmp })).toMatchObject({ width: 800, step: 1 });
  expect(tall.calls[2].args).toContain("800");
  const huge = stubRun({ out: () => JPEG(PREVIEW_MAX_BYTES + 1) });
  expect((await convertImage(PNG, { converter: sips, run: huge.run, tmp })).problem).toMatch(/over the 300 kB cap/);
  // refused before decoding: a decompression bomb, bytes that are not a raster image, a tool that writes no jpeg
  const bomb = stubRun({ size: [20_000, 20_000] });
  expect((await convertImage(AVIF, { converter: sips, run: bomb.run, tmp })).problem).toMatch(/too big to convert/);
  expect(bomb.calls).toHaveLength(1);
  const svg = stubRun();
  expect((await convertImage(bytes("<svg>"), { converter: sips, run: svg.run, tmp })).problem).toMatch(/not a raster image/);
  expect(svg.calls).toHaveLength(0);
  const notJpeg = stubRun({ out: () => PNG });
  expect((await convertImage(AVIF, { converter: sips, run: notJpeg.run, tmp })).problem).toMatch(/did not write a jpeg/);
  // the time limit: a killed process, or no time left for the next step
  const killed = stubRun({ fail: Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" }) });
  expect((await convertImage(AVIF, { converter: sips, run: killed.run, tmp })).problem).toMatch(/no result within 8 s/);
  let clock = 0;
  const slow = stubRun({ out: () => JPEG(PREVIEW_MAX_BYTES + 1) });
  const timed = slow.run;
  const late = await convertImage(AVIF, { converter: sips, run: async (...a) => ((clock += 5_000), timed(...a)), tmp, now: () => clock });
  expect(late.problem).toMatch(/no result within 8 s/);
  expect(convertImage(AVIF, { converter: null })).resolves.toMatchObject({ problem: "no converter on this machine" });
  // every temp folder is gone
  expect(readdirSync(tmp)).toEqual([]);
});

test("convertImage with magick: the format the bytes show is named, first frame, shrink only, jpeg out", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "convert-test-"));
  const magick = { name: "magick", bin: "/opt/homebrew/bin/magick" };
  const m = stubRun();
  const got = await convertImage(AVIF, { converter: magick, run: m.run, tmp });
  expect(got).toMatchObject({ step: 0, width: null });
  expect(m.calls).toHaveLength(1); // no size query: -resize 1280x> never enlarges
  const args = m.calls[0].args;
  expect(args).toContain("1280x>");
  expect(args.find((a) => /in\.avif\[0\]$/.test(a))).toMatch(/^avif:/);
  expect(args[args.length - 1]).toMatch(/^jpeg:.*out\.jpg$/);
  expect(args.slice(0, 6)).toEqual(["-limit", "width", "20000", "-limit", "height", "20000"]);
  expect(readdirSync(tmp)).toEqual([]);
});

test("embedPreview: as it is when allowed, converted when avif / heic / over the cap and a tool is there, else the url", async () => {
  const url = "https://cdn.example.com/og";
  const conv = { name: "sips", bin: "/usr/bin/sips" };
  const calls = [];
  const convert = async (data, opts) => (calls.push(opts.converter.name), { data: JPEG(90_000), width: 1280, step: 0 });
  const png = { url, status: 200, type: "image/png", bytes: 1_000, data: Buffer.concat([PNG, Buffer.alloc(936)]), cut: false };
  const asIs = await embedPreview(png, url, { converter: conv, convert });
  expect(asIs.image.mimeType).toBe("image/png");
  expect(asIs.note).toBe("preview image attached (image/png, 1 kB)");
  expect(calls).toEqual([]);

  const avif = { url, status: 200, type: "image/avif", bytes: 64, data: AVIF, cut: false };
  const converted = await embedPreview(avif, url, { converter: conv, convert });
  expect(converted.image.mimeType).toBe("image/jpeg");
  expect(converted.note).toBe("preview image attached (image/jpeg, 90 kB, 1280 px wide; converted from image/avif, 1 kB with sips)");
  // the same image without a tool on PATH: the url, as before
  const plain = await embedPreview(avif, url, { converter: null, convert });
  expect(plain.image).toBeUndefined();
  expect(plain.note).toBe(`preview not embedded: image/avif is not embedded (png, jpeg, gif and webp only) — open ${url}`);
  // over the cap: converted; over what a conversion reads: the url and why
  const big = { url, status: 200, type: "image/jpeg", bytes: 900_000, data: JPEG(900_000), cut: false };
  expect((await embedPreview(big, url, { converter: conv, convert })).image.mimeType).toBe("image/jpeg");
  const cut = { url, status: 200, type: "image/png", bytes: CONVERT_INPUT_MAX + 1, data: null, cut: true };
  expect((await embedPreview(cut, url, { converter: conv, convert })).note).toMatch(/over the 6 MB a conversion reads\) — open/);
  // a body that is not a raster image is never handed over; a failed conversion says why
  const html = { url, status: 200, type: "text/html", bytes: 64, data: bytes("<!doctype html>"), cut: false };
  expect((await embedPreview(html, url, { converter: conv, convert })).note).toMatch(/answers text\/html, not an image — open/);
  const failing = await embedPreview(avif, url, { converter: conv, convert: async () => ({ problem: "no result within 8 s" }) });
  expect(failing.note).toBe(`preview not embedded: image/avif is not embedded (png, jpeg, gif and webp only); converting it failed: no result within 8 s — open ${url}`);
  expect(calls).toEqual(["sips", "sips"]);
  // fetch problems and statuses pass through
  expect((await embedPreview({ problem: "network error" }, url)).note).toBe(`preview not embedded: network error — open ${url}`);
  expect((await embedPreview({ status: 404 }, url)).note).toBe(`preview not embedded: ${url} -> HTTP 404`);
});

test("embedPreview: custom max cap triggers conversion on a 220 kB image while keeping default 300 kB behavior", async () => {
  const url = "https://cdn.example.com/shot.jpg";
  const conv = { name: "magick", bin: "/opt/homebrew/bin/magick" };
  const medium = { url, status: 200, type: "image/jpeg", bytes: 220_000, data: JPEG(220_000), cut: false };
  const seen = [];
  const convert = async (data, opts) => {
    seen.push({ len: data.length, opts });
    return { data: JPEG(110_000), width: 1280, step: 0 };
  };

  // Default 300 kB cap: 220 kB embeds as-is without conversion
  const defaultRes = await embedPreview(medium, url, { converter: conv, convert });
  expect(defaultRes.image.mimeType).toBe("image/jpeg");
  expect(defaultRes.note).toBe("preview image attached (image/jpeg, 220 kB)");
  expect(seen).toEqual([]);

  // Custom 180 kB cap: 220 kB triggers conversion with { converter, max: 180_000 }
  const cappedRes = await embedPreview(medium, url, { converter: conv, convert, max: 180_000 });
  expect(cappedRes.image.mimeType).toBe("image/jpeg");
  expect(cappedRes.note).toMatch(/110 kB.*converted from image\/jpeg, 220 kB with magick/);
  expect(seen).toEqual([{ len: 220_000, opts: { converter: conv, max: 180_000 } }]);

  // Custom cap without a converter refuses with the custom cap in the note
  const noConv = await embedPreview(medium, url, { converter: null, convert, max: 180_000 });
  expect(noConv.image).toBeUndefined();
  expect(noConv.note).toBe(`preview not embedded: it is 220 kB, over the 180 kB cap — open ${url}`);
});

test("embedPreview: sniffs magic bytes to fix mismatched Content-Type and refuses spoofed non-raster bodies", async () => {
  const url = "https://storage.supabase.co/bucket/hero.png";
  const conv = { name: "sips", bin: "/usr/bin/sips" };
  let convertCalls = 0;
  const convert = async () => {
    convertCalls++;
    return { data: JPEG(50_000), width: 1280, step: 0 };
  };

  // JPEG bytes served with Content-Type: image/png -> embeds as image/jpeg (not lying image/png!)
  const jpegAsPng = { url, status: 200, type: "image/png", bytes: 5_000, data: JPEG(5_000), cut: false };
  const fixed = await embedPreview(jpegAsPng, url, { converter: conv, convert });
  expect(fixed.image).toEqual({ data: jpegAsPng.data.toString("base64"), mimeType: "image/jpeg" });
  expect(fixed.note).toBe("preview image attached (image/jpeg, 5 kB)");
  expect(convertCalls).toBe(0);

  // HTML bytes spoofed with Content-Type: image/png -> refused cleanly, never embedded or converted
  const htmlAsPng = { url, status: 200, type: "image/png", bytes: 64, data: bytes("<!doctype html><html>denied</html>"), cut: false };
  const refusedHtml = await embedPreview(htmlAsPng, url, { converter: conv, convert });
  expect(refusedHtml.image).toBeUndefined();
  expect(refusedHtml.note).toBe(`preview not embedded: body bytes are not a valid raster image — open ${url}`);
  expect(convertCalls).toBe(0);

  // SVG bytes spoofed with Content-Type: image/png -> refused cleanly
  const svgAsPng = { url, status: 200, type: "image/png", bytes: 64, data: bytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), cut: false };
  const refusedSvg = await embedPreview(svgAsPng, url, { converter: conv, convert });
  expect(refusedSvg.image).toBeUndefined();
  expect(refusedSvg.note).toBe(`preview not embedded: body bytes are not a valid raster image — open ${url}`);
  expect(convertCalls).toBe(0);

  // AVIF bytes served with Content-Type: image/png -> sniffed as image/avif and converted to jpeg
  const avifAsPng = { url, status: 200, type: "image/png", bytes: 64, data: AVIF, cut: false };
  const convertedAvif = await embedPreview(avifAsPng, url, { converter: conv, convert });
  expect(convertedAvif.image.mimeType).toBe("image/jpeg");
  expect(convertedAvif.note).toMatch(/converted from image\/avif/);
  expect(convertCalls).toBe(1);
});

test("findSlicer: finds magick on PATH, ignores sips, returns null when missing", () => {
  const on = (...files) => (f) => files.includes(f);
  expect(findSlicer({ path: "/usr/bin:/opt/homebrew/bin", executable: on("/usr/bin/sips", "/opt/homebrew/bin/magick") })).toEqual({
    name: "magick",
    bin: "/opt/homebrew/bin/magick",
  });
  expect(findSlicer({ path: "/usr/bin:/opt/homebrew/bin", executable: on("/usr/bin/sips") })).toBeNull();
  expect(findSlicer({ path: "/usr/bin", executable: on() })).toBeNull();
  expect(findSlicer({ path: "", executable: () => true })).toBeNull();
});

/** A stubbed `run` for sliceTallImage: answers `-ping` with `size`, writes `out(call)` to `jpeg:...` outputs. */
function stubSliceRun({ size = [1280, 4000], out = () => JPEG(40_000), failOn = null } = {}) {
  const calls = [];
  const run = async (bin, args, { timeout }) => {
    const idx = calls.length;
    calls.push({ bin, args, timeout });
    if (typeof failOn === "function" ? failOn(idx, args) : failOn === idx) {
      throw typeof failOn === "object" && failOn instanceof Error ? failOn : new Error("magick boom");
    }
    if (args.includes("-ping")) return { stdout: `${size[0]} ${size[1]}\n` };
    const last = args[args.length - 1];
    if (last.startsWith("jpeg:")) {
      const dest = last.slice("jpeg:".length);
      const q = Number(args[args.indexOf("-quality") + 1]);
      const resizeIdx = args.indexOf("-resize");
      const resize = resizeIdx >= 0 ? args[resizeIdx + 1] : null;
      const crop = args[args.indexOf("-crop") + 1];
      const buf = out({ idx, q, resize, crop, args });
      if (buf !== null) writeFileSync(dest, buf);
    }
    return { stdout: "" };
  };
  return { run, calls };
}

test("sliceTallImage: validates slicer/bytes/ratio, computes crops & labels, steps down quality/width, cleans up on error", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "slice-test-"));
  const magick = { name: "magick", bin: "/opt/homebrew/bin/magick" };

  try {
    // Rejects missing or sips slicer and non-raster bytes
    expect(await sliceTallImage(PNG, { slicer: null, tmp })).toEqual({ sliced: false, reason: "no magick slicer available" });
    expect(await sliceTallImage(PNG, { slicer: { name: "sips", bin: "/usr/bin/sips" }, tmp })).toEqual({
      sliced: false,
      reason: "no magick slicer available",
    });
    expect(await sliceTallImage(bytes("<svg>"), { slicer: magick, tmp })).toEqual({ sliced: false, reason: "not a supported raster image" });

    // Non-tall image (ratio <= 2.0) returns sliced: false without a failure reason
    const square = stubSliceRun({ size: [1200, 2400] });
    expect(await sliceTallImage(PNG, { slicer: magick, run: square.run, tmp })).toEqual({
      sliced: false,
      width: 1200,
      height: 2400,
    });
    expect(square.calls).toHaveLength(1);
    // -ping must appear before the input path so ImageMagick only reads headers
    expect(square.calls[0].args[0]).toBe("-ping");
    expect(square.calls[0].args).toContain("%w %h %[orientation]");

    // EXIF-rotated image (RightTop = 90° CW): swaps raw 4000x1200 -> oriented 1200x4000 and slices
    const rotated = stubSliceRun({ size: [4000, "1200 RightTop"] });
    const rotRes = await sliceTallImage(PNG, { slicer: magick, run: rotated.run, tmp });
    expect(rotRes.sliced).toBe(true);
    expect(rotRes.width).toBe(1200);
    expect(rotRes.height).toBe(4000);
    expect(rotRes.slices).toHaveLength(3);

    // Decompression bomb refused before cropping
    const bomb = stubSliceRun({ size: [10_000, 10_000] });
    expect((await sliceTallImage(PNG, { slicer: magick, run: bomb.run, tmp })).reason).toMatch(/too big to slice/);
    expect(bomb.calls).toHaveLength(1);

    // Tall image wider than maxWidth: resizes once to work.mpc, then crops 3 evenly spaced tiles
    const wide = stubSliceRun({ size: [1920, 5246] });
    const wideRes = await sliceTallImage(PNG, { slicer: magick, run: wide.run, tmp });
    expect(wideRes.sliced).toBe(true);
    expect(wideRes.width).toBe(1920);
    expect(wideRes.height).toBe(5246);
    expect(wideRes.slices.map((s) => s.label)).toEqual(["Top / Hero", "Middle", "Lower / Footer"]);
    expect(wideRes.slices.every((s) => s.width === 1280 && s.height === 1152 && s.bytes === 40_000)).toBe(true);
    // Call 0: identify; Call 1: resize to work.mpc; Calls 2..4: crops
    expect(wide.calls).toHaveLength(5);
    expect(wide.calls[1].args).toContain("-resize");
    expect(wide.calls[1].args).toContain("1280x>");
    expect(wide.calls[1].args[wide.calls[1].args.length - 1]).toMatch(/^mpc:.*work\.mpc$/);
    const crops = wide.calls.slice(2).map((c) => {
      const i = c.args.indexOf("-crop");
      expect(c.args[i + 2]).toBe("+repage");
      return c.args[i + 1];
    });
    // scaledH = round(5246 * 1280/1920) = 3497, tileH = 1152, maxY = 2345 -> [0, 1173, 2345]
    expect(crops).toEqual(["1280x1152+0+0", "1280x1152+0+1173", "1280x1152+0+2345"]);

    // Respects maxSlices = 2 and maxSlices = 4 with matching labels
    const two = stubSliceRun({ size: [800, 3000] });
    const twoRes = await sliceTallImage(PNG, { slicer: magick, maxSlices: 2, run: two.run, tmp });
    expect(twoRes.sliced).toBe(true);
    expect(twoRes.slices.map((s) => s.label)).toEqual(["Top / Hero", "Lower / Footer"]);
    // width <= maxWidth -> no intermediate resize call: 1 identify + 2 crops = 3 calls
    expect(two.calls).toHaveLength(3);
    expect(two.calls.slice(1).map((c) => c.args[c.args.indexOf("-crop") + 1])).toEqual(["800x720+0+0", "800x720+0+2280"]);

    const four = stubSliceRun({ size: [1000, 4500] });
    const fourRes = await sliceTallImage(PNG, { slicer: magick, maxSlices: 4, run: four.run, tmp });
    expect(fourRes.sliced).toBe(true);
    expect(fourRes.slices.map((s) => s.label)).toEqual(["Section 1", "Section 2", "Section 3", "Section 4"]);

    // Steps down quality (75 -> 60 -> 45) and then width (800) when over maxBytes
    const heavy = stubSliceRun({
      size: [1280, 3600],
      out: ({ q, resize, crop }) => {
        if (crop.endsWith("+0")) return JPEG(q > 60 ? 200_000 : 120_000); // slice 0 succeeds at q=60
        if (crop.endsWith("+1224")) return JPEG(resize === "800x>" ? 100_000 : 210_000); // slice 1 needs 800px fallback
        return JPEG(80_000); // slice 2 succeeds at q=75
      },
    });
    const heavyRes = await sliceTallImage(PNG, { slicer: magick, maxBytes: 180_000, run: heavy.run, tmp });
    expect(heavyRes.sliced).toBe(true);
    expect(heavyRes.slices[0]).toMatchObject({ width: 1280, height: 1152, bytes: 120_000 });
    expect(heavyRes.slices[1]).toMatchObject({ width: 800, height: 720, bytes: 100_000 });
    expect(heavyRes.slices[2]).toMatchObject({ width: 1280, height: 1152, bytes: 80_000 });

    // Error / timeout / non-JPEG output returns { sliced: false, reason } cleanly and removes temp dir
    const errRun = stubSliceRun({ size: [1280, 4000], failOn: 1 });
    const errRes = await sliceTallImage(PNG, { slicer: magick, run: errRun.run, tmp });
    expect(errRes.sliced).toBe(false);
    expect(errRes.reason).toMatch(/magick failed/);

    const killedRes = await sliceTallImage(PNG, {
      slicer: magick,
      run: async () => {
        throw Object.assign(new Error("killed"), { killed: true });
      },
      tmp,
    });
    expect(killedRes).toEqual({ sliced: false, reason: "no result within 15 s" });

    const badJpeg = stubSliceRun({ size: [1280, 4000], out: () => PNG });
    expect((await sliceTallImage(PNG, { slicer: magick, run: badJpeg.run, tmp })).reason).toMatch(/did not write a jpeg/);

    // Every temp folder is removed, even after errors
    expect(readdirSync(tmp)).toEqual([]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** A w×h solid png (no library): signature, IHDR, one IDAT of filter-0 rows, IEND. */
function solidPng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // rgb
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x55)]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const machine = findConverter();
// `bun test <relative path>` leaks a fd per scanned file and spawning then fails with EBADF (tools/mcp.test.mjs withFifos);
// `bun test ./tools` is fine
const canSpawn = await new Promise((ok) => {
  try {
    spawn("/bin/sh", ["-c", "exit 0"], { stdio: ["ignore", "pipe", "pipe"] }).on("error", () => ok(false)).on("close", () => ok(true));
  } catch {
    ok(false);
  }
});
test.skipIf(!machine || !canSpawn)("convertImage with this machine's tool (no network): a 1600 px png becomes a jpeg ≤ 1280 px, temp files removed", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "convert-real-"));
  const got = await convertImage(solidPng(1600, 40), { converter: machine, tmp });
  expect(got.problem).toBeUndefined();
  expect(sniffImageType(got.data)).toBe("image/jpeg");
  // the SOF0 / SOF2 marker holds the width
  const sof = got.data.findIndex((b, i) => b === 0xff && (got.data[i + 1] === 0xc0 || got.data[i + 1] === 0xc2) && i > 1);
  expect(got.data.readUInt16BE(sof + 7)).toBe(1280);
  expect(readdirSync(tmp)).toEqual([]);
  expect(existsSync(tmp)).toBe(true);
});

const slicer = findSlicer();
test.skipIf(!slicer || !canSpawn)("sliceTallImage with real magick: 3 distinct valid JPEG slices on a tall 3-band PNG, temp files removed", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "slice-real-"));
  const workDir = mkdtempSync(join(tmpdir(), "slice-src-"));
  try {
    // Synthesize a 600x2000 PNG with distinct colored bands (red top, green middle, blue bottom)
    const srcPath = join(workDir, "tall-bands.png");
    const gen = spawnSync(slicer.bin, [
      "-size",
      "600x667",
      "xc:#e63946",
      "-size",
      "600x667",
      "xc:#2a9d8f",
      "-size",
      "600x666",
      "xc:#264653",
      "-append",
      srcPath,
    ]);
    expect(gen.status).toBe(0);
    const pngBytes = readFileSync(srcPath);

    const res = await sliceTallImage(pngBytes, { slicer, maxBytes: 180_000, tmp });
    expect(res.sliced).toBe(true);
    expect(res.width).toBe(600);
    expect(res.height).toBe(2000);
    expect(res.slices).toHaveLength(3);
    expect(res.slices.map((s) => s.label)).toEqual(["Top / Hero", "Middle", "Lower / Footer"]);

    const hashes = new Set();
    for (const s of res.slices) {
      expect(sniffImageType(s.data)).toBe("image/jpeg");
      expect(s.bytes).toBe(s.data.length);
      expect(s.bytes).toBeGreaterThan(0);
      expect(s.bytes).toBeLessThanOrEqual(180_000);
      hashes.add(createHash("sha256").update(s.data).digest("hex"));
    }
    expect(hashes.size).toBe(3);

    // Also verify wide tall image (> maxWidth) resizes down cleanly and produces 3 distinct slices
    const widePath = join(workDir, "wide-tall.png");
    const genWide = spawnSync(slicer.bin, [
      "-size",
      "1600x1200",
      "xc:#ff6b6b",
      "-size",
      "1600x1200",
      "xc:#4ecdc4",
      "-size",
      "1600x1200",
      "xc:#1a535c",
      "-append",
      widePath,
    ]);
    expect(genWide.status).toBe(0);
    const wideRes = await sliceTallImage(readFileSync(widePath), { slicer, maxWidth: 1280, maxBytes: 180_000, tmp });
    expect(wideRes.sliced).toBe(true);
    expect(wideRes.slices).toHaveLength(3);
    const wideHashes = new Set(wideRes.slices.map((s) => createHash("sha256").update(s.data).digest("hex")));
    expect(wideHashes.size).toBe(3);
    for (const s of wideRes.slices) {
      expect(sniffImageType(s.data)).toBe("image/jpeg");
      expect(s.width).toBe(1280);
      expect(s.bytes).toBeLessThanOrEqual(180_000);
    }

    // EXIF-rotated JPEG (1200x400 raw pixels with Orientation=6 RightTop -> 400x1200 tall oriented)
    const plainJpgPath = join(workDir, "horiz.jpg");
    const genHoriz = spawnSync(slicer.bin, [
      "-size",
      "400x400",
      "xc:#e63946",
      "-size",
      "400x400",
      "xc:#2a9d8f",
      "-size",
      "400x400",
      "xc:#264653",
      "+append",
      plainJpgPath,
    ]);
    expect(genHoriz.status).toBe(0);
    const plainJpg = readFileSync(plainJpgPath);
    const tiff = Buffer.from([
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
      0x00, 0x01,
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    const exifPayload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
    const app1Len = Buffer.alloc(2);
    app1Len.writeUInt16BE(exifPayload.length + 2);
    const exifJpg = Buffer.concat([plainJpg.subarray(0, 2), Buffer.from([0xff, 0xe1]), app1Len, exifPayload, plainJpg.subarray(2)]);

    const exifRes = await sliceTallImage(exifJpg, { slicer, maxBytes: 180_000, tmp });
    expect(exifRes.sliced).toBe(true);
    expect(exifRes.width).toBe(400);
    expect(exifRes.height).toBe(1200);
    expect(exifRes.slices).toHaveLength(3);
    const exifHashes = new Set(exifRes.slices.map((s) => createHash("sha256").update(s.data).digest("hex")));
    expect(exifHashes.size).toBe(3);

    expect(readdirSync(tmp)).toEqual([]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("100x SSRF & Design DNA: IPv6 8-hextet normalization blocks non-canonical private addresses; extractImageDesignDna extracts palette & polarity", async () => {
  // Non-canonical IPv6 loopback, mapped IPv4, NAT64, 6to4, Teredo, ULA, link-local
  for (const ip of [
    "0:0:0:0:0:0:0:1",
    "0000::0001",
    "::ffff:7f00:0001",
    "::ffff:127.0.0.1",
    "::ffff:a9fe:a9fe",
    "64:ff9b::10.0.0.1",
    "64:ff9b::0a00:0001",
    "2002:7f00:0001::1",
    "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "100.64.0.1",
  ]) {
    expect(isPrivateAddress(ip)).toBe(true);
  }
  for (const pub of ["93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    expect(isPrivateAddress(pub)).toBe(false);
  }

  // Design DNA extraction when magick is available
  const slicer = canSpawn ? findSlicer() : null;
  if (slicer) {
    const workDir = mkdtempSync(join(tmpdir(), "design-dna-"));
    try {
      const darkPath = join(workDir, "dark.png");
      const gen = spawnSync(slicer.bin, [
        "-size", "200x160", "xc:#0a0a0f",
        "-fill", "#3b82f6", "-draw", "rectangle 20,20 70,50",
        darkPath,
      ]);
      expect(gen.status).toBe(0);
      const dna = await extractImageDesignDna(readFileSync(darkPath), { slicer });
      expect(dna).not.toBeNull();
      expect(dna.width).toBe(200);
      expect(dna.height).toBe(160);
      expect(dna.polarity).toBe("dark");
      expect(dna.palette.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
});
