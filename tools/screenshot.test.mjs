#!/usr/bin/env bun
// Screenshots (MCP-PLAN 6.6): target selection, the manifest, robots.txt, and the wall / parked / error / blank rules on
// page-fact fixtures. No network, no browser.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScreenshots } from "./lib.mjs";
import { targetProblem, selectTargets, mergeManifest, shotFile, parseRobots, robotsAllows, robotsVerdict, pageProblem, imageProblem, SHOT_MAX } from "./screenshot.mjs";
import PAGES from "./fixtures/screenshot-pages.json";

const entry = (id, extra = {}) => ({
  id,
  url: `https://${id}.dev`,
  domain: `${id}.dev`,
  kind: "site",
  type: "gallery",
  categories: ["inspiration"],
  origins: ["x-community"],
  metadata: "ok",
  mentions: 1,
  probe: { preview: { none: "no og:image" } },
  ...extra,
});

test("targets: visual entries without a usable preview; never repos, disabled hosts, GitHub pages, dead entries or reading/tool types", () => {
  expect(targetProblem(entry("gallery"))).toBeNull();
  for (const type of ["template", "component-library", "block-library", "design-system", "registry", "font-foundry", "icon-set", "asset-library"])
    expect(targetProblem(entry("x", { type }))).toBeNull();
  for (const type of ["article", "course", "tool", "directory", "app", "agent-skill", "design-rules", "plugin"])
    expect(targetProblem(entry("x", { type }))).toBe(`type ${type}`);
  // no record type (or a generator): the first category decides
  expect(targetProblem(entry("x", { type: null, categories: ["motion", "dev-ai-tools"] }))).toBeNull();
  expect(targetProblem(entry("x", { type: "generator", categories: ["color-effects"] }))).toBeNull();
  expect(targetProblem(entry("x", { type: null, categories: ["dev-ai-tools", "components"] }))).toBe("category dev-ai-tools");
  expect(targetProblem(entry("x", { type: null, categories: ["learning"] }))).toBe("category learning");

  expect(targetProblem(entry("x", { probe: { preview: { url: "https://x.dev/og.png", type: "image/png" } } }))).toBe("has a preview image");
  expect(targetProblem(entry("x", { kind: "repo", url: "https://github.com/o/r" }))).toBe("repo");
  for (const url of ["https://land-book.com", "https://www.land-book.com/websites/1", "https://shop.ui8.net", "https://ui8.net/x", "https://www.saasframe.io"])
    expect(targetProblem(entry("x", { url }))).toBe("disabled host");
  expect(targetProblem(entry("x", { kind: "page", url: "https://github.com/o/r/tree/main/apps" }))).toBe("social / code-hosting page");
  expect(targetProblem(entry("x", { url: "https://miaai-lab.github.io/x.html" }))).toBeNull(); // GitHub Pages is a site
  expect(targetProblem(entry("x", { reach: { ok: false, reason: "dead" } }))).toBe("dead");
  expect(targetProblem(entry("x", { reach: { ok: false, reason: "repo-gone" } }))).toBe("dead");
  expect(targetProblem(entry("x", { metadata: "dead" }))).toBe("dead");
  expect(targetProblem(entry("x", { reach: { ok: false, reason: "bot-walled" } }))).toBeNull(); // the page itself decides
});

test("order: curated, awesome-lists, x-community; within each, entries with items or a record first; then mentions; capped", () => {
  const entries = [
    entry("x-plain", { metadata: "blocked", mentions: 9 }),
    entry("x-record", { metadata: "ok" }),
    entry("aw-items", { origins: ["awesome-lists", "x-community"], metadata: "blocked" }),
    entry("aw-plain", { origins: ["awesome-lists"], metadata: "missing" }),
    entry("cu-low", { origins: ["curated"], metadata: "blocked", mentions: 1 }),
    entry("cu-high", { origins: ["curated", "x-community"], metadata: "blocked", mentions: 5 }),
    entry("cu-record", { origins: ["curated"], metadata: "partial", mentions: 0 }),
    entry("repo", { kind: "repo", origins: ["curated"] }),
    entry("tool", { type: "tool", origins: ["curated"] }),
  ];
  const sel = selectTargets(entries, { hasItems: (id) => id === "aw-items" });
  expect(sel.targets.map((t) => t.entry.id)).toEqual(["cu-record", "cu-high", "cu-low", "aw-items", "aw-plain", "x-record", "x-plain"]);
  expect(sel.candidates).toBe(7);
  expect(sel.excluded).toEqual({ repo: 1, "type not visual": 1 });
  expect(sel.targets.every((t) => t.action === "new")).toBe(true);

  const capped = selectTargets(entries, { max: 3 });
  expect(capped.targets.map((t) => t.entry.id)).toEqual(["cu-record", "cu-high", "cu-low"]);
  expect(capped.candidates).toBe(7);
  // --only picks ids, still through the rules
  expect(selectTargets(entries, { only: ["x-plain", "repo"] }).targets.map((t) => t.entry.id)).toEqual(["x-plain"]);
  expect(SHOT_MAX).toBe(300); // decision 5
});

test("resume, --stale and --retry: shot entries are kept unless older than the days given; --retry takes the ones with a reason", () => {
  const now = Date.parse("2026-10-12T12:00:00Z");
  const entries = [entry("fresh"), entry("old"), entry("walled"), entry("new")];
  const manifest = {
    fresh: { file: "sites/fresh.dev/screenshots/fresh.webp", url: "https://fresh.dev", taken_at: "2026-10-10T00:00:00Z", bytes: 1, w: 1280, h: 800 },
    old: { file: "sites/old.dev/screenshots/old.webp", url: "https://old.dev", taken_at: "2026-09-01T00:00:00Z", bytes: 1, w: 1280, h: 800 },
    walled: { file: null, url: "https://walled.dev", taken_at: "2026-10-11T00:00:00Z", reason: "walled", detail: "HTTP 403" },
  };
  const act = (opts) => Object.fromEntries(selectTargets(entries, { manifest, now, ...opts }).targets.map((t) => [t.entry.id, t.action]));
  expect(act({})).toEqual({ fresh: "done", old: "done", walled: "done", new: "new" });
  expect(act({ stale: 30 })).toEqual({ fresh: "done", old: "stale", walled: "done", new: "new" });
  expect(act({ stale: 0 })).toEqual({ fresh: "stale", old: "stale", walled: "stale", new: "new" });
  expect(act({ retry: true })).toEqual({ fresh: "done", old: "done", walled: "retry", new: "new" });
});

test("manifest: a run's rows replace the stored ones of the same ids, the rest stay; the server reads only rows with an image", () => {
  const stored = { b: { file: "sites/b.dev/screenshots/b.webp", url: "https://b.dev", taken_at: "2026-09-01T00:00:00Z", bytes: 9, w: 1280, h: 800 }, c: { file: null, reason: "blank" } };
  const merged = mergeManifest(stored, { a: { file: null, url: "https://a.dev", taken_at: "t", reason: "walled" }, c: { file: "sites/c.dev/screenshots/c.webp", taken_at: "2026-10-12T00:00:00Z", bytes: 5, w: 1280, h: 800 } });
  expect(Object.keys(merged)).toEqual(["a", "b", "c"]);
  expect(merged.b).toEqual(stored.b);
  expect(merged.c.file).toBe("sites/c.dev/screenshots/c.webp");
  expect(shotFile(entry("x", { domain: "x.dev" }))).toBe("sites/x.dev/screenshots/x.webp");

  const dir = mkdtempSync(join(tmpdir(), "shots-"));
  const file = join(dir, "screenshots.json");
  expect(loadScreenshots(file)).toEqual({ shots: new Map(), problem: null }); // missing: no screenshots, no error
  writeFileSync(file, "{not json");
  const bad = loadScreenshots(file);
  expect(bad.shots.size).toBe(0);
  expect(bad.problem).toMatch(/screenshots\.json/);
  writeFileSync(file, JSON.stringify({ ...merged, evil: { file: "../../etc/passwd", taken_at: "2026-10-12T00:00:00Z", bytes: 1 }, abs: { file: "/etc/passwd", taken_at: "2026-10-12T00:00:00Z" } }));
  const { shots, problem } = loadScreenshots(file);
  expect(problem).toBeNull();
  expect([...shots.keys()]).toEqual(["b", "c"]); // a (walled) has no image; evil / abs leave the folder
  expect(shots.get("c")).toEqual({ path: join(dir, "sites/c.dev/screenshots/c.webp"), taken_at: "2026-10-12T00:00:00Z", bytes: 5, w: 1280, h: 800 });
});

test("robots.txt: our group or *, longest match wins, allow on a tie, * and $ patterns; 4xx is no rules, 5xx is no crawl", () => {
  const groups = parseRobots(`
# comment
User-agent: Googlebot
Disallow: /

User-agent: *
User-agent: other
Disallow: /private
Allow: /private/ok
Disallow: /*.pdf$
Disallow: /search?

User-agent: design-tools-catalog
Disallow: /shots-not-welcome
`);
  expect(groups.map((g) => g.agents)).toEqual([["googlebot"], ["*", "other"], ["design-tools-catalog"]]);
  // a group names us: only its rules apply
  expect(robotsAllows(groups, "https://x.dev/private")).toBe(true);
  expect(robotsAllows(groups, "https://x.dev/shots-not-welcome/a")).toBe(false);
  const star = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\nDisallow: /search?\nDisallow: /a$b");
  expect(robotsAllows(star, "https://x.dev/")).toBe(true);
  expect(robotsAllows(star, "https://x.dev/private/x")).toBe(false);
  expect(robotsAllows(star, "https://x.dev/private/ok/y")).toBe(true);
  expect(robotsAllows(star, "https://x.dev/doc.pdf")).toBe(false);
  expect(robotsAllows(star, "https://x.dev/doc.pdf?x=1")).toBe(true);
  expect(robotsAllows(star, "https://x.dev/search?q=1")).toBe(false);
  expect(robotsAllows(star, "https://x.dev/a$b")).toBe(false); // a $ inside the pattern is literal …
  expect(robotsAllows(star, "https://x.dev/a")).toBe(true); // … not "/a, then the end"
  expect(robotsAllows(parseRobots("User-agent: design\nDisallow: /"), "https://x.dev/")).toBe(true); // a token that only overlaps ours is not ours
  expect(robotsAllows(parseRobots("User-agent: *\nDisallow: /"), "https://x.dev/")).toBe(false);
  expect(robotsAllows(parseRobots("User-agent: *\nDisallow:"), "https://x.dev/")).toBe(true); // empty Disallow allows all
  expect(robotsAllows(parseRobots(""), "https://x.dev/anything")).toBe(true);
  expect(robotsAllows(parseRobots("<!doctype html><html>…</html>"), "https://x.dev/")).toBe(true); // an SPA answering 200 with HTML
  expect(robotsVerdict({ status: 404, text: "" }, "https://x.dev/")).toEqual({ ok: true });
  expect(robotsVerdict({ status: 403, text: "" }, "https://x.dev/")).toEqual({ ok: true });
  expect(robotsVerdict({ status: 503, text: "" }, "https://x.dev/")).toMatchObject({ reason: "robots" });
  expect(robotsVerdict({ status: 200, text: "User-agent: *\nDisallow: /" }, "https://x.dev/")).toMatchObject({ reason: "robots", detail: "robots.txt disallows it" });
});

test("page facts → walled / parked / error / blank, or shot (fixtures cut from real pages)", () => {
  for (const [name, { facts, expect: want }] of Object.entries(PAGES)) {
    const got = pageProblem(facts, PAGES[name].entry_url || "", PAGES[name].entry_text || "");
    if (want === null) expect([name, got]).toEqual([name, null]);
    else expect([name, got?.reason]).toEqual([name, want]);
  }
  expect(pageProblem(null)).toMatchObject({ reason: "error" });
});

test("image statistics: one flat color is blank; a page with content is not", () => {
  expect(imageProblem({ w: 1280, h: 800, sd: 0, dominant: 1 })).toMatchObject({ reason: "blank" });
  expect(imageProblem({ w: 1280, h: 800, sd: 0.9, dominant: 0.97 })).toMatchObject({ reason: "blank" }); // near-uniform
  expect(imageProblem({ w: 1280, h: 800, sd: 8, dominant: 0.996 })).toMatchObject({ reason: "blank" }); // a speck on white
  expect(imageProblem({ w: 1280, h: 800, sd: 45.7, dominant: 0.62 })).toBeNull(); // awwwards.com
  expect(imageProblem({ w: 1280, h: 800, sd: 6.2, dominant: 0.93 })).toBeNull(); // dark WebGL demo with a title
  expect(imageProblem(null)).toMatchObject({ reason: "error" });
});
