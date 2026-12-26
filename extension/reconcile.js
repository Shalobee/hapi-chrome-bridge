// Hapi Chrome Bridge — keepalive reconciliation plans (v0.9.68 A).
// PURE functions only: no chrome.* APIs, so tests_reconcile.js can run this under node.
// Loaded into the service worker via importScripts("reconcile.js") at top level; the SW glue
// (background.js keepalive alarm handler) executes the plans these return — one bounded pass
// per 30s tick in sw-socket mode.
//
// Why this exists: boot() prunes dead attached tabs once per SW lifetime, but the bridge WS +
// 30s keepalive keeps ONE SW instance alive for days — a tab closed while the SW was frozen
// (Chrome drops onRemoved to frozen MV3 SWs) is never seen by any event-driven cleanup layer.
// The same blind spot leaves "net" holds armed with no live CDP session (capture silently dead),
// and tabs stranded in our Hermes/agent groups after their registry entry went stale. This
// module computes WHAT should change; the glue decides HOW (and logs).
"use strict";

// ---- internal helpers (total: never throw) ----------------------------------------------
function _isObj(x) { return !!x && typeof x === "object"; }
// A usable membership set: an object with a working .has() (a real Set in practice — the glue
// builds liveIds from chrome.tabs.query({}) and passes cdpAttached through). Anything else is
// treated as "no evidence", which every plan below resolves to NO ACTION.
function _usableSet(x) { try { return (_isObj(x) && typeof x.has === "function") ? x : null; } catch (_) { return null; } }

// prunePlan(attached, liveIds)
//   attached: { "<tabId>": meta } as stored in hapi.attached / sw.attached (string keys).
//   liveIds:  Set of Number tabIds currently existing in Chrome (from chrome.tabs.query({})).
//   Returns:  { keep: same shape minus removed, removed: [Number, …] ascending }.
// Total-function rules: attached null/undefined/non-object → empty result. liveIds unusable
// (null/undefined/no .has) → NO liveness evidence → nothing is pruned and everything is kept:
// a failed query must never detach live tabs; the next tick retries with a real query.
// Non-numeric keys are dropped from keep silently — they can't be tab ids, so there is no
// resolveDetach target for them (they do NOT appear in removed).
function prunePlan(attached, liveIds) {
  const keep = {};
  const removed = [];
  if (!_isObj(attached)) return { keep, removed };
  const live = _usableSet(liveIds);
  if (!live) return { keep: Object.assign({}, attached), removed: [] };   // no evidence → no pruning
  for (const k of Object.keys(attached)) {
    const id = Number(k);
    if (!Number.isFinite(id)) continue;   // not a tab id — drop, nothing to detach
    let isLive = false;
    try { isLive = live.has(id); } catch (_) { isLive = false; }
    if (isLive) keep[k] = attached[k];
    else removed.push(id);
  }
  removed.sort((a, b) => a - b);   // deterministic order regardless of Object.keys order
  return { keep, removed };
}

// rearmPlan(netHolds, cdpAttachedSet)
//   netHolds:        Set (or array) of tabIds with a live "net" hold (holdTabsWith("net")).
//   cdpAttachedSet:  Set of tabIds with a LIVE CDP session (the SW's cdpAttached).
//   Returns:         [tabIds that are armed but have no session — need re-arm], ascending.
// Total-function rules: either input null/undefined → empty result. netHolds not iterable, or
// cdpAttachedSet unusable → empty result (can't verify which sessions died → no action; the
// next tick retries). A .has() that throws mid-check is treated as "session alive" — conservative.
function rearmPlan(netHolds, cdpAttachedSet) {
  const out = [];
  if (!_isObj(netHolds)) return out;
  const live = _usableSet(cdpAttachedSet);
  if (!live) return out;   // can't verify sessions → no action (netArm is idempotent, but a blind re-arm every tick is noise)
  let ids = [];
  try { for (const x of netHolds) ids.push(x); } catch (_) { return out; }   // not iterable → empty result
  const seen = new Set();
  for (const x of ids) {
    const id = Number(x);
    if (!Number.isFinite(id) || id <= 0) continue;   // tab ids are positive integers — null/"" coerce to 0 and must not become a phantom "tab 0"
    let hasSession = true;
    try { hasSession = live.has(id); } catch (_) { hasSession = true; }   // .has threw → assume alive, don't re-arm
    if (!hasSession && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.sort((a, b) => a - b);
}

// groupMovePlan(groupTabs, attachedKeys)
//   groupTabs:    { "<groupId>": [Number tabId, …] } for OUR groups only (the caller filters —
//                  user-created groups must never reach this function).
//   attachedKeys: Set of String(tabId) currently attached.
//   Returns:      [tabIds to move into the Detached group], ascending — NEVER includes attached
//                 tabs (they belong in their agent's group; moving one would break ownership).
// Total-function rules: either input null/undefined → empty result. attachedKeys not iterable →
// empty result (can't tell which tabs are attached → never move anything). Non-array member
// lists and non-numeric tab ids inside them are skipped without throwing.
function groupMovePlan(groupTabs, attachedKeys) {
  const out = [];
  if (!_isObj(groupTabs)) return out;
  if (!_isObj(attachedKeys)) return out;   // can't verify attachment → no action
  const att = new Set();
  try { for (const k of attachedKeys) att.add(String(k)); } catch (_) { return out; }   // not iterable → empty result
  const seen = new Set();
  for (const gid of Object.keys(groupTabs)) {
    const tabs = groupTabs[gid];
    if (!Array.isArray(tabs)) continue;   // weird shape → skip that group, don't throw
    for (const x of tabs) {
      const id = Number(x);
      if (!Number.isFinite(id) || id <= 0) continue;   // tab ids are positive integers — null/"" coerce to 0 and must not become a phantom "tab 0"
      if (att.has(String(id))) continue;  // NEVER include attached tabs
      if (!seen.has(id)) { seen.add(id); out.push(id); }   // dedupe across groups
    }
  }
  return out.sort((a, b) => a - b);
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { prunePlan, rearmPlan, groupMovePlan };
}
