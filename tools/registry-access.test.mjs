#!/usr/bin/env bun
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessVerdict, codeRegistries, findItemBase, uncheckedRegistries } from "./registry-access.mjs";
import { registryAccess } from "./items.mjs";

test("a registry item JSON is free, 401/402/403 gated, anything else retried", () => {
  expect(accessVerdict({ status: 200, text: '{"name":"c-button-7","type":"registry:block"}' })).toBe("code");
  expect(accessVerdict({ status: 401, text: "" })).toBe("gated");
  expect(accessVerdict({ status: 402 })).toBe("gated");
  expect(accessVerdict({ status: 403 })).toBe("gated");
  expect(accessVerdict({ status: 200, text: "<!doctype html><title>Pricing</title>" })).toBeNull(); // a paywall page
  expect(accessVerdict({ status: 200, text: '{"error":"upgrade"}' })).toBeNull();
  expect(accessVerdict({ status: 404 })).toBeNull();
  expect(accessVerdict({ status: 0, error: "timeout" })).toBeNull();
  // a JSON error that names a licence or login wall is gated whatever its status, as get_component reads it (brief 31)
  const wall = '{"error":"Authentication error!","message":"Authentication is required for the pro components"}';
  expect(accessVerdict({ status: 404, type: "application/json", text: wall })).toBe("gated");
  expect(accessVerdict({ status: 404, type: "application/json", text: '{"error":"Not found"}' })).toBeNull();
  expect(accessVerdict({ status: 404, type: "text/html", text: "<p>licence</p>" })).toBeNull();
});

test("a registry labelled code turns an item gated only when --all-code found it gated (brief 29)", () => {
  const open = { url: "https://shadcncraft.com/r/registry.json", item_status: 200 };
  const checked = { "pricing-pro-1": "gated", "button-free": "code" };
  expect(registryAccess(open, "pricing-pro-1", checked)).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(open, "button-free", checked)).toEqual({ access: "code", install_url: "https://shadcncraft.com/r/button-free.json" });
  expect(registryAccess(open, "never-checked", checked)).toEqual({ access: "code", install_url: "https://shadcncraft.com/r/never-checked.json" });
  expect(registryAccess(open, "pricing-pro-1", null)).toEqual({ access: "code", install_url: "https://shadcncraft.com/r/pricing-pro-1.json" });
});

test("--all-code checks the names of code registries that have no local item copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-access-"));
  try {
    const site = (domain, names, local = []) => {
      mkdirSync(join(dir, domain, "items"), { recursive: true });
      writeFileSync(join(dir, domain, "registry.json"), JSON.stringify({ items: names.map((name) => ({ name })) }));
      for (const n of local) writeFileSync(join(dir, domain, "items", `${n}.json`), "{}");
    };
    site("free.dev", ["a", "b", "c"], ["a"]);
    site("all-local.dev", ["x"], ["x"]);
    site("pro.dev", ["p"]);
    const entry = (domain, item_status) => ({ id: domain.replace(/\./g, "-"), kind: "site", domain, probe: { registry: { url: `https://${domain}/r/registry.json`, item_status } } });
    const regs = codeRegistries([entry("free.dev", 200), entry("all-local.dev", 200), entry("pro.dev", 401)], { sites: dir });
    expect(regs).toEqual([{ domain: "free.dev", base: "https://free.dev/r", names: ["b", "c"] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--unchecked takes the code registries no run checked: no access cache, probe not gated, remote names not paid by meta (brief 31)", () => {
  const dir = mkdtempSync(join(tmpdir(), "registry-access-"));
  try {
    const site = (domain, rows, { local = [], cache = false } = {}) => {
      mkdirSync(join(dir, domain, "items"), { recursive: true });
      writeFileSync(join(dir, domain, "registry.json"), JSON.stringify({ items: rows.map((r) => (typeof r === "string" ? { name: r } : r)) }));
      for (const n of local) writeFileSync(join(dir, domain, "items", `${n}.json`), "{}");
      if (cache) writeFileSync(join(dir, domain, "registry-access.json"), JSON.stringify({ base: `https://${domain}/r`, results: {} }));
    };
    site("aceternity.dev", ["grid", "navbar-mega", "card", { name: "pro-hero", meta: { isPro: true } }], { local: ["grid"] });
    site("served.dev", ["a", "b"]);
    site("checked.dev", ["x"], { cache: true });
    site("gated.dev", ["p"]);
    site("land-book.com", ["l"]);
    const entry = (domain, item_status, url = `https://${domain}/r/registry.json`) => ({ id: domain.replace(/\./g, "-"), kind: "site", domain, probe: { registry: { url, item_status } } });
    const regs = uncheckedRegistries(
      [entry("aceternity.dev", 404, "https://aceternity.dev/registry.json"), entry("served.dev", 200), entry("checked.dev", 200), entry("gated.dev", 401), entry("land-book.com", 404)],
      { sites: dir, disabled: ["land-book.com"] },
    );
    expect(regs).toEqual([
      { domain: "aceternity.dev", index: "https://aceternity.dev/registry.json", base: null, names: ["navbar-mega", "card"], paid: 1 },
      { domain: "served.dev", index: "https://served.dev/r/registry.json", base: "https://served.dev/r", names: ["a", "b"], paid: 0 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findItemBase walks get_component's layouts in order until one answers item JSON or a licence wall", async () => {
  const scope = (routes, disallow = []) => {
    const asked = [];
    return {
      asked,
      allowed: async (url) => !disallow.some((p) => new URL(url).pathname.startsWith(p)),
      request: async (url) => {
        asked.push(url);
        return routes[url] || { status: 404, text: "" };
      },
    };
  };
  // aceternity: the index sits at the root, items under /registry/; a pro block answers 401 there
  const a = scope({ "https://ui.x.dev/registry/navbar-mega.json": { status: 401, text: "" } });
  expect(await findItemBase("https://ui.x.dev/registry.json", ["navbar-mega"], a)).toEqual({ base: "https://ui.x.dev/registry" });
  expect(a.asked).toEqual(["https://ui.x.dev/navbar-mega.json", "https://ui.x.dev/themes/navbar-mega.json", "https://ui.x.dev/r/navbar-mega.json", "https://ui.x.dev/r/themes/navbar-mega.json", "https://ui.x.dev/registry/navbar-mega.json"]);
  // tweakcn: themes; an html 200 is not an answer
  const t = scope({ "https://t.dev/r/modern.json": { status: 200, text: "<!doctype html>" }, "https://t.dev/r/themes/modern.json": { status: 200, text: '{"name":"modern"}' } });
  expect(await findItemBase("https://t.dev/r/registry.json", ["modern"], t)).toEqual({ base: "https://t.dev/r/themes" });
  // nothing serves the first names: up to `tries` names, then a reason
  const none = scope({});
  const r = await findItemBase("https://n.dev/r/registry.json", ["a", "b", "c", "d"], none, { tries: 2 });
  expect(r.base).toBeNull();
  expect(r.why).toMatch(/no layout serves item JSON \(http 404 ×\d+\)/);
  expect(new Set(none.asked.map((u) => u.split("/").pop()))).toEqual(new Set(["a.json", "b.json"]));
  // robots.txt forbids every layout: nothing is fetched
  const walled = scope({}, ["/"]);
  expect(await findItemBase("https://w.dev/r/registry.json", ["a"], walled)).toEqual({ base: null, why: "robots.txt disallows every item layout" });
  expect(walled.asked).toEqual([]);
});

test("a registry the probe saw serve no item JSON keeps its unchecked names code and turns the checked gated ones gated", () => {
  const reg = { url: "https://ui.aceternity.com/registry.json", item_status: 404 };
  const checked = { "navbar-mega": "gated", grid: "code" };
  expect(registryAccess(reg, "navbar-mega", checked)).toEqual({ access: "gated", install_url: null });
  expect(registryAccess(reg, "grid", checked)).toEqual({ access: "code", install_url: null });
  expect(registryAccess(reg, "never-checked", checked)).toEqual({ access: "code", install_url: null });
});
