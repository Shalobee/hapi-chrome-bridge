// Hapi Chrome Bridge — keepalive reconciliation plan tests (v0.9.68 A).
// Runs under plain node against extension/reconcile.js (pure functions, no chrome APIs):
//   node tests_reconcile.js
"use strict";
const assert = require("assert");
const { prunePlan, rearmPlan, groupMovePlan } = require("../extension/reconcile.js");

let n = 0;
let fails = 0;
function t(name, fn) {
  n++;
  try { fn(); console.log("  ok " + name); }
  catch (e) { fails++; console.error("FAIL " + name + ": " + e.message); }
}

// ---- prunePlan ---------------------------------------------------------------------------
t("stale entry pruned — removed list exact, live tab kept with meta intact", () => {
  const r = prunePlan({ "5": { origin: "a" }, "7": { origin: "b" } }, new Set([5]));
  assert.deepStrictEqual(r.removed, [7]);                          // ← the stale id, exact
  assert.deepStrictEqual(r.keep, { "5": { origin: "a" } });        // live tab survives with its meta
});

t("discarded-but-live tab is NOT pruned — liveness in Chrome is the only criterion", () => {
  const r = prunePlan({ "9": { origin: "x", stale_flag: true } }, new Set([9]));
  assert.deepStrictEqual(r.removed, []);                           // alive → kept no matter what else says
  assert.ok("9" in r.keep);
});

t("multiple stale entries — removed is ascending regardless of key order", () => {
  const r = prunePlan({ "8": {}, "2": {}, "14": {} }, new Set());  // nothing alive → all pruned
  assert.deepStrictEqual(r.removed, [2, 8, 14]);
  assert.deepStrictEqual(r.keep, {});
});

t("empty/null inputs → empty results (total function)", () => {
  assert.deepStrictEqual(prunePlan(null, null), { keep: {}, removed: [] });
  assert.deepStrictEqual(prunePlan(undefined, new Set()), { keep: {}, removed: [] });
  assert.deepStrictEqual(prunePlan({}, new Set([1])), { keep: {}, removed: [] });
});

t("no liveness evidence (liveIds unusable) → nothing pruned — a failed query must never detach live tabs", () => {
  const r = prunePlan({ "1": { origin: "a" } }, null);
  assert.deepStrictEqual(r.removed, []);
  assert.ok("1" in r.keep);
});

// ---- rearmPlan ---------------------------------------------------------------------------
t("returns exactly armed ∖ attached-set", () => {
  const r = rearmPlan(new Set([3, 9]), new Set([9]));
  assert.deepStrictEqual(r, [3]);   // 9 has a live session → no re-arm; 3 is armed but dead
});

t("no sessions at all → every armed tab needs re-arm, ascending", () => {
  const r = rearmPlan(new Set([4, 2, 6]), new Set());
  assert.deepStrictEqual(r, [2, 4, 6]);
});

t("empty/null inputs → empty results (total function)", () => {
  assert.deepStrictEqual(rearmPlan(null, new Set([1])), []);
  assert.deepStrictEqual(rearmPlan(new Set([1]), null), []);   // can't verify sessions → no action
  assert.deepStrictEqual(rearmPlan(new Set(), new Set([1])), []);
});

// ---- groupMovePlan -----------------------------------------------------------------------
t("attached tabs NEVER appear in the output; unattached ones do, ascending across groups", () => {
  const r = groupMovePlan({ "g1": [5, 9], "g2": [3] }, new Set(["9"]));
  assert.deepStrictEqual(r, [3, 5]);   // tab 9 is attached → excluded even though it sits in our groups
});

t("a group holding only attached tabs → nothing to move", () => {
  assert.deepStrictEqual(groupMovePlan({ "g1": [7] }, new Set(["7"])), []);
});

t("empty/null inputs → empty results (total function)", () => {
  assert.deepStrictEqual(groupMovePlan(null, new Set()), []);
  assert.deepStrictEqual(groupMovePlan({}, new Set([1])), []);
  assert.deepStrictEqual(groupMovePlan({ "g1": [2] }, null), []);   // can't verify attachment → never move anything
});

t("weird member shapes are skipped without throwing (total function)", () => {
  const r = groupMovePlan({ g: ["x", 2, null, "3"], other: "not-an-array" }, new Set(["3"]));
  assert.deepStrictEqual(r, [2]);   // non-numeric + attached members dropped; bad group shape skipped
});

console.log(fails ? `reconcile tests: ${n} ran, ${fails} FAILED` : `reconcile tests: ${n}/${n} passed`);
process.exitCode = fails;   // exit code = number of failures (0 when all pass) — same self-running convention as tests_holds.js
