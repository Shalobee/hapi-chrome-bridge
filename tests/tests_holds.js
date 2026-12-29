// Hapi Chrome Bridge — named CDP hold tracking tests (v0.9.63 T1).
// Runs under plain node against extension/holds.js (pure functions, no chrome APIs):
//   node tests_holds.js
"use strict";
const assert = require("assert");
const { holdAdd, holdDel, holdClear, holdHas, holdAny, holdReasons, holdTabsWith, holdSnapshot, holdMarkDetaching, holdClearDetaching, holdIsDetaching } = require("../extension/holds.js");
// v0.9.66 B: the async-eval prune predicate lives in evalwrap.js (pure) so it can be pinned here without loading the SW.
const { isPrunableEvalRec } = require("../extension/evalwrap.js");

let n = 0;
function t(name, fn) { n++; try { fn(); console.log("  ok " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } }

t("first holdAdd returns true; same reason again is idempotent (false)", () => {
  assert.strictEqual(holdAdd(1, "net"), true);    // first hold → attach signal
  assert.strictEqual(holdAdd(1, "net"), false);   // re-arm: no double count
  assert.deepStrictEqual(holdReasons(1), ["net"]);
  holdClear(1);
});

t("two distinct reasons coexist; holdAny + holdHas true for each", () => {
  assert.strictEqual(holdAdd(2, "net"), true);
  assert.strictEqual(holdAdd(2, "op"), false);    // not the first — already held
  assert.strictEqual(holdAny(2), true);
  assert.strictEqual(holdHas(2, "net"), true);
  assert.strictEqual(holdHas(2, "op"), true);
  assert.strictEqual(holdHas(2, "ev_x"), false);
  holdClear(2);
});

t("holdDel(tab,'net') while an ev_ hold exists → false; net gone, tab still held", () => {
  holdAdd(3, "net");
  holdAdd(3, "ev_ev_abc");
  assert.strictEqual(holdDel(3, "net"), false);   // NOT the last reason — no detach signal
  assert.strictEqual(holdHas(3, "net"), false);   // netlog disarmed…
  assert.strictEqual(holdAny(3), true);           // …but the eval keeps the debugger attached
  holdClear(3);
});

t("releasing the LAST reason returns true (the detach signal)", () => {
  assert.strictEqual(holdAdd(4, "op"), true);
  assert.strictEqual(holdDel(4, "op"), true);     // 1→0 → caller must detach
  assert.strictEqual(holdAny(4), false);
});

t("holdDel of an absent reason → false, no state change", () => {
  holdAdd(5, "net");
  assert.strictEqual(holdDel(5, "op"), false);    // never held "op" — no-op
  assert.strictEqual(holdHas(5, "net"), true);    // untouched
  assert.strictEqual(holdAny(5), true);
  holdClear(5);
});

t("holdClear on a tab with holds → true; on an unknown tab → false", () => {
  holdAdd(6, "net");
  holdAdd(6, "ev_ev_zz");
  assert.strictEqual(holdClear(6), true);
  assert.strictEqual(holdAny(6), false);
  assert.deepStrictEqual(holdReasons(6), []);
  assert.strictEqual(holdClear(6), false);        // total: safe to call twice / on unknown tabs
});

t("two tabs are isolated", () => {
  holdAdd(7, "net");
  assert.strictEqual(holdAny(8), false);          // tab 8 unaffected by tab 7's holds
  assert.strictEqual(holdDel(7, "net"), true);    // releasing tab 7 doesn't touch tab 8
  assert.strictEqual(holdAny(8), false);
});

t("holdReasons returns a copy — mutating it does not change state", () => {
  holdAdd(9, "net");
  holdAdd(9, "op");
  const r = holdReasons(9);
  r.push("bogus"); r.splice(0, 1);                // mutate the returned array freely
  assert.deepStrictEqual(holdReasons(9).sort(), ["net", "op"]);   // state intact
  assert.strictEqual(holdAny(9), true);
  holdClear(9);
});

t("holdTabsWith('net') lists only net-armed tabs", () => {
  holdAdd(10, "net");
  holdAdd(11, "op");                              // held but NOT net-armed
  holdAdd(12, "ev_ev_q");                         // held but NOT net-armed
  assert.deepStrictEqual(holdTabsWith("net"), [10]);
  assert.strictEqual(holdTabsWith("nope").length, 0);
  holdClear(10); holdClear(11); holdClear(12);
});

t("key normalization — holdAdd('5', …) then holdDel(5, …) releases the same tab", () => {
  assert.strictEqual(holdAdd("5", "net"), true);  // string key (storage/panel path)…
  assert.strictEqual(holdHas(5, "net"), true);    // …visible under the numeric key
  assert.strictEqual(holdDel(5, "net"), true);    // numeric delete releases it → detach signal
  assert.strictEqual(holdAny("5"), false);
});

// ---- v0.9.64 A: unique op-hold tokens (the shared-constant regression) -------------------------
t("overlapping op tokens — releasing one does NOT detach while another is live", () => {
  assert.strictEqual(holdAdd(21, "op_1"), true);    // first hold → attach signal
  assert.strictEqual(holdAdd(21, "op_2"), false);   // second concurrent op: already held, no double count
  assert.strictEqual(holdDel(21, "op_1"), false);   // ← the regression: tab still held by op_2 — NO detach signal
  assert.strictEqual(holdAny(21), true);            // debugger must stay attached for op_2's lifetime
  assert.strictEqual(holdHas(21, "op_2"), true);    // second token untouched by the first release
  assert.strictEqual(holdDel(21, "op_2"), true);    // now truly empty → detach signal (true 1→0)
  assert.strictEqual(holdAny(21), false);
});

t("order independence — releasing the LATER token first still keeps the tab held", () => {
  holdAdd(22, "op_3");
  holdAdd(22, "op_4");
  assert.strictEqual(holdDel(22, "op_4"), false);   // later token released first — op_3 still live
  assert.strictEqual(holdAny(22), true);            // no detach while ANY op token remains
  assert.deepStrictEqual(holdReasons(22), ["op_3"]);
  assert.strictEqual(holdDel(22, "op_3"), true);    // earlier token released last → detach signal
  assert.strictEqual(holdAny(22), false);
});

t("token idempotence — re-adding a live op token is a no-op; one holdDel clears it", () => {
  assert.strictEqual(holdAdd(23, "op_9"), true);
  assert.strictEqual(holdAdd(23, "op_9"), false);   // same token twice → still ONE entry in the Set
  assert.deepStrictEqual(holdReasons(23), ["op_9"]);
  assert.strictEqual(holdDel(23, "op_9"), true);    // single release empties it → detach signal
  assert.strictEqual(holdAny(23), false);
});

// ---- v0.9.64 B: detaching-in-flight state (self-event guard for onDetach) ----------------------
t("detaching mark lifecycle — mark → isDetaching true; second mark idempotent; clear → false after", () => {
  assert.strictEqual(holdIsDetaching(31), false);   // fresh tab: not detaching
  assert.strictEqual(holdMarkDetaching(31), true);  // first mark → newly marked
  assert.strictEqual(holdIsDetaching(31), true);    // onDetach would now skip this tab's events
  assert.strictEqual(holdMarkDetaching(31), false); // second mark is idempotent — NOT newly marked
  assert.strictEqual(holdClearDetaching(31), true); // was marked → cleared
  assert.strictEqual(holdIsDetaching(31), false);   // gone after clear
  assert.strictEqual(holdClearDetaching(31), false);// clearing an unmarked tab is a no-op
});

t("detaching state is per-tab — marking tab 1 detaching leaves tab 2 unmarked", () => {
  assert.strictEqual(holdMarkDetaching(32), true);
  assert.strictEqual(holdIsDetaching(32), true);
  assert.strictEqual(holdIsDetaching(33), false);   // tab 33 untouched by tab 32's mark
  holdClearDetaching(32);
  assert.strictEqual(holdIsDetaching(32), false);
  assert.strictEqual(holdIsDetaching(33), false);
});

t("holds and detaching are INDEPENDENT — a self-detach event never eats a live op's hold", () => {
  // The regression that matters: cdpDrop marks detaching around its detach IPC; if onDetach then
  // skips the self-event, the NEWER op's hold must survive untouched.
  assert.strictEqual(holdAdd(34, "op_5"), true);    // a live op holds the debugger…
  assert.strictEqual(holdMarkDetaching(34), true);  // …and our own detach is in flight on the tab
  assert.strictEqual(holdIsDetaching(34), true);
  holdClearDetaching(34);                           // self-event consumed / IPC settled — mark cleared
  assert.strictEqual(holdAny(34), true);            // ← invariant: the op's hold is STILL present…
  assert.deepStrictEqual(holdReasons(34), ["op_5"]);   // …with reasons unchanged (nothing was wiped)
  assert.strictEqual(holdDel(34, "op_5"), true);    // and only the op's own release detaches (true 1→0)
  assert.strictEqual(holdAny(34), false);
});

// ---- v0.9.66 B: per-run eval lifecycle state machine ----------------------------------------------
t("two runs on one handle get different runKeys — releasing one does not release the other's hold", () => {
  const h = "ev_41_probe";   // CLI-facing handle; per-run keys are <handle>#<n> (internal)
  assert.notStrictEqual(h + "#1", h + "#2");            // consecutive runs on the same handle get distinct keys
  assert.strictEqual(holdAdd(41, "ev_" + (h + "#1")), true);   // run 1 holds the debugger…
  assert.strictEqual(holdAdd(41, "ev_" + (h + "#2")), false);  // …run 2 on the SAME handle: already held, no double count
  assert.strictEqual(holdDel(41, "ev_" + (h + "#1")), false);  // ← releasing run 1 must NOT detach while run 2 is live
  assert.strictEqual(holdHas(41, "ev_" + (h + "#2")), true);   // run 2's hold untouched by run 1's release
  assert.strictEqual(holdDel(41, "ev_" + (h + "#2")), true);   // now truly empty → detach signal (true 1→0)
  assert.strictEqual(holdAny(41), false);
});

t("a late .finally of an old run returns false while a new run's reason is held — no hold theft", () => {
  const h = "ev_42_probe";
  assert.strictEqual(holdAdd(42, "ev_" + (h + "#1")), true);   // old run holds…
  assert.strictEqual(holdDel(42, "ev_" + (h + "#1")), true);   // …cancel released it (was the last hold)
  assert.strictEqual(holdAdd(42, "ev_" + (h + "#2")), true);   // new run on the same handle reserves its own reason
  assert.strictEqual(holdDel(42, "ev_" + (h + "#1")), false);  // ← old run's LATE .finally: no-op — it can never steal #2's hold
  assert.strictEqual(holdHas(42, "ev_" + (h + "#2")), true);   // new run's hold intact…
  assert.strictEqual(holdDel(42, "ev_" + (h + "#2")), true);   // …and only its own release detaches
});

t("per-run reason maps back to the bare handle — onDetach's rsn.slice(3).split('#')[0] keeps working", () => {
  const h = "ev_43_probe";
  for (const n of [1, 7, 99]) assert.strictEqual(("ev_" + (h + "#" + n)).slice(3).split("#")[0], h);
});

t("prune predicate keeps cdpPending:true records — the name-reuse guard survives pruning (B2)", () => {
  assert.strictEqual(isPrunableEvalRec({ status: "cancelled", cdpPending: true }), false);   // ← B2: cancelled but still settling = THE guard
  assert.strictEqual(isPrunableEvalRec({ status: "error", cdpPending: true }), false);      // wedged page — same guard
  assert.strictEqual(isPrunableEvalRec({ status: "running", cdpPending: true }), false);    // live run — never pruned
  assert.strictEqual(isPrunableEvalRec({ status: "starting", cdpPending: true }), false);   // reserved-but-not-attached — never pruned
  assert.strictEqual(isPrunableEvalRec({ status: "cancelled", cdpPending: false }), true);  // settled + CDP settled → evictable
  assert.strictEqual(isPrunableEvalRec({ status: "done", cdpPending: false }), true);
  assert.strictEqual(isPrunableEvalRec({ status: "error", cdpPending: false }), true);
});

console.log(process.exitCode ? `holds tests: ${n} ran, FAILURES` : `holds tests: ${n}/${n} passed`);
