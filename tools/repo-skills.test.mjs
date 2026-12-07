#!/usr/bin/env bun
// Agent-skill repos as docs items (brief 27, tools/repo-skills.mjs): which SKILL.md files become items, the frontmatter
// subset of YAML they use, the cache records, the items the build makes, and the resumable fetch. No network.
import { test, expect } from "bun:test";
import { skillPaths, skillReferencePaths, parseFrontmatter, markdownLead, skillRecord, skillItems, fetchSkills, READ_BYTES } from "./repo-skills.mjs";

const SHA = "2d228630ba1446365f614a108cb8252f1feda202";
const entry = { id: "github-com-o-skills", url: "https://github.com/o/skills", kind: "repo", type: "agent-skill" };
const NO_OVERRIDES = { assetDomains: new Set(), components: {} };

test("skillPaths: one item per skill folder, the copy outside dot folders first; root and placeholder skills are not items", () => {
  const r = skillPaths([
    "SKILL.md", // the repo's own: get_content on the repo reads it
    ".claude/skills/impeccable/SKILL.md",
    ".agents/skills/impeccable/SKILL.md",
    "skills/impeccable/SKILL.md",
    "skills/impeccable/reference/typography.md",
    ".claude/skills/only-here/SKILL.md",
    "skills/TEMPLATE/SKILL.md",
    "node_modules/x/skills/y/SKILL.md",
    "unslop-ai-code/skill/SKILL.md", // a generic folder: named by the folder above
    "unslop-ai-text/skill/SKILL.md",
    "plugins/a/skills/lower/skill.md",
  ]);
  expect(r.picked.map((s) => s.path)).toEqual([
    ".claude/skills/only-here/SKILL.md",
    "plugins/a/skills/lower/skill.md",
    "skills/impeccable/SKILL.md",
    "unslop-ai-code/skill/SKILL.md",
    "unslop-ai-text/skill/SKILL.md",
  ]);
  expect(r.picked.map((s) => s.folder)).toEqual(["only-here", "lower", "impeccable", "unslop-ai-code", "unslop-ai-text"]);
  expect(r).toMatchObject({ total: 7, copies: 2, capped: 0 });
});

test("skillPaths: over the cap, a few from every group in turn", () => {
  const paths = [
    ...Array.from({ length: 8 }, (_, k) => `plugins/big/skills/s${k}/SKILL.md`),
    "plugins/small/skills/one/SKILL.md",
    "plugins/tiny/skills/two/SKILL.md",
  ];
  const r = skillPaths(paths, { cap: 4 });
  expect(r.picked.map((s) => s.folder).sort()).toEqual(["one", "s0", "s1", "two"]);
  expect(r).toMatchObject({ total: 10, capped: 6 });
});

test("parseFrontmatter: plain, quoted, multi-line and block scalars; lists and maps skipped; no frontmatter → null", () => {
  expect(parseFrontmatter("---\nname: animate\ndescription: Build an animation from scratch.\n---\n# Animate")).toEqual({ name: "animate", description: "Build an animation from scratch." });
  expect(parseFrontmatter('﻿---\r\nname: "frontend-design"\r\ndescription: \'It\'\'s for UI: "polish"\'\r\n---\r\n')).toEqual({ name: "frontend-design", description: `It's for UI: "polish"` });
  expect(parseFrontmatter('---\nname: x\ndescription: "Use when \\"asked\\" to\n  review motion"\n---')).toEqual({ name: "x", description: 'Use when "asked" to review motion' });
  expect(parseFrontmatter("---\nname: x\ndescription: >-\n  Folded line one\n  and two.\n\n  New paragraph.\nlicense: MIT\n---")).toEqual({ name: "x", description: "Folded line one and two.\nNew paragraph.", license: "MIT" });
  expect(parseFrontmatter("---\nname: x\ndescription: |\n  Line one\n  Line two\n---").description).toBe("Line one\nLine two");
  expect(parseFrontmatter("---\nname: x\ndescription: Starts here\n  and goes on # not a comment start\n---").description).toBe("Starts here and goes on");
  expect(parseFrontmatter("---\nname: x # the name\nallowed-tools:\n  - Read\n  - Bash\nmetadata:\n  version: 1\ndescription: d\n---")).toEqual({ name: "x", description: "d" });
  // cut by the read limit before the closing line: the keys before the cut
  expect(parseFrontmatter("---\nname: long\ndescription: A long one")).toEqual({ name: "long", description: "A long one" });
  expect(parseFrontmatter("# No frontmatter\n\nname: not a key")).toBe(null);
});

test("markdownLead and skillRecord: a SKILL.md without frontmatter is named by its heading; a whole short file is kept", () => {
  expect(markdownLead("# Taste\n\n![badge](x)\n\nWrite UI that does not look generic.\nSecond line.\n\n## More")).toEqual({ title: "Taste", text: "Write UI that does not look generic. Second line." });
  const body = "---\nname: animate\ndescription: >\n  Build an\n  animation.\n---\n# Animate\n";
  expect(skillRecord("skills/animate/SKILL.md", { status: 206, text: body, total: Buffer.byteLength(body) })).toEqual({
    path: "skills/animate/SKILL.md",
    status: 200,
    frontmatter: true,
    name: "animate",
    description: "Build an animation.",
    bytes: Buffer.byteLength(body),
    text: body,
  });
  const cut = skillRecord("a/SKILL.md", { status: 206, text: "---\nname: a\n---\n", total: 20_000 });
  expect(cut).toMatchObject({ name: "a", bytes: 20_000, frontmatter: true });
  expect(cut.text).toBeUndefined();
  expect(skillRecord("b/SKILL.md", { status: 200, text: "# Bee\n\nDoes b things." , total: null })).toMatchObject({ name: "Bee", description: "Does b things.", frontmatter: false });
  expect(skillRecord("c/SKILL.md", { status: 404, text: "" })).toEqual({ path: "c/SKILL.md", status: 404 });
});

test("skillItems: docs items named by the frontmatter, at the tree's commit, tagged; unread skills left out", () => {
  const tree = { status: "ok", sha: SHA, paths: ["skills/animate/SKILL.md", "skills/navbar-builder/SKILL.md", "skills/gone/SKILL.md", "skills/plain/SKILL.md"] };
  const cache = {
    sha: SHA,
    skills: [
      { path: "skills/animate/SKILL.md", status: 200, name: "animate", description: "Build an animation from scratch." },
      { path: "skills/navbar-builder/SKILL.md", status: 200, name: "navbar-builder", description: "x".repeat(900) },
      { path: "skills/gone/SKILL.md", status: 404 },
      { path: "skills/plain/SKILL.md", status: 200 },
    ],
  };
  const r = skillItems(entry, tree, cache, { overrides: NO_OVERRIDES });
  expect(r.items.map((i) => i.id)).toEqual(["github-com-o-skills/animate", "github-com-o-skills/navbar-builder", "github-com-o-skills/plain"]);
  const [animate, nav, plain] = r.items;
  expect(animate).toEqual({
    id: "github-com-o-skills/animate",
    parent: entry.id,
    name: "animate",
    url: `https://github.com/o/skills/blob/${SHA}/skills/animate/SKILL.md`,
    description: "Build an animation from scratch.",
    elements: [],
    variants: {},
    access: "page",
    granularity: "page",
    from: "repo-skill",
  });
  expect(nav.elements).toContain("navbar");
  expect(nav.description.length).toBe(500);
  expect(plain).toMatchObject({ name: "Plain" });
  expect(plain.description).toBeUndefined();
  // a component override keyed by the repo applies, as for tree items
  const fixed = skillItems(entry, tree, cache, { overrides: { assetDomains: new Set(), components: { "github.com/o/skills/animate": { elements: ["toast"] } } } });
  expect(fixed.items[0].elements).toEqual(["toast"]);
});

test("fetchSkills: one read per picked SKILL.md at the commit; a re-run at the same commit reads only what had no answer", async () => {
  const tree = { status: "ok", sha: SHA, paths: ["skills/a/SKILL.md", "skills/b/SKILL.md", "skills/c/SKILL.md"] };
  const log = [];
  const answers = { a: { status: 206, text: "---\nname: a\n---\n", total: 15 }, b: { status: 0, text: "", error: "timeout" }, c: { status: 404, text: "" } };
  const request = async (url) => {
    log.push(url);
    return answers[url.split("/").at(-2)];
  };
  const first = await fetchSkills(entry, tree, { request, now: () => "T" });
  expect(log).toEqual(["a", "b", "c"].map((k) => `https://raw.githubusercontent.com/o/skills/${SHA}/skills/${k}/SKILL.md`));
  expect(first.reads).toBe(3);
  expect(first.record).toMatchObject({ repo: "o/skills", sha: SHA, fetched_at: "T", total: 3, copies: 0, capped: 0 });
  expect(first.record.skills.map((s) => s.status)).toEqual([200, 0, 404]);
  log.length = 0;
  answers.b = { status: 206, text: "---\nname: b\n---", total: 8000 };
  const again = await fetchSkills(entry, tree, { request, previous: first.record });
  expect(log).toEqual([`https://raw.githubusercontent.com/o/skills/${SHA}/skills/b/SKILL.md`]);
  expect(again.record.skills.map((s) => s.name || s.status)).toEqual(["a", "b", 404]);
  // another commit: everything again
  log.length = 0;
  await fetchSkills(entry, { ...tree, sha: "f".repeat(40) }, { request, previous: again.record });
  expect(log.length).toBe(3);
  expect(READ_BYTES).toBeLessThanOrEqual(8192);
});

test("100x repo-skills: excludes test fixtures, supports root SKILL.md fallback, and extracts design-rules reference guides", () => {
  const paths = [
    "tests/fixtures/my-skill/SKILL.md",
    "__tests__/fake/SKILL.md",
    "skills/polish/SKILL.md",
    "skills/impeccable/reference/typography.md",
    "skills/impeccable/reference/color-and-contrast.md",
    "skills/impeccable/reference/motion-design.md",
  ];
  const r = skillPaths(paths);
  expect(r.picked.map((s) => s.folder)).toEqual(["polish"]);
  const rootOnly = skillPaths(["SKILL.md", "README.md"], { allowRoot: true });
  expect(rootOnly.picked.map((s) => s.path)).toEqual(["SKILL.md"]);
  const refs = skillReferencePaths(paths);
  expect(refs.map((s) => s.topic)).toEqual(["typography", "motion-design", "color-and-contrast"]);
});
