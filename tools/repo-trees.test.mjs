#!/usr/bin/env bun
// Repo-tree adapter (MCP-PLAN 6.2): which tree paths become items, dedupe against a site's registry, stable ids, and the
// url rules get_component reads repo files under. No network: the trees are fixture path lists cut from real repos.
import { test, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FILE, ROOT } from "./lib.mjs";
import {
  treeComponents,
  treeItems,
  rootOf,
  readable,
  repoSelection,
  siteTwins,
  registryOverlap,
  blobUrl,
  blobParts,
  rawFileUrl,
  githubFetchProblem,
  REPO_ITEM_CAP,
  repoOverrides,
  repoOverrideOf,
  repoTreeOptions,
  shouldKeepPrimitives,
  loadTree,
  repoKey,
  vendoredPrimitive,
} from "./repo-trees.mjs";

const TREES = JSON.parse(readFileSync(join(ROOT, "tools", "fixtures", "repo-trees.json"), "utf8"));
const slugs = (paths, opts) => treeComponents(paths, opts).items.map((i) => i.slug);
const NO_TAGS = { assetDomains: new Set(), components: {} };

test("registry repo (diceui): registry components win over the package and the docs site, demos become examples", () => {
  const { items, primitives } = treeComponents(TREES["sadmann7/diceui"]);
  const by = new Map(items.map((i) => [i.slug, i]));
  expect([...by.keys()].sort()).toEqual(["cropper", "data-grid", "mask-input", "scroll-spy"]);
  // the same component in bases/base and bases/radix is one item, from the first style folder
  expect(by.get("cropper").path).toBe("docs/registry/bases/base/ui/cropper.tsx");
  // examples/<name>-*-demo.tsx attach to <name>, once per file name although both styles ship them
  const ex = by.get("cropper").examples;
  expect(ex).toContain("docs/registry/bases/base/examples/cropper-demo.tsx");
  expect(ex.some((p) => p.includes("/radix/"))).toBe(false);
  expect(new Set(ex.map((p) => p.split("/").pop())).size).toBe(ex.length);
  // demos are never items; tests are neither items nor examples
  expect(items.some((i) => /demo|test/.test(i.path))).toBe(false);
  expect(items.flatMap((i) => i.examples).some((p) => /\.test\./.test(p))).toBe(false);
  // a folder component carries its files (data-grid/data-grid.tsx + data-grid-*.tsx + …) and no demo
  const grid = by.get("data-grid");
  expect(grid.path).toBe("docs/registry/bases/base/components/data-grid/data-grid.tsx");
  expect(grid.files.length).toBeGreaterThan(5);
  expect(grid.files.every((p) => p.startsWith("docs/registry/bases/base/components/data-grid/"))).toBe(true);
  // button / popover / kbd are shadcn/ui primitives the registry vendors next to its own components
  expect(by.has("button") || by.has("popover") || by.has("kbd")).toBe(false);
  expect(primitives).toBeGreaterThan(0);
});

test("block library (ephraimduncan/blocks): numbered blocks are items, numbered folders are one item, site chrome is left out", () => {
  const { items } = treeComponents(TREES["ephraimduncan/blocks"]);
  const s = items.map((i) => i.slug);
  expect(s).toContain("stats-01");
  expect(s).toContain("dialog-02");
  // sidebar/sidebar-01/{index.tsx, nav-user.tsx …} is one component with all its files
  const sb = items.find((i) => i.slug === "sidebar-01");
  expect(sb.files.length).toBeGreaterThan(2);
  expect(s.some((x) => x === "nav-user" || x === "app-sidebar")).toBe(false);
  // components/header.tsx, footer.tsx … are the website's own chrome next to content/components/; app/, lib/, hooks/ never count
  expect(s).not.toContain("header");
  expect(s).not.toContain("footer");
  expect(items.every((i) => i.path.startsWith("content/components/"))).toBe(true);
  // the folder words between the root and the item tag it (stats-01 sits in stats/)
  expect(items.find((i) => i.slug === "stats-01").context).toEqual(["stats"]);
});

test("component folders (tremor): Button/Button.tsx is the item `button`; stories, specs and docs files are not", () => {
  const { items } = treeComponents(TREES["tremorlabs/tremor"]);
  const btn = items.find((i) => i.slug === "button");
  expect(btn.path).toBe("src/components/Button/Button.tsx");
  expect(btn.name).toBe("Button");
  expect(btn.files.some((p) => /stories|spec|\.md$/.test(p))).toBe(false);
  expect(items.find((i) => i.slug === "bar-chart").name).toBe("Bar Chart");
  expect(items.every((i) => i.stack === "react")).toBe(true);
});

test("exclusions: index, tests, stories, hooks, utils, lib, types, config, generated, node_modules, app routes", () => {
  const paths = [
    "src/components/card.tsx",
    "src/components/index.ts",
    "src/components/index.tsx",
    "src/components/card.test.tsx",
    "src/components/card.stories.tsx",
    "src/components/use-card.tsx",
    "src/components/hooks/use-thing.tsx",
    "src/components/utils/cn.tsx",
    "src/components/lib/helpers.tsx",
    "src/components/types.tsx",
    "src/components/config/theme.tsx",
    "src/components/__generated__/x.tsx",
    "node_modules/pkg/components/button.tsx",
    "src/app/page.tsx",
    "src/app/components/site-header.tsx",
    "docs/components/mdx.tsx",
    "src/components/theme-provider.tsx",
    "src/components/card-demo.tsx",
  ];
  expect(slugs(paths)).toEqual(["card"]);
  expect(treeComponents(paths).items[0].examples).toEqual(["src/components/card-demo.tsx"]);
});

test("a folder with index.ts and its name file is one component; Vue, Svelte and Astro files are items too", () => {
  const paths = [
    "components/button/Button.tsx",
    "components/button/index.ts",
    "components/button/button.css",
    "components/button/Button.test.tsx",
    "components/data-table/data-table.tsx",
    "components/data-table/data-table-toolbar.tsx",
    "components/data-table/data-table-pagination.tsx",
    "components/Tooltip.vue",
    "components/Dialog.svelte",
    "components/Hero.astro",
  ];
  const { items } = treeComponents(paths);
  const by = new Map(items.map((i) => [i.slug, i]));
  expect([...by.keys()].sort()).toEqual(["button", "data-table", "dialog", "hero", "tooltip"]);
  expect(by.get("button").files.sort()).toEqual(["components/button/Button.tsx", "components/button/button.css", "components/button/index.ts"]);
  expect(by.get("data-table").files).toHaveLength(3);
  expect(by.get("tooltip").stack).toBe("vue");
  expect(by.get("dialog").stack).toBe("svelte");
  expect(by.get("hero").stack).toBe("astro");
});

test("the cap keeps a few from every folder and reports the rest", () => {
  const paths = [];
  for (let n = 0; n < 200; n++) paths.push(`components/aaa/aaa-${String(n).padStart(3, "0")}.tsx`);
  for (let n = 0; n < 5; n++) paths.push(`components/zzz/zzz-${n}.tsx`);
  const r = treeComponents(paths);
  expect(r.items).toHaveLength(REPO_ITEM_CAP);
  expect(r.capped).toBe(205 - REPO_ITEM_CAP);
  expect(r.items.filter((i) => i.context[0] === "zzz")).toHaveLength(5); // not starved by the alphabetically first folder
  expect(treeComponents(paths, { cap: 10 }).items).toHaveLength(10);
});

test("roots: registry anywhere, packages' component folders, never a website's or an example app's", () => {
  expect(rootOf("apps/www/registry/new-york/ui/x.tsx")).toMatchObject({ root: "apps/www/registry", tier: 1 });
  expect(rootOf("packages/react/src/components/x.tsx")).toMatchObject({ root: "packages/react/src/components", tier: 2 });
  expect(rootOf("packages/combobox/src/combobox.tsx")).toMatchObject({ root: "packages/combobox/src", tier: 2 });
  expect(rootOf("src/components/x.tsx")).toMatchObject({ root: "src/components", tier: 3 });
  expect(rootOf("apps/web/components/footer.tsx")).toBeNull();
  expect(rootOf("docs/components/x.tsx")).toBeNull();
  expect(rootOf("packages-internal/core-docs/src/components/x.tsx")).toBeNull();
  expect(rootOf("packages/astro-example/src/components/x.tsx")).toBeNull();
  expect(readable("AnimatedButton")).toBe("Animated Button");
  expect(readable("data-grid")).toBe("Data Grid");
});

test("item ids are stable and unique; the url is the blob at the cached commit; path words tag", () => {
  const entry = { id: "github-com-o-r", kind: "repo", url: "https://github.com/o/r" };
  const sha = "a".repeat(40);
  const paths = [...TREES["ephraimduncan/blocks"], "content/components/navbar/navbar-01.tsx", "content/components/navbar/navbar-02.tsx"];
  const a = treeItems(entry, { sha, paths }, { overrides: NO_TAGS }).items;
  const b = treeItems(entry, { sha, paths: [...paths].reverse() }, { overrides: NO_TAGS }).items;
  expect(a.map((i) => i.id)).toEqual(b.map((i) => i.id));
  expect(new Set(a.map((i) => i.id)).size).toBe(a.length);
  for (const i of a) {
    expect(i.id.startsWith(`${entry.id}/`)).toBe(true);
    expect(i.url.startsWith(`https://github.com/o/r/blob/${sha}/content/components/`)).toBe(true);
    expect(i).toMatchObject({ parent: entry.id, access: "code", granularity: "variant", from: "repo-tree", stacks: ["react"] });
  }
  expect(a.find((i) => i.id.endsWith("/navbar-01")).elements).toContain("navbar");
  expect(a.find((i) => i.id.endsWith("/stats-01")).elements).toContain("stats");
});

test("dedupe: a repo whose docs host, registry homepage or site record names it is the same project", () => {
  const entries = [
    { id: "github-com-magicuidesign-magicui", kind: "repo", url: "https://github.com/magicuidesign/magicui", domain: "github.com", related: { docs: "https://magicui.design/docs" } },
    { id: "github-com-shadcnblocks-x", kind: "repo", url: "https://github.com/shadcnblocks/x", domain: "github.com", related: { docs: "https://docs.shadcnblocks.com/blocks" } },
    { id: "github-com-a-b", kind: "repo", url: "https://github.com/a/b", domain: "github.com" },
    { id: "github-com-c-d", kind: "repo", url: "https://github.com/c/d", domain: "github.com", related: { docs: "https://github.com/c/d#readme" } },
    { id: "b-dev", kind: "site", url: "https://b.dev", domain: "b.dev", related: { repo: "https://github.com/A/B" } },
  ];
  const twins = siteTwins(entries, { homepages: new Map([["github-com-c-d", "https://cd.example.com"]]) });
  expect(twins.get("github-com-magicuidesign-magicui")).toEqual(["magicui.design"]);
  expect(twins.get("github-com-shadcnblocks-x")).toEqual(["docs.shadcnblocks.com", "shadcnblocks.com"]);
  expect(twins.get("github-com-a-b")).toEqual(["b.dev"]); // the site's record links the repo (case-insensitive)
  expect(twins.get("github-com-c-d")).toEqual(["cd.example.com", "example.com"]); // github.com itself never counts
});

test("dedupe: a tree that repeats one site's registry names is that site; generic names never decide it", () => {
  const ids = (prefix, names) => names.map((n) => `${prefix}/${n}`);
  const blocks = ["aurora-hero", "magnetic-button", "orbit-loader", "glow-card", "split-pricing", "bento-features", "marquee-logos", "spotlight-cta", "wave-footer", "ripple-tabs", "tilt-gallery", "morph-nav"];
  const site = new Map([["shadcnblocks-com", new Set(ids("shadcnblocks-com", [...blocks, "feature1"]))]]);
  expect(registryOverlap(ids("github-com-x-y", blocks), site)).toBe("shadcnblocks-com");
  expect(registryOverlap(ids("github-com-x-y", blocks.slice(0, 5)), site)).toBeNull(); // too few to tell
  // numbered generic blocks (hero1 … in every block library) never decide it either
  const numbered = Array.from({ length: 12 }, (_, n) => `hero${n + 1}`);
  expect(registryOverlap(ids("github-com-x-y", numbered), new Map([["shadcnblocks-com", new Set(ids("shadcnblocks-com", numbered))]]))).toBeNull();
  const prims = ["button", "card", "dialog", "input", "select", "tabs", "badge", "alert", "avatar", "sheet", "table", "toast"];
  const shadcn = new Map([["ui-shadcn-com", new Set(ids("ui-shadcn-com", prims))]]);
  expect(registryOverlap(ids("github-com-x-y", prims), shadcn)).toBeNull();
});

test("repo selection: component libraries, registries and block libraries; not templates, tools, apps or icon sets", () => {
  const repo = (type, categories = []) => ({ kind: "repo", url: "https://github.com/o/r", type, categories });
  expect(repoSelection(repo("component-library")).take).toBe(true);
  expect(repoSelection(repo("registry")).take).toBe(true);
  expect(repoSelection(repo("block-library")).take).toBe(true);
  expect(repoSelection(repo("directory", ["sections"])).take).toBe(true);
  for (const t of ["template", "tool", "app", "icon-set"]) expect(repoSelection(repo(t, ["components"])).take).toBe(false);
  expect(repoSelection({ ...repo("component-library"), reach: { ok: false, reason: "repo-gone" } }).take).toBe(false);
});

test("get_component path safety: only safe paths, only GitHub hosts", () => {
  const ok = { owner: "o", repo: "r", ref: "b".repeat(40), path: "src/components/button.tsx" };
  expect(rawFileUrl(ok)).toBe(`https://raw.githubusercontent.com/o/r/${"b".repeat(40)}/src/components/button.tsx`);
  expect(rawFileUrl({ ...ok, ref: "main; rm -rf" })).toBe("https://raw.githubusercontent.com/o/r/HEAD/src/components/button.tsx");
  for (const path of ["../secrets.txt", "src/../../x.tsx", "/etc/passwd", "src/%2e%2e/x.tsx", "src/x.tsx\0", "./x.tsx", "src//x.tsx", "a\\b.tsx", ""])
    expect(rawFileUrl({ ...ok, path })).toBeNull();
  for (const [owner, repo] of [["..", "r"], ["o", ".."], ["o/x", "r"], ["o", "r?x=1"]]) expect(rawFileUrl({ ...ok, owner, repo })).toBeNull();
  expect(githubFetchProblem("https://raw.githubusercontent.com/o/r/HEAD/x.tsx")).toBeNull();
  expect(githubFetchProblem("https://github.com/o/r/raw/HEAD/x.tsx")).toBeNull();
  for (const url of ["http://raw.githubusercontent.com/o/r/HEAD/x", "https://evil.example/x", "https://raw.githubusercontent.com.evil.example/x", "https://user:pw@github.com/x", "https://github.com:8443/x", "https://127.0.0.1/x", "file:///etc/passwd"])
    expect(githubFetchProblem(url)).not.toBeNull();
  // the blob url an item carries round-trips, and an unsafe one is not read back
  const url = blobUrl("o", "r", ok.ref, ok.path);
  expect(blobParts(url)).toEqual(ok);
  expect(blobUrl("o", "r", ok.ref, "../x.tsx")).toBeNull();
  expect(blobParts("https://github.com/o/r/blob/HEAD/../x.tsx")).toBeNull();
  expect(blobParts("https://evil.example/o/r/blob/HEAD/x.tsx")).toBeNull();
});

// ------------------------------------------------------------------ brief 22: overrides and the rule fixes

test("item ids stay what brief 21 made them for the fixture repos (no override, rules unchanged for them)", () => {
  expect(slugs(TREES["sadmann7/diceui"])).toEqual(["data-grid", "cropper", "mask-input", "scroll-spy"]);
  expect(slugs(TREES["tremorlabs/tremor"])).toEqual(["accordion", "badge", "bar-chart", "button"]);
  const blocks = slugs(TREES["ephraimduncan/blocks"]);
  expect(blocks.length).toBe(38);
  expect(blocks.filter((s) => s.startsWith("stats-")).length).toBe(15);
  expect(blocks.slice(0, 3)).toEqual(["dialog-01", "dialog-02", "dialog-03"]);
  // an empty override changes nothing
  const e = { id: "github-com-tremorlabs-tremor", kind: "repo", url: "https://github.com/tremorlabs/tremor" };
  const tree = { status: "ok", sha: "ca4d588f47820ff3d514d37fa4ee08a4222dec11", paths: TREES["tremorlabs/tremor"] };
  expect(treeItems(e, tree, { overrides: NO_TAGS, repoOverride: null }).items.map((i) => i.id)).toEqual(treeItems(e, tree, { overrides: NO_TAGS }).items.map((i) => i.id));
});

test("a monorepo package named ui or components is not its own component folder (packages/ui/src/components/…)", () => {
  expect(rootOf("packages/ui/src/components/chat/chat-bubble.tsx")).toMatchObject({ root: "packages/ui/src/components", tier: 2 });
  expect(rootOf("packages/components/src/button.tsx")).toMatchObject({ root: "packages/components/src", tier: 2 });
  expect(rootOf("packages/react/src/components/x.tsx")).toMatchObject({ root: "packages/react/src/components", tier: 2 });
  // internal/ folders hold a library's private pieces, never its components
  expect(slugs(["src/components/card.tsx", "src/components/internal/pressable.tsx"])).toEqual(["card"]);
});

test("a website repo's own utilities (theme toggle, copy button, tailwind indicator …) are not items, unless that is all it has", () => {
  const site = ["app/page.tsx", "src/components/phone-input.tsx", "src/components/mode-toggle.tsx", "src/components/copy-button.tsx", "src/components/tailwind-indicator.tsx", "src/components/code-block.tsx"];
  expect(slugs(site)).toEqual(["phone-input"]);
  // a library without website routes keeps them: its theme toggle is a component it ships
  expect(slugs(site.slice(1))).toEqual(["code-block", "copy-button", "mode-toggle", "phone-input", "tailwind-indicator"]);
  expect(slugs(["app/page.tsx", "components/theme-toggle.tsx"])).toEqual(["theme-toggle"]);
  // a registry is deliberate: its code-block stays
  expect(slugs(["app/page.tsx", "registry/ui/code-block.tsx", "registry/ui/hero.tsx"])).toEqual(["code-block", "hero"]);
});

test("overrides: roots replace the automatic choice, exclude drops path prefixes, max is the cap", () => {
  const paths = [
    "packages/brand/src/arc.tsx",
    "packages/studio/src/components/ask-ai-modal.tsx",
    "packages/transitions/src/presentations/fade.tsx",
    "packages/transitions/src/presentations/slide.tsx",
    "packages/player/src/player.tsx",
    "apps/web/components/thread.tsx", // an apps/ folder the rules never take
  ];
  // the rules take one-file package roots (packages/<x>/src/*.tsx) only: presentations/ is missed, apps/ never taken
  expect(slugs(paths).sort()).toEqual(["arc", "ask-ai-modal", "player"]);
  const o = { roots: ["packages/transitions/src", "apps/web/components/"] };
  const r = treeComponents(paths, repoTreeOptions(o));
  expect(r.items.map((i) => [i.slug, i.root])).toEqual([
    ["thread", "apps/web/components"],
    ["fade", "packages/transitions/src"],
    ["slide", "packages/transitions/src"],
  ]);
  expect(r.items.find((i) => i.slug === "fade").context).toEqual(["presentations"]);
  expect(slugs(paths, repoTreeOptions({ exclude: ["packages/studio", "packages/brand/src/arc.tsx"] }))).toEqual(["player"]);
  const capped = treeComponents(paths, repoTreeOptions({ max: 2 }));
  expect([capped.items.length, capped.capped]).toEqual([2, 1]);
  expect(repoTreeOptions(null)).toEqual({ cap: REPO_ITEM_CAP, roots: null, exclude: null, keepPrimitives: false });
  // vendored folders stay out under an override root too
  expect(slugs(["lib/node_modules/x/button.tsx", "lib/card.tsx"], repoTreeOptions({ roots: ["lib"] }))).toEqual(["card"]);
});

test("overrides validation: unknown repo, unknown key and a wrong shape warn and are not used; repo names match any case", () => {
  const repos = [
    { kind: "repo", url: "https://github.com/remotion-dev/remotion" },
    { kind: "repo", url: "https://github.com/Yonom/assistant-ui" },
    { kind: "repo", url: "https://github.com/a/b" },
  ];
  const { byRepo, warnings } = repoOverrides(
    {
      "remotion-dev/remotion": { roots: ["packages/transitions/src/"], max: 40, note: "why" },
      "yonom/assistant-ui": { skip: "API parts", roots: ["x"] },
      "a/b": { exclude: ["../etc"], max: 0, colour: "red", skip: "" },
      "nobody/here": { skip: "gone" },
    },
    repos,
  );
  expect(byRepo.get("remotion-dev/remotion")).toEqual({ roots: ["packages/transitions/src"], max: 40, note: "why" });
  expect(byRepo.get("yonom/assistant-ui")).toEqual({ skip: "API parts", roots: ["x"] });
  expect(byRepo.has("a/b")).toBe(false); // nothing valid left in it
  expect(byRepo.has("nobody/here")).toBe(false);
  expect(warnings).toEqual([
    'repo_trees["yonom/assistant-ui"]: skip leaves the repo out, its other keys do nothing',
    'repo_trees["a/b"].exclude: a list of relative repo paths',
    'repo_trees["a/b"].max: a positive integer',
    'repo_trees["a/b"]: unknown key "colour" (skip, roots, exclude, max, note)',
    'repo_trees["a/b"].skip: give the reason as a string',
    'repo_trees["nobody/here"]: no repo entry is nobody/here',
  ]);
  expect(repoOverrideOf({ kind: "repo", url: "https://github.com/Yonom/assistant-ui" }, byRepo).skip).toBe("API parts");
  expect(repoOverrideOf({ kind: "repo", url: "https://github.com/a/b" }, byRepo)).toBeNull();
  expect(repoOverrides(undefined).warnings).toEqual([]);
  expect(repoOverrides(["x"]).warnings.length).toBe(1);
});

test("the shipped overrides.json repo_trees section is valid against the catalog", () => {
  const catalog = JSON.parse(readFileSync(join(ROOT, "catalog", "catalog.json"), "utf8")).items;
  const section = JSON.parse(readFileSync(join(ROOT, "catalog", "overrides.json"), "utf8")).repo_trees;
  const { byRepo, warnings } = repoOverrides(section, catalog.filter((e) => e.kind === "repo"));
  expect(warnings).toEqual([]);
  expect(byRepo.size).toBe(Object.keys(section).length);
});

test("monorepo support: scoped @ packages, 2-level packages/<group>/<pkg>/src, and framework packages/react/src/<Component>", () => {
  // @ is safe in scoped npm paths while traversal / special chars remain rejected
  const scopedPath = "packages/@mantine/core/src/components/Button/Button.tsx";
  expect(rawFileUrl({ owner: "mantinedev", repo: "mantine", ref: "HEAD", path: scopedPath })).toBe(
    `https://raw.githubusercontent.com/mantinedev/mantine/HEAD/${scopedPath}`,
  );
  const bUrl = blobUrl("mantinedev", "mantine", "HEAD", scopedPath);
  expect(blobParts(bUrl)).toEqual({ owner: "mantinedev", repo: "mantine", ref: "HEAD", path: scopedPath });
  for (const bad of ["packages/@mantine/../secret.tsx", "packages/@mantine/core/a?b=1", "packages/@mantine/core/a#b", "packages/@mantine/core/a%2e.tsx", "packages/@mantine/core/a  b.tsx", "packages/@mantine/core/a\\b.tsx"])
    expect(rawFileUrl({ owner: "mantinedev", repo: "mantine", ref: "HEAD", path: bad })).toBeNull();

  // Radix UI layout: packages/<group>/<pkg>/src/*.tsx
  const radixPaths = [
    "packages/react/accordion/src/accordion.tsx",
    "packages/react/dialog/src/dialog.tsx",
    "packages/react/dialog/src/dialog.test.tsx",
    "packages/react/use-size/src/use-size.tsx",
    "apps/ssr-testing/app/dialog/page.tsx",
  ];
  expect(rootOf("packages/react/accordion/src/accordion.tsx")).toMatchObject({ root: "packages/react/accordion/src", tier: 2 });
  expect(slugs(radixPaths)).toEqual(["accordion", "dialog"]);

  // Mantine layout: packages/@mantine/<pkg>/src/components/... and single-file scoped packages, excluding @docs / @mantine-tests / dev-icons / core internals
  const mantinePaths = [
    "packages/@mantine/core/src/components/Accordion/Accordion.tsx",
    "packages/@mantine/core/src/components/Accordion/Accordion.test.tsx",
    "packages/@mantine/core/src/components/Accordion/index.ts",
    "packages/@mantine/core/src/core/Box/Box.tsx",
    "packages/@mantine/dates/src/components/DatePicker/DatePicker.tsx",
    "packages/@mantine/carousel/src/Carousel.tsx",
    "packages/@docs/demos/src/demos/carousel/Carousel.demo.autoplay.tsx",
    "packages/@mantine-tests/core/src/render.tsx",
    "packages/@mantinex/dev-icons/src/ReactIcon.tsx",
    "packages/@mantine/core/src/components/DataTable/DataTable.test-utils.tsx",
  ];
  expect(rootOf("packages/@mantine/core/src/components/Accordion/Accordion.tsx")).toMatchObject({ root: "packages/@mantine/core/src/components", tier: 2 });
  expect(rootOf("packages/@mantine/carousel/src/Carousel.tsx")).toMatchObject({ root: "packages/@mantine/carousel/src", tier: 2 });
  expect(rootOf("packages/@docs/demos/src/demos/carousel/Carousel.demo.autoplay.tsx")).toBeNull();
  expect(rootOf("packages/@mantine-tests/core/src/render.tsx")).toBeNull();
  expect(rootOf("packages/@mantinex/dev-icons/src/ReactIcon.tsx")).toBeNull();
  expect(slugs(mantinePaths).sort()).toEqual(["accordion", "carousel", "date-picker"]);

  // MUI Base UI layout: packages/react/src/<Component>/... (tier 2.5 — yields to packages/react/src/components when present)
  const baseUiPaths = [
    "packages/react/src/dialog/index.ts",
    "packages/react/src/dialog/root/DialogRoot.tsx",
    "packages/react/src/dialog/popup/DialogPopup.tsx",
    "packages/react/src/accordion/index.ts",
    "packages/react/src/accordion/root/AccordionRoot.tsx",
    "packages/react/src/utils/useEvent.tsx",
    "packages/react/src/internal/helper.tsx",
  ];
  expect(rootOf("packages/react/src/dialog/root/DialogRoot.tsx")).toMatchObject({ root: "packages/react/src", tier: 2.5 });
  expect(slugs(baseUiPaths).sort()).toEqual(["accordion", "dialog"]);

  // Chakra UI layout: packages/react/src/components (tier 2) still beats packages/react/src/styled-system (tier 2.5)
  const chakraPaths = [
    "packages/react/src/components/accordion/accordion.tsx",
    "packages/react/src/styled-system/factory.tsx",
  ];
  expect(slugs(chakraPaths)).toEqual(["accordion"]);
});

// ------------------------------------------------------------------ mobile languages & primitive exemption

test("shouldKeepPrimitives: exempts non-React-web framework ports and explicit themed restyle kits, never ordinary React repos", () => {
  // Non-React-web ports (including repos whose stack also lists react/nextjs alongside react-native)
  expect(shouldKeepPrimitives({ name: "React Native Reusables", stack: ["react", "nextjs", "react-native", "expo", "nativewind"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "shadcn-solid", stack: ["solid", "kobalte"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "Flutter ShadcnUI", stack: ["flutter", "dart"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "swiftcn-ui", stack: ["swift", "swiftui"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "shadcn-kotlin", stack: ["kotlin", "jetpack-compose"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "shadcn-vue", stack: ["vue", "nuxt"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "shadcn-svelte", stack: ["svelte"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "spartan", stack: ["angular"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "shadcn-templ", stack: ["go", "templ"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "Blazor Shadcn", stack: ["blazor"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "HTMX Kit", stack: ["htmx"] })).toBe(true);
  expect(shouldKeepPrimitives({ name: "Uniwind UI", stack: ["uniwind"] })).toBe(true);

  // Explicit aesthetic / themed restyle kits
  for (const entry of [
    { name: "Neobrutalism components", url: "https://github.com/ekmas/neobrutalism-components", stack: ["react", "nextjs", "tailwind"] },
    { name: "Brutalist UI", stack: ["react"], desc: "Brutalist styled shadcn primitives." },
    { name: "8bitcn", stack: ["react"], keywords: ["8-bit", "retro ui"] },
    { name: "RetroUI", stack: ["react"], desc: "Retro-styled React component library." },
    { name: "PixelKit", stack: ["react"], desc: "Pixel-art UI kit." },
    { name: "Warcraft UI", stack: ["react"] },
    { name: "SCIFICN/UI", url: "https://github.com/baxy5/scificn-ui", stack: ["react"] },
    { name: "Liquid Glass React", stack: ["react"], desc: "Apple Liquid Glass effect components." },
    { name: "glasscn-ui", stack: ["react"], desc: "shadcn/ui components with glassmorphism variants." },
    { name: "Neumorph UI", stack: ["react"], keywords: ["neumorphism"] },
    { name: "Clay UI", stack: ["react"], desc: "Claymorphism React components." },
    { name: "Skeuo Kit", stack: ["react"], desc: "Skeuomorphic buttons and controls." },
  ]) {
    expect(shouldKeepPrimitives(entry)).toBe(true);
  }

  // Ordinary React/Next.js repos MUST stay false (even with tricky English words)
  for (const entry of [
    null,
    undefined,
    {},
    { name: "Shadcn Editor", url: "https://github.com/htmujahid/shadcn-editor", stack: ["react", "nextjs", "lexical", "tailwind"], desc: "Rich text editor styled with shadcn/ui." },
    { name: "Shadcn Admin Kit", url: "https://github.com/marmelab/shadcn-admin-kit", stack: ["react", "typescript", "tailwind"], desc: "A solid foundation for React admin panels." },
    { name: "tablecn", url: "https://github.com/sadmann7/shadcn-table", stack: ["react", "nextjs", "tailwind"], desc: "Pixel-perfect data table with server-side pagination." },
    { name: "audio/ui", url: "https://github.com/ouestlabs/audio-ui", stack: ["react", "nextjs", "tailwind", "shadcn"], desc: "Audio components for React." },
    { name: "blocks", url: "https://github.com/ephraimduncan/blocks", stack: ["react", "nextjs", "tailwind", "shadcn"], desc: "Free shadcn/ui blocks for React apps." },
    { name: "React/ShadCN Calendar", url: "https://github.com/charlietlamb/calendar", stack: ["react", "tailwind", "radix"], desc: "Calendar component for retrospective scheduling." },
    { name: "awesome-shadcn/ui", url: "https://github.com/birobirobiro/awesome-shadcn-ui", stack: [], keywords: ["shadcn port", "react component"], desc: "Curated list of shadcn/ui libraries, ports and templates." },
  ]) {
    expect(shouldKeepPrimitives(entry)).toBe(false);
  }
});

test("keepPrimitives preserves SHADCN_PRIMITIVES in treeComponents, repoTreeOptions and treeItems for ports/themes only", () => {
  const paths = [
    "packages/registry/src/blocks/sign-in-form.tsx",
    "packages/registry/src/nativewind/components/ui/button.tsx",
    "packages/registry/src/nativewind/components/ui/card.tsx",
    "packages/registry/src/nativewind/components/ui/tabs.tsx",
    "packages/registry/src/nativewind/components/ui/text.tsx",
  ];
  const stripped = treeComponents(paths);
  expect(stripped.items.map((i) => i.slug).sort()).toEqual(["sign-in-form", "text"]);
  expect(stripped.primitives).toBe(3);

  const kept = treeComponents(paths, { keepPrimitives: true });
  expect(kept.items.map((i) => i.slug).sort()).toEqual(["button", "card", "sign-in-form", "tabs", "text"]);
  expect(kept.primitives).toBe(0);

  const rnEntry = { id: "github-com-o-rn", kind: "repo", url: "https://github.com/o/rn", name: "RN Kit", stack: ["react-native", "expo"] };
  const webEntry = { id: "github-com-o-web", kind: "repo", url: "https://github.com/o/web", name: "Web Kit", stack: ["react", "nextjs"] };
  expect(repoTreeOptions({ max: 20 }, rnEntry)).toEqual({ cap: 20, roots: null, exclude: null, keepPrimitives: true });
  expect(repoTreeOptions({ max: 20 }, webEntry)).toEqual({ cap: 20, roots: null, exclude: null, keepPrimitives: false });

  const sha = "c".repeat(40);
  expect(treeItems(rnEntry, { sha, paths }, { overrides: NO_TAGS }).items.map((i) => i.id).sort()).toEqual([
    "github-com-o-rn/button",
    "github-com-o-rn/card",
    "github-com-o-rn/sign-in-form",
    "github-com-o-rn/tabs",
    "github-com-o-rn/text",
  ]);
  expect(treeItems(webEntry, { sha, paths }, { overrides: NO_TAGS }).items.map((i) => i.id).sort()).toEqual([
    "github-com-o-web/sign-in-form",
    "github-com-o-web/text",
  ]);
  // vendoredPrimitive stays unchanged
  expect(vendoredPrimitive("components/ui/button.tsx")).toBe("button");
});

test("mobile languages: .swift (SwiftUI), .dart (Flutter), .kt (Kotlin/Compose) extract clean components and ignore boilerplate", () => {
  // SwiftUI: .swiftpm with spaces, Xcode Component/, SPM Sources/<Pkg>/
  const swiftPm = [
    "Swiftcn Playground.swiftpm/Components/CustomButton.swift",
    "Swiftcn Playground.swiftpm/Components/CustomCard.swift",
    "Swiftcn Playground.swiftpm/Components/CustomButtonPreview.swift",
    "Swiftcn Playground.swiftpm/ContentView.swift",
    "Swiftcn Playground.swiftpm/MyApp.swift",
    "Swiftcn Playground.swiftpm/Package.swift",
    "Swiftcn Playground.swiftpm/Extensions/Extensions.swift",
    "Swiftcn Playground.swiftpm/Examples/PostView.swift",
  ];
  const swiftRes = treeComponents(swiftPm);
  expect(swiftRes.items.map((i) => [i.slug, i.stack])).toEqual([
    ["custom-button", "swiftui"],
    ["custom-card", "swiftui"],
  ]);
  expect(swiftRes.items[0].examples).toEqual(["Swiftcn Playground.swiftpm/Components/CustomButtonPreview.swift"]);
  // Space-containing SwiftPM path encodes cleanly to %20 and round-trips through blobParts / rawFileUrl
  const sha = "d".repeat(40);
  const bUrl = blobUrl("Mobilecn-UI", "swiftcn-ui", sha, swiftPm[0]);
  expect(bUrl).toBe(`https://github.com/Mobilecn-UI/swiftcn-ui/blob/${sha}/Swiftcn%20Playground.swiftpm/Components/CustomButton.swift`);
  expect(blobParts(bUrl)).toEqual({ owner: "Mobilecn-UI", repo: "swiftcn-ui", ref: sha, path: swiftPm[0] });
  expect(rawFileUrl({ owner: "Mobilecn-UI", repo: "swiftcn-ui", ref: sha, path: swiftPm[0] })).toBe(
    `https://raw.githubusercontent.com/Mobilecn-UI/swiftcn-ui/${sha}/Swiftcn%20Playground.swiftpm/Components/CustomButton.swift`,
  );
  // Encoded traversal still rejected
  expect(blobParts(`https://github.com/o/r/blob/${sha}/a/%2e%2e/secret.swift`)).toBeNull();

  // Swift Package Manager tier 4 Sources/<Pkg>/*.swift
  const spm = ["Package.swift", "Sources/LogoDraw/LogoDraw.swift", "Sources/LogoDraw/RunnerLogoShape.swift", "Tests/LogoDrawTests/LogoDrawTests.swift"];
  expect(treeComponents(spm).items.map((i) => [i.slug, i.stack])).toEqual([
    ["logo-draw", "swiftui"],
    ["runner-logo-shape", "swiftui"],
  ]);
  expect(rootOf("Sources/LogoDraw/LogoDraw.swift")).toMatchObject({ root: "Sources/LogoDraw", tier: 4 });
  expect(rootOf("Sources/LogoDraw/Components/Badge.swift")).toMatchObject({ root: "Sources/LogoDraw/Components", tier: 3 });

  // Flutter / Dart: lib/src/components + folder component; skip .g.dart, .freezed.dart, _test.dart, theme/components, l10n, example
  const dart = [
    "lib/shadcn_ui.dart",
    "lib/src/components/button.dart",
    "lib/src/components/card.dart",
    "lib/src/components/button_theme.dart",
    "lib/src/components/card_style.dart",
    "lib/src/components/badge.g.dart",
    "lib/src/components/badge.freezed.dart",
    "lib/src/components/form/form.dart",
    "lib/src/components/form/field.dart",
    "lib/src/components/form/fields/input.dart",
    "lib/src/theme/components/button.dart",
    "lib/src/theme/components/button.g.theme.dart",
    "lib/src/theme/components/decorator.dart",
    "lib/src/l10n/strings.dart",
    "example/lib/main.dart",
    "example/lib/pages/button.dart",
    "test/src/components/button_test.dart",
  ];
  const dartRes = treeComponents(dart);
  expect(dartRes.items.map((i) => [i.slug, i.stack])).toEqual([
    ["button", "flutter"],
    ["card", "flutter"],
    ["form", "flutter"],
  ]);
  expect(dartRes.items.find((i) => i.slug === "form").files).toHaveLength(3);

  // Kotlin / Compose + Kobweb: styled library preferred over sibling radix-kotlin; app/, theme/, tests excluded; *Demo.kt attached
  const kt = [
    "app/src/main/java/com/ex/MainActivity.kt",
    "app/src/main/java/com/ex/ui/components/AppBar.kt",
    "app/src/androidTest/java/com/ex/ExampleInstrumentedTest.kt",
    "expressivelab/src/main/java/com/ex/core/components/buttons/ExpressivePushButton.kt",
    "expressivelab/src/main/java/com/ex/core/components/cards/ExpressiveCard.kt",
    "expressivelab/src/main/java/com/ex/core/components/Theme.kt",
    "expressivelab/src/main/java/com/ex/core/components/Color.kt",
    "expressivelab/src/main/java/com/ex/core/components/Type.kt",
    "expressivelab/src/main/java/com/ex/core/components/ExpressiveCardTest.kt",
    "expressivelab/src/main/java/com/ex/core/theme/ExpressiveColorScheme.kt",
  ];
  expect(treeComponents(kt).items.map((i) => [i.slug, i.stack, i.context])).toEqual([
    ["expressive-push-button", "kotlin", ["buttons"]],
    ["expressive-card", "kotlin", ["cards"]],
  ]);

  const kobweb = [
    "library/radix-kotlin/src/jsMain/kotlin/radix_ui/components/Accordion.kt",
    "library/radix-kotlin/src/jsMain/kotlin/radix_ui/components/Portal.kt",
    "library/shadcn-kotlin/src/jsMain/kotlin/shadcn/ui/components/Accordion.kt",
    "library/shadcn-kotlin/src/jsMain/kotlin/shadcn/ui/components/Button.kt",
    "site/src/jsMain/kotlin/example/pages/components/demo/AccordionDemo.kt",
  ];
  const kobwebRes = treeComponents(kobweb);
  const acc = kobwebRes.items.find((i) => i.slug === "accordion");
  expect(acc.path).toBe("library/shadcn-kotlin/src/jsMain/kotlin/shadcn/ui/components/Accordion.kt");
  expect(acc.examples).toEqual(["site/src/jsMain/kotlin/example/pages/components/demo/AccordionDemo.kt"]);
  expect(kobwebRes.items.map((i) => i.slug)).toEqual(["accordion", "button", "portal"]);

  // Web / React Native repos do NOT pick up native ios/android wrapper files or Finder "copy" duplicates
  const rnWrapper = [
    "packages/ui/src/components/Button.tsx",
    "packages/ui/src/components/Button copy.tsx",
    "packages/ui/ios/void.swift",
    "packages/ui/android/app/src/main/java/com/app/MainActivity.kt",
    "templates/starter/fixtures/sample.swift",
    "examples/fixtures/test.kt",
  ];
  expect(treeComponents(rnWrapper).items.map((i) => [i.slug, i.stack])).toEqual([["button", "react"]]);
});

test("corpus sanity: real cached mobile repos and primitive-exempt repos extract expected counts", () => {
  if (!existsSync(join(FILE.corpus, "repos", "mrzachnugent__react-native-reusables", "tree.json"))) return;
  const catalog = JSON.parse(readFileSync(join(ROOT, "catalog", "catalog.json"), "utf8")).items;
  const byRepoKey = new Map(catalog.filter((e) => e.kind === "repo" && repoKey(e)).map((e) => [repoKey(e).toLowerCase(), e]));
  const run = (key) => {
    const e = byRepoKey.get(key.toLowerCase());
    expect(e).toBeDefined();
    const t = loadTree(e);
    expect(t?.status).toBe("ok");
    return { entry: e, res: treeComponents(t.paths || [], repoTreeOptions(null, e)) };
  };

  // Exempt ports & themed restyle kits keep their primitives
  expect(run("mrzachnugent__react-native-reusables").res).toMatchObject({ primitives: 0 });
  expect(run("mrzachnugent__react-native-reusables").res.items.length).toBe(32);
  expect(run("ekmas__neobrutalism-components").res).toMatchObject({ primitives: 0 });
  expect(run("ekmas__neobrutalism-components").res.items.length).toBe(103);
  expect(run("hngngn__shadcn-solid").res).toMatchObject({ primitives: 0 });
  expect(run("hngngn__shadcn-solid").res.items.length).toBe(77);
  expect(run("rizkimuhammada__cosmic-ui").res).toMatchObject({ primitives: 0 });
  expect(run("rizkimuhammada__cosmic-ui").res.items.length).toBe(34);

  // Ordinary React repos STILL strip vendored SHADCN_PRIMITIVES
  for (const key of [
    "htmujahid__shadcn-editor",
    "marmelab__shadcn-admin-kit",
    "sadmann7__shadcn-table",
    "ouestlabs__audio-ui",
    "ephraimduncan__blocks",
    "charlietlamb__calendar",
    "shadcnblocks__shadcn-ui-blocks",
  ]) {
    const { entry, res } = run(key);
    expect(shouldKeepPrimitives(entry)).toBe(false);
    expect(res.primitives).toBeGreaterThan(0);
  }

  // All 6 mobile repos (.swift, .dart, .kt) yield clean UI components with accurate stacks
  const swiftcn = run("Mobilecn-UI__swiftcn-ui").res;
  expect(swiftcn.items.length).toBe(12);
  expect(swiftcn.items.every((i) => i.stack === "swiftui")).toBe(true);

  const flutter = run("nank1ro__shadcn-ui").res;
  expect(flutter.items.length).toBe(35);
  expect(flutter.items.every((i) => i.stack === "flutter")).toBe(true);

  const kotlin = run("dead8309__shadcn-kotlin").res;
  expect(kotlin.items.length).toBe(52);
  expect(kotlin.items.every((i) => i.stack === "kotlin")).toBe(true);
  expect(kotlin.items.find((i) => i.slug === "button")?.path).toBe("library/shadcn-kotlin/src/jsMain/kotlin/shadcn/ui/components/Button.kt");

  const gallery = run("KaitoMuraoka__SwiftUI-Component-Gallery").res;
  expect(gallery.items.length).toBe(4);
  expect(gallery.items.every((i) => i.stack === "swiftui")).toBe(true);

  const logoDraw = run("RhuanCruz__swiftui-logo-draw").res;
  expect(logoDraw.items.length).toBe(2);
  expect(logoDraw.items.every((i) => i.stack === "swiftui")).toBe(true);

  const expressive = run("mohdamaan1__JustForPixel-ExpressiveLab").res;
  expect(expressive.items.length).toBe(12);
  expect(expressive.items.every((i) => i.stack === "kotlin")).toBe(true);
});
