// tests_swheal.js — v0.9.95: SW self-heal primitives (extension/swheal.js)
// FAILS against pre-fix code (module absent). Run: node tests/tests_swheal.js
const assert = require("assert");
const { isTransportDeath, runWithHeal, swErrorText } = require("../extension/swheal.js");

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok ", name); };

// ---- isTransportDeath: retryable ONLY when the command provably never ran ----
ok("T1 'Debugger is not attached to the tab' is retryable", () => {
  assert.strictEqual(isTransportDeath(new Error("Runtime.evaluate: Debugger is not attached to the tab with id: 1559438185.")), true);
});
ok("T2 'Detached while handling command' is NOT retryable (command may have landed)", () => {
  assert.strictEqual(isTransportDeath(new Error("Input.dispatchMouseEvent: Detached while handling command.")), false);
});
ok("T3 unrelated op errors are NOT retryable", () => {
  assert.strictEqual(isTransportDeath(new Error("selector not found: pfy-menu-item")), false);
  assert.strictEqual(isTransportDeath(new Error("CDP command timed out after 20000ms — wedged")), false);
});
ok("T4 non-Error throwables handled", () => {
  assert.strictEqual(isTransportDeath("Debugger is not attached to the tab with id: 7."), true);
  assert.strictEqual(isTransportDeath(null), false);
});

// ---- runWithHeal: exactly one heal+retry, and only for retryable deaths ----
(async () => {
  // T5: first call dies with transport death -> heal -> second call succeeds
  {
    let calls = 0, heals = 0;
    const v = await runWithHeal(
      async () => { calls++; if (calls === 1) throw new Error("Page.navigate: Debugger is not attached to the tab with id: 9."); return "ok2"; },
      async () => { heals++; },
      isTransportDeath
    );
    assert.strictEqual(v, "ok2");
    assert.strictEqual(calls, 2, "fn retried exactly once");
    assert.strictEqual(heals, 1, "heal ran exactly once");
    ok("T5 transport death -> one heal + one retry succeeds", () => {});
  }
  // T6: non-retryable error -> no heal, no retry, original error surfaces
  {
    let calls = 0, heals = 0;
    let err = null;
    try {
      await runWithHeal(
        async () => { calls++; throw new Error("Input.dispatchMouseEvent: Detached while handling command."); },
        async () => { heals++; },
        isTransportDeath
      );
    } catch (e) { err = e; }
    assert.ok(err && /Detached while handling/.test(err.message));
    assert.strictEqual(calls, 1, "no blind retry of possibly-landed commands");
    assert.strictEqual(heals, 0);
    ok("T6 ambiguous detach never retried (no double-click risk)", () => {});
  }
  // T7: both attempts die -> exactly one heal, two calls, error re-raised
  {
    let calls = 0, heals = 0, err = null;
    try {
      await runWithHeal(
        async () => { calls++; throw new Error("Runtime.evaluate: Debugger is not attached to the tab with id: 9."); },
        async () => { heals++; },
        isTransportDeath
      );
    } catch (e) { err = e; }
    assert.ok(err && /not attached/.test(err.message));
    assert.strictEqual(calls, 2);
    assert.strictEqual(heals, 1);
    ok("T7 wedge that survives re-attach surfaces the error once", () => {});
  }
  // T8: heal itself throws -> original classification honored, error propagates
  {
    let calls = 0, err = null;
    try {
      await runWithHeal(
        async () => { calls++; throw new Error("Debugger is not attached to the tab with id: 9."); },
        async () => { throw new Error("attach failed after retry"); },
        isTransportDeath
      );
    } catch (e) { err = e; }
    assert.ok(err && /attach failed/.test(err.message));
    assert.strictEqual(calls, 1);
    ok("T8 failing heal propagates (no infinite loop)", () => {});
  }
  // T9: note callback receives the death message (for swLog)
  {
    const notes = [];
    let calls = 0;
    await runWithHeal(
      async () => { calls++; if (calls === 1) throw new Error("Debugger is not attached to the tab with id: 9."); },
      async () => {},
      isTransportDeath,
      (m) => notes.push(m)
    );
    assert.strictEqual(notes.length, 1);
    assert.ok(/not attached/.test(notes[0]));
    ok("T9 heal is observable via note hook", () => {});
  }
  // ---- swErrorText: normalize Error / ErrorEvent / string / junk -> one line ----
  ok("T10 swErrorText(Error)", () => {
    const s = swErrorText(new Error("boom"));
    assert.strictEqual(s, "boom");
  });
  ok("T11 swErrorText(ErrorEvent-like with filename)", () => {
    const s = swErrorText({ message: "x is not defined", filename: "background.js", lineno: 12, colno: 3 });
    assert.ok(s.includes("x is not defined") && s.includes("background.js:12:3"));
  });
  ok("T12 swErrorText(junk) never throws", () => {
    assert.ok(typeof swErrorText(undefined) === "string");
    assert.ok(typeof swErrorText({}) === "string");
    assert.ok(typeof swErrorText("plain") === "string");
  });
  console.log(`\ntests_swheal: ${pass} passed, 0 failed`);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
