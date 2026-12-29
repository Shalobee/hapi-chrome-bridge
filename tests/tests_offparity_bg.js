// tests_offparity_bg.js — v0.9.104 offscreen-mode parity: the SERVICE WORKER wiring.
// FAILS against pre-fix HEAD: no attachRegistry/detachRegistry split, resolveAttach/
// resolveDetach offscreen branches never touch SW state, boot(HAS_OFFSCREEN) mints no
// client_id and never hydrates sw.attached or restores swPaused, the exec path drops the
// run-frame owner, setPaused/journal mirrors die in the socket-less SW's swQueue, and the
// boot paused-banner re-arm read cfg.pausedTabs — which the v0.9.103 hapiPaused migration
// deletes on first boot (dead code ever since).
//
// Convention: same SOURCE-SHAPE contracts as tests_banner.js/tests_inputvis.js (background.js
// needs a full Chrome runtime to execute; pure slices live in their own modules).
// Point at another revision with: OFFPARITY_BG=/path/to/background.js node tests_offparity_bg.js
// Run: node tests/tests_offparity_bg.js
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const BG_PATH = process.env.OFFPARITY_BG || path.join(__dirname, "..", "extension", "background.js");
const BG = fs.readFileSync(BG_PATH, "utf8");
const EXT_DIR = path.dirname(BG_PATH);   // the vm harness importScripts()s the sibling slices from here

let pass = 0;
const ok = (name, fn) => { try { fn(); pass++; console.log("  ok  " + name); } catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } };

// ---- registry split: sw-socket path intact, offscreen branch gets the same bookkeeping ----
ok("attachRegistry/detachRegistry exist; swAttach/swDetach delegate with sendFrame=true", () => {
  assert.ok(/async function attachRegistry\(tabId, meta, agentHint, sendFrame\)/.test(BG), "attachRegistry(tabId, meta, agentHint, sendFrame)");
  assert.ok(/async function detachRegistry\(tabId, sendFrame\)/.test(BG), "detachRegistry(tabId, sendFrame)");
  assert.ok(/return await attachRegistry\(tabId, meta, agentHint, true\)/.test(BG), "swAttach = registry + frame (byte-semantics of sw-socket path)");
  assert.ok(/return await detachRegistry\(tabId, true\)/.test(BG), "swDetach = registry + frame");
  assert.ok(/if \(sendFrame\) swSend\(\{ t: "attach"/.test(BG) && /if \(sendFrame\) swSend\(\{ t: "detach"/.test(BG), "only the frame send is gated; every other step runs unconditionally");
});

ok("resolveAttach offscreen branch: mirror FIRST, wire attach carries resolved agent, unwind on wire failure", () => {
  const seg = BG.slice(BG.indexOf("async function resolveAttach"), BG.indexOf("async function resolveDetach"));
  assert.ok(/const ag = await attachRegistry\(tabId, meta, agentHint, false\);/.test(seg), "SW registry mirror runs in offscreen mode");
  assert.ok(seg.indexOf("attachRegistry") < seg.indexOf('sendToOffscreen("attach"'), "mirror before wire frame (agent resolved for the offscreen doc)");
  assert.ok(/sendToOffscreen\("attach", \{ tabId, meta, agent: ag \}\)/.test(seg), "agent rides the offscreen attach (bridge ownership parity)");
  assert.ok(/if \(!r\.ok\)[\s\S]*?delete sw\.attached\[tabId\];[\s\S]*?throw new Error\(r\.error\);/.test(seg), "wire failure unwinds the mirror — no phantom attach");
});

ok("resolveDetach offscreen branch: SW teardown runs after the wire detach (holds/CDP/paused cleanup parity)", () => {
  const seg = BG.slice(BG.indexOf("async function resolveDetach"), BG.indexOf("async function resolveStatus"));
  assert.ok(/return await detachRegistry\(tabId, false\);/.test(seg), "detachRegistry in offscreen branch");
  assert.ok(seg.indexOf('sendToOffscreen("detach"') < seg.indexOf("detachRegistry(tabId, false)"), "mirror cleanup after the wire ack");
});

// ---- boot(HAS_OFFSCREEN): identity BEFORE connect + mirror hydration + pause restore ----
ok("boot offscreen branch mints client_id before setConfig relay and passes it through", () => {
  const seg = BG.slice(BG.indexOf("if (HAS_OFFSCREEN) {", BG.indexOf("async function boot")), BG.indexOf("await ensureClientId", BG.indexOf("async function boot")) + 2000);
  assert.ok(/await ensureClientId\(\);/.test(seg), "identity minted at boot in offscreen mode");
  assert.ok(seg.indexOf("ensureClientId()") < seg.indexOf('sendToOffscreen("setConfig"'), "identity exists before the offscreen doc connects");
  assert.ok(/sendToOffscreen\("setConfig", \{ url: cfg\.url, token: cfg\.token \|\| "", client_id: sw\.clientId, label: sw\.clientLabel \}\)/.test(seg), "identity relayed to the socket owner");
});

ok("boot offscreen branch hydrates sw.attached + prunes gone tabs + re-heals groups", () => {
  const seg = BG.slice(BG.indexOf("async function boot"), BG.indexOf("// Run on EVERY service-worker wake"));
  assert.ok(/sw\.attached = savedOff;/.test(seg), "mirror hydrated on every SW wake (Take over guard needs it)");
  assert.ok(/savedOff[\s\S]{0,160}chrome\.tabs\.get\(Number\(tabId\)\)[\s\S]{0,80}delete savedOff\[tabId\]/.test(seg), "gone tabs pruned like the sw-socket branch");
  assert.ok(/hapiGroupAdd\(Number\(tid\), String\(\(savedOff\[tid\] \|\| \{\}\)\.agent \|\| ""\)\)/.test(seg), "group self-heal with the persisted owner hint");
});

ok("boot offscreen branch restores swPaused from hapiPaused + re-arms paused banners", () => {
  const seg = BG.slice(BG.indexOf("async function boot"), BG.indexOf("// Run on EVERY service-worker wake"));
  assert.ok(/pausedMapOff = \(await chrome\.storage\.local\.get\(\["hapiPaused"\]\)\)\.hapiPaused \|\| \{\}/.test(seg), "reads the v0.9.103 top-level key");
  assert.ok(/swPaused\.set\(Number\(tid\), true\)/.test(seg), "restore into the in-memory map (enforcement survives SW death)");
  assert.ok(/if \(swPaused\.has\(Number\(tid\)\)\) bannerArm\(Number\(tid\), "", true\)/.test(seg), "paused pill re-rendered after boot");
  assert.ok(/fresh\.pausedTabs[\s\S]{0,220}hapiPaused: pausedMapOff/.test(seg), "one-time migration from the old nested key too");
});

ok("boot sw-socket branch re-arm reads the RESTORED map, not cfg.pausedTabs (v0.9.103 dead-code fix)", () => {
  assert.ok(!/if \(\(cfg\.pausedTabs \|\| \{\}\)\[tid\]\) bannerArm/.test(BG), "cfg.pausedTabs was deleted by the migration above — that re-arm could never fire");
  const both = (BG.match(/if \(swPaused\.has\(Number\(tid\)\)\) bannerArm\(Number\(tid\), "", true\)/g) || []).length;
  assert.strictEqual(both, 2, "both boot branches re-arm from swPaused");
});

// ---- exec path: banner who + --no-banner parity; journal/pause mirrors reach the bridge ----
ok("offscreen exec path forwards owner (banner who), ALWAYS-ON banner (v0.9.112 R4) and rid (O2 cancel)", () => {
  assert.ok(/runInTab\(msg\.tabId, msg\.op, msg\.args \|\| \{\}, \{ who: String\(msg\.owner \|\| ""\), bannerOn: true, rid \}\)/.test(BG), "exec dispatch carries who + bannerOn:true + rid");
});

ok("bridgeSend routes SW→bridge frames via the offscreen doc when HAS_OFFSCREEN", () => {
  const seg = BG.slice(BG.indexOf("function bridgeSend(frame)"), BG.indexOf("function bridgeSend(frame)") + 400);
  assert.ok(/if \(HAS_OFFSCREEN\) \{ sendToOffscreen\("send", \{ frame \}\)/.test(seg), "offscreen: relay cmd (the SW has no socket)");
  assert.ok(/return swSend\(frame\);/.test(seg), "sw-socket: verbatim old path");
});

ok("journalOp mirror + setPaused frame ride bridgeSend (offscreen status stays honest)", () => {
  assert.ok(/bridgeSend\(\{ t: "op_event"/.test(BG), "op journal mirrors in offscreen mode too");
  assert.ok(/bridgeSend\(\{ t: "tab_paused"/.test(BG), "takeover state reaches the bridge");
  assert.ok(!/swSend\(\{ t: "op_event"/.test(BG) && !/swSend\(\{ t: "tab_paused"/.test(BG), "no direct-swSend leftovers for these two");
});

ok("swQueue is capped (offscreen SWs never open a socket — no unbounded dead-letter growth)", () => {
  assert.ok(/SW_QUEUE_CAP = 200/.test(BG), "cap constant");
  assert.ok(/swQueue\.length > SW_QUEUE_CAP\) swQueue\.shift\(\)/.test(BG), "drop oldest beyond cap");
});

ok("protected: Take over guard still requires the attach registry (the mirror is what satisfies it in offscreen mode)", () => {
  assert.ok(/async function handleTakeoverAction[\s\S]{0,1600}if \(!sw\.attached\[tid\]\) return;/.test(BG), "pause ignored for unattached tabs — unchanged contract");
  assert.ok(/const perr = pausedError\(tabId\);\s*\n\s*if \(perr\) throw perr;/.test(BG), "runInTab pause belt intact");
});

// =====================================================================================
// v0.9.106 (A2): BEHAVIORAL vm-sandbox pins — the OFFSCREEN-MODE service worker.
// The source-shape pins above prove the words are spelled right; these actually load
// background.js (with its importScripts'd slices) in a vm with a fake Chrome runtime,
// OFFSCREEN MODE armed (chrome.offscreen.getDocuments present -> HAS_OFFSCREEN=true, so
// the SW owns no socket and every bridge frame rides sendToOffscreen), a fake debugger +
// page model and a fake clock — same harness discipline as tests_typecancel.js.
// Point at another revision with: OFFPARITY_BG=/path/to/background.js node tests_offparity_bg.js
// =====================================================================================
const vm = require("vm");

async function makeBgEnv(opts) {
  opts = opts || {};
  // ---- fake clock (microtask-only steps vs windowed timer advance — typecancel lessons) ----
  let clock = 1780000000000;
  const timers = new Map();
  let nextTimer = 1;
  const sched = {
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { at: clock + Math.max(0, Number(ms) || 0), fn }); return id; },
    setInterval: (fn) => { const id = nextTimer++; timers.set(id, { at: clock + Math.max(0, Number(fn && fn._ms) || 20000), fn, repeat: true }); return id; },
    clearTimeout: (id) => { timers.delete(id); }, clearInterval: (id) => { timers.delete(id); },
    now: () => clock, bump: (ms) => { clock += ms; },
    step(limit) {   // fire the EARLIEST due timer only (typing loops chain timers; an unbounded drain lies)
      let due = null;
      for (const [id, t] of timers) if ((limit === undefined || t.at <= limit) && (!due || t.at < due.at)) due = { id, t };
      if (!due) return false;
      clock = Math.max(clock, due.t.at);
      if (!due.t.repeat) timers.delete(due.id);
      else due.t.at = clock + 20000;
      try { due.t.fn(); } catch (_) {}
      return true;
    },
    flush: () => new Promise((r) => setImmediate(() => setImmediate(r))),
  };
  // ---- minimal page model: focus + keystrokes land, banner evals accepted ----
  const page = { focused: null, keyEvents: 0, evals: [], typedBySel: {}, mouse: 0, lastMeasuredSel: null,
    resolve(expr) {
      page.evals.push(expr);
      if (expr.includes("__hapi_banner")) return true;
      if (expr.includes("elementFromPoint")) return null;
      const m = expr.match(/querySelector\("([^"]+)"\)/);
      const s = m ? m[1] : null;
      if (expr.includes("getBoundingClientRect")) return { x: 10, y: 10 };
      if (expr.includes("document.activeElement === el")) return { focused: page.focused === s, activeEl: page.focused || "none", hasFocus: true };
      if (expr.includes('const el = document.querySelector') && !expr.includes("activeElement")) {
        page.lastMeasuredSel = s;
        if (expr.includes(".focus()")) page.focused = s;
        return true;
      }
      if (expr.includes('"value" in el')) return { found: true, tag: "input", activeEl: page.focused || "none", hasFocus: true, focused: page.focused === s, value: page.typedBySel[s] || "" };
      return null;
    } };
  const tabId = 7;
  const attachedSeed = Object.assign({ "7": { title: "T", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } }, opts.attached || {});
  const local = {
    hapi: {
      url: opts.offscreenUrl === "" ? "" : "ws://bridge.test", token: "t0", clientId: "aaaabbbbcccc",
      tabMode: "shared",
      attached: attachedSeed,
      gate: Object.assign({ mode: "ask", allowlist: ["https://e.com"] }, opts.gate || {}),
    },
  };
  // The offscreen doc keeps its OWN registry in storage.session — a real browser session
  // persists it across SW wakes, so seed it to match (assertAttached consults the DOC).
  const session = { attached: Object.assign({}, attachedSeed) };
  if (opts.sessionAttached !== undefined) session.attached = opts.sessionAttached;
  if (opts.paused) local.hapiPaused = opts.paused;
  const runtimeMsgs = [];   // every chrome.runtime.sendMessage, from EITHER context
  const dbgSessions = new Set();
  let swListener = null;    // background.js onMessage
  let offListener = null;   // offscreen.js onMessage (peer context)
  const offSockets = [];    // WebSockets the offscreen doc opened
  const pick = (obj, keys) => { const out = {}; for (const k of [].concat(keys)) if (k in obj) out[k] = JSON.parse(JSON.stringify(obj[k])); return out; };
  // ---- cross-context delivery: SW sendMessage -> offscreen doc (+ no-op panel);
  //      doc sendMessage -> SW; test sendRuntime -> SW listener only (exec relay probe).
  //      First sendResponse wins, like real Chrome. A listener that never answers gets
  //      the cb after a bounded pump ("no response from offscreen"). ----
  function deliver(listener, msg, senderUrl, cb) {
    let done = false;
    try { listener(msg, { url: senderUrl }, (r) => { if (!done) { done = true; if (cb) cb(r); } }); }
    catch (_) { done = true; }
    return () => done;
  }
  function pumpUnanswered(delivered) {
    (async () => { for (let i = 0; i < 30 && !delivered(); i++) await new Promise((r) => setImmediate(r)); })();
  }
  const chrome = {
    offscreen: {   // <-- arms HAS_OFFSCREEN mode
      getDocuments: async () => [{ url: "chrome-extension://test/offscreen.html" }],
      createDocument: async () => {},
    },
    storage: {
      local: { get: async (keys) => pick(local, keys), set: async (obj) => { for (const [k, v] of Object.entries(obj)) local[k] = JSON.parse(JSON.stringify(v)); } },
      session: { get: async (keys) => pick(session, keys), set: async (obj) => { for (const [k, v] of Object.entries(obj)) session[k] = JSON.parse(JSON.stringify(v)); } },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => { if (opts.goneTabs && opts.goneTabs.includes(Number(id))) throw new Error("No tab with id: " + id); return { id, windowId: 1, groupId: -1, url: "https://e.com/p" }; },
      query: async () => [{ id: tabId, windowId: 1, groupId: -1 }],
      create: async (c) => ({ id: 8, url: c.url }), group: async () => 42, ungroupTab: () => {},
      update: async (id) => ({ id }), captureVisibleTab: async () => "data:,x",
      onRemoved: { addListener: () => {} }, onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {} },
    },
    tabGroups: { query: async () => [], get: async () => { throw new Error("no group"); }, update: async () => {} },
    windows: { get: async (id) => ({ id, focused: true }), getLastFocused: async () => ({ id: 1 }), update: async (id) => ({ id }) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => "n1" },
    runtime: {
      getManifest: () => ({ version: "0.0.0-test" }),
      sendMessage: (msg, cb) => {
        runtimeMsgs.push(msg);
        queueMicrotask(() => {
          const d = offListener ? deliver(offListener, msg, "chrome-extension://test/service-worker.js", cb) : () => true;
          if (!d()) pumpUnanswered(d);   // doc may answer async; if it never does, cb still fires
        });
        return Promise.resolve().then(() => ({}));
      },
      onMessage: { addListener: (fn) => { swListener = fn; } },
      onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    scripting: { executeScript: async () => { throw new Error("unsupported under test"); } },
    debugger: {
      attach: async (t) => { if (dbgSessions.has(t.tabId)) throw new Error("Another debugger is already attached"); dbgSessions.add(t.tabId); },
      detach: (t, cb) => { dbgSessions.delete(t.tabId); if (cb) cb(); },
      sendCommand: (t, method, params, cb) => {
        chrome.runtime.lastError = undefined;
        if (!dbgSessions.has(t.tabId)) { chrome.runtime.lastError = { message: "Debugger is not attached" }; return cb(); }
        if (method === "Runtime.evaluate") {
          const v = page.resolve(String((params || {}).expression || ""));
          if (typeof v === "string" && v.startsWith("selector not found")) return cb({ exceptionDetails: { text: v } });
          return cb({ result: { value: v } });
        }
        if (method === "Input.dispatchMouseEvent") {
          page.mouse++;
          if ((params || {}).type === "mousePressed" && page.lastMeasuredSel) page.focused = page.lastMeasuredSel;
          return cb({});
        }
        if (method === "Input.dispatchKeyEvent") {
          page.keyEvents++;
          const p = params || {};
          if (p.type === "keyDown" && typeof p.text === "string" && p.text.length === 1 && page.focused)
            page.typedBySel[page.focused] = (page.typedBySel[page.focused] || "") + p.text;
          return cb({});
        }
        return cb({});
      },
      onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} },
    },
  };
  // ---- the REAL offscreen.js, in its own vm context, sharing storage + the fake bridge wire ----
  class WS {
    constructor(url) {
      this.url = url; this.frames = []; this.readyState = WS.OPEN;
      this.sent = () => this.frames.map((d) => JSON.parse(d));
      offSockets.push(this);
      queueMicrotask(() => { if (this.onopen) this.onopen(); });
    }
    send(d) { this.frames.push(String(d)); }
    close() { this.readyState = WS.CLOSED; }
  }
  WS.OPEN = 1; WS.CONNECTING = 0; WS.CLOSED = 3;
  const docChrome = Object.assign({}, chrome, {
    runtime: Object.assign({}, chrome.runtime, {
      sendMessage: (msg, cb) => {
        runtimeMsgs.push(msg);
        queueMicrotask(() => {
          const d = swListener ? deliver(swListener, msg, "chrome-extension://test/offscreen.html", cb) : () => true;
          if (!d()) pumpUnanswered(d);
        });
        return Promise.resolve().then(() => ({}));
      },
      onMessage: { addListener: (fn) => { offListener = fn; } },
    }),
  });
  const RealDate = Date;
  function FakeDate(...a) { return a.length ? new RealDate(...a) : new RealDate(sched.now()); }
  FakeDate.now = () => sched.now();
  const sandbox = {
    chrome, console,
    crypto: { getRandomValues: (b) => { for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0; return b; } },
    navigator: { userAgent: "node-harness-offparity", platform: "test" },
    self: { addEventListener: () => {} },
    setTimeout: sched.setTimeout, setInterval: sched.setInterval, clearTimeout: sched.clearTimeout, clearInterval: sched.clearInterval,
    queueMicrotask, Date: FakeDate, Math, JSON, URL, WebSocket: undefined,   // the offscreen-mode SW opens NO socket
    importScripts(n) { vm.runInContext(fs.readFileSync(path.join(EXT_DIR, n), "utf8"), sandbox, { filename: n }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(BG, sandbox, { filename: "background.js" });
  const offSandbox = {
    chrome: docChrome, WebSocket: WS, console,
    setTimeout: sched.setTimeout, clearTimeout: sched.clearTimeout, setInterval: sched.setInterval, clearInterval: sched.clearInterval,
    JSON, Object, Array, Number, String, Promise, Error, RegExp, Math, Date: FakeDate, URL, queueMicrotask,
  };
  vm.createContext(offSandbox);
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, "offscreen.js"), "utf8"), offSandbox, { filename: "offscreen.js" });
  const env = {
    local, session, page, runtimeMsgs, chrome, offSockets,
    step: () => env.flushMicro(6),
    async advance(ms) { const lim = sched.now() + ms; let n = 0; while (sched.now() < lim && n < 40000) { if (!sched.step(lim)) sched.bump(25); n++; await sched.flush(); } },
    flushMicro(n) { const one = () => new Promise((r) => setImmediate(() => setImmediate(r))); return (async () => { for (let i = 0; i < (n || 25); i++) await one(); })(); },
    async settle(done, maxSteps) { for (let i = 0; i < (maxSteps || 2000); i++) { if (done()) return true; await env.flushMicro(8); if (done()) return true; await env.advance(500); } return done(); },
    sendersOf(cmd) { return runtimeMsgs.filter((m) => m.cmd === cmd); },
    // frames the DOC sent over the bridge socket (journal mirror, attach/detach, results...)
    offFrames() { return offSockets.length ? offSockets[offSockets.length - 1].sent() : []; },
    // inject a bridge frame into the doc's socket
    wsIn(obj) { const ws = offSockets[offSockets.length - 1]; if (!ws || !ws.onmessage) return Promise.resolve(false); ws.onmessage({ data: JSON.stringify(obj) }); return env.flushMicro(4).then(() => true); },
    // dispatch a runtime message to the SW router directly (panel/offscreen-cmd probe)
    sendRuntime(msg) {
      let resp = null;
      swListener(msg, { url: "chrome-extension://test/offscreen.html" }, (r) => { if (resp === null) resp = r; });
      return { resp: () => resp, flush: async (n) => { for (let i = 0; i < (n || 8); i++) { await env.flushMicro(2); if (resp !== null) break; } return resp; } };
    },
  };
  // Boot settles when the doc has connected (its hello proves the setConfig relay landed)
  // and the SW hydration chain has had room to finish. O4 pins use noBootSettle to act while
  // boot() is STILL in flight (a cold SW woken by an incoming op).
  if (!opts.noBootSettle) {
    await env.advance(5);
    await env.settle(() => offSockets.some((s) => s.sent().some((f) => f.t === "hello")), 50);
    await env.flushMicro(20);
  }
  return env;
}

let bpass = 0;
async function bt(name, fn) {
  try { await fn(); bpass++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

(async () => {

// ---------- O1: sendToOffscreen must stamp target:"offscreen" (hijack fix contract) ----------
await bt("O1: every SW->offscreen relay carries target:'offscreen' (journal mirror probe)", async () => {
  // journalOp -> bridgeSend -> sendToOffscreen("send") is the cheapest observable relay.
  const env = await makeBgEnv();
  const h = env.sendRuntime({ cmd: "exec", id: "N1", op: "notify", args: { text: "x" } });
  await h.flush();
  assert.strictEqual(h.resp().ok, true, "notify exec answered");
  const relay = env.sendersOf("send")[0];
  assert.ok(relay, "journal mirror relayed to the offscreen doc (bridgeSend)");
  assert.strictEqual(relay.target, "offscreen", "the SW stamps its offscreen-targeted traffic (pre-fix: unstamped broadcast the panel could also hijack / the doc could not filter)");
});

// ---------- O2: the exec path must participate in the rid-scoped cancel scheme ----------
await bt("O2: run->exec typing op STOPS on the bridge op_cancel (full doc relay path)", async () => {
  // Full parity path: bridge `run` frame -> offscreen doc -> cmd exec (rid = run id) -> typing
  // loop polls opCancelled(ctx.rid) -> bridge op_cancel frame -> doc relays it to the SW ->
  // typist stops, partial honest result + op_cancel_ack ride the doc's socket.
  // Pre-fix: the doc dropped op_cancel (only reannounce/run handled) AND the exec case never
  // bound a rid AND the SW router had no op_cancel case -> zombie typist, 80/80, no cancelled.
  const env = await makeBgEnv();   // ask mode + e.com allowlisted -> inline (ungated) typing
  env.wsIn({ t: "run", id: "E1", tabId: 7, op: "type_in", args: { selector: "#a", text: "x".repeat(80) } });
  const started = await env.settle(() => (env.page.typedBySel["#a"] || "").length > 0, 200);
  assert.ok(started, "typing started via the exec path");
  await env.advance(1500);
  const mid = (env.page.typedBySel["#a"] || "").length;
  assert.ok(mid > 0 && mid < 80, "typing in flight via the exec path (" + mid + "/80)");
  await env.wsIn({ t: "op_cancel", id: "E1" });   // the bridge asks to stop (CLI gave up)
  const ok = await env.settle(() => env.offFrames().some((f) => f.t === "result" && String(f.id) === "E1"), 600);
  assert.ok(ok, "result frame arrives on the doc socket after cancel");
  const r = env.offFrames().find((f) => f.t === "result" && String(f.id) === "E1");
  assert.strictEqual(r.ok, true, "partial success reported");
  assert.strictEqual(r.data.cancelled, true, "pre-fix: no rid bound + no op_cancel case -> cancelled never reported");
  assert.ok(r.data.chars > 0 && r.data.chars < 80, "stopped partial (" + r.data.chars + ")");
  assert.strictEqual((env.page.typedBySel["#a"] || "").length, r.data.chars, "page got exactly what was reported");
  assert.ok(env.offFrames().some((f) => f.t === "op_cancel_ack" && String(f.id) === "E1"), "op_cancel_ack on the wire (sw-socket parity)");
});

// ---------- O3: exec navigate must honor the v0.9.103 destination-origin + scheme guard ----------
await bt("O3: exec navigate to a javascript: URL is REFUSED (bad_scheme), pre-fix it ran", async () => {
  const env = await makeBgEnv();
  const h = env.sendRuntime({ cmd: "exec", id: "V1", tabId: 7, op: "navigate", args: { url: "javascript:alert(1)" } });
  await h.flush();
  const r = h.resp();
  assert.strictEqual(r.ok, false, "pre-fix: gated on the tab's allowlisted CURRENT origin -> javascript: ran via Page.navigate");
  assert.strictEqual(r.code, "bad_scheme", "scheme refusal, got: " + r.error);
  assert.strictEqual(env.page.keyEvents, 0, "nothing ran");
});
await bt("O3: exec navigate OFF the allowlisted origin gates on the DESTINATION (refused in ask mode)", async () => {
  // Tab sits on allowlisted e.com; destination evil.com is NOT allowlisted. Pre-fix the gate
  // decision used the tab's current origin -> allowlisted -> ran straight to evil.com.
  const env = await makeBgEnv();
  const h = env.sendRuntime({ cmd: "exec", id: "V2", tabId: 7, op: "navigate", args: { url: "https://evil.com/x" } });
  await h.flush();
  const r = h.resp();
  assert.strictEqual(r.ok, false, "pre-fix: destination origin ignored -> off-allowlist navigate RAN ungated");
  assert.ok(/gate is armed/.test(String(r.error)), "offscreen-mode gate fail-fast (two-phase unavailable), got: " + r.error);
});
await bt("O3 sanity: exec navigate to an allowlisted destination still runs", async () => {
  const env = await makeBgEnv();
  const h = env.sendRuntime({ cmd: "exec", id: "V3", tabId: 7, op: "navigate", args: { url: "https://e.com/next" } });
  await h.flush();
  assert.strictEqual(h.resp().ok, true, "allowlisted destination unaffected by the guard");
});

// ---- O4: an op that WAKES the SW must not outrun boot() hydration ----
await bt("O4a: exec on a cold wake decides AFTER boot hydrates (allowlisted origin recognized)", async () => {
  // Fresh wake with ask-mode gate. Pre-fix case "exec" computed the decision origin
  // synchronously from an EMPTY sw.attached (boot still in flight) -> an allowlisted tab
  // looked unattachable/ungated -> wrong gate decision. Post-fix: await the in-flight boot
  // promise first -> hydrated registry -> allowlisted click runs.
  const env = await makeBgEnv({ noBootSettle: true });
  const h = env.sendRuntime({ cmd: "exec", id: "P0", tabId: 7, op: "click", args: { selector: "#a" } });
  const okAns = await env.settle(() => h.resp() !== null, 100);
  assert.ok(okAns, "exec answered");
  const r = h.resp();
  assert.strictEqual(r.ok, true, "pre-fix: empty registry at decision time -> " + r.error);
  assert.ok(env.page.mouse > 0, "click actually ran");
});
await bt("O4b: exec arriving during a cold SW wake is refused for a PAUSED tab (pause hydration first)", async () => {
  // Storage says tab 7 was taken over (hapiPaused); boot() is still in flight when the exec
  // arrives. Pre-fix swPaused was empty at the paused check (AND ensureBoot's booted-flag
  // was already true from the top-level call, so awaiting it was a no-op) -> the human's
  // Take over was ignored for the wake-op.
  const env = await makeBgEnv({ noBootSettle: true, paused: { "7": true }, gate: { mode: "auto" } });
  const h = env.sendRuntime({ cmd: "exec", id: "P1", tabId: 7, op: "click", args: { selector: "#a" } });
  const okAns = await env.settle(() => h.resp() !== null, 100);
  assert.ok(okAns, "exec answered (not hung behind boot)");
  const r = h.resp();
  assert.strictEqual(r.ok, false, "pre-fix: paused check saw an empty swPaused -> op RAN on a human-held tab");
  assert.strictEqual(r.code, "tab_paused", "pause hydration completes BEFORE the op decides, got: " + r.error);
  assert.strictEqual(env.page.mouse, 0, "zero trusted clicks for a paused tab");
});

// ---- O5c: boot's attach-registry prune must propagate to the offscreen doc (SW = source) ----
await bt("O5c: boot prunes a GONE tab from storage.local AND pushes the authoritative set to the doc", async () => {
  // Split-brain: the doc keeps storage.session.attached, the SW hydrates storage.local
  // hapi.attached. Boot prunes gone tabs SW-side; pre-fix the doc never heard, so every
  // reconnect/reannounce kept re-attaching a dead tab and assertAttached kept answering for it.
  const env = await makeBgEnv({ attached: { "99": { title: "Gone", url: "https://g.com", origin: "https://g.com" } }, goneTabs: [99] });
  const sync = env.sendersOf("syncAttached")[0];
  assert.ok(sync, "boot pushed a syncAttached replaceAll frame (pre-fix: none — doc cache stayed stale)");
  assert.ok(sync.args.attached["7"], "live tab rides the authoritative set");
  assert.ok(!("99" in sync.args.attached), "the GONE tab was pruned before the push");
  assert.ok(!("99" in env.session.attached), "the doc cache adopted the pruned set (session storage rebuilt)");
  assert.ok(env.session.attached["7"], "and keeps the live tab");
});

console.log(`tests_offparity_bg.js: ${pass + bpass} passed${process.exitCode ? " (WITH FAILURES)" : ""}`);
})();
