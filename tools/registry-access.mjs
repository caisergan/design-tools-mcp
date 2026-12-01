#!/usr/bin/env bun
// Registries the probe saw gated (its first item answered 401/403) are often mixed: free items next to pro ones
// (2026-10-10 samples of 20: reui.io 14 free, shadcn-ui-blocks 6). This checks every item's registry JSON once and
// records which ones install freely, so the build can mark them `access: code` with an install url.
//
//   bun tools/registry-access.mjs --verify <domain>[,<domain>…] [--force]   check each item, write the cache
//   bun tools/registry-access.mjs --all [--force]                           every gated registry with a registry.json
//   bun tools/registry-access.mjs --all-code [--force]                      every remote item of the registries labelled `code`
//   bun tools/registry-access.mjs --unchecked [--dry]                       the `code` registries no run has checked (brief 31)
//
// A registry whose first item was free is labelled `code` as a whole, but some mix in pro items (brief 29, 2026-10-13:
// 6 of 40 random remote `code` items answered 401 — shadcn.io, shadcnstore.com, shadcncraft, shadcnuikit.com).
// --all-code checks each item of those registries that the corpus has no local copy of (a local copy was fetched
// free) and records the gated ones the same way; tools/items.mjs reads the cache for every registry.
//
// --unchecked (brief 31) takes the `code` registries that neither run selected because the probe saw no item JSON next to
// the index (ui.aceternity.com: 277 `code` items, its navbar-mega block answers 401): it finds each one's item layout the
// way get_component does (lib.mjs itemBaseCandidates, in order) and checks every remote name there.
//
// Cache: catalog/corpus/sites/<domain>/registry-access.json { checked_at, base, results: { <registry name>: "code" |
// "gated" }, stats }. A re-run checks only names missing from `results` (transient answers are never recorded).
// Pacing, robots.txt and blocked-host handling come from tools/registry-urls.mjs (createFetcher): a registry whose
// robots.txt disallows its /r/ path (shadcnblocks.com) is not checked and stays gated.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FILE, OUT, isGatedResponse, itemBaseCandidates, loadJSON, pool, saveJSON, slug, encodeItemPath } from "./lib.mjs";
import { paidByMeta, parentsByDomain, registryAccessFile } from "./items.mjs";
import { createFetcher } from "./registry-urls.mjs";

const SITES = join(FILE.corpus, "sites");
const registryOf = (e) => e.probe?.registry || e.probe?.registry_index || e.probe?.registry_root || null;
export const isGatedStatus = (s) => s === 401 || s === 402 || s === 403;

/**
 * "code" for a 200 registry-item JSON, "gated" for 401/402/403 or a JSON error that names a licence / login wall (the rule
 * get_component reads an answer by: lib.mjs isGatedResponse — shadcnexamples.com answers 404 "Authentication is required for
 * the pro components"), null for anything to retry or not understood.
 */
export function accessVerdict(res) {
  if (isGatedStatus(res?.status)) return "gated";
  if (res?.status && res.status !== 200 && /json/i.test(res.type || "") && isGatedResponse(res.status, res.text || "")) return "gated";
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
    const list = (Array.isArray(data) ? data : data?.items || []).filter((r) => typeof r?.name === "string");
    const names = list.filter((r) => !paidByMeta(r.meta)).map((r) => r.name);
    const remote = [...new Set(names)].filter((n) => !existsSync(join(sites, domain, "items", `${slug(n)}.json`)));
    const base = typeof reg.item_base === "string" && /^https?:\/\//i.test(reg.item_base) ? reg.item_base.replace(/\/+$/, "") : reg.url.replace(/\/[^/]+\.json$/, "");
    if (remote.length) out.push({ domain, base, names: remote });
  }
  return out;
}

// owner decision (catalog/scrapling-hosts.json `enabled: false`), kept here too so a missing file never opens them
const DISABLED_HOSTS = ["land-book.com", "ui8.net", "saasframe.io"];
/** The hosts never fetched: the built-in list and every `enabled: false` host of catalog/scrapling-hosts.json. */
export function disabledHosts(file = join(OUT, "scrapling-hosts.json")) {
  let cfg = {};
  try {
    cfg = loadJSON(file, {}) || {};
  } catch {
    /* unreadable: the built-in list still holds */
  }
  return [...new Set([...DISABLED_HOSTS, ...Object.entries(cfg).filter(([, e]) => e?.enabled === false).map(([h]) => h.toLowerCase().replace(/^www\./, ""))])];
}
const hostIn = (url, hosts) => {
  const h = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  return hosts.find((d) => h === d || h.endsWith(`.${d}`)) || null;
};

/**
 * `code` registries no run has checked (brief 31) → [{ domain, index, base, names, paid }]: a corpus registry.json, no
 * registry-access.json, the probe's registry not gated. --all-code takes only the ones whose probe saw item JSON answer 200
 * next to the index; one whose probe got a 404 or no answer there fell through although get_component finds its layout
 * live. `base` is that index folder when the probe saw it serve items, else null (the run finds the layout). `names` are
 * the remote ones (no local item copy) that are not gated already by their own paid label (`paid` counts those).
 * A host catalog/scrapling-hosts.json disables is left out.
 */
export function uncheckedRegistries(entries, { sites = SITES, disabled = disabledHosts() } = {}) {
  const out = [];
  for (const [domain, parent] of parentsByDomain(entries)) {
    const reg = registryOf(parent);
    if (!reg?.url || isGatedStatus(reg.item_status) || hostIn(reg.url, disabled)) continue;
    const file = join(sites, domain, "registry.json");
    if (!existsSync(file) || existsSync(join(sites, domain, "registry-access.json"))) continue;
    const data = loadJSON(file);
    const list = (Array.isArray(data) ? data : data?.items || []).filter((r) => typeof r?.name === "string");
    const remote = list.filter((r) => !existsSync(join(sites, domain, "items", `${slug(r.name)}.json`)));
    const names = [...new Set(remote.filter((r) => !paidByMeta(r.meta)).map((r) => r.name))];
    const paid = new Set(remote.filter((r) => paidByMeta(r.meta)).map((r) => r.name)).size;
    const index = reg.url;
    if (names.length) out.push({ domain, index, base: reg.item_status === 200 ? index.replace(/\/[^/]+\.json$/, "") : null, names, paid });
  }
  return out;
}

/**
 * The folder a registry serves its item JSON from, found the way get_component does: each layout of itemBaseCandidates in
 * order, for up to `tries` names, until one answers item JSON (200) or a licence wall (401/402/403). → { base } or
 * { base: null, why } (robots.txt, nothing answered). `scope` is a createFetcher scope.
 */
export async function findItemBase(index, names, scope, { tries = 3 } = {}) {
  const seen = new Map(); // status → count, for the report
  for (const name of names.slice(0, tries))
    for (const base of itemBaseCandidates(index)) {
      const url = `${base}/${encodeItemPath(name)}.json`;
      const ok = await scope.allowed(url);
      if (ok === "retry") return { base: null, why: "robots.txt unreadable — retry later" };
      if (!ok) {
        seen.set("robots", (seen.get("robots") || 0) + 1);
        continue;
      }
      const res = await scope.request(url);
      if (accessVerdict(res)) return { base };
      const k = res.error || `http ${res.status}`;
      seen.set(k, (seen.get(k) || 0) + 1);
    }
  const what = [...seen].map(([k, n]) => `${k} ×${n}`).join(", ");
  return { base: null, why: seen.has("robots") && seen.size === 1 ? "robots.txt disallows every item layout" : `no layout serves item JSON (${what || "nothing asked"})` };
}

const normAccessBase = (u) => String(u || "").replace(/^http:\/\//i, "https://").replace(/\/+$/, "");

async function verifyDomain({ domain, base, names }, fetcher, { force = false, label = "gated" } = {}) {
  const file = registryAccessFile(domain);
  const cache = !force && existsSync(file) ? loadJSON(file) : null;
  const results = cache && normAccessBase(cache.base) === normAccessBase(base) && cache.results ? { ...cache.results } : {};
  const todo = names.filter((n) => !Object.hasOwn(results, n));
  const scope = fetcher.scope();
  const t = performance.now();
  const robots = todo.length ? await scope.allowed(`${base}/${encodeItemPath(todo[0])}.json`) : true;
  let unfinished = 0;
  // a checkpoint every 250 answers: a run stopped half-way through a big registry (shadcn.io: 7.8k) resumes from it
  const checkpoint = () => saveJSON(file, { checked_at: new Date().toISOString(), base, results, stats: { names: names.length, partial: true } });
  if (robots === true) {
    let done = 0;
    await Promise.all(
      todo.map(async (n) => {
        const v = accessVerdict(await scope.request(`${base}/${encodeItemPath(n)}.json`));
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
  const fetcher = createFetcher({ inflight: 2 }); // ≤ 2 starts per second per host, 2 open at once (shadcn.io answers in ~2 s)
  if (process.argv.includes("--unchecked")) {
    const regs = uncheckedRegistries(entries);
    console.error(`unchecked code registries: ${regs.length} · ${regs.reduce((t, r) => t + r.names.length, 0)} names`);
    if (process.argv.includes("--dry")) {
      for (const r of regs) console.log(`${r.domain}: ${r.names.length} names${r.paid ? ` (+${r.paid} paid by meta)` : ""} · ${r.base ? `base ${r.base}` : `layout unknown (index ${r.index})`}`);
      process.exit(0);
    }
    await pool(regs, 4, async (r) => {
      let base = r.base;
      if (!base) {
        const found = await findItemBase(r.index, r.names, fetcher.scope());
        if (!found.base) return console.log(`${r.domain}: ${r.names.length} names · not checked: ${found.why} · stays code`);
        base = found.base;
        console.error(`  ${r.domain}: item layout ${base}`);
      }
      return verifyDomain({ domain: r.domain, base, names: r.names }, fetcher, { label: "code" });
    });
    process.exit(0);
  }
  let regs = allCode ? codeRegistries(entries) : gatedRegistries(entries);
  const onlySet = new Set(String(arg("only") || "").split(",").map((s) => s.trim()).filter(Boolean));
  if (onlySet.size) regs = regs.filter((r) => onlySet.has(r.domain));
  if (allCode) console.error(`code registries with remote items: ${regs.length} · ${regs.reduce((t, r) => t + r.names.length, 0)} names`);
  else if (!process.argv.includes("--all") && !onlySet.size) {
    const want = new Set(String(arg("verify") || "").split(",").filter(Boolean));
    if (!want.size) {
      console.error("usage: bun tools/registry-access.mjs --verify <domain>[,…] | --all | --all-code [--only=<domain>,…] [--force]");
      console.error(`gated registries with a registry.json: ${regs.map((r) => `${r.domain} (${r.names.length})`).join(", ")}`);
      process.exit(1);
    }
    regs = regs.filter((r) => want.has(r.domain));
  }
  await pool(regs, 4, (r) => verifyDomain(r, fetcher, { force, label: allCode ? "code" : "gated" }));
}
