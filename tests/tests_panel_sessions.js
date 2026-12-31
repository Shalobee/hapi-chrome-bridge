// tests_panel_sessions.js — v0.9.117 panel session model (jsdom, real panel.js).
//
// With the v0.9.117 bridge fan-out, EVERY session's chat frames now reach EVERY browser's
// panel. That is only safe if a panel renders frames for ITS current session alone — and per
// the user's confirmed design (fact #488): a panel opens its OWN session by default; adopting
// an existing one is the explicit task-list attach.
//
//   T1  chat_status for a FOREIGN session is dropped (no turn bubble, no face hijack)
//   T2  a fresh panel boots as a DRAFT — it does not auto-adopt hapi_last_task
//   T3  a draft panel still LEARNS its own new task name from the first session frame
//       (name resolution must survive the filter)
//   T4  own-session frames keep flowing (regression pin for the filter)
//
// T1/T2 FAIL against pre-117 panel.js (no filter; boot restores last task).
// Run: node tests/tests_panel_sessions.js   (jsdom via PICKER_JSDOM; skips cleanly if absent)
"use strict";
const fs = require("fs");
const path = require("path");
let JSDOM;
try { ({ JSDOM } = require("jsdom")); }
catch (_) {
  try { ({ JSDOM } = require(path.join(process.env.PICKER_JSDOM || ".", "node_modules", "jsdom"))); }
  catch (__) { console.log("SKIP tests_panel_sessions — jsdom not installed"); process.exit(0); }
}

const EXT = process.env.HAPI_EXT_DIR || path.join(__dirname, "..", "extension");
const html = fs.readFileSync(path.join(EXT, "panel.html"), "utf8");
const badgeJs = fs.readFileSync(path.join(EXT, "badge.js"), "utf8");
const panelJs = fs.readFileSync(path.join(EXT, "panel.js"), "utf8");
const htmlNoScripts = html.replace(/<script[^>]*>[\s\S]*?<\/script>/g, "");

const store = {
  hapi: { url: "ws://fake-bridge:16319", token: "t", agentPick: "hermes", panelAgent: "hermes" },
  hapi_last_task: "old-task",   // a panel in this browser previously worked "old-task"
};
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
    onChanged: { addListener: () => {} },
  },
  runtime: {
    id: "stub",
    sendMessage: () => Promise.resolve({}),
    onMessage: { addListener: (fn) => { (chromeStub.runtime.onMessage._fns = chromeStub.runtime.onMessage._fns || []).push(fn); } },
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
window.eval(badgeJs + "\n;window.modelChipVisible=modelChipVisible;window.modelCatalogStale=modelCatalogStale;window.taskVisibleForAgent=taskVisibleForAgent;window.lockoutLeaveTask=lockoutLeaveTask;window.emojiOnStyle=emojiOnStyle;");
window.eval(panelJs);

const $ = (id) => window.document.getElementById(id);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log("  ok " + name);
  else { failures++; console.error("FAIL " + name + (detail ? " — " + detail : "")); }
}

(async () => {
  await tick(80);
  const ws = wsInstances[0];
  if (!ws) { console.error("FAIL no control WS opened"); process.exit(1); }
  ws.onmessage({ data: JSON.stringify({ t: "welcome", agents: ["hermes"], default_agent: "hermes", cloud_agents: [] }) });
  await tick(30);

  // T2: fresh panel = own (draft) session, never an auto-adopted old task
  check("T2 fresh panel boots as DRAFT (task btn shows agent, not hapi_last_task)",
        !$("task_btn").textContent.includes("old-task"),
        `task_btn="${$("task_btn").textContent}"`);

  // Display frames arrive via the SW relay (chrome.runtime -> hapi_chat), the real production door
  const sendSW = (m) => { (chromeStub.runtime.onMessage._fns || []).forEach((fn) => fn({ t: "hapi_chat", m }, {}, () => {})); };

  // T3: first frame of a NEW session names itself into the draft panel
  sendSW({ t: "chat_status", session: "taskA", frames: ["AAA"], interval_ms: 400 });
  await tick(40);
  check("T3 draft learns its session name from the first frame",
        $("task_btn").textContent.includes("taskA"), `task_btn="${$("task_btn").textContent}"`);
  const kidsA = $("chat").children.length;
  check("T3 own turn bubble created", kidsA >= 1);

  // T1: FOREIGN session frames must not touch this panel
  sendSW({ t: "chat_status", session: "taskB", frames: ["FOREIGN★"], interval_ms: 400 });
  await tick(60);
  const face = $("chat").querySelector(".face");
  check("T1 foreign chat_status creates no turn bubble",
        $("chat").children.length === kidsA, `children ${kidsA} -> ${$("chat").children.length}`);
  check("T1 foreign chat_status cannot hijack the face (kaomoji cross-talk)",
        !face || !face.textContent.includes("FOREIGN★"), `face="${face && face.textContent}"`);
  check("T1 foreign frame does not rename the task",
        $("task_btn").textContent.includes("taskA") && !$("task_btn").textContent.includes("taskB"));

  // T4: own-session frames keep flowing
  sendSW({ t: "chat_reply", session: "taskA", delta: "hello-self" });
  await tick(30);
  check("T4 own-session delta still renders",
        $("chat").textContent.includes("hello-self"));
  sendSW({ t: "chat_reply", session: "taskB", delta: "SHOULD-NOT-APPEAR" });
  await tick(30);
  check("T4 foreign delta dropped",
        !$("chat").textContent.includes("SHOULD-NOT-APPEAR"));

  console.log(`\n${failures ? "FAILS: " + failures : "ALL PANEL SESSION CHECKS PASSED"}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e && e.stack || e); process.exit(2); });
