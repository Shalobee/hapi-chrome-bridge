// inputcad.js — v0.9.98 F2: human typing cadence + click hit-test guard.
// Pure and node-testable (tests_inputvis.js), mirroring the swheal.js/holds.js pattern:
// no chrome APIs, importScripts'd into the SW, functions land in the global scope.
//
// Why: cdpTypeRealKeys fired per-char key events with ZERO inter-key delay, so even
// the human-visible path finished in a blink (the user: "the moving cursor is rarely seen").
// The delay math lives here — SEEDed so an op's cadence is reproducible from its args
// (the same text + speed replays the same rhythm; tests pin exact numbers).
// The hit-test guard expression lives here too: a click that lands on a covering
// overlay was silently clicking the overlay; diagnosis (not refusal) beats guessing.

const CADENCE = {
  baseMin: 35, baseMax: 90,        // inter-key jitter (ms)
  wordMin: 120, wordMax: 260,      // extra pause at a word boundary (space/newline)
  sentenceEndMs: 300,              // extra pause after . ! ? , ; : (fixed bonus, additive)
};

// mulberry32 — tiny deterministic PRNG; same seed => same rhythm.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Default seed derived from the text, so a type op is reproducible without callers
// threading a seed through every frame; an explicit opts.seed overrides it.
function defaultSeedFor(text) {
  let h = 2166136261 >>> 0;   // FNV-1a 32-bit
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// One delay per character of `text` (delay = pause to make BEFORE pressing that char).
// opts: { speed (SPEED multiplier; 0 => [] — instant real keys), seed }.
// v0.9.103: speed now DIVIDES the delays — `--speed 4` is 4× FASTER, matching the CLI/MCP
// docs and CHANGELOG ("2 = twice as fast"). Pre-v0.9.103 it multiplied (4 was 4× slower).
// A char can stack bonuses: a newline is a word boundary AND a sentence end.
function cadenceDelays(text, opts) {
  opts = opts || {};
  text = String(text == null ? "" : text);
  if (!text.length) return [];
  const speed = (opts.speed === undefined || opts.speed === null) ? 1 : Number(opts.speed);
  if (!(speed > 0)) return [];   // speed 0 (or garbage) => zero delay
  const rnd = mulberry32(opts.seed === undefined ? defaultSeedFor(text) : (opts.seed >>> 0));
  const delays = [];
  let prev = "";
  for (const ch of text) {
    let d = CADENCE.baseMin + rnd() * (CADENCE.baseMax - CADENCE.baseMin);
    if (ch === " " || ch === "\n") d += CADENCE.wordMin + rnd() * (CADENCE.wordMax - CADENCE.wordMin);
    if (prev && ".!?,;:".includes(prev)) d += CADENCE.sentenceEndMs;   // space NOT included — it's the word bonus's job
    delays.push(Math.max(0, Math.round(d / speed)));
    prev = ch;
  }
  return delays;
}

// Bounds + seed exposed for tests (and for a future `hapi type --cadence` explainer).
function cadenceBounds() { return Object.assign({}, CADENCE); }

// Await a ms count in the SW (setTimeout-based; 0/negative = no-op).
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms | 0)));
}

// ---- F2-5b: covered_by hit-test guard (pure expression builder) ----
// `resolver` is an IN-PAGE expression producing the element we intend to click
// (querySelector / elementFromPoint / dom_click's finder). After the op's
// scrollIntoView + center measurement this expression answers: does
// document.elementFromPoint(x,y) hit the target (or one of its ancestors /
// descendants)? If NOT, and the winning node is not inside a [data-hapi-overlay]
// subtree (our own cursor/banner must never self-report), return
// {covered_by:{tag,path,text}} so the result carries the REAL click recipient.
// Diagnosis only: the op still proceeds (the click may still work via React
// delegation; refusing would break more than it fixes).
function hitTestGuardExpr(resolver, x, y) {
  return `(function () {
    const el = ${resolver};
    if (!el) return null;
    const hit = document.elementFromPoint(${x}, ${y});
    if (!hit) return null;
    if (hit === el || el.contains(hit) || hit.contains(el)) return null;
    if (hit.closest && hit.closest("[data-hapi-overlay]")) {
      // v0.9.103: the frame/cursor overlays are pointer-events:none, so a REAL hit inside
      // the overlay is by definition our interactive Take over/Resume pill — top-centre
      // page clicks silently pausing the agent behind a "success" result was a genuine
      // v0.9.102 trap. Report honestly (diagnosis only, like every covered_by).
      return { covered_by: { tag: hit.tagName.toLowerCase(), id: hit.id || "hapi-takeover",
               text: (hit.textContent || "").trim().slice(0, 40), hapi_own_ui: true,
               hint: "click landed on Hapi's own takeover control (top-centre pill) — aim away from the top edge or have the user Resume" } };
    }
    const path = [];
    for (let n = hit; n && n !== document.body; n = n.parentElement) {
      let p = n.tagName.toLowerCase();
      if (n.id) p += "#" + n.id;
      else if (typeof n.className === "string" && n.className.trim()) p += "." + n.className.trim().split(/\\s+/).slice(0, 2).join(".");
      path.push(p);
    }
    const text = (hit.textContent || "").trim().slice(0, 80);
    return { covered_by: { tag: hit.tagName.toLowerCase(), path: path.slice(0, 6), text } };
  })()`;
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { CADENCE, mulberry32, defaultSeedFor, cadenceDelays, cadenceBounds, sleepMs, hitTestGuardExpr };
}
