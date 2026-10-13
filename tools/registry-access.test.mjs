#!/usr/bin/env bun
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessVerdict, codeRegistries } from "./registry-access.mjs";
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
