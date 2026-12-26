// Hapi Chrome Bridge — toolbar badge resolution (v1 auto-error indicator).
// PURE functions only: no chrome.* APIs, so tests_badge.js can run this under node.
// Loaded into the service worker via importScripts("badge.js") at top level
// (ordering discipline: holds before gate; badge is standalone and last).
//
// The badge has TWO writers, both resolved through this module's constants so
// the glyphs/colors stay one source of truth:
//   1. the gate badge (updateGateBadge in background.js) — pending decisions >
//      needs-you > running turn > none; and
//   2. the completion badge (maybeNotifyCompletion, v0.9.26) — ✓/! on turn done.
// The auto-error "needs you" state slots into writer 1 as the priority middle.
"use strict";

// ---- Glyphs + colors (single source of truth) --------------------------------
// ⚡ needs-you: the agent hit a needs-human structured error (v1: needs_user_click)
// and is waiting on a human. Blue #4467ff = the brand accent used on the options
// page (.modeswitch .on / .togrow input accent). Deliberately NOT gate amber
// #d29922 (a pending decision — a stricter state), NOT completion red #f85149 /
// green #3fb950, and the glyph is distinguishable from ✓, !, the pending COUNT,
// and ⏹ at a glance. (Suggested in the card: "⚡" or "?"; ⚡ wins on readability.)
const GATE_BADGE = {
  pendingColor: "#d29922",   // amber = needs a decision (pre-existing)
  needsYouText: "⚡",
  needsYouColor: "#4467ff",  // blue = needs you (NOT amber — amber is reserved for pending)
  runningText: "⏹",
  runningColor: "#f85149",   // red = turn running (pre-existing)
};

// resolveBadge({pending, running, needsYou}) → {text, color}
// Documented priority: pending count (amber) > needsYou (⚡ blue) > running ⏹ (red) > none.
// pending is a COUNT (0+); running/needsYou are booleans. Color is null for "none"
// — the caller sets only the text (byte-equivalent to the pre-auto-error behavior,
// which set text "" and never touched the color in that branch).
function resolveBadge(state) {
  const s = state || {};
  const pending = s.pending > 0 ? s.pending : 0;
  if (pending > 0) {
    return { text: String(pending), color: GATE_BADGE.pendingColor };
  }
  if (s.needsYou) {
    return { text: GATE_BADGE.needsYouText, color: GATE_BADGE.needsYouColor };
  }
  if (s.running) {
    return { text: GATE_BADGE.runningText, color: GATE_BADGE.runningColor };
  }
  return { text: "", color: null };
}

// ---- auto-error decision ------------------------------------------------------
// v1 NEEDS-HUMAN ALLOWLIST: exactly one structured error field qualifies —
// needs_user_click:true (an op failed because the page needs a human click; the
// agent already carried target_selector for the retry). THE ALLOWLIST LIVES HERE
// (the `k in err && err[k] === true` check) so v2 can grow it by adding another
// field key; background.js only ever asks this function.
const AUTO_ERROR_FIELDS = ["needs_user_click"];

// autoErrorDecision({err, autoErrorOn}) → {fire, reason}
// Fires ONLY when the opt-in setting is ON AND the error carries an allowlisted
// needs-human field. reason is a notify_check event-log reason:
//   "auto_error_fired" — badge fired
//   "auto_error_off"   — not firing (setting off, or error not in the allowlist)
function autoErrorDecision(input) {
  const i = input || {};
  const err = i.err;
  const carries = err && typeof err === "object" &&
    AUTO_ERROR_FIELDS.some((k) => err[k] === true);
  if (!i.autoErrorOn || !carries) return { fire: false, reason: "auto_error_off" };
  return { fire: true, reason: "auto_error_fired" };
}

// ---- Per-tab needs-you state --------------------------------------------------
// Map<tabId(number), true> — pure in-module state (holds.js pattern), so the
// per-tab set/clear semantics are node-testable without loading the SW.
// Set where a needs_user_click error surfaces; cleared by the NEXT ok op on that
// tab, by panel/popup view (clearAll), and by the 60 s hapi_badge_clear alarm
// (clearAll — the badge is no longer warranted after the backstop window).
const needsYouMap = new Map();

function _key(tabId) { return Number(tabId); }

// Idempotent: returns true only if this call newly marked the tab.
function needsYouSet(tabId) {
  const k = _key(tabId);
  if (needsYouMap.has(k)) return false;
  needsYouMap.set(k, true);
  return true;
}

// Returns true if the tab was actually marked (and now unmarked) — caller
// refreshes the badge only on real change. Safe to call on an unmarked tab.
function needsYouClear(tabId) {
  return needsYouMap.delete(_key(tabId));
}

// Total: panel/popup view + alarm backstop. Returns true if anything was cleared.
function needsYouClearAll() {
  if (needsYouMap.size === 0) return false;
  needsYouMap.clear();
  return true;
}

function needsYouAny() {
  return needsYouMap.size > 0;
}

// Array COPY of the marked tab ids (diagnostics; caller may mutate freely).
function needsYouTabs() {
  return [...needsYouMap.keys()];
}

// ---- completion decision (v1 polish 3/4: per-task notify bell) ----------------
// completionDecision({session, taskNotify, globalOn, stopped, panelOpen, pendingGate, failed})
//   → {fire, reason}
// Lifts the inline completion-badge decision out of background.js maybeNotifyCompletion
// (v0.9.26) so the per-task bell is unit-testable without a chrome context. Behavior
// preserved in order:
//   1. panel_open / stopped / pending_gate skip FIRST in every mode (the original
//      inline check order) — the task bell does NOT override a skip: when the panel
//      is open the user already sees the completion there, a stopped turn needs no
//      badge, and a pending approval card demands attention first.
//   2. The per-task bell then BEATS the global-off: fire with reason "task_on"
//      (✓ green) — or "task_fired_failed" (! red) when the frame errored, so the
//      ✓/! color semantics survive exactly as in the global path.
//   3. globalOn → "fired" / "fired_failed" (the v0.9.26 path, byte-equivalent).
//   4. else → "off" (no fire).
// taskNotify is the hapi.taskNotify map {session: true} (SW storage shape); a
// falsy/missing map or a missing session key means that task's bell is OFF.
function completionDecision(input) {
  const i = input || {};
  if (i.panelOpen) return { fire: false, reason: "panel_open" };
  if (i.stopped) return { fire: false, reason: "stopped" };
  if (i.pendingGate) return { fire: false, reason: "pending_gate" };
  const tn = (typeof i.taskNotify === "object" && i.taskNotify) ? i.taskNotify : null;
  const s = String(i.session == null ? "" : i.session);
  if (tn && tn[s]) return { fire: true, reason: i.failed ? "task_fired_failed" : "task_on" };
  if (!i.globalOn) return { fire: false, reason: "off" };
  return { fire: true, reason: i.failed ? "fired_failed" : "fired" };
}

// taskNotifyRmw(taskNotify, session, on) → NEW map (pure — never mutates the input).
// The read-modify-write behind the SW's hapi.taskNotify storage: ON adds the
// session key (→ true), OFF deletes it, and every other session key survives.
// Storage shape after N toggles: hapi.taskNotify = { "<session>": true, ... }
// (absent/{} when no bell is on anywhere).
function taskNotifyRmw(taskNotify, session, on) {
  const next = Object.assign({}, (typeof taskNotify === "object" && taskNotify) ? taskNotify : {});
  const s = String(session == null ? "" : session);
  if (on) next[s] = true; else delete next[s];
  return next;
}

// v0.9.71 hotfix: ON-state style for color-emoji action buttons (🔔 task bell, 📁 working dir).
// CSS `color` CANNOT repaint color-emoji glyphs — 🔔 U+1F514 and 📁 U+1F4C1 are bitmap glyphs in
// Segoe UI Emoji, so card-3's blue bell (`style.color`) was invisible. (⚑ U+2691 in the agent
// picker is a monochrome text glyph, which is why .flag.on works there.) border/background/
// text-shadow all paint the button box around the glyph and render regardless of the font.
function emojiOnStyle() {
  return { borderColor: "#4c6fff", background: "rgba(76,111,255,0.32)", textShadow: "0 0 3px #4c6fff, 0 0 10px #4c6fff" };
}

// v0.9.72 (Tier 1): model chip visibility — pure decision, node-tested (tests_badge.js).
// catalog non-null → visible. catFor "" (union/legacy context, possibly no catalog anywhere) →
// visible with the legacy "No catalog" placeholder. catFor matching the current agent with a null
// catalog = bridge answered "this agent has no picker" (cloud agent) → hide. A stale catFor
// (different agent) never hides — the fresh request's answer decides.
function modelChipVisible(catalog, catFor, agent) {
  if (catalog) return true;
  const cf = String(catFor || "");
  if (!cf) return true;
  return cf !== String(agent || "");
}

// v0.9.73: catalog-answer staleness — pure decision, node-tested (tests_badge.js).
// A per-agent answer (servedFor set) is stale when the agent context moved on. A UNION answer
// (servedFor "") is stale when a per-agent request is in flight / has been served (reqAgent set):
// the union takes ~10 s to build (live fetches) while a per-agent null is instant, so a late union
// must never overwrite a null-for-agent state (it would re-show local models on a cloud task).
// Initial state (no request context yet) accepts the union — legacy behavior.
function modelCatalogStale(servedFor, reqAgent, currentAgent) {
  const sf = String(servedFor || "");
  if (sf) return sf !== String(currentAgent || "");
  return String(reqAgent || "") !== "";
}

// v0.9.74: agent-lockout decisions — pure, node-tested (tests_badge.js).
// Task visibility: an explicit pick shows ONLY that agent's tasks — foreign tasks are locked
// out (they would be routed to their stamped agent, not the picked one). Unstamped (legacy)
// tasks belong to the default agent. No pick (following the default) → full list, as before.
function taskVisibleForAgent(task, agentPick, agentDefault) {
  if (!agentPick) return true;
  return String((task && task.agent) || agentDefault || "") === String(agentPick);
}
// Pick-side: picking agent X while sitting on a task stamped for another agent Y → leave the
// task (fresh draft). The turn would route to Y while the panel shows X — the 2026-11-16
// "said claude but hermes answered" finding.
function lockoutLeaveTask(stampedAgent, pickedAgent) {
  return !!(stampedAgent && pickedAgent && String(stampedAgent) !== String(pickedAgent));
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { GATE_BADGE, resolveBadge, autoErrorDecision, needsYouSet, needsYouClear, needsYouClearAll, needsYouAny, needsYouTabs, completionDecision, taskNotifyRmw, emojiOnStyle, modelChipVisible, modelCatalogStale, taskVisibleForAgent, lockoutLeaveTask };
}
