// Hapi Chrome Bridge — popup UI
"use strict";
const $ = (id) => document.getElementById(id);
const msg = (t, cls) => { const el = $("msg"); el.textContent = t || ""; el.className = "msg" + (cls ? " " + cls : ""); };

function call(name, arg) {
  // arg is a single value (object, tabId, or undefined) — background reads
  // msg.args directly, NOT as an array.
  return chrome.runtime.sendMessage({ cmd: name, args: arg });
}

// v0.9.51: brighter variants of Chrome's tab-group palette for dark-bg text — row colors match each agent's group
const AGENT_TEXT_COLORS = { blue: "#4d9fff", purple: "#c58af9", green: "#3fb950", pink: "#f778ba", cyan: "#39d2c0", red: "#ff6b6b" };

async function refresh() {
  const s = await call("status");
  $("dot").className = "dot " + (s.connected ? "ok" : "bad");
  $("v").textContent = "v" + (s.version || "");
  $("statusline").textContent = s.connected ? "connected" : "not connected to bridge";
  $("attach").disabled = !s.connected;
  $("detach").disabled = !(s.attached && s.attached.length);
  // v0.9.50: split-button attach — main click follows the panel's current selection; ▾ picks another agent.
  // Caret disappears when there's nothing to choose (shared mode or a single installed agent).
  $("attach_caret").hidden = !(s.tabMode === "isolated" && Array.isArray(s.agents) && s.agents.length > 1);
  // v0.9.51: color legend (isolated mode, >1 agent) — maps row colors to agent names at a glance
  let lg = $("agent_legend");
  if (!lg) { lg = document.createElement("div"); lg.id = "agent_legend"; lg.className = "hint"; $("tabs").before(lg); }
  if (s.tabMode === "isolated" && Array.isArray(s.agents) && s.agents.length > 1 && s.agentColors) {
    let labels = {}; try { const rrL = await chrome.storage.local.get(["hapi"]); labels = ((rrL.hapi || {}).agentLabels) || {}; } catch (_) {}
    lg.innerHTML = "";
    const pre = document.createElement("span"); pre.textContent = "row color = owning agent — "; lg.appendChild(pre);
    s.agents.forEach((ag, i) => {
      const sp = document.createElement("span");
      sp.textContent = String(labels[ag] || "").trim() || ag.charAt(0).toUpperCase() + ag.slice(1);
      const c = AGENT_TEXT_COLORS[s.agentColors[ag]];
      if (c) sp.style.color = c;
      lg.appendChild(sp);
      if (i < s.agents.length - 1) lg.appendChild(document.createTextNode(" · "));
    });
    lg.style.display = "";
  } else { lg.style.display = "none"; }
  const box = $("tabs");
  box.innerHTML = "";
  (s.attached || []).forEach((a) => {
    const d = document.createElement("div");
    d.className = "tab";
    // v0.9.51: title AND url share the owning agent's group color (unowned rows go red, matching the panel's unowned tag) —
    // two-tone looked broken for hermes because its blue is nearly identical to the old URL blue
    const rowColor = (a.agent && a.color && AGENT_TEXT_COLORS[a.color]) ? AGENT_TEXT_COLORS[a.color] : "#f85149";
    const tip = a.agent ? "owned by " + a.agent : "unowned — not in any agent's tab group";
    d.innerHTML = `<div class="ttl" style="color:${rowColor}" title="${escapeHtml(tip)}">${escapeHtml(a.title || a.url)}</div><div class="url" style="color:${rowColor}">${escapeHtml(a.url)}</div>`;
    const x = document.createElement("button");
    x.className = "x"; x.textContent = "×"; x.title = "Detach";
    x.onclick = async () => { await call("detachTab", a.tabId); msg("detached tab " + a.tabId, "ok"); refresh(); };
    d.querySelector(".ttl").appendChild(x);
    box.appendChild(d);
  });
  // Self-heal group labels: groups created while chrome.tabGroups was unavailable
  // in the SW get labeled here if the popup context has the API. Groups with a
  // title (incl. ones the user renamed manually) are never touched.
  if (chrome.tabGroups && Array.isArray(s.groups)) {
    let mode = "isolated"; try { const rrM = await chrome.storage.local.get(["hapi"]); mode = String(((rrM.hapi || {}).tabMode) || "isolated"); } catch (_) {}
    if (mode !== "isolated") {   // v0.9.50: isolated mode — the SW titles agent groups; never stomp them with the legacy label
      const ours = new Set(Array.isArray(s.ourGids) ? s.ourGids : []);
      const lbl = (await storedGroupLabel()).slice(0, 40);   // v0.9.29: label now lives in Settings → Connection
      for (const g of s.groups) {
        // Only groups WE created (tracked in storage) — never user-created ones,
        // even if unlabeled.
        if (typeof g.groupId === "number" && !g.groupTitle && ours.has(String(g.groupId))) {
          try { await chrome.tabGroups.update(g.groupId, { title: lbl, color: "blue" }); } catch (_) {}
        }
      }
    }
  }
}

function escapeHtml(s) {
  const d = document.createElement("div"); d.textContent = s == null ? "" : String(s); return d.innerHTML;
}

// v0.9.29: bridge URL + token moved to the Settings page (⚙ → Connection). The popup only READS
// them now — storedGroupLabel() feeds tab-group labeling here and in attach. (v0.9.30: group
// label itself is back in the popup as an editable field; this reader still serves refresh/attach.)
async function storedGroupLabel() {
  try { const r = await chrome.storage.local.get(["hapi"]); return (((r.hapi || {}).groupLabel) || "").trim() || "Hermes"; } catch (_) { return "Hermes"; }
}

function msg2(t, cls) { const el = $("msg"); el.textContent = t || ""; el.className = "msg" + (cls ? " " + cls : ""); }

// v0.9.30: group label is BACK in the popup (the user's call) — it names the blue tab group AND how
// the agent is labeled in panel chat, so it lives with the attach controls, not in Settings.
// Bridge URL + token stay in Settings (⚙ → Connection). The Connect button is gone: saving in
// Settings reconnects immediately, and the status dot surfaces any failure — a redundant
// "re-apply saved config" button had no job left to do.

// v0.9.52: the group-label field moved to Settings → Tab access (shared mode only) — in isolated mode it
// confused the user because per-agent labels (✎ on a panel row) are what title groups, not this legacy global one.
// storedGroupLabel() below still reads hapi.groupLabel for shared-mode relabeling.

// v0.9.50: ▾ agent-override menu (lower-right of Attach). Pick = attach NOW as that agent AND remember it
// for future main attaches. No forced prefill — the current context just gets a ✓, nothing is "set" until you pick.
function hideAgentMenu() { const m = $("agent_menu"); if (m) m.hidden = true; }
$("attach_caret").onclick = async (e) => {
  e.stopPropagation();
  const menu = $("agent_menu");
  if (!menu.hidden) { hideAgentMenu(); return; }
  let s, labels = {}, cur = "";
  try { s = await call("status"); } catch (_) { return; }
  try { const rr = await chrome.storage.local.get(["hapi"]); const c = rr.hapi || {}; labels = c.agentLabels || {}; cur = String(c.panelAgent || c.agentPick || s.defaultAgent || ""); } catch (_) {}
  menu.innerHTML = "";
  for (const a of (Array.isArray(s.agents) ? s.agents : [])) {
    const d = document.createElement("div");
    const isCloud = Array.isArray(s.cloudAgents) && s.cloudAgents.includes(a);   // v0.9.58: ☁ marks online agents
    d.textContent = (String(labels[a] || "").trim() || a.charAt(0).toUpperCase() + a.slice(1)) + (isCloud ? " \u2601" : "");
    if (a === cur) d.className = "cur";
    d.onclick = async () => { hideAgentMenu(); try { const rr2 = await chrome.storage.local.get(["hapi"]); const c2 = rr2.hapi || {}; c2.panelAgent = a; await chrome.storage.local.set({ hapi: c2 }); } catch (_) {} doAttach(a); };
    menu.appendChild(d);
  }
  if (!menu.childNodes.length) return;   // no agents known yet — nothing to show
  menu.hidden = false;
};
document.addEventListener("click", () => hideAgentMenu());   // outside click closes

// v0.9.50: main Attach follows the panel's current selection (hapi.panelAgent — persisted by the panel on task
// switch/create); agentOverride comes from a ▾ pick. Empty = SW resolves (picker/default/shared).
async function doAttach(agentOverride) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !/^https?:/i.test(tab.url)) {
      msg("Attach this from an http(s) tab, not " + (tab && tab.url), "err"); return;
    }
    // v0.9.55: no host-permission prompt — chrome.debugger needs only the `debugger` permission
    // (per Chrome docs), so CDP ops work on any http(s) tab with zero grants. The scripting-era
    // broad https://*/* request is gone; attach is one click, no dialog.
    let agent = String(agentOverride || "");
    if (!agent) { try { const rr = await chrome.storage.local.get(["hapi"]); agent = String(((rr.hapi || {}).panelAgent) || ((rr.hapi || {}).agentPick) || ""); } catch (_) {} }
    const r = await call("attachTab", { tabId: tab.id, agent });
    if (r && r.ok) {
      let extra = "";
      // v0.9.50 BUGFIX: the legacy relabel below is SHARED-mode only — in isolated mode it stomped the
      // per-agent group title with the old global label ("made another hermes group"). The SW already
      // titles agent groups (agentLabelFor + color); never touch them here.
      if (r.group && typeof r.group.gid === "number" && chrome.tabGroups) {
        let mode = "isolated"; try { const rr3 = await chrome.storage.local.get(["hapi"]); mode = String(((rr3.hapi || {}).tabMode) || "isolated"); } catch (_) {}
        if (mode !== "isolated") {
          try {
            const lbl = await storedGroupLabel();   // v0.9.29: from Settings → Connection
            await chrome.tabGroups.update(r.group.gid, { title: lbl.slice(0, 40), color: "blue" });
            extra = " + labeled '" + lbl + "'";
          } catch (e2) { extra = " [label failed: " + String(e2.message || e2) + "]"; }
        }
      }
      msg("attached " + (r.data && r.data.origin) + "  (tab " + tab.id + ")" + (agent ? " as " + agent : "") + extra, "ok");
    } else {
      msg("attach FAILED: " + ((r && r.error) || "no response from background"), "err");
    }
    refresh();
  } catch (e) { msg(String(e.message || e), "err"); }
}
$("attach").onclick = () => doAttach("");

$("detach").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try { await call("detachTab", tab.id); msg("detached", "ok"); } catch (e) { msg(String(e.message || e), "err"); }
  refresh();
};

$("openpanel").onclick = async () => {
  try {
    if (!chrome.sidePanel) { msg("side panel API unavailable in this Chrome", "err"); return; }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.sidePanel.open({ windowId: tab ? tab.windowId : undefined });
    window.close();
  } catch (e) { msg(String(e.message || e), "err"); }
};

// v0.9.12: STOP from the popup — works even when Chrome has frozen the side panel page
// mid-turn (the panel's own ⏹ can't fire while its JS event loop is suspended; the SW and
// this popup context are not subject to that freeze).
async function checkTurnState() {
  try {
    const st = await call("chat_state");
    if (st && st.running) {
      $("stopbox").style.display = "";
      $("stopsession").textContent = st.session || "(unnamed task)";
      $("stopturn").onclick = async () => {
        $("stopturn").disabled = true;
        const r = await call("chat_stop", { session: (st && st.session) || "" });
        msg((r && r.ok) ? "Stop sent — the turn will settle as ⏹ stopped." : "Stop failed: " + ((r && r.error) || "no response"), (r && r.ok) ? "ok" : "err");
      };
    }
  } catch (_) {}
}
checkTurnState();

// ---- Phase 3 slice A: approval gate UI ----
async function loadGateMode() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const mode = (((r.hapi || {}).gate || {}).mode === "ask") ? "ask" : "auto";
    $("gateauto").className = (mode === "auto") ? "primary" : "";
    $("gateask").className = (mode === "ask") ? "primary" : "";
  } catch (_) {}
}
async function setGateMode(mode) {
  // Phase 3 slice C: writes go through the SW (set_gate_mode) so it can push gate_state
  // to the bridge — `hapi status` always reflects the real trust config.
  try {
    await call("set_gate_mode", mode);
    msg(mode === "ask" ? "gate → ASK FIRST: state-changing ops queue for your approval" : "gate → AUTO: agent acts without asking", "ok");
  } catch (e) { msg("gate save failed: " + String(e.message || e), "err"); }
  loadGateMode();
}
$("gateauto").onclick = () => setGateMode("auto");
$("gateask").onclick = () => setGateMode("ask");
// Phase 3 slice C: full settings page (approved sites manager) — Claude-style gear.
$("gear").onclick = () => chrome.runtime.openOptionsPage();

// Human-readable target line for a queued op card.
function gateTarget(op, args) {
  args = args || {};
  if (args.selector) return String(args.selector);
  if (op === "dom_click") return args.label ? ("label: " + args.label) : (args.text ? ("text: " + args.text) : "");
  if (op === "click_xy") {
    // v0.9.65 C Bug 1: the CLI sends the point at TOP LEVEL ({x, y}) — args.xy never exists for real payloads, so the
    // old gate on that key rendered nothing. Resolve in order: legacy args.xy shapes → top-level x/y → JSON
    // fallback of whatever is there. UI-only: a malformed arg must produce a string, never an exception.
    try {
      const xy = args.xy;   // legacy shape (object / "x,y" / [x, y]) — the CLI no longer sends this, but keep it working
      if (xy && typeof xy === "object" && !Array.isArray(xy) && xy.x != null && xy.y != null) return `xy (${xy.x}, ${xy.y})`;
      if (typeof xy === "string") { const c = xy.indexOf(","); if (c >= 0) return `xy (${xy.slice(0, c).trim()}, ${xy.slice(c + 1).trim()})`; }
      if (Array.isArray(xy) && xy.length >= 2) return `xy (${xy[0]}, ${xy[1]})`;   // legacy [x, y] shape still works
      if (args.x != null && args.y != null) return `xy (${args.x}, ${args.y})`;   // v0.9.65 C: the real CLI payload — top-level x/y
      return "xy " + JSON.stringify(args);   // nothing resolved — show what's there, never empty/throw
    } catch (_) { try { return "xy " + JSON.stringify(args); } catch (__) { return "xy ?"; } }
  }
  if ((op === "navigate" || op === "back" || op === "open_tab") && args.url) return String(args.url);
  if (op === "press" && args.key) return "key: " + args.key;
  if (args.text != null) { const t = String(args.text); return "text: " + (t.length > 60 ? t.slice(0, 57) + "…" : t); }
  if (Array.isArray(args.fields)) return args.fields.map((f) => f.selector).join(", ");
  return "";
}

async function renderPending() {
  let r; try { r = await call("pending_list"); } catch (_) { return; }
  const box = $("pendingbox");
  box.innerHTML = "";
  (r && Array.isArray(r.pending) ? r.pending : []).forEach((p) => {
    const d = document.createElement("div");
    d.className = "tab gatecard";
    d.innerHTML = `<div class="ttl">⏳ ${escapeHtml(p.op)} — awaiting approval</div>
      <div class="url">${escapeHtml(gateTarget(p.op, p.args))}</div>
      <div style="color:#7d8595;font-size:11px;margin-top:2px">${escapeHtml(p.origin || "unknown origin")}${p.tabId != null ? " · tab " + p.tabId : ""} · auto-rejects in 60s</div>`;
    const row = document.createElement("div"); row.className = "row";
    row.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px";
    const okb = document.createElement("button"); okb.textContent = "Approve"; okb.className = "approve";
    const no = document.createElement("button"); no.textContent = "Reject"; no.className = "reject";
    // slice B: "always allow this site" — same control as the side-panel card, so it's
    // available wherever you approve. Checked → origin added to the gate allowlist first.
    const lbl = document.createElement("label");
    lbl.style.cssText = "display:flex;align-items:center;gap:4px;color:#9aa3b2;font-size:11px;margin-left:auto;cursor:pointer;white-space:nowrap";
    const cb = document.createElement("input"); cb.type = "checkbox";
    lbl.appendChild(cb); lbl.appendChild(document.createTextNode(" always allow this site"));
    const act = async (fn) => { okb.disabled = true; no.disabled = true; cb.disabled = true; await fn(); renderPending(); };
    okb.onclick = () => act(async () => { if (cb.checked && p.origin) await call("allow_origin", p.origin).catch(() => {}); return call("approve_pending", p.id); });
    no.onclick = () => act(() => call("reject_pending", p.id));
    row.appendChild(okb); row.appendChild(no); row.appendChild(lbl); d.appendChild(row);
    box.appendChild(d);
  });
}
// Live updates: the SW broadcasts hapi_event on queue/approve/reject/timeout.
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.t === "hapi_event" && m.e && /^pending_/.test(m.e.type || "")) renderPending();
});
loadGateMode().then(renderPending);

refresh();   // v0.9.29: no input fields to fill anymore — config lives in Settings ⚙
