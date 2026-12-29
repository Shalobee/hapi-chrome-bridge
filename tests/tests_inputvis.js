// tests_inputvis.js — v0.9.98 F2: human-visible typing + click reliability (pure slices).
// FAILS against pre-fix HEAD (extension/inputcad.js absent + background.js call sites short).
// Run: node tests/tests_inputvis.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const cad = require("../extension/inputcad.js");
const BG = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok ", name); };

// ---- cadence math: seeded, deterministic, bounded ----
ok("T1 cadenceBounds matches spec (35-90 base, 120-260 word, +300 sentence)", () => {
  const b = cad.cadenceBounds();
  assert.deepStrictEqual([b.baseMin, b.baseMax], [35, 90]);
  assert.deepStrictEqual([b.wordMin, b.wordMax], [120, 260]);
  assert.strictEqual(b.sentenceEndMs, 300);
});

ok("T2 cadenceDelays: one delay per char", () => {
  const t = "hello world.";
  assert.strictEqual(cad.cadenceDelays(t).length, t.length);
});

ok("T3 speed 0 => zero delays (instant real keys)", () => {
  assert.deepStrictEqual(cad.cadenceDelays("Hello world!", { speed: 0 }), []);
});

ok("T4 empty text => empty delays", () => {
  assert.deepStrictEqual(cad.cadenceDelays(""), []);
});

ok("T5 seeded: identical text+opts => identical delays; different seed => different", () => {
  const t = "The quick brown fox jumps over the lazy dog. Really!";
  const a = cad.cadenceDelays(t);
  const b = cad.cadenceDelays(t);
  assert.deepStrictEqual(a, b, "default seed is derived from the text — reproducible per op");
  const c = cad.cadenceDelays(t, { seed: 12345 });
  const d = cad.cadenceDelays(t, { seed: 999 });
  assert.notDeepStrictEqual(c, d, "explicit seed must actually reseed");
});

ok("T6 bounds: every delay in [baseMin, baseMax+wordMax+sentenceEndMs]", () => {
  const b = cad.cadenceBounds();
  for (const d of cad.cadenceDelays("Hi there. How are you? Fine, thanks! Really?!")) {
    assert.ok(d >= b.baseMin && d <= b.baseMax + b.wordMax + b.sentenceEndMs, "delay " + d + " out of range");
  }
});

ok("T7 word boundary adds a pause after spaces", () => {
  const b = cad.cadenceBounds();
  const t = "a b";
  const d = cad.cadenceDelays(t);
  assert.ok(d[1] >= b.baseMin + b.wordMin && d[1] <= b.baseMax + b.wordMax,
    "space delay " + d[1] + " not in word-boundary range");
});

ok("T8 sentence end = plain char at same seed + 300", () => {
  // Same seed, same word-boundary char at index 4 (space): in t1 it FOLLOWS a '.',
  // in t2 it follows a plain letter — the ONLY difference is the +300 sentence bonus.
  const t1 = "abc.e f", t2 = "abcxq f";
  const d1 = cad.cadenceDelays(t1, { seed: 42 });
  const d2 = cad.cadenceDelays(t2, { seed: 42 });
  assert.strictEqual(d1[4] - d2[4], 300);
});

ok("T9 speed is a SPEED factor (v0.9.103): 2 => half delay, 0.5 => double", () => {
  const a = cad.cadenceDelays("Hello world.", { seed: 7 });
  const fast = cad.cadenceDelays("Hello world.", { seed: 7, speed: 2 });
  const slow = cad.cadenceDelays("Hello world.", { seed: 7, speed: 0.5 });
  // rounding happens once (post-divide), so allow ±1 vs re-rounded integers
  fast.forEach((d, i) => assert.ok(Math.abs(d - a[i] / 2) <= 1, `speed2 delay ${i}: ${d} vs ${a[i]}/2 — pre-v0.9.103 speed MULTIPLIED (2 = slower, backwards)`));
  slow.forEach((d, i) => assert.ok(Math.abs(d - a[i] * 2) <= 1, `speed0.5 delay ${i}: ${d} vs ${a[i]}x2`));
});

// ---- hit-test guard expression: pure, fixture-driven ----
function node(tag, opts) {
  opts = opts || {};
  const n = {
    tagName: tag.toUpperCase(),
    textContent: opts.text || "",
    _ancestors: opts.ancestors || [],
    _desc: opts.descendants || [],
    getAttribute: (k) => (k === "data-hapi-overlay" && opts.overlay) ? "" : null,
    matches: (sel) => !!(sel === "[data-hapi-overlay]" && opts.overlay),
    // closest(): a node INSIDE our overlay subtree is one of ours — for the fixture,
    // only nodes that ARE [data-hapi-overlay]-marked (overlay:true) qualify.
    closest: (sel) => (sel === "[data-hapi-overlay]" && opts.overlay) ? n : null,
  };
  n.contains = (other) => n === other || n._desc.includes(other);
  n.parentElement = n._ancestors[0] || null;
  return n;
}
function runGuard(resolver, x, y, hit, target) {
  const expr = cad.hitTestGuardExpr(resolver, x, y);
  // eslint-disable-next-line no-new-func
  return new Function("document", "window", "return " + expr)(
    { elementFromPoint: () => hit, querySelector: (s) => (s === "#save" ? target : null) },
    { Node: function () {} });
}

ok("T10 guard populates covered_by when a foreign overlay covers the point", () => {
  // A covering overlay is NOT a DOM ancestor — it's a separate node painted over the
  // target (z-index/position). elementFromPoint returns IT; no containment either way.
  const target = node("button", { text: "Save" });
  const overlay = node("div", { text: "cookie wall" });
  const r = runGuard('document.querySelector("#save")', 10, 10, overlay, target);
  assert.ok(r && r.covered_by, "expected covered_by, got " + JSON.stringify(r));
  assert.strictEqual(r.covered_by.tag, "div");
  assert.strictEqual(r.covered_by.text, "cookie wall");
  assert.ok(Array.isArray(r.covered_by.path));
});

ok("T11 v0.9.103: a hit on our OWN overlay self-reports (hapi_own_ui) — never silent", () => {
  const target = node("button", { text: "Save" });
  const ours = node("div", { text: "Take over", overlay: true, id: "__hapi_banner_btn" });
  const r = runGuard('document.querySelector("#save")', 10, 10, ours, target);
  assert.ok(r && r.covered_by, "pre-fix returned null: a top-centre click landing on our Take over button paused the agent behind a 'success' result");
  assert.strictEqual(r.covered_by.hapi_own_ui, true);
  assert.ok(r.covered_by.hint && r.covered_by.hint.includes("takeover control"), "hint tells the agent how to avoid its own pill");
});

ok("T12 guard null when the point hits the target itself or a descendant", () => {
  const target = node("button", { text: "Save", descendants: [] });
  const child = node("span", { ancestors: [target] });
  target._desc.push(child);
  assert.strictEqual(runGuard('document.querySelector("#save")', 5, 5, target, target), null);
  assert.strictEqual(runGuard('document.querySelector("#save")', 5, 5, child, target), null);
});

ok("T13 guard resolves the element by resolver expression", () => {
  const target = node("button", { text: "Save" });
  global.document = { querySelector: (s) => (s === "#save" ? target : null), elementFromPoint: () => target };
  const expr = cad.hitTestGuardExpr('document.querySelector("#save")', 1, 2);
  const r = new Function("document", "window", "return " + expr)(global.document, { Node: function () {} });
  assert.strictEqual(r, null);
  delete global.document;
});

// ---- background.js wiring (source-shape contract; fails pre-fix) ----
ok("T14 importScripts inputcad.js", () => {
  assert.ok(/importScripts\("inputcad\.js"\)/.test(BG));
});

ok("T15 cursor overlay DOM carries data-hapi-overlay", () => {
  assert.ok(/setAttribute\(["']data-hapi-overlay["']/.test(BG));
});

ok("T16 cdpTypeRealKeys consumes the cadence slice (sleepMs)", () => {
  const seg = BG.slice(BG.indexOf("async function cdpTypeRealKeys"), BG.indexOf("async function cdpChord"));
  assert.ok(/cadenceDelays/.test(seg), "cadenceDelays not consumed");
  assert.ok(/sleepMs/.test(seg), "sleepMs not consumed");
});

ok("T17 click verbs use cdpClickSeqFull (exactly 5 call sites)", () => {
  const calls = BG.split("\n").filter((l) => /^\s*await cdpClickSeqFull\(tabId/.test(l)).length;
  assert.strictEqual(calls, 5, "expected 4 flipped verbs + 1 focus-ladder escalation, got " + calls);
});

ok("T18 focus-ladder step-1 stays SHORT cdpClickSeq (ladder design)", () => {
  const calls = BG.split("\n").filter((l) => /^\s*await cdpClickSeq\(tabId/.test(l)).length;
  assert.strictEqual(calls, 1, "only the cdpFocusVerified step-1 short click may remain");
});

ok("T19 type folds into the type_in atomic path (single code path)", () => {
  assert.ok(/op === "type" \|\| op === "type_in"/.test(BG), "no folded type/type_in dispatch");
});

ok("T20 real keys are the DEFAULT; fast:true opts into insertText", () => {
  assert.ok(/if \(text\.length && !args\.fast\)/.test(BG), "type_in/type fast flip missing");
  assert.ok(/if \(text\.length && !\(f\.fast \|\| args\.fast\)\)/.test(BG), "form_fill per-field fast flip missing");
  assert.ok(!/real_keys:\s*!!args\.real_keys/.test(BG), "completion metadata still reports real_keys");
  assert.ok(/fast:\s*!!args\.fast/.test(BG), "completion metadata does not report fast");
});

ok("T21 covered_by hit-test guard wired into click ops", () => {
  const calls = BG.split("\n").filter((l) => /hitTestGuardExpr\(/.test(l) && /^\s*(const|let)/.test(l)).length;
  assert.ok(calls >= 4, "expected guard reads in click/click_xy/click_and_verify/dom_click, got " + calls);
  assert.ok(/covered_by/.test(BG), "covered_by never reported");
});

// T22 (live-demo regression, Printify tab): CDP Input.dispatchMouseEvent params must be
// typed correctly — `buttons` is an int32 BITMASK (1=left), a string fails
// deserialization ("BINDINGS: int32 value expected") and every SeqFull click errors.
// `timestamp` is TimeSinceEpoch = SECONDS, so the base must be Date.now()/1000.
ok("T22 cdpClickSeqFull sends CDP-typed buttons (int) and seconds timestamps", () => {
  const m = /async function cdpClickSeqFull\(tabId, x, y\) \{([\s\S]*?)\n\}/.exec(BG);
  assert.ok(m, "cdpClickSeqFull not found");
  const body = m[1].replace(/\/\/.*$/gm, "");  // the HOTFIX comment quotes the buggy string form — check CODE only
  assert.ok(/buttons:\s*1\b/.test(body), "mousePressed must carry buttons: 1 (int32 bitmask)");
  assert.ok(/buttons:\s*0\b/.test(body), "mouseReleased must carry buttons: 0");
  assert.ok(!/buttons:\s*["']/.test(body), "buttons must never be a string (CDP int32 BINDINGS error)");
  assert.ok(/Date\.now\(\)\s*\/\s*1000/.test(body), "timestamp base must be Date.now()/1000 (CDP seconds)");
  assert.ok(!/timestamp:\s*t\s*\+\s*40\b/.test(body), "ms-offset timestamp (+40) is epoch-milliseconds — CDP wants seconds");
});

console.log(`\n${pass} passed`);
