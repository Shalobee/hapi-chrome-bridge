// Hapi Chrome Bridge — named CDP hold tracking (v0.9.63 T1).
// PURE functions only: no chrome.* APIs, so tests_holds.js can run this under node.
// Loaded into the service worker via importScripts("holds.js") at top level.
"use strict";

// State: Map<tabId(number), Set<reason>> — NAMED reasons replace the old raw integer
// refcount (cdpHoldCount) so each owner releases only its own hold:
//   "net"        = persistent netlog arm (survives across ops until disarmed/cancelled)
//   "op_<seq>"   = one in-flight cdp() session — UNIQUE token per call since v0.9.64 A (the old
//                  shared constant let the first finisher's release detach under a live op)
//   "ev_<handle>"= one in-flight async eval (holds the debugger for the script's lifetime)
// The old shared count let netDisarm steal an eval's hold and vice versa; with named
// reasons, deleting "net" while an "ev_…" hold exists leaves the tab held.
const holds = new Map();

// Tab keys are normalized so holdAdd("5", …) and holdAdd(5, …) address the same tab —
// chrome events deliver numeric ids but storage/panel paths can pass strings.
function _key(tabId) { return Number(tabId); }

// Returns true if this call created the FIRST hold on the tab → caller must attach
// the debugger. Idempotent per reason: re-adding a live reason returns false and
// changes nothing (netArm is safe to call twice; cdp() ops never double-count).
function holdAdd(tabId, reason) {
  const k = _key(tabId);
  let s = holds.get(k);
  if (!s) { s = new Set(); holds.set(k, s); }
  if (s.has(reason)) return false;
  const first = s.size === 0;
  s.add(reason);
  return first;
}

// Returns true if the set is now EMPTY (and was non-empty before this delete) → caller
// must detach the debugger. Deleting a reason that isn't present is a no-op returning
// false — so double-release (settle path + cancel path racing) can never underflow or
// steal another owner's hold.
function holdDel(tabId, reason) {
  const k = _key(tabId);
  const s = holds.get(k);
  if (!s || !s.has(reason)) return false;
  s.delete(reason);
  if (s.size === 0) { holds.delete(k); return true; }
  return false;
}

// Total: clears every reason on the tab, returns true if there was anything to clear.
// Used on tab close and in the chrome.debugger.onDetach handler — both must be safe to
// call when the tab already has no holds (returns false, changes nothing).
function holdClear(tabId) {
  const k = _key(tabId);
  if (!holds.has(k)) return false;
  holds.delete(k);
  return true;
}

// Reason-scoped armed check — "is NETLOG armed on this tab" (not "does anything hold").
function holdHas(tabId, reason) {
  const s = holds.get(_key(tabId));
  return !!s && s.has(reason);
}

// Any hold at all — the cdpDrop() guard: while true, a per-op session ending must NOT
// detach (netlog capture or an async eval still needs the debugger).
function holdAny(tabId) {
  const s = holds.get(_key(tabId));
  return !!s && s.size > 0;
}

// Array COPY of the live reasons — never the Set itself (onDetach diagnostics: the
// caller may mutate or log it after we've cleared state).
function holdReasons(tabId) {
  const s = holds.get(_key(tabId));
  return s ? [...s] : [];
}

// Tab ids carrying `reason` — boot uses this to know which tabs are net-armed.
function holdTabsWith(reason) {
  const out = [];
  for (const [k, s] of holds) if (s.has(reason)) out.push(k);
  return out;
}

// ---- v0.9.64 B: detaching-in-flight state -----------------------------------------
// tabIds with a detach in flight — chrome.debugger.onDetach must IGNORE their events
// (they are our own, self-inflicted). cdpDrop() marks BEFORE the detach IPC and clears in
// finally; onDetach's first check skips marked tabs so a delayed self-event can never wipe
// a NEWER op's holds. This state is INDEPENDENT of the hold map: marking/clearing detaching
// NEVER touches holds — a live "op_…"/"net"/"ev_…" reason survives our own detach events,
// which is exactly what lets onDetach skip self-events without eating a live op's hold.
const detaching = new Set();

// Idempotent: returns true only if this call newly marked the tab.
function holdMarkDetaching(tabId) {
  const k = _key(tabId);
  if (detaching.has(k)) return false;
  detaching.add(k);
  return true;
}

// Idempotent: returns true only if the tab was actually marked.
function holdClearDetaching(tabId) {
  const k = _key(tabId);
  if (!detaching.has(k)) return false;
  detaching.delete(k);
  return true;
}

function holdIsDetaching(tabId) {
  return detaching.has(_key(tabId));
}

// Plain {tabId: [reasons]} — logging only (e.g. sw.log diagnostics).
function holdSnapshot() {
  const out = {};
  for (const [k, s] of holds) out[k] = [...s];
  return out;
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { holdAdd, holdDel, holdClear, holdHas, holdAny, holdReasons, holdTabsWith, holdSnapshot, holdMarkDetaching, holdClearDetaching, holdIsDetaching };
}
