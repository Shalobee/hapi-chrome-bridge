// Hapi Chrome Bridge — async-eval script wrapping (v0.9.65 A, v0.9.66 A/B, v0.9.67 A).
// PURE functions only: no chrome.* APIs, so tests_wrap.js can run this under node.
// Loaded into the service worker via importScripts("evalwrap.js") at top level.
"use strict";

// pickEvalBody(js) → { candidate, stripped } — pure candidate selection for expression-mode parse probes (v0.9.66 A).
//   candidate: the body as given (trimmed) — tried first.
//   stripped:  trailing line comment and/or trailing semicolons removed (comment first, then `;+`), so
//              `expr`, `expr;`, `expr; // c` and `expr // c` all reduce to a bare expression this way.
// The service worker probes each candidate with CDP Runtime.compileScript (V8 parse in the renderer —
// never executes); node tests probe the same candidates with an AsyncFunction construction, no CDP needed.
function pickEvalBody(js) {
  const raw = String(js);
  const stripped = raw.replace(/\/\/[^\n]*$/, "").replace(/;+\s*$/, "").trim();
  return { candidate: raw.trim() || stripped, stripped };
}

// evalCandidates(js) → ordered candidate list for expression-position parse probes (v0.9.67 A — H1).
// Order of operations: as-given → strip trailing `;+` → strip trailing line/block comments (then any exposed `;+`).
// The AS-GIVEN entry is what saves bodies whose last line contains `//` inside a string or regex
// (`fetch("https://…")`, `"a//b"`): the naive comment-strip truncates mid-string, but such a body parses fine
// as given. Every candidate is only ever EMBEDDED if it passed its probe (probeExprBody) — an over-stripped
// entry simply fails its own probe and is never used.
function evalCandidates(js) {
  const given = String(js).trim();
  const out = [];
  const push = (c) => { c = c.trim(); if (c && !out.includes(c)) out.push(c); };
  push(given);                                        // 1. as-given — wins for `"a//b"`, `String("https://…")`
  push(given.replace(/;+\s*$/, ""));                  // 2. strip trailing semicolons
  let lines = given.split("\n");                      // 3. strip trailing comments, then exposed semicolons
  while (lines.length && /^\s*(\/\/.*)?$/.test(lines[lines.length - 1])) lines.pop();   // whole trailing line-comment/blank lines (`expr;\n// c1\n// c2`)
  let t = lines.join("\n").trimEnd();
  const bm = t.match(/^([\s\S]*)\s*\/\*[\s\S]*?\*\/\s*$/);              // a final block comment, on its own line or after code (`expr; /* note */`)
  if (bm) t = bm[1];
  t = t.replace(/\/\/[^\n]*$/, "");                   // same-line trailing line comment after code (`expr // c`)
  push(t.replace(/;+\s*$/, ""));
  return out;
}

// probeExprBody(js) → the first evalCandidates entry that parses in expression position under an async
// wrapper (`return (<c>)`), or null if none do. The returned string is the ONLY body expression mode may
// embed — never a re-stripped guess (H1). Node has no AsyncFunction global, so the constructor comes from
// an async arrow's prototype.
function probeExprBody(js) {
  const AF = typeof AsyncFunction !== "undefined" ? AsyncFunction : Object.getPrototypeOf(async () => {}).constructor;
  for (const c of evalCandidates(js)) {
    try { new AF("return (" + c + "\n)"); return c; } catch (_) {}
  }
  return null;
}

// buildEvalWrapper(handle, js, isExpr, runKey, opts) → full JS text to hand to Runtime.evaluate for an
// `hapi eval --async` script. The wrapper binds __hapi_self LEXICALLY per RUN so concurrent runs on one tab never clobber each other's cancel key through the shared global (window.__hapi_self is still set — always to the HANDLE, for back-compat — but may reflect the most recently started run; loops must poll window.__hapi_cancel[__hapi_self], the lexical).
// v0.9.66 B: runKey ("<handle>#<per-run seq>") is the CANCEL-FLAG key. A cancelled run's orphaned loop keeps polling ITS OWN key after its record settles, so reusing the same --name can no longer un-cancel it (the old per-handle key let a fresh seed `= false` land under a still-running orphan). When runKey is omitted (node tests / back-compat callers) the wrapper binds and seeds the HANDLE itself — exactly the pre-v0.9.66 B behavior that tests_wrap.js pins. The wrapper deletes its own key when it settles so keys do not accumulate: statement mode via try/finally; expression mode via .finally on the awaited value (a top-level try/finally would change the expr-mode tail `;\n})()` that tests_wrap.js asserts).
//
// v0.9.67 A contract — opts is an optional object (may be undefined); Card B implements the SW side against this:
//   opts.exprBody    : string — the EXACT candidate that passed the expression-position parse probe.
//                       Expression mode embeds it VERBATIM (no re-stripping). When absent, node-fallback
//                       classification runs and embeds whichever local candidate actually parsed.
//   opts.stmtParseOk : true — body parses as a classic script (page-side compileScript verdict). Statement
//                       mode then runs direct eval with a catch that handles ONLY CSP errors (EvalError, or
//                       DOMException name==="SecurityError") and RE-THROWS everything else. No parse-reason
//                       fallback IIFE on this path — runtime errors must surface as-is, exactly once.
//   opts.tlaBody     : string — pre-built, page-side-verified TLA function body (trailing expression statement
//                       rewritten to `return …` when extractable). Used verbatim in the fallback position
//                       instead of the raw candidate. When absent and stmtParseOk is not true → plain IIFE
//                       with raw candidate (current behaviour, documented null value).
// Back-compat: calls without opts keep working for node tests — isExpr===undefined classifies locally; statement
// mode keeps the v0.9.66 A direct-eval-first shape (completion value) with SyntaxError/SecurityError → IIFE fallback.
//
// Mode verdict (v0.9.66 A): the SW no longer parses in-worker. MV3 CSP blocks new Function there, so the old check threw EvalError for EVERY script and silently forced statement mode on everything — returned values were lost (`document.title` → "null"). The page-side CDP Runtime.compileScript probe decides instead; isExpr carries that verdict:
//   isExpr === true  → expression mode: value awaited and returned.
//   isExpr === false → statement mode (below).
//   isExpr === undefined → node/test fallback (no CDP under node): decide with an AsyncFunction parse of "return (" + body + ")" — ASYNC, so top-level await parses as an expression (the old sync new Function misclassified `await Promise.resolve(7)` as a statement). Node has no AsyncFunction global, so the constructor comes from an async arrow's prototype.
// A leading declaration keyword (`function f(){}` / `async function f(){}` / `class A {}`) is forced to statement mode in both paths — console semantics: declarations are statements.
//
// Statement mode (v0.9.67 A — M1/H2/M2; v0.9.66 A origin): direct eval returns the body's COMPLETION VALUE (`const a = 1; a + 1` → 2, pre-v0.9.64 semantics). It does NOT give classic-script GLOBALS: `var`/`function` declarations inside the wrapper arrow are function-scoped — same as v0.9.65's IIFE body (not a regression; only the completion value is console-faithful here, L2).
//   opts.stmtParseOk === true → SW verified the body parses as a classic script: direct eval, and the catch handles ONLY CSP errors — EvalError or DOMException name==="SecurityError" (strict-CSP pages block eval with EvalError; v0.9.67 A H2) — taking the fallback position (opts.tlaBody verbatim if present, else plain IIFE). Every other throw is RE-THROWN: a runtime SyntaxError (`JSON.parse("{")`) surfaces exactly once and side effects never double (M1 — the old catch re-ran the whole body in the fallback; live counter hit 2).
//   opts present but stmtParseOk not true → body does NOT parse as a classic script (top-level await/return): no eval attempt at all — straight to the fallback position: opts.tlaBody verbatim if present (M2 — trailing expression statement rewritten to `return …` so TLA statements return their value), else plain IIFE with raw candidate (documented null completion value).
//   no opts → node back-compat, v0.9.66 A shape kept: direct eval first; SyntaxError/SecurityError are pre-execution there, so the plain-IIFE fallback is safe for TLA/top-level return.
function buildEvalWrapper(handle, js, isExpr, runKey, opts) {
  const o = opts || {};   // v0.9.67 A contract: { exprBody?, stmtParseOk?, tlaBody? } — may be undefined (node back-compat).
  // v0.9.66 B1: the cancel-flag key is per RUN (runKey); omitting it binds the HANDLE — back-compat for node tests.
  const key = runKey !== undefined && String(runKey) !== "" ? String(runKey) : String(handle);
  const bind = `const __hapi_self = ${JSON.stringify(key)};
window.__hapi_self = ${JSON.stringify(String(handle))};                          // back-compat global — always the HANDLE (may reflect the most recently started run — never poll it)
window.__hapi_cancel = window.__hapi_cancel || {};
if (!(__hapi_self in window.__hapi_cancel)) window.__hapi_cancel[__hapi_self] = false;`;
  const { candidate, stripped } = pickEvalBody(js);

  // --- classify (v0.9.67 A H1-node: remember WHICH local candidate actually parsed — that one is embedded) ---
  let exprBody = null;   // the probe-verified body expression mode embeds — never a re-stripped guess
  if (isExpr === undefined) {   // node/test fallback — no CDP under node
    isExpr = /^(async\s+)?(function|class)\b/.test(candidate) ? false : null;
    if (isExpr === null) {
      exprBody = probeExprBody(js);
      isExpr = exprBody !== null;
    }
  } else if (typeof o.exprBody === "string" && o.exprBody !== "") {
    exprBody = o.exprBody;   // SW-verified verbatim — no re-stripping (H1)
  } else if (isExpr === true) {
    exprBody = probeExprBody(js);   // caller said expression but didn't name the verified body → local probe decides
  }

  if (isExpr) {
    // Expression mode: embed ONLY a probe-verified body — opts.exprBody verbatim when present, else whichever local candidate parsed.
    // v0.9.66 B1: the body runs inside an inner async IIFE so EVERY settle path (resolve, async reject, sync throw) flows through __hapi_settle's .finally — that is what deletes the run's cancel key on settle. A top-level try/finally would change the tail tests_wrap.js pins (`;\n})()`).
    return `(async () => { ${bind}\n  const __hapi_settle = (p) => Promise.resolve(p).finally(() => { delete window.__hapi_cancel[__hapi_self]; });\n  return await __hapi_settle((async () => (\n${exprBody || candidate}\n))());\n})()`;
  }

  // --- statement mode (v0.9.67 A: the parse verdict and execution are separate) ---
  const fallbackBody = typeof o.tlaBody === "string" && o.tlaBody !== "" ? o.tlaBody : candidate;   // M2: verified TLA body verbatim, else raw candidate (documented null value)
  if (o.stmtParseOk === true) {
    // SW-verified classic script: direct eval for the completion value. Catch ONLY CSP errors (EvalError / DOMException "SecurityError") → fallback position; RE-THROW everything else — runtime errors surface exactly once, side effects never double (M1). v0.9.66 B1: finally deletes the run's cancel key on every settle path.
    return `(async () => { ${bind}\n  try {\n    return await eval(${JSON.stringify(candidate)});\n  } catch (e) {\n    if (!(e instanceof EvalError || (typeof DOMException !== "undefined" && e instanceof DOMException && e.name === "SecurityError"))) throw e;\n    return await (async () => {\n${fallbackBody}\n})();\n  } finally {\n    delete window.__hapi_cancel[__hapi_self];\n  }\n})()`;
  }
  if (opts) {
    // Body does NOT parse as a classic script (top-level await/return): no eval attempt at all — straight to the fallback position: opts.tlaBody verbatim if present, else plain IIFE with raw candidate. v0.9.66 B1: finally deletes the run's cancel key on every settle path.
    return `(async () => { ${bind}\n  try {\n    return await (async () => {\n${fallbackBody}\n})();\n  } finally {\n    delete window.__hapi_cancel[__hapi_self];\n  }\n})()`;
  }
  // Node back-compat (no opts): v0.9.66 A shape — direct eval first (completion value); SyntaxError/SecurityError are pre-execution there → plain-IIFE fallback for TLA/top-level return. v0.9.66 B1: finally deletes the run's cancel key on every settle path.
  return `(async () => { ${bind}\n  try {\n    return await eval(${JSON.stringify(candidate)});\n  } catch (e) {\n    if (!(e instanceof SyntaxError) && !(typeof DOMException !== "undefined" && e instanceof DOMException && e.name === "SecurityError")) throw e;\n    return await (async () => {\n${candidate}\n})();\n  } finally {\n    delete window.__hapi_cancel[__hapi_self];\n  }\n})()`;
}

// isPrunableEvalRec(rec) → boolean — v0.9.66 B2: the asyncEvalPrune filter, exported as a pure predicate so
// tests_holds.js can pin it without loading the service worker. A record is evictable only when SETTLED (not
// running/starting) AND its CDP call has settled (!cdpPending): a cancelled/error record whose Runtime.evaluate
// is still pending IS the name-reuse guard — pruning it would let a new run seed under an orphaned loop that
// still polls the old cancel key.
function isPrunableEvalRec(rec) {
  return !!rec && rec.status !== "running" && rec.status !== "starting" && !rec.cdpPending;
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { buildEvalWrapper, pickEvalBody, evalCandidates, probeExprBody, isPrunableEvalRec };
}
