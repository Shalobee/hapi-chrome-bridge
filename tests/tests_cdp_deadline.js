// Hapi Chrome Bridge — bounded-CDP-command tests (v0.9.81).
// Pure module, plain node, no chrome APIs:
//   node tests_cdp_deadline.js
// Pre-fix there is no cdpdeadline.js (and cdpEvalRaw awaited cdpSend with no deadline), so this
// file fails at require time AND — for the hang case — pre-fix behavior was an unbounded hang,
// which is exactly the bug class this guards.
"use strict";
const assert = require("assert");
const { sendWithDeadline } = require("../extension/cdpdeadline.js");

let n = 0, fails = 0;
async function t(name, fn) {
  n++;
  try { await fn(); console.log("  ok " + name); }
  catch (e) { fails++; console.error("FAIL " + name + ": " + e.message); }
}

(async () => {
  await t("resolves with the value when the command settles before the deadline", async () => {
    const v = await sendWithDeadline(() => Promise.resolve({ ok: 1 }), 1000);
    assert.deepStrictEqual(v, { ok: 1 });
  });

  await t("REJECTS (does not hang) when the command never settles; onTimeout fires once", async () => {
    let timeoutCalls = 0;
    const t0 = Date.now();
    let err = null;
    try {
      await sendWithDeadline(() => new Promise(() => {}), 40, () => { timeoutCalls++; });  // never resolves
    } catch (e) { err = e; }
    assert.ok(err, "must reject, not hang forever (this is the pre-fix bug)");
    assert.match(err.message, /timed out after 40ms/);
    assert.strictEqual(timeoutCalls, 1, "onTimeout must fire exactly once");
    const dt = Date.now() - t0;
    assert.ok(dt >= 35 && dt < 400, "rejects near the deadline, not instantly or far late (dt=" + dt + ")");
  });

  await t("a command that REJECTS surfaces its own error, not the timeout; onTimeout NOT called", async () => {
    let timeoutCalls = 0;
    let err = null;
    try {
      await sendWithDeadline(() => Promise.reject(new Error("Runtime.evaluate: boom")), 1000, () => { timeoutCalls++; });
    } catch (e) { err = e; }
    assert.ok(err && /boom/.test(err.message), "surfaces the send error");
    assert.strictEqual(timeoutCalls, 0, "no timeout side-effect on a real reject");
  });

  await t("a late resolve AFTER the deadline is ignored (promise already rejected, onTimeout once)", async () => {
    let resolveLate;
    const p = new Promise((res) => { resolveLate = res; });
    let timeoutCalls = 0;
    let settled = "pending";
    sendWithDeadline(() => p, 40, () => { timeoutCalls++; })
      .then(() => { settled = "resolved"; })
      .catch(() => { settled = "rejected"; });
    await new Promise((r) => setTimeout(r, 120));   // deadline fires first
    resolveLate({ late: true });                     // then the command finally answers
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(settled, "rejected", "late success must not resurrect the settled promise");
    assert.strictEqual(timeoutCalls, 1, "onTimeout fired exactly once even with a late resolve");
  });

  await t("a synchronously-throwing sendFn REJECTS (does not throw out of the helper)", async () => {
    let err = null;
    try { await sendWithDeadline(() => { throw new Error("sync throw"); }, 1000); }
    catch (e) { err = e; }
    assert.ok(err && /sync throw/.test(err.message));
  });

  await t("onTimeout that itself throws is swallowed; rejection still surfaces", async () => {
    let err = null;
    try { await sendWithDeadline(() => new Promise(() => {}), 40, () => { throw new Error("detach exploded"); }); }
    catch (e) { err = e; }
    assert.ok(err && /timed out after 40ms/.test(err.message), "the timeout error still reaches the caller");
  });

  console.log(fails ? `\n${fails}/${n} FAILED` : `\n${n}/${n} passed`);
  process.exitCode = fails ? 1 : 0;
})();
