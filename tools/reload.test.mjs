#!/usr/bin/env bun
// tools/reload.mjs with a fake clock and fake file stats: no files, no server.
import { test, expect } from "bun:test";
import { createReloader, signature } from "./reload.mjs";

/** Two fake files, a clock, and a reloader whose load() returns the "contents" of the catalog. */
function setup({ checkEvery = 1_000, settle = 500 } = {}) {
  let t = 10_000;
  const files = { "/c/catalog.json": { mtimeMs: 1_000, size: 10 }, "/c/search-index.json": { mtimeMs: 1_100, size: 20 } };
  const stat = (f) => {
    if (!files[f]) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return files[f];
  };
  const logs = [];
  const applied = [];
  let loads = 0;
  let broken = false;
  const r = createReloader({
    files: Object.keys(files),
    load: () => {
      loads++;
      if (broken) throw new Error("bad JSON");
      return { summary: `v${files["/c/catalog.json"].size}`, size: files["/c/catalog.json"].size };
    },
    apply: (st) => applied.push(st.size),
    checkEvery,
    settle,
    now: () => t,
    stat,
    log: (line) => logs.push(line),
  });
  const write = (f, size) => (files[f] = { mtimeMs: t, size });
  return {
    r,
    files,
    logs,
    applied,
    loads: () => loads,
    write,
    tick: (ms) => (t += ms),
    breakLoad: (v) => (broken = v),
  };
}

test("signature: mtime and size of every file, null when one is missing", () => {
  const stat = (f) => ({ "/a": { mtimeMs: 1, size: 2 }, "/b": { mtimeMs: 3, size: 4 } })[f] ?? (() => { throw new Error("ENOENT"); })();
  expect(signature(["/a", "/b"], stat)).toBe("1:2|3:4");
  expect(signature(["/a", "/x"], stat)).toBeNull();
});

test("unchanged files: no load, however often a request checks", () => {
  const s = setup();
  for (let n = 0; n < 5; n++) {
    s.tick(2_000);
    expect(s.r.check()).toBe(false);
  }
  expect(s.loads()).toBe(0);
  expect(s.logs).toEqual([]);
});

test("a change loads once both files have settled, and is applied whole", () => {
  const s = setup();
  s.tick(2_000);
  s.write("/c/catalog.json", 11);
  s.tick(1_000);
  s.write("/c/search-index.json", 21); // the build writes the index after the catalog
  s.tick(100);
  expect(s.r.check()).toBe(false); // written 100 ms ago: still settling
  expect(s.loads()).toBe(0);
  s.tick(1_000);
  expect(s.r.check()).toBe(true);
  expect(s.applied).toEqual([11]);
  expect(s.logs).toHaveLength(1);
  expect(s.logs[0]).toMatch(/^design-resources: reloaded v11 in \d+ ms$/);
  s.tick(2_000);
  expect(s.r.check()).toBe(false); // the loaded files again: nothing to do
  expect(s.loads()).toBe(1);
});

test("checks are rate-limited to one per checkEvery", () => {
  const s = setup();
  s.tick(2_000);
  expect(s.r.check()).toBe(false);
  s.write("/c/catalog.json", 12);
  s.tick(600); // settled, but the last check was 600 ms ago
  expect(s.r.check()).toBe(false);
  expect(s.loads()).toBe(0);
  s.tick(500);
  expect(s.r.check()).toBe(true);
});

test("a failed load keeps the old state, logs one line and is not retried until the files change", () => {
  const s = setup();
  s.breakLoad(true);
  s.write("/c/catalog.json", 13);
  for (let n = 0; n < 4; n++) {
    s.tick(2_000);
    expect(s.r.check()).toBe(false);
  }
  expect(s.loads()).toBe(1);
  expect(s.applied).toEqual([]);
  expect(s.logs).toEqual(["design-resources: reload failed — bad JSON; keeping the loaded catalog"]);
  s.breakLoad(false);
  s.write("/c/catalog.json", 14); // fixed
  s.tick(2_000);
  expect(s.r.check()).toBe(true);
  expect(s.applied).toEqual([14]);
});

test("a missing file is logged once and never loaded", () => {
  const s = setup();
  delete s.files["/c/search-index.json"];
  for (let n = 0; n < 3; n++) {
    s.tick(2_000);
    s.r.check();
  }
  expect(s.loads()).toBe(0);
  expect(s.logs).toHaveLength(1);
  expect(s.logs[0]).toContain("is missing; keeping the loaded catalog");
  s.write("/c/search-index.json", 22);
  s.tick(2_000);
  expect(s.r.check()).toBe(true);
});

test("a change waits for the requests in flight, then swaps when the last one ends", () => {
  const s = setup();
  s.r.begin(); // an async tool waiting on the network
  s.r.begin();
  s.write("/c/catalog.json", 15);
  s.tick(2_000);
  expect(s.r.check()).toBe(false);
  expect(s.loads()).toBe(0);
  s.r.end();
  expect(s.applied).toEqual([]); // one still in flight
  s.r.end();
  expect(s.applied).toEqual([15]); // swapped between requests, without waiting for the next check interval
  expect(s.loads()).toBe(1);
});

test("an optional file (the screenshot manifest) reloads when it appears, changes or goes away, and never blocks a load", () => {
  let t = 10_000;
  const files = { "/c/catalog.json": { mtimeMs: 1_000, size: 10 }, "/c/search-index.json": { mtimeMs: 1_100, size: 20 } };
  const stat = (f) => {
    if (!files[f]) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return files[f];
  };
  let loads = 0;
  const r = createReloader({
    files: ["/c/catalog.json", "/c/search-index.json"],
    optional: ["/c/screenshots.json"],
    load: () => ({ summary: `v${++loads}` }),
    apply: () => {},
    checkEvery: 1_000,
    settle: 500,
    now: () => t,
    stat,
    log: () => {},
  });
  t += 2_000;
  expect(r.check()).toBe(false); // missing from the start: nothing changed, nothing blocked
  files["/c/screenshots.json"] = { mtimeMs: t, size: 5 };
  t += 100;
  expect(r.check({ force: true })).toBe(false); // just written: settling
  t += 1_000;
  expect(r.check()).toBe(true); // appeared
  files["/c/screenshots.json"] = { mtimeMs: t, size: 6 };
  t += 1_000;
  expect(r.check()).toBe(true); // changed
  delete files["/c/screenshots.json"];
  t += 1_000;
  expect(r.check()).toBe(true); // gone: no screenshots, the catalog still loads
  files["/c/catalog.json"] = { mtimeMs: t, size: 11 };
  t += 1_000;
  expect(r.check()).toBe(true); // a required file still reloads without it
  expect(loads).toBe(4);
});
