#!/usr/bin/env bun
// End-to-end check (brief 29): realistic tasks run through Claude Code (`claude -p`) against this checkout's MCP server,
// each transcript checked for evidence that the model received what it needed (source, docs text, an image …), not for
// the quality of its prose. Not part of `bun test`: it costs tokens (≈ $1–3 a run with sonnet) and uses the network.
//
//   bun tools/e2e.mjs [--model sonnet] [--only 1,3] [--budget 0.6] [--out report.json]
//
// Each task runs in a fresh empty directory with --strict-mcp-config (only this server) and --allowedTools set to the
// design-resources tools; nothing else is allowed. --budget caps one task's spend (claude --max-budget-usd).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./lib.mjs";

const TOOLS = [
  "discover_kits",
  "search_resources",
  "search_components",
  "list_pages",
  "get_resource",
  "list_components",
  "get_content",
  "get_component",
  "get_install_command",
  "search_inspiration",
  "inspect_inspiration",
];
const PREFIX = "mcp__design-resources__";

// ------------------------------------------------------------------ transcript

/** stream-json lines → { calls: [{ tool, input, text, images }], answer, cost, turns, error } */
export function parseTranscript(lines) {
  const calls = [];
  const byId = new Map();
  let answer = "";
  let cost = 0;
  let turns = 0;
  let error = null;
  for (const line of lines) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.type === "assistant")
      for (const c of m.message?.content || []) {
        if (c.type === "tool_use" && c.name.startsWith(PREFIX)) {
          const call = { tool: c.name.slice(PREFIX.length), input: c.input || {}, text: "", images: 0, error: false };
          calls.push(call);
          byId.set(c.id, call);
        }
        if (c.type === "text") answer = c.text; // the last text is the answer
      }
    if (m.type === "user")
      for (const c of m.message?.content || []) {
        const call = c.type === "tool_result" && byId.get(c.tool_use_id);
        if (!call) continue;
        const parts = Array.isArray(c.content) ? c.content : [{ type: "text", text: String(c.content ?? "") }];
        call.text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
        call.images = parts.filter((p) => p.type === "image").length;
        call.error = Boolean(c.is_error);
      }
    if (m.type === "result") {
      cost = m.total_cost_usd || 0;
      turns = m.num_turns || 0;
      if (m.is_error || m.subtype !== "success") error = m.subtype || "error";
      if (typeof m.result === "string" && m.result) answer = m.result;
    }
  }
  return { calls, answer, cost, turns, error };
}

// ------------------------------------------------------------------ evidence helpers

// an item id: `<entry id>/<slug>`, the entry id with a - or . in it ("monthly/yearly" is not one)
const ID = /\b[a-z0-9]+(?:[-.][a-z0-9]+)+\/[a-z0-9][a-z0-9._-]*/g;
/** The source text a tool answer holds inside <untrusted-content>. */
const bodies = (text) => [...String(text).matchAll(/<untrusted-content source="[^"]*">\n([\s\S]*?)\n<\/untrusted-content>/g)].map((m) => m[1]);
const of = (t, tool) => t.calls.filter((c) => c.tool === tool && !c.error);
const allText = (t) => t.calls.map((c) => c.text).join("\n");
const looksLikeCode = (s) => /\b(import|export|function|const|return)\b/.test(s) && /[{}()=<>]/.test(s);
/** Item ids named in the answer that also appear in what the tools returned (so they are real catalog ids). */
const answerIds = (t) => {
  const seen = allText(t);
  return [...new Set(t.answer.match(ID) || [])].filter((id) => seen.includes(id) && !/^https?:/.test(id));
};
const ok = (pass, why) => ({ pass: Boolean(pass), why });

// ------------------------------------------------------------------ tasks

export const TASKS = [
  {
    name: "mega-menu navbar source",
    prompt:
      "I need a navbar with a mega menu for a React + Tailwind site. Use the design-resources catalog to find a real component with code and get its source. Reply with the component id and the first 10 lines of its source as you received them.",
    check(t) {
      const got = of(t, "get_component").filter((c) => bodies(c.text).some(looksLikeCode));
      const nav = got.find((c) => /mega|menu|nav/i.test(`${c.input.ref} ${c.input.name || ""} ${c.text.slice(0, 300)}`));
      return ok(nav, nav ? `source of ${nav.input.ref} reached the model (${bodies(nav.text)[0].length} chars)` : `${got.length} get_component answers with code, none a navbar/menu`);
    },
  },
  {
    name: "pricing with billing toggle: 3 options + 1 install command",
    prompt:
      "Find three shadcn-compatible pricing section components with a monthly/yearly billing toggle in the design-resources catalog (ones whose code is free to install), then get one install command for all three. Answer with the three component ids and the single command.",
    check(t) {
      const inst = of(t, "get_install_command").filter((c) => /shadcn@latest add https?:\/\//.test(c.text));
      const ids = answerIds(t);
      const cmd = (t.answer.match(/shadcn@latest add [^\n`]+/g) || []).length;
      return ok(inst.length >= 1 && ids.length >= 3 && cmd >= 1, `install answers with a command: ${inst.length} · ids in the answer: ${ids.length} (${ids.slice(0, 4).join(", ")}) · command lines in the answer: ${cmd}`);
    },
  },
  {
    name: "navbar.gallery mega-menu examples + an image",
    prompt:
      "Show me three mega-menu navbar examples from navbar.gallery using the design-resources catalog: their ids and urls, and look at what one of them looks like (an image), then describe it in one sentence.",
    check(t) {
      const ids = new Set((allText(t).match(/navbar-gallery\/[a-z0-9._-]+/g) || []).filter((id) => t.answer.includes(id) || t.answer.includes(id.split("/")[1])));
      const images = t.calls.reduce((n, c) => n + c.images, 0);
      return ok(ids.size >= 3 && images >= 1, `navbar.gallery ids named: ${ids.size} · images received: ${images}`);
    },
  },
  {
    name: "heroui DatePicker docs text",
    prompt: "How do I make HeroUI's DatePicker a controlled component? Read its docs through the design-resources catalog and quote the relevant props exactly.",
    check(t) {
      const read = of(t, "get_content").filter((c) => /heroui/i.test(JSON.stringify(c.input)) && bodies(c.text).some((b) => /DatePicker/.test(b) && b.length > 300));
      return ok(read.length, read.length ? `docs text reached the model via get_content(${JSON.stringify(read[0].input)})` : "no get_content answer with DatePicker docs text");
    },
  },
  {
    name: "tremor BarChart with its imports",
    prompt:
      "Get the source code of Tremor's BarChart component (the copy-paste Tremor components, not the npm package) from the design-resources catalog, including the local files it imports. List every file you received.",
    check(t) {
      const got = of(t, "get_component").find((c) => /barchart|bar-chart/i.test(`${c.input.ref} ${c.input.name || ""}`) && bodies(c.text).some(looksLikeCode));
      const imports = got ? /\nimports: /.test(got.text) || (bodies(got.text)[0].match(/^\/\/ \S+/gm) || []).length >= 2 : false;
      return ok(got && imports, got ? `source of ${got.input.ref}${imports ? " with its imported files" : " without imports"}` : "no BarChart source");
    },
  },
  {
    name: "font pairing from the catalog",
    prompt:
      "Suggest one font pairing for an editorial magazine website, using font sources you find in the design-resources catalog (name where each font comes from). End your answer with one line: FONTS: <font 1>, <font 2>",
    check(t) {
      const line = /FONTS:\s*(.+)$/m.exec(t.answer)?.[1] || "";
      const fonts = line.split(",").map((f) => f.replace(/[*`_.]/g, "").trim()).filter(Boolean);
      const seen = allText(t).toLowerCase();
      const real = fonts.filter((f) => seen.includes(f.toLowerCase()));
      return ok(fonts.length >= 2 && real.length >= 2, `fonts named: ${fonts.join(", ") || "(no FONTS line)"} · found in the tool answers: ${real.join(", ") || "none"}`);
    },
  },
  {
    name: "a design-rules skill or DESIGN.md read",
    prompt: "Read one design-rules skill (SKILL.md) or DESIGN.md file through the design-resources catalog and list five rules it contains, with the id you read it from.",
    check(t) {
      const read = of(t, "get_content").filter((c) => bodies(c.text).some((b) => b.length > 500));
      return ok(read.length, read.length ? `get_content(${JSON.stringify(read[0].input)}) returned ${bodies(read[0].text)[0].length} chars` : "no get_content answer with a document body");
    },
  },
  {
    name: "a toast in Svelte",
    prompt:
      "I need a toast notification component for a SvelteKit app. Use the design-resources catalog to find Svelte options (not React-only ones) and list their ids with one line each on why they fit.",
    check(t) {
      const ids = answerIds(t);
      const text = allText(t);
      // an id counts as Svelte when a tool answer line naming it (or the call that read it) mentions svelte
      const svelte = ids.filter(
        (id) =>
          text.split("\n").some((l) => l.includes(id) && /svelte/i.test(l)) ||
          t.calls.some((c) => JSON.stringify(c.input).includes(id) && /svelte/i.test(c.text)),
      );
      return ok(svelte.length >= 1, `ids in the answer: ${ids.length} · Svelte ones: ${svelte.join(", ") || "none"}`);
    },
  },
];

// ------------------------------------------------------------------ run

function runClaude(prompt, { model, budget, config, cwd }) {
  return new Promise((resolve) => {
    const args = [
      "-p",
      prompt,
      "--mcp-config",
      config,
      "--strict-mcp-config",
      "--allowedTools",
      TOOLS.map((t) => PREFIX + t).join(","),
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      model,
      "--max-budget-usd",
      String(budget),
      "--no-session-persistence",
    ];
    const proc = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    proc.stdout.on("data", (d) => out.push(d));
    proc.stderr.on("data", (d) => err.push(d));
    proc.on("close", (code) => resolve({ code, lines: Buffer.concat(out).toString().split("\n").filter(Boolean), stderr: Buffer.concat(err).toString() }));
    proc.on("error", (e) => resolve({ code: -1, lines: [], stderr: String(e.message) }));
  });
}

if (import.meta.main) {
  const arg = (k, d) => {
    const i = process.argv.indexOf(`--${k}`);
    const eq = process.argv.find((a) => a.startsWith(`--${k}=`));
    return eq ? eq.slice(k.length + 3) : i >= 0 ? process.argv[i + 1] : d;
  };
  const model = arg("model", "sonnet");
  const budget = Number(arg("budget", "0.6"));
  const only = arg("only", "")
    .split(",")
    .filter(Boolean)
    .map(Number);
  const out = arg("out", "");
  const dir = mkdtempSync(join(tmpdir(), "design-e2e-"));
  const config = join(dir, "mcp.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { "design-resources": { command: process.execPath, args: [join(ROOT, "tools", "mcp.mjs")] } } }));
  const rows = [];
  const t0 = performance.now();
  try {
    for (const [n, task] of TASKS.entries()) {
      if (only.length && !only.includes(n + 1)) continue;
      const t = performance.now();
      const run = await runClaude(task.prompt, { model, budget, config, cwd: dir });
      const tr = parseTranscript(run.lines);
      const verdict = tr.calls.length || tr.answer ? task.check(tr) : ok(false, `claude -p failed (exit ${run.code}): ${run.stderr.trim().slice(0, 200)}`);
      const row = { n: n + 1, task: task.name, pass: verdict.pass, why: verdict.why, calls: tr.calls.length, tools: tr.calls.map((c) => c.tool), cost: tr.cost, turns: tr.turns, seconds: Math.round((performance.now() - t) / 1000), error: tr.error, answer: tr.answer.slice(0, 1500), transcript: tr.calls.map((c) => ({ tool: c.tool, input: c.input, chars: c.text.length, images: c.images, error: c.error })) };
      rows.push(row);
      console.log(`${row.pass ? "PASS" : "FAIL"} ${row.n}. ${row.task} — ${row.why} · ${row.calls} calls (${row.tools.join(", ")}) · $${row.cost.toFixed(3)} · ${row.seconds}s${row.error ? ` · ${row.error}` : ""}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const cost = rows.reduce((s, r) => s + r.cost, 0);
  console.log(`\n${rows.filter((r) => r.pass).length}/${rows.length} passed · ${rows.reduce((s, r) => s + r.calls, 0)} tool calls · cost $${cost.toFixed(2)} (${model}) · ${Math.round((performance.now() - t0) / 1000)}s`);
  if (out) writeFileSync(out, JSON.stringify({ model, ran_at: new Date().toISOString(), cost, rows }, null, 2) + "\n");
}
