// tests_panel_picker.js — DOM-level regression harness for the agent picker (v0.9.75).
//
// the user's field report (0.9.74): lockout worked (claude-only task list) but "stuck on claude
// no matter what I click" — clicking a DIFFERENT agent row in the picker did nothing. Static
// analysis of panel.js/panel.html found nothing wrong, so this harness executes the REAL
// panel.js + badge.js against the REAL panel.html in jsdom, with chrome.* + WebSocket stubbed,
// and plays the exact click sequence the user did.
//
// Run: node tests/tests_panel_picker.js   (jsdom required — see require block below)
"use strict";
const fs = require("fs");
const path = require("path");
// jsdom is a dev-only dep (not in package.json — there is none): try a local install first,
// then the known scratch location. If neither exists, skip cleanly (exit 0) so the plain-node
// suite stays green on machines without it.
// jsdom is optional: bare require first, then $PICKER_JSDOM (a dir containing node_modules/jsdom).
let JSDOM;
try { ({ JSDOM } = require("jsdom")); } catch (e) {}
if (!JSDOM && process.env.PICKER_JSDOM) {
  try { ({ JSDOM } = require(require("path").join(process.env.PICKER_JSDOM, "node_modules/jsdom"))); } catch (e) {}
}
if (!JSDOM) {
  console.log("SKIP tests_panel_picker — jsdom not installed (npm i jsdom, or set PICKER_JSDOM to a dir with node_modules/jsdom)");
  process.exit(0);
}

const EXT = process.env.HAPI_EXT_DIR || path.join(__dirname, "..", "extension");
const html = fs.readFileSync(path.join(EXT, "panel.html"), "utf8");
const badgeJs = fs.readFileSync(path.join(EXT, "badge.js"), "utf8");
const panelJs = fs.readFileSync(path.join(EXT, "panel.js"), "utf8");

// Strip any <script> tags from the HTML — we eval the JS ourselves after stubbing chrome.
const htmlNoScripts = html.replace(/<script[^>]*>[\s\S]*?<\/script>/g, "");

// ---- stubs -----------------------------------------------------------------
const store = { hapi: { url: "ws://fake-bridge:16319", token: "t", agentPick: "claude", panelAgent: "claude" } };
const hapiListeners = [];   // chrome.runtime.onMessage handlers (SW forwarding path)
const sentMessages = [];    // chrome.runtime.sendMessage calls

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
  tabs: {
    get: async () => ({}),
    query: async () => [],
    update: async () => ({}),
  },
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
// Real panel.html loads these as classic <script> tags (globals). window.eval of a "use strict"
// file keeps declarations eval-scoped, so bridge the ones panel.js consumes to window explicitly.
window.eval(badgeJs + "\n;window.modelChipVisible=modelChipVisible;window.modelCatalogStale=modelCatalogStale;window.taskVisibleForAgent=taskVisibleForAgent;window.lockoutLeaveTask=lockoutLeaveTask;window.emojiOnStyle=emojiOnStyle;");
window.eval(panelJs);

// ---- helpers ---------------------------------------------------------------
const $ = (id) => window.document.getElementById(id);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log("  ok " + name);
  else { failures++; console.error("FAIL " + name + (detail ? " — " + detail : "")); }
}
function click(el) { el.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })); }
function sendSW(m) {   // the SW wraps every bridge frame: {t:"hapi_chat", m:<bridge frame>}
  (chromeStub.runtime.onMessage._fns || []).forEach((fn) => fn({ t: "hapi_chat", m }, {}, () => {}));
}
function agentRows() {
  return [...$("agent_pop").querySelectorAll(".mp_row")].map((r) => ({
    row: r, text: (r.querySelector(".nm") ? r.querySelector(".nm").textContent : r.textContent).trim(),
  }));
}
function taskRows() {
  return [...$("task_menu").querySelectorAll(".item, .trow, [class*='task']")].map((r) => r.textContent.trim());
}

(async () => {
  await tick(80);   // init IIFE: storage reads, ctlConnect

  // welcome frame on the direct control WS (carries agents + default + cloud markers)
  const ws = wsInstances[0];
  if (!ws) { console.error("FAIL no control WS opened"); process.exit(1); }
  ws.onmessage({ data: JSON.stringify({ t: "welcome", agents: ["hermes", "opencode", "claude", "gemini"], default_agent: "hermes", cloud_agents: ["claude", "gemini"] }) });
  await tick(20);

  // chat_tasks via SW forwarding (task stamps — the lockout input)
  sendSW({ t: "chat_tasks", tasks: [
    { title: "Hermes 2", agent: "hermes", last_active: 2 },
    { title: "Claude", agent: "claude", last_active: 1 },
  ] });
  await tick(20);

  // model catalog null-for-claude (the boot context, since stored agentPick=claude)
  sendSW({ t: "model_catalog", catalog: null, agent: "claude" });
  await tick(20);

  // ============ TEST 1: boot state — restored pick claude, no task (draft) ====
  const lbl0 = $("agent_lbl").textContent;
  check("boot: chip shows restored pick 'claude'", lbl0 === "claude", "got: " + lbl0);
  const rows0 = agentRows().map((r) => r.text);
  check("boot: picker has 4 agent rows", rows0.filter((t) => !t.startsWith("Agent (")).length === 4, JSON.stringify(rows0));
  check("boot: claude row is marked sel", agentRows().find((r) => r.text.startsWith("claude")) && $("agent_pop").querySelector(".mp_row.sel") && $("agent_pop").querySelector(".mp_row.sel").querySelector(".nm").textContent.trim().startsWith("claude"));

  // task menu locked to claude (0.9.74 behavior)
  click($("task_btn")); await tick(10);
  const menuItems0 = [...$("task_menu").children].map((c) => c.textContent.trim()).filter(Boolean);
  check("boot: task menu shows ONLY the claude task", menuItems0.length === 1 && menuItems0[0].includes("Claude"), JSON.stringify(menuItems0));
  click($("task_btn")); await tick(10);   // close menu

  // ============ TEST 2: THE BUG — click a DIFFERENT agent row (hermes) =======
  click($("agent_btn")); await tick(10);
  check("picker: opens on click", $("agent_pop").classList.contains("open"));
  const hermesRow = agentRows().find((r) => r.text.startsWith("hermes"));
  check("picker: hermes row exists", !!hermesRow);
  if (hermesRow) {
    click(hermesRow.row);
    await tick(30);   // storage RMW chain
    const lbl1 = $("agent_lbl").textContent;
    check("BUG-2: clicking hermes row switches the chip to 'hermes'", lbl1 === "hermes", "got: " + lbl1);
    check("BUG-2: storage agentPick persisted as hermes", store.hapi.agentPick === "hermes", "got: " + store.hapi.agentPick);
    check("BUG-2: storage panelAgent persisted as hermes (single combined write)", store.hapi.panelAgent === "hermes", "got: " + store.hapi.panelAgent);
    // task menu now shows hermes tasks only
    click($("task_btn")); await tick(10);
    const menuItems1 = [...$("task_menu").children].map((c) => c.textContent.trim()).filter(Boolean);
    check("BUG-2: task menu now shows ONLY the hermes task", menuItems1.length === 1 && menuItems1[0].includes("Hermes 2"), JSON.stringify(menuItems1));
    click($("task_btn")); await tick(10);
  }

  // ============ TEST 3: the RELEASE ROW (v0.9.75) ============================
  click($("agent_btn")); await tick(10);
  const defRow = agentRows().find((r) => r.text.startsWith("Agent ("));
  check("release: 'Agent (hermes)' row exists in picker", !!defRow, JSON.stringify(agentRows().map((r) => r.text)));
  if (defRow) {
    click(defRow.row);
    await tick(30);
    const lbl2 = $("agent_lbl").textContent;
    check("release: chip back to 'Agent (hermes)' (no pick)", lbl2 === "Agent (hermes)", "got: " + lbl2);
    check("release: storage agentPick cleared", store.hapi.agentPick === "", "got: " + JSON.stringify(store.hapi.agentPick));
    click($("task_btn")); await tick(10);
    const taskRows2 = [...$("task_menu").querySelectorAll(".item")].map((r) => r.textContent.trim());
    check("release: FULL task list returns (both agents' tasks)",
      taskRows2.length === 2 && taskRows2.some((t) => t.includes("Hermes 2")) && taskRows2.some((t) => t.includes("Claude")),
      JSON.stringify(taskRows2));
    click($("task_btn")); await tick(10);
  }

  // ============ TEST 4: pick claude while ON the hermes task ===============
  click($("task_btn")); await tick(10);
  const h2row = [...$("task_menu").querySelectorAll(".item, [class*='row']")].find((r) => r.textContent.includes("Hermes 2"));
  if (h2row) { click(h2row); await tick(20); }
  const lbl3 = $("task_lbl") ? $("task_lbl").textContent : $("task_btn").textContent;
  check("task: on hermes2 now (label mentions it)", String(lbl3).includes("Hermes 2"), "got: " + lbl3);
  click($("agent_btn")); await tick(10);
  const claudeRow = agentRows().find((r) => r.text.startsWith("claude"));
  if (claudeRow) {
    click(claudeRow.row);
    await tick(30);
    check("lockout: picking claude on hermes2 drops to draft", !String($("task_btn").textContent).includes("Hermes 2"), "got: " + $("task_btn").textContent);
  }

  console.log(failures ? "\n" + failures + " FAILURE(S)" : "\nALL PANEL PICKER TESTS PASSED");
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(2); });
