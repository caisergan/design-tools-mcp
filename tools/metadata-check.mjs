#!/usr/bin/env bun
// Phase 2B record check (MCP-PLAN 2B pipeline step 4), no LLM.
//
//   bun tools/metadata-check.mjs                  every record in catalog/metadata/, then writes catalog/metadata/_review.md
//   bun tools/metadata-check.mjs --id a[,b,…]     these records only (what an extractor session runs; no _review.md, so
//                                                 parallel sessions never write the same file)
//
// Validates each record against catalog/metadata/schema.json (tools/json-schema.mjs) and catalog/taxonomy.json —
// an unknown category / type / element / variant id is an error — and against its catalog entry (id, kind, url,
// related.parent). Normalizes keywords (lowercase, singular, deduped, spelling variants mapped through the taxonomy;
// keywords_manual untouched), stack and elements, and writes them back. Review (not errors): confidence < 0.6, or a
// primary category that disagrees with every source hint. Exit code 1 on any error.
//
//   bun tools/metadata-check.mjs --decide keep|fix|open --id a[,b,…] --note "why"
//                                                 remember a review decision in catalog/metadata/_reviewed.json (no check)
//
// A decision holds for the record as it is (reviewHash): keep (the record is right) and fix (a hand fix in
// catalog/overrides.json covers it) take it off _review.md; open keeps it there with its note. When the record changes —
// re-extracted, or edited by hand — the decision no longer matches and the record is back on the list.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadJSON, saveJSON, saveText } from "./lib.mjs";
import { METADATA_DIR, digestFile, loadRecord, normalizeRecord, recordFile, recordIds, recordProblems, reviewReasons } from "./metadata.mjs";

export const REVIEW_FILE = join(METADATA_DIR, "_review.md");
export const REVIEWED_FILE = join(METADATA_DIR, "_reviewed.json");
export const DECISIONS = ["keep", "fix", "open"];

// What a reviewer judges: a change to any of these reopens the review. Keywords are left out, so a taxonomy change that
// re-normalizes them in place reopens nothing; a re-extraction always changes extracted_at.
const REVIEWED_FIELDS = ["extracted_at", "status", "name", "summary", "description", "type", "categories", "elements", "confidence"];
/** The 16-hex hash a decision is remembered against. */
export const reviewHash = (r) => createHash("sha256").update(JSON.stringify(REVIEWED_FIELDS.map((k) => r?.[k] ?? null))).digest("hex").slice(0, 16);

/**
 * Review rows ({ id, record, reasons }) against remembered decisions ({ id: { decision, note, hash } }) → { rows: what
 * _review.md lists, decided: { keep, fix } counts left off }. An open decision stays on the list with its note; a
 * decision whose hash no longer matches is stale and says so.
 */
export function applyDecisions(rows, decisions = {}) {
  const out = [];
  const decided = { keep: 0, fix: 0 };
  for (const row of rows) {
    const d = decisions[row.id];
    if (!d) out.push(row);
    else if (d.hash !== reviewHash(row.record)) out.push({ ...row, stale: d });
    else if (d.decision === "open") out.push({ ...row, open: d });
    else decided[d.decision] = (decided[d.decision] || 0) + 1;
  }
  return { rows: out, decided };
}

/** The reviewed file with `decision` + `note` set for each record (its current hash and extracted_at). Pure. */
export function decide(file, records, decision, note, { at = new Date().toISOString() } = {}) {
  if (!DECISIONS.includes(decision)) throw new Error(`decision must be one of ${DECISIONS.join(", ")}`);
  if (!note?.trim()) throw new Error("a decision needs a --note that says why");
  const decisions = { ...(file?.decisions || {}) };
  for (const r of records) decisions[r.id] = { decision, note: note.trim(), extracted_at: r.extracted_at, hash: reviewHash(r), decided_at: at };
  const sorted = Object.fromEntries(Object.keys(decisions).sort().map((id) => [id, decisions[id]]));
  return {
    schema_version: 1,
    about: "Review decisions of tools/metadata-check.mjs (_review.md). keep: the record is right · fix: a hand fix in catalog/overrides.json covers it · open: still to do, the note says why. A decision holds while the record's hash matches; a changed record is reviewed again.",
    decisions: sorted,
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Check one parsed record. → { record (normalized), changed, errors, review }. Pure: `entry` is the catalog entry with
 * its source values (loadItems metadata: false), `ids` the catalog ids. The digest's hints_hash fills a missing one.
 */
export function checkRecord(raw, { fileId, entry = null, ids = null, digest = null } = {}) {
  let record = normalizeRecord(raw);
  if (!record.hints_hash && digest?.hints_hash) record = { ...record, hints_hash: digest.hints_hash };
  const errors = recordProblems(record, { fileId, entry, ids });
  return { record, changed: !same(raw, record), errors, review: errors.length ? [] : reviewReasons(record, entry) };
}

/** The _review.md text: one block per record a person should look at. `decided`: counts left off by _reviewed.json. */
export function reviewText(rows, { decided = null } = {}) {
  const lines = ["# Metadata records to review", "", "Written by `bun tools/metadata-check.mjs`: records with confidence < 0.6 or a primary category no source hint supports. Fix the record (or add a hand fix to `catalog/overrides.json`), then remember the decision: `bun tools/metadata-check.mjs --decide keep|fix|open --id <id> --note \"why\"` (`catalog/metadata/_reviewed.json`). A decided record leaves this list until it changes.", ""];
  if (decided) lines.push(`Reviewed and left off: keep ${decided.keep || 0} · fix ${decided.fix || 0}.`, "");
  if (!rows.length) lines.push("No records need review.");
  for (const { id, record, reasons, open, stale } of rows) {
    lines.push(`## ${id}`, "");
    lines.push(`- ${reasons.join(" · ")}`);
    lines.push(`- ${record.name || id} — ${record.summary || "(no summary)"} · type ${record.type || "?"} · categories ${(record.categories || []).join(", ") || "?"} · confidence ${record.confidence}`);
    lines.push(`- ${record.url}`);
    if (open) lines.push(`- open: ${open.note}`);
    if (stale) lines.push(`- reviewed before (${stale.decision}: ${stale.note}), but the record changed since`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

function decideMain(argv, only) {
  const arg = (k) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (!only?.length) throw new Error("--decide needs --id a[,b,…]");
  const missing = only.filter((id) => !existsSync(recordFile(id)));
  if (missing.length) throw new Error(`no record: ${missing.join(", ")}`);
  const file = decide(loadJSON(REVIEWED_FILE), only.map((id) => loadRecord(id)), arg("--decide"), arg("--note"));
  saveJSON(REVIEWED_FILE, file);
  console.log(`${arg("--decide")}: ${only.length} record${only.length > 1 ? "s" : ""} -> catalog/metadata/_reviewed.json (${Object.keys(file.decisions).length} decisions)`);
}

async function main(argv) {
  const at = argv.indexOf("--id");
  const only = at >= 0 ? (argv[at + 1] || "").split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (argv.includes("--decide")) return decideMain(argv, only);
  const { loadItems } = await import("./build.mjs");
  const entries = loadItems({ metadata: false });
  const byId = new Map(entries.map((e) => [e.id, e]));
  const ids = new Set(byId.keys());
  const targets = only || recordIds();
  let failed = 0;
  const review = [];
  for (const id of targets) {
    const f = recordFile(id);
    if (!existsSync(f)) {
      console.log(`✗ ${id}: catalog/metadata/${id}.json does not exist`);
      failed++;
      continue;
    }
    let raw;
    try {
      raw = loadJSON(f);
    } catch (e) {
      console.log(`✗ ${id}: not valid JSON (${e.message})`);
      failed++;
      continue;
    }
    const digest = existsSync(digestFile(id)) ? loadJSON(digestFile(id)) : null;
    const { record, changed, errors, review: why } = checkRecord(raw, { fileId: id, entry: byId.get(id), ids, digest });
    if (changed) saveText(f, JSON.stringify(record, null, 2) + "\n");
    if (errors.length) {
      failed++;
      console.log(`✗ ${id}\n${errors.map((e) => `    ${e}`).join("\n")}`);
      continue;
    }
    console.log(`ok ${id}${changed ? " (normalized)" : ""}${why.length ? ` — review: ${why.join(" · ")}` : ""}`);
    if (why.length) review.push({ id, record, reasons: why });
  }
  if (!only) {
    const { rows, decided } = applyDecisions(review, loadJSON(REVIEWED_FILE)?.decisions);
    saveText(REVIEW_FILE, reviewText(rows, { decided }));
    const stale = rows.filter((r) => r.stale).length;
    const open = rows.filter((r) => r.open).length;
    console.log(`${targets.length} records · ${failed} with errors · ${review.length} to review: ${rows.length} on catalog/metadata/_review.md (${open} open, ${stale} changed since reviewed) · reviewed keep ${decided.keep || 0} · fix ${decided.fix || 0}`);
  } else if (targets.length > 1) console.log(`${targets.length} records · ${failed} with errors · ${review.length} to review`);
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.main) await main(process.argv.slice(2));
