// tests_typecancel.js — v0.9.106: BEHAVIORAL cancel-correctness tests for the SW.
// v0.9.105 review verdict: the old version of this file was 100% source-regex pins —
// it proved the words were spelled right, not that cancel WORKED. This rewrite drives
// the REAL background.js in a vm sandbox (chrome-stub harness pattern copied from
// tests_offscreen.js): a fake bridge socket, a fake Chrome debugger + page model, and a
// fake clock, so we can actually queue an op, approve it, cancel it mid-type, and read
// the frames the SW sends on the wire.
//
// FAILS against pre-fix HEAD (v0.9.105):
//   C1  approved (gate-replayed) ops never bind their rid -> op_cancel is a no-op for
//       them; a queued card survives its client's death and executes for a vanished CLI.
//   C2  swRidByTab is a single slot per tab: a concurrent op clobbers the typing op's
//       rid (typing becomes uncancellable) and its completion deletes the entry;
//       cancelling the SECOND op kills the FIRST op's typist.
//   C3  the page banner is injected once per op and never re-armed during a long type.
//   C4  form_fill discards cdpTypeRealKeys' stop report: partial fields report full
//       chars, remaining lists only the next field, no top-level chars/cancelled.
//
// Point at another revision with: TYPECANCEL_BG=/path/to/background.js node tests_typecancel.js
// Run: node tests/tests_typecancel.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const BG_PATH = process.env.TYPECANCEL_BG || path.join(__dirname, "..", "extension", "background.js");
const BG = fs.readFileSync(BG_PATH, "utf8");
const EXT_DIR = path.join(path.dirname(BG_PATH));

// ---------------- fake clock + scheduler ----------------
function makeScheduler(realSetImmediate) {
  let clock = 1780000000000;   // any fixed epoch; Date.now() in the sandbox follows this
  const timers = new Map();
  let nextId = 1;
  const setTimeoutSandbox = (fn, ms) => { const id = nextId++; timers.set(id, { at: clock + Math.max(0, Number(ms) || 0), fn }); return id; };
  const setIntervalSandbox = () => 0;   // intervals (heartbeat) never run under test
  const clearTimeoutSandbox = (id) => { timers.delete(id); };
  const clearIntervalSandbox = () => {};
  const step = (limit) => {
    // Fire the EARLIEST timer due at or before `limit` (undefined = any). One timer per
    // call: a typing loop chains sleepMs -> key -> sleepMs, and an unbounded drain would
    // run background ops to completion inside one step and make interleavings a lie.
    let due = null;
    for (const [id, t] of timers) if ((limit === undefined || t.at <= limit) && (!due || t.at < due.at)) due = { id, t };
    if (!due) return false;
    clock = Math.max(clock, due.t.at);
    timers.delete(due.id);
    try { due.t.fn(); } catch (_) {}
    return true;
  };
  const flush = () => new Promise((r) => realSetImmediate(() => realSetImmediate(r)));
  return { now: () => clock, bump: (ms) => { clock += ms; }, setTimeout: setTimeoutSandbox, setInterval: setIntervalSandbox,
           clearTimeout: clearTimeoutSandbox, clearInterval: clearIntervalSandbox, step, flush };
}

// ---------------- page model for the chrome.debugger stub ----------------
// One input per selector; Runtime.evaluate expressions are matched by stable
// substrings (the same substrings the real code injects), Input.dispatchKeyEvent
// appends printable text to the focused field (real Chromium behaviour).
function makePage(fields) {
  const model = { fields, focused: null, keyEvents: 0, evals: [], typedBySel: {} };
  const selIn = (expr) => { const m = expr.match(/querySelector\("([^"]+)"\)/); return m ? m[1] : null; };
  return { model, resolve(expr) {
    model.evals.push(expr);
    if (expr.includes("__hapi_banner")) return true;   // banner render / touch — accepted
    if (expr.includes("elementFromPoint")) return null; // covered_by guard: not covered
    const s = selIn(expr);
    if (expr.includes("getBoundingClientRect")) { const f = model.fields[s]; model.lastMeasuredSel = s; return f ? { x: f.x + f.w / 2, y: f.y + f.h / 2 } : { x: 0, y: 0 }; }
    if (expr.includes("document.activeElement === el"))
      return { focused: model.focused === s, activeEl: model.focused || "none", hasFocus: true };
    if (expr.includes("const el = document.querySelector") && !expr.includes("activeElement")) {
      if (!model.fields[s]) return "selector not found: " + s;   // signal: throw
      model.lastMeasuredSel = s;
      if (expr.includes(".focus()")) model.focused = s;          // JS focus fallback path
      return true;                                              // scrollIntoView path
    }
    if (expr.includes('"value" in el')) {
      const f = model.fields[s];
      if (!f) return { found: false };
      return { found: true, tag: "input", activeEl: model.focused || "none", hasFocus: true,
               focused: model.focused === s, value: model.typedBySel[s] || "" };
    }
    return null;
  } };
}

// ---------------- full SW sandbox boot ----------------
async function makeEnv(opts) {
  opts = opts || {};
  const sched = makeScheduler(setImmediate);
  const tabId = 7;
  const page = makePage({
    "#a": { x: 10, y: 10, w: 100, h: 20 },
    "#b": { x: 10, y: 80, w: 100, h: 20 },
    "#c": { x: 10, y: 140, w: 100, h: 20 },
  });
  const local = {
    hapi: {
      url: "ws://bridge.test", token: "t0", clientId: "aaaabbbbcccc",
      tabMode: "shared",   // skip the isolated-mode agent_list ownership wait (real-time spin)
      attached: { "7": { title: "T", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } },
      gate: Object.assign({ mode: "ask", allowlist: [] }, opts.gate || {}),
    },
  };
  const runtimeMsgs = [];
  const sockets = [];
  const dbgSessions = new Set();
  let onRuntimeMsg = null;

  const pick = (obj, keys) => { const out = {}; for (const k of [].concat(keys)) if (k in obj) out[k] = JSON.parse(JSON.stringify(obj[k])); return out; };
  const chrome = {
    storage: {
      local: { get: async (keys) => pick(local, keys), set: async (obj) => { for (const [k, v] of Object.entries(obj)) local[k] = JSON.parse(JSON.stringify(v)); } },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => ({ id, windowId: 1, groupId: -1, url: "https://e.com/p" }),
      query: async () => [{ id: tabId, windowId: 1, groupId: -1 }],
      create: async (c) => ({ id: 8, url: c.url }),
      group: async () => 42,
      ungroupTab: () => {},
      update: async (id) => ({ id }),
      captureVisibleTab: async () => "data:,x",
      onRemoved: { addListener: () => {} }, onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {} },
    },
    tabGroups: { query: async () => [], get: async () => { throw new Error("no group"); }, update: async () => {} },
    windows: { get: async (id) => ({ id, focused: true }), getLastFocused: async () => ({ id: 1 }), update: async (id) => ({ id }) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => "n1" },
    runtime: {
      getManifest: () => ({ version: "0.0.0-test" }),
      sendMessage: (msg, cb) => { runtimeMsgs.push(msg); if (typeof cb === "function") cb({}); return Promise.resolve().then(() => ({})); },
      onMessage: { addListener: (fn) => { onRuntimeMsg = fn; } },
      onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    scripting: { executeScript: async () => { throw new Error("unsupported under test"); } },
    debugger: {
      attach: async (t) => { if (dbgSessions.has(t.tabId)) throw new Error("Another debugger is already attached"); dbgSessions.add(t.tabId); },
      detach: (t, cb) => { dbgSessions.delete(t.tabId); if (cb) cb(); },
      sendCommand: (t, method, params, cb) => {
        chrome.runtime.lastError = undefined;
        if (!dbgSessions.has(t.tabId)) { chrome.runtime.lastError = { message: "Debugger is not attached" }; return cb(); }   // real Chrome: lastError + no result
        if (method === "Runtime.evaluate") {
          const v = page.resolve(String((params || {}).expression || ""));
          if (typeof v === "string" && v.startsWith("selector not found")) return cb({ exceptionDetails: { text: v } });
          return cb({ result: { value: v } });
        }
        if (method === "Input.dispatchMouseEvent") {
          // Real Chromium: a trusted click at a field's center moves DOM focus there.
          if ((params || {}).type === "mousePressed" && page.model.lastMeasuredSel)
            page.model.focused = page.model.lastMeasuredSel;
          return cb({});
        }
        if (method === "Input.dispatchKeyEvent") {
          page.model.keyEvents++;
          // C6 probe: one-shot mid-type session death (DevTools/Cancel class). The next
          // sendCommand after this fails "Debugger is not attached" until a re-attach.
          if (page.model.dieAfter && !page.model.deadFused && page.model.keyEvents >= page.model.dieAfter) {
            page.model.deadFused = true; dbgSessions.delete(t.tabId);
            chrome.runtime.lastError = { message: "Debugger is not attached" };
            return cb();
          }
          const p = params || {};
          if (p.type === "keyDown" && typeof p.text === "string" && p.text.length === 1 && page.model.focused)
            page.model.typedBySel[page.model.focused] = (page.model.typedBySel[page.model.focused] || "") + p.text;
          return cb({});
        }
        return cb({});
      },
      onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} },
    },
  };
  class WS {
    constructor(url) {
      this.url = url; this.frames = []; this.readyState = WS.OPEN;
      this.sent = () => this.frames.map((d) => JSON.parse(d));
      sockets.push(this);
      queueMicrotask(() => { if (this.onopen) this.onopen(); });
    }
    send(d) { this.frames.push(String(d)); }
    close() { this.readyState = WS.CLOSED; }
  }
  WS.OPEN = 1; WS.CONNECTING = 0; WS.CLOSED = 3;

  // Fake Date riding the scheduler clock (deterministic cadence seeds + log ts).
  const RealDate = Date;
  function FakeDate(...a) { return a.length ? new RealDate(...a) : new RealDate(sched.now()); }
  FakeDate.now = () => sched.now();

  const sandbox = {
    chrome, WebSocket: WS, console,
    crypto: { getRandomValues: (b) => { for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0; return b; } },
    navigator: { userAgent: "node-harness", platform: "test" },
    self: { addEventListener: () => {} },
    setTimeout: sched.setTimeout, setInterval: sched.setInterval, clearTimeout: sched.clearTimeout, clearInterval: sched.clearInterval,
    queueMicrotask, Date: FakeDate, Math, JSON,
    importScripts(n) { vm.runInContext(fs.readFileSync(path.join(EXT_DIR, n), "utf8"), sandbox, { filename: n }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(BG, sandbox, { filename: "background.js" });

  const env = {
    local, page: page.model, sockets, runtimeMsgs, chrome,
    // step = microtasks ONLY (no timer advance): lets a test act while an op is mid-await.
    step: () => env.flushMicro(6),
    // advance = drive fake wall-clock by ms, firing only timers due INSIDE the window,
    // pumping microtasks after each so chained awaits (sleepMs -> key -> sleepMs) progress.
    async advance(ms) { const lim = sched.now() + ms; let n = 0; while (sched.now() < lim && n < 40000) { if (!sched.step(lim)) sched.bump(25); n++; await sched.flush(); } },
    wsIn(obj) { sockets[0].onmessage({ data: JSON.stringify(obj) }); return env.step(); },
    frames() { return sockets.length ? sockets[0].sent() : []; },
    resultFor(id) { return env.frames().filter((f) => f.t === "result" && String(f.id) === String(id)); },
    async sendRuntime(msg) {
      let resp = null;
      onRuntimeMsg(msg, { url: "chrome-extension://test/panel.html" }, (r) => { resp = r; });
      for (let i = 0; i < 8 && resp === null; i++) await sched.flush();
      return resp;
    },
    runFrame(f, raw) { const f2 = Object.assign({ t: "run", tabId: tabId }, f); return raw ? env.inject(f2) : env.wsIn(f2); },
    cancel(id) { return env.wsIn({ t: "op_cancel", id }); },
    // Inject a frame WITHOUT advancing the fake clock: microtasks only. Lets a test act
    // while an op is mid-await (timers stay unfired).
    inject(obj) { sockets[0].onmessage({ data: JSON.stringify(obj) }); return env.flushMicro(2); },
    flushMicro(n) { const one = () => new Promise((r) => setImmediate(() => setImmediate(r))); return (async () => { for (let i = 0; i < (n || 25); i++) await one(); })(); },
    approve(id) { return env.sendRuntime({ cmd: "approve_pending", args: id }); },
    pending() { return env.sendRuntime({ cmd: "pending_list" }); },
    // Pump: alternate microtask progress and fake-time advance, until done().
    async settle(done, maxSteps) {
      for (let i = 0; i < (maxSteps || 2000); i++) {
        if (done()) return true;
        await env.flushMicro(8);
        if (done()) return true;
        await env.advance(500);
      }
      return done();
    },
  };
  // Boot: ensureBoot() runs at load; the SW connects its socket (mode sw-socket: no chrome.offscreen here).
  await env.advance(5);
  for (let i = 0; i < 10 && !env.frames().some((f) => f.t === "hello"); i++) await env.step();
  return env;
}

let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

(async () => {

// ---------- harness sanity (these PASS pre-fix: the v0.9.104 inline path) ----------
await t("boot: sw-socket connects, hello + attach re-announce land", async () => {
  const env = await makeEnv();
  const fr = env.frames();
  assert.ok(fr.some((f) => f.t === "hello" && f.mode === "sw-socket"), "hello");
  assert.ok(fr.some((f) => f.t === "attach" && f.tabId === 7), "attached tab re-announced");
});

await t("baseline: inline (ungated) type op DOES stop on op_cancel mid-type", async () => {
  const env = await makeEnv({ gate: { mode: "ask", allowlist: ["https://e.com"] } });
  await env.runFrame({ id: "T1", op: "type_in", args: { selector: "#a", text: "x".repeat(80) } });
  await env.advance(1500);                       // a chunk typed already
  const mid = (env.page.typedBySel["#a"] || "").length;
  assert.ok(mid > 0 && mid < 80, "typing in flight (" + mid + "/80)");
  await env.cancel("T1");
  const ok = await env.settle(() => env.resultFor("T1").length > 0);
  assert.ok(ok, "result frame arrives");
  const r = env.resultFor("T1")[0];
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.cancelled, true, "cancelled reported");
  assert.ok(r.data.chars > 0 && r.data.chars < 80, "partial chars " + r.data.chars);
  assert.strictEqual((env.page.typedBySel["#a"] || "").length, r.data.chars, "page got exactly what was reported");
});

// ---------- C1: approved ops must be cancellable + queued cards die with the client ----------
await t("C1a: gate-APPROVED type op honors op_cancel (rid bound on replay)", async () => {
  const env = await makeEnv();   // ask mode, e.com NOT allowlisted -> type_in queues
  await env.runFrame({ id: "T2", op: "type_in", args: { selector: "#a", text: "x".repeat(80) } });
  assert.ok(env.frames().some((f) => f.t === "pending" && String(f.id) === "T2"), "approval card queued");
  await env.approve("T2");
  await env.advance(1500);
  const mid = (env.page.typedBySel["#a"] || "").length;
  assert.ok(mid > 0 && mid < 80, "approved op typing in flight (" + mid + "/80)");
  await env.cancel("T2");
  const ok = await env.settle(() => env.resultFor("T2").length > 0);
  assert.ok(ok, "result frame arrives after cancel");
  const r = env.resultFor("T2")[0];
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.cancelled, true, "pre-fix: approved ops ignore op_cancel -> no cancelled flag");
  assert.ok(r.data.chars > 0 && r.data.chars < 80, "partial chars (pre-fix: all 80 land)");
});

await t("C1b: op_cancel while the approval card is up drops the card and fails the waiter", async () => {
  const env = await makeEnv();
  await env.runFrame({ id: "T3", op: "type_in", args: { selector: "#a", text: "hello there this is a long text" } });
  assert.ok(env.frames().some((f) => f.t === "pending" && String(f.id) === "T3"), "card queued");
  await env.inject({ t: "op_cancel", id: "T3" });   // CLI deadline/died -> bridge sends op_cancel (no timer pump)
  const pl = await env.pending();
  assert.strictEqual(pl.pending.length, 0, "pre-fix: the card SURVIVES op_cancel and runs later for a dead client");
  await env.settle(() => env.resultFor("T3").length > 0, 8);   // must fail PROMPTLY, not at the 60 s approval_timeout
  const rs = env.resultFor("T3");
  assert.ok(rs.length === 1, "pre-fix: no result frame ever lands for the dead client");
  const r = rs[0];
  assert.strictEqual(r.ok, false, "failed");
  assert.ok(/client_gone/i.test(String(r.error)), "error names the vanished client, got: " + r.error);
  assert.strictEqual(env.page.keyEvents, 0, "zero keystrokes for the dead client");
});

// ---------- C2: cancel decisions are rid-exact under same-tab concurrency ----------
await t("C2a: a concurrent op finishing does NOT blind the typing op's cancel", async () => {
  const env = await makeEnv({ gate: { mode: "ask", allowlist: ["https://e.com"] } });
  await env.runFrame({ id: "TA", op: "type_in", args: { selector: "#a", text: "x".repeat(160) } });
  await env.advance(800);
  await env.runFrame({ id: "TB", op: "press", args: { key: "Tab" } });   // same-tab op: pre-fix clobbers swRidByTab then deletes it
  await env.settle(() => env.resultFor("TB").length > 0);
  await env.inject({ t: "op_cancel", id: "TA" });                        // cancel arrives mid-type (no timer pump)
  const ok = await env.settle(() => env.resultFor("TA").length > 0);
  assert.ok(ok, "TA result arrives");
  const r = env.resultFor("TA")[0];
  assert.strictEqual(r.data.cancelled, true, "pre-fix: TB's completion removed the tab's rid entry -> TA uncancellable");
  assert.ok(r.data.chars < 160, "TA stopped partial (" + r.data.chars + ")");
});

await t("C2b: cancelling the SECOND op must NOT kill the first op's typist", async () => {
  const env = await makeEnv({ gate: { mode: "ask", allowlist: ["https://e.com"] } });
  await env.runFrame({ id: "TA", op: "type_in", args: { selector: "#a", text: "x".repeat(120) } });
  await env.advance(1000);
  await env.runFrame({ id: "TB", op: "click_and_verify", args: { selector: "#a" } }, true);  // inject (no timer pump)
  await env.flushMicro(60);                      // TB now mid-await (its 60ms settle timer has NOT fired)
  assert.strictEqual(env.resultFor("TB").length, 0, "TB still in flight when we cancel it");
  await env.inject({ t: "op_cancel", id: "TB" }); // cancel the SECOND op only
  await env.settle(() => env.resultFor("TA").length > 0 && env.resultFor("TB").length > 0, 4000);
  const ra = env.resultFor("TA")[0], rb = env.resultFor("TB")[0];
  assert.ok(ra && rb, "both results arrive");
  assert.ok(!ra.data || ra.data.cancelled !== true, "pre-fix: TB's rid replaced TA's in the single tab slot -> op_cancel(TB) killed TA's typist");
  assert.ok((env.page.typedBySel["#a"] || "").length === 120, "all 120 chars land (got " + (env.page.typedBySel["#a"] || "").length + ")");
});

// ---------- C3: banner stays alive during a long type ----------
await t("C3: long type re-arms the page banner (more than one banner eval per op)", async () => {
  const env = await makeEnv({ gate: { mode: "ask", allowlist: ["https://e.com"] } });
  await env.runFrame({ id: "TC", op: "type_in", args: { selector: "#a", text: "x".repeat(100) } });   // ~10 s at cadence
  await env.settle(() => env.resultFor("TC").length > 0, 4000);
  const bannerEvals = env.page.evals.filter((e) => e.includes("__hapi_banner")).length;
  assert.ok(bannerEvals >= 3, "pre-fix: exactly 1 banner inject for the whole op — the pill vanished at 6 s of a 10 s type (got " + bannerEvals + ")");
});

// ---------- C4: form_fill partial results are honest ----------
await t("C4: cancelled form_fill reports per-field partial counts, ALL remaining, top-level chars", async () => {
  const env = await makeEnv();   // gated -> exercise through the approval path too
  const fields = [{ selector: "#a", text: "hello" }, { selector: "#b", text: "brave" }, { selector: "#c", text: "world" }];
  await env.runFrame({ id: "TF", op: "form_fill", args: { fields } });
  await env.approve("TF");
  await env.advance(500);                        // field #a fully typed, into #b
  await env.inject({ t: "op_cancel", id: "TF" }); // mid-#b (no timer pump)
  const ok = await env.settle(() => env.resultFor("TF").length > 0, 1200);
  assert.ok(ok, "result arrives");
  const r = env.resultFor("TF")[0];
  assert.strictEqual(r.ok, true);
  const d = r.data;
  assert.strictEqual(d.filled, 1, "one field fully filled");
  const rows = Object.fromEntries(d.fields.map((f) => [f.selector, f]));
  assert.ok(rows["#b"].stopped, "#b reports a mid-field stop (pre-fix: no stop flag at all)");
  assert.ok(rows["#b"].chars > 0 && rows["#b"].chars < 5, "#b chars is the REAL count typed (pre-fix: always text.length)");
  assert.strictEqual(rows["#b"].chars, (env.page.typedBySel["#b"] || "").length, "reported == landed for #b");
  assert.ok(rows["#c"], "#c row present");
  assert.deepStrictEqual(d.remaining, ["#b", "#c"], "remaining lists ALL untouched fields (pre-fix: only the next one)");
  assert.strictEqual(d.cancelled, true, "top-level cancelled");
  assert.strictEqual(typeof d.chars, "number", "top-level chars int for hapi_cli typed_so_far (pre-fix: absent)");
  assert.strictEqual(d.chars, 5 + rows["#b"].chars, "chars = total landed");
});

// ---------- C6 (comment-card extra): heal must NOT replay a typing loop ----------
await t("C6: mid-type session death surfaces the error instead of replaying the loop (no duplicated prefix)", async () => {
  const env = await makeEnv({ gate: { mode: "ask", allowlist: ["https://e.com"] } });   // allowlisted origin -> inline (ungated) typing, like the baseline
  env.page.dieAfter = 22;   // one-shot fuse: the 22nd key event (~char 8 of the first attempt) kills the session
  await env.runFrame({ id: "TD", op: "type_in", args: { selector: "#a", text: "y".repeat(60), clear: false } });   // no-clear typing (the duplicated-prefix case)
  const ok = await env.settle(() => env.resultFor("TD").length > 0, 1200);
  assert.ok(ok, "result arrives");
  const r = env.resultFor("TD")[0];
  const typed = (env.page.typedBySel["#a"] || "").length;
  assert.strictEqual(r.ok, false, "pre-fix: runWithHeal re-attached and re-ran the WHOLE op callback — the replay SUCCEEDED and silently double-typed");
  assert.ok(/not attached/i.test(String(r.error)), "the transport death surfaces honestly, got: " + r.error);
  assert.ok(typed <= 20, "pre-fix: replay typed AGAIN from char 0 -> duplicated prefix (" + typed + " chars landed for a 60-char op whose session died at ~char 11 — first attempt only, no replay)");
});

console.log(`tests_typecancel.js: ${pass} passed${process.exitCode ? " (WITH FAILURES)" : ""}`);
})();
