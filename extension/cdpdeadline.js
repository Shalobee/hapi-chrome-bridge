// Hapi Chrome Bridge — bounded CDP command helper (v0.9.81). Pure + node-testable
// (tests_cdp_deadline.js). Loaded into the service worker via importScripts in background.js.
//
// WHY: a `Runtime.evaluate` with awaitPromise:true whose awaited value lives in an execution
// context that Chrome tears down mid-navigation can NEVER settle — chrome.debugger.sendCommand's
// callback never fires (no error, no result), so the enclosing op hangs forever until the CLI's
// websocket timeout. Live repro 2026-11-22: reload a heavy SPA editor (Etsy listing editor) then
// immediately run a read op (title_url/eval run in-page via this path) → EVERY later op on that tab
// timed out with no error for tens of seconds until the page's context re-stabilised. Same class of
// failure cdpAttachBounded already guards for ATTACH; this guards the COMMAND.
//
// Fix: race the command against a hard deadline. On expiry we invoke onTimeout (the caller wires it
// to chrome.debugger.detach — which fires chrome.debugger.onDetach, clearing that tab's cdpAttached
// entry + named holds so the NEXT op re-attaches to the now-settled context: self-heal) and reject
// with an actionable error instead of hanging the op + CLI forever.
"use strict";

// sendFn: () => Promise — the cdpSend call (NOT invoked until the microtask, so a throwing sendFn
// rejects rather than throwing synchronously out of this helper).
// ms: hard deadline in milliseconds.
// onTimeout: optional; called exactly once, ONLY on the deadline path (never on resolve/reject).
function sendWithDeadline(sendFn, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { if (typeof onTimeout === "function") onTimeout(); } catch (_) {}
      reject(new Error("CDP command timed out after " + ms + "ms — the tab's JS execution context is wedged (usually mid-navigation). Session detached; re-run the op."));
    }, ms);
    Promise.resolve().then(() => sendFn()).then(
      (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } }
    );
  });
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { sendWithDeadline };
}
