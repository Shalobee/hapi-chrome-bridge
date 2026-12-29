// tests_group_churn.js — v0.9.107 defect D3: group-churn race (rapid detach -> re-attach
// silently un-attaches the tab). RED-FIRST behavioral suite per D3_PLAN.md.
//
// Loads the REAL background.js (GROUPCHURN_BG env override) — and in offscreen mode the
// REAL offscreen.js too — in vm sandboxes with a fake Chrome built to the spec:
//   * REAL tab/group maps; a group auto-deletes when its last tab leaves; gids NEVER
//     reuse; a move into an existing group also auto-deletes the emptied source group.
//   * tabGroups.get THROWS on string gids (real Chrome).
//   * NO tabs.ungroupTab (stripped build); tabGroups.update({tabIds}) throws the REAL
//     Chrome 155/156 message -> every detach lands in the 'Detached' exit group.
//     v0.9.108 (t_3417f79b): opts.ungroupApi adds the REAL tabs.ungroup(tabIds)
//     (Chrome 88+; gid -1, empty-group auto-delete, echo BEFORE promise-resolve).
//     The default fake stays ungroup-less — R14 pins the legacy 'Detached' fallback.
//   * tabs.group emits tabs.onUpdated({groupId}) BEFORE its promise resolves (Path A:
//     fresh-gid event beats recordOurGroup + title), gated moves model slow IPC hops.
//   * hold()/release()/fireOne() defer event delivery; gate(api,'before'|'after') +
//     rejectNext(api) control API timing; gateStorageSetWhere(pred) stalls one storage
//     write; userMove()/userGroup()/fire() inject user actions and stale events.
//
// RED cases (MUST fail at pre-fix 014d9cd; if one passes, the FAKE is wrong):
//   R1 fresh-gid event before our record  R2 late 'Detached' event after re-attach
//   R3 late 'Detached' in the attach gap  R4 churn x3 both modes
//   R5 late own-group event after detach -> FALSE ATTACH
//   R6 detach group-move lands after re-attach (yank)
//   R7 title mirror resurrects a detached tab
//   R8 untitled 'Detached' group adopted as ours (poison)
//   R9/R10 cold wake vs boot heals (real drag-out ignored / detach undone)
//   T1 hung predecessor: queued op completes after the 5s txn cap
//   R11 reconcile yanks a tab attached after its snapshot
//   R12 un-awaited recordAgentGid write clobbers post-detach storage
//   R13 ungroup-capable build: detach -> live gid -1, NO 'Detached' pill ever (v0.9.108)
//   R15 reconcile ungroups a stray tab — no 'Detached' spawn on ungroup-capable builds
// GREEN guards (consent invariants; MUST pass pre AND post fix — no time windows):
//   K1 drag-out detaches  K2 drag-out 0ms after attach (no grace window allowed)
//   K3 drag-in attaches   K4 immediate drag-back-out detaches 0ms
//   K5 user groups never adopted (blue "Work", red "Hermes")
//   R14 ungroup-LESS build still falls back to 'Detached' (green at base AND post fix)
//
// Run: node tests/tests_group_churn.js
// Pre-fix proof: GROUPCHURN_BG=/path/to/pre-fix/extension/background.js node tests_group_churn.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const BG_PATH = process.env.GROUPCHURN_BG || path.join(__dirname, "..", "extension", "background.js");
const BG = fs.readFileSync(BG_PATH, "utf8");
const EXT_DIR = path.dirname(BG_PATH);

// ------------------------------------------------------------------ fake clock
function makeScheduler() {
  let clock = 1780000000000;
  const timers = new Map();
  let nextId = 1;
  const sched = {
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { at: clock + Math.max(0, Number(ms) || 0), fn }); return id; },
    setInterval: (fn) => { const id = nextId++; timers.set(id, { at: clock + Math.max(0, Number(fn && fn._ms) || 20000), fn, repeat: true }); return id; },
    clearTimeout: (id) => { timers.delete(id); }, clearInterval: (id) => { timers.delete(id); },
    now: () => clock, bump: (ms) => { clock += ms; },
    step(limit) {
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
  return sched;
}

// ------------------------------------------------------------------ fake Chrome
// Tab/group ground truth with real Chrome 155/156 semantics (see header).
function makeFakeChrome(sched, opts) {
  const tabs = new Map();       // id -> { id, windowId, groupId, url, title, active }
  const groups = new Map();     // gid -> { id, windowId, title, color }
  let nextGid = 100;
  const members = (gid) => [...tabs.values()].filter((t) => t.groupId === gid).map((t) => t.id);
  const prune = (gid) => { if (gid !== -1 && groups.has(gid) && members(gid).length === 0) groups.delete(gid); };

  const updListeners = [];
  let held = [];                // deferred onUpdated events
  const emitUpdated = (tabId, changeInfo) => {
    const payload = [tabId, Object.assign({}, changeInfo)];
    if (held.length >= 0 && emitUpdated._hold) held.push(payload);
    else for (const fn of updListeners) { try { fn(...payload); } catch (_) {} }
  };
  emitUpdated._hold = false;

  const gates = [];             // {api, when, calls:[{resolve}]} — while ARMED, every matching call queues
  const consumeGate = (api, only) => gates.find((x) => x.api === api && (!x.only || x.only === only)) || null;
  let callMarker = null;   // test-side per-call tag (gates with .only match ONLY calls carrying it)
  const rejects = new Map();    // api -> count
  const storageGates = [];      // {pred, open}
  const storageGetGates = [];   // {pred(keysWanted), calls:[resolve]} — stall storage.local.get reads
  const gateWait = (g) => new Promise((res) => g.calls.push(res));

  const local = {};             // storage.local ground truth (seeded by caller)
  const session = {};           // storage.session (offscreen doc cache)
  const pick = (obj, keys) => { const out = {}; for (const k of [].concat(keys)) if (k in obj) out[k] = JSON.parse(JSON.stringify(obj[k])); return out; };

  const moveTab = (t, gid) => { const old = t.groupId; t.groupId = gid; prune(old); };

  const fake = {
    tabs: {
      get: async (id) => {
        const g = consumeGate("tabs.get");
        if (g && g.when === "before") await gateWait(g);
        const t = tabs.get(Number(id));
        if (!t) throw new Error("No tab with id: " + id);
        const out = Object.assign({}, t);
        if (g && g.when === "after") await gateWait(g);
        return out;
      },
      query: async () => [...tabs.values()].map((t) => Object.assign({}, t)),
      create: async (c) => { const id = 90 + tabs.size + 1; const t = { id, windowId: 1, groupId: -1, url: c.url || "about:blank", title: "New", active: !!c.active }; tabs.set(id, t); return Object.assign({}, t); },
      remove: async (id) => { const t = tabs.get(Number(id)); if (!t) throw new Error("No tab with id: " + id); tabs.delete(t.id); prune(t.groupId); fake.tabs.onRemoved._fire(t.id); },
      update: async (id, ci) => { const t = tabs.get(Number(id)); if (!t) throw new Error("No tab with id: " + id); Object.assign(t, ci || {}); return Object.assign({}, t); },
      captureVisibleTab: async () => "data:,x",
      // REAL Chrome: every move (even re-entrant) fires tabs.onUpdated {groupId} —
      // emitted BEFORE the call resolves (Path A window is real, not harness bias).
      group: async (a) => {
        const g = consumeGate("tabs.group", callMarker);
        callMarker = null;
        if (g && g.when === "before") await gateWait(g);
        if (rejects.get("tabs.group") > 0) { rejects.set("tabs.group", rejects.get("tabs.group") - 1); throw new Error("No group with id: " + a.groupId); }
        if (a.groupId == null) {
          const gid = nextGid++;
          groups.set(gid, { id: gid, windowId: 1, title: "", color: "grey" });
          for (const id of a.tabIds) { const t = tabs.get(Number(id)); if (!t) throw new Error("No tab with id: " + id); moveTab(t, gid); emitUpdated(t.id, { groupId: gid }); }
          if (g && g.when === "after") await gateWait(g);
          return gid;
        }
        if (!groups.has(Number(a.groupId))) throw new Error("No group with id: " + a.groupId);
        const gid = Number(a.groupId);
        for (const id of a.tabIds) { const t = tabs.get(Number(id)); if (!t) throw new Error("No tab with id: " + id); moveTab(t, gid); emitUpdated(t.id, { groupId: gid }); }
        if (g && g.when === "after") await gateWait(g);
        return gid;
      },
      // Stripped on this build (Chrome 155 — boot diag proves it): intentionally ABSENT.
      ungroupTab: undefined,
      // v0.9.108 R13/R15: builds WITH the REAL chrome.tabs.ungroup(tabIds) (Chrome 88+).
      // Opt-in only (opts.ungroupApi) — the default fake stays ungroup-less so every
      // existing pin keeps exercising the legacy fallback chain (R14). Real semantics:
      // gid -> -1, emptied source group auto-deletes (prune), resolves with the array of
      // source gids, and the {groupId:-1} echo fires BEFORE the promise resolves
      // (mirror the tabs.group pattern above — else R13 silently skips the echo window).
      ungroup: opts.ungroupApi ? async (tabIds) => {
        const g = consumeGate("tabs.ungroup", callMarker);
        callMarker = null;
        if (g && g.when === "before") await gateWait(g);
        const out = [];
        for (const id of [].concat(tabIds)) {
          const t = tabs.get(Number(id));
          if (!t) throw new Error("No tab with id: " + id);
          if (t.groupId !== -1) { out.push(t.groupId); moveTab(t, -1); emitUpdated(t.id, { groupId: -1 }); }
        }
        if (g && g.when === "after") await gateWait(g);
        return out;
      } : undefined,
      onUpdated: { addListener: (fn) => updListeners.push(fn) },
      onRemoved: { addListener: (fn) => fake.tabs.onRemoved._ls.push(fn), _ls: [], _fire: (id) => { for (const fn of fake.tabs.onRemoved._ls) { try { fn(id); } catch (_) {} } } },
      onCreated: { addListener: () => {} },
    },
    tabGroups: {
      get: async (gid) => {
        if (typeof gid !== "number") throw new Error("Invalid value for argument 1. Expected value must be of type integer.");   // REAL Chrome: string gids throw
        const g = consumeGate("tabGroups.get");
        if (g && g.when === "before") await gateWait(g);
        const grp = groups.get(Number(gid));
        if (!grp) throw new Error("No group with id: " + gid);
        const out = Object.assign({}, grp);   // REAL shape: NO .tabs property
        if (g && g.when === "after") await gateWait(g);
        return out;
      },
      query: async (q) => {
        const g = consumeGate("tabGroups.query");
        if (g && g.when === "before") await gateWait(g);
        let all = [...groups.values()].map((x) => Object.assign({}, x));
        if (q && q.title !== undefined) all = all.filter((x) => x.title === q.title);
        if (g && g.when === "after") await gateWait(g);
        return all;
      },
      update: async (gid, props) => {
        if (typeof gid !== "number") throw new Error("Invalid value for argument 1. Expected value must be of type integer.");
        if (props && "tabIds" in props) throw new Error("Invalid value for argument 2. Property 'tabIds': Unexpected property.");   // REAL Chrome 155/156 message
        const g = groups.get(Number(gid));
        if (!g) throw new Error("No group with id: " + gid);
        if (props.title !== undefined) g.title = props.title;
        if (props.color !== undefined) g.color = props.color;
      },
    },
    storage: {
      local: {
        get: async (keys) => {
          const want = Array.isArray(keys) ? keys : [keys];
          for (const gg of storageGetGates) if (gg.pred(want)) {
            // Hold this read; when released, disarm so only the FIRST matching read is stalled
            // (the test's own concurrent traffic must not wedge).
            await new Promise((res) => gg.calls.push(() => {
              const i = storageGetGates.indexOf(gg); if (i >= 0 && gg.firstOnly) storageGetGates.splice(i, 1);
              res();
            }));
            break;
          }
          return pick(local, keys);
        },
        set: async (obj) => {
          for (const sg of storageGates) if (sg.pred(obj, local)) { await gateWait(sg); break; }   // pred(newBlob, prevGroundTruth)
          for (const [k, v] of Object.entries(obj)) local[k] = JSON.parse(JSON.stringify(v));
        },
      },
      session: { get: async (keys) => pick(session, keys), set: async (obj) => { for (const [k, v] of Object.entries(obj)) session[k] = JSON.parse(JSON.stringify(v)); } },
      onChanged: { addListener: () => {} },
    },
    windows: { get: async (id) => ({ id, focused: true }), getLastFocused: async () => ({ id: 1 }), update: async (id) => ({ id }) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: () => {}, clear: () => {}, onAlarm: { addListener: () => {} } },
    notifications: { create: async () => "n1" },
    runtime: {
      getManifest: () => ({ version: "0.0.0-test" }),
      sendMessage: () => Promise.resolve().then(() => ({})),
      onMessage: { addListener: () => {} },
      onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} },
    },
    sidePanel: { open: async () => {} },
    scripting: { executeScript: async () => { throw new Error("unsupported under test"); } },
    debugger: {
      attach: async () => {}, detach: () => {},
      sendCommand: (t, m, p, cb) => cb({}),
      onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} },
    },
  };
  if (opts.offscreen) {
    fake.offscreen = {
      getDocuments: async () => [{ url: "chrome-extension://test/offscreen.html" }],
      createDocument: async () => {},
    };
    fake.offscreen.Reason = { WEBSOCKET: "WEBSOCKET" };
  }
  // ---- test-side controls (the "delivery control" the spec demands) ----
  const ctl = {
    tabs, groups, local, session,
    hold() { emitUpdated._hold = true; },
    release() { emitUpdated._hold = false; const q = held.splice(0); for (const p of q) emitUpdated(...p); return q.length; },
    pending() { return held.length; },
    fireOne() { const p = held.shift(); if (!p) return false; const l = updListeners[0]; if (l) { try { l(...p); } catch (_) {} } return true; },
    fire(tabId, changeInfo) { for (const fn of updListeners) { try { fn(tabId, Object.assign({}, changeInfo)); } catch (_) {} } },
    gate(api, when, firstOnly, only) { const g = { api, when: when || "before", calls: [], firstOnly, only }; gates.push(g);
      const handle = {
        open: () => { const cbs = g.calls.splice(0); for (const cb of cbs) cb(); if (firstOnly) { const i = gates.indexOf(g); if (i >= 0) gates.splice(i, 1); } return handle; },
        disarm: () => { const i = gates.indexOf(g); if (i >= 0) gates.splice(i, 1); return handle; },
        armed: () => gates.includes(g), waiting: () => g.calls.length,
      };
      return handle; },
    markNextCall(tag) { callMarker = tag; },
    rejectNext(api) { rejects.set(api, (rejects.get(api) || 0) + 1); },
    gateStorageSetWhere(pred) { const g = { pred, calls: [] }; storageGates.push(g); return { open: () => { const cbs = g.calls.splice(0); for (const cb of cbs) cb(); }, armed: () => storageGates.includes(g), waiting: () => g.calls.length }; },
    armStorageGateAtLoad(pred) { storageGates.push({ pred, calls: [] }); },
    gateStorageGet(pred, firstOnly = true) { const g = { pred, calls: [], firstOnly }; storageGetGates.push(g); return { open: () => { const cbs = g.calls.splice(0); for (const cb of cbs) cb(); }, waiting: () => g.calls.length }; },
    openStorageGates() { for (const sg of storageGates) { const cbs = sg.calls.splice(0); for (const cb of cbs) cb(); } },
    // USER ACTION (drag): mutate ground truth + fire the onUpdated event like Chrome would.
    userMove(tabId, groupId) { const t = tabs.get(Number(tabId)); if (!t) return; moveTab(t, groupId); emitUpdated(Number(tabId), { groupId }); },
    userGroup(title, color) { const gid = nextGid++; groups.set(gid, { id: gid, windowId: 1, title, color }); return gid; },
    seedGroup(gid, title, color) { groups.set(gid, { id: gid, windowId: 1, title, color }); },
    seedTab(id, groupId, url, title) { tabs.set(id, { id, windowId: 1, groupId: groupId === undefined ? -1 : groupId, url: url || "https://e.com/p", title: title || ("T" + id), active: false }); },
  };
  return { chrome: fake, ctl };
}

// ------------------------------------------------------------------ env (one SW, optional offscreen doc)
async function makeEnv(opts) {
  opts = opts || {};
  const sched = makeScheduler();
  const { chrome, ctl } = makeFakeChrome(sched, opts);

  // ---- seed world: tab 7 sits in live "Hermes" group G(1); tab 8 exists but is UNATTACHED
  // and ungrouped (opt in via opts.tab8 for tests that need a group survivor).
  const G = 1;
  ctl.seedTab(7, G, "https://e.com/p", "T7");
  ctl.seedTab(8, -1, "https://e.com/p", "T8");
  ctl.seedGroup(G, "Hermes", "blue");
  const attached = opts.attached === null ? {} : {
    "7": { title: "T7", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" },
  };
  if (opts.tab8) { attached["8"] = { title: "T8", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" }; ctl.tabs.get(8).groupId = G; }
  if (opts.detachedSeed) { ctl.seedTab(7, opts.detachedSeed.gid, "https://e.com/p", "T7"); ctl.seedGroup(opts.detachedSeed.gid, opts.detachedSeed.title, "grey"); }
  ctl.local.hapi = Object.assign({
    url: opts.offscreen && opts.noBridge ? "" : "ws://bridge.test", token: "t0", clientId: "aaaabbbbcccc",
    tabMode: opts.tabMode || "shared",
    attached, ourGroups: opts.ourGroups === undefined ? { "1": true } : opts.ourGroups,
    gate: { mode: "ask", allowlist: [] },
  }, opts.hapi || {});
  ctl.session.attached = JSON.parse(JSON.stringify(attached));

  const runtimeMsgs = [];
  const dbgSessions = new Set();
  let swListener = null, offListener = null;
  const sockets = [];       // sockets opened by ANY context (SW in sw-socket mode, doc in offscreen)
  function deliver(listener, msg, senderUrl, cb) {
    let done = false;
    try { listener(msg, { url: senderUrl }, (r) => { if (!done) { done = true; if (cb) cb(r); } }); }
    catch (_) { done = true; }
    return () => done;
  }
  function pumpUnanswered(delivered) {
    (async () => { for (let i = 0; i < 30 && !delivered(); i++) await new Promise((r) => setImmediate(r)); })();
  }
  chrome.runtime.sendMessage = (msg, cb) => {
    runtimeMsgs.push(msg);
    const target = msg && msg.target === "offscreen" ? offListener : (msg && msg.target === "sw" ? swListener : (offListener || swListener));
    queueMicrotask(() => {
      const d = target ? deliver(target, msg, "chrome-extension://test/service-worker.js", cb) : () => true;
      if (!d()) pumpUnanswered(d);
    });
    return Promise.resolve().then(() => ({}));
  };
  chrome.runtime.onMessage = { addListener: (fn) => { swListener = fn; } };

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

  const RealDate = Date;
  function FakeDate(...a) { return a.length ? new RealDate(...a) : new RealDate(sched.now()); }
  FakeDate.now = () => sched.now();

  const sandbox = {
    chrome, console,
    crypto: { getRandomValues: (b) => { for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0; return b; } },
    navigator: { userAgent: "node-harness-groupchurn", platform: "test" },
    self: { addEventListener: () => {} },
    setTimeout: sched.setTimeout, setInterval: sched.setInterval, clearTimeout: sched.clearTimeout, clearInterval: sched.clearInterval,
    queueMicrotask, Date: FakeDate, Math, JSON, URL,
    WebSocket: opts.offscreen ? undefined : WS,   // offscreen-mode SW opens NO socket
    importScripts(n) { vm.runInContext(fs.readFileSync(path.join(EXT_DIR, n), "utf8"), sandbox, { filename: n }); },
  };
  vm.createContext(sandbox);
  vm.runInContext(BG, sandbox, { filename: "background.js" });

  const offSockets = [];
  if (opts.offscreen) {
    const docChrome = Object.assign({}, chrome, {
      runtime: Object.assign({}, chrome.runtime, {
        sendMessage: (msg, cb) => {
          runtimeMsgs.push(msg);
          queueMicrotask(() => {
            const target = msg && msg.target === "sw" ? swListener : swListener;   // doc talks to the SW
            const d = target ? deliver(target, msg, "chrome-extension://test/offscreen.html", cb) : () => true;
            if (!d()) pumpUnanswered(d);
          });
          return Promise.resolve().then(() => ({}));
        },
        onMessage: { addListener: (fn) => { offListener = fn; } },
      }),
    });
    const offSandbox = {
      chrome: docChrome, WebSocket: WS, console,
      setTimeout: sched.setTimeout, setInterval: sched.setInterval, clearTimeout: sched.clearTimeout, clearInterval: sched.clearInterval,
      JSON, Object, Array, Number, String, Promise, Error, RegExp, Math, Date: FakeDate, URL, queueMicrotask,
    };
    vm.createContext(offSandbox);
    vm.runInContext(fs.readFileSync(path.join(EXT_DIR, "offscreen.js"), "utf8"), offSandbox, { filename: "offscreen.js" });
  }

  const env = {
    ctl, local: ctl.local, session: ctl.session, chrome, runtimeMsgs, sockets, sandbox,
    step: () => env.flushMicro(6),
    async advance(ms) { const lim = sched.now() + ms; let n = 0; while (sched.now() < lim && n < 40000) { if (!sched.step(lim)) sched.bump(25); n++; await sched.flush(); } },
    flushMicro(n) { const one = () => new Promise((r) => setImmediate(() => setImmediate(r))); return (async () => { for (let i = 0; i < (n || 25); i++) await one(); })(); },
    async settle(done, maxSteps) { for (let i = 0; i < (maxSteps || 2000); i++) { if (done()) return true; await env.flushMicro(8); if (done()) return true; await env.advance(500); } return done(); },
    frames() { return sockets.length ? sockets[0].sent() : []; },
    async sendRuntime(msg) {
      let resp = null;
      swListener(msg, { url: "chrome-extension://test/panel.html" }, (r) => { if (resp === null) resp = r; });
      for (let i = 0; i < 8 && resp === null; i++) await sched.flush();
      return resp;
    },
    // Raw dispatch: promise resolves ONLY when the router answers (pending forever if it
    // is wedged) — for pins that assert the command HASN'T answered yet.
    rt(msg) {
      return new Promise((resolve) => {
        swListener(msg, { url: "chrome-extension://test/panel.html" }, (r) => resolve(r));
      });
    },
    // boot done = hello landed (SW socket in sw-socket mode; the doc's socket in offscreen)
    bootDone() { return (sockets[0] && sockets[0].sent().some((f) => f.t === "hello")) || false; },
    async bootSettle() {
      await env.advance(5);
      for (let i = 0; i < 40 && !env.bootDone(); i++) await env.flushMicro(8);
      await env.flushMicro(15);   // let boot's group self-heal chain drain
    },
    // Populate sw.agents the way the live bridge does (agent_list_result on the wire).
    // Only meaningful in sw-socket mode (the doc owns the socket when offscreen); the
    // isolated-mode pins that need agent ownership run with offscreen:false.
    async seedAgents(list, def) {
      if (!sockets[0]) return;
      sockets[0].onmessage({ data: JSON.stringify({ t: "agent_list_result", agents: list, default: def || list[0] }) });
      await env.flushMicro(10);
    },
    // state readers over the fake ground truth
    logText() { return vm.runInContext("sw.log.map((x) => x.msg).join('\\n')", sandbox); },
    swAttachedIds() { return vm.runInContext("Object.keys(sw.attached).map(Number)", sandbox); },
    groupId(tabId) { const t = ctl.tabs.get(Number(tabId)); return t ? t.groupId : null; },
    groupTitle(gid) { const g = ctl.groups.get(Number(gid)); return g ? g.title : null; },
    groupColor(gid) { const g = ctl.groups.get(Number(gid)); return g ? g.color : null; },
  };
  if (!opts.noBootSettle) await env.bootSettle();
  return env;
}

// ------------------------------------------------------------------ runner
let pass = 0;
const fails = [];
const redUnexpectedlyGreen = [];
const greenFailing = [];
async function t(name, expect, fn) {   // expect: "red" (must fail at HEAD) | "green"
  let result, err;
  try { await fn(); result = "green"; }
  catch (e) { result = "fail"; err = e; }
  if (result === "green") {
    pass++; console.log("  ok  " + name);
    if (expect === "red") { redUnexpectedlyGreen.push(name); console.log("  !! CONTRACT: " + name + " PASSED at this revision — the fake/trace is wrong (spec rule 3)"); }
  }
  else {
    fails.push(name);
    if (expect === "green") greenFailing.push(name);
    const tag = expect === "red" ? "RED-AS-EXPECTED " : "FAIL ";
    console.log("  " + tag + name + ": " + String(err && err.message || err).split("\n")[0]);
  }
}

;(async () => {
  const MODES = [{ offscreen: false, label: "sw" }, { offscreen: true, label: "off" }];

  for (const mode of MODES) {
    console.log("\n=== mode: " + (mode.offscreen ? "offscreen" : "sw-socket") + " ===");

    const attach = async (env, id) => await env.sendRuntime({ cmd: "attachTab", args: { tabId: id, agent: "" } });
    const detach = async (env, id) => await env.sendRuntime({ cmd: "detachTab", args: id });
    const attached = (env, id) => env.swAttachedIds().includes(Number(id));
    const dragDetachLines = (env, id) => (env.logText().match(new RegExp("drag-detach tab " + id, "g")) || []).length;

    // ---------------- RED: R1 fresh-gid event lands before our record/title ----------------
    // Path A (the live e2e repro): re-attach must mint a FRESH group (the old one was
    // auto-deleted when its last member left). The onUpdated({groupId: ng}) fires INSIDE
    // chrome.tabs.group — BEFORE recordOurGroup(ng) commits (storage write stalled by the
    // gate) and before tg.update titles it. Pre-fix the classifier sees an untracked,
    // untitled group under an attached tab -> FALSE drag-detach.
    await t(mode.label + ": R1 fresh-gid before record", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: { "7": { title: "T7", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } } });
      await detach(env, 7); await env.advance(1000);
      assert.strictEqual(env.groupId(1), null, "old group 1 auto-deleted with its last member (fake sanity)");
      const g = env.ctl.gateStorageSetWhere((obj, prev) => {   // stall ONLY the recordOurGroup commit for the FRESH gid
        const og = obj.hapi && obj.hapi.ourGroups; if (!og) return false;
        return Object.keys(og).some((k) => Number(k) > 1 && !((prev.hapi || {}).ourGroups || {})[k]);
      });
      const a = attach(env, 7);
      await env.flushMicro(10);                                  // fresh gid minted, event already delivered
      const ng = env.groupId(7); assert.ok(ng > 1, "tab 7 in a fresh group (got " + ng + ")");
      assert.ok(!(ng in (env.local.hapi.ourGroups || {})), "fresh gid not yet recorded (race window is open)");
      g.open();
      await a;
      await env.advance(3000);
      assert.ok(attached(env, 7), "tab 7 must STAY attached — own fresh group event is an echo, not a drag");
      assert.strictEqual(dragDetachLines(env, 7), 0, "no drag-detach for our own fresh group");
    });

    // ---------------- RED: R2 late 'Detached' event after re-attach ----------------
    await t(mode.label + ": R2 late Detached event after re-attach", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      await detach(env, 7); await env.advance(1000);
      const dg = env.groupId(7); assert.ok(dg > 1, "detach landed tab 7 in an exit group (got " + dg + ")");
      await attach(env, 7); await env.advance(2000);             // fully re-attached + settled
      env.ctl.fire(7, { groupId: dg });                          // stale event, ANY delay: echo, not a drag
      await env.advance(4000);                                   // also proves NO time-window dependence
      assert.ok(attached(env, 7), "stale 'Detached' event must not detach a re-attached tab");
      assert.strictEqual(dragDetachLines(env, 7), 0, "no drag-detach from a stale echo");
    });

    // ---------------- RED: R3 late 'Detached' event inside the attach gap ----------------
    // hapiGroupAdd stalls at its tabGroups.get hop; the detach's throttled 'Detached'
    // event is classified mid-attach (sw.attached already true, move not yet done).
    await t(mode.label + ": R3 late Detached event in the attach gap", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      await detach(env, 7); await env.advance(1000);
      const dg = env.groupId(7); assert.ok(dg > 1, "tab 7 parked in exit group (got " + dg + ")");
      const g = env.ctl.gate("tabGroups.get", "before");         // stall the re-attach mid-group-op
      const a = attach(env, 7);
      for (let i = 0; i < 8 && g.waiting() === 0; i++) await env.flushMicro(4);
      env.ctl.fire(7, { groupId: dg });                          // own detach echo lands in the gap
      await env.flushMicro(10);
      g.open().disarm();
      await a;
      await env.advance(3000);
      assert.ok(attached(env, 7), "own detach echo must not detach during re-attach");
      assert.strictEqual(dragDetachLines(env, 7), 0, "no drag-detach from the echo");
    });

    // ---------------- RED: R4 rapid detach->attach churn x3 (zero recovery) ----------------
    // The user-visible D3: single-tab Hermes group dies on detach, each re-attach mints a
    // fresh gid; the fresh-gid events (throttled: delivered via hold/release) are
    // classified against records that lag the move. recordOurGroup commits are stalled so
    // the untracked window stays open — exactly the live-e2e D3 shape.
    await t(mode.label + ": R4 churn x3 ends attached", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: { "7": { title: "T7", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } } });
      const g = env.ctl.gateStorageSetWhere((obj, prev) => {   // stall ONLY recordOurGroup commits for FRESH gids
        const og = obj.hapi && obj.hapi.ourGroups; if (!og) return false;
        return Object.keys(og).some((k) => Number(k) > 1 && !((prev.hapi || {}).ourGroups || {})[k]);
      });
      env.ctl.hold();
      for (let i = 0; i < 3; i++) {
        const d = detach(env, 7); await env.flushMicro(4);
        const a = attach(env, 7); await env.flushMicro(4);
        await d; await a;
      }
      env.ctl.release();                                   // stale events land en masse
      g.open();
      await env.advance(3000);
      assert.ok(attached(env, 7), "still attached after 3x rapid churn (no retries)");
      const g7 = env.groupId(7);
      assert.ok(g7 > 1, "tab 7 sits in a live group (got " + g7 + ")");
      assert.notStrictEqual(env.groupTitle(g7), "Detached", "not parked in 'Detached'");
      assert.strictEqual(dragDetachLines(env, 7), 0, "zero false drag-detach during churn");
    });

    // ---------------- RED: R5 late own-group event after detach -> FALSE ATTACH ----------------
    // P5: the re-attach's fresh-group event is throttled (real Chrome event coalescing),
    // and the user detaches again before it lands. Our own echo must NEVER grant consent.
    await t(mode.label + ": R5 late own-group event must not re-attach", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      await detach(env, 7); await env.advance(1000);
      env.ctl.hold();                                            // throttle the re-attach's fresh-group event
      await attach(env, 7); await env.advance(1000);
      await detach(env, 7); await env.advance(1000);             // user detaches again (fresh group dies)
      env.ctl.release();                                         // stale "moved into <fresh>" arrives late
      await env.advance(3000);
      assert.ok(!attached(env, 7), "own echo must NEVER grant attach (consent)");
      assert.strictEqual(env.groupId(7) > 1, true, "tab 7 stays out of our group");
    });

    // ---------------- RED: R6 detach's group move lands AFTER the re-attach (yank) ----------------
    await t(mode.label + ": R6 in-flight detach move cannot yank", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      const g = env.ctl.gate("tabGroups.get", "before");   // stall hapiGroupRemove's first hop
      const d = detach(env, 7); await env.flushMicro(10);
      const a = attach(env, 7); await env.flushMicro(15);
      g.open().disarm(); await d; await a;
      await env.advance(3000);
      assert.ok(attached(env, 7), "re-attached tab must not be yanked by a stale detach's group move");
      assert.strictEqual(dragDetachLines(env, 7), 0, "no drag-detach from the stale move");
    });

    // ---------------- RED: R7 title mirror resurrects a detached tab ----------------
    // Pin the CONSENT contract: once the SW LOGS the detach, no attach for that tab may
    // EVER follow (a resurrect window lets the bridge drive a human-detached tab, even if
    // a later echo happens to re-detach it).
    // sw-socket: stall the mirror inside chrome.tabs.get. Offscreen: its tabs read already
    // landed (status relay is doc-side), so stall its OWN persistence commit instead.
    await t(mode.label + ": R7 title mirror cannot resurrect", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      let release = () => {};
      if (!mode.offscreen) {
        const g = env.ctl.gate("tabs.get", "before");   // stall the mirror mid-flight
        env.ctl.fire(7, { title: "T7 v2" });
        for (let i = 0; i < 6 && g.waiting() === 0; i++) await env.flushMicro(4);
        assert.ok(g.waiting() === 1 || !g.armed(), "mirror must be stalled inside a chrome.tabs.get (waiting=" + g.waiting() + " armed=" + g.armed() + ")");
        release = () => g.open().disarm();
      } else {
        // Offscreen: the mirror's tabs reads complete doc-side, so stall its OWN
        // persistence commit — armed from load so the window is guaranteed open.
        env.ctl.armStorageGateAtLoad((obj) => obj.hapi && obj.hapi.attached && obj.hapi.attached["7"] && obj.hapi.attached["7"].title === "T7 v2");   // ONLY the mirror's commit
        env.ctl.fire(7, { title: "T7 v2" });
        release = () => env.ctl.openStorageGates();
      }
      const d = detach(env, 7);                       // human detaches while the mirror is mid-flight
      release();
      await d;
      await env.advance(3000);
      const logs = env.logText().split("\n");
      const detLine = logs.reduce((acc, m, i) => (/detach tab 7/.test(m) && acc === -1 ? i : acc), -1);   // FIRST detach
      assert.ok(detLine >= 0, "detach logged");
      assert.ok(logs.slice(detLine + 1).every((m) => !/attach tab 7/.test(m)),
        "ATTACH AFTER DETACH (resurrect window): " + JSON.stringify(logs.slice(detLine)));
      assert.ok(!attached(env, 7), "final state detached");
    });

    // ---------------- RED: R8 untitled 'Detached' group never adopted ----------------
    await t(mode.label + ": R8 untitled Detached group is never ours", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: null, ourGroups: {}, hapi: { detachedGid: 9 } });
      env.ctl.seedTab(7, 9, "https://e.com/p", "T7");
      env.ctl.seedGroup(9, "", "grey");        // 'Detached' created, title still in flight
      const r = await attach(env, 7);
      assert.ok(r && r.ok, "attach answered ok: " + (r && r.error));
      await env.advance(3000);
      assert.ok(!(9 in (env.local.hapi.ourGroups || {})), "detachedGid 9 must NEVER enter ourGroups");
      // The exit group must never be RETITLED as ours — absent (Chrome auto-deleted the
      // emptied group) or still untitled are both fine.
      const t9 = env.groupTitle(9);
      assert.ok(t9 === null || t9 === "", "the exit group must never be retitled (title=" + t9 + ")");
      assert.notStrictEqual(env.groupId(7), 9, "re-attach must not leave the tab parked in its exit group");
    });

    // ---------------- RED: R9 cold wake: real drag-out must not be regrown ----------------
    // P10: a drag-out wakes the SW. Boot hydrates the (stale) attached registry and its
    // UN-AWAITED heal re-groups the tab back into our group; the membership event then
    // sees the tab INSIDE our group and stays attached — the human's revoke is silently
    // ignored. (Gate makes boot-vs-event deterministic.)
    await t(mode.label + ": R9 cold wake drag-out detaches", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, noBootSettle: true });
      const g = env.ctl.gate("tabs.get", "before");         // boot's prune loop stalls
      env.ctl.userMove(7, -1);                              // user drags out mid-boot
      await env.flushMicro(6);
      g.open().disarm();
      await env.settle(() => env.bootDone(), 100);
      await env.advance(3000);
      assert.ok(!attached(env, 7), "boot must NOT regrow an attach the human revoked");
      assert.notStrictEqual(env.groupId(7), 1, "tab 7 must not sit back inside our group 1");
    });

    // ---------------- RED: R10 cold wake: detach command not undone by boot heals ----------------
    // The detach arrives while boot() is STILL hydrating, so pre-fix it races boot's stale
    // snapshot: boot hydrates sw.attached from the PRE-detach storage read and its
    // UN-AWAITED heal re-groups the tab back into our group AFTER the detach completed.
    await t(mode.label + ": R10 cold wake detach survives boot heals", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, noBootSettle: true });
      const g = env.ctl.gate("tabGroups.get", "before");   // stall the detach's group-remove hop
      const d = detach(env, 7);
      await env.flushMicro(6);
      g.open().disarm();
      await env.settle(() => env.bootDone(), 100);
      await d;
      await env.advance(3000);
      assert.ok(!("7" in (env.local.hapi.attached || {})), "storage not resurrected by a stale boot hydrate");
      assert.ok(!attached(env, 7), "tab 7 stays detached (boot heal must not undo a pending detach)");
      assert.ok(env.groupId(7) === null || env.groupTitle(env.groupId(7)) !== "Hermes",
        "a boot heal must NOT re-group an unattached tab back into our group (gid=" + env.groupId(7) + " title=" + env.groupTitle(env.groupId(7)) + ")");
    });

    // ---------------- guard: T1 hung predecessor: queued op completes after the cap ----------------
    // (New-mechanism guard: proves the per-tab queue never wedges revocation behind a hung
    // Chrome call — the 5 s predecessor cap. Passes pre-fix trivially: no queue exists.)
    await t(mode.label + ": T1 hung predecessor completes after cap", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      const g = env.ctl.gate("tabs.get", "before");   // permanently hang the attach's first hop
      attach(env, 7);
      for (let i = 0; i < 6 && g.waiting() === 0; i++) await env.flushMicro(4);
      assert.strictEqual(g.waiting(), 1, "attach must be stalled inside chrome.tabs.get (predecessor hung)");
      const d = detach(env, 7);                        // queued behind the hung predecessor
      await env.advance(5500);                         // past the 5 s txn wait cap
      await d;                                         // the predecessor STAYS hung (never opened)
      await env.advance(2000);
      assert.ok(!attached(env, 7), "a queued detach must complete despite a hung predecessor");
    });

    // ---------------- RED: R11 reconcile yank vs concurrent attach ----------------
    // The 30s reconcile pass snapshots membership, stalls inside its find-or-create hop
    // (tabGroups.query), and resumes AFTER an explicit attach COMPLETED. Pre-fix it moves
    // from the stale snapshot with no post-await re-check -> yanks the freshly attached
    // tab into 'Detached'. The gate stays armed until the attach is DONE, so the resume
    // order is deterministic in both modes.
    await t(mode.label + ": R11 reconcile cannot yank a fresh attach", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: null, ourGroups: { "1": true } });
      await env.settle(() => env.bootDone(), 60);
      await env.settle(() => vm.runInContext("tabTxnTail.size === 0", env.sandbox), 40);
      await env.advance(500);
      const qGate = env.ctl.gate("tabGroups.query", "before", true);        // stall reconcile's detachedGroupId find (first gated call only — attach's own query must run)
      const rec = (async () => {
        const p = vm.runInContext("(async()=>{ try { await runKeepaliveReconcile(); return sw.log.map(x=>x.msg).join('\\n'); } catch (e) { return 'THREW ' + e; } })()", env.sandbox);
        return await p;
      })();
      for (let i = 0; i < 8 && qGate.waiting() === 0; i++) await env.flushMicro(4);
      assert.strictEqual(qGate.waiting(), 1, "reconcile must be stalled inside tabGroups.query (waiting: " + qGate.waiting() + ")");
      const aP = env.rt({ cmd: "attachTab", args: { tabId: 7, agent: "" } });  // explicit attach runs MID-pass (raw dispatch: resolves only when the router answers)
      await env.flushMicro(10);
      qGate.open().disarm();                                                // reconcile proceeds to its relocation loop
      const a = await aP;                                                   // attach completes
      assert.ok(a && a.ok, "attach answered: " + JSON.stringify(a) + " | log: " + env.logText().split("\n").slice(-12).join(" ~ "));
      const recLog = await rec;
      await env.settle(() => vm.runInContext("tabTxnTail.size === 0", env.sandbox), 40);
      await env.advance(3000);
      assert.ok(attached(env, 7), "reconcile must re-check attachment AFTER its awaits before moving | recLog: " + String(recLog).slice(-200));
      const g11 = env.groupId(7);
      assert.ok(g11 !== null && env.groupTitle(g11) !== "Detached", "attached tab must not sit in 'Detached' (gid=" + g11 + ")");
      // Contract (both revisions end attached here): the reconcile pass must never even
      // MOVE a tab that the attach already completed — the log order proves the stale
      // snapshot drove the move after the consent landed.
      const logs = env.logText().split("\n");
      const aLine = logs.findIndex((m) => /attach tab 7/.test(m));
      const mLine = logs.findIndex((m) => /reconcile: moved unattached tab 7/.test(m));
      assert.ok(!(aLine >= 0 && mLine > aLine), "reconcile moved tab 7 AFTER the attach completed (stale-snapshot yank): " + JSON.stringify(logs.slice(Math.min(aLine, mLine))));
    });

    // ---------------- RED: R12 in-flight recordAgentGid RMW cannot clobber a later detach ----------------
    // Path D/P7: the attach's UN-AWAITED recordAgentGid has READ the hapi blob before the
    // (immediately following) detach even started; its stale blob may land after the
    // detach's commit. Pin the end-state contract: after detach, hapi.agentGids must not
    // point at a group that no longer exists (a dead gid re-adopts/moves ghosts on the
    // next wake — the clobber made D3 recur after the churn). Post-fix the whole attach
    // (all writes) is serialized BEFORE the queued detach starts, so no attach-era read
    // can outlive the detach's commit.
    await t(mode.label + ": R12 in-flight recordAgentGid RMW cannot clobber detach", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, tabMode: "isolated", hapi: { agentPick: "hermes" } });
      const g = env.ctl.gateStorageSetWhere((obj) => obj.hapi && obj.hapi.agentGids);   // recordAgentGid's commit (its read already happened)
      env.sendRuntime({ cmd: "attachTab", args: { tabId: 7, agent: "" } });              // NOT awaited: churn tempo
      await env.flushMicro(4);
      env.sendRuntime({ cmd: "detachTab", args: 7 });
      await env.advance(2500);
      g.open();
      await env.advance(3000);
      const ag = (env.local.hapi.agentGids || {}).hermes;
      const deadPointer = ag !== undefined && ag !== -1 && env.groupTitle(ag) === null;
      assert.ok(!deadPointer, "agentGids.hermes points at DEAD gid " + ag + " (stale attach-era blob overwrote the detach commit); hapi=" + JSON.stringify(env.local.hapi).slice(0, 220));
    });

    // ---------------- RED: R13 ungroup-capable build detaches to gid -1 (v0.9.108) ----------------
    // The real chrome.tabs.ungroup(tabIds) (Chrome 88+; manifest min_chrome_version 110 =>
    // ALWAYS present on supported builds) ungroups the tab outright. At base the chain calls
    // the never-existing ungroupTab / a rejected update({tabIds}) and parks the tab in a
    // 'Detached' pill -> RED. Contract: live gid -1, NO 'Detached' group EVER created,
    // correct wire outcome (ok_ungroup_api, sw-socket mode), zero misclassifications.
    await t(mode.label + ": R13 ungroup-capable detach ends at gid -1, no 'Detached'", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, ungroupApi: true });
      await detach(env, 7); await env.advance(3000);
      assert.strictEqual(env.groupId(7), -1, "tab 7 must end UNGROUPED (live gid -1), got gid=" + env.groupId(7));
      assert.ok(!attached(env, 7), "tab 7 detached");
      const pills = [...env.ctl.groups.values()].filter((g) => g.title === "Detached");
      assert.strictEqual(pills.length, 0, "a 'Detached' group must NEVER be created when the ungroup API works");
      assert.strictEqual(dragDetachLines(env, 7), 0, "zero drag-detach misclassifications (echo is an echo)");
      if (!mode.offscreen) {   // sw-socket: the per-branch report must reach the wire
        const grs = env.frames().filter((f) => f.t === "group_remove_result" && f.tabId === 7);
        assert.ok(grs.some((f) => f.outcome === "ok_ungroup_api"),
          "group_remove_result must report ok_ungroup_api, got: " + JSON.stringify(grs.map((f) => f.outcome)));
      } else {
        assert.ok(/ungrouped from .* \(ungroup\)/.test(env.logText()), "SW log shows the ungroup-API path ran");
      }
    });

    // ---------------- GREEN invariant: R14 ungroup-LESS build still uses 'Detached' ----------------
    // Old/stripped installs (the default fake): the fallback chain must still park the
    // detached tab in the shared 'Detached' exit group, exactly as today. Green at base
    // AND post-fix — the fix must NOT delete the fallback.
    await t(mode.label + ": R14 ungroup-less build still parks in 'Detached'", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      assert.strictEqual(typeof env.chrome.tabs.ungroup, "undefined", "fake models an ungroup-LESS build");
      await detach(env, 7); await env.advance(3000);
      assert.ok(!attached(env, 7), "tab 7 detached");
      const dg = env.groupId(7);
      assert.ok(dg !== null && dg > 1, "fallback parks tab 7 in an exit group (got " + dg + ")");
      assert.strictEqual(env.groupTitle(dg), "Detached", "exit group keeps the legacy 'Detached' title (got " + env.groupTitle(dg) + ")");
      assert.strictEqual(dragDetachLines(env, 7), 0, "still zero misclassifications on the fallback path");
    });

    // ---------------- RED: R15 reconcile ungroups a stray (no 'Detached' spawn) ----------------
    // reconcileGroupMoves on an UNGROUP-capable build: the unattached stray inside our
    // group must be UNGROUPED (gid -1), not relocated into a fresh 'Detached' pill.
    // At base the pass creates 'Detached' via chrome.tabs.group -> RED.
    await t(mode.label + ": R15 reconcile ungroups stray tab (no 'Detached' spawn)", "red", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, ungroupApi: true, attached: null, ourGroups: { "1": true } });
      await env.settle(() => env.bootDone(), 60);
      await env.advance(500);
      const recLog = await vm.runInContext(
        "(async()=>{ try { await runKeepaliveReconcile(); return sw.log.map(x=>x.msg).join('\\n'); } catch (e) { return 'THREW ' + e; } })()", env.sandbox);
      await env.settle(() => vm.runInContext("tabTxnTail.size === 0", env.sandbox), 40);
      await env.advance(3000);
      assert.strictEqual(env.groupId(7), -1, "stray tab 7 must end UNGROUPED (live gid -1), got gid=" + env.groupId(7));
      const pills = [...env.ctl.groups.values()].filter((g) => g.title === "Detached");
      assert.strictEqual(pills.length, 0, "reconcile must NOT spawn a 'Detached' group when ungroup is available");
      assert.ok(/reconcile: moved unattached tab 7/.test(String(recLog)), "relocation logged; recLog tail: " + String(recLog).slice(-220));
    });

    // ---------------- GREEN guards: consent invariants (pass pre AND post fix) ----------------
    await t(mode.label + ": K1 drag-out detaches", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      env.ctl.userMove(7, -1);
      await env.advance(3000);
      assert.ok(!attached(env, 7), "real drag-out must detach");
      assert.ok(/drag-detach tab 7/.test(env.logText()), "logged drag-detach");
    });

    await t(mode.label + ": K2 drag-out 0ms after attach detaches (NO time window)", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen });
      await detach(env, 7); await env.advance(1000);
      await attach(env, 7);
      env.ctl.userMove(7, -1);                 // immediately — any grace window FAILS this pin
      await env.advance(1000);
      assert.ok(!attached(env, 7), "a fresh attach must never suppress a real drag-out");
    });

    await t(mode.label + ": K3 drag-in attaches", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: { "8": { title: "T8", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } } });
      env.ctl.userMove(7, 1);
      await env.advance(3000);
      assert.ok(attached(env, 7), "drag into our group grants access");
    });

    await t(mode.label + ": K4 immediate drag-back-out detaches 0ms", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: { "8": { title: "T8", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } } });
      env.ctl.userMove(7, 1);
      await env.advance(3000);
      assert.ok(attached(env, 7), "drag-in attached");
      env.ctl.userMove(7, -1);
      await env.advance(1000);
      assert.ok(!attached(env, 7), "drag-back-out must revoke with ZERO delay (drag-attach leaves no intent window)");
    });

    await t(mode.label + ": K5 user groups are never adopted (blue 'Work', red 'Hermes')", "green", async () => {
      const env = await makeEnv({ offscreen: mode.offscreen, attached: { "8": { title: "T8", url: "https://e.com/p", origin: "https://e.com", agent: "hermes" } } });
      const w = env.ctl.userGroup("Work", "blue");
      const hm = env.ctl.userGroup("Hermes", "red");
      env.ctl.userMove(7, w);
      await env.advance(3000);
      assert.ok(!attached(env, 7), "blue user group 'Work' must not grant attach");
      assert.strictEqual(env.groupTitle(w), "Work", "user group retitled?");
      assert.ok(!(w in (env.local.hapi.ourGroups || {})), "user group entered ourGroups");
      env.ctl.userMove(7, hm);
      await env.advance(3000);
      assert.ok(!attached(env, 7), "RED 'Hermes'-titled user group must not be adopted (color guard holds)");
      assert.ok(!(hm in (env.local.hapi.ourGroups || {})), "red 'Hermes' group entered ourGroups");
    });
  }

  console.log(`\ntests_group_churn.js: ${pass} passed, ${fails.length} failing`);
  if (redUnexpectedlyGreen.length) console.log("RED-CASES PASSING (fake bug at pre-fix rev / not-yet-fixed at post-fix rev): " + redUnexpectedlyGreen.join(", "));
  if (greenFailing.length) console.log("GREEN GUARDS FAILING: " + greenFailing.join(", "));
  if (fails.length && greenFailing.length === 0 && redUnexpectedlyGreen.length === 0) console.log("red-first contract OK: every red-case fails, every guard passes");
  if (process.env.STRICT_RED === "1") process.exitCode = redUnexpectedlyGreen.length || greenFailing.length ? 1 : 0;   // pre-fix contract check
  else if (fails.length) process.exitCode = 1;                                                                     // post-fix: suite must be fully green
})();
