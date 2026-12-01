#!/usr/bin/env bun
// Sweep the catalog for entries the MCP cannot read, and mark them.
//
// Reachable, from the MCP's point of view, means at least one of:
//   · a local corpus copy the server can serve offline,
//   · for repos: SKILL.md, or the README whatever its file name (tools/readme.mjs), on raw.githubusercontent.com,
//   · a shadcn registry whose item JSON (or inline item payload) answers without auth,
//   · llms.txt / llms-full.txt served as text (not the SPA's HTML catch-all).
// Everything else is marked `unreadable:<reason>` — reason ∈ no-endpoint, gated, bot-walled,
// dead, repo-gone — and shows up in catalog.json (`reach`), ROUTER.md and every MCP answer,
// so an agent can hand the URL to the user instead of spending a fetch on it. `repo-gone` means the repository does not
// exist (its github.com page answers 404, or 451 for a legal block); a repo that exists with neither README nor SKILL.md
// is `no-endpoint`.
//
//   bun tools/prune.mjs                                 report only, whole catalog
//   bun tools/prune.mjs --category components           report one category (taxonomy id)
//   bun tools/prune.mjs --apply                          write catalog/reachability.json + rebuild
//   bun tools/prune.mjs --delete [--reasons dead,gated]  also drop them from the catalog
//   bun tools/prune.mjs --report [--list]                no network: unreadable marks vs what an agent still meets
//   bun tools/prune.mjs --apply --only <id>[,<id>…]      sweep and mark only these entries (the other marks stay)
//
// Requests go through tools/probe.mjs politeFetcher: hosts catalog/scrapling-hosts.json disables are never fetched (their
// entries are marked bot-walled), robots.txt is read once per host, ≤ 2 requests/s per host, a host is stopped after
// 3× 403/429 (it then counts as walled), and a url is fetched once per run (pages of one domain share their checks).
// Marks are the default; --delete is the opt-in hammer. It writes catalog/blocklist.json,
// which build.mjs honours, and it removes a domain wholesale only when every one of its
// entries is unreadable.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { FILE, loadJSON, saveJSON, pool, repoParts, itemBaseCandidates, isGatedResponse, readCapped, encodeItemPath } from "./lib.mjs";
import { loadItems, render } from "./build.mjs";
import { disabledHost } from "./crawl.mjs";
import { loadHosts } from "./scrapling-backend.mjs";
import { politeFetcher } from "./probe.mjs";
import { createFetcher } from "./registry-urls.mjs";
import { ITEMS_DIR } from "./items.mjs";
import { loadTree, githubClient } from "./repo-trees.mjs";
import { findReadme, githubReadmeApi } from "./readme.mjs";
import { isChallenge } from "./sitemaps.mjs";

const UA = "Mozilla/5.0 (compatible; design-tools-mcp/1.0)";
const TIMEOUT = 15_000;
// only these answers are read in full (llms.txt, registry and item JSON, README / SKILL.md, robots.txt): a homepage
// needs its status, and a run keeps every answer for the pages of the same domain
const KEEP_BODY = /\.(txt|json|md)$/i;

const corpusDir = (it) => {
  if (it.kind === "repo") {
    const rp = repoParts(it.url);
    return rp ? join(FILE.corpus, "repos", `${rp.owner}__${rp.repo}`) : null;
  }
  return join(FILE.corpus, "sites", it.domain);
};

export function corpusHit(it) {
  const dir = corpusDir(it);
  if (!dir || !existsSync(dir)) return null;
  // registry.json alone is only a list of names — the source still has to come over the wire.
  const names = it.kind === "repo" ? ["SKILL.md", "README.md"] : ["llms.txt", "llms-full.txt"];
  for (const f of names) {
    const p = join(dir, f);
    if (existsSync(p) && statSync(p).size > 0) return f;
  }
  const src = join(dir, "src");
  if (existsSync(src) && readdirSync(src).length) return "src/";
  return null;
}

const isHtml = (body, contentType = "") =>
  /text\/html/i.test(contentType) || /^\s*(?:<!doctype html|<html)/i.test(body);

const CHECKPOINT_RE =
  /vercel security checkpoint|_vercel\/security|we['’]?re verifying your browser|security checkpoint|cf-chl-|challenge-platform|cf-turnstile|captcha-delivery|px-captcha|just a moment|checking your browser|verify (?:you are|that you are) human|enable javascript and cookies|attention required|aws waf|bot protection/i;

/** A bot-wall / WAF challenge answer: challenge headers, challenge pages, or HTTP 429 HTML / security checkpoint bodies. */
export function isBotChallenge(r) {
  if (!r || r.ok) return false;
  if (r.challenge) return true;
  const text = String(r.text || "").slice(0, 20_000);
  if (isChallenge(text, r.status)) return true;
  if (r.status === 429) {
    if (CHECKPOINT_RE.test(text)) return true;
    if (isHtml(text, r.type)) return true;
  }
  if ((r.status === 403 || r.status === 503) && CHECKPOINT_RE.test(text)) return true;
  return false;
}

/** One GET → { status, ok, type, text, challenge } or { status: 0, ok: false, error }. */
async function fetchText(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": UA },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const headerChallenge =
      /challenge/i.test(res.headers.get("cf-mitigated") || "") ||
      /challenge/i.test(res.headers.get("x-vercel-mitigated") || "") ||
      /challenge|captcha/i.test(res.headers.get("x-amzn-waf-action") || "");
    const type = res.headers.get("content-type") || "";
    let text = "";
    if (KEEP_BODY.test(new URL(url).pathname)) {
      // a body that never arrives is no answer, not an empty file
      try {
        text = await res.text();
      } catch (e) {
        return { status: 0, ok: false, error: `body: ${e.name === "TimeoutError" ? "timeout" : "network"}` };
      }
    } else if (res.status === 429 || res.status === 403 || res.status === 503) {
      // read a capped head on challenge-prone statuses so Vercel Security Checkpoint / WAF HTML bodies are detected
      text = (await readCapped(res, 16_384).catch(() => ({ text: "" }))).text;
    } else await res.body?.cancel().catch(() => {});
    const challenge = headerChallenge || isBotChallenge({ status: res.status, ok: res.ok, type, text });
    return { status: res.status, ok: res.ok, challenge, type, text, finalUrl: res.url || url };
  } catch (e) {
    return { status: 0, ok: false, error: e.name === "TimeoutError" ? "timeout" : "network" };
  }
}

/**
 * The sweep's fetch: politeFetcher over `get`. A url it did not fetch reads as an answer the old rules understand —
 * a host stopped after 403/429s (or whose robots.txt answered 403/429) as that status, a network failure as 0 —
 * while a robots.txt 5xx is marked `robotsError` instead of being forged as a homepage 5xx, and a refusal
 * (robots.txt, a disabled host) reads as `refused`, which says nothing about the host.
 */
export function sweepFetcher({ get = fetchText, hosts, fetcher, wait } = {}) {
  const walledHosts = new Set();
  const homeCache = new Map();
  const hostOf = (url) => {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  };
  const trackedGet = async (url) => {
    const r = await get(url);
    if (isBotChallenge(r)) {
      const h = hostOf(url);
      if (h) walledHosts.add(h);
    }
    return r;
  };
  const polite = politeFetcher(trackedGet, {
    ...(hosts ? { hosts } : {}),
    ...(fetcher ? { fetcher } : wait ? { fetcher: createFetcher({ get: trackedGet, wait }) } : {}),
  });
  const fn = async (url) => {
    const r = await polite(url);
    if (r.refused) return { status: 0, ok: false, refused: r.refused, error: r.error };
    if (r.stopped !== undefined) {
      const robotsErr = /^robots\.txt unreadable\b/i.test(r.error || "");
      const host = hostOf(url);
      if (robotsErr && r.stopped >= 500) {
        return { status: 0, ok: false, robotsError: r.stopped, error: r.error };
      }
      const isWalled =
        r.stopped === 403 ||
        (r.stopped === 429 && (walledHosts.has(host) || /^\d+× 429\b/.test(r.error || "")));
      return { status: r.stopped, ok: false, challenge: isWalled, error: r.error };
    }
    return r;
  };
  // Single-request homepage liveness fallback when /robots.txt returns 5xx (only when we have a caller-usable `get`).
  if (!fetcher || get !== fetchText) {
    const activeHosts = hosts || loadHosts();
    fn.checkHome = (url) => {
      if (!homeCache.has(url)) {
        homeCache.set(
          url,
          (async () => {
            const off = disabledHost(url, activeHosts);
            if (off) return { status: 0, ok: false, refused: "disabled", error: `host disabled in catalog/scrapling-hosts.json (${off})` };
            return trackedGet(url);
          })(),
        );
      }
      return homeCache.get(url);
    };
  }
  return fn;
}

/** A wall, not a 404 page that merely mentions the word "unauthorized" in its HTML shell. */
const looksGated = (r) => {
  if (r.status === 401) return true;
  const json = /json/i.test(r.type || "") || /^\s*[{[]/.test(r.text || "");
  return json && isGatedResponse(r.status, r.text);
};

/** Where a registry's item JSON lives (lib.mjs resolveItemBase, through the sweep's fetch). */
async function itemBase(get, indexUrl, first) {
  for (const base of itemBaseCandidates(indexUrl)) {
    const r = await get(`${base}/${encodeItemPath(first)}.json`);
    if (r.status === 401 || r.status === 403) return { base, gated: r.status };
    if (!r.ok) {
      if (looksGated(r)) return { base, gated: r.status };
      continue;
    }
    if (!/json/i.test(r.type || "")) continue;
    try {
      return { base, data: JSON.parse(r.text) };
    } catch {
      /* try the next layout */
    }
  }
  return null;
}

/** Registries publish items either inline in the index or as one JSON per item, behind an auth wall or not. */
async function registryCheck(it, get) {
  const p = it.probe || {};
  const reg = p.registry || p.registry_index || p.registry_root;
  if (!reg) return null;
  const idx = await get(reg.url);
  if (idx.refused) return { state: "unreadable", detail: `${reg.url} -> ${idx.error}` };
  if (!idx.ok)
    return {
      state: isBotChallenge(idx) || idx.status === 403 ? "challenge" : looksGated(idx) ? "gated" : "dead",
      detail: `${reg.url} -> ${idx.status || idx.error}`,
    };
  let items;
  try {
    const j = JSON.parse(idx.text);
    items = Array.isArray(j) ? j : j.items || [];
  } catch {
    return { state: "unreadable", detail: `${reg.url} -> not JSON` };
  }
  if (!items.length) return { state: "empty", detail: `${reg.url} -> 0 items` };
  const inline = items.some((c) => (c?.files || []).some((f) => typeof f?.content === "string") || c?.cssVars || c?.css);
  if (inline) return { state: "ok", how: "registry inline", detail: `${items.length} items inline` };
  const first = items.find((c) => c?.name)?.name;
  if (!first) return { state: "empty", detail: `${reg.url} -> items carry no name` };
  const found = await itemBase(get, reg.url, first);
  if (found?.data) return { state: "ok", how: "registry item", detail: `${items.length} items, ${first}.json served` };
  if (found?.gated) return { state: "gated", detail: `${first}.json -> HTTP ${found.gated}` };
  return { state: "no-items", detail: `${items.length} items, no public item JSON (${first}.json)` };
}

async function llmsCheck(it, get) {
  const p = it.probe || {};
  const urls = [];
  for (const f of ["llms.txt", "llms-full.txt"]) {
    const probed = f === "llms-full.txt" ? p.llms_full?.url : p.llms?.url;
    const guess = it.kind !== "repo" && it.domain !== "github.com" ? `https://${it.domain}/${f}` : null;
    for (const u of [probed, guess]) if (u && !urls.includes(u)) urls.push(u);
  }
  const detail = [];
  let gated = false;
  let challenge = false;
  for (const url of urls) {
    const r = await get(url);
    if (r.ok && r.text.trim() && !isHtml(r.text, r.type))
      return { state: "ok", how: "llms.txt", detail: `${url} (${r.text.length} chars)` };
    const wall = !r.ok && looksGated(r);
    const bot = !wall && (isBotChallenge(r) || (!r.ok && r.status === 403));
    if (bot) challenge = true;
    if (wall) gated = true;
    detail.push(
      `${url} -> ${r.ok ? (r.text.trim() ? "html" : "empty") : r.status || r.error}${wall ? " (login/licence)" : bot ? " (bot challenge)" : ""}`,
    );
  }
  return { state: gated ? "gated" : challenge ? "challenge" : "no-llms", detail: detail.join("; ") };
}

/**
 * Can the MCP read this entry? `get` is the run's sweepFetcher; a disabled host is walled without a request. An
 * "unreadable" answer the sweep could not fully check — robots.txt kept it from a url it needed, or the host answered
 * but one check got no answer (a timeout, a network error, a 429) — is not a re-check: the entry's previous mark
 * (`it.reach`) stands, returned with `kept: true`. A host that does not answer at all is still `dead`.
 * A repo's README is found through `treeOf(entry)` (its cached tree), `api` (githubReadmeApi) or the common casings.
 */
export async function verdict(it, { get = sweepFetcher(), hosts = loadHosts(), api = null, treeOf = loadTree } = {}) {
  const refused = [];
  const unanswered = [];
  const watched = async (url) => {
    const r = await get(url);
    if (r.refused === "robots") refused.push(url);
    else if (!r.refused && !isBotChallenge(r) && (r.status === 0 || r.status === 429)) unanswered.push(url);
    return r;
  };
  if (typeof get.checkHome === "function") watched.checkHome = get.checkHome;
  const v = await check(it, watched, hosts, { api, treeOf });
  if (v.reachable || !it.reach) return v;
  // Never preserve a stale "dead" mark when we just confirmed the site is alive, nor an old wrong mark over a fresh bot-wall.
  if (it.reach.ok === false && it.reach.reason === "dead" && v.reason !== "dead") return v;
  if (v.reason === "bot-walled" && !v.disabled && it.reach.ok === false && it.reach.reason !== "bot-walled") return v;
  const why = v.disabled
    ? "host disabled in catalog/scrapling-hosts.json, never fetched"
    : refused.length
    ? `robots.txt disallows ${refused[0]}${refused.length > 1 ? ` (+${refused.length - 1})` : ""}`
    : unanswered.length && v.reason !== "dead"
      ? `no answer from ${unanswered[0]}${unanswered.length > 1 ? ` (+${unanswered.length - 1})` : ""}`
      : null;
  if (!why) return v;
  return {
    reachable: it.reach.ok !== false,
    ...(it.reach.ok === false ? { reason: it.reach.reason } : { how: it.reach.how }),
    detail: `not re-checked: ${why}; previous mark kept`,
    kept: true,
  };
}

async function check(it, get, hosts, { api = null, treeOf = loadTree } = {}) {
  const local = corpusHit(it);
  if (local) return { reachable: true, how: `corpus:${local}` };

  const off = it.kind === "repo" ? null : disabledHost(it.url, hosts);
  if (off) return { reachable: false, reason: "bot-walled", detail: `host disabled in catalog/scrapling-hosts.json (${off}) — not fetched`, disabled: true };

  const repo = it.kind === "repo" ? repoParts(it.url) : null;
  if (repo) {
    const raw = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD`;
    const skill = await get(`${raw}/SKILL.md`);
    if (skill.ok && skill.text.trim()) return { reachable: true, how: "repo:SKILL.md" };
    const readme = await findReadme({ owner: repo.owner, repo: repo.repo, tree: treeOf(it), api, get });
    if (readme.path) {
      const r = readme.res || (await get(`${raw}/${readme.path}`));
      if (r.ok && r.text.trim()) return { reachable: true, how: `repo:${readme.path}` };
    }
  }

  const reg = await registryCheck(it, get);
  if (reg?.state === "ok") return { reachable: true, how: reg.how, detail: reg.detail };
  const llms = await llmsCheck(it, get);
  if (llms.state === "ok") return { reachable: true, how: llms.how, detail: llms.detail };

  const homeUrl = it.kind === "repo" ? it.url : `https://${it.domain}/`;
  let home = await get(homeUrl);
  if (home.robotsError >= 500 && typeof get.checkHome === "function") {
    home = await get.checkHome(homeUrl);
  }
  const homeChallenge = isBotChallenge(home) || (!home.ok && home.status === 403 && !looksGated(home));
  const gated = reg?.state === "gated" || llms.state === "gated";
  const challenge = reg?.state === "challenge" || llms.state === "challenge" || homeChallenge;
  const gone = !home.refused && !home.robotsError && !homeChallenge && (home.status === 0 || home.status >= 500);
  // a repo is gone when github.com says so (404, or 451: blocked for legal reasons); one that exists has no endpoint
  const missing = repo && (home.status === 404 || home.status === 451);
  const reason = gone ? "dead" : gated ? "gated" : challenge ? "bot-walled" : missing ? "repo-gone" : "no-endpoint";
  const detail = [`home -> ${home.status || home.error}`, reg?.detail, llms?.detail].filter(Boolean).join(" | ");
  return { reachable: false, reason, detail };
}

// ---------------------------------------------------------------- what an agent meets (no network)

/** Mapped items per entry id, from catalog/items/<id>.json (the build's item layer). */
export function itemCounts(dir = ITEMS_DIR) {
  const counts = new Map();
  if (!existsSync(dir)) return counts;
  for (const f of readdirSync(dir)) if (f.endsWith(".json")) counts.set(f.slice(0, -5), loadJSON(join(dir, f))?.count || 0);
  return counts;
}

const bump = (o, k) => (o[k] = (o[k] || 0) + 1);

/**
 * The unreadable marks against what an agent actually meets (MCP-PLAN 6.7). `marked`: reach says unreadable, by reason.
 * Effective: marked, and no mapped items (search_resources then shows `pages:N`, not `unreadable:`) and no local corpus copy
 * — by reason, origin (first source), kind and record type. `items(id)` → count, `local(entry)` → truthy when the corpus
 * holds a copy.
 */
export function reachReport(entries, { items = () => 0, local = () => null } = {}) {
  const marked = {};
  const by = { reason: {}, origin: {}, kind: {}, type: {} };
  const list = [];
  let viaItems = 0;
  let viaCorpus = 0;
  for (const e of entries) {
    if (!e.reach || e.reach.ok !== false) continue;
    bump(marked, e.reach.reason);
    if (items(e.id) > 0) {
      viaItems++;
      continue;
    }
    if (local(e)) {
      viaCorpus++;
      continue;
    }
    list.push(e);
    bump(by.reason, e.reach.reason);
    bump(by.origin, e.origin);
    bump(by.kind, e.kind);
    bump(by.type, e.type || "(no record type)");
  }
  const unreadable = Object.values(marked).reduce((a, b) => a + b, 0);
  return { entries: entries.length, unreadable, marked, viaItems, viaCorpus, effective: list.length, by, list };
}

/** `--report`: the marks in catalog.json against what an agent meets (catalog/items/, the corpus). No network. */
function printReport(list) {
  const entries = loadJSON(FILE.catalog)?.items || [];
  const counts = itemCounts();
  const r = reachReport(entries, { items: (id) => counts.get(id) || 0, local: corpusHit });
  const fmt = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(" · ");
  console.log(`entries ${r.entries} · marked unreadable ${r.unreadable} (${fmt(r.marked)})`);
  console.log(`  readable through mapped items ${r.viaItems} · through a local corpus copy ${r.viaCorpus}`);
  console.log(`effective unreadable ${r.effective} (marked, no mapped items, no corpus copy)`);
  for (const k of ["reason", "origin", "kind", "type"]) console.log(`  by ${k}: ${fmt(r.by[k])}`);
  if (list) for (const e of r.list) console.log(`  ${e.reach.reason}\t${e.origin}\t${e.kind}\t${e.type || "-"}\t${e.id}\t${e.url}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const DELETE = argv.includes("--delete");
  const APPLY = DELETE || argv.includes("--apply");
  const catIdx = argv.indexOf("--category");
  const CATEGORY = catIdx >= 0 ? argv[catIdx + 1] : null;
  const reasonsIdx = argv.indexOf("--reasons");
  const REASONS = reasonsIdx >= 0 ? argv[reasonsIdx + 1].split(",") : null;

  if (argv.includes("--report")) {
    printReport(argv.includes("--list"));
    process.exit(0);
  }

  let items = loadItems();
  if (CATEGORY) items = items.filter((it) => it.categories.includes(CATEGORY));
  const onlyIdx = argv.indexOf("--only");
  if (onlyIdx >= 0) {
    const ids = new Set(argv[onlyIdx + 1].split(","));
    items = items.filter((it) => ids.has(it.id));
  }
  console.log(`sweeping ${items.length} entr${items.length === 1 ? "y" : "ies"}${CATEGORY ? ` in "${CATEGORY}"` : ""} …`);

  const hosts = loadHosts();
  const get = sweepFetcher({ hosts });
  const api = githubReadmeApi(githubClient()); // a repo without a cached tree (GITHUB_TOKEN from the environment)
  const t0 = performance.now();
  const results = await pool(items, 16, async (it) => ({ it, ...(await verdict(it, { get, hosts, api })) }));
  console.log(`swept in ${((performance.now() - t0) / 1000).toFixed(0)} s`);

  const unreachable = results.filter((r) => !r.reachable);
  const reasons = {};
  for (const r of unreachable) (reasons[r.reason] ||= []).push(r);

  console.log(`\nreachable: ${results.length - unreachable.length} · unreachable: ${unreachable.length}`);
  const kept = results.filter((r) => r.kept).length;
  if (kept) console.log(`not re-checked (robots.txt, or a check without an answer on a host that answers), previous mark kept: ${kept}`);
  const byCat = {};
  for (const r of unreachable) for (const c of r.it.categories) byCat[c] = (byCat[c] || 0) + 1;
  if (Object.keys(byCat).length) {
    console.log("\n## unreachable by category");
    for (const [c, n] of Object.entries(byCat).sort((a, b) => b[1] - a[1])) console.log(`   ${String(n).padStart(4)}  ${c}`);
  }
  for (const [reason, list] of Object.entries(reasons).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`\n## ${reason} (${list.length})`);
    for (const r of list.slice(0, 400)) console.log(`   ${r.it.domain}\t${r.it.name}\t${(r.detail || "").slice(0, 150)}`);
    if (list.length > 400) console.log(`   … +${list.length - 400} more`);
  }

  if (!APPLY) {
    console.log("\ndry run — nothing written. --apply marks the entries, --delete also blocklists them");
  } else {
    const checkedAt = new Date().toISOString();
    // 1. marks: every swept entry records what the MCP can (not) get from it.
    const prevMarks = loadJSON(FILE.reachability)?.items || {};
    const marks = { ...prevMarks };
    for (const r of results)
      marks[r.it.url] = r.kept
        ? r.it.reach
        : r.reachable
        ? { ok: true, how: r.how, checked_at: checkedAt }
        : { ok: false, reason: r.reason, detail: (r.detail || "").slice(0, 300), checked_at: checkedAt };
    saveJSON(FILE.reachability, {
      generated_at: checkedAt,
      criteria:
        "MCP reachability: corpus copy, repo README/SKILL on raw.githubusercontent.com, shadcn registry item JSON (or inline payload), llms.txt / llms-full.txt as text",
      items: marks,
    });

    // 2. optional removal: --delete turns the marks into a blocklist build.mjs honours.
    let deleted = 0;
    if (DELETE) {
      const drop = unreachable.filter((r) => !REASONS || REASONS.includes(r.reason));
      const droppedUrls = new Map(drop.map((r) => [r.it.url, r]));
      // A domain only leaves wholesale when every one of its entries is unreachable; otherwise
      // the surviving pages keep it in the catalog and only the dead URL goes.
      const byDomain = new Map();
      for (const it of items) byDomain.set(it.domain, [...(byDomain.get(it.domain) || []), it]);
      const fresh = [];
      for (const [domain, list] of byDomain) {
        const hits = list.filter((it) => droppedUrls.has(it.url));
        if (!hits.length) continue;
        const whole = hits.length === list.length;
        for (const r of whole ? [hits[0]] : hits)
          fresh.push({
            url: r.it.url,
            domain,
            scope: whole ? "domain" : "url",
            name: r.it.name,
            reason: r.reason,
            detail: (r.detail || "").slice(0, 300),
            checked_at: checkedAt,
          });
      }
      const prev = loadJSON(FILE.blocklist)?.items || [];
      const merged = new Map(prev.map((b) => [`${b.scope || "domain"}:${b.url}`, b]));
      for (const f of fresh) merged.set(`${f.scope}:${f.url}`, f);
      deleted = fresh.length;
      saveJSON(FILE.blocklist, {
        generated_at: checkedAt,
        criteria: "same as reachability.json — entries listed here are removed by build.mjs",
        items: [...merged.values()].sort((a, b) => a.domain.localeCompare(b.domain)),
      });
    }

    const catalog = render(loadItems());
    console.log(
      `\nmarks: ${results.length} entries checked -> catalog/reachability.json (${unreachable.length} unreadable)\n` +
        (DELETE ? `blocklist: ${deleted} entries dropped -> catalog/blocklist.json\n` : "") +
        `catalog.json ${catalog.stats.items} items · unreadable ${catalog.stats.unreadable}${DELETE ? ` · pruned ${catalog.stats.pruned}` : ""} · ROUTER.md + llms.txt rebuilt`,
    );
  }
}
