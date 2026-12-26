"use strict";
// Hapi Chrome Bridge — options page (Phase 3 slice C + Phase 5 slice D): Claude-style settings surface.
// Permissions: trust config lives in chrome.storage.local hapi.gate; ALL writes go through SW commands
// (set_gate_mode / remove_origin) so the service worker can push gate_state to the bridge and `hapi status`
// always reflects the real trust config.
// Shortcuts (slice D): saved prompt templates in hapi.shortcuts [{name, prompt, url?}] — written directly
// here with read-modify-write; the panel input's / menu rebuilds live via storage.onChanged.
const $ = (id) => document.getElementById(id);

async function call(cmd, args) { return chrome.runtime.sendMessage({ cmd, args }); }

function msg(text, cls) {
  const m = $("msg");
  m.textContent = text || "";
  m.className = "msg" + (cls ? " " + cls : "");
}
// Shortcuts-tab feedback — #msg lives on the Permissions section and is invisible here.
function smsg(text, cls) {
  const m = $("sc_msg");
  if (!m) return;
  m.textContent = text || "";
  m.className = "msg" + (cls ? " " + cls : "");
}

// ---------------- rail navigation (Permissions / Shortcuts / Options / Connection) ----------------
const SECTIONS = ["permissions", "shortcuts", "options", "connection"];
function showSection(name, pushHash) {
  if (!SECTIONS.includes(name)) name = "permissions";
  for (const s of SECTIONS) $("sec-" + s).hidden = (s !== name);
  document.querySelectorAll(".navitem").forEach((n) => n.classList.toggle("active", n.dataset.sec === name));
  if (pushHash && location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
}
document.querySelectorAll(".navitem").forEach((n) => {
  n.onclick = () => showSection(n.dataset.sec, true);
});

// ---------------- Permissions: gate mode + approved sites (slice C) ----------------
function renderSites(list) {
  const box = $("sites");
  box.innerHTML = "";
  if (!list.length) {
    box.innerHTML = '<div class="empty">No approved sites yet — check “always allow this site” when approving an action.</div>';
    return;
  }
  for (const o of list) {
    const d = document.createElement("div");
    d.className = "site";
    const span = document.createElement("span");
    span.className = "o";
    span.textContent = String(o);
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "✕";
    x.title = "Remove — actions on this site will ask again";
    x.onclick = async () => {
      x.disabled = true;
      try {
        await call("remove_origin", String(o));
        msg("Removed " + o, "ok");
      } catch (e) {
        msg("remove failed: " + String(e.message || e), "err");
      }
      loadGate();
    };
    d.appendChild(span);
    d.appendChild(x);
    box.appendChild(d);
  }
}

async function loadGate() {
  let r;
  try { r = await chrome.storage.local.get(["hapi"]); } catch (_) { return; }
  const g = ((r.hapi || {}).gate) || {};
  const mode = (g.mode === "ask") ? "ask" : "auto";
  $("gateauto").classList.toggle("on", mode === "auto");
  $("gateask").classList.toggle("on", mode === "ask");
  renderSites(Array.isArray(g.allowlist) ? g.allowlist : []);
}

async function setMode(mode) {
  try {
    await call("set_gate_mode", mode);
    msg(mode === "ask" ? "Gate → ASK FIRST: state-changing ops queue for your approval" : "Gate → AUTO: agent acts without asking", "ok");
  } catch (e) {
    msg("save failed: " + String(e.message || e), "err");
  }
  loadGate();
}

$("gateauto").onclick = () => setMode("auto");
$("gateask").onclick = () => setMode("ask");

// ---------------- Permissions: tab access mode (v0.9.47 per-agent isolation) ----------------
// hapi.tabMode — written directly here with read-modify-write; the SW's storage.onChanged
// listener pushes it to the bridge LIVE (tab_mode_set) and refreshes ownership frames, so no
// reconnect is needed. Default "isolated" = segregated by agent.
async function loadTabMode() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const mode = (((r.hapi || {}).tabMode) === "shared") ? "shared" : "isolated";
    $("tabseg").classList.toggle("on", mode === "isolated");
    $("tabshared").classList.toggle("on", mode === "shared");
  } catch (_) {}
}
async function setTabMode(mode) {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    c.tabMode = mode;   // read-modify-write: keep gate + everything else under hapi (v0.9.14 wipe lesson)
    await chrome.storage.local.set({ hapi: c });
    msg(mode === "isolated" ? "Tab access → SEGREGATED: each agent drives only its own tab group" : "Tab access → SHARED: any agent may drive any attached tab", "ok");
  } catch (e) {
    msg("save failed: " + String(e.message || e), "err");
  }
  loadTabMode();
  loadSharedLabel();   // v0.9.52: show/hide the shared-label field with the mode
}
$("tabseg").onclick = () => setTabMode("isolated");
$("tabshared").onclick = () => setTabMode("shared");

// v0.9.52: shared-mode group label (moved from the popup). Only visible in shared mode — in segregated
// mode per-agent labels (✎ on a panel row) title the groups, and this legacy global field just confused.
async function loadSharedLabel() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    $("grouplabel2").value = (((r.hapi || {}).groupLabel) || "").trim() || "Hermes";
    $("shared_label_row").hidden = !((r.hapi || {}).tabMode === "shared");
  } catch (_) {}
}
$("grouplabel2").onchange = async () => {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    c.groupLabel = String($("grouplabel2").value).trim().slice(0, 40) || "Hermes";   // read-modify-write (v0.9.14 wipe lesson)
    await chrome.storage.local.set({ hapi: c });
    msg("shared group label saved", "ok");
  } catch (e) { msg("save failed: " + String(e.message || e), "err"); }
};

// ---------------- Permissions: task-completion notifications (Phase 4 slice E) ----------------
// hapi.notify.on_complete — written directly here with read-modify-write; the SW reads it fresh on
// every done frame, so no push is needed. Toasts fire only while the panel is closed (liveness via its 4s poll).
async function loadNotify() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const on = !!(((r.hapi || {}).notify) || {}).on_complete;
    $("notify_toggle").checked = on;
    $("notif_state").textContent = on ? "On — toolbar badge ✓/! when a task finishes while the panel is closed" : "Off";
  } catch (_) {}
}
$("notify_toggle").addEventListener("change", async (e) => {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    c.notify = Object.assign({}, c.notify, { on_complete: e.target.checked });
    await chrome.storage.local.set({ hapi: c });
    loadNotify();
  } catch (err) {
    msg("save failed: " + String(err.message || err), "err");
  }
});

// ---------------- Permissions: auto-error indicator (v1, opt-in, default OFF) ----------------
// hapi.notify.auto_error — written via the SW command notify_set (read-modify-write of
// hapi.notify there, so on_complete survives). The SW reads it fresh on every op error
// (maybeAutoErrorBadge → badge.js autoErrorDecision), so no push/reconnect is needed.
async function loadAutoError() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const on = !!(((r.hapi || {}).notify) || {}).auto_error;
    $("autoerror_toggle").checked = on;
    $("autoerror_state").textContent = on ? "On — toolbar badge ⚡ when an op fails and needs you (e.g. a page needs a click)" : "Off";
  } catch (_) {}
}
$("autoerror_toggle").addEventListener("change", async (e) => {
  try {
    const resp = await call("notify_set", { auto_error: e.target.checked });
    if (!resp || !resp.ok) { msg("save failed: " + ((resp && resp.error) || "no response from background"), "err"); return; }
  } catch (err) {
    msg("save failed: " + String(err.message || err), "err");
    return;
  }
  loadAutoError();
});

// ---------------- Shortcuts (slice D) ----------------
async function getShortcuts() {
  try { const r = await chrome.storage.local.get(["hapi"]); return ((r.hapi || {}).shortcuts) || []; } catch (_) { return []; }
}
async function saveShortcuts(list) {
  // read-modify-write: keep gate + everything else under hapi (v0.9.14 wipe lesson).
  const r = await chrome.storage.local.get(["hapi"]);
  const c = r.hapi || {};
  c.shortcuts = list;
  await chrome.storage.local.set({ hapi: c });
}

function renderShortcuts(list) {
  const box = $("sc_list");
  box.innerHTML = "";
  if (!list.length) {
    box.innerHTML = '<div class="empty">No shortcuts yet — create one to invoke it with / in the side panel chat.</div>';
    return;
  }
  for (const s of list) {
    const d = document.createElement("div");
    d.className = "scrow";
    const wrap = document.createElement("span");
    const n = document.createElement("b");
    n.className = "n";
    n.textContent = "/" + s.name;
    const p = document.createElement("span");
    p.className = "p";
    p.textContent = (s.url ? ("start: " + s.url + " — ") : "") + String(s.prompt).slice(0, 120);
    wrap.appendChild(n);
    wrap.appendChild(p);
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "✕";
    x.title = "Delete shortcut";
    x.onclick = async () => {
      x.disabled = true;
      try {
        // filter by NAME (unique at create) — reference equality would never match,
        // getShortcuts() returns fresh objects parsed from storage each call.
        await saveShortcuts((await getShortcuts()).filter((t) => t.name !== s.name));
        smsg("Deleted /" + s.name, "ok");
      } catch (e) {
        smsg("delete failed: " + String(e.message || e), "err");
      }
      loadShortcuts();
    };
    d.appendChild(wrap);
    d.appendChild(x);
    box.appendChild(d);
  }
}

async function loadShortcuts() { renderShortcuts(await getShortcuts()); }

// create-shortcut modal
function openModal() {
  $("sc_name").value = "";
  $("sc_prompt").value = "";
  $("sc_url").value = "";
  $("modal").hidden = false;
  $("sc_name").focus();
}
function closeModal() { $("modal").hidden = true; }

$("sc_create").onclick = openModal;
$("sc_cancel").onclick = closeModal;
$("modal").addEventListener("click", (e) => { if (e.target === $("modal")) closeModal(); });   // backdrop click closes

$("sc_save").onclick = async () => {
  const name = String($("sc_name").value).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const prompt = String($("sc_prompt").value).trim();
  const urlRaw = String($("sc_url").value).trim();
  if (!name) { smsg("shortcut needs a name", "err"); $("sc_name").focus(); return; }
  if (!prompt) { smsg("shortcut needs prompt text", "err"); $("sc_prompt").focus(); return; }
  let url = null;
  if (urlRaw) {
    try { const u = new URL(urlRaw); if (!/^https?:$/.test(u.protocol)) throw new Error("bad protocol"); url = u.href; }
    catch (_) { smsg("start-from must be an http(s) URL", "err"); $("sc_url").focus(); return; }
  }
  const list = await getShortcuts();
  if (list.some((s) => s.name === name)) { smsg("/" + name + " already exists — pick another name", "err"); return; }
  try {
    await saveShortcuts(list.concat([{ name, prompt, url }]));
    closeModal();
    smsg("Created /" + name + (url ? " (starts at " + url + ")" : ""), "ok");
    loadShortcuts();
  } catch (e) {
    smsg("save failed: " + String(e.message || e), "err");
  }
};

// ---------------- Options tab: keyboard shortcut card ----------------
// v0.9.30: no Configure button — Chrome blocks window.open("chrome://…") from extension pages,
// so the card now carries inline instructions instead (the old button silently did nothing).

// ---------------- Keep-alive (Memory Saver): deep-link signpost ----------------
// Chrome's Memory Saver deactivates idle background tabs; a deactivated tab reloads when the
// user returns (in-memory page state lost, signed-in session survives). The one group-compatible
// keep-alive is Chrome's "Always keep these sites active" exception list (Settings → Performance)
// — NO WebExtension API can write to it, so this section is a signpost: explainer + deep link.
// v0.9.70 (the user's review of v0.9.69): the local domain list + copy UI was removed — listing
// sites made it look like the extension wrote to Chrome, and Chrome's own "Add a site" dialog
// already lists your open tabs with checkboxes, so a local list + copy button was dead weight.
// Pinning remains NOT an alternative: pinning and tab-group membership are mutually exclusive
// in Chrome, and per-agent ownership rides on group membership.

// Deep link to the Memory Saver exception list (Settings → Performance). EXACT url + args:
// chrome.tabs.create({ url: "chrome://settings/performance", active: true }).
function kaOpenSettings() {
  chrome.tabs.create({ url: "chrome://settings/performance", active: true });
}

// v0.9.70: one-time prune of the orphaned hapi.keepalive key the v0.9.69 first-run seed wrote
// into user storage. RMW — reads hapi, deletes ONLY the keepalive key, writes back; never
// clobbers hapi.gate / hapi.tabMode / anything else. No-op when the key (or hapi) is absent.
function kaPruneLegacy() {
  chrome.storage.local.get(["hapi"]).then((r) => {
    const c = r.hapi;
    if (c && "keepalive" in c) {
      delete c.keepalive;
      return chrome.storage.local.set({ hapi: c });
    }
  }).catch(() => {});
}

$("ka_open").onclick = kaOpenSettings;
kaPruneLegacy();

// Node test hook — inert on extension pages (no `module` global in the browser).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { kaOpenSettings, kaPruneLegacy };
}

// ---------------- Connection (v0.9.29): bridge URL + token moved here from the popup ----------------
// url+token save through the SW's setConfig (same path the old popup Connect used) so the bridge
// reconnects immediately. v0.9.30: group label moved BACK to the popup — it names the tab group
// and the chat attribution, which are per-browser UI concerns, not connection settings.
function cmsg(text, cls) {
  const m = $("conn_msg"); if (!m) return;
  m.textContent = text || "";
  m.className = "msg" + (cls ? " " + cls : "");
}
  async function loadConn() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    $("conn_url").value = c.url || "";
    $("conn_token").value = c.token || "";
    $("conn_label").value = c.clientLabel || "";
    if ($("pair_url") && c.url && !$("pair_url").value) $("pair_url").value = c.url;
  } catch (_) {}
  connRefresh();
}
// v0.9.90 ONBOARDING: pairing (code from `hapi invite`) or registering an existing token as this
// browser's own credential. Both end with the browser holding a per-browser credential the operator
// can list and revoke; neither puts the bridge secret in the browser.
function pmsg(text, cls) {
  const m = $("pair_msg"); if (!m) return;
  m.textContent = text || ""; m.className = "msg" + (cls ? " " + cls : "");
}
$("conn_pair").onclick = async () => {
  const url = String($("pair_url").value || $("conn_url").value).trim();
  const code = String($("pair_code").value || "").trim();
  const label = String($("conn_label").value || "").trim();
  if (!/^[0-9]{6}$/.test(code)) { pmsg("The pairing code is the 6 digits printed by: hapi invite --label \"My browser\"", "err"); return; }
  pmsg("pairing…");
  const r = await call("pairBridge", { url, code, label });
  if (!r || !r.ok) { pmsg("Pairing failed: " + ((r && r.error) || "no answer from the extension"), "err"); return; }
  const s = await call("setConfig", { url, token: r.credential });
  if (!s || !s.ok) { pmsg("paired, but saving failed — paste the credential manually", "err"); return; }
  pmsg("Paired. This browser now has its own credential (label: " + (r.label || "unnamed") + ") — the operator can revoke it with: hapi revoke --client \"" + (r.label || "unnamed") + "\" (or just clear it in this browser with Forget this bridge).", "ok");
  $("pair_code").value = "";
  connRefresh();
};
$("conn_token_pair").onclick = async () => {
  const url = String($("conn_url").value).trim();
  const token = String($("conn_token").value).trim();
  const label = String($("conn_label").value || "").trim();
  if (!token) { cmsg("Enter the bridge token first", "err"); return; }
  cmsg("registering this browser…");
  const r = await call("pairBridge", { url, secret: token, label });
  if (!r || !r.ok) { cmsg("could not register: " + ((r && r.error) || "no answer"), "err"); return; }
  const s = await call("setConfig", { url, token: r.credential });
  if (!s || !s.ok) { cmsg("registered, but saving failed", "err"); return; }
  cmsg("done — this browser now uses its own credential instead of the shared bridge token.", "ok");
  connRefresh();
};
$("conn_forget").onclick = async () => {
  const r = await call("forgetBridge", {});
  cmsg(r && r.ok ? "this browser forgot the bridge; reload the page to reconnect later" : "could not clear the credential", r && r.ok ? "ok" : "err");
  connRefresh();
};
// v0.9.89 connection state + per-install identity. The bridge serves one browser at a time; when it
// refuses us (4402) the SW keeps the reason in sw.busy, so the user can see WHO holds the slot.
async function connRefresh() {
  const st = $("conn_state"), idl = $("conn_id");
  try {
    const s = await call("status", {});
    if (!s || s.ok === false) { if (st) st.textContent = ""; return; }
    if (st) {
      if (s.slot_busy) { st.textContent = "Refused: " + s.slot_busy; st.className = "msg err"; }
      else if (s.connected) { st.textContent = "Connected to the bridge."; st.className = "msg ok"; }
      else { st.textContent = "Not connected (saving reconnects)."; st.className = "msg"; }
    }
    if (idl) idl.textContent = "Browser id: " + (s.client_id || "?") + (s.client_label ? "  (" + s.client_label + ")" : "");
  } catch (_) {}
}
$("conn_refresh") && ($("conn_refresh").onclick = connRefresh);
$("conn_label_save").onclick = async () => {
  const lbl = String($("conn_label").value).trim().slice(0, 40);
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    c.clientLabel = lbl;
    await chrome.storage.local.set({ hapi: c });
    cmsg(lbl ? "label saved — the bridge will show \"" + lbl + "\"" : "label cleared — using the default", "ok");
    connRefresh();
  } catch (e) { cmsg("save failed: " + String(e.message || e), "err"); }
};
$("conn_save").onclick = async () => {
  const url = String($("conn_url").value).trim();
  const token = String($("conn_token").value).trim();
  if (!url || !/^wss?:\/\//.test(url)) { cmsg("Bridge URL must start with ws:// or wss://", "err"); return; }
  if (!token) { cmsg("Token is empty — copy it from the Pi: cat .hapi_token", "err"); return; }
  try {
    const r = await call("setConfig", { url, token });
    if (!r || !r.ok) { cmsg("save failed: " + ((r && r.error) || "no response from background"), "err"); return; }
    cmsg("saved — bridge reconnecting now", "ok");
  } catch (e) {
    cmsg("save failed: " + String(e.message || e), "err");
  }
};

// ---------------- Connection: "agent at work" banner toggle (v0.9.98 F1) ----------------
// hapi.banner = "on" (default — key absent means on) | "off". Written directly here with
// read-modify-write like hapi.notify; the SW reads it FRESH on every op (bannerCfgOn), so
// no push command is needed and a flip takes effect on the very next op.
async function loadBanner() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const on = ((r.hapi || {}).banner) !== "off";
    $("banner_toggle").checked = on;
    $("banner_state").textContent = on
      ? "On — strip + Take over button while the agent works in a tab"
      : "Off — no in-page banner (Take over needs it)";
  } catch (_) {}
}
$("banner_toggle").addEventListener("change", async (e) => {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const c = r.hapi || {};
    c.banner = e.target.checked ? "on" : "off";   // RMW — never clobbers the rest of hapi
    await chrome.storage.local.set({ hapi: c });
    loadBanner();
  } catch (err) {
    msg("save failed: " + String(err.message || err), "err");
  }
});

// ---------------- boot ----------------
loadGate();
loadNotify();
loadAutoError();   // v1: auto-error indicator card
loadTabMode();
loadSharedLabel();   // v0.9.52: shared-mode group label (moved from popup)
loadShortcuts();
loadConn();
loadBanner();       // v0.9.98 F1: in-page banner toggle (Connection card)
showSection((location.hash || "#permissions").slice(1), false);
