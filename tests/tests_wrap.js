// Hapi Chrome Bridge — async-eval wrapper tests (v0.9.65 A, v0.9.66 A/B, v0.9.67 A).
// Runs under plain node against extension/evalwrap.js (pure functions, no chrome APIs):
//   node tests_wrap.js
// v0.9.66 A: the value rows EXECUTE the wrapper and assert the resolved VALUE — the old tail-string
// assertions were true in both modes and could never fail. Rows V1/V3/V5-stmt/V6/V8/V9 (+T3/T4/T8
// markers) were watched FAIL against pre-fix code; every row passes post-fix (see commit summary).
// v0.9.67 A: rows N1–N7 execute the wrapper under the new opts contract (exprBody/stmtParseOk/tlaBody)
// and assert VALUES + side effects — 6 of them were watched FAIL against the v0.9.66 code (pre-fix check).
"use strict";
const assert = require("assert");
const { buildEvalWrapper, pickEvalBody } = require("../extension/evalwrap.js");

let n = 0;
function t(name, fn) { n++; try { fn(); console.log("  ok " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } }

const HANDLE = "ev_15594_1";
// The exact guarantee that broke in v0.9.64 A: the wrapper text must PARSE as a script for every
// input shape `hapi eval --async` should accept (what a browser console accepts). new Function is a
// parse check only — user code is never executed here.
function parses(src) { return new Function(buildEvalWrapper(HANDLE, src)); }

t("1. async IIFE parses (expression mode)", () => {
  const w = buildEvalWrapper(HANDLE, "(async () => { return 1; })()");
  assert.ok(parses("(async () => { return 1; })()"));
  assert.ok(w.endsWith(";\n})()"), "expr-mode tail: value awaited and returned");
});

t("2. plain expression parses (expression mode)", () => {
  const w = buildEvalWrapper(HANDLE, "document.title");
  assert.ok(parses("document.title"));
  assert.ok(w.endsWith(";\n})()"), "expr-mode tail: value awaited and returned");
});

t("3. statements parse (statement mode — the v0.9.64 A regression)", () => {
  const w = buildEvalWrapper(HANDLE, "const a = 1; a + 1");
  assert.ok(parses("const a = 1; a + 1"));
  assert.ok(w.includes("return await eval("), "stmt-mode: direct-eval completion-value path (v0.9.66 A)");
});

t("4. bare cooperative-cancel loop parses (the documented pattern)", () => {
  const src = "while (true) { if (window.__hapi_cancel[__hapi_self]) break; }";
  assert.ok(parses(src));
  assert.ok(buildEvalWrapper(HANDLE, src).includes("return await eval("), "stmt-mode marker");
});

t("5. trailing semicolons stripped — parses and no `;;;` survives", () => {
  const w = buildEvalWrapper(HANDLE, "document.title;;;");
  assert.ok(parses("document.title;;;"));
  assert.ok(!w.includes(";;;"), "wrapper must not contain the raw trailing semicolons");
});

t("6. user script declaring its own __hapi_self parses in both modes (no double declaration)", () => {
  // Statement mode: a top-level const lives in the inner body's scope — it shadows, never redeclares.
  assert.ok(parses('const __hapi_self = "mine";'));
  // Expression mode: a declaration nested inside an expression has its own function scope too.
  assert.ok(parses('(function () { const __hapi_self = "mine"; return 1; })()'));
});

t("7. handle embedded verbatim + cancel flag seeded false", () => {
  const w = buildEvalWrapper(HANDLE, "document.title");
  assert.ok(w.includes(HANDLE), "handle must appear verbatim in the wrapper");
  assert.ok(w.includes("window.__hapi_cancel[__hapi_self] = false"), "cancel-flag seed present");
});

t("8. async function declaration parses (statement mode)", () => {
  const w = buildEvalWrapper(HANDLE, "async function f(){}");
  assert.ok(parses("async function f(){}"));
  assert.ok(w.includes("return await eval("), "stmt-mode marker: declarations are script bodies");
});

// --- v0.9.66 A value rows: execute the wrapper and assert the resolved VALUE -------------------------
global.window = global;                       // the wrapper touches window.__hapi_self / __hapi_cancel
global.document = { title: "Fake Title" };    // fake page for expression rows
const run = async (js, isExpr) => await eval(buildEvalWrapper("ev_1_t", js, isExpr));
// v0.9.67 A: opts-aware runner — passes the contract's 5th-arg object through (Card B implements against it).
const runOpts = async (js, isExpr, opts) => await eval(buildEvalWrapper("ev_2_t", js, isExpr, undefined, opts));

(async () => {
  const valueTests = [
    ["V1. `const a = 1; a + 1` resolves to its completion value (2)", async () => {
      assert.strictEqual(await run("const a = 1; a + 1", false), 2);
    }],
    ["V2. `document.title` resolves to the page title", async () => {
      assert.strictEqual(await run("document.title", true), "Fake Title");
    }],
    ["V3. top-level await is an expression: `await Promise.resolve(7)` → 7 (bug #4)", async () => {
      assert.strictEqual(await run("await Promise.resolve(7)", true), 7);
    }],
    ["V4. `(async () => \"x\")()` resolves to \"x\"", async () => {
      assert.strictEqual(await run("(async () => \"x\")()", true), "x");
    }],
    ["V5. `return 42` in statement mode resolves to 42", async () => {
      assert.strictEqual(await run("return 42", false), 42);
    }],
    ["V6. `window.v = 5; // note` (comment+semicolon) resolves to 5, side effect ran (bug #5)", async () => {
      delete global.window.v;
      assert.strictEqual(await run("window.v = 5; // note", true), 5);
      assert.strictEqual(global.window.v, 5, "side effect ran");
    }],
    ["V7. cooperative-cancel loop stops when the flag is set (does not hang)", async () => {
      // The documented poll+break pattern with a yield so the timer-set flag can land — a BARE sync spin
      // blocks the event loop in any wrapper form (that is why real Chrome kills such loops via detach).
      const src = "while (true) { if (window.__hapi_cancel[__hapi_self]) break; await new Promise((r) => setTimeout(r, 5)); }";
      window.__hapi_cancel["ev_1_t"] = false;
      const p = run(src, false);
      setTimeout(() => { window.__hapi_cancel["ev_1_t"] = true; }, 30);
      assert.strictEqual(await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("hung — cancel flag never observed")), 2000))]), undefined);
    }],
    ["V8. `const a = 1; a + 1` with isExpr === undefined → 2 (AsyncFunction fallback path)", async () => {
      assert.strictEqual(await run("const a = 1; a + 1", undefined), 2);
    }],
    ["V9. top-level await with isExpr === undefined → expression via async probe (bug #4, node path)", async () => {
      assert.strictEqual(await run("await Promise.resolve(8)", undefined), 8);
    }],
    ["V10. pickEvalBody candidates: comment/semicolon stripping without CDP", async () => {
      assert.deepStrictEqual(pickEvalBody("document.title; // why"), { candidate: "document.title; // why", stripped: "document.title" });
      assert.deepStrictEqual(pickEvalBody("a + b;;;"), { candidate: "a + b;;;", stripped: "a + b" });
      assert.deepStrictEqual(pickEvalBody("x // c"), { candidate: "x // c", stripped: "x" });
    }],

    // --- v0.9.67 A value rows (round-5 H1/H2/M1/M2/L4): execute the wrapper, assert VALUES ------------------
    ["N1. H1: '\"a//b\"' with opts.exprBody → resolves \"a//b\" (strip truncates mid-string; as-given embeds verbatim)", async () => {
      assert.strictEqual(await runOpts('"a//b"', true, { exprBody: '"a//b"' }), "a//b");
    }],
    ["N2. H1: String(\"https://example.com\") with as-given exprBody → full URL (no mid-string `//` truncation)", async () => {
      assert.strictEqual(await runOpts('String("https://example.com")', true, { exprBody: 'String("https://example.com")' }), "https://example.com");
    }],
    ["N3. H1 node-fallback (NO opts): both inputs classified EXPRESSION and value returned", async () => {
      const w1 = buildEvalWrapper("ev_2_t", '"a//b"', undefined);
      assert.ok(!w1.includes("return await eval("), "'\"a//b\"' is an expression, not a statement");
      assert.strictEqual(await run('"a//b"', undefined), "a//b");
      const w2 = buildEvalWrapper("ev_2_t", 'String("https://example.com")', undefined);
      assert.ok(!w2.includes("return await eval("), "URL body is an expression, not a statement");
      assert.strictEqual(await run('String("https://example.com")', undefined), "https://example.com");
    }],
    ["N4. M1: runtime SyntaxError surfaces exactly once — no fallback re-run (side effect NOT doubled)", async () => {
      delete global.window.__n;
      let ref = null; try { JSON.parse("{"); } catch (e) { ref = e; }   // the REAL error, for message equality
      let err = null;
      try { await runOpts('window.__n = (window.__n||0) + 1; JSON.parse("{")', false, { stmtParseOk: true }); } catch (e) { err = e; }
      assert.ok(err instanceof SyntaxError, "wrapper REJECTS with the real SyntaxError");
      assert.strictEqual(err.message, ref.message, "message is the genuine JSON.parse one — not a re-run artifact");
      assert.strictEqual(global.window.__n, 1, "side effect ran exactly once (old code hit 2)");
      assert.ok(!("ev_2_t" in window.__hapi_cancel), "runKey still deleted on the reject path");
    }],
    ["N5. H2: CSP-blocked eval throws EvalError → wrapper falls back and the body STILL executes", async () => {
      delete global.window.__csp;
      const w = buildEvalWrapper("ev_2_t", "window.__csp = (window.__csp||0) + 1;", false, undefined, { stmtParseOk: true });
      const realEval = globalThis.eval;
      globalThis.eval = () => { throw new EvalError("Refused to evaluate string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive"); };
      try {
        await (new Function("return " + w))();   // outer exec via new Function so only the INNER eval hits the stub
      } finally { globalThis.eval = realEval; }
      assert.strictEqual(global.window.__csp, 1, "fallback IIFE executed the body despite the CSP eval block");
    }],
    ["N6. M2: TLA statement returns its trailing value via opts.tlaBody (→ 6); plain-IIFE fallback still undefined + no eval attempt", async () => {
      const src = "const r = await Promise.resolve(5); r + 1";
      assert.strictEqual(await runOpts(src, false, { stmtParseOk: false, tlaBody: "const r = await Promise.resolve(5);\nreturn r + 1;" }), 6);
      const wPlain = buildEvalWrapper("ev_2_t", src, false, undefined, { stmtParseOk: false });
      assert.ok(!wPlain.includes("return await eval("), "no-eval path makes no direct eval attempt");
      assert.strictEqual(await runOpts(src, false, { stmtParseOk: false }), undefined, "documented null completion value without tlaBody");
    }],
    ["N7. runKey binding (audit gap): wrapper binds the exact per-run key and deletes it from __hapi_cancel on settle", async () => {
      const RK = "ev_2_t#42";
      const w = buildEvalWrapper("ev_2_t", "document.title", true, RK);
      assert.ok(w.includes(`const __hapi_self = ${JSON.stringify(RK)}`), "binds the exact runKey lexically");
      assert.strictEqual(await eval(buildEvalWrapper("ev_2_t", "document.title", true, RK)), "Fake Title");
      assert.ok(!(RK in window.__hapi_cancel), "runKey deleted from __hapi_cancel on settle");
    }],
  ];
  for (const [name, fn] of valueTests) { n++; try { await fn(); console.log("  ok " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } }
  console.log(process.exitCode ? `wrap tests: ${n} ran, FAILURES` : `wrap tests: ${n}/${n} passed`);
})();
