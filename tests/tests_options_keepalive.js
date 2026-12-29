// Hapi Chrome Bridge — options page "Keep-alive (Memory Saver)" tests (v0.9.70 scope).
// Plain node, no deps:
//   node tests_options_keepalive.js
// v0.9.70 hotfix: the section is now a signpost (explainer + deep-link button). The v0.9.69
// local domain list + copy UI was removed at the user's review — it looked like it wrote to
// Chrome, and Chrome's own "Add a site" dialog already lists open tabs with checkboxes.
// So this suite exercises: (1) the exact settings deep-link args, (2) the one-time prune of
// the orphaned hapi.keepalive key the v0.9.69 first-run seed left in user storage (RMW —
// gate/tabMode must survive), and (3) clearly-labeled SOURCE-LEVEL ABSENCE checks proving
// the manager UI is actually gone (presence-only checks would pass on the old code too).
// options.js is a DOM script, so the test installs minimal browser stubs (document / chrome /
// navigator / location / history) BEFORE requiring it — via its Node test-hook export.
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");

// ---------------- minimal browser environment ----------------
function makeEl() {
  return {
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    style: {}, dataset: {}, value: "", textContent: "", hidden: false,
    checked: false, disabled: false, title: "", className: "", type: "",
    children: [], onclick: null, onchange: null,
    addEventListener() {}, appendChild(c) { this.children.push(c); }, focus() {},
    innerHTML: "",
  };
}
const els = {};
global.document = {
  getElementById: (id) => (els[id] = els[id] || makeEl()),
  createElement: () => makeEl(),
  querySelectorAll: () => [],
  body: makeEl(),
  execCommand: () => true,
};
const storageData = {};
const tabCreateCalls = [];
global.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in storageData) out[k] = JSON.parse(JSON.stringify(storageData[k]));
        return out;
      },
      set: async (obj) => { for (const k of Object.keys(obj)) storageData[k] = JSON.parse(JSON.stringify(obj[k])); },
    },
  },
  runtime: { sendMessage: async () => ({ ok: true }) },
  tabs: { create: (o) => { tabCreateCalls.push(JSON.parse(JSON.stringify(o))); return { id: 999 }; } },
};
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => {} } }, configurable: true });
global.location = { hash: "#options" };
global.history = { replaceState() {} };

const opts = require("../extension/options.js");

// ---------------- harness ----------------
let n = 0;
async function t(name, fn) {
  n++;
  try { await fn(); console.log("  ok " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; }
}

const HTML = fs.readFileSync(path.join(__dirname, "..", "extension", "options.html"), "utf8");
const JS = fs.readFileSync(path.join(__dirname, "..", "extension", "options.js"), "utf8");

(async () => {
  // ---- deep link: EXACT url + args (the one button that matters) ----
  await t("open-settings calls chrome.tabs.create with EXACTLY {url:'chrome://settings/performance', active:true}", async () => {
    tabCreateCalls.length = 0;
    opts.kaOpenSettings();
    assert.strictEqual(tabCreateCalls.length, 1);
    assert.deepStrictEqual(tabCreateCalls[0], { url: "chrome://settings/performance", active: true });
  });

  // ---- legacy prune: the v0.9.69 first-run seed wrote hapi.keepalive into user storage;
  //      v0.9.70 never reads it — the prune removes it without clobbering anything else ----
  await t("prune removes orphaned hapi.keepalive; gate + tabMode keys SURVIVE (RMW)", async () => {
    for (const k of Object.keys(storageData)) delete storageData[k];
    storageData.hapi = { gate: { mode: "ask" }, tabMode: "isolated", keepalive: ["etsy.com", "github.com", "printify.com"] };
    await opts.kaPruneLegacy();
    assert.ok(!("keepalive" in storageData.hapi), "keepalive key should be gone, got " + JSON.stringify(storageData.hapi));
    assert.deepStrictEqual(storageData.hapi.gate, { mode: "ask" }, "hapi.gate must survive");
    assert.strictEqual(storageData.hapi.tabMode, "isolated", "hapi.tabMode must survive");
  });
  await t("prune no-op when hapi.keepalive absent — data unchanged", async () => {
    for (const k of Object.keys(storageData)) delete storageData[k];
    storageData.hapi = { gate: { mode: "auto" } };
    const before = JSON.stringify(storageData.hapi);
    await opts.kaPruneLegacy();
    assert.strictEqual(JSON.stringify(storageData.hapi), before, "storage must be untouched");
  });
  await t("prune no-op when hapi key absent — does not CREATE a new hapi key", async () => {
    for (const k of Object.keys(storageData)) delete storageData[k];
    await opts.kaPruneLegacy();
    assert.ok(!("hapi" in storageData), "prune must not create an hapi key, got " + JSON.stringify(storageData.hapi));
  });

  // ---- SOURCE-LEVEL ABSENCE: the manager UI is actually gone (these FAIL on pre-fix v0.9.69 code) ----
  await t("SOURCE ABSENCE: options.html has no ka_sites / ka_new / ka_add ids and no Copy button", async () => {
    for (const id of ['id="ka_sites"', 'id="ka_new"', 'id="ka_add"']) {
      assert.ok(!HTML.includes(id), "options.html still contains " + id + " — manager UI not removed");
    }
    assert.ok(!/>\s*Copy\s*</.test(HTML), "options.html still has a Copy button");
  });
  await t("SOURCE ABSENCE: options.js has no KA_DEFAULTS / normalize / dedupe / render / copy / add / remove symbols", async () => {
    for (const sym of ["KA_DEFAULTS", "kaNormalize", "kaIsDup", "kaResolveList", "renderKeepalive", "copyDomain", "loadKeepalive", "kaAdd", "kaRemove"]) {
      assert.ok(!JS.includes(sym), "options.js still references " + sym + " — manager logic not removed");
    }
  });

  // ---- SOURCE-LEVEL PRESENCE: the signpost survives ----
  await t("SOURCE PRESENCE: options.html keeps the h2 header + ka_open button", async () => {
    assert.ok(HTML.includes("<h2>Keep-alive (Memory Saver)</h2>"), "section header missing");
    assert.ok(HTML.includes('id="ka_open"'), "ka_open button missing");
  });
  await t("SOURCE PRESENCE: options.js keeps the exact chrome://settings/performance URL + ka_open wiring", async () => {
    assert.ok(JS.includes('"chrome://settings/performance"'), "exact chrome:// URL string missing");
    assert.ok(JS.includes('$("ka_open")'), "ka_open click wiring missing");
  });

  console.log(process.exitCode ? `keepalive options tests (v0.9.70 scope): ${n} ran, FAILURES` : `keepalive options tests (v0.9.70 scope): ${n}/${n} passed`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error("test harness error: " + (e && e.stack || e)); process.exit(1); });
