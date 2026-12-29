// tests_panel_effort.js — DOM-level harness for the claude effort picker (v0.9.77).
//
// Executes the REAL panel.js + badge.js against the REAL panel.html in jsdom (chrome.* +
// WebSocket stubbed) and drives the model picker to prove the 3rd "Effort (thinking)" group:
//   - it renders only for an agent whose catalog carries effort (claude), with all five levels
//   - clicking a level persists effortSel + shows "Model · High" on the chip
//   - buildModelPick() returns {provider, id, effort} — and effort-only (id empty) still rides
//   - clearing the effort (agent-default row) returns to a model-only pick; no pick → null
//
// Run: node tests/tests_panel_effort.js   (jsdom required; skips cleanly if absent)
"use strict";
const fs = require("fs");
const path = require("path");
let JSDOM;
try { ({ JSDOM } = require("jsdom")); }
catch (_) {
  // dev-only dep; $PICKER_JSDOM = a dir containing node_modules/jsdom (same convention as tests_panel_picker)
  try { ({ JSDOM } = require(path.join(process.env.PICKER_JSDOM || ".", "node_modules", "jsdom"))); }
  catch (__) {
    console.log("SKIP tests_panel_effort — jsdom not installed");
    process.exit(0);
  }
}

const EXT = process.env.HAPI_EXT_DIR || path.join(__dirname, "..", "extension");
const html = fs.readFileSync(path.join(EXT, "panel.html"), "utf8");
const badgeJs = fs.readFileSync(path.join(EXT, "badge.js"), "utf8");
const panelJs = fs.readFileSync(path.join(EXT, "panel.js"), "utf8");
const htmlNoScripts = html.replace(/<script[^>]*>[\s\S]*?<\/script>/g, "");

const store = { hapi: { url: "ws://fake-bridge:16319", token: "t", agentPick: "claude", panelAgent: "claude" } };
const hapiListeners = [];
const sentMessages = [];
const chromeStub = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
        return out;
      },
      set: async (obj) => { for (const [k, v] of Object.entries(obj)) store[k] = JSON.parse(JSON.stringify(v)); },
    },
    onChanged: { addListener: (fn) => hapiListeners.push(fn) },
  },
  runtime: {
    id: "stub",
    sendMessage: (m) => { sentMessages.push(m); return Promise.resolve({}); },
    onMessage: { addListener: (fn) => { if (!chromeStub.runtime.onMessage._fns) chromeStub.runtime.onMessage._fns = []; chromeStub.runtime.onMessage._fns.push(fn); } },
    getURL: (p) => "chrome-extension://stub/" + p,
    openOptionsPage: () => Promise.resolve(),
  },
  tabs: { get: async () => ({}), query: async () => [], update: async () => ({}) },
  windows: { update: async () => ({}) },
};

const wsInstances = [];
class FakeWS {
  constructor(url) { this.url = url; this.readyState = 0; wsInstances.push(this);
    setTimeout(() => { this.readyState = 1; if (this.onopen) this.onopen(); }, 5); }
  send(d) { this.sent = (this.sent || []).concat([d]); }
  close() { this.readyState = 3; if (this.onclose) this.onclose(); }
}
FakeWS.OPEN = 1; FakeWS.CLOSED = 3;

const dom = new JSDOM(htmlNoScripts, { runScripts: "outside-only", url: "file://" + path.join(EXT, "panel.html"), pretendToBeVisual: true });
const { window } = dom;
window.chrome = chromeStub;
window.WebSocket = FakeWS;
// badge.js globals panel.js consumes, bridged to window (it's "use strict"); then eval panel.js and
// bridge the two v0.9.77 functions we assert on (same eval scope → always in scope).
window.eval(badgeJs + "\n;window.modelChipVisible=modelChipVisible;window.modelCatalogStale=modelCatalogStale;window.taskVisibleForAgent=taskVisibleForAgent;window.lockoutLeaveTask=lockoutLeaveTask;window.emojiOnStyle=emojiOnStyle;");
window.eval(panelJs + "\n;window.__bMP=(typeof buildModelPick==='function')?buildModelPick:undefined;");

const $ = (id) => window.document.getElementById(id);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log("  ok " + name);
  else { failures++; console.error("FAIL " + name + (detail ? " — " + detail : "")); }
}
function click(el) { el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })); }
function sendSW(m) { (chromeStub.runtime.onMessage._fns || []).forEach((fn) => fn({ t: "hapi_chat", m }, {}, () => {})); }
// model/effort row label span is a BARE <span> (not .nm — only agent rows use .nm). Pick the span that
// is neither the ✓ marker (.mk) nor the raw-id (.mid).
function lbl(r) { const s = r.querySelector("span:not(.mk):not(.mid)"); return s ? s.textContent : ""; }

const CLAude_CATALOG = {
  providers: [{ provider: "claude", label: "Claude (subscription)", models: ["claude-opus-5-5", "claude-sonnet-5-5"], live: false }],
  default: { model: "claude-opus-5-5" },
  effort: { flag: "--effort", levels: [
    { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" },
    { value: "xhigh", label: "Extra" }, { value: "max", label: "Max", note: "4x usage" } ] },
};

(async () => {
  await tick(80);
  const ws = wsInstances[0];
  if (!ws) { console.error("FAIL no control WS opened"); process.exit(1); }
  ws.onmessage({ data: JSON.stringify({ t: "welcome", agents: ["hermes", "claude"], default_agent: "hermes", cloud_agents: ["claude"] }) });
  await tick(20);
  sendSW({ t: "chat_tasks", tasks: [] });
  await tick(20);
  sendSW({ t: "model_catalog", catalog: CLAude_CATALOG, agent: "claude" });
  await tick(40);

  check("chip visible for claude (catalog present)", $("model_btn").style.display !== "none");

  // open the model picker
  click($("model_btn")); await tick(20);
  check("model popover opens", $("model_pop").classList.contains("open"));

  // the 3rd group: Effort
  const groups = [...$("model_list").querySelectorAll(".mp_group")];
  const effGroup = groups.find((g) => { const h = g.querySelector(".mp_ghead"); return h && h.textContent.includes("Effort"); });
  check("Effort (thinking) group renders", !!effGroup);
  const effRows = effGroup ? [...effGroup.querySelectorAll(".mp_row")] : [];
  check("Effort group has default + 5 levels (6 rows)", effRows.length === 6, "got " + effRows.length);
  const effLabels = effRows.map((r) => lbl(r).trim());
  check("Effort labels: Extra (xhigh) + Max present", effLabels.includes("Extra") && effLabels.includes("Max") && effLabels.includes("Low"), JSON.stringify(effLabels));

  // v0.9.77-review FX4: the Max level's "4x usage" note is emitted by the catalog (turns.py) and must
  // actually render — pre-fix effortRow() had no note param, so the cost warning was dead data.
  const maxRow = effRows.find((r) => lbl(r).trim() === "Max");
  check("FX4: Max row renders the '4x usage' note", !!maxRow && maxRow.textContent.includes("4x usage"), "got " + (maxRow ? maxRow.textContent : "no Max row"));
  check("FX4: Max row tooltip carries the note", !!maxRow && (maxRow.title || "").includes("4x usage"), "title=" + (maxRow ? maxRow.title : "n/a"));

  // pick a model first (opus by raw id)
  const opusRow = [...$("model_list").querySelectorAll(".mp_row")].find((r) => { const m = r.querySelector(".mid"); return m && m.textContent.trim() === "claude-opus-5-5"; });
  check("opus model row present", !!opusRow);
  if (opusRow) { click(opusRow); await tick(20); }
  check("chip shows model, no effort suffix yet", $("model_lbl").textContent.includes("opus") && !$("model_lbl").textContent.includes("·"), "got " + $("model_lbl").textContent);

  // open again, pick the "High" effort level
  click($("model_btn")); await tick(20);
  const effGroup2 = [...$("model_list").querySelectorAll(".mp_group")].find((g) => { const h = g.querySelector(".mp_ghead"); return h && h.textContent.includes("Effort"); });
  const highRow = effGroup2 ? [...effGroup2.querySelectorAll(".mp_row")].find((r) => lbl(r).trim() === "High") : null;
  check("High effort row present", !!highRow);
  if (highRow) { click(highRow); await tick(30); }
  check("effortSel persisted to storage as 'high'", store.hapi.effortSel === "high", "got " + JSON.stringify(store.hapi.effortSel));
  check("chip now shows 'Model · High'", $("model_lbl").textContent.includes("·") && $("model_lbl").textContent.includes("High"), "got " + $("model_lbl").textContent);

  // buildModelPick: model + effort
  let pick = window.__bMP();
  check("buildModelPick: {provider,id,effort} all set",
    pick && pick.provider === "claude" && pick.id === "claude-opus-5-5" && pick.effort === "high", JSON.stringify(pick));

  // effort-only: clear the model pick (agent-default model row) but keep the effort
  click($("model_btn")); await tick(20);
  const defaultModelRow = [...$("model_list").querySelectorAll(".mp_row")].find((r) => {
    const mid = r.querySelector(".mid");
    return (!mid || !mid.textContent.trim()) && lbl(r).includes("default");
  });
  check("agent-default model row present", !!defaultModelRow);
  if (defaultModelRow) { click(defaultModelRow); await tick(20); }
  pick = window.__bMP();
  check("buildModelPick: effort-only (id empty) still rides",
    pick && pick.id === "" && pick.effort === "high", JSON.stringify(pick));
  check("chip shows 'Effort: High' when no model picked", $("model_lbl").textContent.includes("Effort") && $("model_lbl").textContent.includes("High"), "got " + $("model_lbl").textContent);

  // clear the effort too (agent-default effort row) → back to a model-only / null pick
  click($("model_btn")); await tick(20);
  const effGroup3 = [...$("model_list").querySelectorAll(".mp_group")].find((g) => { const h = g.querySelector(".mp_ghead"); return h && h.textContent.includes("Effort"); });
  const defaultEffortRow = effGroup3 ? [...effGroup3.querySelectorAll(".mp_row")].find((r) => { const mid = r.querySelector(".mid"); return (!mid || !mid.textContent.trim()); }) : null;
  check("agent-default effort row present", !!defaultEffortRow);
  if (defaultEffortRow) { click(defaultEffortRow); await tick(30); }
  check("clearing effort deletes the storage entry", !("effortSel" in store.hapi) || store.hapi.effortSel === "", "got " + JSON.stringify(store.hapi.effortSel));
  pick = window.__bMP();
  check("buildModelPick: no model + no effort → null (byte-exact send)", pick === null, JSON.stringify(pick));

  // v0.9.77-review FX3: effort must NOT ride a turn when the current catalog has no effort group.
  // effortSel persists across catalog changes (the model_catalog handler resets modelSel but NOT
  // effortSel), so after a no-effort catalog arrives, buildModelPick must drop the leftover effort
  // pick — a non-claude turn can't run --effort (whitelist keeps it out of argv, but the turn log
  // would otherwise show a bogus effort=). Re-pick effort on claude, then a no-effort catalog arrives.
  click($("model_btn")); await tick(20);
  const effGroupFX3 = [...$("model_list").querySelectorAll(".mp_group")].find((g) => { const h = g.querySelector(".mp_ghead"); return h && h.textContent.includes("Effort"); });
  const highRowFX3 = effGroupFX3 ? [...effGroupFX3.querySelectorAll(".mp_row")].find((r) => lbl(r).trim() === "High") : null;
  if (highRowFX3) { click(highRowFX3); await tick(30); }
  check("FX3 premise: effortSel=high rides while the catalog has effort",
    store.hapi.effortSel === "high" && window.__bMP() && window.__bMP().effort === "high",
    "effortSel=" + store.hapi.effortSel + " pick=" + JSON.stringify(window.__bMP()));
  // a catalog WITHOUT the effort group arrives for the same agent (simulates the agent switch to a
  // non-effort agent whose catalog carries no effort); modelSel stays, effortSel persists but must be gated
  sendSW({ t: "model_catalog", catalog: { providers: [{ provider: "claude", label: "Claude (no effort)", models: ["claude-opus-5-5", "claude-sonnet-5-5"], live: false }], default: { model: "claude-opus-5-5" } }, agent: "claude" });
  await tick(40);
  pick = window.__bMP();
  check("FX3: no effort group in the new catalog → effort NOT forwarded (effortSel is gated)",
    !pick || pick.effort === "", "pick=" + JSON.stringify(pick));

  console.log(failures ? "\n" + failures + " FAILURE(S)" : "\nALL PANEL EFFORT TESTS PASSED");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(2); });
