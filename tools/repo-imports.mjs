// Imports of a repo component (MCP-PLAN 6.2 follow-up, brief 22): which files a component's source imports, where they sit
// in the repo's cached tree (tools/repo-trees.mjs), and which npm packages stay outside. get_component (tools/mcp.mjs
// repoComponent) fetches; everything here is pure except followImports, which reads files through the function it is given.
//
// Resolution follows TypeScript's bundler mode on the tree's path list: relative specifiers, the repo's tsconfig.json /
// jsconfig.json `paths` and `baseUrl`, then the usual aliases (`@/`, `~/` → the package root or its src/, `$lib` → src/lib),
// with extensions and `index.*` tried in TypeScript's order. Anything else that looks like a package name is a dependency.
import { builtinModules } from "node:module";
import { pool } from "./lib.mjs";
import { rawFileUrl } from "./repo-trees.mjs";

export const IMPORT_DEPTH = 3; // imports of imports of imports
export const IMPORT_FILES_MAX = 15; // files beyond the component's own

const SCRIPT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;
const SFC_FILE = /\.(vue|svelte|astro)$/i;
// what a bare `./x` may be on disk, in TypeScript's order (then the component formats a bundler resolves)
const EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".astro", ".json"];
// files that are not text: listed, never read
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|bmp|mp4|webm|mov|mp3|wav|ogg|woff2?|ttf|otf|eot|pdf|zip|wasm)$/i;
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.split("/")[0]]));
const PACKAGE = /^(@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*(\/.*)?$/i;

// ---------------------------------------------------------------- specifiers

/** The code of a file that holds scripts: the file itself, the <script> blocks of a .vue / .svelte, an .astro's frontmatter too. */
export function scriptOf(source, path) {
  if (typeof source !== "string") return "";
  if (SCRIPT_FILE.test(path)) return source;
  if (!SFC_FILE.test(path)) return "";
  const blocks = [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((m) => m[1]);
  const front = /\.astro$/i.test(path) ? /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(source) : null;
  return [front?.[1], ...blocks].filter(Boolean).join("\n;\n");
}

const REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * JS / TS source → tokens: identifiers, single punctuation chars and string literals (template literals too, `open` when an
 * expression follows). Comments, regex literals and whitespace are dropped, so `// import x from "y"` or an import written
 * inside a code sample string is never read as one. JSX text can confuse it, but only to the end of that line.
 */
function tokenize(code) {
  const out = [];
  const braces = []; // `{` depth inside each open template expression
  const n = code.length;
  let i = 0;
  const regexOk = () => {
    const t = out[out.length - 1];
    return !t || (t.t === "p" && !/[)\]}]/.test(t.v)) || (t.t === "id" && REGEX_AFTER.has(t.v));
  };
  const template = () => {
    let s = "";
    while (i < n) {
      const c = code[i];
      if (c === "\\") {
        s += code.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        i++;
        out.push({ t: "str", v: s });
        return;
      } else if (c === "$" && code[i + 1] === "{") {
        i += 2;
        braces.push(0);
        out.push({ t: "str", v: s, open: true });
        return;
      } else {
        s += c;
        i++;
      }
    }
    out.push({ t: "str", v: s, open: true });
  };
  while (i < n) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const e = code.indexOf("\n", i);
      i = e < 0 ? n : e;
    } else if (c === "/" && code[i + 1] === "*") {
      const e = code.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < n && code[j] !== c && code[j] !== "\n") {
        if (code[j] === "\\") {
          s += code[j + 1] ?? "";
          j += 2;
        } else s += code[j++];
      }
      out.push({ t: "str", v: s });
      i = j + 1;
    } else if (c === "`") {
      i++;
      template();
    } else if (c === "/" && regexOk()) {
      let j = i + 1;
      let cls = false;
      while (j < n && code[j] !== "\n") {
        const d = code[j];
        if (d === "\\") j++;
        else if (d === "[") cls = true;
        else if (d === "]") cls = false;
        else if (d === "/" && !cls) break;
        j++;
      }
      i = j + 1;
      while (i < n && /[a-z]/i.test(code[i])) i++;
      out.push({ t: "re" });
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(code[j])) j++;
      out.push({ t: "id", v: code.slice(i, j) });
      i = j;
    } else if (/\s/.test(c)) i++;
    else {
      if (braces.length && c === "{") braces[braces.length - 1]++;
      if (braces.length && c === "}") {
        if (braces[braces.length - 1] === 0) {
          braces.pop();
          i++;
          template();
          continue;
        }
        braces[braces.length - 1]--;
      }
      out.push({ t: "p", v: c });
      i++;
    }
  }
  return out;
}

const isStr = (t) => t?.t === "str" && !t.open;
const isP = (t, v) => t?.t === "p" && t.v === v;

/**
 * The module specifiers one file imports, in source order, each once: `import … from`, `export … from`, `import "x"`,
 * `import("x")`, `require("x")` (not `a.require(…)`); a dynamic import built from an expression is not one.
 */
export function importSpecifiers(source, path) {
  const toks = tokenize(scriptOf(source, path));
  const out = [];
  const add = (s) => s && !out.includes(s) && out.push(s);
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t !== "id" || isP(toks[k - 1], ".")) continue;
    const [a, b, c] = [toks[k + 1], toks[k + 2], toks[k + 3]];
    if (t.v === "import" && isStr(a)) add(a.v);
    else if ((t.v === "import" || t.v === "require") && isP(a, "(") && isStr(b) && (isP(c, ")") || isP(c, ","))) add(b.v);
    else if (t.v === "from" && isStr(a)) {
      // only the `from` that ends an import / export clause: names, braces, commas and `*` back to the keyword
      let j = k - 1;
      while (j >= 0 && (toks[j].t === "id" ? !["import", "export"].includes(toks[j].v) : toks[j].t === "p" && /^[,{}*]$/.test(toks[j].v))) j--;
      if (toks[j]?.t === "id" && (toks[j].v === "import" || toks[j].v === "export")) add(a.v);
    }
  }
  return out;
}

/** The npm package a bare specifier names (`recharts/types/x` → recharts, `@scope/pkg/sub` → @scope/pkg), else null. */
export function packageName(spec) {
  const s = String(spec || "").replace(/\?.*$/, "");
  if (!PACKAGE.test(s) || s.startsWith("@/")) return null;
  const parts = s.split("/");
  return s.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

export const isBuiltin = (spec) => spec.startsWith("node:") || spec.startsWith("bun:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0]);

// ---------------------------------------------------------------- paths and configs

export const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** `dir` + a relative path → a normalized repo path, or null when it climbs above the repo root. */
export function joinPath(dir, rel) {
  const out = dir ? dir.split("/") : [];
  for (const s of rel.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(s);
  }
  return out.join("/");
}

/** JSON with comments and trailing commas (tsconfig.json), parsed; null when it is not an object. */
export function parseJsonc(text) {
  if (typeof text !== "string") return null;
  let s = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      s += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? text.length : e - 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? text.length : e + 1;
    } else s += c;
  }
  try {
    const v = JSON.parse(s.replace(/,(\s*[}\]])/g, "$1"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * A tsconfig.json / jsconfig.json at `path` → { path, baseUrl, paths: [{ pattern, targets }], extends } with every target a
 * repo path (relative to baseUrl, else to the config's folder, as TypeScript reads them); null when it does not parse.
 */
export function aliasConfig(text, path) {
  const json = parseJsonc(text);
  if (!json) return null;
  const co = json.compilerOptions && typeof json.compilerOptions === "object" ? json.compilerOptions : {};
  const dir = dirOf(path);
  const baseUrl = typeof co.baseUrl === "string" ? joinPath(dir, co.baseUrl) : null;
  const paths = [];
  for (const [pattern, targets] of Object.entries(co.paths && typeof co.paths === "object" ? co.paths : {})) {
    const list = (Array.isArray(targets) ? targets : []).filter((t) => typeof t === "string").map((t) => joinPath(baseUrl ?? dir, t)).filter((t) => t !== null);
    if (list.length && (pattern.match(/\*/g) || []).length <= 1) paths.push({ pattern, targets: list });
  }
  return { path, baseUrl, paths, extends: typeof json.extends === "string" ? json.extends : null };
}

/** The `paths` targets for one specifier: an exact pattern first, else the matching wildcard with the longest prefix. */
function pathTargets(paths, spec) {
  const exact = paths.find((p) => !p.pattern.includes("*") && p.pattern === spec);
  if (exact) return exact.targets;
  let best = null;
  for (const p of paths) {
    const [pre, post] = p.pattern.split("*");
    if (post === undefined || !spec.startsWith(pre) || !spec.endsWith(post) || spec.length < pre.length + post.length) continue;
    if (!best || pre.length > best.pre.length) best = { pre, post, p };
  }
  if (!best) return null;
  const star = spec.slice(best.pre.length, spec.length - best.post.length);
  return best.p.targets.map((t) => t.replace("*", star));
}

/** The nearest file named one of `names` in `dir` or a folder above it (the tree's path set) → its path, else null. */
export function nearestFile(files, dir, names) {
  for (let d = dir; ; d = dirOf(d)) {
    for (const n of names) {
      const p = d ? `${d}/${n}` : n;
      if (files.has(p)) return p;
    }
    if (!d) return null;
  }
}

/**
 * What one component's imports resolve against: the tree's path set, the alias config (aliasConfig, may be null) and the
 * folder of the package that holds the component (nearest package.json; the root when none).
 */
export function importContext(files, main, config = null) {
  const pkg = nearestFile(files, dirOf(main), ["package.json"]);
  const pkgDir = pkg ? dirOf(pkg) : "";
  const under = (d, rel) => (d ? `${d}/${rel}` : rel);
  const uniq = (list) => [...new Set(list)];
  return {
    files,
    config,
    pkgDir,
    roots: uniq([pkgDir, under(pkgDir, "src"), "", "src"]),
    libRoots: uniq([under(pkgDir, "src/lib"), "src/lib"]),
  };
}

/** A repo path as TypeScript's bundler resolution finds it in the tree: as written, `.js` → `.ts`, + extension, + /index.*. */
export function resolveFile(files, p) {
  if (p === null || p === undefined) return null;
  if (/\.[a-z0-9]+$/i.test(p.split("/").pop()) && files.has(p)) return p;
  const js = /\.(m|c)?jsx?$/i.exec(p);
  if (js) {
    const stem = p.slice(0, -js[0].length);
    for (const ext of js[1] ? [`.${js[1]}ts`] : [".ts", ".tsx"]) if (files.has(stem + ext)) return stem + ext;
  }
  for (const ext of EXTENSIONS) if (files.has(p + ext)) return p + ext;
  for (const ext of EXTENSIONS) if (files.has(`${p ? `${p}/` : ""}index${ext}`)) return `${p ? `${p}/` : ""}index${ext}`;
  return null;
}

/**
 * One specifier imported by the file at `from` → { kind: "file", path } | { kind: "package", name } | { kind: "builtin" }
 * | { kind: "missing" } (a local specifier the tree does not hold, or an absolute path).
 */
export function resolveImport(spec, from, ctx) {
  const s = String(spec || "").replace(/\?.*$/, "");
  const file = (p) => {
    const f = resolveFile(ctx.files, p);
    return f ? { kind: "file", path: f } : null;
  };
  if (!s || s.startsWith("/")) return { kind: "missing" };
  if (s === "." || s === ".." || s.startsWith("./") || s.startsWith("../")) return file(joinPath(dirOf(from), s)) || { kind: "missing" };
  if (isBuiltin(s)) return { kind: "builtin" };
  const targets = ctx.config ? pathTargets(ctx.config.paths, s) : null;
  for (const t of targets || []) {
    const f = file(t);
    if (f) return f;
  }
  if (ctx.config?.baseUrl !== null && ctx.config?.baseUrl !== undefined) {
    const f = file(joinPath(ctx.config.baseUrl, s));
    if (f) return f;
  }
  const alias = /^[@~#]\/(.*)$/.exec(s);
  if (alias)
    for (const root of ctx.roots) {
      const f = file(joinPath(root, alias[1]));
      if (f) return f;
    }
  const lib = /^\$lib(?:\/(.*))?$/.exec(s);
  if (lib)
    for (const root of ctx.libRoots) {
      const f = file(joinPath(root, lib[1] || ""));
      if (f) return f;
    }
  // a `paths` pattern that matched but found no file falls through to node_modules, as in TypeScript
  const name = !alias && !lib ? packageName(s) : null;
  return name ? { kind: "package", name } : { kind: "missing" };
}

// ---------------------------------------------------------------- the closure

/**
 * The files a component needs: its own `paths` first, then what they import, breadth first in discovery order, up to
 * `depth` levels and `max` extra files. `read(path)` → Promise of { text } | { problem } (the caller fetches). `skip(path)`
 * keeps a resolved file out of the closure and returns a label for it instead (a vendored shadcn/ui primitive → "button").
 * → { parts: [{ path, content, imported }], missing: ["<path> (<why>)"], packages: [name], unresolved: [{ spec, from }],
 *     omitted: [path], skipped: [label], assets: [path] }
 */
export async function followImports(paths, { ctx, read, skip = () => null, depth = IMPORT_DEPTH, max = IMPORT_FILES_MAX, concurrency = 6 }) {
  const seen = new Set(paths);
  const parts = [];
  const missing = [];
  const packages = [];
  const unresolved = [];
  const omitted = [];
  const skipped = [];
  const assets = [];
  let extra = 0;
  let layer = paths;
  for (let d = 0; layer.length; d++) {
    const got = await pool(layer, concurrency, (p) => read(p));
    const next = [];
    for (const [k, path] of layer.entries()) {
      const r = got[k];
      if (typeof r?.text !== "string") {
        missing.push(`${path} (${r?.problem || "not read"})`);
        continue;
      }
      parts.push({ path, content: r.text, imported: d > 0 });
      if (!ctx) continue;
      for (const spec of importSpecifiers(r.text, path)) {
        const res = resolveImport(spec, path, ctx);
        if (res.kind === "package") {
          if (!packages.includes(res.name)) packages.push(res.name);
        } else if (res.kind === "missing") {
          if (!unresolved.some((u) => u.spec === spec)) unresolved.push({ spec, from: path });
        } else if (res.kind === "file" && !seen.has(res.path)) {
          seen.add(res.path);
          const label = skip(res.path);
          if (label) {
            if (!skipped.includes(label)) skipped.push(label);
          } else if (BINARY.test(res.path)) assets.push(res.path);
          else if (d + 1 > depth || extra >= max) omitted.push(res.path);
          else {
            extra++;
            next.push(res.path);
          }
        }
      }
    }
    layer = next;
  }
  return { parts, missing, packages, unresolved, omitted, skipped, assets };
}

/**
 * `name@version` from the dependency lists of a package.json (parsed), else the bare name; a protocol version
 * (`workspace:*`, `catalog:`, `file:…`) means nothing outside that repo, so it gives the bare name too.
 */
export function withVersion(name, pkg) {
  for (const k of ["dependencies", "peerDependencies", "devDependencies", "optionalDependencies"]) {
    const v = pkg?.[k]?.[name];
    if (typeof v === "string" && v) return v.includes(":") ? name : `${name}@${v}`;
  }
  return name;
}

// ---------------------------------------------------------------- copying the files

const shellQuote = (s) => (/^[\w./@#:-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
const COPY_CURL_MAX = 20; // files one curl glob names; more is a degit of their common folder

/** The deepest folder holding every path ("" for the repo root), or null for no paths. */
export function commonDir(paths) {
  if (!paths.length) return null;
  let dir = dirOf(paths[0]);
  while (dir && !paths.every((p) => p.startsWith(`${dir}/`))) dir = dirOf(dir);
  return dir;
}

/**
 * A command that copies exactly these repo files, keeping their layout so relative imports still resolve: one file → curl,
 * the component's own folder (`ownDir`) → degit it, files spread over folders → one curl url glob (`-o '#1'` writes each to
 * its repo path), more files or a path the glob cannot carry → degit their common folder; null when that is the repo root
 * (then only git clone works).
 */
export function copyCommand({ owner, repo, ref }, paths, ownDir = null) {
  const raw = (path) => rawFileUrl({ owner, repo, ref, path });
  if (!paths.length || !paths.every(raw)) return null;
  if (paths.length === 1) return `curl -LO ${raw(paths[0])}`;
  const dir = commonDir(paths);
  const degit = (d) => `npx degit ${shellQuote(`${owner}/${repo}/${d}#${ref}`)} ${shellQuote(d.split("/").pop())}`;
  if (dir && dir === ownDir) return degit(dir);
  if (paths.length <= COPY_CURL_MAX && paths.every((p) => /^[\w./@+-]+$/.test(p))) return `curl -L --create-dirs -o '#1' '${raw("x").slice(0, -1)}{${paths.join(",")}}'`;
  return dir ? degit(dir) : null;
}
