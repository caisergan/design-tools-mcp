#!/usr/bin/env bun
// The whole offline rebuild in one command (MCP-PLAN Phase 7). No network: it reads the source lists, the caches
// the network steps left (catalog/probe.json, reachability.json, blocklist.json, catalog/corpus/, catalog/metadata/)
// and writes the catalog the MCP server serves. A running server picks the result up without a restart.
//
//   bun tools/rebuild.mjs [--clean]      --clean: build.mjs drops the previous catalog's probe data instead of merging it
//
//   1. tools/source-curated.mjs          ui-design-kaynak-linkleri.md → catalog/sources/curated.json
//   2. harvest/x-ui-harvest/build_central.py   the X harvest → catalog/sources/x-community.json (+ .md); skipped when
//                                        harvest/ is absent (it is private and gitignored)
//      catalog/sources/awesome-lists.json is kept: tools/ingest.mjs <url> refreshes it over the network
//   3. tools/build.mjs                   sources + caches + metadata records → catalog.json, ROUTER.md, llms.txt; then
//                                        (tools/index.mjs) catalog/items/ and catalog/search-index.json
//
// A source producer stamps its file with the time it ran. When nothing else in the file changed, the old file is
// put back, so a rebuild with no source change leaves catalog.json byte-identical.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE, ROOT } from "./lib.mjs";

const HARVEST = join(ROOT, "harvest", "x-ui-harvest", "build_central.py");

const stampOf = (text) => {
  try {
    return JSON.parse(text).generated_at ?? null;
  } catch {
    return null;
  }
};

/**
 * The text to keep for one source file: the old one when the new one differs only in its generated_at stamp
 * (`stamps` = [old, new] of the source's JSON, for the .md beside it), else the new one.
 */
export function keepStamp(name, before, after, stamps = null) {
  if (before === null || before === after) return after;
  if (name.endsWith(".json")) {
    try {
      const a = JSON.parse(before);
      const b = JSON.parse(after);
      return JSON.stringify({ ...a, generated_at: null }) === JSON.stringify({ ...b, generated_at: null }) ? before : after;
    } catch {
      return after;
    }
  }
  const [was, now] = stamps || [];
  return was && now && after.split(now).join(was) === before ? before : after;
}

const snapshot = () => Object.fromEntries(readdirSync(FILE.sources).map((f) => [f, readFileSync(join(FILE.sources, f), "utf8")]));

/** Put back every source file whose only change is its stamp; report which ones really changed. */
function restoreStamps(before) {
  const after = snapshot();
  const changed = [];
  for (const [f, text] of Object.entries(after)) {
    const json = f.replace(/\.[^.]+$/, ".json");
    const stamps = f.endsWith(".json") ? null : [stampOf(before[json] ?? ""), stampOf(after[json] ?? "")];
    const keep = keepStamp(f, before[f] ?? null, text, stamps);
    if (keep !== text) writeFileSync(join(FILE.sources, f), keep);
    else if (before[f] !== text) changed.push(f);
  }
  return changed;
}

function run(label, cmd, args) {
  console.log(`\n== ${label}: ${[cmd, ...args].map((a) => a.replace(ROOT + "/", "")).join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`rebuild stopped: ${label} failed (${r.error?.message || `exit ${r.status}`})`);
    process.exit(r.status || 1);
  }
}

if (import.meta.main) {
  const t = performance.now();
  const before = snapshot();
  run("1 curated source", process.execPath, [join(ROOT, "tools", "source-curated.mjs")]);
  if (existsSync(HARVEST)) run("2 x-community source", "python3", [HARVEST]);
  else console.log(`\n== 2 x-community source: skipped — ${HARVEST.replace(ROOT + "/", "")} is not in this checkout (private, gitignored); catalog/sources/x-community.json stays as it is`);
  const changed = restoreStamps(before);
  console.log(`sources: ${changed.length ? `changed ${changed.join(", ")}` : "no change"} · awesome-lists.json kept (bun tools/ingest.mjs <url> refreshes it over the network)`);
  run("3 catalog, items, search index", process.execPath, [join(ROOT, "tools", "build.mjs"), ...process.argv.slice(2).filter((a) => a === "--clean")]);
  console.log(`\nrebuild done in ${((performance.now() - t) / 1000).toFixed(1)} s — a running MCP server reloads it on its next request`);
}
