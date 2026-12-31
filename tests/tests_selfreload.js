// v0.9.115 self-reload unit tests — runs the REAL selfReloadCheck text from
// extension/background.js against mocks (no Chrome needed):
//   node tests_selfreload.js
// Red at base: base background.js has no selfReloadCheck -> extraction throws.
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
const m = src.match(/async function selfReloadCheck\(\)[\s\S]*?\n}\n/);
if (!m) { console.error("FAIL: selfReloadCheck not present in background.js (base?)"); process.exit(1); }
const fnSrc = m[0];

let n = 0;
async function t(name, fn) {
  n++;
  try { await fn(); console.log("  ok " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

function harness({ diskVersion, curVersion, attached, dbgAttached, fetchOk, fetchThrow,
                   chatRunning, gateCount, bootPendingAttached }) {
  const state = { reloaded: 0, logs: [] };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: curVersion }),
      getURL: (p) => "chrome-extension://abc/" + p,
      reload: () => { state.reloaded++; },
    },
  };
  const sw = { attached: attached || {}, chatState: { running: !!chatRunning, session: "" } };
  const gateQueue = { size: gateCount || 0 };
  const cdpAttached = new Set((dbgAttached || []).map(Number));   // the SW's own live CDP-session set
  const swLog = (s) => state.logs.push(String(s));
  const fetch = async () => {
    if (fetchThrow) throw new Error("network down");
    if (fetchOk === false) return { ok: false };
    return { ok: true, json: async () => ({ version: diskVersion }) };
  };
  // Cold-wake simulation: boot() hydration lands ASYNC and is what actually populates
  // sw.attached from chrome.storage. Until it resolves, sw.attached is legitimately {}.
  const ensureBoot = () => bootPendingAttached
    ? new Promise((res) => setTimeout(() => {
        for (const tid of Object.keys(bootPendingAttached)) sw.attached[tid] = bootPendingAttached[tid];
        res();
      }, 30))
    : Promise.resolve();
  const f = new Function("chrome", "sw", "cdpAttached", "swLog", "fetch", "swVerCheckAt", "ensureBoot", "gateQueue",
                         fnSrc + "\nreturn selfReloadCheck;")(chrome, sw, cdpAttached, swLog, fetch, 0, ensureBoot, gateQueue);
  return { f, state };
}

(async () => {
  await t("version drift + fully idle -> reload fires", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {}, dbgAttached: [] });
    await f();
    assert.strictEqual(state.reloaded, 1, "expected exactly one reload");
    assert.ok(state.logs.some((l) => /idle, self-reloading/.test(l)), "decision logged");
  });

  await t("same version -> no reload, no log noise", async () => {
    const { f, state } = harness({ diskVersion: "0.9.114", curVersion: "0.9.114", attached: {}, dbgEntries: [] });
    await f();
    assert.strictEqual(state.reloaded, 0);
    assert.strictEqual(state.logs.length, 0);
  });

  await t("attached tab -> DEFERS (never yanks a live session)", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: { "12": { url: "x" } }, dbgEntries: [] });
    await f();
    assert.strictEqual(state.reloaded, 0, "must not reload while attached");
    assert.ok(state.logs.some((l) => /deferring reload/.test(l)), "defer logged");
  });

  await t("debugger entry (transient op attach) -> DEFERS", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {}, dbgAttached: [5] });
    await f();
    assert.strictEqual(state.reloaded, 0, "must not interrupt an in-flight op");
    assert.ok(state.logs.some((l) => /deferring reload/.test(l)));
  });

  await t("fetch failure / bad response -> never reloads, never throws", async () => {
    const a = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", fetchOk: false });
    await a.f();
    assert.strictEqual(a.state.reloaded, 0);
    const b = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", fetchThrow: true });
    await b.f();
    assert.strictEqual(b.state.reloaded, 0);
    assert.ok(b.state.logs.some((l) => /version check failed/.test(l)));
  });

  await t("throttle: immediate second call within 30s is a no-op", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {}, dbgEntries: [] });
    await f();
    const first = state.reloaded;
    await f();
    assert.strictEqual(state.reloaded, first, "second call must be throttled");
  });

  // v0.9.116 hardening (external review: agy CRITICAL#1 + claude MEDIUM):
  await t("cold SW wake: boot hydration still in flight with attached tabs -> MUST NOT reload", async () => {
    // The alarm can wake a cold SW whose sw.attached is still {} because boot() has not
    // resolved yet. If the version check races ahead of hydration, the reload yanks
    // tabs that ARE attached (persisted state says so). selfReloadCheck must await
    // ensureBoot() before consulting the idle guard.
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {},
                                   bootPendingAttached: { "77": { url: "https://example.com" } } });
    await f();
    assert.strictEqual(state.reloaded, 0, "must not reload while hydration pending attached tabs");
    assert.ok(state.logs.some((l) => /deferring reload/.test(l)), "defer logged after hydration");
  });

  await t("agent chat turn running -> DEFERS", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {}, chatRunning: true });
    await f();
    assert.strictEqual(state.reloaded, 0, "mid-turn reload loses the streaming turn + panel context");
    assert.ok(state.logs.some((l) => /deferring reload/.test(l)));
  });

  await t("pending approval gate -> DEFERS", async () => {
    const { f, state } = harness({ diskVersion: "9.9.9", curVersion: "0.9.114", attached: {}, gateCount: 1 });
    await f();
    assert.strictEqual(state.reloaded, 0, "reload would drop the in-memory gate and orphan the CLI caller");
    assert.ok(state.logs.some((l) => /deferring reload/.test(l)));
  });

  await t("keepalive alarm registered UNCONDITIONALLY (offscreen installs included)", async () => {
    // agy CRITICAL#1: the create sat inside the NON-offscreen boot branch, so an
    // offscreen-mode install never registered the alarm -> selfReloadCheck never fired
    // -> the zero-click update story silently dies the day Chrome enables offscreen.
    const am = src.match(/function ensureKeepaliveAlarm\(\)\s*\{[\s\S]*?\n\}/);
    if (!am) throw new Error("ensureKeepaliveAlarm() not present — alarm registration is still branch-gated");
    let created = 0;
    const chrome = { alarms: { create: (name, opts) => { if (name === "hapi-keepalive" && opts && opts.periodInMinutes <= 0.5) created++; } } };
    new Function("chrome", am[0] + "\nensureKeepaliveAlarm();")(chrome);
    assert.strictEqual(created, 1, "alarm must be created");
    // and it must be called on EVERY SW wake, not inside a HAS_OFFSCREEN-conditional branch:
    const call = src.match(/^ensureKeepaliveAlarm\(\);/m);
    if (!call) throw new Error("ensureKeepaliveAlarm() is not a top-level (unconditional) call");
  });

  console.log(`\n${n} self-reload checks`);
})();
