#!/usr/bin/env bun
// catalog.json + corpus → catalog/items/ + catalog/search-index.json and its item descriptions side file,
// search-index.descriptions.json (MCP-PLAN 3.5, brief 25). tools/build.mjs runs it last.
// The MCP server loads the index at startup and builds one in memory when it is missing or was built from another
// catalog (search.mjs catalogFingerprint).
//   bun tools/index.mjs
import { FILE, loadJSON } from "./lib.mjs";
import { buildItems, writeItems, ITEMS_DIR } from "./items.mjs";
import { buildIndex, writeIndexFiles, INDEX_FILE } from "./search.mjs";

export function writeIndex(entries = loadJSON(FILE.catalog)?.items) {
  if (!entries) throw new Error("catalog.json missing — run: bun tools/build.mjs");
  let t = performance.now();
  const byEntry = buildItems(entries);
  writeItems(byEntry);
  const items = [...byEntry.values()].flat();
  console.log(`items ${items.length} in ${byEntry.size} entries -> ${ITEMS_DIR} (${((performance.now() - t) / 1000).toFixed(1)}s)`);
  t = performance.now();
  const index = buildIndex(entries, items);
  const { bytes, descriptionBytes } = writeIndexFiles(index);
  const mb = (n) => (n / 1e6).toFixed(1);
  console.log(`search-index.json ${mb(bytes)} MB (+ item descriptions ${mb(descriptionBytes)} MB, read lazily) · ${index.docs} docs · ${Object.keys(index.postings).length} terms · ${Object.keys(index.pairs || {}).length} pairs (${((performance.now() - t) / 1000).toFixed(1)}s)`);
}

if (import.meta.main) writeIndex();
