#!/usr/bin/env bun
// Preview images (MCP-PLAN 6.5): og:image extraction, the crawl digest's image, and the rules get_resource include_preview
// fetches and embeds under. No network: DNS and fetch are stubbed.
import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { spawn } from "node:child_process";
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
  convertImage,
  embedPreview,
  CONVERT_INPUT_MAX,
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
