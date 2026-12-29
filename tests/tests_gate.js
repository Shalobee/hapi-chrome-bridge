// Hapi Chrome Bridge — approval-gate decision tests (Phase 3, slice A).
// Runs under plain node against extension/gate.js (pure functions, no chrome APIs):
//   node tests_gate.js
"use strict";
const assert = require("assert");
const { GATED_OPS, gateConfig, shouldGate } = require("../extension/gate.js");

let n = 0;
function t(name, fn) { n++; try { fn(); console.log("  ok " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } }

const ASK = { mode: "ask" };
const AUTO = { mode: "auto" };

t("default config is auto — nothing ever gates", () => {
  assert.strictEqual(shouldGate("click", "https://etsy.com"), false);
  assert.strictEqual(gateConfig(undefined).mode, "auto");
});

t("explicit auto never gates even state-changing ops", () => {
  for (const op of GATED_OPS) assert.strictEqual(shouldGate(op, "https://etsy.com", AUTO), false, op);
});

t("ask mode gates every state-changing op on a non-allowlisted origin", () => {
  const expectGated = ["click", "click_xy", "type", "press", "type_focused",
    "type_in", "form_fill", "dom_click", "click_and_verify", "focus", "navigate", "back", "open_tab",
    "upload_file", "drag", "eval"];   // v0.9.70 upload_file; v0.9.80 drag; eval can run arbitrary mutating JS
  for (const op of expectGated) assert.strictEqual(shouldGate(op, "https://etsy.com", ASK), true, op);
});

t("open_tab is gated in ask mode (opening a tab = attaching it)", () => {
  assert.strictEqual(shouldGate("open_tab", "https://example.com", ASK), true);
  // URL-derived origin on the allowlist opens instantly.
  assert.strictEqual(shouldGate("open_tab", "https://etsy.com", { mode: "ask", allowlist: ["https://etsy.com"] }), false);
});

t("ask mode never gates read-only ops or scroll", () => {
  const reads = ["get_text", "find", "forms", "title_url", "html", "query",
    "capture", "wait_for", "autocomplete_check", "scroll"];
  for (const op of reads) assert.strictEqual(shouldGate(op, "https://etsy.com", ASK), false, op);
});

t("eval is gated in ask mode; allowlisted origin auto-approves; auto never gates", () => {
  assert.strictEqual(shouldGate("eval", "https://etsy.com", ASK), true);
  assert.strictEqual(shouldGate("eval", null, ASK), true);   // unknown origin = safe default
  assert.strictEqual(shouldGate("eval", "https://etsy.com", { mode: "ask", allowlist: ["https://etsy.com"] }), false);
  assert.strictEqual(shouldGate("eval", "https://etsy.com", AUTO), false);
});

t("v0.9.62: netlog + async-eval control are diagnostics — never gated", () => {
  // These inspect/control the bridge's OWN sessions (journal read, eval handles) and must stay instant for agents.
  for (const op of ["netlog", "eval_status", "eval_cancel"]) assert.strictEqual(shouldGate(op, "https://etsy.com", ASK), false, op);
});

t("v0.9.70: upload_file is gated in ask mode; allowlisted origin auto-approves", () => {
  // Mirrors the focus case: a state-changing input op queues in ask mode...
  assert.strictEqual(shouldGate("upload_file", "https://etsy.com", ASK), true);
  assert.strictEqual(shouldGate("upload_file", null, ASK), true);   // unknown origin = safe default
  // ...and an allowlisted origin auto-approves it.
  assert.strictEqual(shouldGate("upload_file", "https://etsy.com", { mode: "ask", allowlist: ["https://etsy.com"] }), false);
  // ...while auto mode (the default) never gates it.
  assert.strictEqual(shouldGate("upload_file", "https://etsy.com", AUTO), false);
});

t("v0.9.80: drag is gated in ask mode; allowlisted origin auto-approves; auto never gates", () => {
  assert.strictEqual(shouldGate("drag", "https://etsy.com", ASK), true);
  assert.strictEqual(shouldGate("drag", null, ASK), true);   // unknown origin = safe default
  assert.strictEqual(shouldGate("drag", "https://etsy.com", { mode: "ask", allowlist: ["https://etsy.com"] }), false);
  assert.strictEqual(shouldGate("drag", "https://etsy.com", AUTO), false);
});

t("unknown ops are never gated (fail-safe: new read ops stay instant)", () => {
  assert.strictEqual(shouldGate("some_future_op", "https://x.com", ASK), false);
});

t("allowlisted origin bypasses the gate in ask mode", () => {
  const cfg = { mode: "ask", allowlist: ["https://etsy.com"] };
  for (const op of GATED_OPS) assert.strictEqual(shouldGate(op, "https://etsy.com", cfg), false, op);
});

t("non-allowlisted origin still gates when an allowlist exists", () => {
  const cfg = { mode: "ask", allowlist: ["https://etsy.com"] };
  assert.strictEqual(shouldGate("click", "https://canva.com", cfg), true);
});

t("allowlist matching is case/whitespace-insensitive", () => {
  const cfg = { mode: "ask", allowlist: ["  HTTPS://Etsy.com  "] };
  assert.strictEqual(shouldGate("navigate", "https://etsy.com", cfg), false);
});

t("null origin in ask mode gates (unknown origin = safe default)", () => {
  assert.strictEqual(shouldGate("click", null, ASK), true);
});

t("malformed config degrades to auto (never a false gate)", () => {
  assert.strictEqual(gateConfig({ mode: "bogus" }).mode, "auto");
  assert.deepStrictEqual(gateConfig({ allowlist: "not-an-array" }).allowlist, []);
  assert.strictEqual(shouldGate("click", "https://x.com", { mode: "ASK" }), false); // case-sensitive mode
});

console.log(process.exitCode ? `gate tests: ${n} ran, FAILURES` : `gate tests: ${n}/${n} passed`);
