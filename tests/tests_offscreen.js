// tests_offscreen.js — v0.9.104 offscreen-mode parity: the OFFSCREEN DOCUMENT itself.
// FAILS against pre-fix code: setConfig overwrote the whole `hapi` blob (gate/clientId/
// attached wiped on every SW-wake relay), the hello frame carried no client_id (bridge
// treated the install as anonymous __legacy__), the run forward dropped owner/banner
// (banner "who" + --no-banner dead), attach/detach cmds read msg.tabId although
// sendToOffscreen wraps payload under `args` (wire frames went out with tabId undefined),
// attach frames carried no agent stamp, and there was no `send` relay for SW-originated
// frames (tab_paused / op_event dead-lettered in the socket-less SW's swQueue).
//
// Harness: offscreen.js is loaded into a vm context with stubbed chrome.* (storage.local,
// storage.session, runtime), a capture-only WebSocket class, and controlled timers.
// Run: node tests/tests_offscreen.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(process.env.OFFSCREEN_SRC || path.join(__dirname, "..", "extension", "offscreen.js"), "utf8");

function makeEnv(seedLocal) {
  const local = JSON.parse(JSON.stringify(seedLocal || {}));
  const session = {};
  const sockets = [];
  const runtimeMsgs = [];
  const timers = [];   // captured setTimeout/setInterval fns (never auto-fire)
  let onMessage = null;

  const pick = (obj, keys) => {
    const out = {};
    for (const k of [].concat(keys)) if (k in obj) out[k] = JSON.parse(JSON.stringify(obj[k]));
    return out;
  };
  const chrome = {
    storage: {
      local: {
        get: async (keys) => pick(local, keys),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) local[k] = JSON.parse(JSON.stringify(v)); },
      },
      session: {
        get: async (keys) => pick(session, keys),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) session[k] = JSON.parse(JSON.stringify(v)); },
      },
    },
    runtime: {
      getManifest: () => ({ version: "0.0.0-test" }),
      sendMessage: (msg, cb) => { runtimeMsgs.push(msg); if (typeof cb === "function") cb({}); },
      onMessage: { addListener: (fn) => { onMessage = fn; } },
    },
  };
  class WS {
    constructor(url) {
      this.url = url; this.frames = []; this.readyState = WS.OPEN;
      this.sent = () => this.frames.map((d) => JSON.parse(d));
      sockets.push(this);
      // Real sockets open async; the code under test sets onopen right after the
      // ctor, so deliver it on the microtask queue (after handlers are wired).
      queueMicrotask(() => { if (this.onopen) this.onopen(); });
    }
    send(d) { this.frames.push(String(d)); }
    close() { this.readyState = WS.CLOSED; }
  }
  WS.OPEN = 1; WS.CONNECTING = 0; WS.CLOSED = 3;
  const sandbox = {
    chrome, WebSocket: WS, console,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    JSON, Object, Array, Number, String, Promise, Error, RegExp, Math, Date, queueMicrotask,
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: "offscreen.js" });
  const flush = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  // v0.9.106 O1: everything the SW legitimately sends THIS doc is stamped
  // target:"offscreen" (sendToOffscreen does it). The harness mirrors that by
  // default; pass target:null to simulate an UNTARGETED broadcast (the
  // popup/panel-style chrome.runtime.sendMessage that used to be hijacked).
  const sendRuntime = async (raw) => {
    const msg = (raw && raw.target === undefined) ? Object.assign({}, raw, { target: "offscreen" }) : raw;
    let resp = null;
    onMessage(msg, {}, (r) => { resp = r; });
    for (let i = 0; i < 8 && resp === null; i++) await flush();
    return resp;
  };
  return { local, session, sockets, runtimeMsgs, timers, sendRuntime, flush,
    fireTimers() { const t = timers.splice(0); t.forEach((f) => f()); },
    wsOnMessage(ws, obj) { ws.onmessage({ data: JSON.stringify(obj) }); },
  };
}

let pass = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log("  ok  " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

(async () => {

// ---------- defect F1: setConfig must READ-MODIFY-WRITE the hapi blob ----------
await t("setConfig preserves gate/clientId/attached/ourGroups/banner in the hapi blob", async () => {
  const env = makeEnv({
    hapi: {
      url: "ws://old", token: "t0",
      gate: { mode: "ask", allowlist: ["https://etsy.com"] },
      clientId: "aa11bb22cc33", clientLabel: "Win aa11",
      attached: { "7": { title: "x", url: "https://x.com", origin: "https://x.com", agent: "opencode" } },
      ourGroups: { "3": true }, banner: "off", tabMode: "isolated",
    },
    hapiPaused: { "7": true },
  });
  await env.flush();
  const r = await env.sendRuntime({ cmd: "setConfig", args: { url: "ws://new", token: "t1" } });
  assert.strictEqual(r.ok, true);
  const h = env.local.hapi;
  assert.strictEqual(h.url, "ws://new"); assert.strictEqual(h.token, "t1");
  assert.deepStrictEqual(h.gate, { mode: "ask", allowlist: ["https://etsy.com"] }, "gate settings survived");
  assert.strictEqual(h.clientId, "aa11bb22cc33", "clientId survived");
  assert.deepStrictEqual(h.attached["7"].agent, "opencode", "attached registry survived");
  assert.deepStrictEqual(h.ourGroups, { "3": true }, "group tracking survived");
  assert.strictEqual(h.banner, "off"); assert.strictEqual(h.tabMode, "isolated");
  assert.deepStrictEqual(env.local.hapiPaused, { "7": true }, "top-level hapiPaused untouched");
});

// ---------- defect F3: hello must carry the per-install client_id + label ----------
await t("boot hello carries client_id + label from the hapi blob", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t", clientId: "deadbeef01", clientLabel: "Mac dead" } });
  await env.flush();
  assert.strictEqual(env.sockets.length, 1, "boot connected");
  const hello = env.sockets[0].sent().find((f) => f.t === "hello");
  assert.ok(hello, "hello sent");
  assert.strictEqual(hello.client_id, "deadbeef01", "client_id rides the hello");
  assert.strictEqual(hello.label, "Mac dead");
  assert.strictEqual(hello.mode, "offscreen");
});

await t("setConfig client_id/label args flow into the reconnect's hello", async () => {
  // v0.9.106 (O5b) updated this F3 test: a client_id change now reconnects IMMEDIATELY
  // (retire + open) instead of waiting for the old socket to die — rotated identity must
  // reach the bridge at once, not after the next disconnect.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  await env.sendRuntime({ cmd: "setConfig", args: { url: "ws://b", token: "t", client_id: "cafe1234", label: "Linux cafe" } });
  await env.flush();
  assert.strictEqual(env.sockets.length, 2, "identity change retired the live socket and reconnected at once");
  const hello = env.sockets[1].sent().find((f) => f.t === "hello");
  assert.strictEqual(hello.client_id, "cafe1234", "SW-supplied identity reaches the wire");
  assert.strictEqual(hello.label, "Linux cafe");
  assert.strictEqual(env.local.hapi.clientId, "cafe1234", "identity persisted for future boots");
});

// ---------- run-frame parity: owner + banner must reach the exec message ----------
await t("run frame forwards owner + banner:false into the exec message", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  env.wsOnMessage(env.sockets[0], { t: "run", id: 9, tabId: 7, op: "click", args: { selector: "#x" }, owner: "worker-1", banner: false });
  await env.flush();
  const exec = env.runtimeMsgs.find((m) => m.cmd === "exec");
  assert.ok(exec, "exec forwarded");
  assert.strictEqual(exec.tabId, 7);
  assert.strictEqual(exec.owner, "worker-1", "owner rides the exec message (banner who)");
  assert.strictEqual(exec.banner, false, "banner:false rides the exec message (--no-banner)");
});

// ---------- attach/detach wire contract ----------
await t("attach cmd unwraps sendToOffscreen args AND stamps agent into session + wire frame", async () => {
  const env = makeEnv({ hapi: { url: "", token: "" } });
  await env.flush();
  const r = await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" }, agent: "opencode" } });
  assert.strictEqual(r.ok, true);
  assert.ok(env.session.attached["7"], "stored under tabId 7 (was: undefined)");
  assert.strictEqual(env.session.attached["7"].origin, "https://e.com");
  assert.strictEqual(env.session.attached["7"].agent, "opencode", "agent persisted");
});

await t("attach with an OPEN socket sends a well-formed attach frame with agent", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  const r = await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" }, agent: "claude" } });
  assert.strictEqual(r.ok, true);
  const att = env.sockets[0].sent().find((f) => f.t === "attach");
  assert.ok(att, "attach frame sent");
  assert.strictEqual(att.tabId, 7, "tabId defined (pre-fix: undefined)");
  assert.strictEqual(att.origin, "https://e.com");
  assert.strictEqual(att.agent, "claude", "bridge sees ownership (parity with sw-socket frame)");
});

await t("reconnected boot re-announces stored tabs WITH agent + announce_done", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" }, agent: "hermes" } });
  env.sockets[0].onclose({ code: 1006 });
  env.fireTimers();
  await env.flush();
  const ws = env.sockets[env.sockets.length - 1];
  const att = ws.sent().filter((f) => f.t === "attach");
  assert.strictEqual(att.length, 1);
  assert.strictEqual(att[0].tabId, 7);
  assert.strictEqual(att[0].agent, "hermes", "ownership survives reconnect");
  assert.ok(ws.sent().some((f) => f.t === "announce_done"), "announce_done closes the burst");
});

await t("detach cmd unwraps args: removes entry + sends detach frame", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" } } });
  const r = await env.sendRuntime({ cmd: "detach", args: { tabId: 7 } });
  assert.strictEqual(r.ok, true);
  assert.ok(!("7" in env.session.attached), "entry removed (pre-fix: never was there)");
  assert.ok(env.sockets[0].sent().some((f) => f.t === "detach" && f.tabId === 7));
});

// ---------- SW→bridge relay: the socket-less SW needs a send channel ----------
await t("cmd 'send' relays an arbitrary frame (tab_paused) over the offscreen socket", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  const r = await env.sendRuntime({ cmd: "send", args: { frame: { t: "tab_paused", tabId: 7, paused: true } } });
  assert.strictEqual(r.ok, true, "relay accepted");
  const f = env.sockets[0].sent().find((x) => x.t === "tab_paused");
  assert.ok(f, "tab_paused frame reached the wire");
  assert.strictEqual(f.tabId, 7);
});

// ---------- status must reflect a real registry (used by assertAttached) ----------
await t("status.attached reports real tabIds + agent after a proper attach", async () => {
  const env = makeEnv({ hapi: { url: "", token: "" } });
  await env.flush();
  await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" }, agent: "hermes" } });
  const s = await env.sendRuntime({ cmd: "status", args: null });
  assert.strictEqual(s.attached.length, 1);
  assert.strictEqual(s.attached[0].tabId, 7);
  assert.strictEqual(s.attached[0].agent, "hermes");
});

await t("boot connect re-announces hapiPaused tabs as tab_paused frames (status parity)", async () => {
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" }, hapiPaused: { "7": true, "9": true } });
  await env.flush();
  const paused = env.sockets[0].sent().filter((f) => f.t === "tab_paused");
  assert.deepStrictEqual(paused.map((f) => f.tabId).sort(), [7, 9], "bridge status learns the pauses on every connect");
  assert.ok(paused.every((f) => f.paused === true));
});

// ---------- v0.9.106 O1: the listener must ONLY answer offscreen-targeted messages ----------
await t("O1: untargeted SW-owned cmds (attachTab/set_gate_mode/panel_state) get NO offscreen answer", async () => {
  // chrome.runtime.sendMessage broadcasts to EVERY extension context. Pre-fix the
  // offscreen listener answered ALL of these with {unknown cmd} — and a sendResponse
  // from offscreen beats the SW's async path, so attach/pair/gate toggles were DEAD
  // in offscreen mode once the doc was alive.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  for (const cmd of ["attachTab", "detachTab", "pairBridge", "set_gate_mode", "panel_state", "approve_pending"]) {
    const r = await env.sendRuntime({ cmd, args: { tabId: 7 }, target: null });   // raw broadcast, no target field
    assert.strictEqual(r, null, cmd + ": offscreen must not answer a message it does not own (got " + JSON.stringify(r) + ")");
  }
  // And a targeted message still gets its real answer (the fix must not blunt the relay).
  const s = await env.sendRuntime({ cmd: "status" });
  assert.strictEqual(s.ok, true, "targeted status still answered");
});

// ---------- v0.9.106 O2: bridge op_cancel must reach the socket-less SW ----------
await t("O2: op_cancel frame relays to the SW (cmd op_cancel) + op_cancel_ack lands on the wire", async () => {
  // The bridge sends {t:"op_cancel", id:<rid>} when the CLI deadline fires / socket dies.
  // The SW owns no socket in offscreen mode — pre-fix this frame died in the offscreen
  // onmessage (only reannounce/run were handled), so typing ops were zombie typists.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  env.wsOnMessage(env.sockets[0], { t: "op_cancel", id: "R42" });
  await env.flush();
  const relay = env.runtimeMsgs.find((m) => m.cmd === "op_cancel");
  assert.ok(relay, "op_cancel relayed to the SW exec handler (pre-fix: frame dropped)");
  assert.strictEqual(String(relay.id), "R42", "the rid rides the relay");
  const ack = env.sockets[0].sent().find((f) => f.t === "op_cancel_ack");
  assert.ok(ack, "bridge gets its op_cancel_ack (sw-socket parity)");
  assert.strictEqual(String(ack.id), "R42");
});

// ---------- v0.9.106 O5a: detach must coerce the tabId like attach ----------
await t("O5a: detach with a STRING tabId still removes the entry and sends a NUMBER tabId frame", async () => {
  // background.js relays the bridge's raw tabId; attach already coerces Number on the wire
  // frame, detach used to pass the raw value through -> the bridge kept a phantom attach
  // under 7 while the doc deleted "7".
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" } } });
  const r = await env.sendRuntime({ cmd: "detach", args: { tabId: "7" } });   // string from the wire
  assert.strictEqual(r.ok, true);
  assert.ok(!("7" in env.session.attached), "entry removed");
  const f = env.sockets[0].sent().find((x) => x.t === "detach");
  assert.ok(f, "detach frame sent");
  assert.strictEqual(f.tabId, 7, "frame carries a NUMBER tabId (pre-fix: raw string through)");
});

// ---------- v0.9.106 O5b: setConfig with a LIVE socket must reconnect when config changed ----------
await t("O5b: setConfig with a new credential RETIRES the open socket and reconnects immediately", async () => {
  // Pre-fix: connect() guards OPEN/CONNECTING sockets, so setConfig over a live socket was a
  // silent no-op — pairing/credential rotation (and the boot relay of a NEW url) never took
  // effect until the socket died on its own.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t0" } });
  await env.flush();
  assert.strictEqual(env.sockets.length, 1, "boot-connected");
  const r = await env.sendRuntime({ cmd: "setConfig", args: { url: "ws://b", token: "t1" } });
  assert.strictEqual(r.ok, true);
  await env.flush();
  assert.strictEqual(env.sockets.length, 2, "new socket opened immediately (pre-fix: stale socket keeps the old token)");
  assert.strictEqual(env.sockets[0].readyState, 3 /* CLOSED */, "old socket retired");
  const hello = env.sockets[1].sent().find((f) => f.t === "hello");
  assert.strictEqual(hello.token, "t1", "rotated credential reaches the wire at once");
});
await t("O5b sanity: setConfig with an IDENTICAL config does NOT churn the live socket", async () => {
  // boot() relays setConfig on EVERY SW wake — identical config must not drop the bridge link.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t0", clientId: "aaaabbbbcccc", clientLabel: "L" } });
  await env.flush();
  await env.sendRuntime({ cmd: "setConfig", args: { url: "ws://b", token: "t0", client_id: "aaaabbbbcccc", label: "L" } });
  await env.sendRuntime({ cmd: "setConfig", args: { url: "ws://b", token: "t0", client_id: "aaaabbbbcccc", label: "L" } });
  await env.flush();
  assert.strictEqual(env.sockets.length, 1, "link survives identical boot relays");
});

// ---------- v0.9.106 O5c: SW-side attach registry is the single source (replaceAll sync) ----------
await t("O5c: syncAttached replaceAll rebuilds the doc registry (number-keyed, junk dropped)", async () => {
  // boot()'s prune must propagate: SW (storage.local hapi.attached) is the single source,
  // the doc's storage.session copy is a cache that gets replaced, not merged.
  const env = makeEnv({ hapi: { url: "ws://b", token: "t" } });
  await env.flush();
  await env.sendRuntime({ cmd: "attach", args: { tabId: 7, meta: { title: "T", url: "https://e.com/p", origin: "https://e.com" } } });
  const r = await env.sendRuntime({ cmd: "syncAttached", args: { attached: { "9": { title: "N", url: "https://n.com", origin: "https://n.com" } } } });
  assert.strictEqual(r.ok, true, "syncAttached handled (pre-fix: unknown cmd)");
  assert.ok(!("7" in env.session.attached), "tab 7 pruned from the doc cache by the SW replaceAll");
  assert.ok(env.session.attached["9"], "tab 9 adopted");
  const s = await env.sendRuntime({ cmd: "status" });
  assert.deepStrictEqual(s.attached.map((a) => a.tabId), [9], "status reflects the authoritative set");
});

console.log(`tests_offscreen.js: ${pass} passed${process.exitCode ? " (WITH FAILURES)" : ""}`);
})();
