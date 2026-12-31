// Hapi Chrome Bridge — side panel (Phase 2)
// Chat-first layout: status strip + task bar + chat (main surface) + collapsed Details.
// Tasks = named Hermes sessions on the Pi (option b). session="" → bridge auto-names
// from the first message; every reply frame carries the resolved name back, so the
// panel learns it without a round-trip of its own.
// Working indicator: frames ride the protocol from the agent adapter
// (chat_status.frames / interval_ms) — each future agent ships whatever IT uses.
// Fallback when an adapter sends no frames: CSS pulsing dots.
"use strict";
const $ = (id) => document.getElementById(id);
const FEED_CAP = 50;   // max feed rows kept in the DOM
const CHAT_CAP = 80;   // max chat messages kept in the DOM

let tabOrigin = {};    // tabId -> origin, refreshed with each status poll
let feedReady = false; // journal history rendered on first successful state pull
// v0.9.13 tab anchoring: the tab active in THIS window — stamped onto every chat frame so
// the agent knows what "here/this page" means without guessing. Pulled at send time (and
// shown in the status strip) rather than tracked via listeners: nothing to lose on reload.
let viewingTab = null; // {tabId, title, url} or null

// ---- task state ----
let currentTask = "";  // "" = new-task draft until the bridge resolves a name
let taskList = [];     // [{id,title,last_active}] from chat_tasks frames
let taskNotify = {};   // v1 polish 3/4: hapi.taskNotify map {session: true} — per-task completion bell, from panel_state

// ---- last-task persistence (v0.8.2) ----
// Panel DOM is ephemeral — every open is a fresh page. The conversation itself
// lives in state.db on the Pi; we persist only WHICH task was active so reopen
// can restore it, then pull that task's history from the bridge.
function saveLastTask(name) {
  try { chrome.storage.local.set({ hapi_last_task: name || "" }); } catch (_) {}
}

// v0.9.75: serialize EVERY read-modify-write on the shared `hapi` storage key. The pick handler,
// persistPanelAgent, the label commit, the default-set clear and the model saves were each doing
// independent fire-and-forget RMWs — concurrent ones interleave (read hapi → mutate → write back)
// and the LAST writer silently clobbers the other's field (e.g. an agent pick reverted on next
// boot, or a model pick lost when a panelAgent write landed mid-flight). All panel-side writers
// on `hapi` go through this one chain; each mutate runs against the FRESH read inside the chain.
let hapiRmwChain = Promise.resolve();
function hapiRmw(mutate) {
  hapiRmwChain = hapiRmwChain.then(() => chrome.storage.local.get(["hapi"])).then((rr) => {
    const c = rr.hapi || {}; mutate(c); return chrome.storage.local.set({ hapi: c });
  }).catch(() => {});
  return hapiRmwChain;
}
async function loadLastTask() {
  try { const r = await chrome.storage.local.get(["hapi_last_task"]); return (r.hapi_last_task || "").toString(); } catch (_) { return ""; }
}

// ---- prompt history (v0.9.6) — shell-style ↑/↓ recall in the chat box ----
const HIST_CAP = 50;   // how many past prompts to remember
let hist = [];         // newest first
let histIdx = -1;      // current recall position (-1 = not recalling)
let histDraft = "";    // what was typed before ↑ started — restored when ↓ exits history
function saveHist() {
  try { chrome.storage.local.set({ hapi_prompt_hist: hist.slice(0, HIST_CAP) }); } catch (_) {}
}
async function loadHist() {
  try { const r = await chrome.storage.local.get(["hapi_prompt_hist"]); hist = Array.isArray(r.hapi_prompt_hist) ? r.hapi_prompt_hist : []; } catch (_) { hist = []; }
}
// Returns true when the key was consumed (caller preventDefaults).
function histRecall(dir) {
  if (!hist.length) return false;   // nothing to recall — let the key behave normally
  const inp = $("chat_in");
  if (dir < 0) {                    // ↑: step back into history
    if (histIdx === -1) { histDraft = inp.value; histIdx = 0; }
    else histIdx = Math.min(histIdx + 1, hist.length - 1);
  } else {                          // ↓: step forward / exit recall
    if (histIdx <= 0) { histIdx = -1; inp.value = histDraft; return true; }
    histIdx--;
  }
  inp.value = hist[histIdx];
  inp.setSelectionRange(inp.value.length, inp.value.length);   // cursor at end — ready to edit or send
  return true;
}
function histPush(text) {
  if (hist[0] === text) return;     // shell-style: consecutive duplicates collapse
  hist.unshift(text);
  if (hist.length > HIST_CAP) hist.pop();
  saveHist();
  histIdx = -1; histDraft = "";
}

// ---- direct control channel (v0.9.9) ----
// While Chrome throttles the SW mid-turn, its WS send path STALLS — frames are accepted
// locally but never transmitted (observed 2026-10-19: pings AND stop clicks vanished for
// 85-120s while alarms kept firing). The side panel page is a visible context and is not
// throttled the same way, so it keeps its OWN socket to the bridge for control frames.
// Outbound-only (chat + chat_stop): display still arrives via SW forwarding, and each user
// message rides exactly ONE path — direct when open, else SW messaging — so no double turns.
let ctlWs = null, ctlReady = false, ctlRetryMs = 1000;
async function ctlConnect() {
  let cfg = {};
  try { const r = await chrome.storage.local.get(["hapi"]); cfg = r.hapi || {}; } catch (_) {}
  if (cfg.url && cfg.token) {
    let ws;
    try { ws = new WebSocket(cfg.url); } catch (_) { ctlRetry(); return; }
    ws.onopen = () => {
      ctlWs = ws; ctlReady = true; ctlRetryMs = 1000;
      try { ws.send(JSON.stringify({ t: "hello", role: "panel", token: cfg.token, name: "hapi-panel-direct" })); } catch (_) {}
      // v0.9.109 P-C reconcile (a): a control-socket (re)open while a turn bubble is live is
      // the moment to ask the bridge the truth — the display path that would tell us is the
      // suspect one (dead-display wedge: page alive, WS alive, SW forwarding dead).
      if (turnMsg) ctlSend({ t: "turn_state", session: currentTask, sent_at: Date.now() });
    };
    ws.onmessage = (ev) => {
      // v0.9.10: answer the bridge's liveness pings so it can detect a stalled socket and force-close it.
      try {
        const m = JSON.parse(ev.data);
        if (m.t === "ping") { ctlSend({ t: "pong", sent_at: Date.now() }); return; }
        // v0.9.109 P-B/P-C: frames the bridge answers DIRECTLY on this control socket — the
        // display path (SW → runtime.sendMessage → panel) is exactly what dies in the
        // dead-display wedge, so the reconcile answers must not depend on it.
        if (m.t === "chat_stop_ack" || m.t === "turn_state_result") { onBridgeFrame(m); return; }
        // v0.9.45 multi-agent: welcome carries the loaded backends + default agent → dynamic picker options.
        if (m.t === "welcome" && Array.isArray(m.agents)) {
          agentsAvail = m.agents.filter((a) => typeof a === "string");
          agentDefault = String(m.default_agent || "");
          // v0.9.58: online agents (cloud: true in their YAML) get a ☁ next to the name — additive field, older bridges omit it
          cloudAgents = new Set(Array.isArray(m.cloud_agents) ? m.cloud_agents : []);
          renderAgentPop(); updateAgentBtn();
          maybeRefreshCatalog();   // v0.9.73: the default agent only becomes known HERE — a boot-time catalog request went out with agent="" (union); re-request now that catalogAgent() can resolve it
          migrateLegacyGroupLabel().then(() => { updateAgentBtn(); refreshAttribution(); });   // v0.9.46: carry over customized legacy label once
        }
      } catch (_) {}
    };   // otherwise outbound-only — inbound display still comes via the SW
    ws.onclose = () => { if (ctlWs === ws) { ctlWs = null; ctlReady = false; } ctlRetry(); };
    ws.onerror = () => { try { ws.close(); } catch (_) {} };
  } else {
    ctlRetry();   // not configured yet — keep trying (popup may set it later)
  }
}
function ctlRetry() { setTimeout(ctlConnect, ctlRetryMs); ctlRetryMs = Math.min(ctlRetryMs * 2, 15000); }
// Returns true when the frame went out on the direct channel.
function ctlSend(msg) {
  if (ctlReady && ctlWs && ctlWs.readyState === WebSocket.OPEN) {
    try { ctlWs.send(JSON.stringify(msg)); return true; } catch (_) {}
  }
  return false;
}

// Restore a task's conversation from the bridge (chat_history_result frame).
function renderHistory(msgs) {
  if (turnMsg) return;   // never clobber an in-flight turn
  const box = $("chat");
  box.innerHTML = "";
  if (!msgs || !msgs.length) {
    box.innerHTML = '<div class="empty">no messages yet — say hi</div>';
    return;
  }
  for (const m of msgs) {
    const d = document.createElement("div");
    d.className = "cmsg " + (m.role === "user" ? "you" : "agent");
    const w = document.createElement("span"); w.className = "who"; w.textContent = m.role === "user" ? "you" : currentAgentLabel();   // v0.9.29: group label; v0.9.46: per-agent (task's stamped agent)
    const body = document.createElement("span"); body.className = "body"; body.textContent = m.text;
    d.appendChild(w); d.appendChild(body);
    box.appendChild(d);
  }
  while (box.children.length > CHAT_CAP) box.removeChild(box.firstChild);
  scrollBottom();
}

function requestHistory(name) {
  if (!name || turnMsg) return;   // no task, or mid-turn: live frames append anyway
  chrome.runtime.sendMessage({ cmd: "chat_history", args: { session: name } }).catch(() => {});
}

// ---- in-flight turn state ----
let turnMsg = null;    // .cmsg element for the current agent turn (null between turns)
let faceEl = null, dotsEl = null, verbEl = null, durEl = null;
let worklogEl = null, segEl = null;   // v0.9.0: scrollable work log + current narration segment
let faceTimer = null, verbTimer = null, clockTimer = null;
let animFrames = [], lastIntervalMs = 2500;
let faceIdx = 0, verbIdx = 0, turnStartedAt = 0, verbOverride = "";
let warmupUntil = 0, gotAgentEvent = false;   // v0.9.40: honest "warming up agent…" label — every send spawns a fresh CLI process (~4.5s init before any event)
let lastFrameAt = 0;   // watchdog: last time the bridge said anything (120s silence = dead turn)

// v0.9.29 morphing action button + queue: track what the agent is doing RIGHT NOW so the
// mid-turn face can pick steer (cheap to interrupt — model talking) vs queue (a tool row is
// in flight — killing now would waste its work). openTools = tools started but not yet done.
let openTools = new Set();
let queued = "";   // message waiting for natural turn completion; "" = none
// v0.9.31: who killed the last stopped turn — WE sent the frame, so we know exactly which
// control fired (steer vs manual ⏹). finishTurn uses it to label the bubble honestly: a steer
// that superseded the turn is not "stopped by user".
let lastSteerAt = 0;   // Date.now() when this panel sent a mid-turn chat frame
let lastStopAt = 0;    // Date.now() when this panel sent chat_stop (⏹ face / popup stop)
let lastTurnStateAt = 0;   // v0.9.109 P-C: last bridge-truth turn_state poll (rate limit)

// ---- v0.9.32 model picker (Hermes Desktop pattern) ----
// Selection is GLOBAL (applies to every task until changed): {provider, id} or null =
// hermes default (byte-exact argv — no -m/--provider flags). The catalog comes from the
// bridge's backend capability; a backend without one hides the chip entirely.
let modelSel = null;        // persisted in hapi.modelSel
let effortSel = "";         // v0.9.77: claude thinking level (persisted in hapi.effortSel); "" = no override (model's own default)
let modelCatalog = null;    // {providers:[{provider,label,models,live,error?}], default:{...}|null} | null (no picker)
let modelCatAt = 0;         // when the catalog was fetched — 5-min freshness window
let modelCatFor = "";       // v0.9.54: agent context this catalog was served for ("" = union / legacy)
let catalogReqAgent = "";   // v0.9.73: agent context of the most recent catalog REQUEST — a late union answer must not overwrite an active per-agent context (the union can take ~10 s to serve while a per-agent null is instant)
let catalogWait = false;    // a catalog round-trip is in flight (render "fetching…")
// v0.9.45 multi-agent: agent pick for NEW tasks. null = bridge default (TURN_BACKEND). The option
// list comes from the panel welcome frame (bridge loads every backends/*.yaml at boot), so adding
// an agent YAML + restart makes it appear here with zero extension changes. Existing tasks keep
// their stamped agent — this only affects what a new task gets on its first turn.
let agentsAvail = [];       // ["hermes", "opencode", ...] from the welcome frame
let agentDefault = "";      // bridge's default agent name (TURN_BACKEND)
let cloudAgents = new Set();   // v0.9.58: online agents — ☁ rendered next to their picker row
let agentPick = null;       // selected agent for new tasks, or null = default
let prevDefaultAtSet = null;   // v0.9.57: the bridge default at ⚑-click time — if my pick was tracking it, keep following after a change
// v0.9.33 M2 — Edit Models (shortlist) editor: modelShortlist null = show everything (first run);
// once saved, the picker only lists shortlisted models. editState is the working copy while editing
// ({provider: Set(ids)}) — the DOM is a VIEW of it, never the source of truth, because search filters rows.
let modelShortlist = null; let editMode = false; let editState = null; let wantEdit = false;

// v0.9.29: chat attribution used the configured group label (Settings → Connection) instead of a
// hardcoded "agent". v0.9.46 multi-agent: that single global field is now the TAB GROUP title only;
// each agent resolves its own display name (custom per-agent label → capitalized agent name). The
// custom map lives in hapi.agentLabels, edited inline from the panel's Agent picker (✎ on a row).
let agentLabels = {};       // {agent: customLabel} from hapi.agentLabels
async function loadAgentIdentity() {
  try { const r = await chrome.storage.local.get(["hapi"]);
    agentLabels = (r.hapi && typeof r.hapi.agentLabels === "object") ? r.hapi.agentLabels : {};
    agentPick = ((r.hapi || {}).agentPick) || null;   // v0.9.74: restore the persisted pick — it defines the panel's agent context (lockout); boot onto a foreign task is corrected by the chat_tasks convergence
  } catch (_) {}
}
loadAgentIdentity();
// Display name for an agent: custom per-agent label → capitalized agent name. (v0.9.46: NO longer
// falls back to hapi.groupLabel — that field is the TAB GROUP title only; tabs and agents are
// separate concepts. One-time migration below carries a customized legacy label over.)
function labelFor(agent) {
  const a = String(agent || "").trim();
  if (!a) return "Agent";
  const c = String(agentLabels[a] || "").trim();
  if (c) return c;
  return a.charAt(0).toUpperCase() + a.slice(1);
}
// v0.9.46 one-time migration: pre-multi-agent users set ONE global label (hapi.groupLabel) that named
// both the tab group AND chat attribution. Now those are separate — carry their custom name over to
// the DEFAULT agent's label so nothing they see changes, then let tabs and agents diverge freely.
// Flagged in storage so a later deliberate "clear my label" is never re-seeded from the old field.
async function migrateLegacyGroupLabel() {
  if (!agentDefault) return;
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const h = (r && r.hapi) || {};
    if (h.migratedGroupLabel) return;   // already ran — never re-seed
    const legacy = String(h.groupLabel || "").trim();
    const labels = (typeof h.agentLabels === "object" && h.agentLabels) ? Object.assign({}, h.agentLabels) : {};
    let changed = false;
    if (legacy && legacy !== "Hermes" && !String(labels[agentDefault] || "").trim()) {
      labels[agentDefault] = legacy;   // carry the customized name over to the default agent's label
      changed = true;
    }
    await hapiRmw((c) => { c.migratedGroupLabel = true; if (changed) c.agentLabels = labels; });
    if (changed) agentLabels = labels;
  } catch (_) {}
}
// Attribution name for the CURRENT conversation: the task's stamped agent wins, else the pick.
function currentAgentLabel() {
  const t = taskList.find((x) => x.title === currentTask);
  return labelFor((t && t.agent) || agentPick || agentDefault);
}

// ---- v0.9.32 model picker (Hermes Desktop pattern: chip → upward popover, search + provider groups) ----
function friendlyModel(id) {   // raw id → display name: strip vendor prefix, spaces for -/_
  let s = String(id || "");
  const i = s.indexOf("/");
  if (i >= 0 && /^[a-z0-9._-]+$/i.test(s.slice(0, i))) s = s.slice(i + 1);   // "vendor/model" → model
  return s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || String(id || "");
}

async function loadModelSel() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    modelSel = ((r.hapi || {}).modelSel) || null;
    effortSel = ((r.hapi || {}).effortSel) || "";   // v0.9.77
  } catch (_) {}
  updateModelBtn();
}
function saveModelSel(sel) {   // read-modify-write (v0.9.14 lesson: never clobber other hapi.* fields)
  modelSel = sel;
  updateModelBtn();
  try {
    hapiRmw((c) => { if (sel && sel.id) c.modelSel = sel; else delete c.modelSel; });   // null = back to hermes default
  } catch (_) {}
}
function saveEffortSel(level) {   // v0.9.77: claude thinking level — read-modify-write (same hapi.* discipline)
  effortSel = level || "";
  updateModelBtn();
  if (modelPopOpen() && !editMode) renderModelPop();   // reflect the ✓ immediately if the popover is open
  try {
    hapiRmw((c) => { if (effortSel) c.effortSel = effortSel; else delete c.effortSel; });
  } catch (_) {}
}

// v0.9.32 polish: catalog cache → the chip shows the model name INSTANTLY on panel open
// (no ~2.5s fetch wait). Freshness window still applies — a stale cached catalog triggers
// a background refresh, and the chip keeps showing the last-known name until it lands.
async function loadCatalogCache() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = ((r.hapi || {}).modelCatalogCache);
    // v0.9.54: a cached catalog only applies to the agent context it was served for — otherwise an
    // opencode cache would flash hermes models (or vice versa) before the fresh fetch lands.
    if (c && Array.isArray(c.providers) && String(c.agent || "") === catalogAgent()) {
      modelCatalog = c;
      modelCatAt = Number(c.at) || 0;
      modelCatFor = String(c.agent || "");
    }
  } catch (_) {}
  updateModelBtn();
}
function saveCatalogCache(cat) {   // read-modify-write — same hapi.* discipline as above
  try {
    hapiRmw((c) => { c.modelCatalogCache = { at: Date.now(), agent: modelCatFor, providers: cat.providers, default: cat.default || null, effort: cat.effort || null }; });   // v0.9.54: cache is per-agent context; v0.9.77: + effort group
  } catch (_) {}
}

// ── v0.9.33 M2 — Edit Models (shortlist) editor ────────────────────────────────
async function loadModelShortlist() {   // null = show everything (first run / cleared)
  try { const r = await chrome.storage.local.get(["hapi"]); modelShortlist = ((r.hapi || {}).modelShortlist) || null; } catch (_) {}
}

function shortlisted(provider, id) {   // picker-mode filter: no saved shortlist → everything shows
  if (!modelShortlist) return true;
  return (((modelShortlist[provider]) || [])).includes(id);
}

function saveModelShortlist(sl) {   // read-modify-write (same hapi.* discipline as modelSel)
  modelShortlist = sl;
  try {
    hapiRmw((c) => { if (sl && Object.values(sl).some((a) => a.length)) c.modelShortlist = sl; else delete c.modelShortlist; });   // all-unchecked normalizes to "no shortlist"
  } catch (_) {}
  if (modelSel && modelSel.id) {   // the current pick just got hidden → back to hermes default, so we never send -m for a model he excluded
    const ids = ((sl && sl[modelSel.provider]) || []);
    if (!ids.includes(modelSel.id)) saveModelSel(null);
  }
}

function setEditFooter(on) {   // footer buttons follow the mode: picker → Edit/Refresh, edit → Show all/Done
  const edit = $("model_edit"), refresh = $("model_refresh"), done = $("model_done"), reset = $("model_reset");
  if (edit) edit.hidden = on;
  if (refresh) refresh.hidden = on;
  if (done) done.hidden = !on;
  if (reset) reset.hidden = !on;
}

function enterEditMode() {   // seed the working copy from shortlist-or-all, then re-render as toggles
  if (!modelCatalog || !Array.isArray(modelCatalog.providers)) return false;   // nothing to edit yet — wantEdit carries the intent until the catalog lands
  editState = {};
  for (const p of modelCatalog.providers) {
    const kept = new Set();
    for (const id of (p.models || [])) if (shortlisted(p.provider, id)) kept.add(id);   // null shortlist → keep everything
    editState[p.provider] = kept;
  }
  editMode = true;
  renderModelPop();
  return true;
}

function effortLevelLabel(value) {   // v0.9.77: CLI value → picker label ("xhigh" → "Extra")
  const eff = modelCatalog && modelCatalog.effort;
  if (eff) for (const lv of (eff.levels || [])) if (lv.value === value) return lv.label;
  return value;
}
function updateModelBtn() {
  const btn = $("model_btn"); if (!btn) return;
  // v0.9.72 (Tier 1): bridge answered catalog:null FOR this agent context (cloud agent — no picker
  // capability) → hide the chip entirely. A local-model picker for a cloud agent is misleading:
  // picks there were silently ignored. Union/legacy context keeps the old placeholder behavior.
  if (!modelChipVisible(modelCatalog, modelCatFor, catalogAgent())) {
    btn.style.display = "none";
    return;
  }
  btn.style.display = "flex";
  let name, title;
  if (modelSel && modelSel.id) {
    name = friendlyModel(modelSel.id);
    title = (modelSel.provider ? modelSel.provider + " — " : "") + modelSel.id;
  } else if (modelCatalog && modelCatalog.default && modelCatalog.default.model) {
    name = friendlyModel(modelCatalog.default.model);
    title = "Hermes default (" + modelCatalog.default.model + ")";
  } else {
    name = "Model";
    title = "No catalog from bridge — using Hermes defaults";
  }
  // v0.9.77: effort (claude-only) rides the chip as "Model · High" (Claude's UI pattern). Only shown
  // when the CURRENT agent's catalog actually has an effort group — a hermes/opencode chip stays clean.
  const effLbl = (effortSel && modelCatalog && modelCatalog.effort) ? effortLevelLabel(effortSel) : null;
  if (effLbl) {
    name = (modelSel && modelSel.id) ? name + " · " + effLbl : "Effort: " + effLbl;
    title = title + " · effort " + effortSel;
  }
  $("model_lbl").textContent = name;
  btn.title = title + (modelSel && modelSel.id ? "" : " — click to pick");
}

// v0.9.54 per-agent picker: the catalog follows the selected agent — each backend YAML carries its
// own models section + default, so a model one agent can't run is meaningless in the other's picker.
function catalogAgent() {   // same context expression as currentAgentLabel() above
  const t = taskList.find((x) => x.title === currentTask);
  return String(((t && t.agent) || agentPick || agentDefault) || "");
}
function maybeRefreshCatalog() {   // called wherever the agent context changes (persistPanelAgent sites)
  if (catalogAgent() !== modelCatFor) requestCatalog(true);
}

// Ask the bridge for the catalog unless we have a fresh one (<5 min, same agent). Returns true when a
// round-trip was sent — the answer lands as a hapi_chat frame and re-renders an open popover.
function requestCatalog(force) {
  const ag = catalogAgent();
  if (!force && modelCatalog && Date.now() - modelCatAt < 300000 && modelCatFor === ag) return false;
  catalogReqAgent = ag;   // v0.9.73: stamp the in-flight context — used to reject a stale union answer
  chrome.runtime.sendMessage({ cmd: "model_catalog", agent: ag }).catch(() => {});   // v0.9.54: per-agent catalog
  catalogWait = true;
  setTimeout(() => {   // bound the "fetching…" state — bridge offline or SW dead (15s: a slow LM Studio box can eat ~4s per live fetch)
    if (!modelCatalog && modelPopOpen()) { catalogWait = false; renderModelPop(); }
  }, 15000);
  return true;
}

function modelPopOpen() { const p = $("model_pop"); return !!(p && p.classList.contains("open")); }
function closeModelPop() { const p = $("model_pop"); if (p) p.classList.remove("open"); editMode = false; editState = null; wantEdit = false; }   // v0.9.33 M2: closing mid-edit discards unsaved toggles

function modelRow(provider, id, label, rawId, selected) {
  const r = document.createElement("div");
  r.className = "mp_row" + (selected ? " sel" : "");
  const mk = document.createElement("span"); mk.className = "mk"; mk.textContent = "\u2713";
  const nm = document.createElement("span"); nm.textContent = label;
  r.appendChild(mk); r.appendChild(nm);
  if (rawId) { const mid = document.createElement("span"); mid.className = "mid"; mid.textContent = rawId; r.appendChild(mid); }
  r.title = provider ? (provider + " — " + (id || "")) : label;
  r.onclick = () => { saveModelSel(provider && id ? { provider, id } : null); closeModelPop(); };
  return r;
}
function effortRow(value, label, rawId, selected, note) {   // v0.9.77: claude thinking-level row (3rd picker group); v0.9.77-review: +note (Max "4x usage")
  const r = document.createElement("div");
  r.className = "mp_row" + (selected ? " sel" : "");
  const mk = document.createElement("span"); mk.className = "mk"; mk.textContent = "\u2713";
  const nm = document.createElement("span"); nm.textContent = label;
  r.appendChild(mk); r.appendChild(nm);
  if (note) { const nn = document.createElement("span"); nn.className = "mid"; nn.textContent = note; r.appendChild(nn); }
  if (rawId) { const mid = document.createElement("span"); mid.className = "mid"; mid.textContent = rawId; r.appendChild(mid); }
  r.title = (value ? ("effort " + value + " — " + label) : label) + (note ? " — " + note : "");
  r.onclick = () => { saveEffortSel(value || ""); closeModelPop(); };
  return r;
}

// Render the "(default)" row + provider groups from the catalog, filtered by the search box.
// v0.9.33 M2: picker mode respects the shortlist; edit mode shows the FULL catalog as toggles
// bound to editState (the working copy — DOM is a view, so search filtering can't lose state).
function renderModelPop() {
  const list = $("model_list"); if (!list) return;
  setEditFooter(editMode);   // footer buttons follow the mode
  list.innerHTML = "";
  if (!modelCatalog || !Array.isArray(modelCatalog.providers)) {
    list.innerHTML = '<div class="mp_empty">' + (catalogWait ? "fetching models…" : "no model catalog from bridge") + "</div>";
    return;
  }
  const q = ($("model_search").value || "").trim().toLowerCase();
  let anyRow = false;
  if (!editMode && (!q || "agent default".includes(q))) {   // "(default)" row first — picking it clears the override (picker mode only)
    const dflt = modelCatalog.default && modelCatalog.default.model ? friendlyModel(modelCatalog.default.model) : "agent default";   // v0.9.76: agent-neutral — cloud agents' "(default)" row = their account/plan default, not a hermes model
    list.appendChild(modelRow(null, null, dflt + " (default)", "", !modelSel));
    anyRow = true;
  }
  for (const p of modelCatalog.providers) {
    const models = (p.models || [])
      .filter((id) => editMode ? true : shortlisted(p.provider, id))   // v0.9.33 M2: edit mode browses everything
      .filter((id) => !q || String(id).toLowerCase().includes(q) || friendlyModel(id).toLowerCase().includes(q));
    if (!models.length && q) continue;   // search hides groups with no hits
    const g = document.createElement("div"); g.className = "mp_group";
    const h = document.createElement("div"); h.className = "mp_ghead";
    const chev = document.createElement("span"); chev.className = "chev"; chev.textContent = "\u25BE";
    const lbl = document.createElement("span"); lbl.textContent = p.label;
    h.appendChild(chev); h.appendChild(lbl);
    let gcheck = null;
    if (editMode) {   // v0.9.33 M2: group checkbox — toggle the whole provider at once
      gcheck = document.createElement("input"); gcheck.type = "checkbox"; gcheck.className = "gcheck";
      gcheck.onclick = (e) => e.stopPropagation();   // don't collapse the group when toggling it
      gcheck.onchange = () => {   // apply to ALL of this provider's models via editState — including rows search is hiding
        const set = (editState || {})[p.provider]; if (!set) return;
        for (const id of (p.models || [])) { if (gcheck.checked) set.add(id); else set.delete(id); }
        renderModelPop();   // re-render so every row reflects the new state
      };
      h.appendChild(gcheck);
    }
    h.onclick = () => g.classList.toggle("collapsed");   // collapsible groups (desktop parity)
    g.appendChild(h);
    if (p.error) { const er = document.createElement("div"); er.className = "mp_err"; er.textContent = p.error; g.appendChild(er); }
    const rows = document.createElement("div"); rows.className = "mp_rows";
    for (const id of models) {
      anyRow = true;
      if (editMode) {   // v0.9.33 M2: toggle row — checkbox mutates editState, no selection on click
        const r = document.createElement("div"); r.className = "mp_row";
        const cb = document.createElement("input"); cb.type = "checkbox";
        cb.checked = !!(editState && editState[p.provider] && editState[p.provider].has(id));
        cb.onchange = () => {   // working copy is the source of truth — Done saves it, not the DOM
          const set = (editState || {})[p.provider]; if (!set) return;
          if (cb.checked) set.add(id); else set.delete(id);
          syncGroupCheck(gcheck, rows);
        };
        const nm = document.createElement("span"); nm.textContent = friendlyModel(id);
        r.appendChild(cb);
        if (p.loaded && p.loaded.includes(id)) {   // v0.9.34 M3: green dot = loaded in VRAM right now
          const d = document.createElement("span"); d.className = "mp_dot"; d.title = "loaded — ready to run now"; r.appendChild(d);
        }
        r.appendChild(nm);
        const mid = document.createElement("span"); mid.className = "mid"; mid.textContent = id; r.appendChild(mid);
        r.title = p.provider + " — " + id;
        rows.appendChild(r);
      } else {
        const r = modelRow(p.provider, id, friendlyModel(id), id, !!(modelSel && modelSel.id === id && modelSel.provider === p.provider));
        if (p.loaded && p.loaded.includes(id)) {   // v0.9.34 M3: green dot = loaded in VRAM right now
          const d = document.createElement("span"); d.className = "mp_dot"; d.title = "loaded — ready to run now";
          r.insertBefore(d, r.children[1] || null);   // after the ✓ slot, before the name
        }
        rows.appendChild(r);
      }
    }
    g.appendChild(rows);
    list.appendChild(g);
    if (editMode) syncGroupCheck(gcheck, rows);   // v0.9.33 M2: tri-state header from the visible toggles
  }
  // v0.9.77: effort group (claude-only) — a 3rd section under the model rows, like Claude's own UI.
  // Picker mode only (edit mode is the model shortlist); "(agent default)" clears the effort override.
  if (!editMode && modelCatalog && modelCatalog.effort && Array.isArray(modelCatalog.effort.levels) && modelCatalog.effort.levels.length) {
    const levels = modelCatalog.effort.levels.filter((lv) => !q || String(lv.label).toLowerCase().includes(q) || String(lv.value).toLowerCase().includes(q));
    const showDefault = !q || "agent default".includes(q);
    if (levels.length || showDefault) {
      const g = document.createElement("div"); g.className = "mp_group";
      const h = document.createElement("div"); h.className = "mp_ghead";
      const chev = document.createElement("span"); chev.className = "chev"; chev.textContent = "\u25BE";
      const lbl = document.createElement("span"); lbl.textContent = "Effort (thinking)";
      h.appendChild(chev); h.appendChild(lbl);
      h.onclick = () => g.classList.toggle("collapsed");
      g.appendChild(h);
      const rows = document.createElement("div"); rows.className = "mp_rows";
      if (showDefault) { rows.appendChild(effortRow(null, "agent default (model's own)", "", !effortSel)); anyRow = true; }
      for (const lv of levels) { rows.appendChild(effortRow(lv.value, lv.label, lv.value, effortSel === lv.value, lv.note)); anyRow = true; }
      g.appendChild(rows);
      list.appendChild(g);
    }
  }
  if (!anyRow) list.innerHTML = '<div class="mp_empty">no models match</div>';
}

function syncGroupCheck(gcheck, rowsEl) {   // v0.9.33 M2: checked = all on, indeterminate = mixed (visible rows only — search may hide some)
  if (!gcheck || !rowsEl) return;
  const cbs = Array.from(rowsEl.querySelectorAll("input[type=checkbox]"));
  const n = cbs.filter((c) => c.checked).length;
  gcheck.checked = n > 0 && n === cbs.length;
  gcheck.indeterminate = n > 0 && n < cbs.length;
}

$("model_btn").onclick = (e) => {
  e.stopPropagation();
  const pop = $("model_pop");
  if (modelPopOpen()) { closeModelPop(); return; }
  requestCatalog(false);   // fresh enough → no round-trip; otherwise the frame lands and re-renders
  renderModelPop();
  pop.classList.add("open");
  closeAgentPop();   // v0.9.45: one popover at a time
  $("model_search").value = "";
  setTimeout(() => $("model_search").focus(), 30);
};
$("model_search").addEventListener("input", () => { if (modelPopOpen()) renderModelPop(); });

// ---- v0.9.45 multi-agent: agent chip (options from the bridge welcome — dynamic) ----
function updateAgentBtn() {
  const btn = $("agent_btn"); if (!btn) return;
  if (agentPick) {
    $("agent_lbl").textContent = agentPick;
    btn.title = "New tasks route to: " + agentPick + " — click to change";
  } else {
    $("agent_lbl").textContent = "Agent (" + (agentDefault || "default") + ")";
    btn.title = "New tasks use the bridge default agent" + (agentDefault ? " (" + agentDefault + ")" : "") + " — click to pick another. Existing tasks keep their own agent.";
  }
  updateTaskLabel();   // v0.9.46: draft-state task button follows the pick (shows the label)
}
function renderAgentPop() {
  const pop = $("agent_pop"); if (!pop) return;
  pop.innerHTML = "";
  // v0.9.75: "follow default" row — the ONLY way to release an explicit pick (v0.9.74 made the pick
  // the panel's context: foreign tasks lock out, so a pick with no release path = a panel stuck on
  // one agent). No pick = pre-0.9.74 behavior: full task list, default routing.
  {
    const r = document.createElement("div");
    r.className = "mp_row" + (agentPick ? "" : " sel");
    const mk = document.createElement("span"); mk.className = "mk"; mk.textContent = "\u2713";
    const nm = document.createElement("span"); nm.className = "nm";
    nm.textContent = "Agent (" + (agentDefault || "default") + ")";
    r.appendChild(mk); r.appendChild(nm);
    r.title = "Follow the bridge default agent — releases the current pick; full task list returns";
    r.onclick = (e) => { e.stopPropagation(); agentPick = null; updateAgentBtn(); closeAgentPop();
      hapiRmw((c) => { c.agentPick = ""; });
      // context returns to the task's own stamp (or the default on a draft)
      { const tt = taskList.find((x) => x.title === currentTask);
        persistPanelAgent(currentTask ? (tt && tt.agent ? String(tt.agent) : "") : String(agentDefault || "")); }
    };
    pop.appendChild(r);
  }
  // v0.9.57: one row per loaded agent — names line up in a left column; the bridge default's row carries
  // a right-aligned "(default)" tag + filled ⚑. Row click = route new tasks there (✓, as before);
  // ⚑ = make it THE bridge default (persisted on the bridge: unstamped/legacy tasks + other browsers follow);
  // ✎ = custom display label (v0.9.46 — unchanged).
  const mkRow = (agent) => {
    const r = document.createElement("div");
    r.className = "mp_row" + (agentPick === agent ? " sel" : "");
    const mk = document.createElement("span"); mk.className = "mk"; mk.textContent = "\u2713";
    const nm = document.createElement("span"); nm.className = "nm";   // v0.9.58: ☁ nests INSIDE .nm (flex:1 would push a sibling to the right cluster)
    nm.textContent = agent;
    if (cloudAgents.has(agent)) {   // online agent — runs in the cloud, not on local models
      const cl = document.createElement("span"); cl.className = "cloud"; cl.textContent = "\u2601";
      cl.title = "Online agent — runs in the cloud, not on local models";
      nm.appendChild(cl);
    }
    r.appendChild(mk); r.appendChild(nm);
    if (agent === agentDefault) {
      const tag = document.createElement("span"); tag.className = "def_tag"; tag.textContent = "(default)";
      r.appendChild(tag);
    }
    const flag = iconBtn("\u2691", "flag" + (agent === agentDefault ? " on" : ""));   // ⚑
    flag.title = agent === agentDefault
      ? agent + " is the bridge default — unstamped tasks and new browsers route here"
      : "Make " + agent + " the bridge default (persisted; unstamped tasks + other browsers follow)";
    flag.onclick = (e) => { e.stopPropagation(); setAgentDefault(agent); };
    r.appendChild(flag);
    const pen = iconBtn("\u270E", "pen");   // ✎
    pen.title = "Custom label for " + agent + " — used as its chat name, dropdown group and attribution";
    pen.onclick = (e) => { e.stopPropagation(); startLabelEdit(nm, agent); };
    r.appendChild(pen);
    r.title = "Route new tasks to " + agent;
    r.onclick = (e) => { if (e.target.tagName === "INPUT") return;   // label editor owns its clicks
      e.stopPropagation(); agentPick = agent; updateAgentBtn(); closeAgentPop();
      // v0.9.75: ONE serialized write for both fields (was two racing RMWs — the pick could be
      // clobbered by the panelAgent write landing last and reverting on next boot).
      hapiRmw((c) => { c.agentPick = agent; c.panelAgent = String(agent); });
      // v0.9.74 agent lockout: the pick DEFINES the context — leave any task that isn't this
      // agent's (its turns would route to its stamped agent while the panel shows the pick),
      // and always follow with attach context + model catalog (was draft-only before).
      { const tt = taskList.find((x) => x.title === currentTask);
        if (lockoutLeaveTask(tt && tt.agent, agent)) switchTask(""); }
      maybeRefreshCatalog();   // switchTask→persistPanelAgent covers the draft path; this covers staying
    };
    return r;
  };
  for (const a of agentsAvail) pop.appendChild(mkRow(a));
}
// v0.9.57: ⚑ — set the bridge-wide default backend. Direct channel first, SW fallback (same dual path as chat);
// the reply arrives via the SW whitelist either way and re-renders from bridge truth.
function setAgentDefault(agent) {
  prevDefaultAtSet = agentDefault;   // if my pick was tracking the old default, keep following after a change
  const frame = { t: "chat_default_agent", agent, sent_at: Date.now() };
  if (!ctlSend(frame)) {
    chrome.runtime.sendMessage({ cmd: "set_default_agent", args: { agent } }).catch(() => {});
  }
}
// v0.9.46: inline custom-label editor — swaps the row's name for an input; Enter/blur saves, Esc cancels.
function startLabelEdit(nmEl, agent) {
  const inp = document.createElement("input");
  inp.className = "ren"; inp.maxLength = 40;
  inp.value = String(agentLabels[agent] || "");
  inp.placeholder = labelFor(agent);   // what it resolves to when left blank
  nmEl.replaceWith(inp);
  inp.focus(); inp.select();
  let done = false;
  const commit = (ok) => {
    if (done) return; done = true;
    if (ok && inp.value.trim() !== String(agentLabels[agent] || "")) saveAgentLabel(agent, inp.value);
    else renderAgentPop();   // cancel → repaint the row
  };
  inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") commit(true); else if (e.key === "Escape") commit(false); };
  inp.onblur = () => commit(true);
}
async function saveAgentLabel(agent, value) {
  const v = String(value || "").trim().slice(0, 40);
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const h = (r && r.hapi) || {};
    const labels = (typeof h.agentLabels === "object" && h.agentLabels) ? Object.assign({}, h.agentLabels) : {};
    if (v) labels[agent] = v; else delete labels[agent];   // blank → clear custom, fall back to capitalized name
    await hapiRmw((c) => { c.agentLabels = labels; });
    agentLabels = labels;
  } catch (_) {}
  renderAgentPop(); updateAgentBtn(); refreshAttribution(); renderTaskMenu();   // headers + names follow the label
}
function closeAgentPop() { const p = $("agent_pop"); if (p) p.classList.remove("open"); }
$("agent_btn").onclick = (e) => {
  e.stopPropagation();
  const pop = $("agent_pop");
  if (!pop.classList.contains("open")) { renderAgentPop(); pop.classList.add("open"); closeModelPop(); }
  else closeAgentPop();
};
$("model_refresh").onclick = (e) => { e.stopPropagation(); requestCatalog(true); renderModelPop(); };   // Refresh Models: force re-fetch
// v0.9.33 M2 — Edit Models footer buttons
$("model_edit").onclick = (e) => {   // enter edit mode; if the catalog hasn't landed yet, wantEdit carries the intent until it does
  e.stopPropagation();
  requestCatalog(false);
  if (!enterEditMode()) wantEdit = true;
};
$("model_done").onclick = (e) => {   // save the working copy as the shortlist, back to picker view
  e.stopPropagation();
  const sl = {};
  for (const [prov, set] of Object.entries(editState || {})) sl[prov] = Array.from(set);
  saveModelShortlist(sl);
  editMode = false; editState = null; wantEdit = false;
  renderModelPop();
};
$("model_reset").onclick = (e) => {   // "Show all" — restore every model in the working copy without leaving edit mode
  e.stopPropagation();
  for (const [prov, set] of Object.entries(editState || {})) {
    const p = ((modelCatalog && modelCatalog.providers) || []).find((x) => x.provider === prov);
    set.clear();
    if (p) for (const id of (p.models || [])) set.add(id);
  }
  renderModelPop();
};
document.addEventListener("click", (e) => {   // click outside the bar closes the popover(s) — v0.9.45: agent + model
  if (modelPopOpen() && !e.target.closest("#model_bar")) closeModelPop();
  const ap = $("agent_pop");
  if (ap && ap.classList.contains("open") && !e.target.closest("#model_bar")) closeAgentPop();
});

// CLI TUI parity (ui-tui content/verbs.ts): generic verbs rotate while the
// face cycles; a known tool freezes the verb to its activity word.
const VERBS = ["pondering", "contemplating", "musing", "cogitating", "ruminating",
  "deliberating", "mulling", "reflecting", "processing", "reasoning", "analyzing",
  "computing", "synthesizing", "formulating", "brainstorming"];
const TOOL_VERBS = { browser: "browsing", clarify: "asking", create_file: "creating",
  delegate_task: "delegating", delete_file: "deleting", execute_code: "executing",
  image_generate: "generating", list_files: "listing", memory: "remembering",
  patch: "patching", read_file: "reading", run_command: "running", search_code: "searching",
  search_files: "searching", terminal: "terminal", web_extract: "extracting",
  web_search: "searching", write_file: "writing" };

// CLI fmtDuration: "42s" under a minute, else "1m 23s" (no trailing zero seconds).
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return r === 0 ? m + "m" : m + "m " + r + "s";
}

function tickClock() {
  if (!durEl || !turnStartedAt) return;
  durEl.textContent = " · " + fmtDur(Date.now() - turnStartedAt);
  // v0.9.109 P-C reconcile (b): a live turn emits frames every few seconds, so >10s of
  // DISPLAY silence with the bubble still spinning is suspect — ask the bridge the truth on
  // our own control socket (rate-limited; the answer settles us in onBridgeFrame).
  if (turnMsg && !pendingCards.length && Date.now() - lastFrameAt > 10000 &&
      ctlReady && Date.now() - lastTurnStateAt > 4000) {
    lastTurnStateAt = Date.now();
    ctlSend({ t: "turn_state", session: currentTask, sent_at: Date.now() });
  }
  // Watchdog: no frames for 2 min → the turn died on the bridge side (reload,
  // SW death, crash). Settle the bubble so it stops spinning and unblocks sending.
  // Phase 3 slice B: suppressed while approval cards are visible — a gated op is a
  // LEGITIMATE silence (the CLI waits for a human decision; no stream frames flow).
  if (turnMsg && !pendingCards.length && Date.now() - lastFrameAt > 120000) {
    // v0.9.109 P-C reconcile (c): last-ditch bridge-truth query — the answer is what proves
    // in the bridge log whether the turn was over (display dead) or actually still running.
    lastTurnStateAt = Date.now();
    ctlSend({ t: "turn_state", session: currentTask, sent_at: Date.now() });
    finishTurn(null, "agent went quiet — connection lost? send again to retry", "");
    // v0.9.109 P-D: an honest watchdog also PAINTS the truth. The common wedge is not a dead
    // turn — it is a turn the bridge finished while our display path was dead, so the reply
    // already exists in the session store. Pull it: the user gets the real answer instead of
    // an error line they have to re-ask for. (renderHistory rebuilds the box from history.)
    requestHistory(currentTask);
  }
}

// Verb rotation on the CLI's tick; a verbOverride (known tool) freezes it —
// same pattern as the TUI freezing "compacting…" during context compaction.
function tickVerb() {
  if (!verbEl) return;
  // v0.9.40: warmup phase — the label holds until the first agent frame or the timeout, whichever comes first
  if (warmupUntil && !gotAgentEvent && Date.now() < warmupUntil) { verbEl.textContent = "warming up agent\u2026"; return; }
  if (verbOverride) { verbEl.textContent = verbOverride; return; }
  verbIdx = (verbIdx + 1) % VERBS.length;
  verbEl.textContent = VERBS[verbIdx];
}

function renderFaceOrDots() {
  if (!faceEl || !dotsEl) return;
  // Dots always pulse (the user prefers them); the face cycles alongside when frames arrive.
  dotsEl.style.display = "";
  if (animFrames.length) {
    faceEl.style.display = "";
    faceEl.textContent = animFrames[faceIdx % animFrames.length];
  } else {
    faceEl.style.display = "none";
  }
}

function stopAnim() {
  if (faceTimer) clearInterval(faceTimer);
  if (verbTimer) clearInterval(verbTimer);
  if (clockTimer) clearInterval(clockTimer);
  faceTimer = verbTimer = clockTimer = null;
}

// Arm the three CLI-tick timers: face cycle + verb rotation at the adapter's
// interval, elapsed clock every second. Random starts, like FaceTicker.
function armIndicators() {
  stopAnim();
  if (!turnMsg) return;
  renderFaceOrDots(); tickVerb(); tickClock();
  const n = Math.max(1, animFrames.length);
  faceTimer = setInterval(() => { faceIdx = (faceIdx + 1) % n; renderFaceOrDots(); }, lastIntervalMs);
  verbTimer = setInterval(tickVerb, lastIntervalMs);
  clockTimer = setInterval(tickClock, 1000);
}

function escapeHtml(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML;
}

// ================= op feed (Phase 1, unchanged behavior) =================
function feedRow(e) {
  const d = document.createElement("div");
  d.className = "frow" + (e.ok ? "" : " err");
  const when = new Date(e.ts).toLocaleTimeString();
  const where = e.tabId != null ? (tabOrigin[e.tabId] || ("tab " + e.tabId)) : "ext";
  let html = `<span class="t">${when}</span> <b>${escapeHtml(e.op)}</b> ${e.ok ? "✓" : "✗"} <span class="o">${escapeHtml(where)}</span>`;
  if (!e.ok && e.error) html += ` <span class="errtxt">— ${escapeHtml(String(e.error).slice(0, 140))}</span>`;
  d.innerHTML = html;
  return d;
}

function appendFeed(e) {
  const box = $("feed");
  if (box.dataset.empty === "1") delete box.dataset.empty;
  box.prepend(feedRow(e));   // newest on top — no scroll management needed
  while (box.children.length > FEED_CAP) box.removeChild(box.lastChild);
}

function renderJournal(list) {
  const box = $("feed");
  box.innerHTML = "";
  if (!list || !list.length) { box.textContent = "no ops yet"; box.dataset.empty = "1"; return; }
  for (let i = list.length - 1; i >= 0; i--) appendFeed(list[i]);
}

// v0.9.62: read-only view of the SW's persistent network journal (same data `hapi netlog` returns).
// Pulled with every state refresh — no live broadcast, so a busy page can't flood the panel.
function renderNet(net) {
  const box = $("netfeed");
  if (!box) return;
  box.innerHTML = "";
  let rows = 0;
  for (const [tabId, entries] of Object.entries(net || {})) {
    if (!entries || !entries.length) continue;
    const where = tabOrigin[Number(tabId)] || ("tab " + tabId);
    for (let i = entries.length - 1; i >= 0 && rows < 20; i--) {
      const e = entries[i];
      if (!e || !e.type || (e.type !== "XHR" && e.type !== "Fetch")) continue;   // XHR/fetch only — the signal, not the noise
      rows++;
      const d = document.createElement("div");
      d.className = "frow" + (e.failed ? " err" : "");
      const path = String(e.url || "").replace(/^https?:\/\//, "").slice(0, 110);
      let html = `<span class="t">${new Date(e.ts).toLocaleTimeString()}</span> <b>${escapeHtml(String(e.method || ""))}</b> ` +
        (e.failed ? "✗" : (e.status != null ? escapeHtml(String(e.status)) : "…")) +
        ` <span class="o">${escapeHtml(where)}</span>`;
      html += `<div class="opath">${escapeHtml(path)}${e.dur_ms != null ? " · " + e.dur_ms + "ms" : ""}${e.failed && e.errorText ? " — " + escapeHtml(e.errorText) : ""}</div>`;
      d.innerHTML = html;
      box.appendChild(d);
    }
  }
  if (!rows) box.textContent = "no XHR / fetch activity yet";
}

// ---- Phase 3 slice B: approval queue (cards) ----
// Local mirror of the SW's gateQueue while the panel is open. The SW is the source
// of truth — we pull on connect/reopen and reconcile live via hapi_event broadcasts.
let pendingCards = [];   // [{id, op, args, origin, tabId}]
let extWasConnected = false;

function apTarget(op, a) {
  try {   // v0.9.63 T4: UI-only — a bad arg must render a fallback string, never throw (a throw killed the whole approval card for click_xy)
    if (!a || typeof a !== "object") return "";
    if (op === "click" || op === "dom_click") return a.selector ? String(a.selector) : "(no selector)";
    if (op === "type" || op === "form_fill") return (a.selector ? String(a.selector) + " ← " : "") + JSON.stringify(a.text != null ? a.text : a.value);
    if (op === "click_xy") {
      // v0.9.65 C Bug 1: the CLI sends the point at TOP LEVEL ({x, y}) — a.xy never exists for real payloads, so the
      // old code rendered nothing. Resolve in order: legacy a.xy shapes → top-level x/y → JSON fallback of whatever is
      // there. UI-only (wrapped in try/catch below): a malformed arg must produce a string, never an exception.
      const xy = a.xy;   // legacy shape (object / "x,y" / [x, y]) — the CLI no longer sends this, but keep it working
      if (xy && typeof xy === "object" && !Array.isArray(xy) && xy.x != null && xy.y != null) return `(${xy.x}, ${xy.y})`;
      if (typeof xy === "string") { const c = xy.indexOf(","); if (c >= 0) return `(${xy.slice(0, c).trim()}, ${xy.slice(c + 1).trim()})`; }
      if (Array.isArray(xy) && xy.length >= 2) return `(${xy[0]}, ${xy[1]})`;   // legacy [x, y] shape still works
      if (a.x != null && a.y != null) return `(${a.x}, ${a.y})`;   // v0.9.65 C: the real CLI payload — top-level x/y
      return JSON.stringify(a);   // nothing resolved — show what's there, never empty/throw
    }
    if (op === "navigate" || op === "back" || op === "open_tab") return String(a.url || "");
    if (a.selector) return String(a.selector);
    return "";
  } catch (_) {
    try { return a && typeof a === "object" && a.xy != null ? JSON.stringify(a.xy) : ""; } catch (__) { return ""; }
  }
}

async function pullPending() {
  let r;
  try { r = await chrome.runtime.sendMessage({ cmd: "pending_list" }); } catch (_) { return; }
  pendingCards = (r && Array.isArray(r.pending)) ? r.pending : [];
  renderApprovals();
}

function renderApprovals() {
  const box = $("approvals");
  const cards = $("approval_cards");
  if (!pendingCards.length) { box.hidden = true; cards.innerHTML = ""; return; }
  box.hidden = false;
  cards.innerHTML = "";
  pendingCards.forEach((p) => {
    const d = document.createElement("div");
    d.className = "apcard";
    const tgt = apTarget(p.op, p.args);
    d.innerHTML = `<div class="apttl">⏳ ${escapeHtml(p.op)} — awaiting approval</div>` +
      (tgt ? `<div class="aptarget">${escapeHtml(tgt)}</div>` : "") +
      `<div class="apmeta">${escapeHtml(p.origin || "unknown origin")}${p.tabId != null ? " · tab " + p.tabId : ""} · auto-rejects in 60s</div>`;
    const row = document.createElement("div"); row.className = "aprow";
    const okb = document.createElement("button"); okb.textContent = "Approve"; okb.className = "apok";
    const no = document.createElement("button"); no.textContent = "Reject"; no.className = "apno";
    const lbl = document.createElement("label"); lbl.className = "apallow";
    const cb = document.createElement("input"); cb.type = "checkbox";
    lbl.appendChild(cb); lbl.appendChild(document.createTextNode(" always allow this site"));
    row.appendChild(okb); row.appendChild(no); row.appendChild(lbl);
    d.appendChild(row);
    okb.onclick = async () => {
      [okb, no].forEach((b) => b.disabled = true); cb.disabled = true;
      if (cb.checked && p.origin) await chrome.runtime.sendMessage({ cmd: "allow_origin", args: p.origin }).catch(() => {});
      await chrome.runtime.sendMessage({ cmd: "approve_pending", args: p.id }).catch(() => {});
    };
    no.onclick = async () => {
      [okb, no].forEach((b) => b.disabled = true); cb.disabled = true;
      await chrome.runtime.sendMessage({ cmd: "reject_pending", args: p.id }).catch(() => {});
    };
    cards.appendChild(d);
  });
}

// Live gate events keep the mirror in sync (queued → re-pull authoritative list;
// approved/rejected → drop locally, next pull reconciles).
function onGateEvent(e) {
  if (!e || !/^pending_/.test(e.type || "")) return;
  if (e.type === "pending_queued") { pullPending(); }
  else { pendingCards = pendingCards.filter((c) => c.id !== e.id); renderApprovals(); }
}

// ================= status strip + details polling =================
async function refresh() {
  let s;
  try {
    s = await chrome.runtime.sendMessage({ cmd: "panel_state" });
  } catch (e) {
    $("conn").textContent = "no response from background: " + String(e.message || e);
    return;
  }
  if (!s || !s.ok) {
    $("dot").className = "dot bad";
    $("conn").textContent = "status error" + (s && s.error ? ": " + s.error : "");
    return;
  }
  $("dot").className = "dot " + (s.connected ? "ok" : "bad");
  $("v").textContent = "v" + (s.version || "");
  const bits = [s.connected ? "connected" : "NOT connected", s.phase];
  if (s.mode) bits.push("(" + s.mode + ")");
  $("conn").textContent = bits.join(" · ");

  // v1 polish 3/4: per-task completion bell state rides panel_state — apply it and
  // repaint the dropdown in place when it's open (the 4s poll keeps bells honest
  // across SW restarts, which drop nothing: hapi.taskNotify lives in storage).
  if (s.taskNotify && typeof s.taskNotify === "object") {
    taskNotify = s.taskNotify;
    const tm = $("task_menu");
    if (tm && !tm.hidden) renderTaskMenu();
  }

  // Phase 3 slice B: keep approval cards honest across SW restarts — the gate queue is
  // in-memory, so a dead ext means no live pendings; on reconnect re-pull (also covers
  // first load: initial pull happens here).
  if (s.connected) {
    if (!extWasConnected) pullPending();
  } else if (pendingCards.length) {
    pendingCards = []; renderApprovals();
  }
  extWasConnected = !!s.connected;

  // v0.9.13 tab anchoring: show which tab "here" means in this window (piggybacks the 4s poll).
  try {
    const [act] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (act && act.id != null && act.url && /^https?:/i.test(act.url)) {
      viewingTab = { tabId: act.id, title: act.title || "", url: act.url };
      $("viewing").textContent = "\u{1F441} " + (act.title || act.url);
      $("viewing").title = act.url;
    } else {
      viewingTab = null;
      $("viewing").textContent = "";
    }
  } catch (_) {}

  tabOrigin = {};
  const box = $("tabs");
  box.innerHTML = "";
  // v0.9.47: segregated mode shows each tab's owning agent (its group title matched against
  // labelFor) so the wall is visible where it lives — drag between groups to reassign.
  let tabModeNow = "isolated";
  try { const rr = await chrome.storage.local.get(["hapi"]); tabModeNow = (((rr.hapi || {}).tabMode) === "shared") ? "shared" : "isolated"; } catch (_) {}
  if (!s.attached || !s.attached.length) {
    box.innerHTML = '<div class="empty">none attached</div>';
  } else {
    for (const a of s.attached) {
      tabOrigin[a.tabId] = a.origin || a.url;
      const d = document.createElement("div");
      d.className = "tab";
      let ownerTag = "";
      if (tabModeNow === "isolated") {
        const g = (s.groups || []).find((x) => x && x.tabId === a.tabId);
        let owner = "";
        if (g && g.groupTitle) for (const ag of agentsAvail) { if (String(g.groupTitle).trim() === labelFor(ag)) { owner = ag; break; } }
        ownerTag = `<span class="tag${owner ? "" : " unowned"}">${escapeHtml(owner ? labelFor(owner) : "unowned")}</span>`;
      }
      d.innerHTML = `<div class="ttl">${escapeHtml(a.title || a.url)} ${ownerTag}</div><div class="url">${escapeHtml(a.url)}</div>`;
      d.onclick = async () => {
        try {
          const t = await chrome.tabs.get(a.tabId);
          await chrome.windows.update(t.windowId, { focused: true });
          await chrome.tabs.update(a.tabId, { active: true });
        } catch (_) {}
      };
      box.appendChild(d);
    }
    if (tabModeNow === "isolated") {
      const hint = document.createElement("div");
      hint.className = "empty";
      hint.textContent = "Segregated by agent — drag tabs between their groups to change who can drive them.";
      box.appendChild(hint);
    }
  }

  $("log").textContent = (s.log || [])
    .map((l) => new Date(l.t).toLocaleTimeString() + "  " + l.msg)
    .join("\n") || "(empty)";

  if (!feedReady) { renderJournal(s.journal); feedReady = true; }
  renderNet(s.net);   // v0.9.62: read-only view of the netlog journal (pulled with state, not broadcast)
}

// ================= chat rendering =================
function clearEmpty(box) { const e = box.querySelector(".empty"); if (e) e.remove(); }
function scrollBottom() { const b = $("chat"); b.scrollTop = b.scrollHeight; }
// v0.9.46: attribution names can paint BEFORE the facts arrive (history renders before chat_tasks
// lands, labels load async). Re-sweep painted "who" spans whenever taskList or labels refresh.
function refreshAttribution() {
  const box = $("chat"); if (!box) return;
  for (const w of box.querySelectorAll(".who")) if (w.textContent !== "you") w.textContent = currentAgentLabel();
}

function userMsg(text) {
  const box = $("chat");
  clearEmpty(box);
  const d = document.createElement("div");
  d.className = "cmsg you";
  const w = document.createElement("span"); w.className = "who"; w.textContent = "you";
  const body = document.createElement("span"); body.className = "body"; body.textContent = text;
  d.appendChild(w); d.appendChild(body);
  box.appendChild(d);
  while (box.children.length > CHAT_CAP) box.removeChild(box.firstChild);
  scrollBottom();
}

// Create the in-flight agent bubble. Workline persists for the WHOLE turn
// (CLI FaceTicker layout: [face|dots] [verb] · elapsed); text streams below it.
function ensureTurn() {
  if (turnMsg) { updateActBtn(); return turnMsg; }   // v0.9.30: was updateStopBtn — deleted in v0.9.29; the ReferenceError here killed kaomoji, streaming deltas, tool rows AND steer-frame sends mid-turn
  const box = $("chat");
  clearEmpty(box);
  const d = document.createElement("div");
  d.className = "cmsg agent";
  const w = document.createElement("span"); w.className = "who"; w.textContent = currentAgentLabel();   // v0.9.29: group label; v0.9.46: per-agent (task's stamped agent)
  const wl = document.createElement("div"); wl.className = "workline";
  faceEl = document.createElement("span"); faceEl.className = "face";
  dotsEl = document.createElement("span"); dotsEl.className = "dots";
  dotsEl.innerHTML = "<span></span><span></span><span></span>";
  verbEl = document.createElement("span"); verbEl.className = "verb";
  durEl = document.createElement("span"); durEl.className = "dur";
  wl.appendChild(dotsEl); wl.appendChild(faceEl); wl.appendChild(verbEl); wl.appendChild(durEl);   // kaomoji right of the dots (the user's call)
  d.appendChild(w); d.appendChild(wl);
  worklogEl = document.createElement("div"); worklogEl.className = "worklog";   // v0.9.0: narration + tool lines, scrollable
  segEl = null;
  d.appendChild(worklogEl);
  box.appendChild(d);
  while (box.children.length > CHAT_CAP) box.removeChild(box.firstChild);
  turnMsg = d;
  turnStartedAt = Date.now();
  lastFrameAt = Date.now();   // watchdog baseline: bridge must keep talking within 2 min
  verbOverride = "";
  warmupUntil = Date.now() + 4500; gotAgentEvent = false;   // v0.9.40: measured init ≈ 4.5s — label auto-clears on first agent frame or timeout
  if (verbEl) verbEl.textContent = "warming up agent\u2026";   // paint immediately — don't wait for the first verb tick (random start, up to interval_ms away)
  faceIdx = animFrames.length ? Math.floor(Math.random() * animFrames.length) : 0;   // CLI: random start
  verbIdx = Math.floor(Math.random() * VERBS.length);                                // CLI: random start
  armIndicators();
  updateActBtn();   // v0.9.29: morph the action button to its running face
  scrollBottom();
  return d;
}

// v0.9.0: streaming text goes into the WORK LOG (dimmed, scrollable) so it's
// visually distinct from the final response; tool lines interleave in arrival order.
function workSeg() {
  if (!worklogEl || !turnMsg) return null;
  if (!segEl || !segEl.parentNode) {   // closed by a tool line → start a fresh segment below it
    segEl = document.createElement("span"); segEl.className = "tline";
    worklogEl.appendChild(segEl);
  }
  return segEl;
}
function scrollWorklog() { if (worklogEl) worklogEl.scrollTop = worklogEl.scrollHeight; }

// Frames ride the protocol from the agent adapter; re-arms on every status.
function startAnim(frames, intervalMs) {
  animFrames = Array.isArray(frames) ? frames : [];
  if (intervalMs) lastIntervalMs = intervalMs;
  if (!turnMsg || !faceEl) return;   // no live turn / already finished
  armIndicators();
}

// Turn complete: settle the bubble. `full` (authoritative, from the done frame)
// replaces accumulated deltas — repairs any lost mid-stream chunks.
function finishTurn(fullText, error, fallbackDelta, stopped) {
  if (!turnMsg) return;
  stopAnim();
  const wl = turnMsg.querySelector(".workline");
  if (wl) wl.remove();   // working indicator done — keep the text
  if (stopped) {   // v0.9.5: user hit ⏹ (or steered) — mark it, don't treat as an error
    const note = document.createElement("div");
    note.className = "stopnote";
    // v0.9.31: a steer that killed the turn is not a failure — label it honestly. We know which
    // control fired because WE sent the frame; the 2-min window keeps a stale steer from
    // mislabeling a much-later manual stop (e.g. one issued from the popup).
    if (lastSteerAt > lastStopAt && Date.now() - lastSteerAt < 120000) {
      note.textContent = "\u21AA superseded by your steer";
      note.classList.add("dim");
    } else {
      note.textContent = "\u23F9 stopped by user";
    }
    turnMsg.appendChild(note);
  }
  let body = turnMsg.querySelector(".body");
  if (!body) { body = document.createElement("span"); body.className = "body"; turnMsg.appendChild(body); }
  if (fullText) {
    body.textContent = fullText;
  } else if (!body.textContent) {
    if (error) turnMsg.classList.add("err");
    body.textContent = error ? ("⚠ " + error) : (fallbackDelta || "");
  }
  // v0.9.79 TTS: read the final reply aloud when voice output is on — only the settled final text, never
  // streamed deltas; skip stopped turns, errors, and empty replies.
  if (ttsOn && !stopped && !error) {
    const spoken = (body.textContent || "").trim();
    if (spoken) speakReply(spoken);
  }
  scrollBottom();
  openTools.clear();   // v0.9.29: turn settled — nothing in flight anymore
  turnMsg = null; faceEl = dotsEl = verbEl = durEl = null; worklogEl = segEl = null;   // worklog DOM stays — it's the record of the work
  updateActBtn();      // morph back to Send (a steer's new turn re-arms it via ensureTurn) — v0.9.32 fix: MUST run after turnMsg=null, since actFace() keys off it; painting first left a stale ⏹ face until the next keystroke
  if (!stopped && queued) flushQueue();   // v0.9.29: NATURAL completion → fire the queued message as the next turn (a user stop keeps it for a deliberate resend)
}

// ================= task bar =================
let menuNote = "";   // transient error line shown at the bottom of the task menu

function fmtWhen(ts) {
  if (!ts) return "";
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return new Date(ts * 1000).toLocaleDateString();
}

function iconBtn(label, cls) {
  const b = document.createElement("button");
  b.className = "ibtn" + (cls ? " " + cls : "");
  b.textContent = label;
  return b;
}

// One task row in the dropdown: title + last-active + hover actions (✎ rename · 🗑 delete).
function appendTaskRow(menu, t) {
  const d = document.createElement("div");
  d.className = "item";
  const wrap = document.createElement("div");
  wrap.className = "ttl2";
  const ttl = document.createElement("span");
  ttl.textContent = t.title;
  const w = document.createElement("span");
  w.className = "when";
  w.textContent = fmtWhen(t.last_active);
  wrap.appendChild(ttl); wrap.appendChild(w);
  // per-task actions: 🔔 notify (v1 polish 3/4) · 📁 working dir (v1 polish 4/4 — opencode rows
  // ONLY) · ✎ rename (inline input) · 🗑 delete (inline confirm)
  const acts = document.createElement("span");
  acts.className = "acts";
  const bellOn = !!(taskNotify[t.title]);
  const bell = iconBtn("\u{1F514}", "notify" + (bellOn ? " on" : ""));   // 🔔
  bell.title = "Notify on completion";
  if (bellOn) Object.assign(bell.style, emojiOnStyle());   // 🔔 is a color emoji — `color` can't repaint it (v0.9.71 hotfix)
  bell.onclick = (e) => {
    e.stopPropagation();   // don't switch tasks
    const next = !bellOn;
    // SW read-modify-writes hapi.taskNotify (other tasks' bells survive); on ok,
    // flip local state + repaint the row. panel_state (4s poll) reconciles anyway.
    chrome.runtime.sendMessage({ cmd: "task_notify_set", args: { session: t.title, on: next } })
      .then((r) => { if (r && r.ok) { if (next) taskNotify[t.title] = true; else delete taskNotify[t.title]; renderTaskMenu(); } })
      .catch(() => {});
  };
  const rn = iconBtn("✎", ""); rn.title = "rename task";
  rn.onclick = (e) => { e.stopPropagation(); startRename(d, t); };
  const del = iconBtn("🗑", "danger"); del.title = "delete task";
  del.onclick = (e) => { e.stopPropagation(); confirmDelete(d, t); };
  acts.appendChild(bell);
  // v1 polish 4/4: 📁 working dir — opencode rows ONLY (only opencode tasks have a mirror cwd;
  // the bridge rejects any other task with an explicit error). The row's title tooltip shows
  // the current cwd so the state is visible without opening the menu actions.
  const rowAgent = String(t.agent || agentDefault || "");
  if (rowAgent === "opencode") {
    const cwdVal = String(t.cwd || "");
    const folder = iconBtn("\u{1F4C1}", "cwd" + (cwdVal ? " on" : ""));   // 📁
    folder.title = cwdVal ? ("working dir: " + cwdVal) : "working dir: default workspace — click to set a custom path";
    if (cwdVal) Object.assign(folder.style, emojiOnStyle());   // 📁 is a color emoji — visible "set" chip (v0.9.71 hotfix)
    folder.onclick = (e) => { e.stopPropagation(); openCwdModal(t); };
    acts.appendChild(folder);
    d.title = cwdVal ? ("working dir: " + cwdVal) : "working dir: default workspace (~/opencode-workspaces/" + t.title + ") — 📁 to change";
  }
  acts.appendChild(rn); acts.appendChild(del);
  d.appendChild(wrap); d.appendChild(acts);
  d.onclick = () => switchTask(t.title);
  menu.appendChild(d);
}

function renderTaskMenu() {
  const menu = $("task_menu");
  menu.innerHTML = "";
  // v0.9.74 agent lockout: an explicit agent pick shows ONLY that agent's tasks — foreign tasks
  // are locked out (clicking one would route its turns to its stamped agent, not the pick).
  // No pick (following the default) → full list, as before.
  const visible = agentPick ? taskList.filter((t) => taskVisibleForAgent(t, agentPick, agentDefault)) : taskList;
  if (!visible.length && !menuNote) {
    const e = document.createElement("div");
    e.className = "item";
    e.textContent = agentPick ? "no " + labelFor(agentPick) + " tasks yet — send a message to start one" : "no tasks yet — send a message to start one";
    e.style.color = "#7d8595";
    menu.appendChild(e);
    return;
  }
  // v0.9.46 multi-agent: when tasks span MORE THAN ONE agent, group by agent — a section header per
  // label (active agent's section floats to top, recency within each). Single-agent lists stay flat,
  // so existing single-agent panels look exactly as before.
  const recency = (t) => t.last_active || 0;
  const effAgent = (t) => String(t.agent || agentDefault || "");
  if (new Set(visible.map(effAgent)).size > 1) {
    const groups = new Map();
    for (const t of visible) { const a = effAgent(t); if (!groups.has(a)) groups.set(a, []); groups.get(a).push(t); }
    [...groups.entries()]
      .sort((x, y) => Math.max(...y[1].map(recency)) - Math.max(...x[1].map(recency)))   // most-active agent first
      .forEach(([a, list]) => {
        const h = document.createElement("div");
        h.className = "tgroup";
        h.textContent = labelFor(a);
        menu.appendChild(h);
        for (const t of [...list].sort((p, q) => recency(q) - recency(p))) appendTaskRow(menu, t);
      });
  } else {
    for (const t of visible) appendTaskRow(menu, t);   // bridge already sorts by recency desc
  }
  if (menuNote) {
    const n = document.createElement("div");
    n.className = "errnote";
    n.textContent = menuNote;
    menu.appendChild(n);
  }
}

// Inline rename: swap the row for an input. Enter/blur commits, Esc cancels.
// The bridge moves registry key + state.db title together (chat_renamed frame).
function startRename(el, t) {
  el.innerHTML = "";
  const inp = document.createElement("input");
  inp.className = "ren"; inp.value = t.title; inp.maxLength = 80;
  el.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const commit = (ok) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (ok && v && v !== t.title) {
      chrome.runtime.sendMessage({ cmd: "chat_rename", args: { session: t.title, title: v } }).catch(() => {});
    }
    renderTaskMenu();   // repaint; chat_renamed / chat_rename_error refresh in place
  };
  inp.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") commit(true);
    else if (e.key === "Escape") commit(false);
  };
  inp.onblur = () => commit(true);
}

// Inline delete confirm: one click is not enough to drop a conversation.
function confirmDelete(el, t) {
  el.innerHTML = "";
  const q = document.createElement("span");
  q.className = "delq";
  q.textContent = `delete "${t.title}"?`;
  const yes = iconBtn("Yes", "danger");
  const no = iconBtn("No", "");
  yes.onclick = (e) => { e.stopPropagation(); chrome.runtime.sendMessage({ cmd: "chat_delete", args: { session: t.title } }).catch(() => {}); };
  no.onclick = (e) => { e.stopPropagation(); renderTaskMenu(); };
  el.append(q, yes, no);
}

// ---- v1 polish 4/4: per-task working dir (📁 on opencode rows) ----
// The runner uses this path as the turn's Popen cwd (opencode v2 dropped `run --dir`).
// Empty = the default ~/opencode-workspaces/<slug> workspace. The bridge stores it in the
// opencode mirror row; the optimistic-close + frame-reconcile pattern matches rename/delete
// (the task_cwd_set frame is authoritative and repaints the row tooltip).
let cwdModalTask = null;   // the task row this modal is editing (null = closed)
function openCwdModal(t) {
  cwdModalTask = t;
  $("cwd_title").textContent = "working directory — " + t.title;
  const inp = $("cwd_in");
  inp.value = String(t.cwd || "");
  const err = $("cwd_err");
  err.hidden = true; err.textContent = "";
  $("cwd_modal").hidden = false;   // [hidden]{display:none} rule in panel.html keeps this reliable (v0.9.21)
  hideMenu();
  inp.focus(); inp.select();
}
function closeCwdModal() {
  $("cwd_modal").hidden = true;
  cwdModalTask = null;
}
function saveCwd() {
  if (!cwdModalTask) return;
  const t = cwdModalTask;
  const cwd = $("cwd_in").value.trim();
  chrome.runtime.sendMessage({ cmd: "task_cwd_set", args: { session: t.title, cwd: cwd } })
    .then((r) => {
      if (r && r.ok) closeCwdModal();   // frame sent to the bridge — the task_cwd_set frame reconciles
      else { const err = $("cwd_err"); err.textContent = String((r && r.error) || "could not reach the service worker"); err.hidden = false; }
    })
    .catch((e) => { const err = $("cwd_err"); err.textContent = String((e && e.message) || "service worker unreachable"); err.hidden = false; });
}

function toggleMenu() {
  const menu = $("task_menu");
  if (menu.hidden) {
    menuNote = "";   // clear any stale error line on reopen
    chrome.runtime.sendMessage({ cmd: "chat_list" }).catch(() => {});
    renderTaskMenu();   // paint immediately; chat_tasks frame refreshes in place
    menu.hidden = false;
  } else hideMenu();
}

function hideMenu() { $("task_menu").hidden = true; }

// v0.9.46: first free name for a base label, checked against known task titles (case-insensitive).
function nextFreeName(base) {
  const taken = new Set(taskList.map((t) => String(t.title || "").toLowerCase()));
  let n = 1;
  while (taken.has((n === 1 ? base : base + " " + n).toLowerCase())) n++;
  return n === 1 ? base : base + " " + n;
}

function updateTaskLabel() { $("task_btn").textContent = (currentTask ? currentTask : labelFor(agentPick || agentDefault)) + " ▾"; }   // v0.9.46: draft state shows the effective agent's name, not "tasks"

// v0.9.50: remember which agent the panel is currently on — the popup's main Attach follows this
// ("attach to whatever is selected in the panel"). Set on task switch, task-list arrival, and picker change.
function persistPanelAgent(a) {
  try { hapiRmw((c) => { c.panelAgent = String(a || ""); }); } catch (_) {}
  maybeRefreshCatalog();   // v0.9.54: model picker follows the agent context
}

// Switch active task: label + persist choice + restore that conversation.
// Blocked while a turn is in flight — live frames would stream into the wrong box.
function switchTask(name) {
  if (turnMsg) return;   // agent still working on the current task
  // v0.9.74 lockout chokepoint: never land on a task stamped for a DIFFERENT agent than the active
  // pick (covers menu clicks + any future path; unknown stamps fall through — the chat_tasks
  // convergence catches them once stamps arrive).
  if (name) { const tt = taskList.find((x) => x.title === name); if (lockoutLeaveTask(tt && tt.agent, agentPick)) name = ""; }
  currentTask = name || "";
  updateTaskLabel();
  saveLastTask(currentTask);
  { const tt = taskList.find((x) => x.title === currentTask); persistPanelAgent(currentTask ? (tt && tt.agent ? String(tt.agent) : "") : String(agentPick || agentDefault || "")); }   // v0.9.50: attach context follows the selection
  const box = $("chat");
  box.innerHTML = "";
  if (!currentTask) {
    box.innerHTML = '<div class="empty">no messages yet — say hi</div>';   // fresh draft
  } else {
    requestHistory(currentTask);   // chat_history_result renders it (or the empty note)
  }
}

$("task_btn").onclick = (e) => { e.stopPropagation(); toggleMenu(); };
$("new_task").onclick = () => switchTask("");   // fresh draft: clear box, forget the name
document.addEventListener("click", (e) => {
  if (!$("task_menu").hidden && !e.target.closest(".taskbar")) hideMenu();
});

// ================= send + bridge frames =================
// v0.9.77: the pick the bridge gets is {provider, id, effort} — effort rides INDEPENDENTLY of the
// model pick, so an effort-only selection (agent-default model + a thinking level) still rides.
function buildModelPick() {
  if (!modelCatalog) return null;
  // v0.9.77-review: effort is claude-only. effortSel persists across agent switches (the agent
  // pick handler and the model_catalog handler never clear it — only modelSel is reset), so a
  // leftover Claude effort pick would otherwise ride onto a hermes/opencode/gemini turn. The
  // whitelist keeps --effort out of a non-claude argv, but the turn log would show a bogus
  // effort=. Only forward it when the CURRENT catalog actually has an effort group — mirrors
  // updateModelBtn's chip display gate (~line 381).
  const canEffort = !!(modelCatalog.effort && (modelCatalog.effort.levels || []).length);
  const hasModel = !!(modelSel && modelSel.id);
  const hasEffort = canEffort && !!effortSel;
  if (!hasModel && !hasEffort) return null;   // v0.9.77: effort-only pick (no model) is a valid selection too
  return { provider: hasModel ? modelSel.provider : "", id: hasModel ? modelSel.id : "", effort: hasEffort ? effortSel : "" };
}
// v0.9.29: core send takes explicit text so the queue flush can reuse it; sendChat is the
// input-box wrapper (idle → normal send, running+typing → STEER — bridge stops the running
// turn and restarts it with this text).
async function sendText(text) {
  if (!text) return;
  if (turnMsg) lastSteerAt = Date.now();   // v0.9.31: a send while a turn is live IS the steer — remember it for honest labeling
  userMsg(text);
  histPush(text);   // v0.9.6: ↑ recalls this later
  ensureTurn();   // arms indicators (dots until first status frame brings faces)
  let at = viewingTab;
  try {   // v0.9.13 tab anchoring: fresh pull AT SEND TIME — the 4s poll can be stale right after a tab switch
    const [act] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (act && act.id != null && act.url && /^https?:/i.test(act.url)) {
      at = viewingTab = { tabId: act.id, title: act.title || "", url: act.url };
    }
  } catch (_) {}
  // v0.9.46: new chats are named after their agent — "Opencode", then "Opencode 2"… The bridge uses a
  // provided session verbatim (task_slug only applies to empty-session sends, which the panel no longer
  // does), so pre-naming is pure client-side. Caveat: names beyond the dropdown's 30-row cap are
  // invisible here — a collision would continue that old task instead of starting fresh (rename it first).
  if (!currentTask) {
    currentTask = nextFreeName(labelFor(agentPick || agentDefault));
    updateTaskLabel(); saveLastTask(currentTask);
  }
  const mPick = buildModelPick();   // v0.9.77: {provider, id, effort} or null (effort rides independently of the model pick)
  const frame = { t: "chat", session: currentTask, text, sent_at: Date.now() };   // v0.9.11: sent_at for lag telemetry
  if (at) frame.active_tab = at;   // v0.9.13: which tab "here" means — the bridge injects it into the agent prompt
  if (mPick) frame.model = mPick;   // v0.9.72: attach the pick only when the current agent's catalog exists — a cloud agent has none; an unvalidated/stale pick must not ride the frame
  if (agentPick) frame.agent = agentPick;   // v0.9.45 multi-agent: routes NEW tasks to the picked agent (bridge stamps once at first turn)
  if (!ctlSend(frame)) {
    chrome.runtime.sendMessage({ cmd: "chat_send", args: { session: currentTask, text, active_tab: at || null,
                                                           model: mPick,
                                                           agent: agentPick || "" } })   // v0.9.45: SW fallback path carries the pick too
      .catch((e) => finishTurn(null, null, "send failed: " + (e.message || e)));
  }
}
async function sendChat() {
  const inp = $("chat_in");
  const text = inp.value.trim();
  if (!text) return;   // empty box: nothing to send (Stop face is handled by the button, not Enter)
  if (sttStopForSend) sttStopForSend();   // v0.9.79: end a live 🎤 session — stop mic, don't refill the cleared box
  if (ttsOn && window.speechSynthesis) { try { speechSynthesis.cancel(); } catch (_) {} }   // v0.9.79: don't let the last reply talk over the new turn
  inp.value = "";
  updateActBtn();   // v0.9.29: programmatic clear doesn't fire the input event — repaint now (steer → stop face)
  await sendText(text);
}

// v0.9.29: ONE morphing action button (desktop parity). Faces:
//   idle            → Send  — normal send
//   running, empty  → Stop  — kills the turn
//   running, typing → Steer when the model is talking (interrupt + redirect now)
//                     Queue while a tool row is in flight (saves the message; auto-sends as the
//                     next turn when this one finishes naturally). The face follows live activity:
//                     openTools tracks chat_tool start/done pairs, so it flips exactly when work starts/ends.
const QUEUE_SVG = '<svg class="qi" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 4.8 L12.8 11.2"/><path d="M9.6 11.2 L12.8 11.2 L12.8 8"/><path d="M12.8 4.8 L3.2 11.2"/><path d="M6.4 11.2 L3.2 11.2 L3.2 8"/></svg>';
function actFace() {
  const typing = !!$("chat_in").value.trim();
  if (!turnMsg) return typing ? "send" : "idle";   // v0.9.37: empty box → idle face, typing → send (click behaves identically)
  if (!typing) return "stop";
  return openTools.size ? "queue" : "steer";
}
const ACT_TITLES = { idle: "Ready — type a message", send: "Send message", stop: "Stop this turn", steer: "Steer — interrupt now and redirect with your text", queue: "Queue — sends automatically when the current turn finishes" };
// v0.9.37: Higgsfield-generated circular button art (one sheet, auto-cropped) — each face is a
// self-contained badge carrying its own state color. One <img> per face prebuilt so morphing
// repaints are node swaps, not re-decodes; if an image ever fails to load, that face falls back
// to the old glyph (the art files ship in icons/, so this only triggers on a broken sync).
const ACT_ICONS = { idle: "icons/act_idle.png", send: "icons/act_send.png", stop: "icons/act_stop.png", steer: "icons/act_steer.png", queue: "icons/act_queue.png" };
const ACT_GLYPHS = { idle: "\u00B7", send: "\u2191", stop: "\u23F9", steer: "\u21AA", queue: "\u2261" };
const ACT_IMG = {};
for (const f of Object.keys(ACT_ICONS)) {
  const im2 = document.createElement("img");
  im2.src = chrome.runtime.getURL(ACT_ICONS[f]);
  im2.alt = ""; im2.className = "act-ic";
  im2.onerror = () => { im2.dataset.failed = "1"; };
  ACT_IMG[f] = im2;
}
function updateActBtn() {
  const b = $("act_btn"); if (!b) return;
  const f = actFace();
  b.className = "f-" + f;
  b.title = ACT_TITLES[f];
  b.innerHTML = "";
  const im2 = ACT_IMG[f];
  if (im2.dataset.failed) { b.textContent = ACT_GLYPHS[f] || ""; return; }   // art missing → glyph fallback
  b.appendChild(im2);
}
function doStop() {
  lastStopAt = Date.now();   // v0.9.31: manual ⏹ — the killed bubble gets "stopped by user", not "superseded"
  // v0.9.9: ride the direct channel when open — mid-turn SW sends stall under Chrome throttling.
  if (!ctlSend({ t: "chat_stop", session: currentTask, sent_at: Date.now() })) {   // v0.9.11: sent_at for lag telemetry
    chrome.runtime.sendMessage({ cmd: "chat_stop", args: { session: currentTask } }).catch(() => {});
  }
}
$("act_btn").onclick = () => {
  const f = actFace();
  if (f === "send" || f === "idle") sendChat();   // v0.9.37: idle behaves exactly like send
  else if (f === "stop") doStop();
  else queueOrSteer();   // steer or queue per face
};
updateActBtn();   // v0.9.39: paint the real face on first load — the static markup in panel.html is a bare ↑ fallback that only looked right under the old per-state CSS; without this call the idle robot never appeared until the first keystroke

// v0.9.29 queue: hold a message while the turn runs; flushQueue fires it as a fresh turn on
// natural completion (finishTurn). A user stop/steer keeps it — deliberate, visible in the chip.
function renderQueueBar() {
  const bar = $("queuebar"); if (!bar) return;
  if (!queued) { bar.hidden = true; return; }
  bar.hidden = false;
  $("qtext").textContent = queued.length > 80 ? queued.slice(0, 77) + "…" : queued;
}
$("qclear").onclick = () => { queued = ""; renderQueueBar(); updateActBtn(); };
function queueOrSteer() {
  const inp = $("chat_in");
  const text = inp.value.trim();
  if (!text) return;
  if (actFace() === "queue") { if (sttStopForSend) sttStopForSend(); queued = text; inp.value = ""; renderQueueBar(); }   // tool in flight — wait for turn end
  else sendChat();   // model talking — steer now: bridge stops the running turn, restarts with this text
  updateActBtn();
}
function flushQueue() {
  if (!queued) return;
  const text = queued;
  queued = "";
  renderQueueBar();
  sendText(text);   // fresh turn — same path as a normal send (userMsg, histPush, ensureTurn, frame)
}

$("chat_in").addEventListener("keydown", (ev) => {
  if (scOpen()) {   // Phase 5 slice D: shortcut menu owns the keys while open
    if (ev.key === "ArrowDown") { scMove(1); ev.preventDefault(); return; }
    else if (ev.key === "ArrowUp") { scMove(-1); ev.preventDefault(); return; }
    else if (ev.key === "Enter" || ev.key === "Tab") { scPick(scSel >= 0 ? scSel : 0); ev.preventDefault(); return; }
    else if (ev.key === "Escape") { hideScMenu(); ev.preventDefault(); return; }
  }
  if (ev.key === "Enter") {
    // v0.9.29: Enter mirrors the button face — queue when a tool is in flight, steer otherwise.
    if (actFace() === "queue") queueOrSteer();
    else sendChat();   // idle → normal send; running+typing → steer; empty box → no-op
  }
  else if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
    if (histRecall(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); updateActBtn(); }   // v0.9.6 prompt history; recall changes box text → face may flip
  }
});
$("chat_in").addEventListener("input", () => { updateScMenu(); updateActBtn(); });   // Phase 5 slice D: live / filter + v0.9.29 face follows typing

let sttStopForSend = null;   // set by initVoiceInput(); sendChat / queue path call it to end a live 🎤 session
// ═══ v0.9.79 VOICE INPUT (STT) — slice 1 of the roadmap voice card ═══
// Push-to-talk 🎤: click to listen, click again OR ~5 s of silence to stop. Committed words APPEND into
// the chat box (editable, NEVER auto-sent); interim words show only in the #stt_hint line. Mic-gated by
// the origin's microphone permission; the panel can't prompt, so 🎤 opens mic-grant.html (a tab) to grant
// it once. On Send, sttStopForSend() ends the session so the mic stops and the cleared box isn't refilled.
(function initVoiceInput(){
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = $("mic_btn"), hint = $("stt_hint");
  if (!btn) return;
  if (!SR) { btn.disabled = true; btn.style.opacity = ".35"; btn.title = "Speech recognition unavailable in this Chrome build"; return; }
  let rec = null, live = false, base = "", finals = "", silence = null, suppress = false;
  const setLive = (on) => {
    live = on;
    btn.classList.toggle("rec", on);
    btn.title = on ? "Listening… click to stop" : "Voice input";
    if (!on) { hint.hidden = true; hint.textContent = ""; }
  };
  const armSilence = () => { clearTimeout(silence); silence = setTimeout(() => { if (live && rec) rec.stop(); }, 5000); };
  const repaint = () => { const inp = $("chat_in"); inp.value = base + finals; updateActBtn(); };
  const start = () => {
    const cur = $("chat_in").value;
    base = cur && !/\s$/.test(cur) ? cur + " " : cur;   // keep what's typed, add a separator
    finals = "";
    rec = new SR();
    rec.lang = navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => { setLive(true); armSilence(); };
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finals += r[0].transcript.trim() + " ";
        else interim += r[0].transcript;
      }
      if (!suppress) repaint();
      if (interim) { hint.hidden = false; hint.textContent = interim; }
      armSilence();
    };
    rec.onerror = (e) => {
      console.warn("[hapi-stt]", e.error, e.message || "");   // exact code, for diagnosis if it misbehaves
      const msg = {
        "not-allowed":         "🎤 Mic access OK but SpeechRecognition was refused here — Chrome may block it in the panel (fallback needed)",
        "service-not-allowed": "🎤 Voice service not permitted — check the microphone permission",
        "no-speech":           "🎤 Didn't hear anything — try again",
        "audio-capture":       "🎤 No microphone found",
        "network":             "🎤 Voice service offline — Chrome speech recognition needs internet",
      }[e.error] || ("🎤 Voice error: " + e.error);
      if (e.error !== "abort") { hint.hidden = false; hint.textContent = msg; }
      if (e.error !== "no-speech" && rec) rec.stop();
    };
    rec.onend = () => {
      clearTimeout(silence); setLive(false);
      if (!suppress) { repaint(); $("chat_in").focus(); }   // normal stop leaves the transcript editable in the box
      rec = null; suppress = false;
    };
    try { rec.start(); } catch (_) { setLive(false); }
  };
  // End a live 🎤 session for the Send path: stop the mic and suppress the box rewrite, so a late
  // recognition result can't drop the transcript back into the box sendChat just cleared.
  sttStopForSend = () => { if (!rec) return; suppress = true; setLive(false); rec.stop(); };
  // The side panel cannot show the mic prompt itself, so we check the origin's mic state and, if not
  // already granted, open the grant page in a TAB (where Chrome CAN prompt). Permission then sticks to
  // this extension origin, and the panel's SpeechRecognition works on the next 🎤 click.
  const ensureMic = () => (navigator.permissions && navigator.permissions.query)
    ? navigator.permissions.query({ name: "microphone" }).then(p => p.state).catch(() => "unknown")
    : Promise.resolve("unknown");
  const openGrant = () => { try { chrome.tabs.create({ url: chrome.runtime.getURL("mic-grant.html") }); } catch (_) {} };
  btn.onclick = async () => {
    if (live) { if (rec) rec.stop(); return; }
    const state = await ensureMic();
    if (state === "granted") { start(); return; }
    hint.hidden = false;
    hint.textContent = state === "denied"
      ? "🎤 Mic blocked — opening the grant page. If it stays blocked, allow it at chrome://settings/content/microphone, then click 🎤 again."
      : "🎤 Opening mic permission — allow the prompt in the tab that just opened, then click 🎤 again.";
    openGrant();
  };
})();

// ═══ v0.9.79 VOICE OUTPUT (TTS) — speaks the FINAL reply only, opt-in via the header 🔊 toggle ═══
// Opt-in + persisted in hapi.tts. Only the authoritative final text (from the done frame) is spoken —
// never streamed deltas. Turning off, sending a new turn, or a new reply cancels prior speech.
let ttsOn = false;
let ttsVoice = null;
(function initVoiceOutput(){
  const btn = $("tts_btn");
  if (!btn) return;
  if (!("speechSynthesis" in window)) { btn.disabled = true; btn.style.opacity = ".35"; btn.title = "Speech synthesis unavailable in this Chrome build"; return; }
  const paint = () => { btn.textContent = ttsOn ? "🔊" : "🔇"; btn.title = "Voice output — read replies aloud (" + (ttsOn ? "on" : "off") + ")"; };
  const pickVoice = () => {
    const vs = speechSynthesis.getVoices();
    if (!vs.length) return;
    ttsVoice = vs.find((v) => v.lang === "en-US") || vs.find((v) => /^en/i.test(v.lang)) || vs[0] || null;
  };
  pickVoice();
  try { speechSynthesis.addEventListener("voiceschanged", pickVoice); } catch (_) { speechSynthesis.onvoiceschanged = pickVoice; }
  (async () => { try { const r = await chrome.storage.local.get(["hapi"]); ttsOn = !!(r.hapi && r.hapi.tts); } catch (_) {} paint(); })();
  btn.onclick = () => {
    ttsOn = !ttsOn;
    if (!ttsOn) { try { speechSynthesis.cancel(); } catch (_) {} }
    paint();
    hapiRmw((c) => { c.tts = ttsOn; });
  };
})();
function speakReply(text) {
  if (!ttsOn || !text || !window.speechSynthesis) return;
  try {
    speechSynthesis.cancel();   // never stack replies
    const u = new SpeechSynthesisUtterance(text);
    if (ttsVoice) u.voice = ttsVoice;
    u.lang = (ttsVoice && ttsVoice.lang) || "en-US";
    u.rate = 1.05;
    speechSynthesis.speak(u);
  } catch (_) {}
}

// Frames forwarded by the SW from the bridge: chat_reply / chat_status / chat_tasks / chat_history_result.
function onBridgeFrame(m) {
  // Learn the resolved task name for new tasks (bridge names them from msg 1).
  if (!currentTask && m.session) { currentTask = m.session; updateTaskLabel(); saveLastTask(currentTask); }

  // v0.9.117 (fan-out safety): the bridge now mirrors EVERY session's chat frames to
  // EVERY connected browser (each browser's SW relays to its own panel — before this,
  // frames only reached the primary browser and second-browser panels were blind).
  // In exchange a panel renders ONLY its own session's frames; draft state (no
  // currentTask) accepts any — that is how a brand-new task names itself back into
  // the panel that started it. The filter sits ABOVE the watchdog feed on purpose:
  // another session's chatter must not mask a dead turn of ours.
  if ((m.t === "chat_status" || m.t === "chat_reply" || m.t === "chat_tool" ||
       m.t === "chat_state" || m.t === "chat_model_loading" || m.t === "chat_model_lock_failed" ||
       m.t === "chat_model_applied" || m.t === "chat_stop_ack") &&
      m.session && currentTask && m.session !== currentTask) return;

  // Watchdog feed: any live frame proves the bridge is still talking.
  if (m.t === "chat_status" || m.t === "chat_reply" || m.t === "chat_tool" || m.t === "chat_model_loading"
      || m.t === "chat_model_lock_failed" || m.t === "chat_model_applied") { lastFrameAt = Date.now();   // v0.9.34 M3: a long auto-load must not trip the dead-turn watchdog
    // v0.9.40: first agent-originated frame ends the warmup label — chat_tool and text deltas only come from the agent (the bridge's own t=0 "thinking" status must NOT clear it)
    if (m.t === "chat_tool" || (m.t === "chat_reply" && m.delta)) gotAgentEvent = true; }

  if (m.t === "chat_stop_ack") {
    // v0.9.109 P-B: the bridge answers EVERY ⏹ now. killed:true → the dying turn's done
    // frame does the normal stopped settle. killed:false while a turn bubble is still live
    // means nothing was actually running (or our DISPLAY path died mid-turn while the
    // bridge finished the turn) — the wedge. Settle the bubble and repaint from history so
    // the user sees the real reply instead of a spinner that never ends. Additive: an old
    // bridge never sends this frame, so the rule is a no-op there.
    if (turnMsg && m.killed === false) {
      finishTurn(null, null, "", false);
      requestHistory(currentTask);
    }
    return;
  }

  if (m.t === "turn_state_result") {
    // v0.9.109 P-C (RC1 killer): the panel's own bridge-truth answer. running:true keeps the
    // bubble exactly as-is. running:false while our bubble is still live = the done frame
    // never reached us (extension reload kills the SW→runtime.sendMessage display hop while
    // this WS keeps working — the bridge thinks it delivered it, so NO pending_done replay
    // ever fires). Settle and repaint the real reply from history.
    if (m.session && m.session !== currentTask) return;   // stale answer about another task
    if (turnMsg && m.running === false) {
      // The bridge pops chat_procs BEFORE it emits the done frame (server.py 2737 vs 2755), so
      // a false answer can race a done frame already in flight. Give that frame a beat to
      // settle normally (with its authoritative `full` text) before recovering via history.
      const bubble = turnMsg;
      setTimeout(() => {
        if (turnMsg !== bubble) return;   // done frame (or a new turn) took it
        finishTurn(null, null, "", false);
        requestHistory(currentTask);
      }, 800);
    }
    return;
  }

  if (m.t === "chat_default_set") {   // v0.9.57: ⚑ result — re-render the default tag/flags from bridge truth
    if (!m.ok) { console.warn("set default failed:", m.error || ""); return; }
    if (agentPick && agentPick === prevDefaultAtSet) {   // my pick was tracking the old default → keep following
      agentPick = null;
      hapiRmw((c) => { c.agentPick = ""; });
    }
    prevDefaultAtSet = null;
    agentDefault = String(m.agent || "");
    renderAgentPop(); updateAgentBtn(); refreshAttribution(); renderTaskMenu();   // tag/flags + draft attribution follow the new default
    return;
  }

  if (m.t === "model_catalog") {   // v0.9.32: picker catalog answer (null = backend has no picker)
    const servedFor = String(m.agent || "");   // v0.9.54: which agent context this was served for (""=union/legacy)
    if (modelCatalogStale(servedFor, catalogReqAgent, catalogAgent())) return;   // v0.9.73: stale — switched agents mid-flight, or a late union answer vs an active per-agent context
    modelCatalog = m.catalog || null;
    modelCatAt = Date.now();
    modelCatFor = servedFor;
    // v0.9.54: selection not in this agent's catalog → reset to its default (or back to backend default) —
    // a stale pick would otherwise be sent to an agent that can't run it. Chip label updates via saveModelSel.
    if (modelSel && modelCatalog) {
      const prov = (modelCatalog.providers || []).find((p) => p.provider === modelSel.provider);
      if (!prov || !(prov.models || []).includes(modelSel.id)) {
        const d = modelCatalog.default;
        saveModelSel(d ? { provider: String(d.provider), id: String(d.model) } : null);
      }
    }
    catalogWait = false;
    updateModelBtn();
    if (modelPopOpen()) { if (wantEdit) { wantEdit = false; enterEditMode(); } else renderModelPop(); }   // v0.9.33 M2: "Edit Models…" clicked before the catalog landed → honor it now
    if (modelCatalog) saveCatalogCache(modelCatalog);   // v0.9.32 polish: persist → instant chip on next panel open
    return;
  }

  if (m.t === "chat_model_loading") {   // v0.9.34 M3: LM Studio auto-load in flight — show it instead of a dead wait
    ensureTurn();
    verbOverride = "loading " + friendlyModel(m.model || "");   // renders in the verb slot, same place tool verbs live
    tickVerb();
    return;
  }

  if (m.t === "chat_model_lock_failed" || m.t === "chat_model_applied") {
    // v0.9.110: the gateway session's model truth, painted. A failed /model lock means the pick
    // is NOT applied (turn runs the session's own model) — the 2026-12-27 incident was silent
    // staleness, so this line is never optional. An applied-model line only arrives when the
    // session's model differs from the stamped pick.
    ensureTurn();
    const wl = worklogEl;
    if (!wl) return;
    const row = document.createElement("div"); row.className = "tline";
    const tag = document.createElement("span");
    if (m.t === "chat_model_lock_failed") {
      tag.className = "err";
      tag.textContent = "\u26a0 model pick NOT applied (" + friendlyModel(m.model || "") + ") — running the session\u2019s default model";
    } else {
      tag.className = "tool";
      tag.textContent = "\u2192 session model: " + friendlyModel(m.model || "") + " (not the picked " + friendlyModel(m.picked || "") + ")";
    }
    row.appendChild(tag);
    wl.appendChild(row);
    scrollWorklog();
    return;
  }

  if (m.t === "chat_status") {
    ensureTurn();
    startAnim(m.frames, m.interval_ms);
    // CLI parity: a known tool freezes the verb to its activity word;
    // otherwise generic verbs keep rotating.
    verbOverride = (m.phase === "tool" && m.tool) ? (TOOL_VERBS[m.tool] || m.tool) : "";
    tickVerb();   // apply immediately instead of waiting for the next tick
  } else if (m.t === "chat_tool") {
    // v0.9.0: work-log entry — tool start/done lines interleave with narration.
    ensureTurn();
    const wl = worklogEl;
    if (!wl) return;
    segEl = null;   // close any open narration segment — next delta starts below the tool line
    // v0.9.29: track in-flight tools so the morphing button's face flips steer↔queue exactly when work starts/ends.
    if (m.kind === "start") { openTools.add(m.tool || "?"); updateActBtn(); }
    else if (m.kind === "done") { openTools.delete(m.tool || "?"); updateActBtn(); }
    let row = null;
    if (m.kind === "done") {   // fold duration/result into the matching open start line
      const rows = wl.querySelectorAll(".toolrow");
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].dataset.tool === m.tool && !rows[i].dataset.done) { row = rows[i]; break; }
      }
    }
    if (!row) {
      row = document.createElement("div"); row.className = "tline toolrow";
      row.dataset.tool = m.tool || "";
      const t = document.createElement("span"); t.className = "tool"; t.textContent = "\u2699 " + (m.tool || "?");
      row.appendChild(t);
      if (m.kind === "start" && m.brief) {
        const b = document.createElement("span"); b.textContent = "  " + m.brief; row.appendChild(b);
      }
      wl.appendChild(row);
    }
    if (m.kind === "done") {
      row.dataset.done = "1";
      if (m.duration_ms != null) {
        const d = document.createElement("span");
        d.textContent = " \u00b7 " + (m.duration_ms < 1000 ? m.duration_ms + "ms" : (m.duration_ms / 1000).toFixed(1) + "s");
        row.appendChild(d);
      }
      const mark = document.createElement("span"); mark.className = m.is_error ? "err" : "ok";
      mark.textContent = m.is_error ? " \u2717" : " \u2713";
      row.appendChild(mark);
      if (m.output) {
        const o = document.createElement("span"); o.className = "tout";
        o.textContent = "\n   " + m.output; row.appendChild(o);
      }
    }
    scrollWorklog();
  } else if (m.t === "chat_reply") {
    if (!m.done && m.delta) {
      ensureTurn();
      const s = workSeg();
      if (s) { s.textContent += m.delta; scrollWorklog(); }   // v0.9.0: narration streams into the work log
      scrollBottom();
    } else if (m.done) {
      finishTurn(m.full || null, m.error || null, m.delta || "", !!m.stopped);
    }
  } else if (m.t === "chat_tasks") {
    taskList = m.tasks || [];
    renderTaskMenu();   // refresh in place if the dropdown is open
    refreshAttribution();   // v0.9.46: per-task agent facts just landed — fix any attribution painted before them
    { const tt = taskList.find((x) => x.title === currentTask);
      if (tt && tt.agent) {
        if (lockoutLeaveTask(tt.agent, agentPick)) switchTask("");   // v0.9.74: a (restored) pick ≠ this task's agent → never sit on a foreign task
        else persistPanelAgent(tt.agent);   // v0.9.50: attach context follows the selected task once its agent is known (covers boot restore, where switchTask ran before this list arrived)
      } }
  } else if (m.t === "chat_history_result") {
    // Stale-response guard: only apply if this is still the active task.
    if (m.session === currentTask) renderHistory(m.msgs);
  } else if (m.t === "chat_renamed") {
    for (const t of taskList) if (t.title === m.old) t.title = m.title;
    if (currentTask === m.old) { currentTask = m.title; updateTaskLabel(); saveLastTask(currentTask); }
    renderTaskMenu();   // history unchanged — same session id, only the name moved
  } else if (m.t === "chat_deleted") {
    taskList = taskList.filter((t) => t.title !== m.session);
    if (currentTask === m.session) switchTask("");   // reset to draft + clear box
    renderTaskMenu();
  } else if (m.t === "chat_rename_error" || m.t === "chat_delete_error") {
    menuNote = String(m.error || "action failed");
    renderTaskMenu();   // error line shows at the bottom of the open dropdown
  } else if (m.t === "task_cwd_set") {
    // v1 polish 4/4: per-task working dir result from the bridge (reply to the 📁 Save).
    // ok → the mirror row carries the new cwd: refresh the row's tooltip in place.
    // error → same menuNote surfacing as rename/delete failures (the modal already closed
    // optimistically on send, matching the rename/delete reconcile pattern).
    const t = taskList.find((x) => x.title === m.session);
    if (m.ok) {
      if (t) { t.cwd = String(m.cwd || ""); renderTaskMenu(); }
    } else {
      menuNote = String(m.error || "working directory not saved");
      renderTaskMenu();
    }
  }
}

chrome.runtime.onMessage.addListener((m) => {
  if (!m || !m.t) return;
  if (m.t === "hapi_event" && m.e) {
    // Phase 3 slice B: gate decision events drive the approval cards above the chat.
    // The op's FINAL outcome still lands here via journalOp, so nothing is lost.
    if (/^pending_/.test(m.e.type || "")) { onGateEvent(m.e); return; }
    appendFeed(m.e);
  }
  else if (m.t === "hapi_chat" && m.m) onBridgeFrame(m.m);
});

// Restore the last-used task on open: label + its conversation from state.db.
// ============================================================ Phase 5 slice D — saved shortcuts
// Claude parity: named prompt templates in hapi.shortcuts [{name, prompt, url?}].
// Type "/" in the input → live-filtered menu; Enter invokes. A shortcut with a start
// URL opens that tab FIRST through the normal gate path (ask mode gates it) and only
// sends the task once the tab is real — reject/timeout aborts with a feed note.
let scList = [];      // shortcuts from storage
let scHits = [];      // rows currently rendered in #scmenu
let scSel = -1;       // highlighted row index (-1 = none)

async function loadShortcuts() {
  try { const r = await chrome.storage.local.get(["hapi"]); scList = ((r.hapi || {}).shortcuts) || []; } catch (_) {}
}
chrome.storage.onChanged.addListener((ch, area) => {   // live rebuild — new shortcuts appear without a reload (fixes Claude's sync gap)
  if (area === "local" && ch.hapi) { loadShortcuts(); loadAgentIdentity().then(() => { updateAgentBtn(); refreshAttribution(); }); loadModelSel(); loadModelShortlist(); }   // v0.9.29: group label = chat name, updates live too; v0.9.32: model pick too; v0.9.33 M2: shortlist too; v0.9.46: per-agent labels
});

function scOpen() { return !$("scmenu").hidden; }
function hideScMenu() { $("scmenu").hidden = true; scSel = -1; }

function updateScMenu() {
  const v = $("chat_in").value;
  if (!v.startsWith("/")) { hideScMenu(); return; }
  const q = v.slice(1).trim().toLowerCase();
  scHits = scList.filter((s) => !q || String(s.name).toLowerCase().includes(q)).slice(0, 8);
  const box = $("scmenu");
  if (!scHits.length) { hideScMenu(); return; }
  box.innerHTML = "";
  scHits.forEach((s) => {
    const b = document.createElement("button");
    b.className = "scr";
    const nm = document.createElement("b"); nm.textContent = "/" + s.name;
    b.appendChild(nm);
    const sub = document.createElement("span");
    sub.textContent = s.url ? ("start: " + s.url) : String(s.prompt).slice(0, 90);
    b.appendChild(sub);
    b.onclick = () => invokeShortcut(s);
    box.appendChild(b);
  });
  scSel = -1;
  box.hidden = false;
}

function scMove(d) {
  const rows = $("scmenu").querySelectorAll(".scr");
  if (!rows.length) return;
  scSel = (scSel + d + rows.length) % rows.length;
  rows.forEach((r, i) => r.classList.toggle("sel", i === scSel));
}

function scPick(i) {
  const s = scHits[i];
  if (!s) return;
  invokeShortcut(s);
}

async function invokeShortcut(sc) {
  hideScMenu();
  $("chat_in").value = "";
  if (sc.url) {
    // Gated open first — the approval card shows in #approvals while we wait.
    let r;
    try { r = await chrome.runtime.sendMessage({ cmd: "panel_open_tab", args: { url: sc.url } }); }
    catch (e) { finishTurn(null, null, "shortcut start failed: " + String(e.message || e)); return; }
    if (!r || !r.ok) { finishTurn(null, null, "/start tab not opened (" + ((r && r.error) || "no response") + ") — shortcut aborted"); return; }
  }
  $("chat_in").value = sc.prompt;   // reuse the normal send path (ctlSend → SW fallback, sent_at, active_tab)
  sendChat();
}

$("gear").onclick = () => chrome.runtime.openOptionsPage();   // Phase 3 slice C: settings page

// v1 polish 4/4: working-dir modal — Save/Cancel, backdrop click closes, Esc cancels + Enter saves
// (same input-key pattern as the inline rename). Buttons are no-ops while the modal is closed.
$("cwd_save").onclick = saveCwd;
$("cwd_cancel").onclick = closeCwdModal;
$("cwd_modal").addEventListener("click", (e) => { if (e.target === $("cwd_modal")) closeCwdModal(); });   // backdrop click closes
$("cwd_in").addEventListener("keydown", (e) => {
  e.stopPropagation();   // don't let the chat box's keydown (send/recall) steal modal keys
  if (e.key === "Escape") closeCwdModal();
  else if (e.key === "Enter") saveCwd();
});

(async () => {
  ctlConnect();       // v0.9.9: direct control channel to the bridge
  await loadAgentIdentity();   // v0.9.29: group label → chat attribution name (before history renders); v0.9.46: + per-agent labels
  await loadShortcuts();   // Phase 5 slice D: saved shortcuts for / invocation
  await loadModelSel();    // v0.9.32: restore the model pick
  // v0.9.117 (panel session model, user-confirmed): a fresh panel starts its OWN session
  // (draft). It no longer auto-adopts hapi_last_task — with fan-out every session is
  // visible in every browser, and auto-adopt meant a second panel silently hijacked the
  // first one's conversation. Joining an existing session is an explicit task-list attach.
  await loadCatalogCache();// v0.9.32 polish: cached catalog → chip label instant (no fetch wait)
  await loadModelShortlist();   // v0.9.33 M2: restore the shortlist before first picker render
  requestCatalog(false);   // fresh enough (incl. cache) → no round-trip; otherwise refresh in background
  await loadHist();   // v0.9.6: prompt history for ↑/↓ recall
})();
refresh();
setInterval(refresh, 4000);
chrome.runtime.sendMessage({ cmd: "chat_list" }).catch(() => {});   // pre-populate task menu
