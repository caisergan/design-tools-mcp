// Hot reload for tools/mcp.mjs (MCP-PLAN Phase 7): a rebuild (tools/build.mjs writes catalog.json, then
// search-index.json) reaches a running server without a restart. No fs.watch: on macOS it loses files that are
// replaced, so the server calls check() when a request arrives and the files' mtime and size are compared, at most
// once every `checkEvery` ms.
//
//   const r = createReloader({ files: [catalog, index], optional: [screenshots], load, apply })
//   r.check(); r.begin(); …handle the request…; r.end()
//
// - `optional` files count like the others when they change, appear or go away, but a missing one never blocks a load
//   (the screenshot manifest: none means no screenshots).
// - A change is loaded only once every file is present and none was written in the last `settle` ms (a build
//   writes catalog.json seconds before search-index.json).
// - load() builds the whole new state, synchronously; apply() swaps it in with one assignment. A request in
//   flight (an async tool waiting on the network) never sees a swap: the swap waits until none is in flight.
// - A failed load (bad JSON, a missing file, an index built from another catalog) keeps the old state and logs
//   one line; the same files are not retried until one of them changes again.
import { statSync } from "node:fs";

/** The stat of each file, or null when one is missing. */
function statAll(files, stat) {
  try {
    return files.map((f) => stat(f));
  } catch {
    return null;
  }
}

const sigOf = (sts) => sts?.map((st) => `${st.mtimeMs}:${st.size}`).join("|") ?? null;

/** `mtime:size` of each file, or null when one is missing. */
export const signature = (files, stat = statSync) => sigOf(statAll(files, stat));

/** The stat of each optional file, null for a missing one. */
const statOptional = (files, stat) =>
  files.map((f) => {
    try {
      return stat(f);
    } catch {
      return null;
    }
  });
const optionalSig = (sts) => sts.map((st) => (st ? `${st.mtimeMs}:${st.size}` : "-")).join("|");

export function createReloader({ files, optional = [], load, apply, checkEvery = 3_000, settle = 2_000, now = Date.now, stat = statSync, log = console.error }) {
  const fullSig = () => {
    const sts = statAll(files, stat);
    if (!sts) return { sts: null, sig: null };
    const extra = statOptional(optional, stat);
    return { sts: [...sts, ...extra.filter(Boolean)], sig: optional.length ? `${sigOf(sts)}#${optionalSig(extra)}` : sigOf(sts) };
  };
  let loaded = fullSig().sig; // taken before the caller's first load: a write during it is seen as a change
  let failed = null; // the signature whose load failed: not retried until the files change
  let lastCheck = -Infinity;
  let inflight = 0;
  let due = false; // a change waits for the requests in flight

  function check({ force = false } = {}) {
    const t = now();
    if (!force && t - lastCheck < checkEvery) return false;
    lastCheck = t;
    const { sts, sig } = fullSig();
    if (sig === loaded || (sig !== null && sig === failed)) return false;
    if (sig === null) {
      if (failed !== "missing") log(`design-resources: reload skipped — ${files.join(" or ")} is missing; keeping the loaded catalog`);
      failed = "missing";
      return false;
    }
    if (settle > 0 && t - Math.max(...sts.map((st) => st.mtimeMs)) < settle) return false; // still being written (mtimes can lead Date.now() by < 1 ms)
    if (inflight > 0) {
      due = true;
      return false;
    }
    const t0 = performance.now();
    let state;
    try {
      state = load();
    } catch (e) {
      failed = sig;
      log(`design-resources: reload failed — ${e.message}; keeping the loaded catalog`);
      return false;
    }
    apply(state);
    loaded = sig;
    failed = null;
    log(`design-resources: reloaded ${state.summary || "the catalog"} in ${Math.round(performance.now() - t0)} ms`);
    return true;
  }

  return {
    check,
    begin() {
      inflight++;
    },
    end() {
      inflight = Math.max(0, inflight - 1);
      if (!inflight && due) {
        due = false;
        check({ force: true });
      }
    },
  };
}
