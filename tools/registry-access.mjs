#!/usr/bin/env bun
// Registries the probe saw gated (its first item answered 401/403) are often mixed: free items next to pro ones
// (2026-10-10 samples of 20: reui.io 14 free, shadcn-ui-blocks 6). This checks every item's registry JSON once and
// records which ones install freely, so the build can mark them `access: code` with an install url.
//
//   bun tools/registry-access.mjs --verify <domain>[,<domain>…] [--force]   check each item, write the cache
//   bun tools/registry-access.mjs --all [--force]                           every gated registry with a registry.json
//   bun tools/registry-access.mjs --all-code [--force]                      every remote item of the registries labelled `code`
//
// A registry whose first item was free is labelled `code` as a whole, but some mix in pro items (brief 29, 2026-10-13:
// 6 of 40 random remote `code` items answered 401 — shadcn.io, shadcnstore.com, shadcncraft, shadcnuikit.com).
// --all-code checks each item of those registries that the corpus has no local copy of (a local copy was fetched
// free) and records the gated ones the same way; tools/items.mjs reads the cache for every registry.
//
// Cache: catalog/corpus/sites/<domain>/registry-access.json { checked_at, base, results: { <registry name>: "code" |
// "gated" }, stats }. A re-run checks only names missing from `results` (transient answers are never recorded).
// Pacing, robots.txt and blocked-host handling come from tools/registry-urls.mjs (createFetcher): a registry whose
// robots.txt disallows its /r/ path (shadcnblocks.com) is not checked and stays gated.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FILE, loadJSON, pool, saveJSON, slug } from "./lib.mjs";
import { parentsByDomain, registryAccessFile } from "./items.mjs";
import { createFetcher } from "./registry-urls.mjs";

const SITES = join(FILE.corpus, "sites");
const registryOf = (e) => e.probe?.registry || e.probe?.registry_index || e.probe?.registry_root || null;
export const isGatedStatus = (s) => s === 401 || s === 402 || s === 403;

/** "code" for a 200 registry-item JSON, "gated" for 401/402/403, null for anything to retry or not understood. */
export function accessVerdict(res) {
  if (isGatedStatus(res?.status)) return "gated";
  if (res?.status !== 200) return null;
  try {
    const j = JSON.parse(res.text || "");
    return j && typeof j === "object" && typeof j.name === "string" ? "code" : null;
  } catch {
    return null;
  }
}

/** Gated registries with a corpus registry.json → [{ domain, base, names }]. */
export function gatedRegistries(entries) {
  const out = [];
  for (const [domain, parent] of parentsByDomain(entries)) {
    const reg = registryOf(parent);
    if (!reg?.url || !isGatedStatus(reg.item_status)) continue;
    const file = join(SITES, domain, "registry.json");
    if (!existsSync(file)) continue;
    const data = loadJSON(file);
    const names = (Array.isArray(data) ? data : data?.items || []).map((r) => r?.name).filter((n) => typeof n === "string");
    out.push({ domain, base: reg.url.replace(/\/[^/]+\.json$/, ""), names: [...new Set(names)] });
  }
  return out;
}

/**
 * Registries labelled `code` (their first item answered 200) → [{ domain, base, names }]: the names of the corpus
 * registry.json that have no local item copy, i.e. the ones get_component and installs fetch from the registry.
 */
export function codeRegistries(entries, { sites = SITES } = {}) {
  const out = [];
  for (const [domain, parent] of parentsByDomain(entries)) {
    const reg = registryOf(parent);
    if (!reg?.url || reg.item_status !== 200) continue;
    const file = join(sites, domain, "registry.json");
    if (!existsSync(file)) continue;
    const data = loadJSON(file);
    const names = (Array.isArray(data) ? data : data?.items || []).map((r) => r?.name).filter((n) => typeof n === "string");
    const remote = [...new Set(names)].filter((n) => !existsSync(join(sites, domain, "items", `${slug(n)}.json`)));
    if (remote.length) out.push({ domain, base: reg.url.replace(/\/[^/]+\.json$/, ""), names: remote });
  }
  return out;
}

async function verifyDomain({ domain, base, names }, fetcher, { force = false, label = "gated" } = {}) {
  const file = registryAccessFile(domain);
  const cache = !force && existsSync(file) ? loadJSON(file) : null;
  const results = cache?.base === base && cache.results ? { ...cache.results } : {};
  const todo = names.filter((n) => !Object.hasOwn(results, n));
  const scope = fetcher.scope();
  const t = performance.now();
  const robots = todo.length ? await scope.allowed(`${base}/${encodeURIComponent(todo[0])}.json`) : true;
  let unfinished = 0;
  // a checkpoint every 250 answers: a run stopped half-way through a big registry (shadcn.io: 7.8k) resumes from it
  const checkpoint = () => saveJSON(file, { checked_at: new Date().toISOString(), base, results, stats: { names: names.length, partial: true } });
  if (robots === true) {
    let done = 0;
    await Promise.all(
      todo.map(async (n) => {
        const v = accessVerdict(await scope.request(`${base}/${encodeURIComponent(n)}.json`));
        if (v) results[n] = v;
        else unfinished++;
        if (++done % 250 === 0) {
          console.error(`  ${domain}: ${done}/${todo.length}`);
          checkpoint();
        }
      }),
    );
  } else unfinished = todo.length;
  const vals = Object.values(results);
  const stats = { names: names.length, code: vals.filter((v) => v === "code").length, gated: vals.filter((v) => v === "gated").length, unfinished, requests: scope.requests() };
  if (robots === true) saveJSON(file, { checked_at: new Date().toISOString(), base, results, stats });
  const why = robots === false ? ` · robots.txt disallows the registry path — not checked, stays ${label}` : robots === "retry" ? " · robots.txt unreadable — retry later" : "";
  console.log(`${domain}: ${names.length} names · checked ${todo.length} · free ${stats.code} · gated ${stats.gated} · unfinished ${unfinished} · requests ${stats.requests} · ${((performance.now() - t) / 1000).toFixed(0)}s${why}`);
  return stats;
}

if (import.meta.main) {
  const arg = (k) => {
    const eq = process.argv.find((a) => a.startsWith(`--${k}=`));
    if (eq) return eq.slice(k.length + 3);
    const i = process.argv.indexOf(`--${k}`);
    return i >= 0 ? process.argv[i + 1] || "" : "";
  };
  const force = process.argv.includes("--force");
  const entries = loadJSON(FILE.catalog)?.items || [];
  const allCode = process.argv.includes("--all-code");
  let regs = allCode ? codeRegistries(entries) : gatedRegistries(entries);
  if (allCode) console.error(`code registries with remote items: ${regs.length} · ${regs.reduce((t, r) => t + r.names.length, 0)} names`);
  else if (!process.argv.includes("--all")) {
    const want = new Set(String(arg("verify") || "").split(",").filter(Boolean));
    if (!want.size) {
      console.error("usage: bun tools/registry-access.mjs --verify <domain>[,…] | --all | --all-code [--force]");
      console.error(`gated registries with a registry.json: ${regs.map((r) => `${r.domain} (${r.names.length})`).join(", ")}`);
      process.exit(1);
    }
    regs = regs.filter((r) => want.has(r.domain));
  }
  const fetcher = createFetcher({ inflight: 2 }); // ≤ 2 starts per second per host, 2 open at once (shadcn.io answers in ~2 s)
  await pool(regs, 4, (r) => verifyDomain(r, fetcher, { force, label: allCode ? "code" : "gated" }));
}
