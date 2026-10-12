#!/usr/bin/env bun
// tools/rebuild.mjs keepStamp: a source file whose only change is its generated_at stamp is put back as it was.
import { test, expect } from "bun:test";
import { keepStamp } from "./rebuild.mjs";

const src = (stamp, items) => JSON.stringify({ source_id: "curated", generated_at: stamp, count: items.length, items }, null, 2) + "\n";

test("a source JSON that differs only in generated_at keeps the old bytes", () => {
  const before = src("2026-10-07T09:41:29.829Z", [{ url: "https://a.dev" }]);
  expect(keepStamp("curated.json", before, src("2026-10-12T10:00:00.000Z", [{ url: "https://a.dev" }]))).toBe(before);
});

test("a real change keeps the new file, stamp included", () => {
  const before = src("2026-10-07T09:41:29.829Z", [{ url: "https://a.dev" }]);
  const after = src("2026-10-12T10:00:00.000Z", [{ url: "https://a.dev" }, { url: "https://b.dev" }]);
  expect(keepStamp("curated.json", before, after)).toBe(after);
  expect(keepStamp("new.json", null, after)).toBe(after); // a new source file
  expect(keepStamp("curated.json", "{broken", after)).toBe(after);
});

test("the markdown beside a source keeps its old text when only the stamp moved", () => {
  const md = (stamp, n) => `# X community\n_Uretildi: ${stamp} · ${n} kaynak_\n`;
  const stamps = ["2026-09-28T21:52:57+00:00", "2026-10-12T10:00:00+00:00"];
  expect(keepStamp("x-community.md", md(stamps[0], 5), md(stamps[1], 5), stamps)).toBe(md(stamps[0], 5));
  expect(keepStamp("x-community.md", md(stamps[0], 5), md(stamps[1], 6), stamps)).toBe(md(stamps[1], 6));
  expect(keepStamp("x-community.md", md(stamps[0], 5), md(stamps[1], 5), null)).toBe(md(stamps[1], 5)); // no stamps known
});
