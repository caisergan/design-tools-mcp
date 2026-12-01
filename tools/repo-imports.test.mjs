#!/usr/bin/env bun
// Imports of a repo component (brief 22): the specifier parser, the resolver against a tree's path list, the transitive
// closure get_component follows, and the copy command. No network: sources are fixture strings, `read` a Map.
import { test, expect } from "bun:test";
import {
  importSpecifiers,
  scriptOf,
  packageName,
  parseJsonc,
  aliasConfig,
  importContext,
  resolveImport,
  resolveFile,
  followImports,
  withVersion,
  commonDir,
  copyCommand,
  IMPORT_FILES_MAX,
} from "./repo-imports.mjs";
import { vendoredPrimitive } from "./repo-trees.mjs";

test("specifiers: static, re-export, side-effect, dynamic and require, in source order, each once", () => {
  const src = `"use client"
import React, { useState } from "react"
import type { AxisDomain } from "recharts/types/util/types"
import {
  Bar,
  BarChart as RechartsBarChart,
} from 'recharts'
import * as Icons from "@remixicon/react"
import "./styles.css"
export { cx } from "../../utils/cx"
export * from "./parts"
export type { Props } from "./types"
const Lazy = React.lazy(() => import("./lazy-panel"))
const fs = require("node:fs")
import { cx as again } from "../../utils/cx"
`;
  expect(importSpecifiers(src, "src/BarChart.tsx")).toEqual([
    "react",
    "recharts/types/util/types",
    "recharts",
    "@remixicon/react",
    "./styles.css",
    "../../utils/cx",
    "./parts",
    "./types",
    "./lazy-panel",
    "node:fs",
  ]);
});

test("specifiers: comments, strings, code samples, member calls and computed imports are not imports", () => {
  const src = `// import a from "./commented"
/* import b from "./block-commented"
   export * from "./also-commented" */
const sample = \`import { Button } from "@/components/ui/button"\`
const other = "import c from './in-a-string'"
const re = /import d from "e"/g
module.require("./member-call")
const locale = await import(\`./locales/\${lang}.json\`)
const label = from("./not-an-import")
import real from "./real"
`;
  expect(importSpecifiers(src, "x.ts")).toEqual(["./real"]);
});

test("specifiers: the <script> blocks of .vue and .svelte, an .astro frontmatter; nothing from markup or style", () => {
  const vue = `<script lang="ts">
import { defineComponent } from "vue"
</script>
<script setup lang="ts">
import { cn } from "@/lib/utils"
import Child from "./Child.vue"
</script>
<template><div class="a" data-x='import "./template"'><Child /></div></template>
<style>@import "./theme.css";</style>`;
  expect(importSpecifiers(vue, "src/components/ui/card/Card.vue")).toEqual(["vue", "@/lib/utils", "./Child.vue"]);
  const svelte = `<script lang="ts">\n  import { cn } from "$lib/utils.js";\n  import Icon from "./icon.svelte";\n</script>\n<button class={cn("x")}>import "./not"</button>`;
  expect(importSpecifiers(svelte, "src/lib/components/button.svelte")).toEqual(["$lib/utils.js", "./icon.svelte"]);
  const astro = `---\nimport Layout from "../layouts/Base.astro";\nconst { title } = Astro.props;\n---\n<Layout><script>import "./client.ts"</script></Layout>`;
  expect(importSpecifiers(astro, "src/components/Hero.astro")).toEqual(["../layouts/Base.astro", "./client.ts"]);
  expect(scriptOf("body { color: red }", "a.css")).toBe("");
  expect(importSpecifiers("{}", "data.json")).toEqual([]);
});

test("package names: scoped and unscoped, subpaths cut; aliases and relative paths are not packages", () => {
  expect(packageName("recharts/types/util/types")).toBe("recharts");
  expect(packageName("@remixicon/react")).toBe("@remixicon/react");
  expect(packageName("@radix-ui/react-slot/dist/x")).toBe("@radix-ui/react-slot");
  for (const s of ["@/lib/utils", "~/lib/utils", "./x", "../x", "$lib/x", "#/x"]) expect(packageName(s)).toBeNull();
});

test("tsconfig: comments, trailing commas and `/*` inside strings; paths relative to baseUrl, else to the config's folder", () => {
  const text = `{
  // the app's aliases
  "compilerOptions": {
    "baseUrl": ".", /* everything from the package root */
    "paths": { "@/*": ["./src/*"], "@ui/*": ["../../packages/ui/src/*",], "config": ["./site.config.ts"] },
  },
  "extends": "../../tsconfig.base.json",
}`;
  expect(parseJsonc(text).compilerOptions.paths["@/*"]).toEqual(["./src/*"]);
  const cfg = aliasConfig(text, "apps/web/tsconfig.json");
  expect(cfg.baseUrl).toBe("apps/web");
  expect(cfg.paths).toEqual([
    { pattern: "@/*", targets: ["apps/web/src/*"] },
    { pattern: "@ui/*", targets: ["packages/ui/src/*"] },
    { pattern: "config", targets: ["apps/web/site.config.ts"] },
  ]);
  expect(cfg.extends).toBe("../../tsconfig.base.json");
  // no baseUrl: targets sit next to the config (TypeScript 4.1+)
  expect(aliasConfig(`{"compilerOptions":{"paths":{"~/*":["./app/*"]}}}`, "tsconfig.json").paths[0].targets).toEqual(["app/*"]);
  expect(aliasConfig("not json", "tsconfig.json")).toBeNull();
});

// one monorepo: a docs app with @/ → its root, a ui package with @/ → its src/, tsconfig paths into the package
const TREE = new Set([
  "package.json",
  "tsconfig.json",
  "src/lib/utils.ts",
  "apps/web/package.json",
  "apps/web/tsconfig.json",
  "apps/web/lib/utils.ts",
  "apps/web/components/hero.tsx",
  "apps/web/components/ui/button.tsx",
  "packages/ui/package.json",
  "packages/ui/src/index.ts",
  "packages/ui/src/lib/cn.ts",
  "packages/ui/src/hooks/use-mobile.ts",
  "packages/ui/src/components/card/index.ts",
  "packages/ui/src/components/card/card.tsx",
  "packages/ui/src/components/card/card.module.css",
  "packages/ui/src/components/card/logo.png",
  "packages/ui/src/components/dialog.tsx",
  "packages/ui/src/components/esm.ts",
  "packages/ui/src/data.json",
  "packages/kit/package.json",
  "packages/kit/src/lib/utils.ts",
  "packages/kit/src/lib/button.svelte",
]);

test("resolve: relative paths with TypeScript's extension order, index files, `.js` meaning `.ts`, nothing above the root", () => {
  const ctx = importContext(TREE, "packages/ui/src/components/card/card.tsx");
  const at = "packages/ui/src/components/card/card.tsx";
  expect(resolveImport("../dialog", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/dialog.tsx" });
  expect(resolveImport(".", "packages/ui/src/components/card/x.tsx", ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/card/index.ts" });
  expect(resolveImport("../../components/card", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/card/index.ts" });
  expect(resolveImport("../esm.js", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/esm.ts" });
  expect(resolveImport("./card.module.css", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/card/card.module.css" });
  expect(resolveImport("../../data.json", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/data.json" });
  expect(resolveImport("./gone", at, ctx)).toEqual({ kind: "missing" });
  expect(resolveImport("../../../../../../x", at, ctx)).toEqual({ kind: "missing" });
  expect(resolveImport("/abs/path", at, ctx)).toEqual({ kind: "missing" });
  expect(resolveFile(TREE, "packages/ui/src")).toBe("packages/ui/src/index.ts");
});

test("resolve: @/ and ~/ go to the package root or src/ that holds the target; $lib to src/lib; builtins and packages", () => {
  const ui = importContext(TREE, "packages/ui/src/components/dialog.tsx");
  expect(ui.pkgDir).toBe("packages/ui");
  expect(resolveImport("@/lib/cn", "packages/ui/src/components/dialog.tsx", ui)).toEqual({ kind: "file", path: "packages/ui/src/lib/cn.ts" });
  expect(resolveImport("~/hooks/use-mobile", "packages/ui/src/components/dialog.tsx", ui)).toEqual({ kind: "file", path: "packages/ui/src/hooks/use-mobile.ts" });
  const web = importContext(TREE, "apps/web/components/hero.tsx");
  expect(resolveImport("@/lib/utils", "apps/web/components/hero.tsx", web)).toEqual({ kind: "file", path: "apps/web/lib/utils.ts" });
  expect(resolveImport("@/lib/nothing", "apps/web/components/hero.tsx", web)).toEqual({ kind: "missing" });
  const kit = importContext(TREE, "packages/kit/src/lib/button.svelte");
  expect(resolveImport("$lib/utils.js", "packages/kit/src/lib/button.svelte", kit)).toEqual({ kind: "file", path: "packages/kit/src/lib/utils.ts" });
  expect(resolveImport("node:path", "x.ts", ui)).toEqual({ kind: "builtin" });
  expect(resolveImport("fs/promises", "x.ts", ui)).toEqual({ kind: "builtin" });
  expect(resolveImport("@radix-ui/react-dialog", "x.ts", ui)).toEqual({ kind: "package", name: "@radix-ui/react-dialog" });
  expect(resolveImport("./icon.svg?react", "packages/ui/src/components/card/card.tsx", ui)).toEqual({ kind: "missing" });
});

test("resolve: tsconfig paths win over the conventions, an exact pattern over a wildcard, the longest prefix among wildcards", () => {
  const cfg = aliasConfig(
    JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"], "@ui/*": ["../../packages/ui/src/*"], "@ui/components/*": ["../../packages/ui/src/components/*"], "site": ["./lib/utils.ts"] } } }),
    "apps/web/tsconfig.json",
  );
  const ctx = importContext(TREE, "apps/web/components/hero.tsx", cfg);
  const at = "apps/web/components/hero.tsx";
  expect(resolveImport("@ui/lib/cn", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/lib/cn.ts" });
  expect(resolveImport("@ui/components/card", at, ctx)).toEqual({ kind: "file", path: "packages/ui/src/components/card/index.ts" });
  expect(resolveImport("site", at, ctx)).toEqual({ kind: "file", path: "apps/web/lib/utils.ts" });
  expect(resolveImport("@/components/ui/button", at, ctx)).toEqual({ kind: "file", path: "apps/web/components/ui/button.tsx" });
  // a pattern that matches but finds no file falls through to node_modules, as in TypeScript
  expect(resolveImport("@ui/missing", at, ctx)).toEqual({ kind: "package", name: "@ui/missing" });
  // baseUrl makes bare paths local when the tree holds them
  const based = importContext(TREE, "apps/web/components/hero.tsx", aliasConfig(`{"compilerOptions":{"baseUrl":"."}}`, "apps/web/tsconfig.json"));
  expect(resolveImport("lib/utils", at, based)).toEqual({ kind: "file", path: "apps/web/lib/utils.ts" });
  expect(resolveImport("react", at, based)).toEqual({ kind: "package", name: "react" });
});

const SOURCES = new Map(
  Object.entries({
    "src/components/chart/chart.tsx": `import { cx } from "../../utils/cx"\nimport { useResize } from "../../hooks/use-resize"\nimport { Button } from "@/components/ui/button"\nimport { colors } from "./colors"\nimport { BarChart } from "recharts"\nimport "./chart.css"\nimport logo from "./logo.png"\nimport { gone } from "./gone"`,
    "src/components/chart/colors.ts": `export const colors = {}`,
    "src/components/chart/chart.css": `.chart {}`,
    "src/utils/cx.ts": `import clsx from "clsx"\nimport { twMerge } from "tailwind-merge"\nimport { a } from "./a"`,
    "src/utils/a.ts": `import { b } from "./b"`,
    "src/utils/b.ts": `import { a } from "./a"\nimport { c } from "./c"`,
    "src/utils/c.ts": `import { d } from "./d"`,
    "src/utils/d.ts": `export const d = 1`,
    "src/hooks/use-resize.ts": `import { useEffect } from "react"\nimport { cx } from "../utils/cx"`,
  }),
);
const FILES = new Set([...SOURCES.keys(), "src/components/chart/logo.png", "src/components/ui/button.tsx", "package.json"]);
const reader = (calls) => async (p) => {
  calls?.push(p);
  return SOURCES.has(p) ? { text: SOURCES.get(p) } : { problem: "HTTP 404" };
};

test("closure: own files first, then imports breadth first in discovery order; a cycle ends; depth 3; primitives, assets, packages", async () => {
  const calls = [];
  const own = ["src/components/chart/chart.tsx", "src/components/chart/colors.ts"];
  const got = await followImports(own, { ctx: importContext(FILES, own[0]), read: reader(calls), skip: vendoredPrimitive });
  expect(got.parts.map((p) => [p.path, p.imported])).toEqual([
    ["src/components/chart/chart.tsx", false],
    ["src/components/chart/colors.ts", false],
    ["src/utils/cx.ts", true],
    ["src/hooks/use-resize.ts", true],
    ["src/components/chart/chart.css", true],
    ["src/utils/a.ts", true], // depth 2
    ["src/utils/b.ts", true], // depth 3: b → a is the cycle, read once
  ]);
  expect(got.omitted).toEqual(["src/utils/c.ts"]); // depth 4
  expect(got.skipped).toEqual(["button"]);
  expect(got.assets).toEqual(["src/components/chart/logo.png"]);
  expect(got.packages).toEqual(["recharts", "clsx", "tailwind-merge", "react"]);
  expect(got.unresolved).toEqual([{ spec: "./gone", from: "src/components/chart/chart.tsx" }]);
  expect(got.missing).toEqual([]);
  expect(new Set(calls).size).toBe(calls.length); // every file read once
  expect(calls).not.toContain("src/components/ui/button.tsx");
});

test("closure: the file cap keeps the first files found and lists the rest; an own file GitHub does not return is reported", async () => {
  const many = Object.fromEntries(Array.from({ length: IMPORT_FILES_MAX + 4 }, (_, k) => [`src/parts/p${k}.ts`, "export {}"]));
  const main = `${Object.keys(many).map((p) => `import "./${p.slice(4, -3)}"`).join("\n")}`;
  const src = new Map([["src/main.ts", main], ...Object.entries(many)]);
  const files = new Set(src.keys());
  const got = await followImports(["src/main.ts", "src/broken.ts"], { ctx: importContext(files, "src/main.ts"), read: async (p) => (src.has(p) ? { text: src.get(p) } : { problem: "HTTP 404" }) });
  expect(got.parts.filter((p) => p.imported).map((p) => p.path)).toEqual(Object.keys(many).slice(0, IMPORT_FILES_MAX));
  expect(got.omitted).toEqual(Object.keys(many).slice(IMPORT_FILES_MAX));
  expect(got.missing).toEqual(["src/broken.ts (HTTP 404)"]);
  // without a tree (no ctx) the files are read and nothing is followed
  const bare = await followImports(["src/main.ts"], { ctx: null, read: async (p) => ({ text: src.get(p) }) });
  expect(bare.parts.length).toBe(1);
  expect(bare.packages).toEqual([]);
});

test("a vendored shadcn/ui primitive is the CLI layout's components/ui/<name>, never a registry's own ui folder", () => {
  expect(vendoredPrimitive("components/ui/button.tsx")).toBe("button");
  expect(vendoredPrimitive("src/components/ui/dropdown-menu.tsx")).toBe("dropdown-menu");
  expect(vendoredPrimitive("src/lib/components/ui/button/index.ts")).toBe("button"); // shadcn-svelte / shadcn-vue folders
  expect(vendoredPrimitive("components/ui/fancy-button.tsx")).toBeNull();
  expect(vendoredPrimitive("registry/new-york/ui/button.tsx")).toBeNull();
  expect(vendoredPrimitive("components/button.tsx")).toBeNull();
});

test("versions come from the package.json when it lists the package; protocol versions are dropped", () => {
  const pkg = { dependencies: { recharts: "^2.15.2", react: "catalog:" }, devDependencies: { "@ui/core": "workspace:*" }, peerDependencies: { clsx: "^2" } };
  expect(withVersion("recharts", pkg)).toBe("recharts@^2.15.2");
  expect(withVersion("clsx", pkg)).toBe("clsx@^2");
  expect(withVersion("react", pkg)).toBe("react");
  expect(withVersion("@ui/core", pkg)).toBe("@ui/core");
  expect(withVersion("lucide-react", pkg)).toBe("lucide-react");
  expect(withVersion("lucide-react", null)).toBe("lucide-react");
});

test("copy command: one file, the component's folder, a curl glob for files across folders, degit of their folder, else none", () => {
  const at = { owner: "tremorlabs", repo: "tremor", ref: "ca4d588f47820ff3d514d37fa4ee08a4222dec11" };
  const raw = "https://raw.githubusercontent.com/tremorlabs/tremor/ca4d588f47820ff3d514d37fa4ee08a4222dec11/";
  expect(copyCommand(at, ["src/a/A.tsx"], "src/a")).toBe(`curl -LO ${raw}src/a/A.tsx`);
  expect(copyCommand(at, ["src/a/A.tsx", "src/a/parts/B.tsx"], "src/a")).toBe(`npx degit tremorlabs/tremor/src/a#${at.ref} a`);
  const spread = ["src/components/BarChart/BarChart.tsx", "src/utils/cx.ts", "src/hooks/useOnWindowResize.ts"];
  expect(commonDir(spread)).toBe("src");
  expect(copyCommand(at, spread, "src/components/BarChart")).toBe(`curl -L --create-dirs -o '#1' '${raw}{${spread.join(",")}}'`);
  const many = Array.from({ length: 25 }, (_, k) => `src/x/f${k}.ts`).concat("src/y/z.ts");
  expect(copyCommand(at, many, "src/x")).toBe(`npx degit tremorlabs/tremor/src#${at.ref} src`);
  expect(copyCommand(at, [...many, "lib/utils.ts"], "src/x")).toBeNull(); // only the repo root holds them all: git clone
  expect(copyCommand(at, ["../etc/passwd", "a.ts"], "")).toBeNull();
});

test("copy command: paths with spaces (e.g. Swift Playgrounds) are shell-quoted safely", () => {
  const swift = { owner: "Mobilecn-UI", repo: "swiftcn-ui", ref: "515a26e0861f28fdaa1808e22789573d46f8c60e" };
  // Single file encodes space as %20 via rawFileUrl
  expect(copyCommand(swift, ["Swiftcn Playground.swiftpm/Components/CustomButton.swift"], "Swiftcn Playground.swiftpm/Components")).toBe(
    `curl -LO https://raw.githubusercontent.com/Mobilecn-UI/swiftcn-ui/${swift.ref}/Swiftcn%20Playground.swiftpm/Components/CustomButton.swift`,
  );
  // Multi-file ownDir degit shell-quotes the source path when it contains spaces
  expect(
    copyCommand(
      swift,
      ["Swiftcn Playground.swiftpm/Components/CustomButton.swift", "Swiftcn Playground.swiftpm/Components/CustomButtonStyle.swift"],
      "Swiftcn Playground.swiftpm/Components",
    ),
  ).toBe(`npx degit 'Mobilecn-UI/swiftcn-ui/Swiftcn Playground.swiftpm/Components#${swift.ref}' Components`);
  // Space in both parent and leaf dir quotes both degit arguments
  expect(
    copyCommand(
      swift,
      ["Swiftcn Playground.swiftpm/My Components/A.swift", "Swiftcn Playground.swiftpm/My Components/B.swift"],
      "Swiftcn Playground.swiftpm/My Components",
    ),
  ).toBe(`npx degit 'Mobilecn-UI/swiftcn-ui/Swiftcn Playground.swiftpm/My Components#${swift.ref}' 'My Components'`);
  // Spread across subdirectories under a space-containing common dir falls back to quoted degit
  expect(
    copyCommand(
      swift,
      ["Swiftcn Playground.swiftpm/Components/A.swift", "Swiftcn Playground.swiftpm/Shared/Theme.swift"],
      "Swiftcn Playground.swiftpm/Components",
    ),
  ).toBe(`npx degit 'Mobilecn-UI/swiftcn-ui/Swiftcn Playground.swiftpm#${swift.ref}' 'Swiftcn Playground.swiftpm'`);
});
