// Hapi Chrome Bridge — badge resolution + auto-error decision tests (v1 auto-error indicator).
// Runs under plain node against extension/badge.js (pure functions, no chrome APIs):
//   node tests_badge.js
// Pre-fix: extension/badge.js does not exist at HEAD → require below throws
// "Cannot find module './extension/badge.js'" → this suite fails (module absent).
"use strict";
const assert = require("assert");
const { GATE_BADGE, resolveBadge, autoErrorDecision, needsYouSet, needsYouClear, needsYouClearAll, needsYouAny, needsYouTabs, completionDecision, taskNotifyRmw, emojiOnStyle, modelChipVisible, modelCatalogStale, taskVisibleForAgent, lockoutLeaveTask } = require("../extension/badge.js");

let n = 0;
function t(name, fn) { n++; try { fn(); console.log("  ok " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } }

// ---------------- resolveBadge: priority chain ----------------
t("pending beats needsYou: pending count wins", () => {
  const b = resolveBadge({ pending: 2, running: true, needsYou: true });
  assert.deepStrictEqual(b, { text: "2", color: "#d29922" });
});
t("needsYou beats running: ⚡ wins over ⏹", () => {
  const b = resolveBadge({ pending: 0, running: true, needsYou: true });
  assert.deepStrictEqual(b, { text: GATE_BADGE.needsYouText, color: GATE_BADGE.needsYouColor });
  assert.strictEqual(b.text, "⚡");
});
t("running alone → ⏹ red (pre-existing state, byte-equivalent)", () => {
  assert.deepStrictEqual(resolveBadge({ pending: 0, running: true, needsYou: false }), { text: "⏹", color: "#f85149" });
});
t("pending alone → count + gate amber (pre-existing state, byte-equivalent)", () => {
  assert.deepStrictEqual(resolveBadge({ pending: 1, running: false, needsYou: false }), { text: "1", color: "#d29922" });
  assert.deepStrictEqual(resolveBadge({ pending: 3, running: true, needsYou: true }), { text: "3", color: "#d29922" });
});
t("none → empty text, null color (caller sets text only)", () => {
  assert.deepStrictEqual(resolveBadge({ pending: 0, running: false, needsYou: false }), { text: "", color: null });
  assert.deepStrictEqual(resolveBadge({}), { text: "", color: null });   // missing args = none
});
t("needs-you glyph/color do not collide with the other badge states", () => {
  assert.notStrictEqual(GATE_BADGE.needsYouColor, "#d29922");   // ≠ gate amber (pending)
  assert.notStrictEqual(GATE_BADGE.needsYouColor, "#f85149");   // ≠ running/completion-failed red
  assert.notStrictEqual(GATE_BADGE.needsYouColor, "#3fb950");   // ≠ completion-done green
  for (const g of ["✓", "!", "⏹"]) assert.notStrictEqual(GATE_BADGE.needsYouText, g);
  assert.ok(!/\d/.test(GATE_BADGE.needsYouText), "must not be a digit (pending COUNT)");
});

// ---------------- autoErrorDecision: setting gate + allowlist ----------------
t("setting OFF → no fire even with needs_user_click (opt-in)", () => {
  assert.deepStrictEqual(autoErrorDecision({ err: { needs_user_click: true, target_selector: "#x" }, autoErrorOn: false }), { fire: false, reason: "auto_error_off" });
  assert.deepStrictEqual(autoErrorDecision({ err: { needs_user_click: true }, autoErrorOn: undefined }), { fire: false, reason: "auto_error_off" });
});
t("setting ON + needs_user_click:true (plain object) → fires", () => {
  assert.deepStrictEqual(autoErrorDecision({ err: { needs_user_click: true, target_selector: "#login" }, autoErrorOn: true }), { fire: true, reason: "auto_error_fired" });
});
t("setting ON + needs_user_click:true (Error instance with props) → fires", () => {
  const e = new Error("focus not applied");
  e.needs_user_click = true; e.target_selector = "button#go";
  assert.deepStrictEqual(autoErrorDecision({ err: e, autoErrorOn: true }), { fire: true, reason: "auto_error_fired" });
});
t("setting ON + OTHER structured errors do NOT fire", () => {
  assert.deepStrictEqual(autoErrorDecision({ err: { target_selector: "#x", focused: false, activeEl: "body", hasFocus: true }, autoErrorOn: true }), { fire: false, reason: "auto_error_off" });
  assert.deepStrictEqual(autoErrorDecision({ err: { needs_user_click: false, target_selector: "#x" }, autoErrorOn: true }), { fire: false, reason: "auto_error_off" });
  assert.deepStrictEqual(autoErrorDecision({ err: { needs_user_click: "true" }, autoErrorOn: true }), { fire: false, reason: "auto_error_off" });   // truthy string ≠ boolean true
  assert.deepStrictEqual(autoErrorDecision({ err: "selector not found: #x", autoErrorOn: true }), { fire: false, reason: "auto_error_off" });   // plain string error
  assert.deepStrictEqual(autoErrorDecision({ err: null, autoErrorOn: true }), { fire: false, reason: "auto_error_off" });
  assert.deepStrictEqual(autoErrorDecision({ autoErrorOn: true }), { fire: false, reason: "auto_error_off" });   // no err
});

// ---------------- per-tab needs-you state (clear semantics) ----------------
t("needsYouSet idempotent; needsYouAny true after mark", () => {
  assert.strictEqual(needsYouSet(11), true);
  assert.strictEqual(needsYouSet(11), false);   // idempotent — no re-fire on a repeat error
  assert.strictEqual(needsYouAny(), true);
  needsYouClearAll();
  assert.strictEqual(needsYouAny(), false);
});
t("string/number tab ids address the same tab", () => {
  needsYouClearAll();
  assert.strictEqual(needsYouSet("12"), true);
  assert.strictEqual(needsYouSet(12), false);   // same tab
  assert.deepStrictEqual(needsYouTabs(), [12]); // normalized to number
  needsYouClearAll();
});
t("per-tab clear: clearing one tab leaves another tab's badge alive", () => {
  needsYouClearAll();
  needsYouSet(21);
  needsYouSet(22);
  assert.strictEqual(needsYouAny(), true);
  assert.strictEqual(needsYouClear(21), true);          // next ok op on tab 21
  assert.strictEqual(needsYouAny(), true);              // tab 22 still needs you
  assert.deepStrictEqual(needsYouTabs(), [22]);
  assert.strictEqual(needsYouClear(21), false);         // double clear is a no-op
  assert.strictEqual(needsYouAny(), true);
  assert.strictEqual(needsYouClear(22), true);
  assert.strictEqual(needsYouAny(), false);             // all clear → no badge
});
t("needsYouClearAll is the panel/popup/alarm path; idempotent", () => {
  needsYouClearAll();
  needsYouSet(31);
  assert.strictEqual(needsYouClearAll(), true);
  assert.strictEqual(needsYouAny(), false);
  assert.strictEqual(needsYouClearAll(), false);        // nothing left to clear
});
t("needsYouTabs returns a copy — mutating it does not change state", () => {
  needsYouClearAll();
  needsYouSet(41);
  needsYouSet(42);
  const copy = needsYouTabs();
  copy.push(99); copy.splice(0, 1);
  assert.deepStrictEqual(needsYouTabs().sort(), [41, 42]);   // state intact
  needsYouClearAll();
});

// ---------------- completionDecision (v1 polish 3/4: per-task notify bell) ----------------
// Pure lift of the maybeNotifyCompletion inline decision (v0.9.26 order:
// panel_open → stopped → pending_gate → [task bell] → off → fired).
t("task bell ON + global OFF → fires, reason task_on", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: true, reason: "task_on" });
});
t("task bell ON + global OFF + failed frame → fires, reason task_fired_failed (✓/! color semantics survive)", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: false, panelOpen: false, pendingGate: false, failed: true }),
    { fire: true, reason: "task_fired_failed" });
});
t("task bell ON + global ON → fires, reason task_on (bell wins the reason; badge identical)", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: true, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: true, reason: "task_on" });
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: true, stopped: false, panelOpen: false, pendingGate: false, failed: true }),
    { fire: true, reason: "task_fired_failed" });
});
t("global ON unchanged: no bell, ok frame → fired; failed frame → fired_failed", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T2", taskNotify: {}, globalOn: true, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: true, reason: "fired" });
  assert.deepStrictEqual(
    completionDecision({ session: "T2", taskNotify: {}, globalOn: true, stopped: false, panelOpen: false, pendingGate: false, failed: true }),
    { fire: true, reason: "fired_failed" });
});
t("session never flagged + global OFF → off (pre-v0.9.26 behavior for unflagged tasks)", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T3", taskNotify: {}, globalOn: false, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "off" });
  assert.deepStrictEqual(
    completionDecision({ session: "T3", taskNotify: undefined, globalOn: false, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "off" });
  assert.deepStrictEqual(
    completionDecision({ session: "T3", taskNotify: null, globalOn: undefined, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "off" });
});
t("bell on ANOTHER session does not leak: this session stays off", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T4", taskNotify: { T5: true }, globalOn: false, stopped: false, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "off" });
});
t("skips still win OVER the bell: panel_open / stopped / pending_gate", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: false, panelOpen: true, pendingGate: false, failed: false }),
    { fire: false, reason: "panel_open" });
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: true, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "stopped" });
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: false, panelOpen: false, pendingGate: true, failed: false }),
    { fire: false, reason: "pending_gate" });
  // original v0.9.26 check order: panel_open before stopped before pending_gate
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: true, panelOpen: true, pendingGate: true, failed: false }),
    { fire: false, reason: "panel_open" });
  assert.deepStrictEqual(
    completionDecision({ session: "T1", taskNotify: { T1: true }, globalOn: false, stopped: true, panelOpen: false, pendingGate: true, failed: false }),
    { fire: false, reason: "stopped" });
});
t("skips apply with no bell too (existing behavior preserved): unflagged session", () => {
  assert.deepStrictEqual(
    completionDecision({ session: "T6", taskNotify: {}, globalOn: true, stopped: false, panelOpen: true, pendingGate: false, failed: false }),
    { fire: false, reason: "panel_open" });
  assert.deepStrictEqual(
    completionDecision({ session: "T6", taskNotify: {}, globalOn: true, stopped: true, panelOpen: false, pendingGate: false, failed: false }),
    { fire: false, reason: "stopped" });
  assert.deepStrictEqual(
    completionDecision({ session: "T6", taskNotify: {}, globalOn: true, stopped: false, panelOpen: false, pendingGate: true, failed: false }),
    { fire: false, reason: "pending_gate" });
});

// ---------------- taskNotifyRmw (the hapi.taskNotify storage RMW) ----------------
t("RMW ON adds the session key → true; OFF deletes it", () => {
  assert.deepStrictEqual(taskNotifyRmw({}, "A", true), { A: true });
  assert.deepStrictEqual(taskNotifyRmw({ A: true }, "A", false), {});
  assert.deepStrictEqual(taskNotifyRmw({}, "A", false), {});   // OFF on a never-set bell is a no-op delete
});
t("RMW preserves every other session's bell (read-modify-write, no wipe)", () => {
  assert.deepStrictEqual(taskNotifyRmw({ B: true, C: true }, "A", true), { B: true, C: true, A: true });
  assert.deepStrictEqual(taskNotifyRmw({ B: true, C: true, A: true }, "A", false), { B: true, C: true });
});
t("RMW is pure: the input map is never mutated", () => {
  const before = { B: true };
  const next = taskNotifyRmw(before, "A", true);
  assert.deepStrictEqual(before, { B: true });   // input intact
  assert.deepStrictEqual(taskNotifyRmw(before, "B", false), {});
  assert.deepStrictEqual(before, { B: true });   // still intact
});
t("RMW tolerates a missing/malformed stored map and empty session", () => {
  assert.deepStrictEqual(taskNotifyRmw(undefined, "A", true), { A: true });
  assert.deepStrictEqual(taskNotifyRmw(null, "A", true), { A: true });
  assert.deepStrictEqual(taskNotifyRmw("garbage", "A", true), { A: true });
  assert.deepStrictEqual(taskNotifyRmw({ A: true }, "", false), { A: true });   // "" key absent → delete is a no-op (SW rejects empty sessions anyway)
});

// ---------------- emojiOnStyle: color-emoji ON-state (v0.9.71 hotfix) ----------------
// Regression: the per-task bell (card 3) used `style.color` for its ON state — a no-op on color
// emoji glyphs (🔔 U+1F514 is a bitmap in Segoe UI Emoji), so the bell never visibly changed.
// The fix must NOT rely on `color` alone; border/background/text-shadow paint around the glyph.
t("emojiOnStyle: ON state has blue border + glow, no reliance on `color`", () => {
  const s = emojiOnStyle();
  assert.strictEqual(s.borderColor, "#4c6fff");
  assert.ok(s.textShadow && /#4c6fff/.test(s.textShadow), "glow mentions the blue");
  assert.ok(s.background, "background tint present");
  assert.ok(!("color" in s), "must not rely on `color` (invisible on color emoji)");
});
t("emojiOnStyle: returns a fresh object each call (no shared-mutation traps)", () => {
  const a = emojiOnStyle(); a.borderColor = "mutated";
  assert.strictEqual(emojiOnStyle().borderColor, "#4c6fff");
});

// ---------------- modelChipVisible: per-agent model chip (v0.9.72 Tier 1) ----------------
// Regression: a known agent WITHOUT picker capability (cloud agent: claude/gemini) got the UNION
// of all backends' local-model catalogs — the chip pointed at local models while the turn ran on a
// cloud model, and picks were silently ignored. Now the bridge answers catalog:null FOR that agent
// and the panel hides the chip. Pre-fix: modelChipVisible doesn't exist → require destructures
// undefined → the assertions below throw (suite fails).
t("modelChipVisible: real catalog → visible", () => {
  assert.strictEqual(modelChipVisible({ providers: [{ provider: "p", models: ["m"] }] }, "hermes", "hermes"), true);
});
t("modelChipVisible: null catalog + union/legacy context (catFor '') → visible (legacy placeholder)", () => {
  assert.strictEqual(modelChipVisible(null, "", "hermes"), true);
});
t("modelChipVisible: null catalog FOR this agent → hidden (cloud agent)", () => {
  assert.strictEqual(modelChipVisible(null, "cloudx", "cloudx"), false);
});
t("modelChipVisible: null catalog but stale agent context → visible (fresh answer decides)", () => {
  assert.strictEqual(modelChipVisible(null, "hermes", "cloudx"), true);
});
t("modelChipVisible: null catalog + empty agent context → visible", () => {
  assert.strictEqual(modelChipVisible(null, "cloudx", ""), true);
});
t("modelChipVisible: no catalog yet, no context (initial state) → visible", () => {
  assert.strictEqual(modelChipVisible(), true);
});

// ---------------- modelCatalogStale: catalog-answer ordering (v0.9.73) ----------------
// Regression: the boot-time catalog request goes out with agent="" (the welcome frame with the
// default agent arrives a beat later), and the UNION answer takes ~10 s to serve while a
// per-agent null is instant — a late union answer was overwriting the null-for-agent state and
// re-showing local models on a cloud task until the user typed a message. Pre-fix:
// modelCatalogStale doesn't exist → destructures undefined → the calls below throw (suite fails).
t("modelCatalogStale: per-agent answer for the current agent → fresh", () => {
  assert.strictEqual(modelCatalogStale("claude", "claude", "claude"), false);
});
t("modelCatalogStale: per-agent answer for a different agent → stale (agent switched mid-flight)", () => {
  assert.strictEqual(modelCatalogStale("hermes", "claude", "claude"), true);
});
t("modelCatalogStale: late UNION answer while a per-agent request is active → stale (the bug)", () => {
  assert.strictEqual(modelCatalogStale("", "claude", "claude"), true);
  assert.strictEqual(modelCatalogStale("", "opencode", "opencode"), true);
});
t("modelCatalogStale: union answer in initial state (no per-agent request yet) → fresh (legacy boot)", () => {
  assert.strictEqual(modelCatalogStale("", "", "claude"), false);
  assert.strictEqual(modelCatalogStale("", "", ""), false);
});
t("modelCatalogStale: per-agent answer, context moved on even though request matched", () => {
  assert.strictEqual(modelCatalogStale("opencode", "opencode", "claude"), true);
});
t("modelCatalogStale: null-ish inputs never throw", () => {
  assert.strictEqual(modelCatalogStale(null, null, null), false);
  assert.strictEqual(modelCatalogStale(null, "x", null), true);
});

// ---------------- agent lockout: task visibility + pick-side leave (v0.9.74) ----------------
// Regression: picking Claude in the agent chip while sitting on a hermes task kept the panel on
// the hermes task — the chip said Claude, the menu showed hermes tasks, but turns routed to the
// task's stamped agent (hermes answered). The pick must DEFINE the context: foreign tasks lock
// out, and picking on a foreign task leaves it for a fresh draft. Pre-fix: both functions are
// absent → destructures undefined → the calls below throw (suite fails).
t("taskVisibleForAgent: no pick (following default) → every task visible", () => {
  assert.strictEqual(taskVisibleForAgent({ agent: "hermes" }, null, "opencode"), true);
  assert.strictEqual(taskVisibleForAgent({ agent: "claude" }, "", "opencode"), true);
});
t("taskVisibleForAgent: pick matches the stamp → visible", () => {
  assert.strictEqual(taskVisibleForAgent({ agent: "claude" }, "claude", "opencode"), true);
});
t("taskVisibleForAgent: pick ≠ stamp → locked out", () => {
  assert.strictEqual(taskVisibleForAgent({ agent: "hermes" }, "claude", "opencode"), false);
});
t("taskVisibleForAgent: unstamped (legacy) task belongs to the default agent", () => {
  assert.strictEqual(taskVisibleForAgent({}, "opencode", "opencode"), true);
  assert.strictEqual(taskVisibleForAgent({ agent: "" }, "claude", "opencode"), false);
  assert.strictEqual(taskVisibleForAgent(null, "claude", "opencode"), false);
});
t("lockoutLeaveTask: foreign stamp + pick → leave the task (the bug)", () => {
  assert.strictEqual(lockoutLeaveTask("hermes", "claude"), true);
});
t("lockoutLeaveTask: own stamp + pick → stay", () => {
  assert.strictEqual(lockoutLeaveTask("claude", "claude"), false);
});
t("lockoutLeaveTask: draft or no pick → never leave", () => {
  assert.strictEqual(lockoutLeaveTask(undefined, "claude"), false);
  assert.strictEqual(lockoutLeaveTask("hermes", null), false);
  assert.strictEqual(lockoutLeaveTask("", "claude"), false);
});

console.log(process.exitCode ? "FAILURES (" + n + " ran)" : "ALL OK (" + n + " ran)");
