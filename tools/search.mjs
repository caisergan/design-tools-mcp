// Ranked search over catalog entries and their items (MCP-PLAN 3.5–3.6). No dependencies, no network.
// buildIndex() turns catalog entries + items into BM25 postings (written by tools/index.mjs to
// catalog/search-index.json); createSearch() answers queries against it with taxonomy query expansion.
import { existsSync, statSync, openSync, readSync, closeSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { FILE, loadJSON } from "./lib.mjs";
import { TAXONOMY, elementsIn, variantsIn, tok as tokAscii } from "./tag.mjs";

export const INDEX_FILE = FILE.catalog.replace(/catalog\.json$/, "search-index.json");
/** Fingerprint of the catalog entries an index was built from: content, not file times (a checkout or clone resets those). */
export const catalogFingerprint = (entries) => createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
export const INDEX_SCHEMA = 8; // 3: item records carry `auto`, prior() reads it · 4: packed on disk (packIndex / unpackIndex) · 5: keywords field (Phase 2B) · 6: listed field (brief 19) · 7: descriptions side file, derived urls and names, self-delimiting postings (brief 25) · 8: page images in the side file, `preview` flag (brief 30)

// ---------------------------------------------------------------- tokens

// Unicode letters stay together (Turkish queries), camelCase and letter/digit boundaries split.
// Exported for tools/sections.mjs, which tokenises with the same boundaries.
export const split = (s) =>
  String(s || "")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{L})(\d)/gu, "$1 $2")
    .replace(/(\d)(\p{L})/gu, "$1 $2")
    .toLocaleLowerCase("en")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Light English stemming: plurals, -ing, -ed, -ation (animated / animating / animation → animat). */
export function stemWord(w) {
  if (w.length < 4 || /\d/.test(w)) return w;
  if (/(ss|us|is)$/.test(w)) return w;
  if (/ies$/.test(w) && w.length > 4) w = w.slice(0, -3) + "y";
  else if (/(ches|shes|xes|zes|sses)$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 6 && w.endsWith("ation")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith("ed")) return w.slice(0, -2);
  return w;
}

export const tokens = (s) => split(s).map(stemWord);

const STOP = new Set(
  "a an the and or of for to in on with my our your their its it is are be this that these those from by at as into when what how which who has have no not any some can i we you me show find give get need want looking like".split(" "),
);

// ---------------------------------------------------------------- index

// Field ids and their BM25F weights. `matched` names the field a query word hit.
// Phase 2B record fields: `keywords` holds a record's keywords, stack, formats and pricing; `contains` its content facts
// (the about field's weight). Entries without a record leave both empty.
// `listed` holds the elements a record lists but its entry is not about (see entryFields); `matched` shows it as element.
// `page`: an item description taken from its page's <head> (brief 30), apart from the descriptions sources give. Its bit stays
// low: an item posting's mask is one posting digit up to 63, and 127k items match through it (bit 11 cost 5 MB).
export const FIELDS = ["name", "element", "variant", "description", "page", "labels", "about", "category", "domain", "keywords", "contains", "listed"];
const W = { name: 3, element: 3, variant: 2, description: 2, labels: 2, about: 1, category: 1, domain: 1, keywords: 3, contains: 1, listed: 0.5, page: 1 };
// Fields of a record-backed entry that do not count towards its length: its keywords and content facts are dense lists and
// its description is written to be complete, not a longer page. Counted, an entry with a record loses to the same entry
// without one (navbar-gallery 17.7 → 14.3 on "navbar", magicui 35.7 → 30.0 on "magic ui components").
const UNCOUNTED = new Set(["keywords", "contains", "about"]);
const ITEM_DESC_WEIGHT = 1; // item descriptions are long and generic: they count less than an entry's one-liner
// Page descriptions (brief 30, ~127k items) weigh half an item description: a gallery's marketing line about one example
// ("A real footer section design from …") otherwise outranks the gallery or component a query asks for (tuned on the
// tuning splits: weight 1 lost "brand mark ideas for a new startup" from the headline; 0.5 and 0.25 keep it, 0.5 has the
// better tuning MRR — brief 30 report). They do not count towards a term's document frequency (pageFreeDf): 127k pages
// saying "design", "font" or "template" would otherwise lower those words' idf for every entry and item named with them
// (designmd.app left the design-rules answer, Google Fonts the fonts one).
const PAGE_WEIGHT = 0.5;
const PAGE_BIT = 1 << FIELDS.indexOf("page");

const K1 = 1.2;
const B = 0.75;
// Items carry short titles (1–4 words): keeping B=0.75 lets 1-word generic primitives ("Card", "Button") dominate
// multi-word distinctive components ("Glowing Card", "Cutout Border Card"), while too low a B lets titles that
// repeat the element word ("Navbar1 — Navbar") crowd out clean ones. Entries stay at B=0.75.
const B_ITEM = 0.4;
// Undocumented bare registry items (no description) rank slightly below documented ones; repo-tree items have no
// descriptions by design and are untouched.
const BARE_REGISTRY_NORM = 1.12;

const elTerm = (id) => `el:${id}`;
const vaTerm = (el, v) => `va:${el}/${v}`;
const catTerm = (id) => `cat:${id}`;

/** An entry whose content comes from a Phase 2B record (tools/build.mjs applyRecord), not from its source hints. */
export const hasRecord = (e) => e.metadata === "ok" || e.metadata === "partial" || e.metadata === "login-required";

/**
 * Entry elements are computed by the build (catalog.json `elements`: a record's, or provisional ones from the source
 * hints — tools/metadata.mjs hintElements). All of them filter (`element`); the weak hint ones (`elements_weak`, named
 * only in labels / about / note) are not ranked: indexed even at the about field's weight they lift true but
 * unexpected hits over the eval's answers (brief 18 report). An entry with a record indexes its summary (description
 * field), description (about), keywords, contains, type and kinds, and no longer its X labels (they were hints for the
 * extractor); an entry without one indexes exactly its source fields.
 * A record lists every element an entry shows — a one-pager its hero, cta, pricing and footer, a broad gallery or kit a
 * dozen — so only the elements its name or summary names rank as what the entry is about (`element`); the rest are
 * `listed`, at a sixth of the weight. Equal weight put three One Page Love award pages above CTA galleries for "cta
 * inspiration" and an icon set among the first navbar resources (brief 19).
 */
function entryFields(e) {
  const cats = e.categories.map((id) => TAXONOMY.categories.find((c) => c.id === id)).filter(Boolean);
  const els = e.elements || [];
  const weak = new Set(e.elements_weak || []);
  const rec = hasRecord(e);
  const named = new Set(rec ? elementsIn(`${e.name} ${e.desc || ""}`, { field: "name" }).map((h) => h.el) : []);
  const about = (el) => !rec || named.has(el);
  const type = rec && e.type ? TAXONOMY.types.find((t) => t.id === e.type) : null;
  const aboutText = e.about && e.about !== e.desc ? e.about : "";
  return {
    elements: els,
    fields: {
      name: [...tokens(e.name), ...split(e.name).filter((w) => w.length > 2)].concat(e.name.includes(" ") ? [] : [e.name.toLowerCase()]),
      element: els.filter((el) => !weak.has(el) && about(el)).map(elTerm),
      listed: els.filter((el) => !weak.has(el) && !about(el)).map(elTerm),
      variant: rec ? Object.entries(e.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))) : [],
      description: tokens(e.desc),
      labels: rec ? [] : tokens((e.labels || []).join(" ")),
      about: tokens(aboutText),
      category: [...cats.flatMap((c) => tokens(c.label)), ...e.categories.map(catTerm), ...(type ? tokens(type.label) : [])],
      domain: tokens(e.domain.replace(/^www\./, "")),
      // a word in many keyword phrases counts each time ("navbar" in ten phrases: the entry is about navbars), as labels did
      contains: rec ? tokens((e.contains || []).join(" \n ")) : [],
      keywords: rec ? tokens([...(e.keywords || []), ...(e.stack || []), ...(e.formats || []), ...(/^free/.test(e.pricing || "") ? [e.pricing] : [])].join(" \n ")) : [],
    },
  };
}

function itemFields(i, parent) {
  const els = i.elements || [];
  return {
    name: [...tokens(i.name), ...(i.slug ? tokens(i.slug) : [])],
    element: els.map(elTerm),
    variant: Object.entries(i.variants || {}).flatMap(([el, vs]) => vs.map((v) => vaTerm(el, v))),
    description: i.desc_from === "page" ? [] : tokens(i.description),
    page: i.desc_from === "page" ? tokens(i.description) : [],
    // the parent's domain without its TLD ("magicui.design" → magicui): its name can be a page title
    // ("… shadcn/ui theme generator") and its TLD a query word ("design") that every item would inherit.
    // The registry type (ui, block, example) is a filter, not text.
    domain: parent ? tokens(parent.domain.replace(/^www\./, "").replace(/\.[a-z]+$/, "")) : [],
  };
}

// Item records as the server shows them: short description, no per-stack registry names unless needed.
const clipText = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s || "");
function itemRecord(i) {
  const r = { id: i.id, parent: i.parent, name: i.name, access: i.access, granularity: i.granularity, from: i.from };
  if (i.auto) r.auto = true;
  for (const k of ["slug", "url", "type", "install_url", "stacks", "examples", "local"]) if (i[k] !== undefined) r[k] = i[k];
  if (i.description) r.description = clipText(i.description, 200);
  // the page's og image (brief 30): the url lives in the side file with the description, the record only says there is one
  if (i.image) {
    r.preview = true;
    r.image = i.image;
  }
  if (i.elements?.length) r.elements = i.elements;
  if (i.variants && Object.keys(i.variants).length) r.variants = i.variants;
  if (i.names && (i.names.length > 1 || i.names[0] !== (i.slug || i.name))) r.names = i.names;
  return r;
}

/**
 * docs 0 … entries.length-1 are entries (same order as catalog.json), then the items.
 * postings: term → flat [doc, tf×100, fieldMask, …]; tf is the field-weighted count, already
 * length-normalised (BM25, against the average of its own doc kind), so a query only adds idf and saturation.
 */
export function buildIndex(entries, items) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const entryEls = [];
  const docs = [];
  entries.forEach((e) => {
    const { elements, fields } = entryFields(e);
    entryEls.push(elements);
    docs.push({ kind: 0, fields, rec: hasRecord(e), bare: false });
  });
  for (const i of items) docs.push({ kind: 1, fields: itemFields(i, byId.get(i.parent)), bare: i.from === "registry" && !i.description });
  const postings = new Map();
  // An item's description does not count towards its length: a documented component should not lose to an undocumented one.
  // Nor do a record-backed entry's keywords, contains and description (UNCOUNTED).
  const docLen = ({ kind, fields, rec }) =>
    Object.entries(fields).reduce((n, [f, toks]) => n + (((f === "description" || f === "page") && kind === 1) || (rec && UNCOUNTED.has(f)) ? 0 : toks.length * W[f]), 0);
  const lens = docs.map(docLen);
  const avgLen = [0, 1].map((k) => {
    const l = lens.filter((_, d) => docs[d].kind === k);
    return Math.max(1, l.reduce((a, b) => a + b, 0) / Math.max(1, l.length));
  });
  docs.forEach(({ kind, fields, bare }, doc) => {
    const tf = new Map(); // term → [normalised weighted tf, mask]
    const b = kind === 1 ? B_ITEM : B;
    const norm = (1 - b + b * (lens[doc] / avgLen[kind])) * (bare ? BARE_REGISTRY_NORM : 1);
    for (const [f, toks] of Object.entries(fields)) {
      if (!toks.length) continue;
      const w = f === "description" && kind === 1 ? ITEM_DESC_WEIGHT : f === "page" ? PAGE_WEIGHT : W[f];
      const bit = 1 << FIELDS.indexOf(f);
      const counts = new Map();
      for (const t of toks) counts.set(t, (counts.get(t) || 0) + 1);
      for (const [t, n] of counts) {
        const cur = tf.get(t) || [0, 0];
        cur[0] += (w * n) / norm;
        cur[1] |= bit;
        tf.set(t, cur);
      }
    }
    for (const [t, [w, mask]] of tf) {
      let p = postings.get(t);
      if (!p) postings.set(t, (p = []));
      p.push(doc, Math.max(1, Math.round(w * 100)), mask);
    }
  });
  return {
    schema: INDEX_SCHEMA,
    built_at: new Date().toISOString(),
    catalog: catalogFingerprint(entries),
    entries: entries.length,
    docs: docs.length,
    entry_ids: entries.map((e) => e.id),
    entry_elements: entryEls,
    items: items.map(itemRecord),
    postings: Object.fromEntries(postings),
  };
}

// ---------------------------------------------------------------- on-disk form
// The file keeps the 40 MB budget (MCP-PLAN decision 10; brief 25 brought it from 45 to 24 MB). Item records are grouped
// by parent: the id loses its "<parent>/" prefix, urls their shared origin, and fields equal to the group's most common
// value are left out. A group can also derive fields (`derive`): a url or install url that is a fixed prefix + the item's
// id suffix, slug or registry name + a fixed suffix, and a name that is the title-cased id suffix (or the suffix itself)
// are left out of every record they fit. Keys are short. Each posting list is one string of self-delimiting digits
// (POSTING_DIGITS) with delta-coded doc ids, decoded to an Int32Array at load. Item descriptions are not in the file: a
// side file (descriptionsFile) holds them and the server reads, a chunk at a time, only those of the items an answer
// prints; their words are in the postings like every other field. unpackIndex() rebuilds exactly what buildIndex()
// returned, descriptions aside, and packIndex() checks that per group: a group that does not round-trip keeps the plain form.
const PACK_KEYS = [["id", "i"], ["name", "n"], ["access", "a"], ["granularity", "g"], ["from", "f"], ["auto", "au"], ["slug", "s"], ["url", "u"], ["type", "t"], ["install_url", "iu"], ["stacks", "st"], ["examples", "ex"], ["local", "l"], ["elements", "e"], ["variants", "v"], ["names", "ns"], ["preview", "pv"]];
const GROUP_DEFAULTS = ["access", "granularity", "from", "type", "preview"];
const mostCommon = (vals) => {
  const n = new Map();
  for (const v of vals) if (v !== undefined) n.set(v, (n.get(v) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
};
const originOf = (url) => /^https?:\/\/[^/]+/.exec(url || "")?.[0] || null;

// What a derived field is built from: the id suffix, the slug, the first registry name.
const DERIVE_FROM = { i: (r, parent) => r.id.slice(parent.length + 1), s: (r) => r.slug, ns: (r) => r.names?.[0] };
// "radio-group" → "Radio Group", from char codes: a string grown a char at a time stays a rope of every piece (150 MB for
// 157k names) and split/map/join takes twice as long. Only a-z are capitalised; packIndex() checks every name it leaves out.
function titleCase(suffix) {
  const codes = new Array(suffix.length);
  for (let k = 0, start = true; k < suffix.length; k++) {
    const c = suffix.charCodeAt(k);
    codes[k] = c === 45 ? 32 : start && c >= 97 && c <= 122 ? c - 32 : c;
    start = c === 45;
  }
  return String.fromCharCode(...codes);
}
const NAME_RULES = { title: titleCase, id: (suffix) => suffix };
const DERIVED_URLS = ["url", "install_url"];
const expand = ([pre, from, post], r, parent) => {
  const v = DERIVE_FROM[from](r, parent);
  return typeof v === "string" && v ? pre + v + post : undefined;
};

/** The group's most common `prefix + <id suffix | slug | registry name> + suffix` form of one url field, or undefined. */
function urlTemplate(recs, parent, k) {
  const n = new Map();
  for (const r of recs) {
    const v = r[k];
    if (typeof v !== "string") continue;
    for (const from of Object.keys(DERIVE_FROM)) {
      const part = DERIVE_FROM[from](r, parent);
      const at = typeof part === "string" && part ? v.lastIndexOf(part) : -1;
      if (at < 0) continue;
      const key = JSON.stringify([v.slice(0, at), from, v.slice(at + part.length)]);
      n.set(key, (n.get(key) || 0) + 1);
    }
  }
  const [best, count] = [...n].sort((a, b) => b[1] - a[1])[0] || [];
  return count > 1 ? JSON.parse(best) : undefined;
}

function nameRule(recs, parent) {
  const n = new Map();
  for (const r of recs) for (const [rule, f] of Object.entries(NAME_RULES)) if (r.name === f(DERIVE_FROM.i(r, parent))) n.set(rule, (n.get(rule) || 0) + 1);
  const [best, count] = [...n].sort((a, b) => b[1] - a[1])[0] || [];
  return count > 1 ? best : undefined;
}

function packGroup(parent, items, derive) {
  const origin = mostCommon(items.map((r) => originOf(r.url)));
  const defaults = Object.fromEntries(GROUP_DEFAULTS.map((k) => [k, mostCommon(items.map((r) => r[k]))]).filter(([, v]) => v !== undefined));
  const recs = items.map((r) => {
    const o = {};
    for (const [k, short] of PACK_KEYS) {
      let v = r[k];
      if (v === undefined) continue;
      if (k === "id") v = v.slice(parent.length + 1);
      else if (k === "name" && derive.name && v === NAME_RULES[derive.name](DERIVE_FROM.i(r, parent))) continue;
      else if (DERIVED_URLS.includes(k) && derive[k] && v === expand(derive[k], r, parent)) continue;
      else if (k === "slug" && r.id === `${parent}/${v}`) v = 1; // same as the id's suffix
      else if (k === "url" && origin && v.startsWith(origin + "/")) v = v.slice(origin.length);
      else if (k in defaults && defaults[k] === v) continue;
      o[short] = v;
    }
    for (const k of Object.keys(defaults)) if (r[k] === undefined) o["-" + k] = 1; // a default the record does not have
    for (const k of DERIVED_URLS) if (derive[k] && r[k] === undefined) o["-" + k] = 1; // nor a derived url
    return o;
  });
  return [parent, origin, defaults, recs, derive];
}

// What a derived url is built from, read from a packed record (the slug may be 1: the id suffix).
const PACKED_FROM = { i: (o) => o.i, s: (o) => (o.s === 1 ? o.i : o.s), ns: (o) => o.ns?.[0] };
const UNPACK_KEYS = PACK_KEYS.slice(1).map(([k, short]) => [k, short, "-" + k]); // the id is built first

function unpackGroup([parent, origin, defaults, recs, derive = {}], out = []) {
  // the keys a record can have without storing them: group defaults and derived fields
  const implicit = UNPACK_KEYS.map(([k]) => k in defaults || (k === "name" ? Boolean(derive.name) : Boolean(derive[k])));
  for (const o of recs) {
    // Every record gets its keys in PACK_KEYS order, stored, group default or derived alike: one object shape for the
    // server's loops over items. Defaults and derived keys appended last made search_components' p95 +16 % (brief 25).
    const r = { id: `${parent}/${o.i}`, parent };
    for (let n = 0; n < UNPACK_KEYS.length; n++) {
      const [k, short, absent] = UNPACK_KEYS[n];
      let v = o[short];
      if (v === undefined) {
        if (!implicit[n] || o[absent]) continue; // absent: a default or derived url the record does not have
        if (k in defaults) v = defaults[k];
        else if (k === "name") v = NAME_RULES[derive.name](o.i);
        else {
          const [pre, from, post] = derive[k];
          const part = PACKED_FROM[from](o);
          v = typeof part === "string" && part ? pre + part + post : undefined;
        }
        if (v === undefined) continue;
      } else if (k === "url" && origin && v.startsWith("/")) v = origin + v;
      else if (k === "slug" && v === 1) v = o.i;
      r[k] = v;
    }
    out.push(r);
  }
  return out;
}

const sameRecord = (a, b) => {
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  return ka.length === Object.keys(b).filter((k) => b[k] !== undefined).length && ka.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));
};

// Posting numbers in self-delimiting digits: JSON-safe ASCII ('#' … '~' without the backslash), the last digit of a
// number from the first 64, the digits before it from the other 27 (base 27). No separators: 8.7 MB instead of 14.7 MB
// of base-36 numbers and commas (brief 25).
const POSTING_DIGITS = Array.from({ length: 0x7f - 0x23 }, (_, k) => String.fromCharCode(0x23 + k)).filter((c) => c !== "\\").join("");
const LAST = 64;
const MORE = POSTING_DIGITS.length - LAST;
const DIGIT_VALUE = new Int16Array(128).fill(-1);
for (let k = 0; k < POSTING_DIGITS.length; k++) DIGIT_VALUE[POSTING_DIGITS.charCodeAt(k)] = k;

function encodeNumber(v) {
  let s = POSTING_DIGITS[v % LAST];
  for (v = Math.floor(v / LAST); v > 0; v = Math.floor(v / MORE)) s = POSTING_DIGITS[LAST + (v % MORE)] + s;
  return s;
}

export function encodePostings(p) {
  let s = "";
  for (let k = 0, last = 0; k < p.length; k += 3) {
    s += encodeNumber(p[k] - last) + encodeNumber(p[k + 1]) + encodeNumber(p[k + 2]);
    last = p[k];
  }
  return s;
}

/** One posting list → Int32Array [doc, tf×100, mask, …] (half the memory of a JS array of the same numbers). */
export function decodePostings(s) {
  let n = 0;
  for (let k = 0; k < s.length; k++) if (DIGIT_VALUE[s.charCodeAt(k)] < LAST) n++;
  const nums = new Int32Array(n);
  for (let k = 0, j = 0, acc = 0, last = 0; k < s.length; k++) {
    const d = DIGIT_VALUE[s.charCodeAt(k)];
    if (d >= LAST) acc = acc * MORE + d - LAST;
    else {
      const v = acc * LAST + d;
      nums[j] = j % 3 ? v : (last += v); // doc ids are delta-coded
      j++;
      acc = 0;
    }
  }
  return nums;
}

// ---------------------------------------------------------------- item descriptions (side file)
// `<index>.descriptions.json`: {"stamp": …, "chunks": [[stamp, {<id suffix>: description | [description, image url], …}], …]}
// (an item with a page image, brief 30, has the pair; its description may be ""). A chunk holds ~4 kB
// of one group's descriptions (ids in sort order); the index keeps, per group, each chunk's first id suffix and its byte
// range, so one description costs one small read (~25 µs) and the reader caches the last DESC_CACHE chunks. Every chunk
// carries the stamp: a side file written by a newer build is never read as this index's descriptions.
const DESC_CHUNK = 4_000;
const DESC_CACHE = 256;
export const descriptionsFile = (indexFile) => indexFile.replace(/\.json$/, "") + ".descriptions.json";

function packDescriptions(items) {
  const byGroup = new Map();
  for (const r of items) {
    if (!r.description && !r.image) continue;
    if (!byGroup.has(r.parent)) byGroup.set(r.parent, []);
    byGroup.get(r.parent).push([r.id.slice(r.parent.length + 1), r.image ? [r.description || "", r.image] : r.description]);
  }
  for (const list of byGroup.values()) list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const stamp = createHash("sha1").update(JSON.stringify([...byGroup])).digest("hex").slice(0, 16);
  const head = `{"stamp":"${stamp}","chunks":[`;
  const parts = [head];
  let at = Buffer.byteLength(head);
  const groups = {};
  for (const [parent, list] of byGroup) {
    groups[parent] = [];
    for (let k = 0; k < list.length; ) {
      const chunk = {};
      let size = 0;
      const first = list[k][0];
      for (; k < list.length && (size === 0 || size < DESC_CHUNK); k++) {
        chunk[list[k][0]] = list[k][1];
        size += Buffer.byteLength(list[k][0]) + Buffer.byteLength(JSON.stringify(list[k][1])) + 4;
      }
      const text = (parts.length > 1 ? "," : "") + JSON.stringify([stamp, chunk]);
      const start = at + (parts.length > 1 ? 1 : 0);
      const length = Buffer.byteLength(text) - (parts.length > 1 ? 1 : 0);
      groups[parent].push([first, start, length]);
      parts.push(text);
      at += Buffer.byteLength(text);
    }
  }
  parts.push("]}");
  return { table: { stamp, groups }, text: parts.join("") };
}

/** The stamp a side file starts with, or null when it is missing or not one. */
function descriptionsStamp(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, 64, 0);
    return /^\{"stamp":"([0-9a-f]+)"/.exec(buf.toString("utf8", 0, n))?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * → { get(item): its description (clipped as itemRecord clips it) or null, image(item): its page image url or null, close() },
 * read from the side file a chunk at
 * a time. The file is opened on the first read and kept open until close() (a close costs more than the read itself);
 * the server closes it when a reload replaces the state. A file rewritten since is caught by the chunk's stamp.
 */
export function descriptionReader(table, file, { cache = DESC_CACHE, log = console.error } = {}) {
  const chunks = new Map(); // `<parent>#<n>` → { suffix: description }, least recently used first
  let fd = null;
  let warned = false;
  const read = (start, length) => {
    try {
      fd ??= openSync(file, "r");
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, start);
      const [stamp, chunk] = JSON.parse(buf.toString("utf8"));
      if (stamp !== table.stamp) throw new Error("written by another build");
      return chunk;
    } catch (e) {
      if (!warned) log(`design-resources: item descriptions unavailable — ${file}: ${e.message}`);
      warned = true;
      return null;
    }
  };
  const lookup = (item) => {
    const list = table.groups[item.parent];
    if (!list) return null;
    const suffix = item.id.slice(item.parent.length + 1);
    // the last chunk whose first id is ≤ this one (binary search: 21st.dev has hundreds of chunks)
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][0] <= suffix) lo = mid + 1;
      else hi = mid;
    }
    const n = lo - 1;
    if (n < 0) return null;
    const key = `${item.parent}#${n}`;
    let chunk = chunks.get(key);
    if (chunk) chunks.delete(key);
    else {
      chunk = read(list[n][1], list[n][2]);
      if (!chunk) return null;
      if (chunks.size >= cache) chunks.delete(chunks.keys().next().value);
    }
    chunks.set(key, chunk);
    return Object.hasOwn(chunk, suffix) ? chunk[suffix] : null;
  };
  const get = (item) => {
    const v = lookup(item);
    return Array.isArray(v) ? v[0] || null : v;
  };
  const image = (item) => {
    if (!item.preview) return null; // the record says whether the side file holds one: no read for the rest
    const v = lookup(item);
    return Array.isArray(v) ? v[1] || null : null;
  };
  const close = () => {
    if (fd !== null) closeSync(fd);
    fd = null;
  };
  return { get, image, close };
}

/** → { index: the packed index (JSON-ready), descriptions: the side file's text }. */
export function packIndex(idx) {
  const groups = [];
  for (const r of idx.items) {
    const g = groups.at(-1);
    if (g && g.parent === r.parent) g.items.push(r);
    else groups.push({ parent: r.parent, items: [r] });
  }
  const items = groups.map(({ parent, items }) => {
    const recs = items.map(({ description, image, ...r }) => r);
    const derive = {};
    for (const k of DERIVED_URLS) {
      const t = urlTemplate(recs, parent, k);
      if (t) derive[k] = t;
    }
    const rule = nameRule(recs, parent);
    if (rule) derive.name = rule;
    const packed = packGroup(parent, recs, derive);
    if (!Object.keys(derive).length) return packed;
    // exactness: a group whose records do not all come back as they went in keeps the plain form
    const back = unpackGroup(JSON.parse(JSON.stringify(packed)));
    return back.every((r, n) => sameRecord(r, recs[n])) ? packed : packGroup(parent, recs, {});
  });
  const postings = {};
  for (const [t, p] of Object.entries(idx.postings)) postings[t] = encodePostings(p);
  const { table, text } = packDescriptions(idx.items);
  return { index: { ...idx, packed: 1, items, postings, descriptions: table }, descriptions: text };
}

/** Writes the packed index and its descriptions side file (the side file first: the index is what a reload waits for). */
export function writeIndexFiles(idx, file = INDEX_FILE) {
  const { index, descriptions } = packIndex(idx);
  writeFileSync(descriptionsFile(file), descriptions);
  writeFileSync(file, JSON.stringify(index));
  return { bytes: statSync(file).size, descriptionBytes: statSync(descriptionsFile(file)).size };
}

export function unpackIndex(idx) {
  if (!idx?.packed) return idx;
  const items = [];
  for (const g of idx.items) unpackGroup(g, items);
  // Every posting list is decoded at load (~75 ms, ~40 MB for 1.9M postings). Decoding a term on its first use instead
  // put that cost on the first queries after a start (search_components' p95 +10 % over the eval queries, brief 25).
  const postings = {};
  for (const t in idx.postings) postings[t] = decodePostings(idx.postings[t]);
  const { packed, descriptions, ...rest } = idx; // the descriptions table is loadIndex()'s (its reader)
  return { ...rest, items, postings };
}

/**
 * The prebuilt index when it was built from these catalog entries and its descriptions side file is the one written
 * with it, else null (the caller builds one in memory). An index without a fingerprint (written before it had one)
 * falls back to "newer than catalog.json". The index carries `describe`, the lazy description reader.
 */
export function loadIndex(entries = null, { file = INDEX_FILE, catalogFile = FILE.catalog } = {}) {
  if (!existsSync(file)) return null;
  const idx = loadJSON(file);
  if (idx?.schema !== INDEX_SCHEMA) return null;
  if (entries && idx.catalog) {
    if (idx.catalog !== catalogFingerprint(entries)) return null;
  } else if (statSync(file).mtimeMs < statSync(catalogFile).mtimeMs) return null;
  const side = descriptionsFile(file);
  if (!idx.descriptions || descriptionsStamp(side) !== idx.descriptions.stamp) return null;
  return { ...unpackIndex(idx), describe: descriptionReader(idx.descriptions, side) };
}

// ---------------------------------------------------------------- query


// Phrase lookup tables built once from the taxonomy. Each row's alts are scored as the sum of their terms,
// so "free fonts" rewards a fonts-category entry that says "fonts" over a release page named "Free … Fonts".
function phraseTable() {
  const rows = [];
  const seen = new Set();
  const push = (phrase, row) => {
    const p = split(phrase);
    const key = p.join(" ") + "|" + row.kind;
    if (!p.length || seen.has(key)) return;
    seen.add(key);
    rows.push({ phrase: p, ...row });
  };
  const elementIds = new Set(TAXONOMY.elements.map((e) => e.id));
  for (const s of TAXONOMY.synonyms) {
    // a synonym group named after an element (pricing-plans, toggle-switch, modal-dialog) also means that element
    const el = s.id.split("-").find((p) => elementIds.has(p));
    const tag = el ? [elTerm(el)] : [];
    for (const a of s.aliases)
      push(a, {
        kind: "synonym",
        group: s.id,
        alts: [{ terms: [...tokens(a), ...tag], weight: 1 }, ...s.aliases.filter((x) => x !== a).map((x) => ({ terms: [...tokens(x), ...tag], weight: 0.7 }))],
      });
  }
  for (const c of TAXONOMY.categories)
    for (const a of c.aliases) push(a, { kind: "category", alts: [{ terms: [...tokens(a), catTerm(c.id)], weight: 1 }] });
  for (const a of TAXONOMY.aliases_tr) {
    const isCat = a.target === "categories";
    const target = (isCat ? TAXONOMY.categories : a.target === "elements" ? TAXONOMY.elements : TAXONOMY.types).find((x) => x.id === a.id);
    if (!target) continue;
    const tag = isCat ? catTerm(a.id) : a.target === "elements" ? elTerm(a.id) : null;
    const english = [target.label, ...(target.aliases || []).slice(0, 4)];
    const alts = english.map((x) => ({ terms: [...tokens(x), ...(tag ? [tag] : [])], weight: 0.9 }));
    if (tag) alts.push({ terms: [tag], weight: 0.9 });
    for (const p of a.aliases) push(p, { kind: "tr", alts: [{ terms: tokens(p), weight: 1 }, ...alts] });
  }
  return rows.sort((a, b) => b.phrase.length - a.phrase.length);
}

const editDistance1 = (a, b) => {
  if (Math.abs(a.length - b.length) > 1 || a === b) return a === b;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
};

export function createSearch(entries, index) {
  const N = index.docs;
  const E = index.entries;
  const P = index.postings;
  const items = index.items;
  const byEntryId = new Map(entries.map((e, n) => [e.id, n]));
  const entryOfItem = items.map((i) => byEntryId.get(i.parent));
  const mapped = new Set(items.map((i) => i.parent));
  const PHRASES = phraseTable();
  const vocab = Object.keys(P).filter((t) => !t.includes(":"));
  // a loaded index reads item descriptions lazily (loadIndex); one built in memory has them on its items
  const description = index.describe?.get || ((i) => i.description || null);
  const image = index.describe?.image || ((i) => i.image || null);
  const close = () => index.describe?.close();
  // document frequency without the docs that hold the term only in a page description (PAGE_WEIGHT note); a term no other
  // field has keeps its full count. Counted once per term and kept.
  const dfs = new Map();
  const pageFreeDf = (t, p) => {
    let df = dfs.get(t);
    if (df === undefined) {
      df = 0;
      for (let k = 2; k < p.length; k += 3) if (p[k] & ~PAGE_BIT) df++;
      if (!df) df = p.length / 3;
      dfs.set(t, df);
    }
    return df;
  };
  const idf = (t) => {
    const p = P[t];
    if (!p) return 0;
    const df = pageFreeDf(t, p);
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  };
  const isItem = (d) => d >= E;
  const itemOf = (d) => items[d - E];
  const entryOf = (d) => (d < E ? entries[d] : entries[entryOfItem[d - E]]);

  // Navigational queries (brief 19b): a query that is a site's or repo's name ("radix ui" → Radix UI, "shadcn ui" →
  // shadcn/ui), its domain ("tailwindcss.com"), its repo name or a name it used to have ("framer motion" → Motion,
  // "successor to Framer Motion") puts that entry first. Names compare without spaces and punctuation; a one-letter
  // typo in a name of 6+ letters still matches. Saturated BM25 could not do it: Radix UI's name and domain scored below
  // repos that repeat "radix" in four fields. Pages are left out: a page named like a product is about it, not it.
  const compact = (x) => String(x || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const nameKeys = new Map(); // compact name, domain (with and without its TLD) or repo name → [entry doc]
  const formerKeys = new Map(); // compact former name → [entry doc]
  const addKey = (map, k, d) => {
    if (k.length < 3) return;
    const l = map.get(k) || [];
    if (!l.includes(d)) map.set(k, [...l, d]);
  };
  entries.forEach((e, d) => {
    if (e.kind === "page") return;
    addKey(nameKeys, compact(e.name), d);
    const dom = String(e.domain || "").replace(/^www\./, "");
    if (dom && dom !== "github.com") {
      addKey(nameKeys, compact(dom), d);
      addKey(nameKeys, compact(dom.replace(/\.[a-z]+$/, "")), d);
    }
    const repo = e.kind === "repo" && /github\.com\/[^/]+\/([^/#?]+)/.exec(e.url || "");
    if (repo) addKey(nameKeys, compact(repo[1]), d);
    for (const m of `${e.desc || ""} ${e.about || ""}`.matchAll(/\b(?:formerly(?: known as)?|previously(?: known as)?|successor to|renamed from)\s+([A-Z][\w.\-/]*(?:\s+[A-Z][\w.\-/]*){0,2})/g))
      addKey(formerKeys, compact(m[1]), d);
  });
  // words a name may carry or drop: "lucide icons" → Lucide, "aceternity" → Aceternity UI
  const GENERIC = new Set(["ui", "icons", "icon", "library", "components", "component", "css", "illustrations", "palette", "kit", "app", "website", "site"]);
  function navigational(query, concepts) {
    // a query made only of design vocabulary ("icon library") describes what it wants; it does not name a site
    if (concepts.every((c) => ["element", "variant", "category", "tr"].includes(c.kind) || (c.kind === "word" && GENERIC.has(c.word)))) return [];
    const words = split(query.replace(/^https?:\/\//, "").replace(/^www\./, ""));
    if (!words.length) return [];
    const whole = compact(words.join(""));
    const keys = [whole];
    if (words.length === 1) keys.push(whole + "ui");
    if (words.length > 1 && GENERIC.has(words.at(-1))) keys.push(compact(words.slice(0, -1).join("")));
    const hit = [...keys.flatMap((k) => nameKeys.get(k) || []), ...(formerKeys.get(whole) || [])]; // an old name only as a whole
    if (!hit.length && whole.length >= 6) for (const [k, ds] of nameKeys) if (k.length >= 6 && editDistance1(whole, k)) hit.push(...ds);
    return [...new Set(hit)];
  }

  /** One query → concepts: [{ word, alts: [{ terms: [term], weight }] }] (score of a concept = best alt). */
  function analyse(query) {
    // Phrases are matched on every word ("list has no items" → empty-state); stopwords only never score alone.
    const words = split(query);
    const used = words.map(() => false);
    const concepts = [];
    const els = [];
    // tag.mjs tokenises ASCII-only: map its token positions back to our words
    const at = [];
    words.forEach((w, k) => tokAscii(w).forEach(() => at.push(k)));
    const text = words.join(" ");
    const take = (a, b) => {
      for (let k = a; k <= b; k++) used[k] = true;
      return words.slice(a, b + 1).join(" ");
    };
    // 1. taxonomy elements and variants ("nav menu" → el:navbar, "mega menu navbar" → + va:navbar/mega-menu)
    for (const h of elementsIn(text, { field: "name" })) {
      if (els.includes(h.el) || at[h.span[0]] === undefined) continue;
      els.push(h.el);
      const word = take(at[h.span[0]], at[h.span[1] - 1]);
      const typed = split(word).filter((w) => !STOP.has(w)).map(stemWord);
      // the tag and the typed words add up: "Navbar Gallery" (tag + name) ranks above a tagged "awwwards-nav".
      // When a stopword was dropped the words no longer mean the phrase, so they count only on a tagged doc (`gated`):
      // "no items" (empty-state) types just "item", which every "List Item" has.
      const gated = typed.length < split(word).length;
      concepts.push({ word, kind: "element", el: h.el, alts: [{ terms: [elTerm(h.el), ...typed], weight: 1, gated }] });
    }
    for (const el of els)
      for (const v of variantsIn(text, el)) {
        const va = TAXONOMY.elements.find((e) => e.id === el).variants.find((x) => x.id === v);
        const alias = va.aliases.find((a) => text.includes(a)) || v;
        split(alias).forEach((w) => {
          const k = words.indexOf(w);
          if (k >= 0) used[k] = true;
        });
        concepts.push({ word: alias, kind: "variant", el, variant: v, alts: [{ terms: [vaTerm(el, v), ...tokens(alias)], weight: 1 }] });
      }
    // 2. synonyms, categories and Turkish aliases, longest phrase first; one concept per synonym group
    const stems = words.map(stemWord);
    const groups = new Set();
    for (const row of PHRASES)
      for (let i = 0; i + row.phrase.length <= words.length; i++) {
        if (row.phrase.some((w, j) => used[i + j] || (words[i + j] !== w && stems[i + j] !== stemWord(w)))) continue;
        if (row.phrase.every((w) => STOP.has(w))) continue;
        const word = take(i, i + row.phrase.length - 1);
        if (row.group && groups.has(row.group)) continue;
        if (row.group) groups.add(row.group);
        concepts.push({ word, kind: row.kind, alts: row.alts });
      }
    // 3. the remaining words, with a fuzzy fallback for unknown words of 5+ letters
    words.forEach((w, k) => {
      if (used[k] || STOP.has(w)) return;
      const t = stemWord(w);
      const alts = [{ terms: [t], weight: 1 }];
      if (!P[t] && w.length >= 5) for (const v of vocab) if (editDistance1(t, v)) alts.push({ terms: [v], weight: 0.6 });
      concepts.push({ word: w, kind: "word", alts });
    });
    return { concepts, elements: els, empty: !words.length };
  }

  // BM25F contribution of one term: Map(doc → [score, mask])
  function termScores(t) {
    const p = P[t];
    const out = new Map();
    if (!p) return out;
    const w = idf(t);
    for (let k = 0; k < p.length; k += 3) {
      const d = p[k];
      const tf = p[k + 1] / 100;
      out.set(d, [(w * tf * (K1 + 1)) / (tf + K1), p[k + 2]]);
    }
    return out;
  }

  const wordIdf = (alt) => alt.terms.filter((t) => !t.includes(":")).reduce((n, t) => n + idf(t), 0);

  const termCache = new Map();
  const scoresOf = (t) => {
    if (!termCache.has(t)) {
      if (termCache.size > 2000) termCache.clear();
      termCache.set(t, termScores(t));
    }
    return termCache.get(t);
  };

  // the field names of a posting mask ("listed" shows as element, "page" as description), made once per mask value
  const maskNames = new Map();
  const fieldNames = (mask) => {
    let names = maskNames.get(mask);
    if (!names) maskNames.set(mask, (names = [...new Set(FIELDS.filter((_, i) => mask & (1 << i)).map((f) => (f === "listed" ? "element" : f === "page" ? "description" : f)))]));
    return names;
  };

  // Prior: small, capped. Readable entries and items with code first; no popularity.
  // Items an auto pattern wrote (`auto: true`, tools/sitemap-items.mjs) are one of hundreds of
  // look-alikes on the same site: they rank just below curated and hand-mapped items.
  // An entry with mapped pages is readable through them (search_resources shows it `pages:N`, not `unreadable:`), so it
  // gets the readable prior: cta.gallery and navbar.design have no llms.txt but 504 and 29 mapped pages. An unreadable
  // entry with a record is penalised less than one without: the record describes it fully even if its pages can't be fetched.
  const AUTO_ITEM = 0.92;
  function prior(d) {
    if (isItem(d)) {
      const i = itemOf(d);
      return (i.access === "code" ? 1.06 : i.access === "gated" ? 0.94 : 1) * (i.local ? 1.04 : 1) * (i.auto ? AUTO_ITEM : 1);
    }
    const e = entries[d];
    if (mapped.has(e.id)) return 1.08;
    if (e.reach && e.reach.ok === false) return hasRecord(e) ? 0.95 : 0.85;
    const p = e.probe || {};
    return p.registry || p.registry_index || p.registry_root || p.llms || e.kind === "repo" ? 1.08 : 1;
  }

  /** filters: { element, variant, kind, category, registry, access, stack, scope: "all" | "entries" | "items" } */
  function passes(d, f) {
    if (f.scope === "entries" && isItem(d)) return false;
    if (f.scope === "items" && !isItem(d)) return false;
    const entry = entryOf(d);
    if (f.kind && (isItem(d) || entry.kind !== f.kind)) return false;
    if (f.category && !entry?.categories.includes(f.category)) return false;
    if (f.registry && (!isItem(d) || (entry.id !== f.registry && entry.domain !== f.registry))) return false;
    if (isItem(d)) {
      const i = itemOf(d);
      if (f.element && !(i.elements || []).includes(f.element)) return false;
      if (f.variant && !Object.values(i.variants || {}).some((vs) => vs.includes(f.variant))) return false;
      if (f.access && i.access !== f.access) return false;
      if (f.stack && !(i.stacks || []).includes(f.stack)) return false;
    } else {
      if (f.element && !index.entry_elements[d].includes(f.element)) return false;
      if (f.variant || f.access || f.stack) return false;
    }
    return true;
  }

  /** doc → { s, hit: count of concepts, matched } for every doc a concept scores */
  function scoreConcepts(concepts) {
    const acc = new Map();
    // A plain word counts 0.7 of a concept the taxonomy knows (element, synonym, category …) when the query has one:
    // in "brand mark ideas for a new startup" the logo concept says what is asked, "ideas" and "startup" only describe it.
    const plain = concepts.some((c) => c.kind !== "word") ? 0.7 : 1;
    for (const c of concepts) {
      const best = new Map(); // doc → [score, mask]
      // A synonym's words count at most as much as the typed words would: their idf is capped at the typed alt's.
      // Uncapped, a rarer synonym outweighs the word itself ("radix" for "shadcn": every Radix repo above shadcn/ui).
      const typedIdf = wordIdf(c.alts[0]);
      for (const alt of c.alts) {
        const scale = typedIdf && alt !== c.alts[0] ? Math.min(1, typedIdf / (wordIdf(alt) || typedIdf)) : 1;
        // tags (el:, va:, cat:) add up on their own; the words of an alt count only when all of them are there,
        // so "no items" (empty state) does not reward every "list item"
        const tags = alt.terms.filter((t) => t.includes(":")).map(scoresOf);
        const words = alt.terms.filter((t) => !t.includes(":")).map(scoresOf);
        const docs = new Set([...tags, ...words].flatMap((m) => [...m.keys()]));
        for (const d of docs) {
          let s = 0;
          let mask = 0;
          for (const m of tags) {
            const v = m.get(d);
            if (v) {
              s += v[0];
              mask |= v[1];
            }
          }
          if ((!alt.gated || s) && words.every((m) => m.has(d)))
            for (const m of words) {
              const v = m.get(d);
              s += v[0] * scale;
              mask |= v[1];
            }
          if (!s) continue;
          s *= alt.weight;
          const cur = best.get(d);
          if (!cur || s > cur[0]) best.set(d, [s, mask]);
        }
      }
      const weight = c.kind === "word" ? plain : 1;
      for (const [d, [s, mask]] of best) {
        let a = acc.get(d);
        if (!a) acc.set(d, (a = { s: 0, hit: 0, matched: [] }));
        a.s += s * weight;
        a.hit++;
        a.matched.push([c.word, fieldNames(mask)[0] || "text"]);
      }
    }
    return acc;
  }

  /** A doc's score from its concept hits: coverage of the n concepts, all of them a bonus, times the prior. */
  const conceptScore = (d, a, n) => {
    const coverage = a.hit / n;
    return a.s * (0.35 + 0.65 * coverage * coverage) * (a.hit === n && n > 1 ? 1.25 : 1) * prior(d);
  };

  /** → { analysis, ranked: [{ d, score, matched: [[word, field]] }] } over every doc that passes the filters */
  function rank(query, f = {}) {
    const analysis = analyse(query || "");
    const { concepts } = analysis;
    if (!concepts.length) return { analysis, ranked: rankFilters(f) };
    const acc = scoreConcepts(concepts);
    const ranked = [];
    const n = concepts.length;
    for (const [d, a] of acc) {
      if (!passes(d, f)) continue;
      ranked.push({ d, score: conceptScore(d, a, n), matched: a.matched });
    }
    const top = ranked.reduce((m, r) => Math.max(m, r.score), 0) || 1;
    for (const d of navigational(query || "", concepts)) {
      if (!passes(d, f)) continue;
      const r = ranked.find((x) => x.d === d);
      if (r) r.score = Math.max(r.score, top * 1.01);
      else ranked.push({ d, score: top * 1.01, matched: [[String(query), "name"]] });
    }
    ranked.sort((a, b) => b.score - a.score || a.d - b.d);
    return { analysis, ranked };
  }

  // ---------------------------------------------------------------- filters only (brief 20b)
  // `{category: "fonts"}`, `{element: "navbar"}`, `{kind: "repo"}` with no query words. Sorting every passing doc by
  // name put "1942 Report" and "20 Db" first. Now the filters themselves are the query: an element or variant is its
  // taxonomy concept, a category its tag plus its own aliases (as the query path builds them), scored the same way;
  // matched stays empty (the words are not the agent's). Items are spread: at most ITEMS_PER_ENTRY of one entry before
  // any entry's next ones. What nothing scores (a category's items have no category of their own, a weak entry tag,
  // every doc of a kind-only call) comes last, spread over entries (items) or primary categories (entries) instead
  // of A–Z; the counts never change. Inside one site (a registry filter: list_pages, search_components {registry}) the
  // name order stays: it is that site's directory.
  const ITEMS_PER_ENTRY = 2;
  // An entry that lists the category second or later (a branding archive under fonts) counts this much of one whose
  // primary category it is (a record names its primary category first).
  const SECONDARY_CATEGORY = 0.6;

  function filterConcepts(f) {
    const out = [];
    if (f.element) {
      const c = analyse(f.element.replace(/-/g, " ")).concepts.find((x) => x.kind === "element" && x.el === f.element);
      out.push(c || { word: f.element, kind: "element", el: f.element, alts: [{ terms: [elTerm(f.element)], weight: 1 }] });
    }
    if (f.variant) {
      const owners = TAXONOMY.elements.filter((e) => (!f.element || e.id === f.element) && (e.variants || []).some((v) => v.id === f.variant));
      if (owners.length) out.push({ word: f.variant, kind: "variant", alts: owners.map((e) => ({ terms: [vaTerm(e.id, f.variant), ...tokens(f.variant.replace(/-/g, " "))], weight: 1 })) });
    }
    if (f.category) {
      const c = TAXONOMY.categories.find((x) => x.id === f.category);
      if (c) out.push({ word: c.id, kind: "category", alts: [c.id.replace(/-/g, " "), ...c.aliases].map((a) => ({ terms: [...tokens(a), catTerm(c.id)], weight: 1 })) });
    }
    return out;
  }

  /** Round-robin over groups (in the order given): the first of each, then the second of each … */
  function spread(groups) {
    const out = [];
    for (let k = 0, more = true; more; k++) {
      more = false;
      for (const g of groups)
        if (k < g.length) {
          out.push(g[k]);
          more = true;
        }
    }
    return out;
  }

  function rankFilters(f) {
    const passing = [];
    for (let d = 0; d < N; d++) if (passes(d, f)) passing.push(d);
    const nameOf = (d) => (isItem(d) ? itemOf(d).name : entries[d].name).toLowerCase();
    if (f.registry) {
      const ranked = passing.map((d) => ({ d, score: prior(d), matched: [] }));
      return ranked.sort((a, b) => b.score - a.score || nameOf(a.d).localeCompare(nameOf(b.d)));
    }
    const concepts = filterConcepts(f);
    const acc = concepts.length ? scoreConcepts(concepts) : new Map();
    const secondary = (d) => (f.category && !isItem(d) && entries[d].categories[0] !== f.category ? SECONDARY_CATEGORY : 1);
    const scored = passing.filter((d) => acc.has(d)).map((d) => ({ d, score: conceptScore(d, acc.get(d), concepts.length) * secondary(d), matched: [] }));
    scored.sort((a, b) => b.score - a.score || a.d - b.d);
    // at most ITEMS_PER_ENTRY items of one entry, then the next round: the order inside each round stays by score
    const rounds = [];
    const seen = new Map();
    for (const r of scored) {
      let k = 0;
      if (isItem(r.d)) {
        const parent = itemOf(r.d).parent;
        const n = seen.get(parent) || 0;
        seen.set(parent, n + 1);
        k = Math.floor(n / ITEMS_PER_ENTRY);
      }
      (rounds[k] ||= []).push(r);
    }
    const ranked = rounds.flat();
    // scores stay non-increasing down the list (the answer's "strong hit" cut reads them in order)
    for (let i = 1; i < ranked.length; i++) ranked[i].score = Math.min(ranked[i].score, ranked[i - 1].score);
    // the rest: entries spread over their primary category (taxonomy order), items over their entry (best-ranked entry
    // first), each in the source's own order; after every scored doc
    const entryRank = new Map(ranked.filter((r) => !isItem(r.d)).map((r, n) => [entries[r.d].id, n]));
    const rest = passing.filter((d) => !acc.has(d));
    const byGroup = new Map();
    for (const d of rest) {
      const key = isItem(d) ? `i:${itemOf(d).parent}` : `e:${entries[d].categories[0] || ""}`;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(d);
    }
    const catOrder = new Map(TAXONOMY.categories.map((c, n) => [`e:${c.id}`, n]));
    const groupRank = (key) => (key.startsWith("e:") ? -1e6 + (catOrder.get(key) ?? 1e5) : entryRank.get(key.slice(2)) ?? 1e6);
    const groups = [...byGroup].sort((a, b) => groupRank(a[0]) - groupRank(b[0]) || a[0].localeCompare(b[0])).map(([, ds]) => ds);
    for (const g of groups) if (!isItem(g[0])) g.sort((a, b) => prior(b) - prior(a) || nameOf(a).localeCompare(nameOf(b)));
    for (const d of spread(groups)) ranked.push({ d, score: 0, matched: [] });
    return ranked;
  }

  return { analyse, rank, isItem, itemOf, entryOf, description, image, close, entries, items, N, E, entryElements: index.entry_elements };
}
