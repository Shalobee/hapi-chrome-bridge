// Hapi Chrome Bridge — approval-gate decision logic (Phase 3, slice A).
// PURE functions only: no chrome.* APIs, so tests_gate.js can run this under node.
// Loaded into the service worker via importScripts("gate.js") at top level.
"use strict";

// State-changing ops that queue for human approval when mode=ask and the tab's
// origin is not on the allowlist. Reads (get_text, find, forms, title_url, html,
// query, capture, wait_for, autocomplete_check) and scroll stay instant —
// only things that can mutate page state or navigate are gated. `back` gates for
// consistency with `navigate`, and `eval` gates because arbitrary JS can click,
// submit forms, navigate, or send authenticated fetch() requests.
const GATED_OPS = new Set([
  "click", "click_xy", "type", "press", "type_focused",
  "type_in", "form_fill", "dom_click", "click_and_verify",
  // v0.9.62: focus moves DOM focus — a state change, gated like the other input ops.
  "focus",
  "navigate", "back",
  // slice B+: opening a tab = attaching it to the consent group — gated so no new
  // site joins without a human decision (decision origin comes from the URL).
  "open_tab",
  // v0.9.70: sets real files on a page's <input type=file> — a state change the
  // page sees (its FileList changes), gated like the other input ops.
  "upload_file",
  // v0.9.80: trusted mouse drag reorders page state (dnd-kit sortable grids) — gated like
  // the other input ops. The whole gesture is one held debugger session (see background.js).
  "drag",
  // Arbitrary JS via Runtime.evaluate can mutate DOM, submit forms, navigate, or issue
  // authenticated fetch() calls — leaving it ungated would let an agent bypass mode=ask.
  "eval",
]);

// Normalize whatever is stored under hapi.gate. Mode defaults to "auto" (gate OFF)
// per the roadmap intent — ask must be explicitly armed by the user.
function gateConfig(c) {
  c = c || {};
  const mode = (c.mode === "ask") ? "ask" : "auto";
  let allowlist = [];
  if (Array.isArray(c.allowlist)) {
    allowlist = c.allowlist.map((o) => String(o).trim().toLowerCase()).filter(Boolean);
  }
  return { mode, allowlist };
}

// Returns true when `op` on a tab at `origin` must queue for human approval.
function shouldGate(op, origin, cfg) {
  const g = gateConfig(cfg);
  if (g.mode !== "ask") return false;
  if (!GATED_OPS.has(op)) return false;
  // Approved site: the user allowed ALL actions on this origin (Claude's
  // "Your approved sites" semantics).
  if (origin && g.allowlist.includes(String(origin).trim().toLowerCase())) return false;
  return true;
}

// v0.9.106 (defect O3): the navigate decision (DESTINATION origin + http(s)-only scheme
// guard, v0.9.103 security review) used to live INLINE in background.js gateIntercept —
// the offscreen exec gate path re-implemented only the tab-current-origin check, so an
// allowlisted tab could navigate anywhere (and to javascript:/file:) ungated. Lifted here
// so ONE rule serves every dispatch path (gateIntercept + the exec case). Pure: no chrome.*.
function navigateGuard(args) {
  const raw = String((args || {}).url || "");
  let dest = null;
  try { dest = new URL(raw); } catch (_) {}
  if (!dest || !/^https?:$/i.test(dest.protocol)) {
    return { refused: true, code: "bad_scheme",
             error: "navigate_refused: only http(s) destinations are allowed (got " + raw.slice(0, 80) + ")" };
  }
  return { refused: false, origin: dest.origin };   // the GATE decision is on where we are GOING
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { GATED_OPS, gateConfig, shouldGate, navigateGuard };
}
