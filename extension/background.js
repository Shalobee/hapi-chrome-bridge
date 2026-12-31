// Hapi Chrome Bridge — service worker (dual-mode)
//
// Mode A (Chrome 116+): persistent WebSocket in an OFFSCREEN DOCUMENT
//   (offscreen.js) — immune to SW termination.
// Mode B (older Chrome): WebSocket in THIS service worker, with a keepalive
//   alarm + auto-reconnect. An open WebSocket keeps an MV3 SW alive; the
//   alarm is the belt-and-suspenders self-heal.
//
// Both modes share: the attached list IS the consent gate — an agent can
// only drive explicitly-attached tabs; ALL page access goes through CDP
// (chrome.debugger), which needs no host grants at all (v0.9.55).

"use strict";
importScripts("holds.js");   // v0.9.63 T1: named CDP holds — pure, node-testable (tests_holds.js)
importScripts("cdpdeadline.js");   // v0.9.81: bounded CDP command (mid-navigation eval hang) — pure, node-testable (tests_cdp_deadline.js)
importScripts("evalwrap.js");   // v0.9.65 A: async-eval script wrapping — pure, node-testable (tests_wrap.js)
importScripts("gate.js");   // Phase 3 slice A: pure approval-gate decision logic (node-testable)
importScripts("cursorctl.js");   // v0.9.111 R1: the one visual-cursor default decision (node-testable: tests_cursorctl.js)
importScripts("reconcile.js");   // v0.9.68 A: keepalive reconciliation plans (prune/re-arm/group-move) — pure, node-testable (tests_reconcile.js)
importScripts("badge.js");   // v1: badge resolution + per-tab needs-you state + auto-error decision — pure, node-testable (tests_badge.js)
importScripts("swheal.js");   // v0.9.95: transport-death classification + one-shot heal + SW error-text normalizer — pure, node-testable (tests_swheal.js)
importScripts("inputcad.js");   // v0.9.98 F2: human typing cadence + covered_by hit-test guard — pure, node-testable (tests_inputvis.js)
importScripts("banner.js");   // v0.9.98 F1: "agent at work" banner + Take over — pure, node-testable (tests_banner.js)

const HAS_OFFSCREEN = !!(
  typeof chrome !== "undefined" && chrome.offscreen &&
  typeof chrome.offscreen.getDocuments === "function"
);
const OFFSCREEN_PATH = "offscreen.html";

// ============================================================ offscreen mode
// NOTE (MV3 gotcha): chrome.offscreen.getDocuments() THROWS from a service
// worker that has "No recent activity" (a fresh SW). We must treat that as
// "no doc yet" and let createDocument run — otherwise the offscreen path
// errors out and we silently fall back to the fragile SW-socket mode.
async function hasOffscreenDoc() {
  try {
    const urls = await chrome.offscreen.getDocuments();
    return urls.some((u) => u.url.endsWith(OFFSCREEN_PATH));
  } catch (e) {
    // "No recent activity" (or SW just started) -> assume no doc, we'll create.
    if (/no recent activity|not a function|cannot be used/i.test(String((e && e.message) || e))) return false;
    throw e;
  }
}
async function ensureOffscreen() {
  if (await hasOffscreenDoc()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WEBSOCKET],
      justification: "hapi-bridge-socket",
    });
  } catch (e) {
    if (!/already exists/i.test(String((e && e.message) || e))) throw e;
  }
}
function sendToOffscreen(cmd, args) {
  return new Promise((resolve) => {
    // v0.9.106 (defect O1): chrome.runtime.sendMessage BROADCASTS to every extension
    // context, and the offscreen listener used to answer EVERY cmd — its {unknown cmd}
    // default beat the SW's async handler, killing attach/pair/gate cmds in offscreen
    // mode. Offscreen-targeted traffic is now explicitly stamped so the doc can tell
    // it apart from the popup/panel cmds it also receives.
    chrome.runtime.sendMessage({ cmd, args, target: "offscreen" }, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ ok: false, error: err.message });
      else resolve(resp || { ok: false, error: "no response from offscreen" });
    });
  });
}

// ============================================================ SW-socket mode
const sw = {
  url: "", token: "", ws: null, backoff: 1000, phase: "idle",
  // v0.9.89 per-install identity (shown by the bridge as ext_client) + slot-busy state.
  clientId: "", clientLabel: "", busy: "",
  attached: {}, log: [], journal: [], connectAttempt: null,   // in-flight socket (synchronous guard)
  heartbeat: null,                                // 20s keepalive ping interval
  chatState: { running: false, session: "" },     // v0.9.12: turn state → badge + popup STOP
  // v0.9.47 per-agent tab isolation: loaded agents (from agent_list_result) + the mode the
  // gear toggle owns ("isolated" default | "shared"). Pushed to the bridge on connect/change.
  agents: [], cloudAgents: [], defaultAgent: "", tabMode: "isolated", agentListAt: 0,   // v0.9.47: ts of last agent_list_result (first-connect race guard); v0.9.58: cloudAgents = ☁ set
  reannounced: false,   // v0.9.47: onopen re-announce loop finished → late agent_list can self-heal ownership
};

function swLog(msg) {
  sw.log.push({ t: Date.now(), msg });
  if (sw.log.length > 40) sw.log.shift();
}
// ---- op journal (Phase 1 slice 2): ring buffer of every op completion +
// attach/detach, broadcast to the side panel as {t:"hapi_event", e}. In-memory:
// an SW restart resets it (the panel re-pulls whatever exists on open).
const JOURNAL_CAP = 200;
let lastOpWriteAt = 0;   // v0.9.117: throttled writer for the hapi_last_op activity clock (self-reload idle guard)
const VISUAL_OPS = new Set(["click", "click_xy", "click_and_verify", "dom_click", "drag", "type", "type_in", "type_focused", "form_fill", "press"]);   // v0.9.111 R3: ops with a visible-identity decision worth logging
function journalOp(entry) {
  const e = Object.assign({ ts: Date.now() }, entry);
  // v0.9.117: every op + attach/detach completion stamps the persisted activity clock
  // the self-reload idle guard reads. Throttled to one storage write per 30s (op volume).
  if (e.ts - lastOpWriteAt > 30000) {
    lastOpWriteAt = e.ts;
    try { chrome.storage.local.set({ hapi_last_op: e.ts }).catch(() => {}); } catch (_) {}
  }
  sw.journal.push(e);
  if (sw.journal.length > JOURNAL_CAP) sw.journal.shift();
  // No receiver (panel closed) → the promise rejects; swallow it.
  try { chrome.runtime.sendMessage({ t: "hapi_event", e }).catch(() => {}); } catch (_) {}
  // v0.8.8: mirror every op outcome to the bridge so SW-side failures land in
  // out/bridge-events.log — previously only an open panel could see them, and a
  // hung CDP op was invisible on the Pi until hapi_cli's timeout fired.
  // v0.9.104: bridgeSend, not swSend — offscreen-mode installs have no SW socket.
  bridgeSend({ t: "op_event", tabId: e.tabId || null, op: e.op, ok: !!e.ok, error: e.error || null,
               ...(e.cursor !== undefined ? { cursor: e.cursor } : {}),
               ...(e.fast !== undefined ? { fast: e.fast } : {}),
               ...(e.typed_via ? { typed_via: e.typed_via } : {}) });   // v0.9.111 R3: visual decisions land in bridge-events.log (booleans only — never op args, which hold page text/secrets)
}
// Resilient send: if the socket isn't OPEN (mid-reconnect / not yet up), the
// frame is queued and flushed on the next open. Previously these were dropped
// silently, which is why an attach during a reconnect never reached the bridge.
const swQueue = [];
const SW_QUEUE_CAP = 200;   // v0.9.104: offscreen-mode SWs never open a socket — without a cap, journalOp/pause mirrors dead-letter here forever (unbounded growth on installs that run for weeks)
function swSend(msg) {
  const s = JSON.stringify(msg);
  if (sw.ws && sw.ws.readyState === WebSocket.OPEN) { sw.ws.send(s); return true; }
  swQueue.push(s);
  if (swQueue.length > SW_QUEUE_CAP) swQueue.shift();
  swLog("queued frame (socket not open): " + msg.t);
  return false;
}
// v0.9.104: bridge frames the SW must deliver even when the SOCKET lives in the offscreen
// document (defect F4). In offscreen mode sw.ws is always null and swSend would only
// queue forever, so route through the offscreen doc's "send" relay cmd instead.
function bridgeSend(frame) {
  if (HAS_OFFSCREEN) { sendToOffscreen("send", { frame }).catch(() => {}); return false; }
  return swSend(frame);
}

// ---- v0.9.95 SW error beacon: Chrome's Errors badge on the extensions page is invisible to
// the bridge, so uncaught SW errors / unhandled rejections never reached our logs. Mirror every
// one into swLog AND an sw_event frame (the bridge already logs sw_event.error). Repeat-dampened
// (same message within 30s once only) so a hot error loop cannot flood the events log.
let _beaconSeen = new Map();   // sig -> lastSentMs
function _swBeacon(kind, e) {
  try {
    const text = kind + ": " + (typeof swErrorText === "function" ? swErrorText(e) : String(e || "unknown"));
    const sig = text.slice(0, 80);
    const now = Date.now();
    const last = _beaconSeen.get(sig) || 0;
    if (now - last < 30000) return;
    _beaconSeen.set(sig, now);
    if (_beaconSeen.size > 50) _beaconSeen.clear();   // bounded; worst case re-arms early
    swLog("SW " + text.slice(0, 300));
    swSend({ t: "sw_event", ev: "sw_error", error: text.slice(0, 300) });
  } catch (_) {}   // the beacon itself must never raise
}
self.addEventListener("error", (ev) => _swBeacon("uncaught", ev));
self.addEventListener("unhandledrejection", (ev) => _swBeacon("rejection", ev));

// ============================================================ Phase 3 slice A: approval gate ("ask before acting")
// When mode=ask (popup toggle), state-changing ops on non-allowlisted origins do NOT
// execute immediately: the SW queues them, answers the waiting CLI with a `pending`
// frame, and broadcasts hapi_event so the popup/panel can show Approve/Reject.
// Approval is HUMAN-only — no CLI/agent path exists to self-approve (that would
// defeat the gate). Pending ops auto-reject after GATE_TIMEOUT_MS. The queue is
// in-memory: an SW death closes the WS, so a blocked CLI fails fast on disconnect.
const GATE_TIMEOUT_MS = 60000;
const gateQueue = new Map();   // id -> {id, op, args, tabId, origin, ts, timer}

// Phase 4 slice E: task-completion toasts — panel liveness. The open panel polls the SW
// every 4s (refresh → cmd:"panel_state"); >15s of silence means it's closed and a toast is warranted.
let panelSeenAt = 0;
const PANEL_STALE_MS = 15000;

async function gateCfg() {
  try { const r = await chrome.storage.local.get(["hapi"]); return ((r.hapi || {}).gate) || {}; } catch (_) { return {}; }
}
// Phase 3 slice C: push trust config to the bridge so `hapi status` can show it —
// sent on (re)connect and after every write (mode toggle / allowlist add-remove).
async function pushGateState() {
  const g = await gateCfg();
  swSend({ t: "gate_state", mode: g.mode === "ask" ? "ask" : "auto", allowlist: Array.isArray(g.allowlist) ? g.allowlist : [] });
}
// Single source of truth for the toolbar badge: pending decisions beat needs-you
// (⚡), which beats a running turn (⏹) — approving is the most urgent human action;
// the priority chain itself lives in badge.js resolveBadge (pure, node-tested):
// pending count (amber #d29922) > needsYou (⚡ blue) > running ⏹ (red) > none.
// This wrapper is the thin SW-side caller; the two pre-existing states are
// byte-equivalent to the old inline branches (same text/color pairs).
function updateGateBadge() {
  try {
    const b = resolveBadge({ pending: gateQueue.size, running: !!(sw.chatState && sw.chatState.running), needsYou: needsYouAny() });
    chrome.action.setBadgeText({ text: b.text });
    if (b.color) chrome.action.setBadgeBackgroundColor({ color: b.color });   // color null on "none" — matches old behavior (text-only)
  } catch (_) {}
}
// v1 auto-error indicator (opt-in, hapi.notify.auto_error default OFF): when an op
// fails with a needs-human structured error — v1 allowlist: needs_user_click:true,
// checked in badge.js autoErrorDecision — mark the tab "needs you" so the toolbar
// shows ⚡ until the NEXT ok op on that tab, panel/popup view, or the 60 s
// hapi_badge_clear alarm backstop (reused — documented at the alarm handler).
// Modelled on maybeNotifyCompletion: every decision reports a notify_check reason
// to out/bridge-events.log (auto_error_fired / auto_error_off).
async function maybeAutoErrorBadge(tabId, err) {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const autoErrorOn = !!(((r.hapi || {}).notify) || {}).auto_error;
    const d = autoErrorDecision({ err, autoErrorOn });
    try { swSend({ t: "notify_check", reason: d.reason }); } catch (_) {}   // session-less — op errors carry no session
    if (!d.fire) return;
    if (needsYouSet(Number(tabId))) {
      swLog("auto-error: tab " + tabId + " needs you (needs_user_click)");
      updateGateBadge();
      try { chrome.alarms.create("hapi_badge_clear", { when: Date.now() + 60000 }); } catch (_) {}   // reused 60 s backstop (same alarm as the completion badge)
    }
  } catch (_) {}   // never break the op-error reply path over a badge
}
// NEXT ok op on a tab that was marked "needs you" — the human acted (or the agent
// retried successfully), so the badge drops. No-op (no badge refresh) if unmarked.
function clearNeedsYouOnOk(tabId) {
  if (needsYouClear(Number(tabId))) updateGateBadge();
}
function gateBroadcast(e) {
  // hapi_event pattern (Phase 1): same {t, e} shape as journalOp; no receiver when
  // popup/panel are closed → swallow.
  try { chrome.runtime.sendMessage({ t: "hapi_event", e: Object.assign({ ts: Date.now() }, e) }).catch(() => {}); } catch (_) {}
}
// Returns true when the op was intercepted (queued for approval). Caller must NOT runInTab.
// originOverride: open_tab has no attached tab yet — its decision origin comes from the URL.
// v0.9.103 security review: navigate ALSO decides on the DESTINATION origin (passing the
// tab's current origin let an allowlisted site be used to jump anywhere ungated) and refuses
// non-http(s) schemes outright (javascript:/file: via Page.navigate).
async function gateIntercept(msg, originOverride) {
  let origin = (originOverride !== undefined && originOverride !== null)
    ? originOverride
    : (((sw.attached[String(msg.tabId)] || {}).origin) || null);
  if (msg.op === "navigate" && !originOverride) {
    // v0.9.106 (defect O3): decision logic lifted to gate.js navigateGuard so the offscreen
    // exec path can use the SAME destination-origin + scheme rule (it used to skip both).
    const ng = navigateGuard(msg.args);
    if (ng.refused) {
      journalOp({ tabId: Number(msg.tabId), origin, op: "navigate", ok: false, error: ng.error });
      swSend({ t: "result", id: msg.id, ok: false, error: ng.error, code: ng.code });
      return true;   // intercepted AND answered — caller must not run the op
    }
    origin = ng.origin;   // the GATE decision is on where we are GOING
  }
  if (!shouldGate(msg.op, origin, await gateCfg())) return false;
  const entry = { id: msg.id, op: msg.op, args: msg.args || {}, tabId: Number(msg.tabId), origin, tabOrigin: (((sw.attached[String(msg.tabId)] || {}).origin) || null), ts: Date.now(), owner: String(msg.owner || ""), bannerOn: true };   // v0.9.98 F1: banner who rides the queue entry for the approved replay; v0.9.104 D4: tabOrigin = the TAB's origin at card time; v0.9.112 R4: bannerOn ALWAYS true — frame-level banner:false is a no-op (the pill shows like the blue border; only the user's options toggle gates it)
  swLog("gate: queued " + msg.op + " on " + (origin || "?") + " — awaiting approval");
  gateQueue.set(msg.id, entry);
  updateGateBadge();
  // The waiting CLI blocks until the decision lands; tell it what's queued.
  swSend({ t: "pending", id: msg.id, op: msg.op, args: entry.args, origin, timeout_ms: GATE_TIMEOUT_MS });
  gateBroadcast({ type: "pending_queued", id: msg.id, op: msg.op, origin, tabId: entry.tabId });
  entry.timer = setTimeout(() => gateResolve(msg.id, false, "approval_timeout"), GATE_TIMEOUT_MS);
  return true;
}
// Resolve a queued op exactly once (double-clicks / duplicate frames are no-ops).
function gateResolve(id, approved, reason) {
  const p = gateQueue.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  gateQueue.delete(id);
  updateGateBadge();
  swLog("gate: " + (approved ? "APPROVED" : "REJECTED") + " " + p.op + " on " + (p.origin || "?") + (reason ? " (" + reason + ")" : ""));
  gateBroadcast({ type: approved ? "pending_approved" : "pending_rejected", id, op: p.op, origin: p.origin, reason: reason || null });
  if (!approved) {
    const err = (reason === "approval_timeout")
      ? "approval_timeout — no decision within " + Math.round(GATE_TIMEOUT_MS / 1000) + "s (auto-reject)"
      : (reason === "requesting_client_gone")
        ? "requesting_client_gone — the CLI that sent this op went away while its approval card was open; the card was dropped"
        : "rejected_by_user";
    journalOp({ tabId: p.tabId, origin: p.origin, op: p.op, ok: false, error: err });
    swSend({ t: "result", id, ok: false, error: err });
    (p.waiters || []).forEach((w) => w({ ok: false, error: err }));   // Phase 5 slice D: panel_open_tab waiters
    return;
  }
  // Approved → execute the queued op exactly as if it had run inline. open_tab is
  // special: approving is what CREATES the tab (doOpenTab), so nothing exists before yes.
  // v0.9.98 F1: paused check at REPLAY too (the user may have taken the tab over while the
  // approval card was open) — same rejection ordering: lease (bridge) > paused > gate.
  const perr = (p.tabId != null) ? pausedError(p.tabId) : null;
  if (perr) {
    const pmsg = String(perr.message);
    journalOp({ tabId: p.tabId, origin: p.origin, op: p.op, ok: false, error: pmsg });
    swSend({ t: "result", id, ok: false, error: pmsg, tab_paused: true, code: "tab_paused" });
    (p.waiters || []).forEach((w) => w({ ok: false, error: pmsg }));
    return;
  }
  // v0.9.103 security review: an approval card quotes an origin; the replay must still be
  // on THAT origin (cards can sit for up to 60s — a tab that moved meanwhile gets a fresh
  // card, not a silent replay on a different site).
  // v0.9.104 (defect D4): "the origin at card time" is the TAB's origin then (entry.tabOrigin),
  // NOT p.origin — for a navigate card p.origin is the DECISION/destination origin (v0.9.19
  // decision-on-destination), which the unmoved tab by definition hasn't reached, so the old
  // comparison rejected EVERY approved navigate with a bogus origin_changed. For click/type/
  // eval cards tabOrigin == p.origin (decision origin IS the tab origin), so their genuine
  // "tab moved since the card" refusal is unchanged.
  if (p.op !== "open_tab" && p.tabId != null) {
    const refOrigin = (p.tabOrigin !== undefined && p.tabOrigin !== null) ? p.tabOrigin : p.origin;
    const nowOrigin = (sw.attached[String(p.tabId)] || {}).origin || null;
    if (refOrigin && nowOrigin !== null && nowOrigin !== refOrigin) {
      const emsg = "origin_changed — the tab moved (" + refOrigin + " → " + nowOrigin + ") since the card was shown; re-run the op for a fresh approval";
      journalOp({ tabId: p.tabId, origin: nowOrigin, op: p.op, ok: false, error: emsg });
      swSend({ t: "result", id, ok: false, error: emsg, code: "origin_changed" });
      (p.waiters || []).forEach((w) => w({ ok: false, error: emsg }));
      return;
    }
  }
  const bctx = { who: p.owner || "", bannerOn: p.bannerOn !== false, rid: String(id) };   // v0.9.106 C2: the op checks cancellation against THIS rid (ctx.rid), never a tab-wide guess
  // v0.9.106 (defect C1): bind THIS rid to the tab for the whole approved replay (the
  // inline dispatch path has always done this — the replay path never did, which made
  // approved typing ops uncancellable), and clean BOTH books at completion so a settled
  // op's rid can never resurrect a zombie from a stale cancel record.
  ridBind(p.tabId, id);
  const exec = (p.op === "open_tab") ? doOpenTab(p.args, bctx) : runInTab(p.tabId, p.op, p.args, bctx);
  const ridDone = () => { ridUnbind(p.tabId, id); ridCleanup(id); };
  exec.then((data) => { ridDone(); clearNeedsYouOnOk((data && data.tabId) || p.tabId); journalOp({ tabId: (data && data.tabId) || p.tabId, origin: p.origin, op: p.op, ok: true,
    ...(VISUAL_OPS.has(p.op) ? { cursor: cursorEnabled(p.args), fast: !!p.args.fast } : {}),   // v0.9.111 R3
    ...(data && data.typed_via ? { typed_via: data.typed_via } : {}) }); swSend({ t: "result", id, ok: true, data }); (p.waiters || []).forEach((w) => w({ ok: true, tabId: data && data.tabId })); })
    .catch((e) => {
      ridDone();
      const err = String((e && e.message) || e);
      journalOp({ tabId: p.tabId, origin: p.origin, op: p.op, ok: false, error: err });
      maybeAutoErrorBadge(p.tabId, e);   // v1: needs_user_click errors surface here (approved-op path)
      // Preserve structured error fields (needs_user_click etc.) — same as the inline path.
      const frame = { t: "result", id, ok: false, error: err };
      if (e && typeof e === "object") {
        for (const k of ["needs_user_click", "target_selector", "focused", "activeEl", "hasFocus", "tab_paused", "code"]) if (k in e) frame[k] = e[k];   // v0.9.98 F1: tab_paused + code carry through (replay path whitelist)
      }
      swSend(frame);
      (p.waiters || []).forEach((w) => w({ ok: false, error: err }));   // Phase 5 slice D: panel_open_tab waiters
    });
}

// ============================================================ v0.9.98 F1: "agent at work" banner + Take over
// The banner (extension/banner.js renders it) says "<who> is working in this tab" while a
// state-changing op runs, and its "Take over" button PAUSES the agent on this tab: every later
// tab-driving op is refused with machine-readable tab_paused until the user clicks Resume.
// The four design fixes (plan 2026-12-25, do NOT regress):
//  (i)  the banner rides a NAMED HOLD "banner" for its whole visible lifetime — bindings and
//       the banner itself die at the per-op detach (cdp() finally); without the hold, Take
//       over is a dead button exactly in the idle window it exists for. The hold is released
//       by the banner's own page-side self-timer reporting {a:"hide"} through the binding
//       (an SW setTimeout would die with the SW; alarms floor 30s).
//  (ii) pause persists in chrome.storage hapi.pausedTabs (netArmed pattern: boot re-arm +
//       reconcile-style re-arm + clear on onDetach/tab close). holds.js is a MEMORY Map —
//       an SW restart must NOT silently un-pause a tab the human believes they own.
//  (iii) read ops FILTER overlay subtrees in place (see overlayFilterHelperSrc injection).
//  (iv) hide is page-side (banner.js self-timer); the SW only injects/updates, never schedules.
const BANNER_HOLD = "banner";
// v0.9.106 (defect C3): a long typing op must re-arm the page-side banner idle timer
// (BANNER_IDLE_MS = 6 s) while it drives — otherwise the pill + frame (and the Take over
// button) vanish mid-op and the human loses the takeover control exactly when it matters.
// Touch every ~1.5 s: well inside the 6 s idle, one tiny Runtime.evaluate per touch.
const BANNER_TOUCH_MS = 1500;
// v0.9.105: the agent that owns this tab in the extension (explicit stamp first, then the
// persisted attach entry) — feeds the banner's who fallback so an unnamed driver still
// shows the real agent name (hermes/gemini/...) instead of "an agent".
function swTabAgent(tabId) {
  const t = Number(tabId);
  return swTabOwners[t] || ((sw.attached[String(t)] || {}).agent) || "";
}
const swPaused = new Map();        // tabId(number) -> true — in-memory mirror of hapiPaused
const swNonce = new Map();         // v0.9.103: tabId -> per-render binding secret; every takeover action must present the CURRENT one (page JS cannot read render closures)
const bindingAdded = new Set();    // tabIds whose __hapiTakeover binding was added in the current debugger session
const BANNER_OPS = bannerOpsSet(GATED_OPS);   // DERIVED single source: GATED_OPS ∪ {scroll}

// v0.9.104 long-typing fix: rid-level CANCELLATION (distinct from the human pause above).
// The bridge sends {t:"op_cancel", id:<rid>} when the CLI's payload-scaled deadline fired
// or the CLI socket died with the op still in flight — without it the typing loop keeps
// hammering the user's page for a client that is already gone (zombie typist: measured
// 380 chars typed at the 45 s client death, 725 forty seconds later). Typing loops poll
// opCancelled() at the SAME per-key / per-field boundary as swPaused above; the op's own
// (partial) result then reports cancelled:true + how much landed, per the CLI retry
// contract (never auto-retry a timed-out typing op — double-apply).
const swCancelled = new Set();     // rids the bridge asked to stop
// v0.9.106 (defect C2): PER-TAB SET of in-flight rids, not a single slot. v0.9.105 kept
// one rid per tab: any concurrent op (get_text, title_url, press...) overwrote the typing
// op's rid and deleted the row at its own completion -> the typing op became uncancellable;
// conversely cancelling the SECOND op killed the FIRST op's typist. Cancel decisions must be
// rid-exact: an op checks cancellation against the rid IT runs under (ctx.rid).
const swRidByTab = new Map();      // tabId(number) -> Set(rid) of runs currently driving that tab
function opCancelled(tabId, rid) {
  if (rid) return swCancelled.has(String(rid));
  // Legacy no-rid caller fallback: conservative tab-wide lookup, never a stale cancel from a
  // finished op. (Since v0.9.106 O2 the offscreen exec path binds a rid too — the bridge's
  // op_cancel frames reach the socket-less SW via the offscreen doc's relay — so this branch
  // is only for callers that genuinely have no rid.)
  const s = swRidByTab.get(Number(tabId));
  if (!s) return false;
  for (const r of s) if (swCancelled.has(r)) return true;
  return false;
}
// v0.9.106 (defect C1): the APPROVED-REPLAY path (gateResolve) must bind the rid too —
// v0.9.105 replayed without ever touching swRidByTab, so an ask-mode-approved typing op
// ignored op_cancel entirely (zombie typist for a CLI that already gave up) AND its rid
// leaked in swCancelled forever (the delete only ran on the inline dispatch path).
// Same bind/unbind discipline as the inline path.
function ridBind(tabId, rid) {
  if (tabId == null || !rid) return;
  const t = Number(tabId), r = String(rid);
  let s = swRidByTab.get(t);
  if (!s) { s = new Set(); swRidByTab.set(t, s); }
  s.add(r);
}
function ridUnbind(tabId, rid) {
  if (tabId == null || !rid) return;
  const s = swRidByTab.get(Number(tabId));
  if (!s) return;
  s.delete(String(rid));
  if (!s.size) swRidByTab.delete(Number(tabId));
}
function ridCleanup(rid) { if (rid) swCancelled.delete(String(rid)); }
// v0.9.106 C2: once the bridge has cancelled rid R and R's op has STOPPED because of it,
// R must not stay bound — a later op that reuses the id would die instantly on a stale mark.
function ridDrop(rid) {
  if (!rid) return;
  const r = String(rid);
  for (const [t, s] of swRidByTab) {
    s.delete(r);
    if (!s.size) swRidByTab.delete(t);
  }
}

// Rejection helper — thrown (or converted to an error frame) by every dispatch path that
// reaches a paused tab. `code` rides the frame so the CLI can print error: [tab_paused].
function pausedError(tabId) {
  if (!swPaused.has(Number(tabId))) return null;
  return Object.assign(
    new Error('tab_paused: the user clicked "Take over" on this tab — they hold control now. ' +
              'Ops are refused until they click Resume in the banner (ask them, or wait).'),
    { tab_paused: true, code: "tab_paused" });
}

// Pause/resume with persistence + bridge passthrough (gate_state frame pattern: the bridge
// stores it per-ExtClient record and surfaces it in `status`).
async function setPaused(tabId, paused) {
  const tid = Number(tabId);
  if (paused) swPaused.set(tid, true); else swPaused.delete(tid);
  // v0.9.103: pause state moved to its OWN top-level storage key. Inside the `hapi` blob it
  // raced every other read-modify-write of that blob (title/URL churn, options writes) —
  // a stale whole-blob writeback could silently drop a human's pause at the next SW wake.
  try {
    const r = await chrome.storage.local.get(["hapiPaused"]);
    const p = r.hapiPaused || {};
    if (paused) p[String(tid)] = true;
    else if (p[String(tid)]) delete p[String(tid)];
    await chrome.storage.local.set({ hapiPaused: p });
  } catch (_) {}
  try { bridgeSend({ t: "tab_paused", tabId: tid, paused: !!paused }); } catch (_) {}   // v0.9.104: bridgeSend — offscreen SWs have no socket; bridge status must learn the pause (defect F4)
  swLog((paused ? "paused" : "resumed") + " tab " + tid + " (user takeover)");
}

// hapi.banner config: "off" disables the banner entirely (options Connection toggle);
// missing/anything-else = on (default). Read FRESH per op, like the gate config.
async function bannerCfgOn() {
  try { const r = await chrome.storage.local.get(["hapi"]); return ((r.hapi || {}).banner) !== "off"; } catch (_) { return true; }
}

// Banner install INSIDE an already-attached debugger session (caller holds "banner").
// ONE binding name everywhere (banner.js TAKEOVER_BINDING); addBinding REJECTS on collision
// (it does not shadow) — swallow "already exists" (long-lived sessions: netlog + banner hold).
async function bannerRender(tabId, who, paused) {
  const tid = Number(tabId);
  if (!bindingAdded.has(tid)) {
    try { await cdpSend(tabId, "Runtime.addBinding", { name: TAKEOVER_BINDING }); }
    catch (e) { if (!/already exists/i.test(String((e && e.message) || e))) throw e; }
    bindingAdded.add(tid);
  }
  await cdpEvalRaw(tabId, bannerInjectExpr({ who: String(who || "an agent"), paused: !!paused, nonce: takeoverNonce(tid) }));
}

// v0.9.103: mint a fresh binding nonce per render. The page-side call() carries it; the
// SW compares. Page scripts cannot reach the render closure, so only OUR pill's handlers
// (real user clicks) can produce a valid payload.
function takeoverNonce(tid) {
  const n = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  swNonce.set(tid, n);
  return n;
}

// Arm the banner for an op: named hold FIRST (attach if it is the first hold), then render.
// Best-effort: a render failure releases the hold (never wedges the debugger) and never fails
// the op — the op path re-attaches on its own.
async function bannerArm(tabId, who, paused) {
  // v0.9.104 (defect D2): coerce the tab id to a NUMBER here so a string from any caller
  // (the attachRegistry re-arm passed String(tabId)) can never reach chrome.debugger
  // ("expected integer, found string") nor rotate bannerRender's takeover nonce on a key
  // the on-screen pill can never answer — which permanently refused the human's Resume.
  // holds.js already keys by Number; bannerRender/handleTakeoverAction coerce their own.
  tabId = Number(tabId);
  const first = holdAdd(tabId, BANNER_HOLD);
  try {
    if (first) await cdpEnsure(tabId);
    await bannerRender(tabId, who, paused);
  } catch (e) {
    const last = holdDel(tabId, BANNER_HOLD);
    if (last) { try { await cdpDrop(tabId); } catch (_) {} }
    swLog("banner render failed on tab " + tabId + ": " + String((e && e.message) || e));
  }
}

// v0.9.106 (defect C3): mid-op banner re-arm — re-arm the page-side idle timer from the
// typing loop (inside the op's live debugger session). Cheap: one tiny Runtime.evaluate;
// no re-render, no nonce rotation. If the pill vanished anyway (re-arm raced the timer),
// fall back to a full render. Never runs while paused (the typing loop stops at the
// pause boundary before the next re-arm). Name note: keep the pre-fix ring-follow helper
// name absent from this file (the T29 pin in tests_banner.js proves the v0.9.102
// per-element ring-follow wiring stays deleted) — hence "bannerRearm", not T-word.
async function bannerRearm(tabId, who) {
  const alive = await cdpEvalRaw(tabId, bannerRearmExpr());
  // v0.9.106 hotfix (found by tests_release_e2e S3 attack section): the C3 re-arm must NOT
  // resurrect a paused banner as ACTIVE — render with the tab's REAL paused state, so the
  // pill comes back showing "Resume", never flipping the user's Take over off.
  if (alive === false) await bannerRender(tabId, String(who || ""), swPaused.has(Number(tabId)));
}

// Release the banner hold (page self-hid, resume, navigation, or detach). Idempotent:
// holdDel releases ONLY our "banner" reason — net/eval/op holds survive, and the debugger
// detaches only when this release empties the set.
function bannerRelease(tabId) {
  const tid = Number(tabId);
  bindingAdded.delete(tid);   // bindings die at detach; the next session re-adds (collision swallowed)
  const last = holdDel(tid, BANNER_HOLD);
  if (last) cdpDrop(tid).catch(() => {});
}

// Takeover button actions arriving through the binding (Runtime.bindingCalled).
// pause  -> set pause + persist + keep the hold (Resume must stay live; infobar staying up
//           while paused is the accepted trade) + re-render in paused mode.
// resume -> clear pause + re-render work mode (hold stays until the page-side timer hides).
// hide   -> the page-side idle self-timer fired: release the hold. IGNORED while paused
//           (paused render schedules no timer; a hide racing a user's Take over must not un-pause).
async function handleTakeoverAction(tabId, action, nonce) {
  const tid = Number(tabId);
  // v0.9.103 security review: the action must carry the nonce of the CURRENT render.
  // Without it any page script (or an eval an agent planted before a pause) could release
  // the human's takeover. Page JS cannot read the inject closure, so only our pill's
  // trusted-click handler can produce a valid payload. (Plus the button's isTrusted guard
  // in banner.js blocks synthetic clicks as a second layer.)
  if (!nonce || nonce !== swNonce.get(tid)) {
    swLog("takeover '" + action + "' REJECTED on tab " + tid + " (missing/stale binding nonce)");
    return;
  }
  if (action === "pause") {
    if (!sw.attached[tid]) return;
    await setPaused(tid, true);
    holdAdd(tid, BANNER_HOLD);
    try { await bannerRender(tid, "", true); }
    catch (e) { swLog("takeover pause render failed on tab " + tid + ": " + String((e && e.message) || e)); }
  } else if (action === "resume") {
    await setPaused(tid, false);
    try { await bannerRender(tid, bannerWhoLabel("", swTabAgent(tid)), false); }
    catch (e) { bannerRelease(tid); }
  } else if (action === "hide") {
    if (!swPaused.has(tid)) bannerRelease(tid);
  }
}

// Navigation (main frame) or debugger detach: the banner died with the page/session —
// release the hold and any pause that rode it, and tell the bridge (status stays honest).
function handleTabNavigated(tabId) {
  const tid = Number(tabId);
  if (!holdHas(tid, BANNER_HOLD) && !swPaused.has(tid)) return;
  if (swPaused.has(tid)) {
    // v0.9.103: a pause SURVIVES navigation (it is a human decision about the TAB, not
    // about one document). The new document re-renders the paused pill so Resume is
    // never stranded — the old code cleared the pause on nav, silently handing the tab
    // back to the agent.
    bannerRender(tid, "", true).catch((e) => swLog("paused banner re-render failed on nav, tab " + tid + ": " + String((e && e.message) || e)));
    swLog("paused banner re-rendered on tab " + tid + " after navigation");
    return;
  }
  // Work banner: the document swap destroyed its page-side idle timer, so release the
  // hold NOW (pre-v0.9.103 this handler never even ran: Page.enable was never sent).
  bannerRelease(tid);
  swLog("banner cleared on tab " + tid + " (page navigated)");
}

// Phase 3 slice B+: extracted from the inline open_tab handler so the approval gate can
// run it on approve (gateResolve). No tab is created until a human says yes.
async function doOpenTab(args, ctx) {
  ctx = ctx || {};
  const url = String((args && args.url) || "");
  if (!/^https?:/i.test(url)) throw new Error("open_tab needs an http(s) url");
  let win; try { win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }); } catch (_) {}
  const tab = await chrome.tabs.create({ url, active: true, ...(win ? { windowId: win.id } : {}) });
  // Wait (up to 8s) for the navigation to land on a real http(s) URL.
  let details = null;
  for (let i = 0; i < 16; i++) {
    await new Promise((res) => setTimeout(res, 500));
    try { const d = await chrome.tabs.get(tab.id); if (d.url && /^https?:/i.test(d.url)) { details = d; break; } }
    catch (_) { throw new Error("tab closed before load"); }
  }
  if (!details) throw new Error("tab did not reach a http(s) url within 8s");
  const meta = { title: details.title || "", url: details.url, origin: new URL(details.url).origin };
  // v0.9.55: no host-permission check — chrome.debugger needs only the `debugger` permission (Chrome docs),
  // so CDP ops work on any http(s) tab with zero grants. The scripting-era permitted flag is gone.
  // v0.9.47: bridge stamps open_tab ops with the opener's resolved agent — file the new tab
  // under that agent's group so isolated mode grants it to the right workflow immediately.
  // D3: attach + group filing run in the tab's txn queue (a churn event for this brand-new
  // tab can no longer interleave mid-attach). bannerArm stays OUTSIDE the txn (pinned T23
  // ordering: resolveAttach before bannerArm) and does its own hold+attach.
  const targetAgent = await attachTargetAgent(String((args && args.op_agent) || "").toLowerCase());
  const gres = await tabTxn(tab.id, async () => {
    await resolveAttach(tab.id, meta, targetAgent);
    const g = await hapiGroupAdd(tab.id, targetAgent);
    await settleGid(tab.id);   // D3: baseline = where OUR action left the new tab
    return g;
  });
  // v0.9.98 F1: banner inject runs AFTER attach completes (the tab must be drivable first);
  // open_tab has no in-flight cdp() session, so bannerArm does its own hold+attach.
  if (ctx.bannerOn !== false && await bannerCfgOn()) {
    await bannerArm(tab.id, ctx.who || targetAgent || "an agent", false);
  }
  return { tabId: tab.id, title: meta.title, url: meta.url, origin: meta.origin, group: gres };
}

// v0.9.89 stable per-install identity: generated once, kept in chrome.storage.local, sent in every
// hello so the bridge can tell THIS browser apart from another profile/machine (and politely refuse
// a second one instead of both auto-reconnecting and fighting for the single extension slot).
async function ensureClientId() {
  let h = {};
  try { h = (await chrome.storage.local.get(["hapi"])).hapi || {}; } catch (_) {}
  if (!h.clientId) {
    let hex = "";
    try {
      const b = new Uint8Array(6); crypto.getRandomValues(b);
      hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    } catch (_) { hex = Math.random().toString(16).slice(2, 14).padEnd(12, "0"); }
    h.clientId = hex;
    try { await chrome.storage.local.set({ hapi: h }); } catch (_) {}
  }
  sw.clientId = String(h.clientId).slice(0, 32);
  let plat = "";
  try { plat = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || ""; } catch (_) {}
  sw.clientLabel = String(h.clientLabel || ((plat || "browser") + " " + sw.clientId.slice(0, 4))).slice(0, 40);
  return sw.clientId;
}

// v0.9.90 ONBOARDING — pair this browser with a bridge WITHOUT ever typing the shared token.
// The user types the one-time CODE from `hapi invite` (or, if they already hold the bridge token,
// pastes that once as a bootstrap proof). Either way the bridge hands back a credential that belongs
// to THIS browser only — it can be listed and revoked by the operator, and losing this profile no
// longer means rotating the bridge secret.
function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  try { crypto.getRandomValues(b); }
  catch (_) { for (let i = 0; i < bytes; i++) b[i] = Math.floor(Math.random() * 256); }
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function pairBridge(args) {
  const url = String((args && args.url) || "").trim();
  const code = String((args && args.code) || "").trim();
  const secret = String((args && args.secret) || "").trim();
  const label = String((args && args.label) || "").trim().slice(0, 40);
  if (!/^wss?:\/\//.test(url)) return { ok: false, error: "Bridge URL must start with ws:// or wss://" };
  if (!code && !secret) return { ok: false, error: "Enter the pairing code (or your existing bridge token)" };
  await ensureClientId();
  return await new Promise((resolve) => {
    let ws = null, done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (ws) ws.close(); } catch (_) {}
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "the bridge did not answer in 12s — check the URL and that the bridge is running" }), 12000);
    try { ws = new WebSocket(url); } catch (e) { return finish({ ok: false, error: "could not reach that URL: " + e.message }); }
    ws.onopen = () => { try { ws.send(JSON.stringify({ t: "pair", code, secret, label: label || sw.clientLabel, client_id: sw.clientId, credential: randomHex(16) })); } catch (e) { finish({ ok: false, error: "send failed: " + e.message }); } };
    ws.onmessage = async (m) => {
      let f = null; try { f = JSON.parse(m.data); } catch (_) { return; }
      if (!f || f.t !== "pair_result") return;
      if (!f.ok) return finish({ ok: false, error: String(f.error || "the bridge refused this pairing") });
      // v0.9.104 (defect D5): persist the label the bridge STORED for this pairing as our
      // own clientLabel. The store kept the invite label while every later hello kept
      // sending the hostname-derived default, so `hapi revoke <label hapi browsers shows>`
      // matched nothing in the pairing store — a silent no-op on the browser the operator
      // can actually see. Same persistence as the rename path (hapi.clientLabel in storage;
      // the storage.onChanged listener pushes client_label if a socket is already live).
      // In-memory FIRST, resolve BEFORE the storage await: the bridge closes the pairing
      // socket right after pair_result, and onclose must not beat finish().
      const lbl = String(f.label || "").trim().slice(0, 40);
      const renamed = !!lbl && lbl !== sw.clientLabel;
      if (renamed) sw.clientLabel = lbl;
      finish({ ok: true, credential: f.credential, label: f.label });
      if (renamed) {
        try {
          const r = await chrome.storage.local.get(["hapi"]);
          const h = Object.assign({}, r.hapi || {}, { clientLabel: lbl });
          await chrome.storage.local.set({ hapi: h });
        } catch (_) {}
        swLog("this browser is now labelled \"" + lbl + "\" (from pairing)");
      }
    };
    ws.onerror = () => finish({ ok: false, error: "could not reach the bridge at that URL" });
    ws.onclose = () => finish({ ok: false, error: "the bridge closed the connection before answering (wrong port, or the code was already used)" });
  });
}

// Forget this bridge: drop the credential we were given so this browser stops connecting.
async function forgetBridge() {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const h = r.hapi || {};
    h.url = ""; h.token = "";
    await chrome.storage.local.set({ hapi: h });
  } catch (_) {}
  try { if (sw.ws) sw.ws.close(); } catch (_) {}
  sw.ws = null; sw.connectAttempt = null; sw.url = ""; sw.token = ""; sw.phase = "idle"; sw.busy = "";
  swLog("this browser forgot the bridge (credential cleared)");
  return { ok: true };
}

function swConnect() {
  if (!sw.clientId) { ensureClientId().then(() => { if (!sw.ws && !sw.connectAttempt) swConnect(); }); return; }
  if (!sw.url) { sw.phase = "idle"; swLog("no bridge URL configured"); return; }
  if (!sw.token) { sw.phase = "error"; swLog("NO TOKEN configured — paste it in the popup"); return; }
  // Synchronous guard: sw.ws is only set in onopen (async), so between
  // `new WebSocket` and onopen a concurrent swConnect (boot + onStartup +
  // keepalive alarm) used to pass this check and open a SECOND socket. The
  // two fought — the bridge closed the older (4000) and the detach storm
  // killed auto-follow + capture. connectAttempt is set SYNCHRONOUSLY below
  // so no second socket can ever be created while one is in flight.
  if (sw.connectAttempt) return;
  if (sw.ws && (sw.ws.readyState === WebSocket.OPEN || sw.ws.readyState === WebSocket.CONNECTING)) return;
  sw.phase = "connecting";
  swLog("connecting to " + sw.url);
  let ws;
  try { ws = new WebSocket(sw.url); } catch (e) { sw.phase = "error"; swLog("ws ctor fail: " + e.message); swSchedule(); return; }
  sw.connectAttempt = ws;   // ← synchronous: blocks any concurrent swConnect
  const t = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) { try { ws.close(); } catch (_) {} } }, 6000);
  ws.onopen = () => {
    clearTimeout(t);
    sw.connectAttempt = null;   // hand off to sw.ws (the stable reference)
    sw.backoff = 1000; sw.ws = ws; sw.phase = "connected";
    swLog("connected to bridge");
    // v0.9.47: hello carries the current tab-isolation mode so enforcement is correct from
    // the first frame (the gear toggle pushes changes live via tab_mode_set afterwards).
    sw.busy = "";   // v0.9.89: a successful hello means we hold the slot again
    swSend({ t: "hello", token: sw.token, name: "hapi-chrome-bridge", version: chrome.runtime.getManifest().version, role: "ext", mode: "sw-socket", tab_mode: sw.tabMode, client_id: sw.clientId, label: sw.clientLabel });
    // v0.9.47: one-shot capability report → bridge event log (offscreen + ungroup API ground truth on THIS build).
    swSend({ t: "ext_diag", offscreen: HAS_OFFSCREEN, getDocs: (chrome.offscreen ? typeof chrome.offscreen.getDocuments : "n/a"), ungroupTab: typeof (chrome.tabs && chrome.tabs.ungroupTab), ungroup: typeof (chrome.tabs && chrome.tabs.ungroup), ua: String(navigator.userAgent || "").slice(0, 120) });
    sw.reannounced = false;   // v0.9.47: reset per connection — late agent_list_result self-heals after this loop
    (async () => {   // v0.9.47: re-announce with resolved ownership (isolated mode only)
      const isolated = sw.tabMode === "isolated";
      if (isolated) {
        // Race guard: tabOwnerAgent matches group titles against labelFor(agent), which needs
        // the agent list — wait up to 2s for agent_list_result before resolving ownership.
        const t0 = Date.now();
        while (sw.agentListAt <= t0 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 50));
      }
      for (const [tabId, meta] of Object.entries(sw.attached)) {
        const ag = isolated ? await tabOwnerAgent(tabId) : "";
        swTabOwners[tabId] = ag;   // v0.9.47: record reported ownership so late self-heal only re-sends changes
        swSend({ t: "attach", tabId: Number(tabId), title: meta.title, url: meta.url, origin: meta.origin, agent: ag });
      }
      sw.reannounced = true;
      // v0.9.88: tell the bridge the burst is COMPLETE so its registry reconcile can prune
      // entries we did not announce (tabs closed while the SW was dead). Without this frame the
      // bridge falls back to a timing heuristic — with it the prune is exact.
      swSend({ t: "announce_done", count: Object.keys(sw.attached).length });
      // v0.9.103: re-announce human pauses after every announce burst — the bridge's
      // status view starts empty on every bridge restart; without this `hapi status`
      // shows nothing paused while ops are still refused.
      // v0.9.104: bridgeSend (identical to swSend in this sw-socket-only handler, but keeps
      // the invariant "every tab_paused frame rides bridgeSend" true for the whole file).
      for (const tid of swPaused.keys()) bridgeSend({ t: "tab_paused", tabId: Number(tid), paused: true });
    })();
    swSend({ t: "agent_list" });   // v0.9.47: SW needs loaded agents for per-agent group titles
    // Flush any frames queued while the socket was down.
    while (swQueue.length && sw.ws && sw.ws.readyState === WebSocket.OPEN) {
      sw.ws.send(swQueue.shift());
    }
    startHeartbeat();   // keepalive ping so the bridge never sees us as idle
    pushGateState();   // Phase 3 slice C: bridge learns current trust config on (re)connect
  };
  ws.onclose = (e) => {
    if (sw.connectAttempt === ws) sw.connectAttempt = null;
    if (sw.ws === ws) { sw.ws = null; sw.phase = "error"; }
    stopHeartbeat();
    if (e.code === 4401) { swLog("bridge REJECTED token — check it"); swSchedule(); return; }
    if (e.code === 4402) {
      // v0.9.89 the bridge refused us because ANOTHER browser holds the slot. Retry slowly (30s)
      // so we never join a fast replace-war, and surface who has it in the Connection settings.
      sw.phase = "busy"; sw.busy = String(e.reason || "another browser is connected to this bridge");
      swLog("bridge refused this browser: " + sw.busy);
      sw.backoff = Math.max(sw.backoff, 30000);
      swSchedule(); return;
    }
    if (e.code === 4000) { swLog("replaced by a newer extension socket (expected on SW restart)"); }
    swLog("disconnected (" + e.code + "), reconnecting");
    swSchedule();
  };
  ws.onerror = () => swLog("ws error — check URL/network");
  ws.onmessage = (m) => {
    let msg; try { msg = JSON.parse(m.data); } catch (_) { return; }
    if (msg.t === "reannounce") {
      (async () => {   // v0.9.47: same ownership resolution as the onopen re-announce
        const isolated = sw.tabMode === "isolated";
        for (const [tabId, meta] of Object.entries(sw.attached)) {
          const ag = isolated ? await tabOwnerAgent(tabId) : "";
          swTabOwners[tabId] = ag;   // v0.9.47: keep dedupe map in sync with what we report
          swSend({ t: "attach", tabId: Number(tabId), title: meta.title, url: meta.url, origin: meta.origin, agent: ag });
        }
        swSend({ t: "announce_done", count: Object.keys(sw.attached).length });
      // v0.9.103: re-announce human pauses after every announce burst — the bridge's
      // status view starts empty on every bridge restart; without this `hapi status`
      // shows nothing paused while ops are still refused.
      for (const tid of swPaused.keys()) bridgeSend({ t: "tab_paused", tabId: Number(tid), paused: true });   // v0.9.88 (v0.9.104: bridgeSend invariant, see above)
      })();
      swLog("reannounce: " + Object.keys(sw.attached).length + " tabs");
      return;
    }
    if (msg.t === "agent_list_result") {
      // v0.9.47: loaded agents from the bridge — per-agent Chrome groups are titled with
      // labelFor(name) (custom labels from chrome.storage, names from here).
      sw.agents = Array.isArray(msg.agents) ? msg.agents.map((a) => String(a).toLowerCase()) : [];
      sw.cloudAgents = Array.isArray(msg.cloud_agents) ? msg.cloud_agents.map((a) => String(a).toLowerCase()) : [];   // v0.9.58: ☁ for the popup menu
      sw.defaultAgent = String(msg.default_agent || "").toLowerCase();
      sw.agentListAt = Date.now();   // first-connect race guard: re-announce waits for this
      syncAgentGroupTitles();        // v0.9.49 self-heal: retitling missed while agents were unknown (ISSUE #1)
      swLog("agents: " + (sw.agents.join(", ") || "(none)") + " default=" + (sw.defaultAgent || "?") + " bridge_mode=" + msg.tab_mode);
      // v0.9.47 self-heal: if this arrived AFTER the onopen re-announce already ran with an
      // empty agent list (ownership mis-resolved as unowned), re-send only what changed —
      // attach frames are idempotent server-side, so a late answer corrects itself without
      // a reload or drag. Fast case: reannounced is still false → the IIFE handles it.
      if (sw.tabMode === "isolated" && sw.reannounced) {
        (async () => {
          for (const [tabId, meta] of Object.entries(sw.attached)) {
            const ag = await tabOwnerAgent(tabId);
            if ((swTabOwners[tabId] || "") !== ag) {
              swTabOwners[tabId] = ag;
              swSend({ t: "attach", tabId: Number(tabId), title: meta.title, url: meta.url, origin: meta.origin, agent: ag });
            }
          }
        })();
      }
      return;
    }
    if (msg.t === "chat_state") {
      // v0.9.12: turn state from the bridge → toolbar badge + popup STOP button. This is the
      // stop path that works even when Chrome has frozen the side panel page mid-turn —
      // the SW stays alive (alarm pings) and the popup is a fresh context, never throttled.
      sw.chatState = { running: !!msg.running, session: msg.session || "" };
      // v0.9.15: badge has a single source of truth (updateGateBadge) — pending
      // approval count takes priority over the ⏹ turn indicator.
      updateGateBadge();
      return;
    }
    if (msg.t === "chat_reply" || msg.t === "chat_status" || msg.t === "chat_history_result" ||
        msg.t === "chat_renamed" || msg.t === "chat_rename_error" ||
        msg.t === "chat_deleted" || msg.t === "chat_delete_error" ||
        msg.t === "chat_tool" || msg.t === "chat_default_set" ||
        msg.t === "task_cwd_set") {   // v1 polish 4/4: per-task working dir result → panel
      // Phase 2: reply deltas / working-status / history restore / task rename+delete
      // results from the bridge. Forward to the side panel via runtime messaging
      // (same pattern as hapi_event); no receiver when the panel is closed → swallow.
      if (msg.t === "chat_reply" && msg.done) maybeNotifyCompletion(msg);   // Phase 4 slice E: completion toast
      try { chrome.runtime.sendMessage({ t: "hapi_chat", m: msg }).catch(() => {}); } catch (_) {}
      return;
    }
    if (msg.t === "chat_tasks") {
      // Phase 2: task list for the panel dropdown (reply to chat_list).
      try { chrome.runtime.sendMessage({ t: "hapi_chat", m: msg }).catch(() => {}); } catch (_) {}
      return;
    }
    if (msg.t === "model_catalog" || msg.t === "chat_model_loading" ||
        msg.t === "chat_model_lock_failed" || msg.t === "chat_model_applied") {
      // v0.9.32 hotfix: model picker catalog answer (reply to chat_models) — was missing from
      // this whitelist, so the bridge's reply died here and the panel timed out on "fetching…".
      // v0.9.34 M3: + chat_model_loading — LM Studio auto-load progress while a turn waits for its model.
      // v0.9.110: + chat_model_lock_failed / chat_model_applied — the gateway model lock's
      // outcome must be VISIBLE (pick silently not applied = the 2026-12-27 incident).
      try { chrome.runtime.sendMessage({ t: "hapi_chat", m: msg }).catch(() => {}); } catch (_) {}
      return;
    }
    if (msg.t === "op_cancel") {
      // v0.9.104 long-typing fix: the bridge asks us to STOP an in-flight run (CLI deadline
      // fired / CLI socket died mid-op). Typing ops poll this per key/field boundary (see
      // opCancelled); every other op just records the rid — harmless, dropped at result.
      // Ack for the bridge audit log; the op's own (partial) result follows on the normal path.
      if (msg.id) swCancelled.add(String(msg.id));
      // v0.9.106 (defect C1): the cancel can arrive while the op still sits behind an
      // approval card (it never reached runInTab, so no rid was bound). The CLI that sent
      // it is gone — drop the card and fail its waiters NOW. v0.9.105 left the card up:
      // clicking Approve later executed the op for a vanished client (and approval_timeout
      // was the only honest outcome, 60 s late).
      if (msg.id && gateQueue.has(String(msg.id))) {
        gateResolve(String(msg.id), false, "requesting_client_gone");
      }
      ridDrop(msg.id);   // v0.9.106 C2: a stop already taken must not linger on the tab's rid set
      swSend({ t: "op_cancel_ack", id: String(msg.id || "") });
      return;
    }
    if (msg.t === "run") {
      // Extension-level ops that need no tab context.
      // v0.9.62: runExtOp wraps fn() so a SYNC throw (e.g. unknown eval handle) becomes an error
      // result frame instead of an unhandled exception in onmessage — which dies silently and the
      // CLI hangs until timeout. (Caught live 2026-10-28: bogus handle → 30s CLI timeout.)
      const runExtOp = (op, id, fn) => {
        let p;
        try { p = Promise.resolve(fn()); } catch (e) { swSend({ t: "result", id, ok: false, error: String((e && e.message) || e) }); return; }
        p.then((data) => { journalOp({ tabId: null, origin: null, op, ok: true }); swSend({ t: "result", id, ok: true, data }); })
         .catch((e) => { const err = String((e && e.message) || e); journalOp({ tabId: null, origin: null, op, ok: false, error: err }); swSend({ t: "result", id, ok: false, error: err }); });
      };
      if (msg.op === "notify" || msg.op === "group_state") {
        runExtOp(msg.op, msg.id, () => (msg.op === "notify" ? hapiNotify(msg.args || {}) : hapiGroupState()));
        return;
      }
      // v0.9.62 Feature 2: async eval handles — ext-level because the handle carries its own tabId.
      if (msg.op === "eval_status" || msg.op === "eval_cancel") {
        runExtOp(msg.op, msg.id, () => (msg.op === "eval_status" ? asyncEvalStatus((msg.args || {}).handle) : cancelAsyncEval((msg.args || {}).handle)));
        return;
      }
      if (msg.op === "open_tab") {
        // v0.9.13: the agent opens its OWN tab — created active in the last-focused window,
        // then auto-attached + grouped so it's immediately drivable and visible to the user.
        // Phase 3 slice B+: opening a tab = attaching it (a consent grant), so when the
        // gate is armed it queues FIRST — no tab exists until you approve. The decision
        // origin comes from the URL, so an allowlisted site opens instantly.
        (async () => {
          const url = String((msg.args && msg.args.url) || "");
          let oOrigin = null; try { if (/^https?:/i.test(url)) oOrigin = new URL(url).origin; } catch (_) {}
          if (await gateIntercept(msg, oOrigin)) return;   // queued — result comes later via gateResolve
          doOpenTab(msg.args || {}, { who: String(msg.owner || ""), bannerOn: true })   // v0.9.112 R4: pill always on
            .then((data) => { journalOp({ tabId: data.tabId, origin: data.origin, op: "open_tab", ok: true }); swSend({ t: "result", id: msg.id, ok: true, data }); })
            .catch((e) => { const err = String((e && e.message) || e); journalOp({ tabId: null, origin: oOrigin, op: "open_tab", ok: false, error: err }); swSend({ t: "result", id: msg.id, ok: false, error: err }); });
        })();
        return;
      }
      // Phase 3 slice A: approval gate — state-changing ops queue for a human
      // decision when mode=ask and the origin isn't allowlisted (gate.js decides).
      (async () => {
        // v0.9.98 F1 rejection ordering: bridge lease (server-side, already enforced before
        // the frame was forwarded) > paused > gate approval. A user who clicked "Take over"
        // must not get a queued approval card for an op that can never run.
        const perr = (msg.tabId != null) ? pausedError(msg.tabId) : null;
        if (perr) {
          journalOp({ tabId: Number(msg.tabId), origin: ((sw.attached[String(msg.tabId)] || {}).origin) || null, op: msg.op, ok: false, error: String(perr.message) });
          swSend({ t: "result", id: msg.id, ok: false, error: String(perr.message), tab_paused: true, code: "tab_paused" });
          return;
        }
        if (await gateIntercept(msg)) return;   // queued — result comes later via gateResolve
        const jOrigin = (sw.attached[String(msg.tabId)] || {}).origin || null;
        ridBind(msg.tabId, msg.id);   // v0.9.104: this rid now drives the tab — typing loops check cancels against it (v0.9.106 C1: same discipline on the replay path now)
        runInTab(msg.tabId, msg.op, msg.args || {}, { who: String(msg.owner || ""), bannerOn: true, rid: String(msg.id || "") })   // v0.9.98 F1: owner already rides the run frame (server forwards verbatim) — feeds the banner; v0.9.106 C2: + rid for rid-exact cancel; v0.9.112 R4: bannerOn ALWAYS true (frame banner:false is a no-op)
          .then((data) => { clearNeedsYouOnOk(Number(msg.tabId)); journalOp({ tabId: Number(msg.tabId), origin: jOrigin, op: msg.op, ok: true, ...(VISUAL_OPS.has(msg.op) ? { cursor: cursorEnabled(msg.args || {}), fast: !!(msg.args || {}).fast, ...(data && data.typed_via ? { typed_via: data.typed_via } : {}) } : {}) }); ridUnbind(msg.tabId, msg.id); ridCleanup(msg.id); swSend({ t: "result", id: msg.id, ok: true, data }); })   // v0.9.112 R6: direct (gate-off) path journals the same visual-decision booleans as the gated queue path — "why no cursor?" must stay a one-grep question
          .catch((e) => {
            const err = String((e && e.message) || e);
            journalOp({ tabId: Number(msg.tabId), origin: jOrigin, op: msg.op, ok: false, error: err, ...(VISUAL_OPS.has(msg.op) ? { cursor: cursorEnabled(msg.args || {}), fast: !!(msg.args || {}).fast } : {}) });
            maybeAutoErrorBadge(Number(msg.tabId), e);   // v1: needs_user_click errors surface here (inline path)
            ridUnbind(msg.tabId, msg.id); ridCleanup(msg.id);   // v0.9.104: cancel set never grows past the op's lifetime
            // Preserve structured error fields (needs_user_click, target_selector,
            // activeEl, hasFocus) so the CLI/agent can act on them.
            const frame = { t: "result", id: msg.id, ok: false, error: err };
            if (e && typeof e === "object") {
              for (const k of ["needs_user_click", "target_selector", "focused", "activeEl", "hasFocus", "tab_paused", "code"]) {   // v0.9.98 F1: tab_paused + code ride to the CLI (inline path whitelist)
                if (k in e) frame[k] = e[k];
              }
            }
            swSend(frame);
          });
      })();
    }
  };
}
function swSchedule() {
  const d = sw.backoff; sw.backoff = Math.min(sw.backoff * 2, 30000);
  setTimeout(swConnect, d);
}
// Keepalive: a small ping every 20s keeps the socket (and thus this SW) alive
// and lets the bridge track liveness. The 1-min alarm below is the fallback
// self-heal if the socket dies silently.
function startHeartbeat() {
  stopHeartbeat();
  sw.heartbeat = setInterval(() => {
    if (sw.ws && sw.ws.readyState === WebSocket.OPEN) swSend({ t: "ping", ts: Date.now() });
  }, 20000);
}
function stopHeartbeat() {
  if (sw.heartbeat) { clearInterval(sw.heartbeat); sw.heartbeat = null; }
}
// v0.9.47: last reported ownership per attached tab — dedupes tab_agent frames on re-drops.
const swTabOwners = {};
// v0.9.107 (defect D3): group-churn race bookkeeping — in-memory ONLY (no storage schema,
// no wire frames, no permissions). tabSettledGid = the gid our LAST COMPLETED action left
// the tab in. A group event whose live group still matches that baseline is our OWN echo
// (throttled/delivered late), never a user drag; only live!=settled means the human moved
// it. There is deliberately NO time window anywhere: a stale echo is recognized by state,
// which survives arbitrary event delay (and an MV3 SW restart loses the baseline, which
// only falls back to acting on live state — never to a timer).
const tabSettledGid = new Map();
async function liveGid(tabId) {   // null = tab unreadable/gone; -1 = ungrouped
  try { const t = await chrome.tabs.get(Number(tabId)); return typeof t.groupId === "number" ? t.groupId : -1; }
  catch (_) { return null; }
}
async function settleGid(tabId) {
  const g = await liveGid(tabId);
  if (g === null) tabSettledGid.delete(Number(tabId)); else tabSettledGid.set(Number(tabId), g);
}
// tabTxn: every per-tab membership mutation (explicit attach/detach, event classification,
// boot heals, auto-follow, mirror) runs SERIALIZED per tab, so a popup detach, the Chrome
// echo it generates, and the next attach can never interleave mid-flight (the churn race).
// A stuck predecessor is waited for up to TAB_TXN_WAIT_MS and then left in flight (never
// killed) so late results still settle consistently. NEVER call tabTxn for the same tab
// from inside a txn body (deadlock), and boot() must never await one (boot completes the
// first classifier hop, which would self-deadlock).
const TAB_TXN_WAIT_MS = 5000;
const tabTxnTail = new Map();
async function tabTxnWait(prev) {
  if (!prev) return;
  const raced = await Promise.race([prev.then(() => "done", () => "done"), new Promise((r) => setTimeout(() => r("cap"), TAB_TXN_WAIT_MS))]);
  if (raced === "cap") swLog("txn: predecessor on tab still in flight after " + TAB_TXN_WAIT_MS + "ms — proceeding");
}
function tabTxn(tabId, fn) {
  const key = Number(tabId);
  const prev = tabTxnTail.get(key);
  const run = (async () => { await tabTxnWait(prev); return fn(); })();
  tabTxnTail.set(key, run);
  run.then(() => { if (tabTxnTail.get(key) === run) tabTxnTail.delete(key); },
           () => { if (tabTxnTail.get(key) === run) tabTxnTail.delete(key); });
  return run;
}
// D3 (cold wake): resolveDetach marks every tab it tears down; boot's snapshot assign
// then drops any marked tab, so a detach that committed AFTER boot's initial storage
// read can never be resurrected by the hydrate (consent revoked during boot stands).
const coldDetachIds = new Set();
// v0.9.104 (defect F2): attach bookkeeping split out of the WS frame send so OFFSCREEN
// installs get the same registry semantics as sw-socket: hapi.attached persistence, agent
// ownership stamp, journaling and paused-pill re-arm all key off this state. The
// sw-socket path (swAttach) keeps byte-identical behavior: registry work + wire frame.
// attachRegistry(sendFrame=false) does everything EXCEPT the frame (the offscreen doc
// owns the socket and sends the frame itself, with the resolved agent passed through).
async function attachRegistry(tabId, meta, agentHint, sendFrame) {
  sw.attached[tabId] = meta;
  // v0.9.47: stamp owning agent — explicit hint (open_tab's op_agent / picker pick) wins,
  // otherwise resolve from the tab's current group membership (isolated mode only).
  let ag = String(agentHint || "").trim().toLowerCase();
  if (!ag) ag = await tabOwnerAgent(tabId);
  swTabOwners[tabId] = ag;   // v0.9.47: track reported ownership for tab_agent dedupe
  // PERSIST so the attach survives service-worker termination (MV3 kills idle SWs; in-memory
  // state alone is lost with them). v0.9.60: persist the owning agent alongside meta — the
  // SW-wake self-heal re-groups with it as hint, keeping a tab under ITS owner instead of
  // whatever the panel picker last said (live bug 2026-10-25: a manual group fix got undone).
  const r = await chrome.storage.local.get(["hapi"]);
  const h = r.hapi || {};
  h.attached = h.attached || {};
  h.attached[String(tabId)] = Object.assign({}, meta, { agent: ag });
  await chrome.storage.local.set({ hapi: h });
  if (sendFrame) swSend({ t: "attach", tabId: Number(tabId), title: meta.title, url: meta.url, origin: meta.origin, agent: ag });
  swLog("attach tab " + tabId + " (" + meta.origin + ")" + (ag ? " → " + ag : ""));
  journalOp({ tabId: Number(tabId), origin: meta.origin || null, op: "attach", ok: true });
  // v0.9.103: a pause survives external detaches (DevTools/Cancel) — re-arm the paused
  // pill on every re-attach so the human's Resume control comes back with the session.
  if (swPaused.has(Number(tabId))) {
    bannerArm(String(tabId), "", true).catch((e) => swLog("paused re-arm failed on attach, tab " + tabId + ": " + String((e && e.message) || e)));
  }
  return ag;
}
async function swAttach(tabId, meta, agentHint) {
  return await attachRegistry(tabId, meta, agentHint, true);   // v0.9.104: verbatim sw-socket path via the shared registry helper
}
// v0.9.104 (defect F2): same split as attachRegistry — the offscreen branch needs the
// SW-side cleanup (named holds, per-tab debugger session, ring buffers, paused/banner
// state, storage prune) even though the wire `detach` frame is sent by the offscreen doc.
async function detachRegistry(tabId, sendFrame) {
  const tid = Number(tabId);   // v0.9.64 C Bug 4: chrome events deliver numbers, storage/panel paths can pass strings — coerce once for every delete below
  const jOrigin = (sw.attached[tid] || {}).origin || null;   // grab before delete
  delete sw.attached[tid];
  // v0.9.62: tab gone → release any netlog/async-eval holds and drop the debugger session.
  holdClear(tabId);   // v0.9.63 T1: total clear of every named reason (idempotent)
  // v0.9.63 T4: per-tab state dies with the tab — drop its net journal + pending map so no stale
  // rows survive in the panel feed, and settle any still-running async evals so `eval-status`
  // reports "detached: tab_closed" instead of hanging to timeout (the guarded .then/.catch on the
  // pending Runtime.evaluate can't overwrite a record that already settled).
  swNet.delete(tid);
  swNetPending.delete(tid);
  dbgEvents.delete(tid);   // v0.9.64 C Bug 4: console/network ring buffers die with the tab (used to survive until SW termination)
  delete swTabOwners[tid];   // v0.9.64 C Bug 4: stale ownership dies with the tab too
  swPaused.delete(tid);      // v0.9.98 F1: user takeover dies with the tab (storage prune below)
  bindingAdded.delete(tid);  // v0.9.98 F1: takeover binding state dies with the tab
  for (const rec of swAsyncEvals.values()) {
    // v0.9.66 B3: settle "starting" too — a reserved-but-not-yet-attached record dies with the tab, not as a zombie.
    if (rec.tabId === Number(tabId) && (rec.status === "running" || rec.status === "starting")) { rec.status = "error"; rec.error = "detached: tab_closed"; }
  }
  if (cdpAttached.has(tid)) { try { await chrome.debugger.detach(dbg(tid)); } catch (_) {} cdpAttached.delete(tid); }   // v0.9.65 C Bug 4: was uncoerced tabId — a string id never matched the numeric Set entry, so no detach happened and it leaked
  const r = await chrome.storage.local.get(["hapi"]);
  const h = r.hapi || {};
  let dirty = false;
  if (h.attached && h.attached[String(tabId)]) { delete h.attached[String(tabId)]; dirty = true; }
  if (h.netArmed && h.netArmed[String(tabId)]) { delete h.netArmed[String(tabId)]; dirty = true; }   // v0.9.62: armed state dies with the tab
  if (h.pausedTabs && h.pausedTabs[String(tabId)]) { delete h.pausedTabs[String(tabId)]; dirty = true; }   // v0.9.98 F1: takeover dies with the tab
  { const rp = await chrome.storage.local.get(["hapiPaused"]); if (rp.hapiPaused && rp.hapiPaused[String(tabId)]) { delete rp.hapiPaused[String(tabId)]; await chrome.storage.local.set({ hapiPaused: rp.hapiPaused }); } }   // v0.9.103: pause lives in its own key now
  if (dirty) await chrome.storage.local.set({ hapi: h });
  if (sendFrame) swSend({ t: "detach", tabId: Number(tabId) });
  swLog("detach tab " + tabId);
  journalOp({ tabId: Number(tabId), origin: jOrigin, op: "detach", ok: true });
}
async function swDetach(tabId) {
  return await detachRegistry(tabId, true);   // v0.9.104: verbatim sw-socket path via the shared registry helper
}
async function swStatus() {
  const attached = Object.entries(sw.attached).map(([id, m]) => ({ tabId: Number(id), title: m.title, url: m.url, origin: m.origin }));
  // Tab-group visibility (v0.7.1): report each attached tab's group so the
  // agent can verify grouping from the Pi without asking the user to eyeball it.
  const groups = [];
  for (const a of attached) {
    try {
      const t = await chrome.tabs.get(a.tabId);
      if (typeof t.groupId === "number" && t.groupId !== -1) {
        let title; const tg = hapiTabGroups();
        if (tg) { try { title = (await tg.get(t.groupId)).title; } catch (_) {} }
        groups.push({ tabId: a.tabId, groupId: t.groupId, groupTitle: title || null });
        // v0.9.51: per-tab ownership in the status — popup colors each attached row by its agent (same palette as its group)
        const owner = await ownerForGroupTitle(title);
        if (owner) { a.agent = owner; a.color = await agentGroupColor(owner); }
      } else {
        groups.push({ tabId: a.tabId, grouped: false });
      }
    } catch (_) { groups.push({ tabId: a.tabId, error: "tab gone" }); }
  }
  let ourGids = [];
  try { const r4 = await chrome.storage.local.get(["hapi"]); ourGids = Object.keys(((r4.hapi || {}).ourGroups) || {}); } catch (_) {}
  return {
    ok: true,
    connected: sw.phase === "connected" && sw.ws && sw.ws.readyState === WebSocket.OPEN,
    phase: sw.phase, url: sw.url, mode: "sw-socket",
    attached, groups, ourGids,
    // v0.9.49: popup needs these for the explicit "attach as" agent selector (isolated mode)
    agents: sw.agents.slice(), cloudAgents: sw.cloudAgents.slice(), defaultAgent: sw.defaultAgent || "", tabMode: sw.tabMode || "isolated",   // v0.9.58: ☁ set for the attach menu
    // v0.9.51: each agent's group color name — popup legend maps row colors to agent names
    agentColors: Object.fromEntries(sw.agents.map((ag) => [ag, agentGroupColor(ag)])),
    // v0.9.62: recent network activity per attached tab — side-panel "Recent XHR / fetch" feed (read-only view of the netlog journal)
    // v0.9.63 T4: filter to XHR/Fetch BEFORE slicing — the panel renders only those, so a burst of 15 image/script entries used to blank the feed even when XHRs existed in the journal.
    net: (() => { const n = {}; for (const a of attached) { const b = swNet.get(a.tabId); if (!b || !b.length) continue; const sig = b.filter((e) => e && (e.type === "XHR" || e.type === "Fetch")); if (sig.length) n[a.tabId] = sig.slice(-15); } return n; })(),
    log: sw.log.slice(-10),
  };
}

// ============================================================ shared ops
// Host permission model (v0.9.55): none — chrome.debugger needs only the `debugger` permission,
// so CDP ops work on any http(s) tab with zero host grants. The per-tab consent gate is the
// attached list itself (only attached tabs are driven).

async function resolveAttach(tabId, meta, agentHint) {
  // v0.9.117: attaching IS activity — stamp immediately (unthrottled; attaches are rare)
  // so a just-attached tab always defers its browser's self-reload.
  try { chrome.storage.local.set({ hapi_last_op: Date.now() }).catch(() => {}); } catch (_) {}
  if (HAS_OFFSCREEN) {
    // v0.9.104 parity (defects F2/F3): the offscreen doc owns the SOCKET, not the
    // bookkeeping. The SW now keeps its own attach-registry mirror (sw.attached +
    // hapi.attached + agent stamp): the Take over guard in handleTakeoverAction, the
    // paused-pill re-arm, journaling and the exec-path origin lookups all key off this
    // state, and with no mirror they silently no-op in third-party installs (the earlier
    // v0.9.47 "fail-closed, unowned tabs" limitation is lifted — ownership now resolves
    // exactly like sw-socket mode). The wire attach frame is sent BY THE OFFSCREEN DOC
    // (it has the socket) with the resolved agent passed through; on wire failure the
    // mirror is unwound so no phantom attach survives.
    await ensureOffscreen();
    const ag = await attachRegistry(tabId, meta, agentHint, false);
    const r = await sendToOffscreen("attach", { tabId, meta, agent: ag });
    if (!r.ok) {
      delete sw.attached[tabId];
      delete swTabOwners[tabId];
      try {
        const r2 = await chrome.storage.local.get(["hapi"]);
        const h = r2.hapi || {};
        if (h.attached && h.attached[String(tabId)]) { delete h.attached[String(tabId)]; await chrome.storage.local.set({ hapi: h }); }
      } catch (_) {}
      throw new Error(r.error);
    }
  } else {
    return await swAttach(tabId, meta, agentHint);   // v0.9.64 B: propagate the promise — callers must see attach completion/failure (was fire-and-forget)
  }
}
async function resolveDetach(tabId) {
  coldDetachIds.add(String(tabId));   // D3 cold-wake marker (see boot + coldDetachIds)
  if (HAS_OFFSCREEN) {
    await ensureOffscreen();
    const r = await sendToOffscreen("detach", { tabId });
    if (!r.ok) throw new Error(r.error);
    // v0.9.104 (defect F2): SW-side teardown must run in offscreen mode too — named CDP
    // holds, the per-tab debugger session and the paused/banner state all live HERE, and
    // without this call a detach leaked them (and the bridge later drove a tab whose
    // human had paused it, because swPaused was never pruned).
    return await detachRegistry(tabId, false);
  } else {
    return await swDetach(tabId);   // v0.9.64 B: was un-awaited — concurrent detaches raced on the hapi.attached storage read-modify-write and detached tabs resurrected from storage on the next SW wake
  }
}
async function resolveStatus() {
  if (HAS_OFFSCREEN) {
    await ensureOffscreen();
    const s = await sendToOffscreen("status", null);
    s.mode = "offscreen";
    return s;
  }
  return swStatus();
}

// ============================================================ tab groups + notifications
// Claude-in-Chrome parity: agent-driven tabs live in a visible, colored
// "Hapi Agent" tab group so you always see which tabs it's working in.
// We only ever touch OUR OWN group (title match) — user-created groups are
// never moved or ungrouped.
const HAPI_GROUP_TITLE = "Hermes";   // default; user-configurable via popup (hapi.groupLabel)
// v0.9.36: on builds that strip ungroupTab AND reject update.tabIds (the user's Chrome 155),
// a tab can never be removed from a group programmatically — so detached tabs are moved
// into this shared group instead; the user ungroups them manually from there.
const DETACHED_GROUP_TITLE = "Detached";
// chrome.tabGroups can be UNDEFINED in some Chrome builds/policies (observed on
// the user's Chrome 154 SW, 2026-10-18: tabs.* works, tabGroups namespace missing).
// Everything below degrades gracefully: grouping via chrome.tabs.group still
// works; title/color only when the namespace exists (SW or popup context).
function hapiTabGroups() { return (typeof chrome !== "undefined" && chrome.tabGroups) || null; }
async function hapiGroupLabel() {
  try { const r = await chrome.storage.local.get(["hapi"]); return (((r.hapi || {}).groupLabel) || HAPI_GROUP_TITLE).toString().slice(0, 40); } catch (_) { return HAPI_GROUP_TITLE; }
}
// v0.9.107 (defect D3): swOurGroups — a SYNCHRONOUS in-memory mirror of the tracked group
// ids (hapi.ourGroups ∪ hapi.agentGids). Pre-fix the classifier read the persisted blob
// AFTER our own chrome.tabs.group resolved but BEFORE recordOurGroup's storage write
// landed, so our fresh group looked "not ours" and the tab we just attached was
// false-detached by its own echo. The mirror is filled the instant a gid is minted/adopted
// (no await between the group call and the .add) and hydrated at boot + after setConfig.
const swOurGroups = new Set();
function hydrateOurGroups(h) {
  swOurGroups.clear();
  const dg = Number((h || {}).detachedGid);
  for (const gid of Object.keys((h || {}).ourGroups || {})) { const n = Number(gid); if (Number.isFinite(n) && n !== dg) swOurGroups.add(n); }
  for (const gid of Object.values((h || {}).agentGids || {})) { const n = Number(gid); if (Number.isFinite(n) && n !== dg) swOurGroups.add(n); }
}
async function recordOurGroup(gid) {
  swOurGroups.add(Number(gid));   // D3: mirror FIRST — synchronous, before any await
  try { const r = await chrome.storage.local.get(["hapi"]); const c = r.hapi || {}; c.ourGroups = c.ourGroups || {}; c.ourGroups[gid] = true; await chrome.storage.local.set({ hapi: c }); } catch (_) {}
}
// v0.9.47 per-agent tab isolation helpers. The mode is OWNED by the extension (gear toggle in
// options.html, persisted as hapi.tabMode) and pushed to the bridge on connect + on change;
// a tab's ownership = which agent's Chrome group it sits in ("") when unowned.
async function hapiTabMode() {
  try { const r = await chrome.storage.local.get(["hapi"]); return (((r.hapi || {}).tabMode) === "shared") ? "shared" : "isolated"; } catch (_) { return "isolated"; }
}
// Mirror of panel.js labelFor(): custom per-agent label (hapi.agentLabels, ✎ in the panel's
// Agent picker) → capitalized agent name. Group titles must match this on both sides.
async function agentLabelFor(name) {
  const n = String(name || "").toLowerCase();
  try { const r = await chrome.storage.local.get(["hapi"]); const lbl = (((r.hapi || {}).agentLabels) || {})[n]; if (lbl && String(lbl).trim()) return String(lbl).trim().slice(0, 40); } catch (_) {}
  const pretty = n.replace(/[-_]/g, " ").split(" ").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  return pretty || HAPI_GROUP_TITLE;
}
const AGENT_GROUP_COLORS = ["blue", "purple", "green", "pink", "cyan", "red"];   // v0.9.51: "orange" was invalid for Chrome tab groups (valid set has cyan, no orange) — 5th agent would have failed silently
function agentGroupColor(name) {   // v0.9.51: was needlessly async — returned a Promise where callers wanted the color string
  const i = Math.max(0, sw.agents.indexOf(String(name || "").toLowerCase()));   // deterministic per agent-list position
  return AGENT_GROUP_COLORS[i % AGENT_GROUP_COLORS.length];
}
// v0.9.51: reverse of agentLabelFor — which agent owns a group with this title ("" = none/unowned).
async function ownerForGroupTitle(title) {
  const want = String(title || "").trim();
  if (!want) return "";
  for (const ag of sw.agents) { if ((await agentLabelFor(ag)) === want) return ag; }
  return "";
}
// v0.9.49: persist which gid belongs to which agent so label renames can retitle LIVE groups even
// when the storage.onChanged event is missed or sw.agents isn't populated yet (ISSUE #1: clearing a
// custom label left the old group title behind). Written on every ensureAgentGroup resolution + lazy create.
async function recordAgentGid(agent, gid) {
  swOurGroups.add(Number(gid));   // D3: mirror FIRST (see recordOurGroup)
  try { const r = await chrome.storage.local.get(["hapi"]); const h = r.hapi || {}; h.agentGids = h.agentGids || {}; h.agentGids[String(agent).toLowerCase()] = Number(gid); await chrome.storage.local.set({ hapi: h }); } catch (_) {}
}
// v0.9.49: retitle every tracked per-agent group to its agent's CURRENT label (race-safe — no old-label
// matching needed, works even when the rename event was missed or agents were unknown at that moment).
async function syncAgentGroupTitles() {
  const tg = hapiTabGroups(); if (!tg) return;
  let gids = {}; try { const r = await chrome.storage.local.get(["hapi"]); gids = ((r.hapi || {}).agentGids) || {}; } catch (_) {}
  for (const [ag, gid] of Object.entries(gids)) {
    let g; try { g = await tg.get(Number(gid)); } catch (_) { continue; }   // group gone — skip
    if (!g) continue;
    const want = await agentLabelFor(ag);
    if (String(g.title || "").trim() !== want) {
      try { await tg.update(Number(gid), { title: want }); swLog("group retitled → " + want + " (" + ag + ")"); } catch (e) { swLog("retitle failed for " + ag + ": " + e); }
    }
  }
}
// Resolve which agent owns a tab from its CURRENT Chrome group membership ("" = none).
async function tabOwnerAgent(tabId) {
  if ((await hapiTabMode()) !== "isolated") return "";   // shared mode: ownership is meaningless
  let gid; try { const t = await chrome.tabs.get(Number(tabId)); gid = t.groupId; } catch (_) { return ""; }
  if (typeof gid !== "number" || gid === -1) return "";
  const tg = hapiTabGroups(); if (!tg) return "";
  let g; try { g = await tg.get(gid); } catch (_) { return ""; }
  const title = String((g && g.title) || "").trim();
  for (const a of sw.agents) { if (title === await agentLabelFor(a)) return a; }
  return "";
}
// Find the live per-agent group titled with that agent's label. Groups are created LAZILY by
// hapiGroupAdd on first join — Chrome cannot create empty tab groups. Returns gid or null.
async function ensureAgentGroup(agent) {
  const tg = hapiTabGroups(); if (!tg) return null;
  const label = await agentLabelFor(agent);
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    for (const gid of Object.keys(((r.hapi || {}).ourGroups) || {})) {
      let g; try { g = await tg.get(gid); } catch (_) { continue; }
      if (g && String(g.title || "").trim() === label) { await recordAgentGid(agent, Number(gid)); return Number(gid); }   // D3: awaited — the attach command must not answer while this RMW is in flight
    }
  } catch (_) {}
  try {   // untracked but live (user renamed it back / tracking lost) — adopt it
    const all = await tg.query({});
    for (const g of all || []) { if (String(g.title || "").trim() === label) { await recordOurGroup(Number(g.id)); await recordAgentGid(agent, Number(g.id)); return Number(g.id); } }   // D3: awaited
  } catch (_) {}
  return null;
}
// v0.9.47: which agent should a NEWLY attached tab be filed under? Explicit hint (open_tab's
// op_agent stamp) wins, else the panel's persisted picker pick, else the bridge default agent.
// Shared mode → "" (ownership is meaningless there).
async function attachTargetAgent(hint) {
  if ((await hapiTabMode()) !== "isolated") return "";
  let ag = String(hint || "").trim().toLowerCase();
  if (!ag) { try { const r = await chrome.storage.local.get(["hapi"]); ag = String(((r.hapi || {}).agentPick) || sw.defaultAgent || "").toLowerCase(); } catch (_) {} }
  return ag;
}
// v0.9.13 shared group: ONE "Hermes" group holds every attached tab (Claude-in-Chrome
// style — a single visible target to drag tabs into). Returns the live gid of an
// existing tracked group, or null when none is alive.
// v0.9.107 (defect D3): UNLABELED groups are no longer usable as fallback, and the
// 'Detached' exit group is never a target — a churn-minted untitled group (or our own
// exit group, if a storage race ever tracked it) must never absorb a re-attached tab.
// Pre-permission unlabeled leftovers are still handled by hapiGroupAdd's adopt path and
// hapiMergeGroups (both exclude 'Detached' now), so nothing regresses there.
async function hapiSharedGid() {
  const tg = hapiTabGroups();
  if (!tg) return null;
  let h = {};
  try { const r = await chrome.storage.local.get(["hapi"]); h = r.hapi || {}; } catch (_) {}
  const gids = Object.keys(h.ourGroups || {});
  for (const gid of gids) {
    let g; try { g = await tg.get(gid); } catch (_) { continue; }   // group gone — skip
    if (!g) continue;
    const title = String(g.title || "").trim();
    if (title === DETACHED_GROUP_TITLE || Number(gid) === Number(h.detachedGid)) continue;   // exit group is never a target
    if (title === HAPI_GROUP_TITLE || title === (await hapiGroupLabel())) return Number(gid);
  }
  // v0.9.14: tracking can be LOST (storage races / config overwrites). Re-adopt any LIVE
  // group that still looks like ours — titled "Hermes" AND blue — so we keep ONE shared
  // group instead of spawning a second one. User groups are never blue+labeled by us, and
  // adoption only affects grouping: attach consent is still the drag itself.
  try {
    const label = await hapiGroupLabel();
    const all = await tg.query({});
    for (const g of all || []) {
      const title = String(g.title || "").trim();
      if (title === DETACHED_GROUP_TITLE || Number(g.id) === Number(h.detachedGid)) continue;
      if ((title === HAPI_GROUP_TITLE || title === label) && String(g.color || "") === "blue") {
        await recordOurGroup(Number(g.id));
        swLog("group: re-adopted live Hermes group gid " + g.id);
        return Number(g.id);
      }
    }
  } catch (_) {}
  return null;
}
// v0.9.13: pre-shared-group attaches each created its OWN single-tab "Hermes" group, so a
// long-lived install accumulates several. Consolidate every live tracked group into one —
// best-effort on boot; failures just leave the old layout in place (harmless).
async function hapiMergeGroups() {
  const tg = hapiTabGroups();
  if (!tg) return;
  // v0.9.14: first re-adopt any live titled+blue group that lost tracking (storage wipe /
  // race), so a wiped ourGroups can't leave us with two "Hermes" groups forever — the
  // consolidation below then folds them into one on this boot.
  try {
    const label = await hapiGroupLabel();
    const all = await tg.query({});
    let hh = {}; try { const r = await chrome.storage.local.get(["hapi"]); hh = r.hapi || {}; } catch (_) {}
    for (const g of all || []) {
      const title = String(g.title || "").trim();
      if (title === DETACHED_GROUP_TITLE || Number(g.id) === Number(hh.detachedGid)) continue;   // D3: the exit group is never consolidated
      if ((title === HAPI_GROUP_TITLE || title === label) && String(g.color || "") === "blue") {
        await recordOurGroup(Number(g.id));
      }
    }
  } catch (_) {}
  let gids = [];
  let h = {};
  try { const r = await chrome.storage.local.get(["hapi"]); h = r.hapi || {}; gids = Object.keys(h.ourGroups || {}); } catch (_) { return; }
  const live = [];
  for (const gid of gids) {
    let g; try { g = await tg.get(gid); } catch (_) { continue; }
    if (!g) continue;
    const title = String(g.title || "").trim();
    if (title === DETACHED_GROUP_TITLE || Number(gid) === Number(h.detachedGid)) continue;   // D3: never fold/move the exit group
    if (title === HAPI_GROUP_TITLE || title === (await hapiGroupLabel()) || !title) {
      live.push({ gid: Number(gid), tabs: Array.isArray(g.tabs) ? g.tabs : [] });
    }
  }
  if (live.length <= 1) return;
  const keep = live[0];
  for (const other of live.slice(1)) {
    // D3: only consolidate members WE ATTACHED — dragging an unattached (user) tab out of
    // its group is not ours to do, and it fed reconcile/churn ghosts on boot.
    const mine = other.tabs.filter((id) => sw.attached[Number(id)]);
    if (!mine.length) continue;
    try {
      await chrome.tabs.group({ groupId: keep.gid, tabIds: mine });   // members move in; emptied group auto-deletes
      swLog("group merge: moved " + mine.length + " tabs gid " + other.gid + " → shared gid " + keep.gid);
    } catch (e) { swLog("group merge FAILED for gid " + other.gid + ": " + String((e && e.message) || e)); }
  }
}
async function hapiGroupAdd(tabId, agentHint) {
  try {
    // D3 (agy hardening): membership filing is only for tabs the SW currently has
    // ATTACHED. A late/un-await caller (boot heal, mirror, stale replay) hitting a tab the
    // human just detached must never move it back into our group — the consent violation
    // direction of the churn race.
    if (!sw.attached[Number(tabId)]) { swLog("group add skipped (tab not attached): " + tabId); return null; }
    const t = await chrome.tabs.get(tabId);
    // v0.9.53: resolve the target FIRST — an already-grouped tab must be checked against where it
    // SHOULD be, so a tab stranded in the wrong group (classic: 'Detached' after a detach) gets MOVED
    // on re-attach instead of staying attached-but-unowned (the v0.7.0-era quiet-skip below).
    const target = await attachTargetAgent(agentHint);
    if (typeof t.groupId === "number" && t.groupId !== -1) {
      // ADOPT unlabeled single-tab groups: leftovers from the pre-"tabGroups"-permission
      // degraded mode (grouped but never labeled). Titled or multi-tab groups are
      // NEVER touched — those may be the user's. Quiet: runs on every SW wake.
      const tg = hapiTabGroups();
      if (tg) {
        try {
          const g = await tg.get(t.groupId);
          const members = (await chrome.tabs.query({})).filter((x) => x.groupId === t.groupId).length;
          let hhAdopt = {}; try { const r = await chrome.storage.local.get(["hapi"]); hhAdopt = r.hapi || {}; } catch (_) {}
          // D3: our 'Detached' exit group is NEVER adopted as ours (churn mints untitled
          // leftovers constantly — pre-fix one could become the shared target).
          const gTitle = String((g && g.title || "")).trim();
          if (gTitle !== DETACHED_GROUP_TITLE && Number(t.groupId) !== Number(hhAdopt.detachedGid) &&
              (!g || !gTitle) && members <= 1) {
            await tg.update(t.groupId, { title: await hapiGroupLabel(), color: "blue" });
            await recordOurGroup(t.groupId);
            swLog("group: adopted unlabeled single-tab group gid " + t.groupId + " for tab " + tabId);
          }
        } catch (_) {}
      }
      // v0.9.53: where SHOULD this tab be? In the wrong group → move it there. No resolvable target
      // (isolated, fail-closed) or no live target group yet → fall through to the create-and-join path below.
      let wantGid = null;
      try {
        const modeNow = await hapiTabMode();
        if (modeNow === "isolated") {
          if (!target) return null;   // fail-closed: never move an already-grouped tab without a known owner
          wantGid = await ensureAgentGroup(target);
        } else {
          wantGid = await hapiSharedGid();   // may be null → fall through to create-and-join below
        }
      } catch (_) {}
      if (wantGid !== null) {
        if (t.groupId === wantGid) return null;   // already where it belongs — quiet skip (`hapi groups` shows state)
        swOurGroups.add(Number(wantGid));   // D3: mirror BEFORE the move — the echo it fires (delivered before the call resolves) must classify our target as ours
        try {
          await chrome.tabs.group({ groupId: wantGid, tabIds: [tabId] });
          await recordOurGroup(wantGid);   // D3: awaited — no un-awaited RMW outlives the txn
          swLog("group: tab " + tabId + " moved gid " + t.groupId + " → " + wantGid + (target ? " (" + target + "'s group)" : " (shared)"));
          return { gid: wantGid };
        } catch (e) {
          swLog("group: move FAILED for tab " + tabId + " (" + String((e && e.message) || e) + ") — stays in gid " + t.groupId);
          return null;
        }
      }
    }
    if ((await hapiTabMode()) === "isolated" && !target) {
      // v0.9.49 fail-closed: isolated mode with no resolvable agent must NOT join the shared
      // group — that made an unowned tab LOOK owned (it sat in the Hermes group while the bridge
      // recorded agent:null). Leave it ungrouped; the panel shows a red "unowned" tag until it's
      // dragged into an agent group or re-attached with an explicit pick.
      swLog("group: isolated mode, no resolvable target for tab " + tabId + " — left UNGROUPED (unowned)");
      return null;
    }
    if ((await hapiTabMode()) === "isolated" && target) {
      const agid = await ensureAgentGroup(target);
      if (agid !== null) {
        try {
          await chrome.tabs.group({ groupId: agid, tabIds: [tabId] });
          swLog("group: tab " + tabId + " → " + target + "'s group (gid " + agid + ")");
          return { gid: agid };
        } catch (e) {
          swLog("group: join " + target + "'s group FAILED (" + String((e && e.message) || e) + ") — creating new");
        }
      }
      const ng = await chrome.tabs.group({ tabIds: [tabId] });
      swOurGroups.add(Number(ng));   // D3: mirror the fresh gid SYNCHRONOUSLY — its onUpdated echo can already be queued
      await recordOurGroup(ng);
      await recordAgentGid(target, ng);   // v0.9.49 + D3: awaited — no un-awaited RMW can outlive the attach
      const tg2 = hapiTabGroups();
      if (tg2) {
        try {
          await tg2.update(ng, { title: await agentLabelFor(target), color: await agentGroupColor(target) });
          swLog("group: created " + target + "'s group (gid " + ng + ")");
        } catch (e3) {
          swLog("group: tab " + tabId + " grouped (gid " + ng + ") but title/color FAILED: " + String((e3 && e3.message) || e3));
        }
      } else {
        swLog("group: tab " + tabId + " grouped (gid " + ng + ") — chrome.tabGroups UNAVAILABLE in SW, no title/color");
      }
      return { gid: ng };
    }
    // v0.9.13: join the SHARED Hermes group when one is alive — one visible group for all
    // attached tabs (and the single target drag-to-attach watches).
    const shared = await hapiSharedGid();
    if (shared !== null) {
      swOurGroups.add(Number(shared));   // D3: mirror BEFORE the join — the echo (emitted before the call resolves) must classify our group as ours
      try {
        await chrome.tabs.group({ groupId: shared, tabIds: [tabId] });
        await recordOurGroup(shared);   // D3: awaited
        swLog("group: tab " + tabId + " → joined shared Hermes group (gid " + shared + ")");
        return { gid: shared };
      } catch (e) {
        swLog("group: join shared FAILED (" + String((e && e.message) || e) + ") — creating new");
      }
    }
    const gid = await chrome.tabs.group({ tabIds: [tabId] });
    swOurGroups.add(Number(gid));   // D3: mirror the fresh gid SYNCHRONOUSLY — its onUpdated echo can already be queued
    await recordOurGroup(gid);
    const tg = hapiTabGroups();
    if (tg) {
      try {
        await tg.update(gid, { title: await hapiGroupLabel(), color: "blue" });
        swLog("group: tab " + tabId + " → labeled blue (gid " + gid + ")");
      } catch (e2) {
        swLog("group: tab " + tabId + " grouped (gid " + gid + ") but title/color FAILED: " + String((e2 && e2.message) || e2));
      }
    } else {
      // Popup may still have the API — it applies the label from r.group.gid.
      swLog("group: tab " + tabId + " grouped (gid " + gid + ") — chrome.tabGroups UNAVAILABLE in SW, no title/color");
    }
    return { gid };
  } catch (e) {
    swLog("group add FAILED for tab " + tabId + ": " + String((e && e.message) || e));
    return null;
  }
}
// v0.9.36: find-or-create the shared 'Detached' group. The gid is remembered in
// hapi.detachedGid so we never spawn duplicate pills even if tabGroups.query misbehaves
// on this build; a remembered gid is re-validated against live state before use.
async function detachedGroupId(tg) {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    let gid = (r.hapi || {}).detachedGid;
    if (typeof gid === "number") {
      try { const g2 = await tg.get(gid); if (g2 && g2.title === DETACHED_GROUP_TITLE) return gid; } catch (_) {}
    }
    const qs = await tg.query({ title: DETACHED_GROUP_TITLE });
    if (qs && qs[0]) {
      try { const c = (await chrome.storage.local.get(["hapi"])).hapi || {}; c.detachedGid = qs[0].id; await chrome.storage.local.set({ hapi: c }); } catch (_) {}
      return qs[0].id;
    }
  } catch (_) {}
  return null;
}
async function hapiGroupRemove(tabId) {
  // D3 (agy hardening): the exit move is for tabs the SW still has attached. A stale /
  // replayed / un-awaited remove must never yank a tab that has since been re-attached
  // (the yank direction of the churn race — the per-tab txn queue orders it, this guard
  // makes ordering mistakes harmless).
  if (sw.attached[Number(tabId)]) { swLog("group remove skipped (tab attached): " + tabId); return; }
  // v0.9.35: every branch reports its outcome to the bridge (bridge-events.log) so a
  // silently-ignored ungroup is provable on the Pi without opening the SW console —
  // same observability pattern as notify_check. v0.9.108: the real chrome.tabs.ungroup
  // leads the chain; the outcome label proves which path actually ran.
  const report = (outcome, detail) => swSend({ t: "group_remove_result", tabId, outcome, detail });
  try {
    const t = await chrome.tabs.get(tabId);
    if (typeof t.groupId !== "number" || t.groupId === -1) { report("not_grouped"); return; }
    const tg = hapiTabGroups();
    if (!tg) { swLog("group: tab " + tabId + " grouped but chrome.tabGroups unavailable — left in group"); report("no_tabgroups_api"); return; }
    let g; try { g = await tg.get(t.groupId); } catch (e) { report("get_failed", String((e && e.message) || e).slice(0, 200)); return; }
    // Ours if the title matches the legacy shared label OR any agent's CURRENT label.
    // v0.9.52: per-agent groups are ours too — before this, detaching from an "Opencode"/"Hapi" group was
    // misclassified as foreign (the v0.9.35 check predates v0.9.47 agent groups) and the tab stayed put.
    let ours = false;
    if (g) {
      const gt = String(g.title || "").trim();
      if (gt === HAPI_GROUP_TITLE || gt === (await hapiGroupLabel())) ours = true;
      else for (const ag of sw.agents) { if ((await agentLabelFor(ag)) === gt) { ours = true; break; } }
    }
    if (!ours) { swLog("group: tab " + tabId + " in foreign group '" + (g && g.title) + "' — left alone"); report("foreign_group", "title=" + (g && g.title)); return; }
    let path, moveErr = null;
    // v0.9.108 (t_3417f79b): chrome.tabs.ungroup(tabIds) is the REAL ungrouping API
    // (Chrome 88+; manifest min_chrome_version 110 => present on every supported build).
    // Detach now ends with the tab genuinely ungrouped (gid -1) — NO 'Detached' exit
    // group on capable builds. The rest of the chain stays as fallback ONLY for
    // older/stripped builds (keeps third-party installs working).
    if (typeof chrome.tabs.ungroup === "function") {
      try {
        await chrome.tabs.ungroup([tabId]); path = "ungroup";
      } catch (e) {
        swLog("group: tabs.ungroup failed for tab " + tabId + ": " + String((e && e.message) || e).slice(0, 160) + " — trying legacy chain");
      }
    }
    if (!path && typeof chrome.tabs.ungroupTab === "function") {
      await chrome.tabs.ungroupTab(tabId); path = "ungroupTab";
    }
    if (!path) {
      // Legacy fallback (v0.9.13). CORRECTED v0.9.108: the old comment here claimed
      // update({tabIds}) "works on standard Chrome" — it NEVER did: tabGroups.update has
      // never had a tabIds property (the "Unexpected property" rejection is Chrome being
      // correct; the v0.9.35 diagnosis blamed the build for a phantom-API call).
      const remaining = (Array.isArray(g.tabs) ? g.tabs : []).filter((x) => x !== tabId);
      try {
        await tg.update(t.groupId, { tabIds: remaining }); path = "fallback_update";
      } catch (e) {
        // v0.9.36: last resort for builds that reject EVERYTHING above — move the tab into
        // the shared 'Detached' group (legacy installs only now; on capable builds the
        // ungroup branch above already returned a real ungroup).
        moveErr = String((e && e.message) || e);
        swLog("group: update.tabIds rejected for tab " + tabId + ": " + moveErr.slice(0, 160));
        const dgId = await detachedGroupId(tg);
        if (dgId != null) {
          await chrome.tabs.group({ groupId: dgId, tabIds: [tabId] }); path = "detached_group";
        } else {
          const newGid = await chrome.tabs.group({ tabIds: [tabId] });   // creates a group holding the tab
          try { await tg.update(newGid, { title: DETACHED_GROUP_TITLE }); } catch (_) {}
          try { const c = (await chrome.storage.local.get(["hapi"])).hapi || {}; c.detachedGid = newGid; await chrome.storage.local.set({ hapi: c }); } catch (_) {}
          path = "detached_group_created";
        }
      }
    }
    // v0.9.35: VERIFY the effect — re-read ground truth instead of trusting the call.
    let after = null; try { after = await tg.get(t.groupId); } catch (_) {}   // group gone => success
    const stillInOriginal = !!(after && Array.isArray(after.tabs) && after.tabs.includes(tabId));
    if (stillInOriginal) {
      swLog("group: tab " + tabId + " STILL in original group after " + path);
      report(path.startsWith("detached_group") ? "detached_move_failed" : (path === "ungroup" ? "ungroup_no_effect" : path === "fallback_update" ? "fallback_no_effect" : "ungrouptab_no_effect"), moveErr ? ("update rejected: " + moveErr.slice(0, 120)) : ("still member of gid " + t.groupId));
    } else if (path.startsWith("detached_group")) {
      let dt = null; try { const tt = await chrome.tabs.get(tabId); if (typeof tt.groupId === "number" && tt.groupId !== -1) dt = await tg.get(tt.groupId); } catch (_) {}
      swLog("group: tab " + tabId + " moved to '" + ((dt && dt.title) || "?") + "'");
      report("ok_detached_group", "moved to '" + ((dt && dt.title) || "?") + "' gid=" + (dt ? dt.id : "?"));
    } else {
      swLog("group: tab " + tabId + " ungrouped from 'Hapi Agent' (" + path + ")");
      report(path === "ungroup" ? "ok_ungroup_api" : (path === "fallback_update" ? "ok_fallback" : "ok_ungrouptab"), after ? "gid alive, tab out" : "group deleted");
    }
  } catch (e) {
    swLog("group remove FAILED for tab " + tabId + ": " + String((e && e.message) || e));
    report("error", String((e && e.message) || e).slice(0, 200));
  }
}
// Extension-level op (no tab needed): fires a Chrome toast so the agent can
// ping "task done / needs your input" while you're in another app.
async function hapiNotify(args) {
  const title = String(args.title || "Hapi Agent").slice(0, 60);
  const message = String(args.message || "").slice(0, 300);
  const type = ["info", "warning", "error"].includes(args.type) ? args.type : "info";
  const id = await chrome.notifications.create(args.id || "", {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title, message,
    priority: type === "error" ? 2 : (type === "warning" ? 1 : 0),
  });
  return { ok: true, notificationId: id };
}
// Extension-level op (no tab needed): report each attached tab's group state +
// recent SW log. The CLI `status` is answered by the BRIDGE from its own
// registry — this is how the agent reaches EXTENSION-side truth (grouping, logs).
async function hapiGroupState() {
  const tg = hapiTabGroups();
  const out = [];
  for (const [id] of Object.entries(sw.attached)) {
    try {
      const t = await chrome.tabs.get(Number(id));
      if (typeof t.groupId === "number" && t.groupId !== -1) {
        let title, color;
        if (tg) { try { const g = await tg.get(t.groupId); title = g.title; color = g.color; } catch (_) {} }
        out.push({ tabId: Number(id), groupId: t.groupId, groupTitle: title || null, groupColor: color || null });
      } else {
        // rawGroupId exposes undefined vs -1 — the v0.7.0 silent-no-op suspect.
        out.push({ tabId: Number(id), grouped: false, rawGroupId: (t.groupId === undefined) ? "undefined" : t.groupId });
      }
    } catch (e) { out.push({ tabId: Number(id), error: String((e && e.message) || e) }); }
  }
  return { groups: out, api: { tabs: typeof chrome.tabs !== "undefined", tabGroups: !!tg }, log: sw.log.slice(-15) };
}
// Window-focus awareness (higgsfield bug 2026-10-09): for each attached tab,
// report whether its window has OS focus and whether it's the active tab. An
// unfocused window is exactly when CDP mouse clicks fail to move DOM focus —
// surfacing this lets the agent ask the user to click once instead of burning
// retries on guaranteed no-ops. Best-effort: any API failure yields nulls.
async function windowFocusInfo(attached) {
  const out = [];
  try {
    for (const a of attached || []) {
      let winFocused = null, tabActive = null;
      try {
        const tab = await chrome.tabs.get(a.tabId);
        if (tab.windowId != null) {
          const win = await chrome.windows.get(tab.windowId);
          winFocused = !!win.focused;
          tabActive = tab.active === true;
        }
      } catch (_) {}
      out.push({ tabId: a.tabId, window_focused: winFocused, tab_active: tabActive });
    }
  } catch (_) {}
  return out;
}
async function resolveSetConfig(cfg) {
  if (HAS_OFFSCREEN) {
    await ensureOffscreen();
    const r = await sendToOffscreen("setConfig", cfg);
    if (!r.ok) throw new Error(r.error);
  } else {
    sw.url = cfg.url || ""; sw.token = cfg.token || "";
    // v0.9.14: read-modify-write — a full overwrite here used to WIPE hapi.attached +
    // hapi.ourGroups on every popup Connect (2026-10-20: group tracking lost → open_tab
    // spawned a SECOND "Hermes" group instead of joining the shared one).
    const r = await chrome.storage.local.get(["hapi"]);
    const h = Object.assign({}, r.hapi || {}, { url: sw.url, token: sw.token });
    await chrome.storage.local.set({ hapi: h });
    swConnect();
  }
}

// ============================================================ CDP drive layer
// Drive attached tabs via chrome.debugger (Chrome DevTools Protocol) — the
// same mechanism Claude in Chrome uses. Unlike synthetic DOM events, CDP
// Input.* produces GENUINELY TRUSTED events (isTrusted: true) that
// React/CSP-strict apps (Canva, YouTube) actually accept, and Runtime.evaluate
// is CSP-proof. Attaching shows Chrome's "started debugging this browser"
// bar on the tab — we attach per-action and detach immediately after.
const cdpAttached = new Set();
// v0.9.63 T1: NAMED holds per tab live in holds.js ("net" = persistent netlog arm, "op_<seq>" =
// one in-flight cdp() session (UNIQUE token per call since v0.9.64 A), "ev_<handle>" = in-flight
// async eval). Each owner releases only its own reason — the old raw integer refcount let
// netDisarm steal an eval's hold and vice versa.
// While ANY hold is live, cdpDrop() must NOT detach even though a per-op session has ended.
function cdpHeldActive(tabId) { return holdAny(tabId); }   // compat wrapper — the cdpDrop guard keeps working unchanged
function dbg(tabId) { return { tabId }; }
// Attach with a hard deadline: after an SW restart, Chrome can hang on
// re-attaching a tab whose old debugger session hasn't fully cleaned up.
// Without this cap the op waits forever and only hapi_cli's 45s timeout stops
// it — the silent "bridge unresponsive" the user hit on 2026-10-19.
function cdpAttachBounded(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("attach timed out after 10s")), 10000);
    chrome.debugger.attach(dbg(tabId), "1.1")
      .then(() => { clearTimeout(timer); resolve(); })
      .catch((e) => { clearTimeout(timer); reject(e); });
  });
}
// v0.9.64 B: per-tab in-flight dedupe — boot()'s un-awaited hapiGroupAdd/netArm re-arm loops can
// fire two cdpEnsure calls for one tab; both used to see !cdpAttached and double-attach, and the
// loser's error path detached the winner's session before retrying. A second concurrent caller now
// awaits the first attach's promise instead of racing it (same success/failure outcome). Wrapper
// only — cdpAttachBounded below is untouched and its error semantics are unchanged.
const cdpAttachInFlight = new Map();   // tabId -> in-flight attach promise
async function cdpEnsure(tabId) {
  const inflight = cdpAttachInFlight.get(tabId);
  if (inflight) return inflight;   // a concurrent caller is already attaching this tab — await its outcome
  const p = cdpEnsureInner(tabId).finally(() => cdpAttachInFlight.delete(tabId));
  cdpAttachInFlight.set(tabId, p);
  return p;
}
async function cdpEnsureInner(tabId) {
  if (cdpAttached.has(tabId)) return;
  const doAttach = async () => {
    await cdpAttachBounded(tabId);
    cdpAttached.add(tabId);
    // Enable the domains we buffer events from (best-effort — some may be
    // unavailable on older Chrome; ignore failures).
    // v0.9.103: Page.enable added — without it CDP never emits Page.frameNavigated,
    // so the navigation cleanup below was dead code (banner hold leaked after navigate).
    for (const m of ["Runtime.enable", "Network.enable", "Log.enable", "Page.enable"]) {
      try { await cdpSend(tabId, m, {}); } catch (_) {}
    }
  };
  try {
    await doAttach();
  } catch (e) {
    // v0.9.64 B: removed the old branch that marked us attached whenever Chrome's refusal message
    // mentioned another debugger or an already-attached session ("user DevTools owns it"). That was
    // wrong: Chrome REFUSED our attach, so marking cdpAttached hid the refusal — netArm's rollback
    // never ran (it only rolls back when attach throws), leaving a stale entry + "net" hold that
    // could wedge the tab permanently once DevTools closed. A DevTools-owned tab must fail loudly:
    // fall through to zombie recovery below and surface the actionable error if it fails too.
    // Zombie session after SW restart: detach and retry once, then surface an
    // actionable error instead of hanging the whole op.
    try { await chrome.debugger.detach(dbg(tabId)); } catch (_) {}
    try { await doAttach(); }
    catch (e2) { throw new Error("cdp attach failed after retry: " + String((e2 && e2.message) || e2) + " — refresh the tab or re-attach from the popup"); }
  }
}
async function cdpDrop(tabId) {
  if (!cdpAttached.has(tabId)) return;
  if (cdpHeldActive(tabId)) return;   // v0.9.62: netlog/async-eval holds the session — leave attached
  cdpAttached.delete(tabId);
  holdMarkDetaching(tabId);   // v0.9.64 B: mark BEFORE the detach IPC — onDetach must ignore our own event (a delayed self-event could otherwise wipe a NEWER op's holds)
  try { await chrome.debugger.detach(dbg(tabId)); } catch (_) {}
  finally { holdClearDetaching(tabId); }   // clear even if the detach threw — never leave a stale mark
}
// ---- v0.9.62 netlog arming (Feature 1) ------------------------------------------
// Arm = persistent debugger attach on this tab so Network events stream into swNet
// CONTINUOUSLY — including between ops, which is the window `logs` never saw. The
// yellow "started debugging" bar stays up while armed; that's the price of capture.
// Armed state persists in chrome.storage.local and is re-armed on SW boot.
async function netArm(tabId) {
  await assertAttached(tabId);
  holdAdd(tabId, "net");   // v0.9.63 T1: named reason — idempotent if already armed (no double count)
  try {
    await cdpEnsure(tabId);
  } catch (e) {
    holdDel(tabId, "net");   // v0.9.63 T1: roll back the hold when attach fails — was a permanent leak
    throw e;
  }
  try { const r = await chrome.storage.local.get(["hapi"]); const h = r.hapi || {}; h.netArmed = h.netArmed || {}; h.netArmed[String(tabId)] = true; await chrome.storage.local.set({ hapi: h }); } catch (_) {}
  swLog("netlog armed tab " + tabId);
}
async function netDisarm(tabId) {
  const last = holdDel(tabId, "net");   // v0.9.63 T1: release ONLY the netlog reason — eval/op holds survive
  try { const r = await chrome.storage.local.get(["hapi"]); const h = r.hapi || {}; if (h.netArmed && h.netArmed[String(tabId)]) { delete h.netArmed[String(tabId)]; await chrome.storage.local.set({ hapi: h }); } } catch (_) {}
  if (last) await cdpDrop(tabId);   // detaches only when no other holds remain (cdpDrop re-checks)
  swLog("netlog disarmed tab " + tabId);
}
// ---- per-tab event ring buffers (console / network / navigation) ----
// While the debugger is attached for an op, CDP events stream in. We keep a
// small ring buffer per tab so `logs` can return what happened since attach —
// console errors + failed requests are the highest-signal debug data.
const dbgEvents = new Map();   // tabId -> {console:[], net:[], nav:[]}
// ---- v0.9.62 persistent network journal (`hapi netlog`) -------------------------
// Per-tab ring buffer of every request seen while we own the debugger — unlike
// dbgEvents above it keeps TIMING + failure info, survives page reloads (the SW
// outlives tabs), and is readable via `netlog` even when no op is running. Armed
// tabs (live "net" hold) capture continuously; un-armed tabs only during ops —
// which is exactly the blind spot that cost ~10 min of JS-chunk scanning on Etsy.
const NET_CAP = 500, NET_PENDING_CAP = 200;
const swNet = new Map();        // tabId -> [entries] (ring buffer)
const swNetPending = new Map(); // tabId -> Map(requestId -> entry)
function netBuf(tabId) { let b = swNet.get(tabId); if (!b) { b = []; swNet.set(tabId, b); } return b; }
function netPending(tabId) { let m = swNetPending.get(tabId); if (!m) { m = new Map(); swNetPending.set(tabId, m); } return m; }
function dbgBuf(tabId) {
  let b = dbgEvents.get(tabId);
  if (!b) { b = { console: [], net: [], nav: [] }; dbgEvents.set(tabId, b); }
  return b;
}
const MAX_CONSOLE = 60, MAX_NET = 80, MAX_NAV = 12;
function pushCap(arr, item, max) { arr.push(item); if (arr.length > max) arr.shift(); }
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId || !cdpAttached.has(tabId)) return;   // only buffer while we own the debugger
  const b = dbgBuf(tabId);
  try {
    if (method === "Runtime.consoleAPICalled") {
      pushCap(b.console, {
        level: params.type || "log",
        text: (params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.unserializableValue || "")).join(" ").slice(0, 500),
      }, MAX_CONSOLE);
    } else if (method === "Log.entryAdded") {
      const e = params.entry || {};
      pushCap(b.console, { level: e.level || "log", text: String(e.text || "").slice(0, 500) }, MAX_CONSOLE);
    } else if (method === "Network.requestWillBeSent") {
      const r = params.request || {};
      // v0.9.64 C Bug 5: redirect hops re-fire requestWillBeSent with the SAME requestId — mark the superseded hop
      // terminal so it keeps its own status instead of being overwritten by the final hop's responseReceived below.
      // v0.9.65 C Bug 3: findLast — a chain of 3+ hops must finalize the LATEST hop, not the first row with this id.
      const prevRow = b.net.findLast((n) => n.id === params.requestId);
      if (prevRow && (params.redirectResponse || prevRow.url !== String(r.url || "").slice(0, 300))) {
        prevRow.redirected = true;
        // v0.9.65 C Bug 3: CDP fires NO responseReceived for a 3xx hop — its status arrives here on the NEXT
        // requestWillBeSent's redirectResponse. Copy it onto the superseded row (pushed with status:null).
        if (params.redirectResponse && prevRow.status == null) {
          prevRow.status = params.redirectResponse.status;
          if (params.redirectResponse.mimeType != null) prevRow.mimeType = params.redirectResponse.mimeType;
        }
      }
      b.net.push({ id: params.requestId, method: r.method || "GET", url: String(r.url || "").slice(0, 300), status: null });
      if (b.net.length > MAX_NET) b.net.shift();
    } else if (method === "Network.responseReceived") {
      // v0.9.64 C Bug 5: prefer the live (non-redirected) hop — a redirect chain reuses one requestId, so the first row is usually the superseded one.
      const hit = b.net.find((n) => n.id === params.requestId && !n.redirected) || b.net.find((n) => n.id === params.requestId);
      const resp = params.response || {};
      if (hit) { hit.status = resp.status; hit.mimeType = resp.mimeType; }
      else pushCap(b.net, { id: params.requestId, url: String(resp.url || "").slice(0, 300), status: resp.status }, MAX_NET);
    } else if (method === "Page.frameNavigated") {
      const f = params.frame || {};
      pushCap(b.nav, { url: String(f.url || "").slice(0, 300) }, MAX_NAV);
      // v0.9.98 F1: a real (main-frame) navigation destroys the injected banner — release the
      // banner hold so the debugger doesn't stay attached forever with a dead Take over, and a
      // user takeover cannot survive the UI it was shown in.
      if (!f.parentId) handleTabNavigated(tabId);
    } else if (method === "Runtime.bindingCalled") {
      // v0.9.98 F1: the Take over / Resume button channel (banner.js calls
      // window.__hapiTakeover(JSON {a}) — see handleTakeoverAction for the contract).
      // The banner hold keeps the debugger attached, so this arrives while idle too.
      if (params.name === TAKEOVER_BINDING) {
        let act = {};
        try { act = JSON.parse(String(params.payload || "{}")); } catch (_) {}
        const a = String(act.a || "");
        if (a === "pause" || a === "resume" || a === "hide") {
          handleTakeoverAction(tabId, a, String(act.n || "")).catch((e) => swLog("takeover action failed on tab " + tabId + ": " + String((e && e.message) || e)));
        }
      }
    }
    // v0.9.62: persistent net journal — same events as above but with timing + failures,
    // keyed by requestId so a request's lifecycle (sent → status → finished/failed) merges.
    if (method === "Network.requestWillBeSent") {
      const rq = params.request || {};
      // v0.9.64 C Bug 5: redirect hops re-fire requestWillBeSent with the SAME requestId — finalize the superseded hop so it
      // doesn't sit status:null forever ("…" in the panel feed), then start a fresh entry for the new hop (same key).
      const prev = netPending(tabId).get(params.requestId);
      if (prev && (params.redirectResponse || prev.url !== String(rq.url || "").slice(0, 300))) {
        // v0.9.65 C Bug 3: terminal marker — the hop's status is filled from redirectResponse below when it had none
        // (CDP fires NO responseReceived for a 3xx hop; its status arrives on this NEXT requestWillBeSent).
        prev.redirected = true;
        if (params.redirectResponse && prev.status == null) {
          prev.status = params.redirectResponse.status;   // copy so the row doesn't sit "…" forever in the panel feed
          const rmt = params.redirectResponse.mimeType || "";
          if (rmt) prev.mime = String(rmt).slice(0, 60);
        }
        prev.dur_ms = Math.max(0, Date.now() - prev.ts);   // close out — no loadingFinished will come for this hop
      }
      const e = { ts: Date.now(), type: params.type || null, method: rq.method || "GET", url: String(rq.url || "").slice(0, 300), status: null };
      pushCap(netBuf(tabId), e, NET_CAP);
      const p = netPending(tabId);
      if (p.size >= NET_PENDING_CAP) { const first = p.keys().next().value; if (first !== undefined) p.delete(first); }
      p.set(params.requestId, e);
    } else if (method === "Network.responseReceived") {
      const hit2 = netPending(tabId).get(params.requestId);
      if (hit2) { hit2.status = (params.response || {}).status; const mt = ((params.response || {}).mimeType || ""); if (mt) hit2.mime = String(mt).slice(0, 60); }
    } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
      const fin = netPending(tabId).get(params.requestId);
      if (fin) { fin.dur_ms = Math.max(0, Date.now() - fin.ts); if (method === "Network.loadingFailed") { fin.failed = true; fin.errorText = String(params.errorText || "").slice(0, 120); } netPending(tabId).delete(params.requestId); }
    }
  } catch (_) {}
});
// v0.9.63 T1: EXTERNAL debugger detach — Chrome detaches behind our back when the user clicks
// Cancel on the "started debugging" banner, opens DevTools on the tab, or the renderer crashes.
// Without this handler cdpAttached + holds stay stale forever and every later op fails with
// "Debugger is not attached". Our own intentional detach (cdpDrop / cancelAsyncEval) already
// removed the tab from cdpAttached AND released its holds, so it falls through as a no-op below.
chrome.debugger.onDetach.addListener((source, reason) => {
  try {
    const tabId = source && source.tabId;
    if (typeof tabId !== "number") return;
    // v0.9.64 B: FIRST check — our own in-flight detach (cdpDrop marked it before the IPC). A delayed
    // self-event must be ignored, never clearing holds or settling evals: a NEWER op may have started
    // since we issued the detach and its live "op_…"/"ev_…" holds would otherwise be wiped → every later
    // command on that tab fails with "Debugger is not attached".
    if (holdIsDetaching(tabId)) { holdClearDetaching(tabId); swLog("onDetach ignored — self-detach in flight on tab " + tabId); return; }
    if (!cdpAttached.has(tabId) && !holdAny(tabId)) return;   // nothing tracked — our own detach or a foreign session
    cdpAttached.delete(tabId);
    const reasons = holdReasons(tabId);   // capture FIRST — the clear below destroys them
    holdClear(tabId);
    // Settle every in-flight async eval on this tab so `eval-status` reports the truth instead of
    // hanging to timeout. The pending Runtime.evaluate rejects too, but its .catch/.finally are
    // guarded (status !== "running" / idempotent holdDel) so they can't overwrite or double-detach.
    for (const rsn of reasons) {
      if (!rsn.startsWith("ev_")) continue;
      // v0.9.65 B: reason is now ev_<handle>#<n> — strip the prefix AND the per-run suffix
      const rec = swAsyncEvals.get(rsn.slice(3).split("#")[0]);   // → bare handle for the map lookup
      // v0.9.64 A: require tabId match — never settle another tab's record (pre-v0.9.64 named handles
      // carried no tabId, so a same-named stale record from a different tab could be settled here).
      // v0.9.66 B3: settle "starting" too — a reserved-but-not-yet-attached record must not survive an
      // external detach as a zombie until the attach timeout.
      if (rec && rec.tabId === tabId && (rec.status === "running" || rec.status === "starting")) { rec.status = "error"; rec.error = "detached: " + String(reason); }
    }
    // v0.9.98 F1: debugger died → the takeover binding died with it.
    // v0.9.103 security review: the USER PAUSE SURVIVES an external detach. Clearing it
    // here meant opening DevTools (or hitting Cancel) silently handed the tab back to the
    // agent — an un-pause never consented to. Enforcement is in-memory/storage (ops stay
    // refused), and the paused pill is re-rendered whenever the tab is re-attached
    // (swAttach), so Resume is never permanently stranded. Only tab close clears it.
    bindingAdded.delete(tabId);
    if (reason === "canceled_by_user") {
      // The user dismissed our persistent debugging banner — netlog arming on this tab is dead;
      // clear the persisted flag so boot() stops re-arming a tab the user explicitly rejected.
      swLog("debugger detached on tab " + tabId + " by user (Cancel) — netlog disarmed, holds cleared");
      (async () => {
        try { const r = await chrome.storage.local.get(["hapi"]); const h = r.hapi || {}; if (h.netArmed && h.netArmed[String(tabId)]) { delete h.netArmed[String(tabId)]; await chrome.storage.local.set({ hapi: h }); } } catch (_) {}
      })();
    } else {
      swLog("debugger detached on tab " + tabId + " (" + String(reason) + ") — holds cleared");
    }
  } catch (_) {}   // never throw out of the listener
});
function cdpSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(dbg(tabId), method, params || {}, (res) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(method + ": " + err.message));
      else resolve(res);
    });
  });
}
// Run a CDP command with a guaranteed attach->cmd->detach lifecycle.
// v0.9.63 T1: the WHOLE call holds an op reason — concurrent ops on one tab can no longer
// detach each other mid-flight, and an eval settling (or netDisarm) can't kill this op.
// v0.9.64 A: each call mints a UNIQUE token (op_<seq>) instead of the old shared constant —
// holds.js dedupes reasons in a Set, so two overlapping cdp() calls collapsed to ONE entry and
// the first finisher's holdDel returned true (1→0) while the second op was still mid-flight →
// detach under a live op ("Debugger is not attached"). Now each call releases exactly its own
// token; only the release that truly empties the set detaches.
// When our release is what empties the set (holdDel → true), we detach immediately:
// that IS the per-op attach→cmd→detach lifecycle, now reason-safe AND token-unique.
let opSeq = 0;   // v0.9.64 A: module-scope counter — unique op-hold tokens per cdp() call (next to the other SW state)
async function cdp(tabId, fn, cdpOpts) {
  const reason = "op_" + (++opSeq);   // first hold on an idle tab → cdpEnsure attaches below; each call owns its own token
  holdAdd(tabId, reason);
  try {
    await cdpEnsure(tabId);
    // v0.9.95 wedge self-heal: when the session provably died BEFORE the command ran
    // ("Debugger is not attached" — see swheal.js), re-attach once and retry, instead of
    // cascading failures on that tab until the user re-attaches by hand. Ambiguous deaths
    // ("Detached while handling command") are NOT retried — the input may have landed.
    // v0.9.106 C6: cdpOpts.noReplay (typing verbs — type/type_in/type_focused/form_fill):
    // the fn here is the WHOLE per-character loop, so a heal that re-runs fn re-types from
    // char 0 — the prefix chars already landed become DUPLICATED text. Refusing the replay
    // and surfacing the death is strictly more honest than a silent double-type; the next
    // op on this tab attaches fresh anyway (cdpEnsure above).
    return await runWithHeal(fn,
      async () => { try { await cdpDrop(tabId); } catch (_) {} cdpAttached.delete(tabId); await cdpEnsure(tabId); },
      (cdpOpts && cdpOpts.noReplay) ? (() => false) : isTransportDeath,
      (m) => swLog("cdp retry-once (session died mid-op on tab " + tabId + "): " + m));
  } finally {
    const last = holdDel(tabId, reason);   // release EXACTLY this call's token — never the shared constant
    if (last) await cdpDrop(tabId);   // no holds left → immediate detach at true 1→0
  }
}
// ---- v0.9.62 async eval handles (Feature 2) -------------------------------------
// Fire a long-running page script WITHOUT blocking the op round-trip: Runtime.evaluate
// with awaitPromise stays open until the promise settles; we hold the debugger session
// for its lifetime and record the outcome under a handle. `eval-status` / `eval-cancel`
// (ext-level ops — the handle carries its own tabId) read/control it from any CLI call.
// In-memory: an SW restart loses in-flight handles (the page script keeps running but
// its result is unreachable). JS itself cannot be interrupted — cooperative cancel only.
// v0.9.63 T1 contract: the handle is minted BEFORE the script runs, so a loop names its OWN cancel key
// (no random suffix to guess). Use the LEXICAL form — `__hapi_self` without `window.`:
//   while (true) { if (window.__hapi_cancel[__hapi_self]) break; … }
// v0.9.64 A / v0.9.65 A: the wrapper binds __hapi_self LEXICALLY per eval, so concurrent evals on one tab
// no longer clobber each other's cancel key through the shared global (window.__hapi_self is still set for
// back-compat but may reflect the most recently started eval — never poll it; a second eval can clobber it).
// v0.9.66 B: the CANCEL-FLAG key is per RUN, not per handle — rec.runKey = "<handle>#<evRunSeq>". A cancelled
// run's orphaned loop keeps polling ITS OWN key after its record settles, so reusing the same --name can no
// longer un-cancel it (the old per-handle key let a fresh seed `= false` land under the still-running orphan).
// The wrapper deletes its own key when it settles; cancelAsyncEval writes true to rec.runKey. runKey is
// internal only — the CLI-facing handle stays "ev_<tabId>_<name>" everywhere.
const swAsyncEvals = new Map();   // handle -> {tabId, status, startedAt, js_head, runKey, holdReason, cdpPending, cancelled?, result?, error?}
// v0.9.64 A: seeded from Date.now() % 1e9 so an SW restart can't re-mint handles already used in a
// previous lifetime (the old per-SW-lifetime counter reset to 0). Still deterministic — no random
// suffix; the tabId prefix + duplicate guard below are the remaining safety net for collisions.
let asyncEvalSeq = Date.now() % 1e9;   // monotonic within a SW lifetime, restart-safe seed
// v0.9.65 B: per-run hold-reason counter — each startAsyncEval mints "ev_<handle>#<n>" so an old run's
// late .finally can never release a newer run's hold (the handle is reusable once the record settles).
// v0.9.67 B M3: seeded like asyncEvalSeq above — restart-safe, so an SW restart can't re-mint a runKey that a
// still-running orphan from the previous lifetime is polling (its stale `true` flag would then be reset by a fresh seed).
let evRunSeq = Date.now() % 1e9;
const ASYNC_EVAL_CAP_RUNNING = 16, ASYNC_EVAL_KEEP_SETTLED = 50;
// v0.9.67 B: hard cap on Runtime.compileScript parse probes per eval — three bounded stages (expression candidates
// ≤3 + classic-script probe + TLA verification), each short-circuiting on first success → worst case 5 individual
// calls, typically 1–2. A cdpSend error or budget exhaustion stops the remaining probes and falls back to today's
// behaviour with only what was verified (isExpr=false, no opts beyond that) — probes never throw out of startAsyncEval.
const EVAL_PROBE_BUDGET = 5;
function asyncEvalPrune() {
  // v0.9.65 B: "starting" is NOT settled — a reserved-but-not-yet-attached record must never be pruned.
  // v0.9.66 B2: a SETTLED record whose CDP call is still pending (cdpPending) is the name-reuse guard —
  // pruning it would let a new run seed under an orphaned loop that still polls the old cancel key. The
  // predicate lives in evalwrap.js (isPrunableEvalRec, pure + exported) so tests_holds.js can pin it.
  const settled = [...swAsyncEvals.values()].filter(isPrunableEvalRec);
  if (settled.length > ASYNC_EVAL_KEEP_SETTLED) {
    settled.sort((a, b) => a.startedAt - b.startedAt);
    for (const r of settled.slice(0, settled.length - ASYNC_EVAL_KEEP_SETTLED)) swAsyncEvals.delete(r.handle);
  }
}
// v0.9.67 B M2: single char-walk over a JS source string — records the indices of `;` in real CODE (semis) and where
// the last real code character ends (codeEnd, so trailing comments can be stripped without touching a `//` inside a
// string literal). Comments ('//' to EOL, '/* … */') are skipped entirely; strings (' " `) are scanned opaquely with
// backslash-escape handling. Returns null on anything unbalanced (unterminated string/comment/template): the caller
// then SKIPS the TLA rewrite — "if in doubt, skip". Regexes can't do this safely: a `;` or `//` inside a literal
// would mis-split/mis-strip. The compileScript verification after the rewrite is the backstop anyway — any residual
// ambiguity simply fails to parse and tlaBody stays undefined (plain IIFE fallback).
function scanJsCode(src) {
  const semis = [];
  let i = 0, n = src.length, codeEnd = -1;
  while (i < n) {
    const c = src[i];
    const d = i + 1 < n ? src[i + 1] : "";
    if (c === "/" && d === "/") { while (i < n && src[i] !== "\n") i++; continue; }   // line comment — no code, no semis
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      if (i >= n) return null;   // unterminated block comment — unbalanced
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      while (i < n && src[i] !== q && src[i] !== "\n") { if (src[i] === "\\") i++; i++; }
      if (i >= n || src[i] !== q) return null;   // unterminated string — unbalanced
      codeEnd = i + 1;
      i++;   // consume the closing quote — re-reading it would restart a phantom second string
      continue;
    }
    if (c === "`") {
      i++;
      while (i < n && src[i] !== "`") { if (src[i] === "\\") i++; i++; }
      if (i >= n) return null;   // unterminated template — unbalanced
      codeEnd = i + 1;
      i++;   // consume the closing backtick (same re-read trap as strings above)
      continue;
    }
    if (c === ";") semis.push(i);
    if (!/\s/.test(c)) codeEnd = i + 1;   // whitespace doesn't extend the real-code span — a comment/whitespace-only tail must read as "no code"
    i++;
  }
  return { semis, codeEnd };
}

// v0.9.67 B M2: rewrite the LAST statement of a body that does NOT parse as a classic script (top-level await/return)
// into `return (…)`, for buildEvalWrapper's fallback position. Returns the inner body text WITHOUT the async wrapper —
// exactly what evalwrap.js embeds in `(async () => { … })()` — or null when anything is ambiguous: unbalanced source,
// no expression statement after any code semi, a comment-only tail, or a declaration (not an expression statement).
// The caller still verifies the result with one more compileScript before trusting it.
function tlaReturnBody(body) {
  const b = String(body);
  if (!b.trim()) return null;
  const s = scanJsCode(b);
  if (!s) return null;   // unbalanced — skip ("if in doubt, skip")
  let head = "", lastRaw;
  if (s.semis.length === 0) {
    lastRaw = b.trim();   // single-statement body — the whole thing is the last statement
  } else {
    let idx = -1;
    for (let k = s.semis.length - 1; k >= 0; k--) {   // walk backwards: split at a semi after which real code still follows
      const ts = scanJsCode(b.slice(s.semis[k] + 1));
      if (ts && ts.codeEnd > 0) { idx = k; break; }   // trailing `;`/comment-only tails are skipped this way
    }
    if (idx < 0) return null;   // only statements, no expression statement to return — plain IIFE is the honest answer
    head = b.slice(0, s.semis[idx] + 1);
    lastRaw = b.slice(s.semis[idx] + 1).trim();
  }
  const ls = scanJsCode(lastRaw);   // string-aware trailing-comment strip (a `//` inside a URL literal is NOT a comment)
  if (!ls) return null;
  let last = lastRaw.slice(0, Math.max(ls.codeEnd, 0)).replace(/;+\s*$/, "").trim();
  if (!last) return null;   // the "statement" was only comments/whitespace — nothing to return
  if (/^(async\s+)?(function|class)\b/.test(last)) return null;   // a declaration is not an expression statement
  return (head ? head + "\n" : "") + "return (" + last + ");";
}

async function startAsyncEval(tabId, js, name) {
  if (!js || !String(js).trim()) throw new Error("eval --async needs a non-empty script");
  // v0.9.66 B3: count "starting" too — a reserved-but-not-yet-attached record occupies the same attach/parse
  // window, so counting only "running" let concurrent starts exceed ASYNC_EVAL_CAP_RUNNING.
  const running = [...swAsyncEvals.values()].filter((r) => r.status === "running" || r.status === "starting").length;
  if (running >= ASYNC_EVAL_CAP_RUNNING) throw new Error("too many in-flight async evals (" + running + ") — wait for one to settle or cancel it first");
  const nm = String(name || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  // v0.9.63 T1: mint the handle BEFORE the script runs (cooperative cancel contract) — no random
  // suffix: the page can name it. v0.9.64 A: tabId is ALWAYS in the handle ("ev_<tabId>_<name|seq>")
  // so named handles are unique per tab — --name probe1 on two tabs no longer collides on one key,
  // and onDetach/cancel can never settle or release another tab's record.
  asyncEvalSeq += 1;
  const handle = "ev_" + Number(tabId) + "_" + (nm || String(asyncEvalSeq));
  // v0.9.64 A / v0.9.65 B: duplicate guard — refuse unless the existing record is SETTLED
  // (done/error/cancelled) AND its CDP call has settled (!cdpPending). "starting" and "running" both
  // block, as does a cancelled/error record whose Runtime.evaluate is still pending (a wedged page keeps
  // the name blocked until it settles — eval-cancel remains the way out; v0.9.66 B4: cancel force-clears
  // cdpPending after its bounded wait, so even a never-settling call frees the name).
  const existing = swAsyncEvals.get(handle);
  if (existing) {
    const settled = existing.status === "done" || existing.status === "error" || existing.status === "cancelled";
    if (!settled || existing.cdpPending) {
      throw new Error(`async eval ${handle} is already running — pass a different --name, or wait/cancel it first` + (settled && existing.cdpPending ? " (still settling)" : ""));
    }
  }
  // v0.9.65 B: reserve the record SYNCHRONOUSLY before any await — two concurrent `eval --async --name x`
  // calls on an unattached tab can no longer both pass the guard, both attach, and overwrite each other's
  // record (the loser's .finally would then release the winner's hold). The per-run reason "ev_<handle>#<n>"
  // also means a settling old run can never delete this run's hold.
  evRunSeq += 1;
  // v0.9.66 B1: runKey = "<handle>#<n>" — the per-run CANCEL-FLAG key (bound lexically by buildEvalWrapper).
  // holdReason is "ev_" + runKey, so onDetach's rsn.slice(3).split("#")[0] still recovers the bare handle.
  const rec = { tabId: Number(tabId), handle, status: "starting", cdpPending: true, runKey: handle + "#" + evRunSeq, holdReason: "ev_" + (handle + "#" + evRunSeq), startedAt: Date.now(), js_head: String(js).slice(0, 120) };
  swAsyncEvals.set(handle, rec);   // reserved NOW — any concurrent call's guard sees it immediately
  // v0.9.64 A: hold BEFORE attach (mirror netArm) — with the old attach-first order, an op finishing
  // between cdpEnsure and holdAdd saw no holds and detached under this eval's setup window.
  holdAdd(tabId, rec.holdReason);   // v0.9.63 T1: named reason — keep the session alive for the script's whole lifetime
  try {
    await cdpEnsure(tabId);
  } catch (e) {
    holdDel(tabId, rec.holdReason);   // roll back the hold when attach fails — mirror netArm; no leak
    swAsyncEvals.delete(handle);      // a "starting" record must not linger — free the name again
    throw e;
  }
  // v0.9.66 B3: a cancel may have settled the record DURING the attach window ("starting" is cancellable) —
  // never resurrect it to "running".
  if (rec.status === "starting") rec.status = "running";
  asyncEvalPrune();
  // v0.9.67 B M5: abort NOW if a cancel/detach settled the record during the attach window — do NOT run the seed
  // write or parse probes on a cancelled record (wasted CDP calls that could race the detach). Same teardown as the
  // pre-evaluate re-check below, which stays too: a cancel can still land in the probe window.
  if (rec.status !== "running") {
    rec.cdpPending = false;   // no CDP call was sent yet — clear so the name is reusable immediately
    const last = holdDel(tabId, rec.holdReason);   // idempotent — cancel/onDetach may have released it first
    asyncEvalPrune();
    if ((last || !holdAny(tabId)) && cdpAttached.has(tabId)) cdpDrop(tabId).catch(() => {});   // cdpDrop re-checks holds before detaching
    return { handle, status: rec.status, tabId: Number(tabId), note: "aborted before start — record settled (" + rec.status + ") during the attach window" };
  }
  // v0.9.63 T1 cooperative cancel contract: seed the cancel flag false in-page BEFORE the user script runs —
  // keeps a page from seeing a stale `true`; loops poll window.__hapi_cancel[__hapi_self] (the lexical binding).
  // v0.9.66 B1 / v0.9.67 B M3: the key is now PER RUN (rec.runKey) — and this pre-seed stays UNCONDITIONAL on purpose,
  // as a belt-and-braces for stale page state: evRunSeq is now restart-safe (seeded Date.now() % 1e9 like asyncEvalSeq),
  // so a repeated runKey across an SW restart is no longer expected — but if one ever does carry a stale `true` from a
  // previous lifetime, resetting it here is safe because B3's re-check below never runs the script unless status === "running"
  // (a cancel landing after this write overwrites with true and aborts the start). The wrapper's own seed stays CONDITIONAL —
  // it can never overwrite a live flag, so nothing double-seeds.
  try { await cdpEvalRaw(tabId, `(() => { window.__hapi_self = ${JSON.stringify(handle)}; window.__hapi_cancel = window.__hapi_cancel || {}; window.__hapi_cancel[${JSON.stringify(rec.runKey)}] = false; return true; })()`); } catch (_) {}
  // v0.9.66 A / v0.9.67 B: parse IN THE PAGE — MV3 CSP blocks new Function in this worker, so the old SW-side check threw
  // EvalError for every script and forced statement mode on everything (returned values silently lost). CDP
  // Runtime.compileScript runs V8's parser in the renderer and never executes anything; persistScript:false
  // compiles and discards. Three bounded stages (EVAL_PROBE_BUDGET caps the total):
  //   1. EXPRESSION candidates — evalCandidates(js) mirrors evalwrap.js's node-fallback list exactly (as-given, then
  //      trailing comment/semicolon variants), so SW and node classify identically: `expr`, `expr;`, `expr; // c`
  //      and `expr // c` all land in expression mode, and top-level await parses here. The FIRST candidate that passes
  //      is remembered as opts.exprBody — H1: expression mode embeds exactly the probe-verified text (a stripped
  //      variant can truncate a `//` inside a string literal; the as-given form never does).
  //   2. CLASSIC SCRIPT probe of the body itself (no async wrapper) — opts.stmtParseOk=true lets statement mode run a
  //      direct eval with a CSP-only catch (M1/H2); top-level await/return fails this parse by design.
  //   3. TLA verification (M2) — when stage 2 failed, tlaReturnBody rewrites the LAST statement to `return (…)`, and
  //      one more compileScript verifies it in its exact fallback position before opts.tlaBody is set.
  // A probe that errors (detach mid-probe) or exhausts the budget stops the remaining probes — today's behaviour with
  // only what was verified; probes never throw out of startAsyncEval.
  const { candidate: evalCandidate } = pickEvalBody(js);
  let isExpr;   // true/false verdict for buildEvalWrapper (undefined would mean "decide under node" — never on this path)
  const probeOpts = {};   // v0.9.67 B: SW-verified facts handed to buildEvalWrapper as opts ({ exprBody?, stmtParseOk?, tlaBody? })
  let evalProbes = 0;     // bounded CDP budget for the parse probes below (EVAL_PROBE_BUDGET) — a probe error stops the rest
  const compileProbe = async (expression) => {   // one Runtime.compileScript parse in the renderer — never executes
    if (++evalProbes > EVAL_PROBE_BUDGET) return null;   // budget exhausted → unverified, stop probing
    try {
      // v0.9.66 hotfix: a SYNTAX error rides in the RESULT payload (exceptionDetails), not as a rejected command —
      // require !r.exceptionDetails before calling anything parsed.
      const r = await cdpSend(tabId, "Runtime.compileScript", { expression, sourceURL: "", persistScript: false });
      return r && !r.exceptionDetails ? true : false;
    } catch (_) { return null; }   // transport error (detach mid-probe) — unverified; never throw out of startAsyncEval
  };
  if (!/^(async\s+)?(function|class)\b/.test(evalCandidate)) {   // leading declaration keyword → statement mode (console semantics), no expression probes
    for (const c of evalCandidates(js)) {
      const ok = await compileProbe("(async () => (\n" + c + "\n))");
      if (ok === true) { isExpr = true; probeOpts.exprBody = c; break; }   // H1: remember WHICH candidate passed — expression mode embeds it verbatim
      if (ok === null) break;   // transport error / budget exhausted → stop probing, keep today's behaviour with what we verified
    }
  }
  if (isExpr === undefined) {   // no expression candidate parsed (or declaration keyword) → statement mode
    isExpr = false;
    const stmtOk = await compileProbe(evalCandidate);   // stage 2: probe the body AS A CLASSIC SCRIPT — exactly the text evalwrap.js will direct-eval when stmtParseOk
    if (stmtOk === true) {
      probeOpts.stmtParseOk = true;   // M1/H2: statement mode runs direct eval with a CSP-only catch
    } else if (stmtOk === false) {
      const tla = tlaReturnBody(evalCandidate);   // stage 3 (M2): rewrite the LAST statement to `return (…)`, string-aware, "if in doubt, skip" → null
      if (tla !== null && (await compileProbe("(async () => {\n" + tla + "\n})")) === true) probeOpts.tlaBody = tla;   // verified in its exact fallback position
    }
  }
  // v0.9.66 B3: re-check RIGHT BEFORE Runtime.evaluate — a cancel landing in the seed/parse window (or an
  // external detach settling "starting") must not run a script whose hold is already released and whose result
  // nobody reads. Abort: no CDP call was sent, so cdpPending clears now and the name is reusable immediately.
  if (rec.status !== "running") {
    rec.cdpPending = false;
    const last = holdDel(tabId, rec.holdReason);   // idempotent — cancel/onDetach may have released it first
    asyncEvalPrune();
    if ((last || !holdAny(tabId)) && cdpAttached.has(tabId)) cdpDrop(tabId).catch(() => {});   // cdpDrop re-checks holds before detaching
    return { handle, status: rec.status, tabId: Number(tabId), note: "aborted before start — record settled (" + rec.status + ") during the attach/parse window" };
  }
  const wrapped = buildEvalWrapper(handle, js, isExpr, rec.runKey, probeOpts);   // v0.9.67 B: opts carries the SW-verified exprBody/stmtParseOk/tlaBody (Card A contract)
  cdpSend(tabId, "Runtime.evaluate", { expression: wrapped, returnByValue: true, awaitPromise: true })
    .then((r) => {
      if (rec.status !== "running") return;   // already settled (cancel or onDetach) — don't overwrite
      // v0.9.66 hotfix / v0.9.67 B L1: exceptionDetails.text is only ever "Uncaught" — the real message lives in
      // exception.description (Error instances) or the thrown VALUE itself. Honest fallback chain: description →
      // String(value) when non-empty (empty string → "(empty string)" — `||` used to skip it and fall through to the
      // useless "Uncaught") → className (`throw {}` → "Object") → text.
      if (r.exceptionDetails) {
        const ex = r.exceptionDetails, xe = ex.exception || {};
        const detail = xe.description !== undefined ? String(xe.description)
          : (xe.value !== undefined && xe.value !== null) ? (String(xe.value) === "" ? "(empty string)" : String(xe.value))
          : xe.className || ex.text || JSON.stringify(ex);
        throw new Error("eval exception: " + String(detail).split("\n")[0]);
      }
      const v = r.result && r.result.value !== undefined ? r.result.value : null;
      rec.status = "done";
      rec.result = (typeof v === "object" && v !== null) ? JSON.stringify(v).slice(0, 20000) : String(v).slice(0, 20000);
    })
    .catch((e) => {
      if (rec.status !== "running") return;   // onDetach already recorded the real reason ("detached: …")
      rec.status = "error";
      rec.error = String((e && e.message) || e);
    })
    .finally(() => {
      // v0.9.63 T1 / v0.9.65 B: every settle path (result / error / detach) releases exactly THIS run's
      // per-run reason — a late settle can never touch a newer run's hold on the same handle. Idempotent —
      // the cancel or onDetach path may have released it first; only the release that empties the set
      // detaches, so netlog/op holds always survive an eval settling.
      rec.cdpPending = false;   // v0.9.65 B: CDP call settled — the name is reusable (guard re-checks status)
      const last = holdDel(tabId, rec.holdReason);
      asyncEvalPrune();
      if (last && cdpAttached.has(tabId)) cdpDrop(tabId).catch(() => {});   // detach only at the last hold
    });
  return { handle, status: "running", tabId: Number(tabId), note: "poll `hapi eval-status --handle " + handle + "` — a cancellable loop polls window.__hapi_cancel[__hapi_self] (the wrapper binds __hapi_self lexically to THIS RUN's unique key; don't use window.__hapi_self — it is the back-compat global and a second eval can clobber it)" };
}
function asyncEvalStatus(handle) {
  const rec = swAsyncEvals.get(String(handle || ""));
  if (!rec) throw new Error("unknown or expired async eval handle: " + handle);
  return { handle, tabId: rec.tabId, status: rec.status, elapsed_ms: Date.now() - rec.startedAt, js_head: rec.js_head, ...(rec.result !== undefined ? { result: rec.result } : {}), ...(rec.error ? { error: rec.error } : {}) };
}
async function cancelAsyncEval(handle) {
  const rec = swAsyncEvals.get(String(handle || ""));
  if (!rec) throw new Error("unknown or expired async eval handle: " + handle);
  // v0.9.66 B3: "starting" is cancellable too — a cancel during the attach window used to be silently refused
  // (status !== "running") and the script then ran anyway. Marking it cancelled here makes startAsyncEval's
  // promotion guard + pre-evaluate re-check abort before anything runs; the hold release below frees the name.
  if (rec.status !== "running" && rec.status !== "starting") return { handle, cancelled: false, status: rec.status };
  rec.cancelled = true;
  // v0.9.64 C Bug 3: settle BEFORE the page-side flag write — with status set after the await, a concurrent
  // .then/.catch settling to done/error during it got relabelled "cancelled" (the guards check status !== "running").
  rec.status = "cancelled";
  // Best-effort page-side abort flag for well-behaved loops that poll it. Bounded: if the page's main thread is
  // blocked by the very loop being cancelled, cdpEvalRaw never returns — a hung page must not hang the cancel
  // (the CLI used to sit until its 45 s timeout). The flag is best-effort by design; the detach below is what kills.
  // v0.9.66 B1: the flag is written to THIS RUN's key (rec.runKey) — a still-running orphan of an older run on
  // the same handle keeps polling its own key, so reusing the name can no longer un-cancel it via a fresh seed.
  await Promise.race([cdpEvalRaw(rec.tabId, `(() => { if (window.__hapi_cancel) window.__hapi_cancel[${JSON.stringify(rec.runKey)}] = true; return true; })()`).catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  // v0.9.63 T1 / v0.9.65 B: release exactly THIS run's per-run reason — netlog/op holds survive the cancel,
  // and a later reuse of the same name mints its own "#<n>" reason so this release can never touch it.
  const last = holdDel(rec.tabId, rec.holdReason);
  asyncEvalPrune();
  if (last && cdpAttached.has(rec.tabId)) {
    // No other holders left — kill the session so the pending Runtime.evaluate rejects NOW. v0.9.67 B M4: go through
    // cdpDrop, NOT a raw detach — it marks detaching BEFORE the IPC (holdMarkDetaching), re-checks holds right up to
    // the detach (a NEWER op that started during our flag-write window simply keeps the session alive and the B4
    // force-clear below frees the name anyway), and its delayed self-event is ignored by onDetach's existing guard —
    // exactly what v0.9.64 B fixed for cdpDrop; this raw path had bypassed it (see the comment at ~1217).
    cdpDrop(rec.tabId).catch(() => {});
  }
  // v0.9.66 B4 force path: if another hold (netlog / an in-flight op) kept the session attached, the pending
  // Runtime.evaluate may NEVER settle — .finally would never run and cdpPending would keep the name blocked
  // forever with no escape. Force-clear it so the name is reusable; a late .finally is then harmless (it sets
  // cdpPending=false again and its holdDel is idempotent per reason — no double-release, no new flag invented).
  if (rec.cdpPending) { rec.cdpPending = false; asyncEvalPrune(); }
  return { handle, cancelled: true, status: "cancelled", note: last
    ? "pending CDP call killed (session detached — no other holds remained); page-side JS cannot be interrupted — a loop polling window.__hapi_cancel[__hapi_self] (the wrapper's lexical binding for this run) stops on its next iteration"
    : "cancel flag set; session stays attached for the other live hold(s) so the pending CDP call is NOT killed — cdpPending force-cleared, so the name is reusable even if it never settles; a loop polling window.__hapi_cancel[__hapi_self] (the wrapper's lexical binding for this run) stops on its next iteration" };
}
// ---- inner CDP primitives (ASSUME the debugger is already attached) ----
// The public wrappers below add the attach->cmd->detach lifecycle. Atomic ops
// (type_in, form_fill) call the inner versions directly inside ONE cdp()
// session so focus survives across every step — no SW round-trip in between.
async function cdpClickSeq(tabId, x, y) {
  const base = { x, y, button: "none" };
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...base });
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}
// Trusted text insertion (CDP Input.insertText) — fast path; fires NO key
// events, so keystroke-driven UIs (autocomplete, debounced React handlers)
// don't see it. Use cdpTypeRealKeys for those.
async function cdpInsertTextRaw(tabId, text) {
  await cdpSend(tabId, "Input.insertText", { text });
}
// CDP `code` is a STRING ("KeyA", "Enter", "Digit5"), not a numeric keyCode.
const KEY_CODE_MAP = {
  Enter: "Enter", Tab: "Tab", Backspace: "Backspace", Delete: "Delete", Escape: "Escape",
  ArrowLeft: "ArrowLeft", ArrowUp: "ArrowUp", ArrowRight: "ArrowRight", ArrowDown: "ArrowDown",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert",
  Shift: "ShiftLeft", Control: "ControlLeft", Alt: "AltLeft", Meta: "MetaLeft",
};
// Canonical CDP key/code for NAMED keys, case-insensitive ("tab"->"Tab",
// "f4"->"F4"). Returns null for letters/digits (handled by keyCodeFor).
function canonKey(key) {
  const k = String(key);
  if (KEY_CODE_MAP[k]) return KEY_CODE_MAP[k];
  for (const n of Object.keys(KEY_CODE_MAP)) {
    if (n.toLowerCase() === k.toLowerCase()) return KEY_CODE_MAP[n];
  }
  const f = /^f(\d+)$/i.exec(k);
  if (f) return "F" + Number(f[1]);
  return null;
}
function keyCodeFor(key) {
  const c = canonKey(key);
  if (c) return c;
  if (key === " ") return "Space";   // CDP code for the spacebar
  if (key.length === 1) {
    if (/[a-z]/.test(key)) return "Key" + key.toUpperCase();
    if (/[A-Z]/.test(key)) return "Key" + key;
    if (/[0-9]/.test(key)) return "Digit" + key;
  }
  return key; // pass through verbatim
}
// Windows virtual-key codes — REQUIRED on Input.dispatchKeyEvent for Chromium
// to map non-printable keys to their default actions (Backspace=8 deletes,
// Enter=13 submits). Without windowsVirtualKeyCode the trusted keydown fires
// but NO command runs. Mirrors Playwright's description.keyCodeWithoutLocation.
const VK = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19,
  CapsLock: 20, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, ContextMenu: 93,
};
function vkFor(key) {
  const c = canonKey(key);
  if (c && VK[c] !== undefined) return VK[c];
  if (key === " ") return 32;
  if (key.length === 1) {
    const up = key.toUpperCase();
    if (/[A-Z]/.test(up)) return up.charCodeAt(0);          // A-Z -> 65-90
    if (/[0-9]/.test(key)) return key.charCodeAt(0);        // 0-9 -> 48-57
  }
  const f = /^f(\d+)$/i.exec(c || key);
  if (f) { const n = Number(f[1]); if (n >= 1 && n <= 24) return 111 + n; } // F1-F24 -> 112-135
  return 0;
}
// One REAL key press — mirrors Playwright's crInput.ts exactly (battle-tested
// across all Chrome versions, no double-insertion):
//   printable, unmodified:  keyDown{key,code,text,unmodifiedText,vk} -> keyUp
//   non-printable/modifier: rawKeyDown{key,code,modifiers,vk}        -> keyUp
// The keyDown event fires the page's real DOM keydown handlers (Etsy
// autocomplete, React debounce) AND inserts the character via `text`.
// windowsVirtualKeyCode makes Chromium run the default action for non-printables.
// modifiers = CDP bitmask (1=alt 2=ctrl 4=shift 8=meta); with modifiers set
// no text is sent (Ctrl+A must not insert "a").
async function cdpKeySeq(tabId, key, modifiers) {
  const k = canonKey(key) || key;   // canonical DOM e.key ("tab"->"Tab", "f4"->"F4")
  // v0.9.103: whitespace control chars typed inside text map to named keys (Enter/Tab) —
  // previously "\n" went out as rawKeyDown key:"\n" (no text) and vanished silently.
  if (k === "\n" || k === "\r") { await cdpKeySeq(tabId, "Enter", modifiers); return; }
  if (k === "\t") { await cdpKeySeq(tabId, "Tab", modifiers); return; }
  const code = keyCodeFor(k);
  const vk = vkFor(k);
  // v0.9.103: printable by CODE POINT, not UTF-16 length — an emoji is one code point with
  // k.length===2, so the old check sent it as rawKeyDown without text and it was DROPPED
  // while the op still reported typed:true with the full char count.
  const cp = k.codePointAt(0) || 0;
  // v0.9.104 (defect D1): the code-point test alone only sees the FIRST code point of a
  // key NAME ("Backspace" starts at cp 66 = 'B' -> "printable") and the keyDown then
  // carried text:"Backspace", which Chromium rejects (-32602 Invalid 'text' parameter):
  // every named-key press and every default clear (ctrl+a + Backspace) died. text is only
  // legal for SINGLE-code-point keys — the Playwright crInput contract. Enter is the one
  // named key whose in-field default action IS text: Chromium inserts the newline only
  // when keyDown carries text "\r" (rawKeyDown fires the handler but inserts nothing),
  // exactly how Playwright's Enter key definition behaves.
  const keyText = (k === "Enter" || k === "NumpadEnter") ? "\r"
    : (Array.from(k).length <= 1 && cp >= 32 && cp !== 127 ? k : null);
  const printable = keyText !== null && !modifiers;
  if (printable) {
    await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: k, code, text: keyText, unmodifiedText: keyText, windowsVirtualKeyCode: vk });
  } else {
    await cdpSend(tabId, "Input.dispatchKeyEvent", Object.assign({ type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk }, modifiers ? { modifiers } : {}));
  }
  await cdpSend(tabId, "Input.dispatchKeyEvent", Object.assign({ type: "keyUp", key: k, code, windowsVirtualKeyCode: vk }, modifiers ? { modifiers } : {}));
}
// Type a whole string as real per-character key events.
// v0.9.98 F2: human cadence via the inputcad.js pure slice (seeded, reproducible
// rhythm — same text+speed replays the same pauses). speed 0 opts out of all delay
// (the old blink-fast behaviour) without giving up real key events; fast:true at the
// op level goes further to insertText (zero key events).
async function cdpTypeRealKeys(tabId, text, modifiers, opts) {
  const chars = Array.from(String(text));   // code points (matches delays[] 1:1, unlike .length on astral chars)
  const delays = cadenceDelays(text, { speed: (opts && opts.speed) });
  // v0.9.103 security review: re-check the human pause BETWEEN keys. Pause was only ever
  // checked at op DISPATCH — Take over during a long type let the remaining ~hundreds of
  // keystrokes follow the human's focus into whatever they clicked next. Now the loop stops
  // at the pause; the caller reports exactly how much landed.
  // v0.9.104: op_cancel (client gave up / died) is polled at the SAME boundaries — the
  // cancelled shape rides out so the result says cancelled:true + chars landed.
  // v0.9.106 C2: the poll is rid-exact — opts.rid is the rid THIS op runs under (ctx.rid),
  // so a concurrent op's cancel can never stop this typist, and this op's cancel can never
  // be blinded by that op owning the tab's rid.
  const rid = opts && opts.rid;
  let lastTouch = Date.now();   // v0.9.106 C3: the render that armed the page timer just ran (op start)
  for (let i = 0; i < chars.length; i++) {
    if (swPaused.has(Number(tabId))) return { typed: i, paused_midway: true };
    if (opCancelled(tabId, rid)) return { typed: i, paused_midway: true, cancelled: true };
    if (delays.length) await sleepMs(delays[i]);   // speed 0 => [] => no sleeps
    if (swPaused.has(Number(tabId))) return { typed: i, paused_midway: true };
    if (opCancelled(tabId, rid)) return { typed: i, paused_midway: true, cancelled: true };
    // v0.9.106 C3: the page-side banner self-hide timer is armed once per render (6 s) —
    // a long type must keep re-arming it or the Take over button vanishes mid-op.
    if (opts && opts.touch && Date.now() - lastTouch >= BANNER_TOUCH_MS) {
      lastTouch = Date.now();
      try { await bannerRearm(tabId, opts.touchWho); } catch (_) {}   // best-effort: a dead session fails the op on its own key send
    }
    await cdpKeySeq(tabId, chars[i], modifiers);
  }
  return { typed: chars.length };
}
// Modifier CHORD: hold each modifier down (rawKeyDown), send the main key
// with the full bitmask, then release in reverse. Needed because discrete
// press-and-release events don't keep a modifier "held" for the next event —
// cdpKeySeq("Control") alone is just a Control tap, NOT Ctrl+A.
const MOD_KEYS = { alt: ["Alt", "AltLeft", 1], ctrl: ["Control", "ControlLeft", 2], control: ["Control", "ControlLeft", 2], shift: ["Shift", "ShiftLeft", 4], meta: ["Meta", "MetaLeft", 8], cmd: ["Meta", "MetaLeft", 8] };
async function cdpChord(tabId, parts) {
  const segs = String(parts).split("+").map((s) => s.trim()).filter(Boolean);
  if (!segs.length) throw new Error("empty chord");
  const mainKey = segs[segs.length - 1];   // last segment is the key, rest are modifiers
  const mods = []; let mask = 0;
  for (const p of segs.slice(0, -1)) {
    const m = MOD_KEYS[p.toLowerCase()];
    if (!m) throw new Error("unknown modifier: " + p);
    mods.push(m); mask |= m[2];
  }
  for (const [key, code] of mods) {
    await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, modifiers: mask, windowsVirtualKeyCode: vkFor(key) });
  }
  const mk = keyCodeFor(mainKey);
  const mKey = canonKey(mainKey) || mainKey;   // canonical DOM e.key ("tab"->"Tab")
  const mvk = vkFor(mKey);
  if (mainKey.length === 1 && !mask) {
    await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: mKey, code: mk, text: mKey, unmodifiedText: mKey, windowsVirtualKeyCode: mvk });
  } else {
    await cdpSend(tabId, "Input.dispatchKeyEvent", Object.assign({ type: "rawKeyDown", key: mKey, code: mk, windowsVirtualKeyCode: mvk }, mask ? { modifiers: mask } : {}));
  }
  await cdpSend(tabId, "Input.dispatchKeyEvent", Object.assign({ type: "keyUp", key: mKey, code: mk, windowsVirtualKeyCode: mvk }, mask ? { modifiers: mask } : {}));
  for (let i = mods.length - 1; i >= 0; i--) {
    const [key, code] = mods[i];
    await cdpSend(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vkFor(key) });
  }
}
// ---- public wrappers (attach -> cmd -> detach lifecycle) ----
async function cdpClick(tabId, x, y) { return cdp(tabId, () => cdpClickSeq(tabId, x, y)); }
// v0.9.98 F2: real per-key events by DEFAULT (visible caret + page key handlers);
// fast:true opts back into instant insertText. Callers in runInTab pass args.fast.
async function cdpType(tabId, text, opts) {
  return cdp(tabId, () => ((opts && opts.fast) ? cdpInsertTextRaw(tabId, text) : cdpTypeRealKeys(tabId, text, 0, opts)), { noReplay: true });   // v0.9.106 C6: never re-run a typing loop on a heal
}
async function cdpKey(tabId, key, modifiers) { return cdp(tabId, () => cdpKeySeq(tabId, key, modifiers || 0)); }
// CSP-proof eval via Runtime.evaluate (assumes attached).
// v0.9.81: bounded with a hard deadline + detach-on-timeout (cdpdeadline.js). A Runtime.evaluate
// whose awaitPromise target lives in an execution context Chrome tears down mid-navigation never
// settles — the sendCommand callback never fires and the op (and the CLI waiting on it) hangs
// forever. The deadline force-detaches the wedged session (onDetach clears cdpAttached + named
// holds → the next op re-attaches to the settled context) and rejects with an actionable error.
const EVAL_DEADLINE_MS = 20000;   // generous: every sync in-page op (read ops, wait_for single probe, cursor anim, form/scroll/verify evals) resolves in <<1s; only genuinely long scripts use the async-eval path, which does NOT go through cdpEvalRaw.
async function cdpEvalRaw(tabId, expression) {
  const r = await sendWithDeadline(
    () => cdpSend(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }),
    EVAL_DEADLINE_MS,
    () => { try { chrome.debugger.detach(dbg(tabId), () => { void chrome.runtime.lastError; }); } catch (_) {} }
  );
  if (r.exceptionDetails) throw new Error("eval exception: " + (r.exceptionDetails.text || JSON.stringify(r.exceptionDetails.exception || {})));
  return r.result && r.result.value !== undefined ? r.result.value : null;
}
async function cdpEval(tabId, expression) { return cdp(tabId, () => cdpEvalRaw(tabId, expression)); }
// Screenshot via CDP Page.captureScreenshot. format: png|jpeg, full: beyond viewport.
async function cdpScreenshot(tabId, opts) {
  opts = opts || {};
  const format = opts.format === "jpeg" ? "jpeg" : "png";
  const params = { format, captureBeyondViewport: !!opts.full };
  if (format === "jpeg") params.quality = opts.quality || 80;
  return cdp(tabId, async () => {
    const r = await cdpSend(tabId, "Page.captureScreenshot", params);
    return "data:image/" + (format === "jpeg" ? "jpeg" : "png") + ";base64," + r.data;
  });
}

// ---- FOCUS WITH VERIFICATION (higgsfield bug 2026-10-09) ----
// CDP mouse clicks do NOT move DOM focus when the Chrome window lacks OS focus
// (document.hasFocus()===false, tab in background). The click "lands" with no
// error but activeElement stays BODY, so every subsequent keystroke no-ops.
// We therefore read back document.activeElement after each attempt and escalate:
//   1. trusted CDP click at element center
//   2. JS el.focus() via Runtime.evaluate (CSP-proof; a direct DOM call that can
//      succeed even when the synthetic mouse path fails)
//   3. full trusted mouse sequence with explicit button state + timestamps
// Returns {focused, activeEl, hasFocus}. Caller decides whether to proceed or
// surface needs_user_click. NOTE: hasFocus() is NOT a reliable indicator (stays
// false even after a real user click); activeElement===target IS the signal.
async function focusState(tabId, sel) {
  const r = await cdpEvalRaw(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    const ae = document.activeElement || {};
    return { focused: !!(el && document.activeElement === el),
             activeEl: (ae.tagName ? ae.tagName.toLowerCase() : "none") + (ae.id ? "#" + ae.id : ""),
             hasFocus: !!document.hasFocus() };
  })()`);
  return r || { focused: false, activeEl: "unknown", hasFocus: false };
}
// Full trusted mouse sequence with button state + timestamps (more complete than
// cdpClickSeq; some pages need the explicit `buttons` field to register focus).
async function cdpClickSeqFull(tabId, x, y) {
  // v0.9.98 HOTFIX (live demo, Printify tab): CDP `buttons` is an int32 BITMASK
  // (1=left), NOT a string — `buttons: "left"` failed deserialization and every
  // SeqFull click errored. `timestamp` is CDP TimeSinceEpoch = SECONDS since epoch.
  const t = Date.now() / 1000;
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await new Promise((r) => setTimeout(r, 20));
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, timestamp: t });
  await new Promise((r) => setTimeout(r, 30));
  await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1, timestamp: t + 0.04 });
}
// Opt-in: give the tab's window real OS focus (chrome.windows.update focused).
// This is what makes CDP mouse clicks move DOM focus on a background window —
// but it STEALS focus from whatever else the user is doing, so callers must pass
// opts.focusWindow explicitly. Returns true if we actually changed focus state.
async function bringTabToFront(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId == null) return false;
    const win = await chrome.windows.get(tab.windowId);
    if (!win.focused) await chrome.windows.update(win.id, { focused: true });
    // also make sure it's the active tab in that window
    try { await chrome.tabs.update(tabId, { active: true }); } catch (_) {}
    return true;
  } catch (_) { return false; }
}
// ---- Visual cursor (opt-in --show-cursor) ---------------------------------
// A fake in-page pointer so you can SEE where the agent is clicking. It's a
// fixed, pointer-events:none overlay (never blocks real input): a dot that CSS-
// transitions to the target coords, then a "click pulse" ring as the trusted CDP
// mouse event lands. The overlay persists per-tab and reuses its position, so
// successive clicks look like the cursor moving from one target to the next.
async function visualCursorMove(tabId, x, y, speed) {
  const s = Math.max(0.25, Number(speed) || 1);   // duration multiplier (4 = slow-mo demo)
  // v0.9.114 doctrine: presence must NEVER fail the op it decorates. An injection
  // rejected by page CSP (or any eval error) degrades to an invisible cursor and is
  // logged — it must not cost the agent a real click (field report 2026-12-30:
  // Trusted Types on YouTube threw through this call and failed click ops outright).
  try {
  await cdpEvalRaw(tabId, `new Promise((resolve) => {
    const X = ${x}, Y = ${y};
    const SPEED = ${s};
    let ov = document.getElementById('__hapi_cursor');
    const fresh = !ov;
    // v0.9.82: cancel any pending removal/fade from a previous click's pulse so a new op
    // never has its cursor yanked mid-move, and undo a fade if one had already started.
    if (window.__hapiCursorRemoveT) { clearTimeout(window.__hapiCursorRemoveT); window.__hapiCursorRemoveT = 0; }
    if (ov) { ov.style.transition = 'none'; ov.style.opacity = '1'; }
    if (fresh) {
      ov = document.createElement('div');
      ov.id = '__hapi_cursor';
      // v0.9.98 F2: data-hapi-overlay marks OUR injected nodes so the covered_by
      // hit-test guard never reports a self-inflicted cover (banner card extends the mark).
      ov.setAttribute('data-hapi-overlay', '');
      ov.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
      const dot = document.createElement('div');
      dot.id = '__hapi_cursor_dot';
      // Blue mouse-cursor ARROW (not a dot): classic pointer shape, tip is the
      // hotspot at ~(5.5,3) in the 24px box — margins offset so the TIP lands
      // exactly on the click point, like a real cursor. White outline + drop
      // shadow keep it visible on any background.
      dot.style.cssText = 'position:absolute;width:24px;height:24px;margin:-3px 0 0 -5.5px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.6));';
      // v0.9.114: SVG built via createElementNS — raw innerHTML is REJECTED on
      // Trusted Types pages (YouTube CSP crashed the click op itself; field report
      // 2026-12-30). DOM construction APIs are never filtered by Trusted Types.
      const SVGNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(SVGNS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '24'); svg.setAttribute('height', '24');
      const path = document.createElementNS(SVGNS, 'path');
      path.setAttribute('d', 'M5.5 3.21V20.8c0 .45.54.67.85.35l4.86-4.86a.5.5 0 0 1 .35-.15h6.87c.45 0 .67-.54.35-.85L6.35 2.85a.5.5 0 0 0-.85.36Z');
      path.setAttribute('fill', '#2563eb'); path.setAttribute('stroke', '#fff'); path.setAttribute('stroke-width', '1.2');
      svg.appendChild(path); dot.appendChild(svg);
      const ring = document.createElement('div');
      ring.id = '__hapi_cursor_ring';
      ring.style.cssText = 'position:absolute;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:3px solid #3b82f6;opacity:0;transform:scale(.4);';
      ov.appendChild(dot); ov.appendChild(ring);
      (document.body || document.documentElement).appendChild(ov);
    }
    const dot = document.getElementById('__hapi_cursor_dot');
    const ring = document.getElementById('__hapi_cursor_ring');
    // reset the pulse ring instantly so it's ready to fire after arrival
    ring.style.transition = 'none'; ring.style.opacity = '0'; ring.style.transform = 'scale(.4)';
    // Start position: fresh spawns under the toolbar icon; otherwise glide from the last
    // click (stored so the reuse path knows where the arrow visually is).
    let SX, SY;
    if (fresh) {
      SX = window.innerWidth - 263; SY = 4;   // under the user's Hapi toolbar icon (DIP units, scale-invariant)
    } else {
      const last = window.__hapiCursorXY || [X, Y]; SX = last[0]; SY = last[1];
    }
    // v0.9.84: distance-adaptive glide = roughly constant velocity (~1.1 ms/px, clamped 260-650 ms,
    // then x SPEED). A fixed duration made long sweeps blur and short hops read as a teleport
    // (the user: "the first 2 seemed too fast"). Far moves now take longer, short moves stay snappy.
    const DIST = Math.hypot(X - SX, Y - SY);
    const MOVE_MS = Math.max(260, Math.min(650, Math.round(DIST * 1.1))) * SPEED;
    // Force a reflow to COMMIT the start position as the animation's start, then apply the
    // transition + target in the same task. Reliable on background tabs; the old double-rAF
    // trick was throttled when unfocused and snapped the arrow to the target.
    dot.style.transition = 'none'; dot.style.transform = 'translate(' + SX + 'px,' + SY + 'px)';
    void dot.offsetWidth;
    dot.style.transition = 'transform ' + (MOVE_MS / 1000) + 's ease-out';
    dot.style.transform = 'translate(' + X + 'px,' + Y + 'px)';
    window.__hapiCursorXY = [X, Y];
    setTimeout(resolve, MOVE_MS + 25);
  })`);
  } catch (e) { try { swLog("cursor move failed on tab " + tabId + ": " + String((e && e.message) || e)); } catch (_) {} }
}
// Fire the click-pulse ring at (x,y), then schedule overlay cleanup.
async function visualCursorPulse(tabId, x, y, speed) {
  const s = Math.max(0.25, Number(speed) || 1);
  const pulseMs = Math.round(380 * s);
  // v0.9.116 (external review, HIGH): same doctrine as visualCursorMove (v0.9.114) —
  // presence must NEVER fail the op it decorates. A pulse throw (transient CDP
  // detach between the click and the pulse) escaped through 6 unguarded await
  // sites into runWithHeal's retry loop, RE-RUNNING the whole op: a click that
  // had already landed executed twice (double-submit class).
  try {
  await cdpEvalRaw(tabId, `(() => {
    const ov = document.getElementById('__hapi_cursor');
    if (!ov) return false;
    const dot = document.getElementById('__hapi_cursor_dot');
    const ring = document.getElementById('__hapi_cursor_ring');
    dot.style.transform = 'translate(${x}px,${y}px)';
    ring.style.transition = 'none'; ring.style.opacity = '.95'; ring.style.transform = 'scale(.4)';
    void ring.offsetWidth; // force reflow so the transition below actually runs
    const P = ${pulseMs} / 1000;
    ring.style.transition = 'transform ' + P + 's ease-out, opacity ' + P + 's ease-out';
    ring.style.transform = 'scale(2.3)'; ring.style.opacity = '0';
    // v0.9.82: linger noticeably longer after the click, then FADE out instead of a hard
    // .remove() at 950ms (the user: "the cursor lingers a bit quick"). DWELL = fully-visible
    // hold after the pulse; FADE = gentle opacity-out. Timer id tracked so a new move cancels it.
    const DWELL = ${Math.round(1500 * s)}, FADE = ${Math.round(350 * s)};
    if (window.__hapiCursorRemoveT) clearTimeout(window.__hapiCursorRemoveT);
    window.__hapiCursorRemoveT = setTimeout(() => {
      const o = document.getElementById('__hapi_cursor'); if (!o) return;
      o.style.transition = 'opacity ' + (FADE / 1000) + 's ease-out'; o.style.opacity = '0';
      window.__hapiCursorRemoveT = setTimeout(() => { const o2 = document.getElementById('__hapi_cursor'); if (o2) o2.remove(); window.__hapiCursorRemoveT = 0; }, FADE);
    }, DWELL);
    return true;
  })()`);
  } catch (e) { try { swLog("cursor pulse failed: " + String((e && e.message) || e)); } catch (_) {} }
}
// v0.9.63 T2 Bug 2: quoted throw-statement for "selector not found" — the raw selector is
// JSON.stringify'd so `input[name="q"]` can't break the injected expression with a V8 SyntaxError
// (the old `${sel}` interpolation corrupted the string literal even when the element existed).
function notFound(sel) { return "throw new Error(" + JSON.stringify("selector not found: " + sel) + ")"; }
async function cdpFocusVerified(tabId, sel, opts) {
  opts = opts || {};
  // 0. (opt-in) give the window real OS focus so CDP clicks can move DOM focus.
  if (opts.focusWindow && await bringTabToFront(tabId)) {
    await new Promise((r) => setTimeout(r, 120));   // let the focus change settle
  }
  // 1. scroll into view + trusted CDP click at center
  await cdpEvalRaw(tabId, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) ${notFound(sel)}; el.scrollIntoView({ block: "center" }); return true; })()`);
  await new Promise((r) => setTimeout(r, 60));
  let center = await cdpEvalRaw(tabId, `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (typeof opts.onCenter === "function") await opts.onCenter(center.x, center.y);   // visual cursor hook (type_in/form_fill)
  await cdpClickSeq(tabId, center.x, center.y);
  let st = await focusState(tabId, sel);
  if (st.focused) return st;
  // 2. JS el.focus() via Runtime.evaluate — a direct DOM call that can succeed
  //    even when the synthetic mouse path is dropped on an unfocused window.
  try {
    await cdpEvalRaw(tabId, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el && typeof el.focus === "function") el.focus(); return true; })()`);
    await new Promise((r) => setTimeout(r, 40));
    st = await focusState(tabId, sel);
    if (st.focused) { st.via_focus = "js-focus"; return st; }
  } catch (_) {}
  // 3. full trusted mouse sequence with button state + timestamps
  try {
    center = await cdpEvalRaw(tabId, `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await cdpClickSeqFull(tabId, center.x, center.y);
    await new Promise((r) => setTimeout(r, 40));
    st = await focusState(tabId, sel);
    if (st.focused) { st.via_focus = "cdp-full-mouse"; return st; }
  } catch (_) {}
  return st; // focused:false -> caller surfaces needs_user_click
}
// Contenteditable-aware readback: normal inputs expose .value; contenteditable
// divs do NOT (so the old `"value" in el` check returned null and masked silent
// no-ops). Report innerText length + head so a failed fill is self-evident.
async function fieldReadback(tabId, sel) {
  return await cdpEvalRaw(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return { found: false };
    const ae = document.activeElement || {};
    const out = { found: true, tag: el.tagName.toLowerCase(),
                  activeEl: (ae.tagName ? ae.tagName.toLowerCase() : "none") + (ae.id ? "#" + ae.id : ""),
                  hasFocus: !!document.hasFocus(), focused: document.activeElement === el };
    if ("value" in el) { out.value = String(el.value).slice(0, 500); }
    else { const t = (el.innerText || el.textContent || ""); out.innerText_len = t.length; out.innerText_head = t.slice(0, 120); }
    return out;
  })()`);
}

// ---------- command execution (attached tab only) ----------
// The attached-list IS the consent gate: only tabs the user attached may be
// driven. Interaction ops (click/type/press/navigate) and capture/eval are
// routed through chrome.debugger (CDP) so input is TRUSTED and eval is
// CSP-proof — the same mechanism Claude in Chrome uses. Read ops (title_url,
// get_text, html, find, forms, query, scroll) also route through CDP eval (v0.9.47).
async function assertAttached(tabId) {
  if (HAS_OFFSCREEN) {
    const off = await resolveStatus();
    if (!(off.attached || []).some((a) => a.tabId === tabId))
      throw new Error("tab " + tabId + " is not attached (grant it from the popup first)");
  } else if (!sw.attached[tabId]) {
    throw new Error("tab " + tabId + " is not attached (grant it from the popup first)");
  }
}
// Run an in-page expression that returns a value (CDP, CSP-proof).
function pageEval(tabId, expr) {
  return cdpEval(tabId, "(async () => { " + expr + " })()");
}

// ---- v0.9.62 Bug-1 toolkit: probes + synthetic clicks ----------------------------
// Trusted input can silently die on a wedged SPA page (Etsy 2026-10-28: elementFromPoint
// correct, .focus() dead, every CDP click a no-op) while JS-dispatched events keep
// working — so "delivered" ≠ "had effect". These helpers make the EFFECT machine-readable.
// v0.9.63 T2 Bug 1: pure, never-throwing value formatter for probe results. Inlined into the page
// (SW scope is invisible to CDP eval) so a React fiber/props cycle on a DOM element can no longer
// make JSON.stringify throw and drop `verified`. Rules: null/undefined → literal; string sliced 300;
// number/boolean/bigint → String(v); function → "function <name>"; Element (nodeType 1) →
// "<tag#id.c1.c2>" (first two classes, empty parts omitted); array → "Array(n)"; NodeList/HTMLCollection
// (length + item) → "NodeList(n)"; object → JSON.stringify or "Object(n keys)" on cycle; else String(v).
const SAFE_VAL_SRC = `function safeVal(v) {
  try {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    const t = typeof v;
    if (t === "string") return String(v).slice(0, 300);
    if (t === "number" || t === "boolean" || t === "bigint") return String(v);
    if (t === "function") return "function " + ((v && v.name) || "anonymous");
    try { if (v.nodeType === 1) { const cls = Array.prototype.slice.call(v.classList, 0, 2).filter(Boolean).map((c) => "." + c); return "<" + String(v.tagName).toLowerCase() + (v.id ? "#" + v.id : "") + cls.join("") + ">"; } } catch (_) {}
    if (Array.isArray(v)) return "Array(" + v.length + ")";
    try { if (typeof v.length === "number" && typeof v.item === "function") return "NodeList(" + v.length + ")"; } catch (_) {}
    if (t === "object") { try { const s = JSON.stringify(v); if (s !== undefined) return s.slice(0, 300); } catch (_) {} return "Object(" + Object.keys(v).length + " keys)"; }
    return String(v).slice(0, 300);
  } catch (_) { try { return String(v).slice(0, 300); } catch (__) { return "<unprintable>"; } }
}`;
// Evaluate a truthy probe expression in-page; returns {verified,value,value_type} or {probe_error}.
// v0.9.63 T2: value goes through safeVal (never throws — Bug 1), and the expression is newline-wrapped
// with any trailing semicolon run stripped so `--probe "expr;"`, `--probe "expr // why"` and multi-line
// expressions all parse inside `await (...)` (Bug 3). pageEval's general contract is unchanged.
async function evalProbe(tabId, expr) {
  const body = String(expr).trim().replace(/;+\s*$/, "");
  try {
    const r = await cdpEvalRaw(tabId, `(async () => {
      ${SAFE_VAL_SRC}
      try { const v = await (
${body}
); return { verified: !!v, value: safeVal(v), value_type: typeof v }; }
      catch (e) { return { probe_error: String((e && e.message) || e) }; }
    })()`);
    return r || { probe_error: "probe returned nothing" };
  } catch (e) { return { probe_error: String((e && e.message) || e) }; }
}
// In-page JS that resolves an element and fires a full UNTRUSTED pointer sequence at it —
// the exact path that saved the 2026-10-28 Etsy takedown. `resolver` is a JS expression
// yielding the element (querySelector or elementFromPoint). v0.9.63 T3 Bug 1: optional second
// arg `point` ({x,y} | null) — when given, NO scroll and the sequence fires at exactly that
// client coordinate (click_xy fidelity); when null/omitted, legacy behavior EXACTLY:
// scrollIntoView then bounding-box center. Per-phase buttons match a real mouse in BOTH modes:
// 1 on pointerdown/mousedown, 0 on pointerup/mouseup/click; detail: 1 everywhere. Returns
// {tag,x,y,target_at_point} where x/y are the coordinates actually dispatched and
// target_at_point is what elementFromPoint reports at them (an overlay or a miss shows up here).
function syntheticClickExpr(resolver, point) {
  if (point != null && (!Number.isFinite(point.x) || !Number.isFinite(point.y)))
    throw new Error("syntheticClickExpr: point must be finite {x,y}");
  const ptJson = JSON.stringify(point == null ? null : point);
  return `(async () => {
    const el = ${resolver};
    if (!el) throw new Error("element not found");
    const pt = ${ptJson};   // null or {x,y} — the requested client coordinate, if any
    let cx, cy;
    if (pt === null) {
      el.scrollIntoView({ block: "center" });
      await new Promise(r => setTimeout(r, 60));
      const r = el.getBoundingClientRect();
      cx = r.x + r.width / 2; cy = r.y + r.height / 2;
    } else { cx = pt.x; cy = pt.y; }   // coordinate mode: no scroll — fire exactly where asked
    const base = { clientX: cx, clientY: cy, pointerId: 1, pointerType: "mouse", button: 0, detail: 1 };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      const Ctor = type.startsWith("pointer") ? (window.PointerEvent || window.MouseEvent) : window.MouseEvent;
      el.dispatchEvent(new Ctor(type, Object.assign({ bubbles: true, cancelable: true, view: window, composed: true, isPrimary: true }, base, { buttons: (type === "pointerdown" || type === "mousedown") ? 1 : 0 })));
    }
    const t = document.elementFromPoint(cx, cy);
    return { tag: el.tagName, x: cx, y: cy, target_at_point: t ? t.tagName.toLowerCase() : null };
  })()`;
}

// v0.9.64 C Bug 6: fixed settle before a post-click probe — on a React page the click handler may not have
// flushed by the time we evaluate, producing a false verified:false (which the CLI turns into exit 1).
const PROBE_SETTLE_MS = 75;

async function runInTab(tabId, op, args, ctx) {
  ctx = ctx || {};
  await assertAttached(tabId);

  // v0.9.98 F1 Take-over belt: refuse every tab-driving op while the user holds control.
  // Duplicated at the dispatch paths (before gateIntercept, inline AND replay) for the
  // ordering rule — but this is the single choke point EVERY op flows through
  // (gate replay, panel exec, direct run), so a paused tab can never be driven.
  const perr = pausedError(tabId);
  if (perr) throw perr;

  // v0.9.106 C3: remember the banner identity when armed, so a long typing op can keep
  // re-arming the page-side presence (bannerRearm) instead of letting it idle out at 6 s.
  let bannerArmed = "";

  // v0.9.98 F1 "agent at work" banner: BANNER_OPS = GATED_OPS ∪ {scroll} (derived single
  // source, never hand-listed), armed when the hapi.banner config and the run frame both
  // allow it. The named "banner" hold is attached BEFORE the per-op cdp() block and kept
  // for the banner's whole visible lifetime (design fix (i)): the takeover binding stays
  // live exactly in the idle window where the user reaches for "Take over". The hold is
  // released by the banner's page-side self-timer reporting {a:"hide"} (fix (iv)).
  if (ctx.bannerOn !== false && BANNER_OPS.has(op) && await bannerCfgOn()) {
    bannerArmed = bannerWhoLabel(ctx.who, swTabAgent(tabId));
    await bannerArm(tabId, bannerWhoLabel(ctx.who, swTabAgent(tabId)), false);   // (T34 pins this exact call shape; bannerArmed caches the same value for the C3 re-arm)
  }

  // ---- CDR / trusted interaction ops ----
  if (op === "capture") {
    const dataUrl = await cdpScreenshot(tabId, { full: args.full, format: args.format, quality: args.quality });
    return { image: dataUrl, bytes: dataUrl.length - 22 };
  }
  if (op === "eval") {
    if (args.async) return await startAsyncEval(tabId, args.js, args.name);   // v0.9.62 Feature 2: non-blocking long-running script with a handle
    const value = await cdpEval(tabId, args.js);
    return { result: (typeof value === "object" && value !== null)
      ? JSON.stringify(value).slice(0, 20000)
      : String(value).slice(0, 20000) };
  }
  if (op === "click") {
    // ATOMIC single debugger session: read center -> (optional) animate fake
    // cursor -> trusted CDP click -> (optional) pulse. One attach/detach so no
    // SW drop can land between the animation and the real input.
    // v0.9.62: --synthetic swaps the trusted CDP input for an untrusted JS pointer
    // sequence (works when trusted input is wedged — Bug 1, Etsy 2026-10-28);
    // --probe evaluates a truthy expression after the click and reports verified.
    return await cdp(tabId, async () => {
      let out;
      if (args.synthetic) {
        const center = await cdpEvalRaw(tabId, `(async () => {
          const el = document.querySelector(${JSON.stringify(args.selector)});
          if (!el) ${notFound(args.selector)};
          el.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 60));
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width/2, y: r.y + r.height/2 };
        })()`);
        if (cursorEnabled(args)) await visualCursorMove(tabId, center.x, center.y, args.cursor_speed);
        const s = await cdpEvalRaw(tabId, syntheticClickExpr(`document.querySelector(${JSON.stringify(args.selector)})`));
        if (cursorEnabled(args)) await visualCursorPulse(tabId, center.x, center.y, args.cursor_speed);
        out = { clicked: s.tag, selector: args.selector, center: { x: center.x, y: center.y }, via: "synthetic" };
      } else {
        const center = await cdpEvalRaw(tabId, `(async () => {
          const el = document.querySelector(${JSON.stringify(args.selector)});
          if (!el) ${notFound(args.selector)};
          el.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 60));
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width/2, y: r.y + r.height/2, tag: el.tagName };
        })()`);
        // v0.9.98 F2a: cdpClickSeqFull (explicit button state + timestamps) — some pages
        // never register the 3 bare events. F2b: covered_by hit-test guard — if an
        // overlay steals the point, the result names the REAL recipient (diagnosis only;
        // the click still lands, React delegation often rescues it).
        const hitGuard = await cdpEvalRaw(tabId, hitTestGuardExpr(`document.querySelector(${JSON.stringify(args.selector)})`, center.x, center.y));
        if (cursorEnabled(args)) await visualCursorMove(tabId, center.x, center.y, args.cursor_speed);
        await cdpClickSeqFull(tabId, center.x, center.y);
        if (cursorEnabled(args)) await visualCursorPulse(tabId, center.x, center.y, args.cursor_speed);
        out = { clicked: center.tag, selector: args.selector, center: { x: center.x, y: center.y }, via: "cdp" };
        if (hitGuard && hitGuard.covered_by) out.covered_by = hitGuard.covered_by;
      }
      if (args.probe) { await new Promise((r) => setTimeout(r, PROBE_SETTLE_MS)); Object.assign(out, await evalProbe(tabId, String(args.probe))); }   // v0.9.64 C Bug 6: let the page's handler flush before probing
      return out;
    });
  }
  if (op === "click_xy") {
    // v0.9.62: --synthetic resolves elementFromPoint and fires an untrusted JS pointer
    // sequence on it (the path that saved the Etsy takedown); --probe verifies effect.
    return await cdp(tabId, async () => {
      let out;
      if (args.synthetic) {
        // v0.9.63 T3 Bug 1: pass the requested point so the sequence fires at exactly (x,y),
        // not the resolved element's bounding-box center; target_at_point exposes a miss.
        const pt = { x: Number(args.x), y: Number(args.y) };
        const s = await cdpEvalRaw(tabId, syntheticClickExpr(`document.elementFromPoint(${pt.x}, ${pt.y})`, pt));
        out = { clicked: s.tag, target_at_point: s.target_at_point, clicked_xy: { x: args.x, y: args.y }, via: "synthetic" };
      } else {
        // v0.9.98 F2a: SeqFull here too. The resolver is elementFromPoint — the guard is
        // a tautological pass for coordinate clicks (nothing "intended" to contradict),
        // kept uniform so all four verbs share the shape; diagnosis for xy stays in
        // synthetic mode's target_at_point.
        const hitGuard = await cdpEvalRaw(tabId, hitTestGuardExpr(`document.elementFromPoint(${Number(args.x)}, ${Number(args.y)})`, Number(args.x), Number(args.y)));
        if (cursorEnabled(args)) await visualCursorMove(tabId, args.x, args.y, args.cursor_speed);
        await cdpClickSeqFull(tabId, args.x, args.y);
        if (cursorEnabled(args)) await visualCursorPulse(tabId, args.x, args.y, args.cursor_speed);
        out = { clicked_xy: { x: args.x, y: args.y }, via: "cdp" };
        if (hitGuard && hitGuard.covered_by) out.covered_by = hitGuard.covered_by;
      }
      if (args.probe) { await new Promise((r) => setTimeout(r, PROBE_SETTLE_MS)); Object.assign(out, await evalProbe(tabId, String(args.probe))); }   // v0.9.64 C Bug 6: let the page's handler flush before probing
      return out;
    });
  }
  if (op === "drag") {
    // v0.9.80 TRUSTED mouse drag — the missing piece for dnd-kit / sortable grids (SPEC_drag_op_2026-11-20).
    // The ENTIRE gesture (hover → press → stepped move → jitter/hold → release → verify) lives in ONE cdp()
    // block: a single debugger hold spans the whole gesture, so no inter-op attach/detach or eval interleaves
    // between press and release — the churn that killed the keyboard-sensor drag. Trusted CDP mouse events
    // generate trusted PointerEvents the dnd-kit PointerSensor accepts (synthetic eval PointerEvents are
    // ignored). Activation requires a real pointer-DOWN (buttons:1) AND >=8px of movement, so the path is
    // stepped (~12px/step, never a single jump). When source+target are dnd-kit sortables
    // ([aria-roledescription="sortable"]) the pointer is routed through EACH crossed slot's center so sortable
    // siblings reorder as the pointer passes them (a straight jump across row boundaries lands in the wrong
    // row). Verified by the source item's DOM index before/after, plus an optional truthy --probe.
    if (!(args.from_selector || args.from_xy)) throw new Error("drag needs --from <selector> or --from-xy x,y");
    if (!(args.to_selector || args.to_xy)) throw new Error("drag needs --to <selector> or --to-xy x,y");
    const stepDelay = Math.max(0, Math.min(Number(args.step_delay) || 60, 400));
    const holdMs = Math.max(0, Math.min(Number(args.hold_ms) || 300, 2000));
    const showCursor = cursorEnabled(args);
    const cspeed = args.cursor_speed || 1.0;
    return await cdp(tabId, async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const fxy = args.from_xy || null, txy = args.to_xy || null;
      const srcSel = args.from_selector ? String(args.from_selector) : null;
      const tgtSel = args.to_selector ? String(args.to_selector) : null;
      // 1) Resolve endpoints + (for a sortable grid) the crossed-slot waypoint centers, IN-PAGE, same session.
      const plan = await cdpEvalRaw(tabId, `(async () => {
        const SRC = ${srcSel ? `document.querySelector(${JSON.stringify(srcSel)})` : `document.elementFromPoint(${Number(fxy.x)}, ${Number(fxy.y)})`};
        if (!SRC) throw new Error(${JSON.stringify("drag: --from " + (srcSel ? "selector not found: " + srcSel : "xy hit no element"))});
        const TGT = ${tgtSel ? `document.querySelector(${JSON.stringify(tgtSel)})` : `document.elementFromPoint(${Number(txy.x)}, ${Number(txy.y)})`};
        if (!TGT) throw new Error(${JSON.stringify("drag: --to " + (tgtSel ? "selector not found: " + tgtSel : "xy hit no element"))});
        const ctr = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
        SRC.scrollIntoView({ block: "center", inline: "center" });
        TGT.scrollIntoView({ block: "center", inline: "center" });
        await new Promise((r) => setTimeout(r, 80));
        const items = [...document.querySelectorAll('[aria-roledescription="sortable"]')];
        const sortableOf = (el) => items.indexOf(el) >= 0 ? el : items.find((it) => it.contains(el)) || null;
        const sig = (el) => el.getAttribute('data-id') || el.id || el.getAttribute('aria-label')
          || (el.querySelector && el.querySelector('img') && el.querySelector('img').alt) || (el.textContent || '').trim().slice(0, 80);
        const sIt = sortableOf(SRC), tIt = sortableOf(TGT);
        let route = [], from_idx = -1, to_idx = -1, from_sig = '';
        if (sIt && tIt && items.length >= 2 && sIt !== tIt) {
          from_idx = items.indexOf(sIt); to_idx = items.indexOf(tIt); from_sig = sig(sIt);
          const lo = Math.min(from_idx, to_idx), hi = Math.max(from_idx, to_idx);
          route = items.slice(lo, hi + 1).map(ctr);
        }
        return { from: ctr(SRC), to: ctr(TGT), route, from_idx, to_idx, from_sig, item_count: items.length };
      })()`);
      // 2) Dense pointer path: the crossed-slot waypoint path, or a straight from→to line, sub-stepped ~12px.
      const path = (plan.route && plan.route.length >= 2) ? plan.route : [plan.from, plan.to];
      const pts = [];
      for (let i = 0; i < path.length - 1; i++) {
        const a = path[i], b = path[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 12));
        for (let s = 0; s <= n; s++) pts.push({ x: Math.round(a.x + (b.x - a.x) * s / n), y: Math.round(a.y + (b.y - a.y) * s / n) });
      }
      // 3) The gesture — one held session; buttons:1 on every down-move so dnd-kit sees an active drag.
      if (showCursor) await visualCursorMove(tabId, plan.from.x, plan.from.y, cspeed);
      await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: plan.from.x, y: plan.from.y, button: "none", buttons: 0 });
      await sleep(40);
      await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: plan.from.x, y: plan.from.y, button: "left", buttons: 1, clickCount: 1 });
      await sleep(60);
      for (const p of pts) { await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, button: "left", buttons: 1 }); await sleep(stepDelay); }
      // collision settle: micro-jitter at the target so dnd-kit lands on the target droppable.
      const fx = Math.round(plan.to.x), fy = Math.round(plan.to.y);
      for (const d of [[-3, 0], [3, 0], [0, -2]]) { await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: fx + d[0], y: fy + d[1], button: "left", buttons: 1 }); await sleep(60); }
      await sleep(holdMs);
      await cdpSend(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: fx, y: fy, button: "left", buttons: 0, clickCount: 1 });
      if (showCursor) await visualCursorMove(tabId, fx, fy, cspeed);
      // 4) Verify: did the source item land in the target slot? (+ optional truthy probe).
      await sleep(500);
      const after = await cdpEvalRaw(tabId, `(() => {
        const items = [...document.querySelectorAll('[aria-roledescription="sortable"]')];
        const sig = (el) => el.getAttribute('data-id') || el.id || el.getAttribute('aria-label')
          || (el.querySelector && el.querySelector('img') && el.querySelector('img').alt) || (el.textContent || '').trim().slice(0, 80);
        return items.findIndex((el) => sig(el) === ${JSON.stringify(plan.from_sig || "\u0000never-match")});
      })()`);
      let verified = (plan.from_idx >= 0 && plan.to_idx >= 0) ? (after === plan.to_idx) : true;
      const out = { via: "cdp-drag", from: plan.from, to: plan.to, move_steps: pts.length, item_count: plan.item_count,
                    from_idx: plan.from_idx, to_idx: plan.to_idx, idx_after: after, verified };
      if (args.probe) { const pv = await evalProbe(tabId, String(args.probe)); Object.assign(out, pv); if (pv.verified === false || pv.probe_error) verified = false; }
      out.verified = verified;
      return out;
    });
  }
  if (op === "click_and_verify") {
    // ATOMIC click + verify in ONE debugger session: dispatch a trusted CDP
    // click at the element center, then read back activeElement + URL so "did
    // that click land?" is answered by the op itself instead of a follow-up eval.
    // v0.9.62: with --probe, verification becomes EFFECT-based — if the probe is
    // falsy after the CDP click (trusted input wedged), we auto-retry with an
    // untrusted JS pointer sequence and report which path worked (via).
    const sel = args.selector;
    if (!sel) throw new Error("click_and_verify needs a selector");
    return await cdp(tabId, async () => {
      const before = await cdpEvalRaw(tabId, `(() => ({ url: location.href }))()`);
      const center = await cdpEvalRaw(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) ${notFound(sel)};
        el.scrollIntoView({ block: "center" }); return true;
      })()`);
      void center;
      await new Promise((r) => setTimeout(r, 60));
      const c = await cdpEvalRaw(tabId, `(() => {
        const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      // v0.9.98 F2a/F2b: SeqFull + covered_by guard (same contract as click).
      const hitGuard = await cdpEvalRaw(tabId, hitTestGuardExpr(`document.querySelector(${JSON.stringify(sel)})`, c.x, c.y));
      if (cursorEnabled(args)) await visualCursorMove(tabId, c.x, c.y, args.cursor_speed);
      await cdpClickSeqFull(tabId, c.x, c.y);
      if (cursorEnabled(args)) await visualCursorPulse(tabId, c.x, c.y, args.cursor_speed);
      // give the page a beat to react (navigation / focus change)
      const waitMs = args.wait_ms ? Math.min(args.wait_ms, 3000) : 250;
      await new Promise((r) => setTimeout(r, waitMs));
      const after = await cdpEvalRaw(tabId, `(() => {
        const ae = document.activeElement || {};
        return { url: location.href,
                 activeEl: (ae.tagName ? ae.tagName.toLowerCase() : "none") + (ae.id ? "#" + ae.id : ""),
                 hasFocus: !!document.hasFocus() };
      })()`);
      const out = { clicked: sel, center: c, before_url: before && before.url, after_url: after && after.url,
               url_changed: !!(before && after && before.url !== after.url),
               activeEl: after && after.activeEl, hasFocus: after && after.hasFocus };
      if (hitGuard && hitGuard.covered_by) out.covered_by = hitGuard.covered_by;   // v0.9.98 F2b
      if (!args.probe) { out.via = "cdp-atomic"; return out; }   // legacy behavior unchanged without a probe
      const attempts = ["cdp"];
      let pv = await evalProbe(tabId, String(args.probe));
      if (pv.probe_error) { Object.assign(out, pv); out.via = "cdp-atomic"; return out; }  // probe itself broken — report, no fallback
      if (pv.verified) { out.via = "cdp"; Object.assign(out, pv); return out; }
      // v0.9.63 T3 Bug 2: ONE guard read BEFORE the synthetic retry. On a slow SPA the real CDP click can land
      // just after the probe — an unconditional retry would double-toggle (checkbox flips back off, save
      // double-submits). If the page navigated or the element is gone, clicking again is wrong / meaningless.
      const guard = await cdpEvalRaw(tabId, `(() => {
        const ae = document.activeElement || {};
        return { url: location.href, present: !!document.querySelector(${JSON.stringify(sel)}),
                 activeEl: (ae.tagName ? ae.tagName.toLowerCase() : "none") + (ae.id ? "#" + ae.id : "") };
      })()`);
      if (guard && before && guard.url !== before.url) {   // the click navigated — but a bounce to /login or an error page also changes the URL
        Object.assign(out, pv);   // keep the pre-retry probe's diagnostics for a human
        out.after_url = guard.url; out.activeEl = guard.activeEl; out.url_changed = true;
        out.via = "cdp"; out.skipped_retry = "url_changed";
        // v0.9.65 C Bug 2: URL change is INFERRED success, not proof — an expired session bouncing to /login or a hash
        // rewrite also changes it. Re-run the probe once (the page has settled by now) and let IT decide; never claim
        // success the caller's own probe denies (v0.9.64 C forced verified:true here, which masked exactly those cases).
        const pv2 = await evalProbe(tabId, String(args.probe));
        Object.assign(out, pv2);   // verified/value/value_type/probe_error follow the SETTLED probe; out.value survives if it errors
        if (!pv2.verified && !pv2.probe_error) out.inferred_success = "url_changed";   // guard saw a change; the probe still says no
        return out;
      }
      if (guard && guard.present === false) {              // element gone — clicking again is meaningless; but a React re-render that remounts it also removes it
        Object.assign(out, pv);   // keep the pre-retry probe's diagnostics for a human
        out.activeEl = guard.activeEl;
        out.via = "cdp"; out.skipped_retry = "element_gone";
        // v0.9.65 C Bug 2: element-gone is INFERRED success, not proof — re-run the probe once (the page has settled by
        // now) and let IT decide; never claim success the caller's own probe denies.
        const pv2 = await evalProbe(tabId, String(args.probe));
        Object.assign(out, pv2);   // verified/value/value_type/probe_error follow the SETTLED probe; out.value survives if it errors
        if (!pv2.verified && !pv2.probe_error) out.inferred_success = "element_gone";   // guard saw it gone; the probe still says no
        return out;
      }
      // CDP input had no effect (trusted input wedged) — retry with an untrusted JS pointer sequence.
      try {
        await cdpEvalRaw(tabId, syntheticClickExpr(`document.querySelector(${JSON.stringify(sel)})`));
      } catch (e) {
        // v0.9.64 C Bug 2: the element can vanish between the guard read and this retry — report it instead of
        // throwing away the whole op; the pre-retry probe's verdict stands (the click was NOT verified).
        Object.assign(out, pv);   // keep the probe diagnostics for a human
        out.synthetic_error = String((e && e.message) || e);
        out.attempts = attempts;  // ["cdp"] — the synthetic attempt never fired
        out.via = "cdp";
        return out;
      }
      attempts.push("synthetic");
      await new Promise((r) => setTimeout(r, waitMs));
      pv = await evalProbe(tabId, String(args.probe));
      Object.assign(out, pv);
      // v0.9.63 T3 Bug 2: re-read AFTER the fallback (success OR failure) so the report describes the
      // post-fallback page — a synthetic click can navigate or move focus after `after` was captured.
      const after2 = await cdpEvalRaw(tabId, `(() => {
        const ae = document.activeElement || {};
        return { url: location.href,
                 activeEl: (ae.tagName ? ae.tagName.toLowerCase() : "none") + (ae.id ? "#" + ae.id : ""),
                 hasFocus: !!document.hasFocus() };
      })()`);
      if (after2) {
        out.after_url = after2.url; out.activeEl = after2.activeEl; out.hasFocus = after2.hasFocus;
        out.url_changed = !!(before && before.url !== after2.url);
      }
      out.attempts = attempts;
      out.via = (pv.verified === true && !pv.probe_error) ? "synthetic" : "cdp+synthetic";   // neither verified → agent sees both failed
      return out;
    });
  }
  // v0.9.98 F2: --cadence is the CLI/MCP alias for --speed; normalize once here so
  // every typed verb reads ONE key (speed wins when both are sent).
  const typeSpeed = (args.speed !== undefined && args.speed !== null) ? args.speed
                  : (args.cadence !== undefined && args.cadence !== null) ? args.cadence : undefined;
  // v0.9.98 F2: `type` and `type_in` share ONE atomic focus->clear->type->readback
  // path. Real per-key events are the DEFAULT (human-visible caret + page keydown
  // handlers); fast:true opts back into instant insertText, speed scales the cadence
  // (0 = no pauses). BEHAVIOR CHANGE for `type`: it now does VERIFIED focus (glide
  // cursor + focus click + pulse) and fails with needs_user_click (nonzero CLI exit)
  // instead of silently typing into whatever had focus. `type` keeps its legacy
  // no-clear default (clear defaults true only for type_in).
  if (op === "type" || op === "type_in") {
    const sel = args.selector;
    if (!sel) throw new Error(op + " needs a selector");
    return await cdp(tabId, async () => {   // v0.9.106 C6: noReplay below — a heal must not re-run the char loop
      // Visual cursor ON by default (missing = animate; only explicit false disables):
      // glide to the field as its focus click lands, pulse once focus is verified.
      const showCursor = cursorEnabled(args);
      let cx, cy;
      const fs = await cdpFocusVerified(tabId, sel, {
        focusWindow: !!args.focus_window,
        onCenter: showCursor ? (x, y) => { cx = x; cy = y; return visualCursorMove(tabId, x, y, args.cursor_speed); } : undefined
      });
      if (!fs.focused) {
        // Distinct, machine-readable failure: the agent can say "click this field".
        throw Object.assign(
          new Error("focus_failed_unfocused_window: could not focus " + sel +
                    " (activeElement=" + fs.activeEl + ", hasFocus=" + fs.hasFocus + "). " +
                    "The Chrome window is likely unfocused — click into the field once, then retry."),
          { needs_user_click: true, target_selector: sel, focused: fs.focused, activeEl: fs.activeEl, hasFocus: fs.hasFocus }   // v0.9.63 T4: carry focused so the agent can tell "wrong element" from "no move"
        );
      }
      if (showCursor && cx != null) await visualCursorPulse(tabId, cx, cy, args.cursor_speed);
      const text = String(args.text || "");
      // v0.9.103: `type` keeps its DOCUMENTED no-clear default (it silently WIPED existing
      // drafts before — the old expression cleared unless clear was explicitly false, and
      // `type` never sent that key). `type_in` keeps replace-by-default. CLI: --clear for
      // type, --no-clear for type_in.
      const doClear = op === "type" ? args.clear === true : args.clear !== false;
      if (doClear) {
        await cdpChord(tabId, "ctrl+a");            // select-all (real chord: hold ctrl, tap a)
        await cdpKeySeq(tabId, "Backspace");        // delete selection
      }
      let typedVia = "none";
      let tRes = { typed: text.length };
      if (text.length && !args.fast) {
        tRes = await cdpTypeRealKeys(tabId, text, 0, { speed: typeSpeed, rid: ctx.rid, touch: !!bannerArmed, touchWho: bannerArmed }) || tRes;   // real keydown/char/keyup per char, human cadence; stops at a user Take over (v0.9.103); rid-exact cancel (v0.9.106 C2); banner re-armed while typing (v0.9.106 C3)
        typedVia = "real-keys";
      } else if (text.length) {
        await cdpInsertTextRaw(tabId, text);           // fast path (no key events)
        typedVia = "fast";
      }
      const readback = await fieldReadback(tabId, sel);
      // v0.9.98 F2: metadata reports `fast` (NOT `real_keys`) — inverted semantics of
      // the old field, so the report never lies about the new default.
      return { typed: !tRes.paused_midway, chars: tRes.typed, fast: !!args.fast,
               ...(tRes.paused_midway ? { paused_midway: true, chars_requested: text.length,
                                          ...(tRes.cancelled ? { cancelled: true } : {}) } : {}),   // v0.9.104: cancelled vs human-pause distinguished for the CLI retry contract
               selector: sel, focus_via: fs.via_focus || "cdp-click", typed_via: typedVia,
               readback, via: "cdp-atomic" };
    }, { noReplay: true });
  }
  if (op === "type_focused") {
    // Trusted CDP typing into the currently-focused element — no in-page JS,
    // so frameworks (Canva/React) that ignore synthetic input events still get
    // real text. Use after a trusted click that focused the target.
    // v0.9.98 F2: real per-key events + cadence by DEFAULT; fast:true = insertText.
    const text = String(args.text || "");
    const tRes = (await cdpType(tabId, text, { fast: !!args.fast, speed: typeSpeed, rid: ctx.rid, touch: !!bannerArmed, touchWho: bannerArmed })) || { typed: text.length };   // v0.9.106 C2: rid rides opts -> rid-exact cancel inside the wrapper's session
    return { typed: !tRes.paused_midway, chars: tRes.typed, fast: !!args.fast,   // v0.9.103: stops at a user Take over, reports how much landed
             ...(tRes.paused_midway ? { paused_midway: true, chars_requested: text.length,
                                        ...(tRes.cancelled ? { cancelled: true } : {}) } : {}),   // v0.9.104: op_cancel stop
             typed_via: (!text.length ? "none" : args.fast ? "fast" : "real-keys"), via: "cdp" };
  }
  if (op === "form_fill") {
    // ATOMIC multi-field fill in ONE debugger session: focus+type each field
    // back-to-back. fields = [{selector, text, clear?, fast?}]. Each field's
    // focus is VERIFIED; a field that can't be focused (unfocused window) raises
    // needs_user_click instead of silently no-oping the rest.
    // v0.9.98 F2: real keys + human cadence by DEFAULT (per-field fast:true opts that
    // field into instant insertText — POD bulk fills); args.speed scales the cadence
    // for every field (0 = real keys with zero pauses); covered_by guard per field.
    const fields = Array.isArray(args.fields) ? args.fields : [];
    if (!fields.length) throw new Error("form_fill needs a non-empty fields array");
    return await cdp(tabId, async () => {   // v0.9.106 C6: noReplay below — a heal must not re-run the fill
      const out = [];
      const fs25 = fields.slice(0, 25);
      for (let fi = 0; fi < fs25.length; fi++) {
        const f = fs25[fi];
        // v0.9.103: a Take over mid-fill stops at the FIELD BOUNDARY — the rest of a
        // 25-field form never fills after the human grabbed the tab.
        if (swPaused.has(Number(tabId))) { for (let j = fi; j < fs25.length; j++) out.push({ selector: fs25[j].selector, skipped: true, reason: "paused_midway" }); break; }   // v0.9.106 C4: rows for ALL untouched fields (remaining must be complete)
        // v0.9.104: same field-boundary stop for op_cancel (client gave up / died).
        if (opCancelled(tabId, ctx.rid)) { for (let j = fi; j < fs25.length; j++) out.push({ selector: fs25[j].selector, skipped: true, reason: "cancelled" }); break; }   // v0.9.106 C2: rid-exact
        if (!f || !f.selector) throw new Error("each field needs a selector: " + JSON.stringify(f));
        // v0.9.98 F2b: covered_by guard BEFORE focusing — pre-measure the field center,
        // then test the point (cdpFocusVerified re-scrolls; the second measure is a no-op).
        let coveredBy = null;
        const fc = await cdpEvalRaw(tabId, `(async () => {
          const el = document.querySelector(${JSON.stringify(f.selector)});
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 60));
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
        if (fc && fc.x != null) {
          const hitGuard = await cdpEvalRaw(tabId, hitTestGuardExpr(`document.querySelector(${JSON.stringify(f.selector)})`, fc.x, fc.y));
          if (hitGuard && hitGuard.covered_by) coveredBy = hitGuard.covered_by;
        }
        // Visual cursor ON by default per field (missing = animate; only explicit false disables).
        const showCursor = cursorEnabled(args);
        let cx, cy;
        const fs = await cdpFocusVerified(tabId, f.selector, {
          focusWindow: !!args.focus_window,
          onCenter: showCursor ? (x, y) => { cx = x; cy = y; return visualCursorMove(tabId, x, y, args.cursor_speed); } : undefined
        });
        if (!fs.focused) {
          throw Object.assign(
            new Error("focus_failed_unfocused_window: could not focus " + f.selector +
                      " (activeElement=" + fs.activeEl + ", hasFocus=" + fs.hasFocus + "). " +
                      "The Chrome window is likely unfocused — click into the field once, then retry."),
            { needs_user_click: true, target_selector: f.selector, focused: fs.focused, activeEl: fs.activeEl, hasFocus: fs.hasFocus }   // v0.9.63 T4: carry focused so the agent can tell "wrong element" from "no move"
          );
        }
        if (showCursor && cx != null) await visualCursorPulse(tabId, cx, cy, args.cursor_speed);
        const text = String(f.text || "");
        if (f.clear !== false) {
          await cdpChord(tabId, "ctrl+a");
          await cdpKeySeq(tabId, "Backspace");
        }
        let tRes = { typed: text.length };
        if (text.length && !(f.fast || args.fast)) tRes = await cdpTypeRealKeys(tabId, text, 0, { speed: typeSpeed, rid: ctx.rid, touch: !!bannerArmed, touchWho: bannerArmed }) || tRes;   // v0.9.98 F2: default real keys + cadence (op-level fast = all fields); v0.9.106 C4: the STOP REPORT is captured (pre-fix: DISCARDED)
        else if (text.length) await cdpInsertTextRaw(tabId, text);
        const stopped = !!tRes.paused_midway;   // human pause OR op_cancel, mid-field (v0.9.106 C4)
        const rb = await fieldReadback(tabId, f.selector);
        out.push({ selector: f.selector, chars: stopped ? tRes.typed : text.length,   // v0.9.106 C4: chars is the REAL landed count on a stop (pre-fix: always text.length — a lie)
                   ...(stopped ? { stopped: true, paused_midway: true, chars_requested: text.length, ...(tRes.cancelled ? { cancelled: true } : {}) } : {}),
                   fast: !!(f.fast || args.fast),   // v0.9.103: op-level --fast was mis-reported as false when only the op set it
                   focus_via: fs.via_focus || "cdp-click", readback: rb, ...(coveredBy ? { covered_by: coveredBy } : {}) });
        if (stopped) {
          // v0.9.106 C4: a mid-field stop ends the fill — every LATER field gets an honest
          // skipped row (pre-fix: the loop just stopped, hiding all fields past next+1).
          const reason = tRes.cancelled ? "cancelled" : "paused_midway";
          for (let j = fi + 1; j < fs25.length; j++) out.push({ selector: fs25[j].selector, skipped: true, reason });
          break;
        }
      }
      // v0.9.106 C4: partial fills report the TRUTH: how many fields completed, how many
      // CHARS actually landed (top-level int — hapi_cli's typed_so_far reads data["chars"]),
      // cancelled vs human-pause whenever ANY field stopped, and ALL untouched fields.
      const stoppedRow = out.find((x) => x.stopped);
      const skippedRows = out.filter((x) => x.skipped);
      const partial = !!stoppedRow || skippedRows.length > 0;
      const wasCancelled = !!(stoppedRow && stoppedRow.cancelled) || skippedRows.some((x) => x.reason === "cancelled");
      const landed = out.reduce((n, x) => n + (x.skipped ? 0 : (x.chars || 0)), 0);
      return { filled: out.filter((x) => !x.skipped && !x.stopped).length, fields: out,
               ...(partial ? {
                 ...(wasCancelled ? { cancelled: true } : { paused_midway: true }),
                 chars: landed,
                 chars_requested: fs25.reduce((n, x) => n + String((x && x.text) || "").length, 0),
                 remaining: out.filter((x) => x.skipped || x.stopped).map((x) => x.selector),   // ALL untouched fields (stopped one inclusive)
               } : {}),
               via: "cdp-atomic" };
    }, { noReplay: true });
  }
  if (op === "dom_click") {
    // React/Canva buttons often don't fire on CDP mouse events. Two modes:
    //   --label : aria-label match on button/[role=button] (original behavior)
    //   --text  : match ANY element by trimmed innerText (deepest, fewest-children
    //             wins) — fixes plain-div buttons like higgsfield's GENERATE.
    // Click path: trusted CDP click at center first, then JS el.click() fallback;
    // report which mode matched and that both paths were attempted.
    const label = args.label || "";
    const text = String(args.text || "").trim();
    let matchMode = "selector", finder;
    if (args.selector) {
      matchMode = "selector";
      finder = `document.querySelector(${JSON.stringify(args.selector)})`;
    } else if (text) {
      matchMode = "text";
      // Deepest element whose trimmed innerText equals the target text.
      finder = `(function(){const want=${JSON.stringify(text)};let best=null,bd=-1,bk=1e9;for(const e of document.querySelectorAll("*")){if(e.closest&&e.closest("[data-hapi-overlay]"))continue;if(!e.innerText)continue;const t=e.innerText.trim();if(t!==want)continue;let d=0,n=e;while(n.parentElement){d++;n=n.parentElement;}const k=e.children.length;if(d>bd||(d===bd&&k<bk)){best=e;bd=d;bk=k;}}return best;})()`;   // v0.9.98 F1: overlay guard — dom_click --text can never match/click the banner
    } else if (label) {
      matchMode = "label";
      finder = `Array.from(document.querySelectorAll('button,[role="button"]')).filter(e=>!(e.closest&&e.closest("[data-hapi-overlay]"))).find(e=>(e.getAttribute("aria-label")||"").toLowerCase().includes(${JSON.stringify(String(label).toLowerCase())}))`;   // v0.9.98 F1: same guard for --label
    } else {
      matchMode = "default-submit";
      finder = `document.querySelector('button[aria-label="Submit"],[role="button"][aria-label="Submit"]')`;
    }

    // ATOMIC single debugger session (same pattern as the other click ops): find
    // center -> animate cursor -> trusted CDP click + pulse -> JS .click() fallback.
    // One attach/detach so no SW drop can land mid-animation, and cdpEvalRaw needs
    // an active attach anyway. Visual cursor ON by default (missing = animate; only
    // explicit show_cursor:false disables).
    return await cdp(tabId, async () => {
      const showCursor = cursorEnabled(args);
      let cdpOk = false;
      let domCoveredBy = null;   // v0.9.98 F2b: covered_by diagnosis from the trusted attempt
      try {
        const center = await cdpEvalRaw(tabId, `(async () => {
          const el = ${finder};
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          await new Promise(r => setTimeout(r, 60));   // let the scroll settle before measuring
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
        if (center && center.x != null) {
          // v0.9.98 F2a/F2b: SeqFull + covered_by guard around the trusted attempt.
          const hitGuard = await cdpEvalRaw(tabId, hitTestGuardExpr(finder, center.x, center.y));
          if (hitGuard && hitGuard.covered_by) domCoveredBy = hitGuard.covered_by;
          if (showCursor) await visualCursorMove(tabId, center.x, center.y, args.cursor_speed);
          await cdpClickSeqFull(tabId, center.x, center.y);
          if (showCursor) await visualCursorPulse(tabId, center.x, center.y, args.cursor_speed);
          cdpOk = true;
        }
      } catch (_) {}

      // 2. JS .click() fallback — React handlers usually fire on synthetic click.
      const jsResult = await cdpEvalRaw(tabId, `(() => {
        const el = ${finder};
        if (!el) return "not_found";
        if (typeof el.click !== "function") return "no_click_fn";
        el.click(); return "clicked";
      })()`);

      let result;
      if (jsResult === "clicked") result = cdpOk ? "clicked_cdp+js" : "clicked_js_fallback";
      else if (jsResult === "not_found") result = "not_found";
      else result = cdpOk ? "cdp_only" : "no_click_fn";
      const out = { result, match_mode: matchMode, cdp_attempted: cdpOk, via: "dom" };
      if (domCoveredBy) out.covered_by = domCoveredBy;   // v0.9.98 F2b
      return out;
    });
  }
  if (op === "press") {
    // Real key event sequence. --key may be a single key ("Enter", "a") or a
    // CHORD ("ctrl+a", "shift+tab"); --modifiers adds held modifiers to a
    // single key (comma list: alt,ctrl,shift,meta -> CDP bitmask).
    if (String(args.key || "").includes("+")) {
      await cdp(tabId, () => cdpChord(tabId, args.key));
      return { pressed: args.key, via: "cdp-chord" };
    }
    let mods = 0;
    for (const m of String(args.modifiers || "").split(",")) {
      const k = m.trim().toLowerCase();
      if (k === "alt") mods |= 1; else if (k === "ctrl" || k === "control") mods |= 2;
      else if (k === "shift") mods |= 4; else if (k === "meta" || k === "cmd") mods |= 8;
    }
    await cdpKey(tabId, args.key, mods);
    return { pressed: args.key, modifiers: mods, via: "cdp-realkeys" };
  }
  if (op === "navigate") {
    await cdp(tabId, async () => { await cdpSend(tabId, "Page.navigate", { url: args.url }); });
    return { navigating: args.url, via: "cdp" };
  }
  if (op === "logs") {
    // Console + network + navigation captured during our debugger sessions.
    // `clear` empties the buffers after reading.
    const b = dbgBuf(tabId);
    const out = {
      console: b.console.slice(-(args.limit || 30)),
      net: b.net.slice(-(args.limit || 30)).map(({ id, ...rest }) => rest),
      nav: b.nav.slice(),
    };
    if (args.clear) { b.console.length = 0; b.net.length = 0; b.nav.length = 0; }
    return out;
  }
  if (op === "netlog") {
    // v0.9.62 Feature 1: persistent per-tab network journal — method/url/status/timing for
    // every request seen while we own the debugger, surviving page reloads. Reading it ARMS
    // continuous capture on this tab (persistent attach; the yellow debugging bar stays up)
    // so XHRs BETWEEN ops are captured too — that's the window `logs` never saw. --disarm releases.
    if (args.disarm) { await netDisarm(tabId); return { tabId: Number(tabId), armed: false, disarmed: true }; }
    const wasArmed = holdHas(tabId, "net");   // v0.9.63 T1: reason-scoped — an eval's hold is NOT netlog arming
    if (!wasArmed) await netArm(tabId);   // auto-arm on read (documented in CLI help)
    let entries = netBuf(tabId).slice();
    if (args.since != null && args.since !== "") { const sinceMs = Number(args.since) * 1000; if (!isNaN(sinceMs)) entries = entries.filter((e) => Date.now() - e.ts <= sinceMs); }
    // v0.9.63 T4: an explicit --type must match explicitly — untyped entries no longer slip through the filter (no type given → unchanged, everything returned).
    if (args.type) { const want = String(args.type).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean); if (want.length) entries = entries.filter((e) => want.includes(String(e.type || "").toUpperCase())); }
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), NET_CAP);
    return { tabId: Number(tabId), armed: true, auto_armed: !wasArmed, count: entries.length, returned: Math.min(limit, entries.length), net: entries.slice(-limit) };
  }
  if (op === "focus") {
    // v0.9.62 Feature 3: attempt .focus() and report whether activeElement ACTUALLY moved —
    // the one-call diagnostic for the dead-input bug class (Etsy 2026-10-28). Fails with a
    // structured error when focus didn't land, so agents get a machine-readable signal.
    const sel = args.selector;
    if (!sel) throw new Error("focus needs a selector");
    return await cdp(tabId, async () => {
      await cdpEvalRaw(tabId, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) ${notFound(sel)}; el.scrollIntoView({ block: "center" }); return true; })()`);
      await new Promise((r) => setTimeout(r, 40));
      await cdpEvalRaw(tabId, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el && typeof el.focus === "function") el.focus(); return true; })()`);
      await new Promise((r) => setTimeout(r, 60));
      const st = await focusState(tabId, sel);
      if (!st.focused) {
        throw Object.assign(
          new Error("focus_failed: activeElement did not move to " + sel + " (activeElement=" + st.activeEl + ", hasFocus=" + st.hasFocus + ") — page controls may be input-wedged; try `click --synthetic` or raw eval dispatchEvent"),
          { focused: false, target_selector: sel, activeEl: st.activeEl, hasFocus: st.hasFocus }
        );
      }
      return Object.assign({ selector: sel }, st, { via: "js-focus" });
    });
  }
  if (op === "upload_file") {
    // v0.9.70: set files on an <input type=file> via CDP DOM.setFileInputFiles — the only
    // way to drive a real file picker (trusted mouse/keyboard can't type a path into the
    // OS dialog). SW-side CDP op (chrome.debugger is invisible to in-page makeCommand), so
    // it lives in runInTab's dispatch, not the in-page switch.
    // args: {selector, files: [absolute paths]} — the debugger runs on the PAGE's machine,
    // so paths must resolve THERE (C:\Users\... on Windows, not the Pi's /mnt/... view).
    // ATOMIC per-op debugger session: validate -> RemoteObject -> setFileInputFiles ->
    // verify, one attach->cmd->detach (no persistent holds, same lifecycle as focus).
    const sel = args.selector;
    if (!sel) throw new Error("upload_file needs a selector");
    const files = Array.isArray(args.files) ? args.files.map((f) => String(f)).filter(Boolean) : [];
    if (!files.length) throw new Error("upload_file needs at least one file");
    return await cdp(tabId, async () => {
      // a. element exists AND is an INPUT[type=file] (returnByValue:true);
      //    notFound(sel) keeps the v0.9.63 quoted-throw — no raw selector interpolation.
      await cdpEvalRaw(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) ${notFound(sel)};
        if (el.tagName !== "INPUT" || String(el.getAttribute("type") || "text").toLowerCase() !== "file")
          throw new Error("not a file input");
        return true;
      })()`);
      // b. RemoteObject for the SAME element (returnByValue:false -> objectId).
      const ev = await cdpSend(tabId, "Runtime.evaluate", {
        expression: "document.querySelector(" + JSON.stringify(sel) + ")",
        returnByValue: false, awaitPromise: true
      });
      if (ev.exceptionDetails) throw new Error("eval exception: " + (ev.exceptionDetails.text || JSON.stringify(ev.exceptionDetails.exception || {})));
      const objectId = ev.result && ev.result.objectId;
      if (!objectId) throw new Error("upload_file: no RemoteObject for selector " + JSON.stringify(sel) + " (element changed between checks?)");
      // c. set the files. cdpEnsureInner only enables the domains we BUFFER events from
      //    (Runtime/Network/Log); no DOM events are buffered, but a best-effort DOM.enable
      //    follows the file's existing per-domain pattern before the DOM-domain call.
      try { await cdpSend(tabId, "DOM.enable", {}); } catch (_) {}
      await cdpSend(tabId, "DOM.setFileInputFiles", { objectId, files });
      // d. verify (returnByValue:true): the input's FileList count + names.
      const ver = await cdpEvalRaw(tabId, `(() => {
        const el = document.querySelector(${JSON.stringify(sel)});
        if (!el) return { files: 0, names: [] };
        return { files: el.files.length, names: Array.prototype.map.call(el.files, (f) => f.name) };
      })()`);
      return Object.assign({ selector: sel }, ver, { via: "cdp" });
    });
  }
  if (op === "wait_for") {
    // Poll in-page until the selector appears (or disappears with --gone).
    const sel = args.selector;
    if (!sel) throw new Error("wait_for needs a selector");
    const timeoutMs = Math.min(Math.max(args.timeout_ms || 10000, 500), 60000);
    const deadline = Date.now() + timeoutMs;
    let lastErr = "";
    while (Date.now() < deadline) {
      try {
        const found = await cdpEval(tabId, `!!document.querySelector(${JSON.stringify(sel)})`);
        if (!!found === !args.gone) return { found: !!found, selector: sel, waited_ms: Date.now() - (deadline - timeoutMs), via: "cdp" };
      } catch (e) { lastErr = String((e && e.message) || e); }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("wait_for timed out after " + timeoutMs + "ms for " + sel + (lastErr ? " (" + lastErr + ")" : ""));
  }
  if (op === "autocomplete_check") {
    // Higher-level read: what does the focused field's suggestion dropdown
    // currently show? Replaces giant eval blobs with a small, auto-approving
    // CLI arg. Returns the active element info + up to N visible suggestions.
    const n = Math.min(Math.max(args.limit || 8, 1), 25);
    return await cdpEval(tabId, `(() => {
      const cap = (s, m) => typeof s === "string" && s.length > m ? s.slice(0, m) + "…" : s;
      const ae = document.activeElement || {};
      const info = { tag: ae.tagName || null, id: ae.id || undefined, name: ae.name || undefined,
                     placeholder: ae.placeholder || undefined, value: ("value" in ae ? String(ae.value) : "").slice(0, 200),
                     ariaExpanded: ae.getAttribute && ae.getAttribute("aria-expanded") };
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return false;
        const st = getComputedStyle(el);
        return st.visibility !== "hidden" && st.display !== "none";
      };
      // v0.9.98 F1: our banner is a textbook candidate match (a visible strip of short
      // text rows) — skip any [data-hapi-overlay] subtree at every collection point.
      const ov = (el) => { try { return !!(el.closest && el.closest("[data-hapi-overlay]")); } catch (e) { return false; } };
      // Candidate suggestion containers: ARIA listboxes, aria-expanded popups,
      // and any visible element holding a handful of short text rows.
      const cands = new Set();
      document.querySelectorAll('[role="listbox"], [role="combobox"] [aria-expanded], ul[role="listbox"]').forEach((el) => { if (visible(el) && !ov(el)) cands.add(el); });
      // Elements with aria-haspopup that are expanded -> their popup target.
      const haspopup = ae.closest && ae.closest('[aria-haspopup]');
      if (haspopup && haspopup.getAttribute("aria-expanded") === "true" && haspopup.id) {
        const pop = document.getElementById(haspopup.getAttribute("aria-controls") || "");
        if (pop && visible(pop) && !ov(pop)) cands.add(pop);
      }
      // Fallback: visible containers with 2-30 short direct text rows.
      for (const el of document.querySelectorAll("ul, ol, div")) {
        if (!visible(el) || cands.has(el) || ov(el)) continue;
        const kids = Array.from(el.children).filter((c) => visible(c));
        if (kids.length >= 2 && kids.length <= 30) {
          const texts = kids.map((k) => (k.innerText || "").trim()).filter(Boolean);
          if (texts.length >= 2 && texts.every((t) => t.length < 120)) cands.add(el);
        }
      }
      // Score candidates: prefer ones near the focused element.
      const aeRect = ae.getBoundingClientRect ? ae.getBoundingClientRect() : null;
      const scored = [];
      for (const el of cands) {
        let dist = 1e9;
        if (aeRect && el.getBoundingClientRect) {
          const r = el.getBoundingClientRect();
          dist = Math.max(0, Math.min(Math.abs(r.left - aeRect.right), Math.abs(aeRect.left - r.right)) +
                        Math.max(0, Math.min(Math.abs(r.top - aeRect.bottom), Math.abs(aeRect.bottom - r.top))));
        }
        const items = Array.from(el.querySelectorAll('[role="option"], li, a, button, [class*="suggest" i], [class*="result" i]'))
          .filter(visible)
          .map((k) => cap((k.innerText || k.textContent || "").trim().replace(/\\s+/g, " "), 120))
          .filter(Boolean).slice(0, ${n});
        if (items.length >= 2) scored.push({ dist, items });
      }
      scored.sort((a, b) => a.dist - b.dist);
      const best = scored[0];
      return { focused: info, suggestions: best ? best.items : [], suggestion_count: best ? best.items.length : 0 };
    })()`);
  }

  // ---- in-page read / fallback ops ----
  // v0.9.47 hotfix: on the user's Chrome 155 build chrome.scripting.executeScript HANGS forever
  // after an extension reload (promise never settles; CDP is unaffected — verified live). Run
  // the same makeCommand envelope over CDP instead: identical contract ({__hapi_err} on throw),
  // main-world eval like every other cdp op, no new permissions.
  const v = await cdp(tabId, async () => {
    // v0.9.98 F1: makeCommand is evaluated inside a wrapper that first installs the
    // overlay FILTER helpers (banner.js overlayFilterHelperSrc) in the SAME lexical scope
    // — the read cases below skip [data-hapi-overlay] subtrees IN PLACE (design fix (iii):
    // filter, never remove; the live indicator/cursor must survive every read).
    return await cdpEvalRaw(tabId, `(() => { ${overlayFilterHelperSrc()} return (${makeCommand.toString()})(${JSON.stringify(op)}, ${JSON.stringify(args)}); })()`);
  });
  if (v && typeof v === "object" && !Array.isArray(v) && "__hapi_err" in v) {
    swLog("in-page op error (" + op + "): " + v.__hapi_err);
    throw new Error(v.__hapi_err);
  }
  return v;
}

// ============================================================ lifecycle
async function boot() {
  const r = await chrome.storage.local.get(["hapi"]);
  const cfg = r.hapi || {};
  hydrateOurGroups(cfg);   // D3: seed the synchronous group-membership mirror (detachedGid excluded)
  // v0.9.3 one-shot boot diagnostic: which browser is this SW REALLY in, and
  // what does its API surface look like? (2026-10-19: Chrome 155 reported but
  // sw-socket mode active + chrome.tabs.ungroupTab missing — need ground truth.)
  try {
    swLog("boot diag: HAS_OFFSCREEN=" + HAS_OFFSCREEN +
      " offscreen_api=" + (typeof chrome.offscreen) +
      " getDocs=" + (chrome.offscreen ? typeof chrome.offscreen.getDocuments : "n/a") +
      " ungroupTab=" + (typeof (chrome.tabs && chrome.tabs.ungroupTab)) +
      " ua=" + navigator.userAgent);
  } catch (_) {}
  if (HAS_OFFSCREEN) {
    // v0.9.104 (defect F3): the SW owns the per-install identity — mint it BEFORE the
    // offscreen doc connects and hand it through setConfig, so the hello carries
    // client_id/label and the bridge keeps per-browser records (browsers list, revocation)
    // instead of treating every third-party install as the anonymous __legacy__ client.
    await ensureClientId();
    const fresh = (await chrome.storage.local.get(["hapi"])).hapi || {};   // ensureClientId may have just extended the blob — never write back the older cfg read
    if (cfg.url) { await ensureOffscreen(); await sendToOffscreen("setConfig", { url: cfg.url, token: cfg.token || "", client_id: sw.clientId, label: sw.clientLabel }); }
    // v0.9.104 (defects F2/F4): hydrate the SW-side mirror registry. The offscreen doc
    // owns the socket and the wire frames, but Take over/pause (sw.attached guard),
    // exec-path origin lookups and the attach menu all read SW state. Same prune +
    // group self-heal as the sw-socket branch (hapi.attached is now maintained by the
    // resolveAttach mirror in this mode too).
    const savedOff = Object.assign({}, fresh.attached || {});
    const storageOffKeys = Object.keys(fresh.attached || {});   // D3: keys as boot found them (prune shrinks savedOff below)
    for (const tabId of Object.keys(savedOff)) {
      try { await chrome.tabs.get(Number(tabId)); }
      catch (_) { delete savedOff[tabId]; }
    }
    sw.attached = savedOff;   // hydrate the mirror on every wake (Take-over guard needs it)
    // D3 (cold wake): a detach committed AFTER boot's initial storage read (a direct
    // resolveDetach landing during the prune awaits) must never be resurrected by this
    // snapshot assign — resolveDetach marks the tab, and the marks carry the delete
    // forward past the assign. Storage side is already safe: the prune write below is
    // a delete-only RMW against a fresh read.
    for (const tid of coldDetachIds) delete sw.attached[tid];
    coldDetachIds.clear();
    if (Object.keys(savedOff).length !== storageOffKeys.length) {
      const cur = (await chrome.storage.local.get(["hapi"])).hapi || {};
      cur.attached = Object.assign({}, cur.attached || {});
      for (const tid of storageOffKeys) if (!(tid in savedOff)) delete cur.attached[tid];
      await chrome.storage.local.set({ hapi: cur });
    }
    // v0.9.106 (defect O5c): the attach registry lived in TWO stores — the doc's
    // storage.session "attached" (announce payloads, assertAttached) and this SW's
    // storage.local hapi.attached (Take over guard, exec origin lookups) — and boot's prune
    // only ever touched the SW copy, so a closed tab kept being re-announced to the bridge
    // from the doc's stale cache. Decision: the SW's storage.local copy is the SINGLE
    // SOURCE OF TRUTH (it owns attach consent + pruning); every boot wake pushes it to the
    // doc as a replaceAll (syncAttached) so both views are identical from that moment on.
    await sendToOffscreen("syncAttached", { attached: sw.attached });   // D3: merged LIVE state (not the stale snapshot) — a detach handled during boot must not be re-announced by the doc
    // D3e: boot heals run through the per-tab queue with an attachment re-check at EXECUTION
    // time — an explicit detach that arrived during boot is queued and runs first (or the
    // heal sees the tab unattached and skips). boot itself never AWAITs these txns (the
    // first classifier hop would self-deadlock); hapiGroupAdd stays verbatim inside.
    for (const tid of Object.keys(savedOff)) {
      tabTxn(Number(tid), () => {
        if (!sw.attached[Number(tid)]) { swLog("boot heal skipped (tab not attached): " + tid); return; }
        return hapiGroupAdd(Number(tid), String((savedOff[tid] || {}).agent || "")).then(() => settleGid(Number(tid)));
      }).catch(() => {});
    }
    // The human's Take over must survive an SW wake in offscreen mode too (v0.9.98
    // design fix (ii) is mode-agnostic): restore swPaused from hapiPaused (prune gone
    // tabs) and re-render the paused pill so Resume lands again.
    swPaused.clear();
    let pausedMapOff = (await chrome.storage.local.get(["hapiPaused"])).hapiPaused || {};
    if (fresh.pausedTabs && Object.keys(fresh.pausedTabs).length) { pausedMapOff = Object.assign(pausedMapOff, fresh.pausedTabs); delete fresh.pausedTabs; await chrome.storage.local.set({ hapi: fresh, hapiPaused: pausedMapOff }); }
    if (Object.keys(pausedMapOff).length) {
      let prunedPO = false;
      for (const tid of Object.keys(pausedMapOff)) {
        if (!savedOff[tid]) { delete pausedMapOff[tid]; prunedPO = true; }
        else swPaused.set(Number(tid), true);
      }
      if (prunedPO) await chrome.storage.local.set({ hapiPaused: pausedMapOff });
    }
    for (const tid of Object.keys(savedOff)) { if (swPaused.has(Number(tid))) bannerArm(Number(tid), "", true).catch(() => {}); }
    hapiMergeGroups();
  } else {
    sw.url = cfg.url || ""; sw.token = cfg.token || "";
    // Restore attached tabs from storage (survives SW termination). Drop any
    // whose tab no longer exists.
    const saved = Object.assign({}, cfg.attached || {});
    const storageKeys = Object.keys(cfg.attached || {});   // D3: keys as boot found them (prune shrinks saved below)
    for (const tabId of Object.keys(saved)) {
      try { await chrome.tabs.get(Number(tabId)); }
      catch (_) { delete saved[tabId]; }
    }
    sw.attached = saved;   // hydrate (mirrors the offscreen branch above)
    for (const tid of coldDetachIds) delete sw.attached[tid];   // D3 (cold wake): see offscreen branch
    coldDetachIds.clear();
    if (Object.keys(saved).length !== storageKeys.length) {
      const cur = (await chrome.storage.local.get(["hapi"])).hapi || {};
      cur.attached = Object.assign({}, cur.attached || {});
      for (const tid of storageKeys) if (!(tid in saved)) delete cur.attached[tid];   // D3: delete-only (never re-add the stale snapshot)
      await chrome.storage.local.set({ hapi: cur });
    }
    // v0.7.2 self-heal: re-group restored tabs on every SW wake. Covers tabs
    // attached before the group feature existed (no attachTab event fires for
    // them) and keeps groups intact across MV3 service-worker deaths.
    // v0.9.60: pass each tab's PERSISTED owning agent as the hint — without it, self-heal fell
    // back to the panel picker (agentPick) and could re-file a correctly-owned tab under whatever
    // was last picked in the UI (live bug 2026-10-25). Empty owner → old fallback behavior.
    for (const tid of Object.keys(saved)) {
      tabTxn(Number(tid), () => {
        if (!sw.attached[Number(tid)]) { swLog("boot heal skipped (tab not attached): " + tid); return; }
        return hapiGroupAdd(Number(tid), String((saved[tid] || {}).agent || "")).then(() => settleGid(Number(tid)));
      }).catch(() => {});
    }
    // v0.9.63 T1: prune netArmed entries for tabs that are gone (closed since last arm) — a dead
    // armed flag would otherwise re-arm forever on every SW wake; persist the pruned object once.
    if (cfg.netArmed && Object.keys(cfg.netArmed).length) {
      let pruned = false;
      for (const tid of Object.keys(cfg.netArmed)) {
        if (!saved[tid]) { delete cfg.netArmed[tid]; pruned = true; }
      }
      if (pruned) await chrome.storage.local.set({ hapi: cfg });
    }
    // v0.9.98 F1: the user's Take over SURVIVES an SW restart (design fix (ii)): restore the
    // paused set from hapi.pausedTabs, mirroring the netArmed pattern (prune tabs gone since
    // the pause; re-arm below). holds.js is a MEMORY Map — without this pass a paused tab
    // would silently un-pause on the next SW wake while its page banner still says
    // "You have control", and the next agent op would drive a tab the human believes they own.
    swPaused.clear();
    // v0.9.103: pause map now lives in its OWN storage key ("hapiPaused") — immune to the
    // whole-`hapi`-blob read-modify-write races. One-time migration from the old nested key.
    let pausedMap = (await chrome.storage.local.get(["hapiPaused"])).hapiPaused || {};
    if (cfg.pausedTabs && Object.keys(cfg.pausedTabs).length) { pausedMap = Object.assign(pausedMap, cfg.pausedTabs); delete cfg.pausedTabs; await chrome.storage.local.set({ hapi: cfg, hapiPaused: pausedMap }); }
    if (Object.keys(pausedMap).length) {
      let prunedP = false;
      for (const tid of Object.keys(pausedMap)) {
        if (!saved[tid]) { delete pausedMap[tid]; prunedP = true; }
        else swPaused.set(Number(tid), true);
      }
      if (prunedP) await chrome.storage.local.set({ hapiPaused: pausedMap });
    }
    // v0.9.13: fold legacy per-tab "Hermes" groups into the ONE shared group (best-effort).
    hapiMergeGroups();
    if (sw.url) swConnect();
    // v0.9.62: re-arm netlog capture on tabs that were armed before this SW incarnation,
    // so continuous network journaling survives service-worker restarts (best-effort).
    // v0.9.63 T1: fire WITHOUT awaiting AFTER the connect — a wedged armed tab must not delay
    // swConnect() (~20s per stuck attach) on every SW wake; re-arms settle in the background.
    for (const tid of Object.keys(saved)) { if ((cfg.netArmed || {})[tid]) netArm(Number(tid)).catch(() => {}); }
    // v0.9.98 F1: re-render paused banners (the hold + binding died with the SW, the PAGE
    // banner persisted) so "Resume" lands again — best-effort, same non-blocking pattern
    // as the netlog re-arm above.
    // v0.9.104 FIX (found while mirroring this block for offscreen): the loop read
    // cfg.pausedTabs, which the migration ABOVE just DELETED — so after the v0.9.103
    // move to the "hapiPaused" key, the paused-pill re-arm never fired on ANY later boot.
    // Read the restored map (swPaused) instead.
    for (const tid of Object.keys(saved)) { if (swPaused.has(Number(tid))) bannerArm(Number(tid), "", true).catch(() => {}); }
    // v0.9.116 (agy CRITICAL#1): the keepalive alarm creation that used to live in THIS
    // branch never ran on offscreen-mode installs — selfReloadCheck (the zero-click
    // update path) then never fires there. Registration moved to a top-level
    // unconditional call (see ensureKeepaliveAlarm) so every install self-updates.
  }
}
// v0.9.116 (agy CRITICAL#1): register the keepalive alarm on EVERY SW wake,
// regardless of offscreen mode. alarms.create is idempotent by name.
// v0.8.9: Chrome's minimum period (30s). The old 60s left a dead window —
// Chrome idle-kills an MV3 SW after ~30s of quiet, so a whole minute could
// pass before this alarm woke it (the "sw socket flap" of 2026-10-19).
function ensureKeepaliveAlarm() {
  try { chrome.alarms.create("hapi-keepalive", { periodInMinutes: 0.5 }); } catch (_) {}
}
ensureKeepaliveAlarm();
// Run on EVERY service-worker wake (top level executes each fresh SW).
// v0.9.106 (defect O4): the old `booted` flag was set the INSTANT boot() started, so a second
// ensureBoot() call returned immediately while hydration was still in flight — an op that
// WAKES a dead SW (case "exec") then decided against an empty swPaused/sw.attached and the
// human's Take over was silently ignored after worker sleep. ensureBoot() must RESOLVE when
// boot COMPLETED, not when it started, so waiters await the same in-flight promise.
let bootPromise = null;
async function ensureBoot() {
  if (!bootPromise) bootPromise = boot().catch((e) => console.warn("boot:", e));
  return bootPromise;
}
ensureBoot();
chrome.runtime.onInstalled.addListener(ensureBoot);
chrome.runtime.onStartup.addListener(ensureBoot);

// ---------- v0.9.68 A: keepalive reconciliation -------------------------------------------
// One bounded sweep per keepalive tick (sw-socket mode only — the alarm handler below returns
// early when HAS_OFFSCREEN). Closes three gaps that event-driven cleanup missed while this SW
// stayed alive for days on the bridge WS + 30s ping:
//   1) stale hapi.attached entries — a tab closed while the SW was frozen never fires onRemoved,
//      so boot()'s one-shot prune (untouched above) is the only layer that ever saw it;
//   2) armed-but-dead netlog sessions — an external debugger death can leave the "net" hold alive
//      with no live CDP session, so capture silently stops until some later op re-attaches;
//   3) group membership outliving attachment — tabs stranded in our Hermes/agent groups after
//      their registry entry went stale (ungroupTab is stripped on this build → the only
//      programmatic exit is re-grouping into the shared 'Detached' group, v0.9.36).
// The plans come from reconcile.js (pure, node-tested); this glue only executes them — best-effort
// per tab, one bad tab never stops the sweep, and a whole-pass failure can't break the ping path.
let reconcileInFlight = false;   // one pass at a time — a slow sweep must not overlap the next tick (concurrent detaches raced on storage before, v0.9.64 B)
let lastReconcileOkAt = 0;       // rate-limit the "nothing to do" line like lastAlarmLogAt (v0.9.65 C Bug 6: no per-tick log noise)
async function runKeepaliveReconcile() {
  if (reconcileInFlight) return;   // previous sweep still running — its leftovers are picked up next tick
  reconcileInFlight = true;
  try {
    // ONE tabs.query → live ids AND group membership for the groups we own.
    const allTabs = await chrome.tabs.query({});
    const liveIds = new Set();
    for (const t of allTabs || []) if (typeof t.id === "number") liveIds.add(t.id);

    // 1) prune stale registry entries — resolveDetach per id, individually guarded.
    let pruned = 0;
    const plan = prunePlan(sw.attached, liveIds);   // sw.attached is the storage shape: { "<tabId>": meta }
    for (const id of plan.removed) {
      try { await resolveDetach(id); pruned++; swLog("reconcile: pruned stale attach tab " + id); }
      catch (e) { swLog("reconcile: prune FAILED for tab " + id + ": " + String((e && e.message) || e)); }   // one bad tab must not stop the sweep
    }

    // 2) re-arm netlog sessions that lost their debugger — holdTabsWith("net") = live "net" holds.
    let rearmed = 0;
    for (const id of rearmPlan(new Set(holdTabsWith("net")), cdpAttached)) {
      try { await netArm(id); rearmed++; swLog("reconcile: re-armed netlog tab " + id); }
      catch (e) { swLog("reconcile: re-arm FAILED for tab " + id + ": " + String((e && e.message) || e)); }
    }

    // 2b) v0.9.98 F1: paused tabs whose banner hold/session died (an SW restart empties the
    // holds Map; the storage-restored pause must not lose its Resume channel) get the banner
    // + binding re-armed — same rearmPlan shape as the netlog pass, driven by the restored
    // swPaused set so a human takeover survives every bookkeeping death.
    let bannerRearmed = 0;
    for (const id of rearmPlan(new Set([...swPaused.keys()]), cdpAttached)) {
      if (!sw.attached[id]) continue;
      try { await bannerArm(Number(id), "", true); bannerRearmed++; swLog("reconcile: re-armed takeover banner tab " + id); }
      catch (e) { swLog("reconcile: banner re-arm FAILED for tab " + id + ": " + String((e && e.message) || e)); }
    }
    rearmed += bannerRearmed;   // quiet-pass accounting: a re-arm of either kind counts

    // 3) get unattached tabs OUT of OUR groups (ungroup API first; 'Detached' exit move only on
    // ungroup-less builds) — never touch user-created groups.
    const moved = await reconcileGroupMoves(allTabs);

    if (pruned === 0 && rearmed === 0 && moved === 0 && Date.now() - lastReconcileOkAt >= 600000) {
      lastReconcileOkAt = Date.now();
      swLog("reconcile ok (nothing to do)");   // at most one per 10 min — the tick itself stays silent
    }
  } catch (e) {
    swLog("reconcile pass failed: " + String((e && e.message) || e));   // never break the keepalive ping path
  } finally {
    reconcileInFlight = false;
  }
}
// Step 3 of runKeepaliveReconcile — resolve which groups are ours (the same sources hapiGroupRemove /
// hapiSharedGid use: hapi.ourGroups keys, hapi.agentGids bookkeeping, title match on the shared label)
// and get every UNATTACHED member OUT of them: v0.9.108 tries the REAL chrome.tabs.ungroup (Chrome 88+)
// first — the 'Detached' exit move (v0.9.36) stays only as the fallback for ungroup-less builds. Returns moved count.
async function reconcileGroupMoves(allTabs) {
  const tg = hapiTabGroups();
  if (!tg) return 0;   // no tabGroups API → can't resolve ownership — leave groups alone (degrades like everything else here)
  let h = {};
  try { const r = await chrome.storage.local.get(["hapi"]); h = r.hapi || {}; } catch (_) {}
  const label = await hapiGroupLabel();   // custom shared label (popup-configurable) — same helper as the group code above
  const trackedGids = new Set();
  for (const gid of Object.keys(h.ourGroups || {})) { const n = Number(gid); if (Number.isFinite(n)) trackedGids.add(n); }   // hapi.ourGroups keys
  for (const gid of Object.values(h.agentGids || {})) { const n = Number(gid); if (Number.isFinite(n)) trackedGids.add(n); }   // per-agent groups (v0.9.47+)
  let allGroups = [];
  try { allGroups = await tg.query({}); } catch (_) {}
  const ours = new Set();   // live group ids we own — the 'Detached' exit group is excluded below
  for (const g of allGroups || []) {
    if (!g || typeof g.id !== "number") continue;
    const title = String(g.title || "").trim();
    const isOurs = trackedGids.has(Number(g.id)) || title === HAPI_GROUP_TITLE || title === label;   // ours: tracked, or titled like our shared group (tracking can be lost — v0.9.14 re-adopt pattern)
    if (!isOurs) continue;   // user-created group — never touched
    if (title === DETACHED_GROUP_TITLE || Number(g.id) === Number(h.detachedGid)) continue;   // the exit group itself is not a move source
    ours.add(Number(g.id));
  }
  if (!ours.size) return 0;
  const attachedKeys = new Set(Object.keys(sw.attached));   // read AFTER step 1's prune — freshly pruned tabs are unattached now and belong out of our groups too
  const groupTabs = {};
  for (const t of allTabs || []) {
    if (typeof t.id !== "number" || typeof t.groupId !== "number") continue;
    if (!ours.has(t.groupId)) continue;
    (groupTabs[String(t.groupId)] = groupTabs[String(t.groupId)] || []).push(t.id);
  }
  const toMove = groupMovePlan(groupTabs, attachedKeys);   // NEVER includes attached tabs
  if (!toMove.length) return 0;
  // D3: every relocation runs in the tab's TRANSACTION queue with a live attachment
  // re-check at execution time, and settles the baseline after moving. The old path moved
  // from the snapshot (create-with-first-tab relocated toMove[0] BEFORE any guard could
  // run): a tab the human attached mid-pass was yanked into 'Detached', its echo then
  // false-detached the fresh attach. Serialized + re-checked + settled is race-proof.
  let moved = 0;
  let dgId = await detachedGroupId(tg);   // v0.9.36 find-or-remember helper (hapi.detachedGid + title query) — fallback path only
  for (const id of toMove) {
    const tid = Number(id);
    let how = "";
    const did = await tabTxn(tid, async () => {
      if (sw.attached[tid]) { swLog("reconcile: skip move, tab " + tid + " attached again mid-pass"); return false; }
      try {
        // v0.9.108 (t_3417f79b): the REAL ungroup API ungroups the stray outright — no
        // 'Detached' pill on capable builds. settleGid AFTER the ungroup keeps the D3
        // baseline honest: a late gid -1 echo is then provably an ignored echo.
        if (typeof chrome.tabs.ungroup === "function") {
          try {
            await chrome.tabs.ungroup([tid]);
            await settleGid(tid);   // D3: baseline = where OUR relocation left the tab (-1)
            how = "→ ungrouped (ungroup API)";
            return true;
          } catch (e) { swLog("reconcile: tabs.ungroup failed for tab " + tid + ": " + String((e && e.message) || e).slice(0, 160) + " — falling back"); }
        }
        if (dgId == null) {
          // No 'Detached' group yet — create it with this tab (hapiGroupRemove's fallback
          // shape; the group API has no empty-create).
          dgId = await chrome.tabs.group({ tabIds: [tid] });
          try { await tg.update(dgId, { title: DETACHED_GROUP_TITLE }); } catch (_) {}
          try { const c = (await chrome.storage.local.get(["hapi"])).hapi || {}; c.detachedGid = dgId; await chrome.storage.local.set({ hapi: c }); } catch (_) {}
        } else {
          await chrome.tabs.group({ groupId: dgId, tabIds: [tid] });
        }
        await settleGid(tid);   // D3: baseline = where OUR relocation left the tab
        how = "→ 'Detached'";
        return true;
      } catch (e) { swLog("reconcile: move FAILED for tab " + tid + ": " + String((e && e.message) || e)); return false; }   // best-effort per tab — one bad tab never stops the sweep
    }).catch(() => false);
    if (did) { moved++; swLog("reconcile: moved unattached tab " + tid + " " + how); }
  }
  return moved;
}

// v0.9.115: self-reload on disk update. A sync (push script, Mac auto-updater pulling the
// GitHub release, or any file copy into the unpacked dir) lands NEW code on disk, but Chrome
// never hot-swaps an unpacked extension — it just flags "Reload requested". The SW fetches its
// OWN manifest.json (served live from the unpacked dir, cache-busted) and compares it against
// the running manifest. On drift it reloads ONLY while fully idle: zero attached tabs AND zero
// debugger sessions (chrome.debugger.getEntries covers transient in-flight op attaches), so a
// live agent session is never yanked mid-op — the reload defers to a later keepalive tick.
let swVerCheckAt = 0;
const ATTACHED_IDLE_MS = 5 * 60 * 1000;   // v0.9.117: attached tab counts as idle (re-usable for reload) after 5m without op/attach activity
async function selfReloadCheck() {
  const now = Date.now();
  if (now - swVerCheckAt < 15000) return;   // keepalive ticks every 30s and Chrome timers can fire a hair EARLY — a 30 s throttle silently swallowed every other tick (learned in e2e S14); 15 s is safely below the period
  swVerCheckAt = now;
  try {
    // v0.9.116 (agy CRITICAL#1b): the alarm can wake a COLD SW whose sw.attached is
    // still {} because boot() hydration has not resolved. Racing ahead of it turned a
    // persisted-attached install into a false "idle" and the reload yanked live tabs.
    await ensureBoot();
    const cur = chrome.runtime.getManifest().version;
    const r = await fetch(chrome.runtime.getURL("manifest.json") + "?v=" + now, { cache: "no-store" });
    if (!r.ok) return;
    const m = await r.json();
    if (!m.version || m.version === cur) return;
    // v0.9.117 (fleet zero-click completion): a PERSISTENT attach must not defer updates
    // forever — an attached-but-idle browser would sit on an old version for weeks (proved
    // live 2026-12-31: the fleet only self-updated after a MANUAL detach). reload() does NOT
    // reload the user's tabs: only the extension's own state resets, boot() re-hydrates
    // sw.attached from storage, and CDP re-attaches per-op (holds.js lifecycle). So attached
    // tabs defer only while they show RECENT ACTIVITY (hapi_last_op stamped by journalOp +
    // resolveAttach): a live session is still never yanked, but idleness releases the block.
    const nAtt = Object.keys((sw && sw.attached) || {}).length;
    if (nAtt) {
      const st = await chrome.storage.local.get("hapi_last_op");
      const last = (st && st.hapi_last_op) || 0;
      if (now - last < ATTACHED_IDLE_MS) {
        swLog(`update v${m.version} on disk (running ${cur}) — ${nAtt} attached tab(s) active ${Math.max(0, Math.round((now - last) / 1000))}s ago, deferring reload`);
        return;
      }
      swLog(`update v${m.version} on disk (running ${cur}) — ${nAtt} attached but idle ${Math.round((now - Math.max(last, 1)) / 60000)}m`);
    }
    if (typeof cdpAttached !== "undefined" && cdpAttached.size) {   // transient op attach in flight — never interrupt an op (cdpAttached is the SW's own live CDP-session set; there is no chrome.debugger.getEntries — learned in e2e S14)
      swLog(`update v${m.version} on disk (running ${cur}) — debugger active, deferring reload`);
      return;
    }
    if (sw.chatState && sw.chatState.running) {   // v0.9.116 (external review): mid-turn reload loses the streaming turn + panel context
      swLog(`update v${m.version} on disk (running ${cur}) — agent turn live, deferring reload`);
      return;
    }
    if (gateQueue.size) {   // v0.9.116 (external review): gates are in-memory — a reload drops the pending approval and orphans the CLI caller
      swLog(`update v${m.version} on disk (running ${cur}) — approval gate pending, deferring reload`);
      return;
    }
    swLog(`update v${m.version} on disk (running ${cur}) — idle, self-reloading`);
    chrome.runtime.reload();
  } catch (e) { swLog("version check failed: " + String((e && e.message) || e)); }
}

let lastAlarmLogAt = 0;   // v0.9.65 C Bug 6: keepalive ticks every 30s used to flood the SW log ring (measured live: 15/15 entries "alarm fired" in 420s) — rate-limit the tick signal
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "hapi-keepalive") selfReloadCheck();   // v0.9.115: before the offscreen gate — every install applies synced files
  if (a.name === "hapi_badge_clear") {
    // Phase 4 slice E v2: unconditional — also clears a badge left stale by an SW restart.
    // v1: the AUTO-ERROR badge REUSES this same 60 s alarm (no new alarm name) — the
    // needs-you state is in-memory, so after an SW restart needsYouAny() is false and the
    // clearCompletionBadge() text-wipe above is the backstop for a stale ⚡; within one SW
    // lifetime this also drops the map so a LATER updateGateBadge (e.g. gate activity)
    // cannot resurrect a ⚡ more than 60 s after it fired.
    clearCompletionBadge();
    if (needsYouClearAll()) updateGateBadge();
    return;
  }
  if (a.name !== "hapi-keepalive" || HAS_OFFSCREEN) return;
  const now = Date.now();
  if (now - lastAlarmLogAt >= 600000) {   // v0.9.65 C Bug 6: keep the signal, drop the noise — at most one "alarm fired" per 10 min
    lastAlarmLogAt = now;
    swLog("alarm fired");   // v0.9.8 diagnostic: do alarms fire while Chrome throttles SW timers? (rate-limited since v0.9.65 C)
  }
  ensureBoot().then(() => {
    if (!sw.url) return;
    // v0.9.7: the alarm is ALSO a suspension-proof heartbeat. Chrome can freeze an MV3
    // SW's setInterval timers (observed 2026-10-19: two silent stretches of 83s/45s+
    // mid-turn — event-driven reconnect worked, but pings never fired and the bridge's
    // stale force-close kept flapping the socket). Alarms fire even when frozen; ping a
    // live socket so the bridge's idle counter stays honest.
    if (sw.ws && sw.ws.readyState === WebSocket.OPEN) {
      swSend({ t: "ping", ts: Date.now() });
    } else if (sw.phase !== "connected") {
      swConnect();
    }
    // v0.9.68 A: one reconciliation pass per tick — prunes stale attaches, re-arms dead netlog
    // sessions, moves unattached tabs out of our groups into 'Detached'. Fire-and-forget with its
    // own in-flight guard; the whole pass is try/caught inside, so a failure can never break the
    // ping path above (the .catch is belt-and-braces for the call itself).
    runKeepaliveReconcile().catch(() => {});
  });
});

// ---------- tab lifecycle ----------
chrome.tabs.onRemoved.addListener((tabId) => {
  // D3: cleanup is a membership mutation too — serialize behind any in-flight attach/detach
  // for the tab (a close racing a re-attach must not have its detach reordered), and drop
  // the settled baseline with the tab.
  tabTxn(tabId, async () => {
    try { await resolveDetach(tabId); } catch (_) {}
    tabSettledGid.delete(Number(tabId));
    for (const k of Object.keys(swTabOwners)) { if (Number(k) === Number(tabId)) delete swTabOwners[k]; }
  }).catch(() => {});
});
// AUTO-FOLLOW: if a new tab opens from an origin we already have attached
// (e.g. Canva opens a design in a new tab), attach it too and detach the
// old one for that origin — we always want the freshest tab per origin.
chrome.tabs.onCreated.addListener(async (tab) => {
  try {
    const url = tab.pendingUrl || tab.url;
    if (!url || !/^https?:/i.test(url)) return;
    const newOrigin = new URL(url).origin;
    const r = await chrome.storage.local.get(["hapi"]);
    const h = r.hapi || {};
    const attached = h.attached || {};
    // find existing attached tab with same origin (that isn't this new tab)
    let oldTabId = null;
    for (const [tid, meta] of Object.entries(attached)) {
      if (Number(tid) === tab.id) continue;
      if (meta && meta.origin === newOrigin) { oldTabId = Number(tid); break; }
    }
    if (oldTabId === null) return;
    // v0.9.103 security review: NEVER auto-follow a PAUSED tab. Auto-follow used to
    // detach the paused tab (deleting the human's pause) and attach the new one —
    // `hapi open <same site>` was a pause escape hatch. A paused tab keeps its pause.
    { const rp = await chrome.storage.local.get(["hapiPaused"]); if ((rp.hapiPaused || {})[String(oldTabId)]) return; }
    // wait for the tab's URL to settle (SPA may still be navigating)
    await new Promise((res) => setTimeout(res, 800));
    let details;
    try { details = await chrome.tabs.get(tab.id); } catch (_) { return; }
    if (!details.url || !/^https?:/i.test(details.url)) return;
    if (new URL(details.url).origin !== newOrigin) return;
    // D3: both mutations go through the per-tab queues, and we re-check attachment AFTER
    // the 800ms wait — if the human attached or detached either tab during the wait, their
    // explicit choice (a queued txn) stands; auto-follow must not reorder it or resurrect
    // a consent the human just revoked on the new tab.
    if (sw.attached[tab.id]) return;
    await tabTxn(tab.id, () => resolveAttach(tab.id, { title: details.title, url: details.url, origin: newOrigin }));
    await tabTxn(oldTabId, async () => { await resolveDetach(oldTabId); await settleGid(oldTabId); });
  } catch (_) {}
});
// v0.9.107 (defect D3): isOurGid — membership truth for the classifier. 'Detached' (the
// exit group) is NEVER ours; adoption stays the strict existing heuristics (shared: our
// title AND blue; isolated: an agent's label title) — user groups are never adopted.
async function isOurGid(gid) {
  if (typeof gid !== "number" || gid === -1) return false;
  let h = {}; try { h = (await chrome.storage.local.get(["hapi"])).hapi || {}; } catch (_) {}
  const tg = hapiTabGroups();
  let g = null; if (tg) { try { g = await tg.get(gid); } catch (_) {} }
  const title = String((g && g.title) || "").trim();
  if (title === DETACHED_GROUP_TITLE || Number(h.detachedGid) === gid) return false;   // exit group is never ours
  if (swOurGroups.has(gid)) return true;                                               // D3 synchronous mirror — truth before the storage write lands
  if ((h.ourGroups || {})[gid]) return true;
  if (Object.values(h.agentGids || {}).some((x) => Number(x) === gid)) return true;
  if (!g) return false;
  let adopt = (title === HAPI_GROUP_TITLE || title === (await hapiGroupLabel())) && String(g.color || "") === "blue";
  if (!adopt && (await hapiTabMode()) === "isolated") {
    for (const a of sw.agents) { if (title === await agentLabelFor(a)) { adopt = true; break; } }
  }
  if (adopt) { await recordOurGroup(gid); swLog("group: re-adopted gid " + gid + " on drag"); }
  return adopt;
}
// v0.9.13 drag-to-attach (Claude-in-Chrome style): dragging a tab INTO our shared Hermes
// group grants access; dragging an attached tab OUT of it revokes access. Chrome reports
// both as groupId changes on tabs.onUpdated. If a build ever stops reporting them, the
// worst case is a stale attach until manual detach — never a false grant.
// v0.9.107 (defect D3): the EVENT gid is a trigger only — classification re-reads the
// LIVE group and compares against the settled baseline (tabSettledGid), so our own
// throttled/delayed group-move echoes can no longer false-detach a re-attached tab or
// false-attach a detached one (both were silent consent breakage). Decision table,
// evaluated on LIVE state (event gid used only when the tab is unreadable AND attached):
//   attached | live ours | live==settled | action
//   y        | y         | any           | stay, sync ownership
//   y        | n         | yes           | IGNORE (our own detach echo; explicit attach stays)
//   y        | n         | no            | DETACH (real drag-out — no time window)
//   n        | y         | yes           | IGNORE (our own attach echo; explicit detach stands)
//   n        | y         | no            | ATTACH (real drag-in)
//   n        | n         | any           | noop
async function hapiGroupMembership(tabId, newGroupId) {
  const tid = Number(tabId);
  const live = await liveGid(tid);
  const isAttached = !!sw.attached[tid];   // SW registry is authoritative in BOTH modes (v0.9.106 O5c)
  if (!isAttached && live === null) return;   // never grant consent on an unreadable tab
  const inOurs = await isOurGid(live === null ? newGroupId : live);   // unreadable+attached: classify by event gid (fail closed)
  const unchanged = live !== null && tabSettledGid.get(tid) === live;
  if (!isAttached && inOurs) {
    if (unchanged) return;                    // echo of our own detach — the human said no, and no
    let tab; try { tab = await chrome.tabs.get(tid); } catch (_) { return; }   // closed mid-drag
    if (!tab.url || !/^https?:/i.test(tab.url)) { swLog("drag-attach skipped (non-http): " + tab.url); return; }
    const origin = new URL(tab.url).origin;
    // v0.9.55: no host-permission check/toast — CDP needs only the `debugger` permission (Chrome docs),
    // so a dragged tab is drivable immediately with zero grants.
    const meta = { title: tab.title, url: tab.url, origin };
    await resolveAttach(tid, meta);
    swLog("drag-attach tab " + tid + " (" + origin + ")");
  } else if (isAttached && !inOurs) {
    if (unchanged) return;                    // echo of our own attach — never a revoke
    await resolveDetach(tid);
    swLog("drag-detach tab " + tid + " (left the Hermes group)");
  } else if (isAttached && inOurs) {
    // v0.9.47: attached tab moved BETWEEN agent groups → ownership follows membership.
    // Send only on actual change so event logs stay clean.
    const owner = await tabOwnerAgent(tid);
    if ((swTabOwners[tid] || "") !== owner) {
      swTabOwners[tid] = owner;
      try { swSend({ t: "tab_agent", tabId: tid, agent: owner }); } catch (_) {}
      swLog("group: tab " + tid + " ownership → " + (owner || "(unowned)"));
    }
  }
  // D3: the baseline is NOT updated from an EVENT read — a throttled/stale event carries
  // an old gid and would poison tabSettledGid (a later own-echo then looks like a user
  // drag). Only completed transactions (settleGid in txn bodies + the drag actions below)
  // know where we actually left the tab.
  if ((isAttached && inOurs) || (!isAttached && !inOurs)) return;   // noop branches: nothing changed, nothing to settle
  settleGid(tid).catch(() => {});   // OUR action just ran (drag-attach / drag-detach): settle on the LIVE result
}
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.groupId !== undefined) {
    // D3: classification is a membership mutation — serialized behind any in-flight
    // explicit attach/detach for the same tab (that IS the churn-race fix at event level).
    tabTxn(tabId, () => hapiGroupMembership(tabId, changeInfo.groupId)).catch(() => {});
  }
  if (!(changeInfo.title || changeInfo.url)) return;
  tabTxn(tabId, async () => {
    if (!sw.attached[Number(tabId)]) return;   // D3c: mirror only ever touches tabs the SW currently has attached
    const st = await resolveStatus();
    if (!(st.attached || []).some((a) => a.tabId === tabId)) return;
    const tab = await chrome.tabs.get(tabId);
    // D3c (resurrect guard): re-check attachment AFTER the awaits — a detach that completed
    // during the mirror's own reads must not be undone by this stale mirror pass.
    if (!sw.attached[Number(tabId)]) return;
    const meta = { title: tab.title, url: tab.url, origin: new URL(tab.url).origin };
    await resolveAttach(tabId, meta);
  }).catch(() => {});
});

// Phase 4 slice E v2 (v0.9.26): completion BADGE on the toolbar icon — the user's call after his Chrome build
// accepted chrome.notifications.create (real IDs returned) but never delivered one to Windows (6/6 swallowed,
// settings page shows Hapi ALLOWED). A badge can't be blocked by any notification setting: ✓ green = done,
// ! red = failed; clears in 60s (alarm backstop survives SW restarts) or the moment he returns to panel/popup.
let badgeShownAt = 0;   // SW memory only — the alarm is the cross-restart backstop for stale badges
function clearCompletionBadge() {
  badgeShownAt = 0;
  try { chrome.action.setBadgeText({ text: "" }); } catch (_) {}
}
async function maybeNotifyCompletion(frame) {
  // Observability (v0.9.25+): report WHY each decision happened to the bridge event log —
  // out/bridge-events.log notify_check reasons: off / panel_open / stopped / pending_gate /
  // fired / fired_failed / task_on / task_fired_failed / error:*
  const report = (reason) => { try { swSend({ t: "notify_check", reason, session: String(frame.session || "") }); } catch (_) {} };
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    const h = r.hapi || {};
    // v1 polish 3/4: the decision is now a PURE function in badge.js (completionDecision) —
    // skip order preserved verbatim from the v0.9.26 inline checks (panel_open → stopped →
    // pending_gate → [task bell] → off → fired); a task with hapi.taskNotify[session] beats
    // the global off (task_on / task_fired_failed) but never the skips.
    const d = completionDecision({
      session: String(frame.session || ""),
      taskNotify: h.taskNotify,
      globalOn: !!(h.notify && h.notify.on_complete),
      stopped: !!frame.stopped,
      panelOpen: Date.now() - panelSeenAt < PANEL_STALE_MS,
      pendingGate: gateQueue.size > 0,
      failed: !!frame.error,
    });
    if (!d.fire) { report(d.reason); return; }
    const failed = !!frame.error;
    await chrome.action.setBadgeText({ text: failed ? "!" : "✓" });
    await chrome.action.setBadgeBackgroundColor({ color: failed ? "#f85149" : "#3fb950" });
    badgeShownAt = Date.now();
    try { chrome.alarms.create("hapi_badge_clear", { when: Date.now() + 60000 }); } catch (_) {}   // backstop if the SW idles out first
    report(d.reason);
  } catch (e) { report("error:" + String(e.message || e).slice(0, 120)); }   // never break the reply path over a badge
}

// ---------- message router (popup + offscreen doc) ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const su = (sender && sender.url) || "";
    if (/panel\.html$/.test(su)) { panelSeenAt = Date.now(); if (badgeShownAt) clearCompletionBadge(); if (needsYouClearAll()) updateGateBadge(); }   // back at the panel — badges no longer needed (v1: ⚡ too)
    else if (/popup\.html$/.test(su)) { if (badgeShownAt) clearCompletionBadge(); if (needsYouClearAll()) updateGateBadge(); }                     // opened the popup — he's looking (v1: ⚡ too)
    if (!msg || !msg.cmd) { sendResponse({ ok: false, error: "unknown message" }); return; }
    try {
      switch (msg.cmd) {
        // ---- from offscreen doc: execute in tab ----
        case "exec": {
          // v0.9.106 (defect O4): an exec frame can be the thing that WAKES the terminated SW.
          // Every decision below (paused map, attach registry, gate cfg) reads boot-hydrated
          // state — await boot completion BEFORE dispatching, or a human Take over / attach
          // grant silently evaporates after every worker sleep.
          await ensureBoot();
          if (msg.op === "notify" || msg.op === "group_state") {   // extension-level ops: no tab needed
            const nd = msg.op === "notify" ? await hapiNotify(msg.args || {}) : await hapiGroupState();
            journalOp({ tabId: null, origin: null, op: msg.op, ok: true });
            sendResponse({ ok: true, data: nd }); break;
          }
          // Phase 3 slice A: the two-phase gate (pending frame + async resolve) is
          // implemented on the sw-socket path — the only live mode (the user's Chrome
          // strips chrome.offscreen.getDocuments). In offscreen mode a gated op fails
          // FAST with an explicit error instead of silently running ungated.
          // v0.9.98 F1: paused check BEFORE the gate here too (same ordering rule as the
          // ws run path: lease > paused > gate) + runInTab belt as the backstop.
          {
            const perr = (msg.tabId != null) ? pausedError(msg.tabId) : null;
            if (perr) {
              sendResponse({ ok: false, error: String(perr.message), tab_paused: true, code: "tab_paused" });
              break;
            }
            let gOrigin = ((sw.attached[String(msg.tabId)] || {}).origin) || null;
            // v0.9.106 (defect O3): the v0.9.103 navigate hardening (DECISION on the
            // DESTINATION origin + outright refusal of non-http(s) schemes) now runs HERE
            // too, via the shared gate.js navigateGuard. Pre-fix this path gated on the
            // tab's CURRENT origin only — an allowlisted tab could navigate anywhere, or to
            // a javascript:/file: URL, completely ungated.
            if (msg.op === "navigate") {
              const ng = navigateGuard(msg.args);
              if (ng.refused) {
                journalOp({ tabId: Number(msg.tabId), origin: gOrigin, op: "navigate", ok: false, error: ng.error });
                sendResponse({ ok: false, error: ng.error, code: ng.code });
                break;
              }
              gOrigin = ng.origin;   // the decision is on where we are GOING
            }
            if (shouldGate(msg.op, gOrigin, await gateCfg())) {
              sendResponse({ ok: false, error: "approval gate is armed but two-phase approval is unavailable in offscreen mode — set the popup gate to Auto" });
              break;
            }
          }
          // v0.9.104 (defect F4): owner/banner ride the exec message now (offscreen.js forwards
          // them from the run frame) — same banner "who" + --no-banner semantics as sw-socket.
          // v0.9.106 (defect O2): the offscreen doc now RELAYS the bridge's op_cancel frames to
          // the router's "op_cancel" case, so the exec path joins A1's rid-scoped cancel scheme
          // exactly like the sw-socket inline path: bind the rid while the op drives the tab,
          // thread it into ctx (typing loops poll opCancelled(tabId, ctx.rid)), unbind + drop
          // the cancel mark when the op ends.
          const rid = msg.id != null ? String(msg.id) : "";
          if (rid) ridBind(Number(msg.tabId), rid);
          try {
            const data = await runInTab(msg.tabId, msg.op, msg.args || {}, { who: String(msg.owner || ""), bannerOn: true, rid });   // v0.9.112 R4: pill always on (offscreen exec path parity — offparity pin)
            clearNeedsYouOnOk(Number(msg.tabId));   // v1: next ok op on a needs-you tab drops the ⚡
            journalOp({ tabId: Number(msg.tabId), origin: null, op: msg.op, ok: true, ...(VISUAL_OPS.has(msg.op) ? { cursor: cursorEnabled(msg.args || {}), fast: !!(msg.args || {}).fast, ...(data && data.typed_via ? { typed_via: data.typed_via } : {}) } : {}) });   // v0.9.112 R6: offscreen exec mirror parity
            sendResponse({ ok: true, data });
          } finally {
            if (rid) { ridUnbind(Number(msg.tabId), rid); ridCleanup(rid); }
          }
          break;
        }
        case "op_cancel": {
          // v0.9.106 (defect O2): the offscreen doc relays the bridge's stop frame — in this
          // mode the SW has no socket, so this cmd IS the op_cancel entry point for exec-path
          // ops. Same recording discipline as the sw-socket handler (case "op_cancel" in the
          // ws onmessage): mark the rid, fail+drop a queued approval card whose client died,
          // and unbind the stopped rid from its tab set.
          if (msg.id) swCancelled.add(String(msg.id));
          if (msg.id && gateQueue.has(String(msg.id))) gateResolve(String(msg.id), false, "requesting_client_gone");
          ridDrop(msg.id);
          sendResponse({ ok: true });
          break;
        }
        case "ready": { sendResponse({ ok: true }); break; }
        // ---- side panel (Phase 1) ----
        case "panel_state": {
          // Side panel asks for full status. ensureBoot first: a cold SW must
          // restore url/token/attached from storage before we answer, or the
          // panel would briefly show idle/empty on open.
          await ensureBoot();
          const s = await resolveStatus();
          s.version = chrome.runtime.getManifest().version;
          s.journal = sw.journal.slice(-50);   // history on open (slice 2)
          try {
            // v1 polish 3/4: per-task completion bell state — hapi.taskNotify map
            // {session: true}; the panel paints 🔔 on per-task rows from this.
            const tr = await chrome.storage.local.get(["hapi"]);
            s.taskNotify = Object.assign({}, ((tr.hapi || {}).taskNotify) || {});
          } catch (_) { s.taskNotify = {}; }
          sendResponse(s); break;
        }
        // ---- side panel chat (Phase 2) ----
        case "chat_send": {
          // Panel input box → reverse WS frame to the bridge. Reuses swSend's
          // queue so a mid-reconnect message is not dropped. session="" = new
          // task; the bridge auto-names it from the first message and every
          // reply frame carries the resolved name back.
          const text = String((msg.args && msg.args.text) || "").slice(0, 4000);
          if (!text.trim()) { sendResponse({ ok: false, error: "empty message" }); break; }
          // v0.9.13 tab anchoring: forward the panel's active-tab stamp (SW fallback path).
          const at = msg.args && msg.args.active_tab;
          // v0.9.32 model pick {provider, id} — rides the frame so the bridge appends -m/--provider.
          const mdl = msg.args && msg.args.model;
          // v0.9.45 multi-agent: panel's agent pick for NEW tasks (bridge stamps it once at first turn).
          const ag = String((msg.args && msg.args.agent) || "").slice(0, 32);
          swSend(Object.assign({ t: "chat", session: (msg.args && msg.args.session) || "", text },
                                (at && at.tabId) ? { active_tab: at } : {},
                                (mdl && (mdl.id || mdl.effort)) ? { model: mdl } : {},   // v0.9.77: effort-only pick rides too
                                ag ? { agent: ag } : {}));
          swLog("panel chat sent (" + text.length + " chars)" + ((msg.args && msg.args.session) ? "" : ", new task") + (ag ? ", agent=" + ag : ""));
          sendResponse({ ok: true }); break;
        }
        case "chat_stop": {
          // v0.9.5 stop button → bridge kills the running turn's process group.
          swSend({ t: "chat_stop", session: (msg.args && msg.args.session) || "" });
          sendResponse({ ok: true }); break;
        }
        case "set_default_agent": {
          // v0.9.57: panel picker ⚑ → bridge persists the default backend (SW fallback path —
          // the direct channel is outbound-only, so the reply comes back through this socket's whitelist).
          swSend({ t: "chat_default_agent", agent: String((msg.args && msg.args.agent) || "").slice(0, 32) });
          sendResponse({ ok: true }); break;
        }
        case "chat_state": {
          // v0.9.12: popup asks whether a turn is running (shows the STOP button).
          sendResponse({ ok: true, running: !!(sw.chatState && sw.chatState.running), session: (sw.chatState && sw.chatState.session) || "" }); break;
        }
        case "chat_list": {
          // Panel asks for the task dropdown list (bridge reads its registry).
          swSend({ t: "chat_list" });
          sendResponse({ ok: true }); break;
        }
        case "model_catalog": {
          // v0.9.32: panel's model picker asks the bridge for its catalog (backend
          // capability — null means no picker). Answer comes back as a hapi_chat frame.
          swSend({ t: "chat_models", agent: msg.agent || "" });   // v0.9.54: per-agent catalog (panel's current context)
          sendResponse({ ok: true }); break;
        }
        case "chat_history": {
          // Panel asks to restore a task's conversation from state.db. The bridge
          // answers with a chat_history_result frame (forwarded as hapi_chat).
          swSend({ t: "chat_history", session: (msg.args && msg.args.session) || "" });
          sendResponse({ ok: true }); break;
        }
        case "chat_rename": {
          // Rename a task. The bridge moves BOTH the registry key and the state.db
          // session title (the name is what --continue matches on). Result comes
          // back as chat_renamed / chat_rename_error frames.
          const oldName = String((msg.args && msg.args.session) || "");
          const newTitle = String((msg.args && msg.args.title) || "").trim().slice(0, 80);
          if (!oldName || !newTitle) { sendResponse({ ok: false, error: "missing session or title" }); break; }
          swSend({ t: "chat_rename", session: oldName, title: newTitle });
          swLog("panel chat rename: " + oldName + " → " + newTitle);
          sendResponse({ ok: true }); break;
        }
        case "chat_delete": {
          // Delete a task (soft): registry removal + session archive/title-hide.
          const delName = String((msg.args && msg.args.session) || "");
          if (!delName) { sendResponse({ ok: false, error: "missing session" }); break; }
          swSend({ t: "chat_delete", session: delName });
          swLog("panel chat delete: " + delName);
          sendResponse({ ok: true }); break;
        }
        case "task_cwd_set": {
          // v1 polish 4/4: per-task working dir for opencode tasks (📁 in the task menu).
          // The bridge resolves the task's agent, rejects non-opencode tasks explicitly, and
          // updates the mirror row's cwd ("" clears the override). Result comes back as a
          // task_cwd_set frame (forwarded to the panel via the hapi_chat whitelist).
          const cwdName = String((msg.args && msg.args.session) || "");
          const cwdPath = String((msg.args && msg.args.cwd) || "").trim();
          if (!cwdName) { sendResponse({ ok: false, error: "missing session" }); break; }
          swSend({ t: "task_cwd_set", session: cwdName, cwd: cwdPath });
          swLog("panel task cwd set: " + cwdName + (cwdPath ? " -> " + cwdPath : " (cleared)"));
          sendResponse({ ok: true }); break;
        }
        // ---- Phase 3 slice A: approval gate (popup today, panel in slice B) ----
        case "pending_list": {
          // Current queue for the Approve/Reject cards. In-memory by design: a cold SW
          // has an empty queue because its WS died with it (no CLI can be waiting).
          sendResponse({ ok: true, pending: [...gateQueue.values()] }); break;
        }
        case "approve_pending": {
          gateResolve(msg.args || null, true);   // args = the queued op's id string
          sendResponse({ ok: true }); break;
        }
        case "reject_pending": {
          gateResolve(msg.args || null, false, "rejected_by_user");
          sendResponse({ ok: true }); break;
        }
        case "allow_origin": {
          // Phase 3 slice B: "always allow this site" — add the origin to the gate's
          // allowlist so future state-changing ops there run without asking.
          const o = String(msg.args || "").trim().toLowerCase();
          if (!o) { sendResponse({ ok: false, error: "missing origin" }); break; }
          try {
            const r = await chrome.storage.local.get(["hapi"]);
            const c = r.hapi || {};
            c.gate = Object.assign({}, c.gate);
            c.gate.allowlist = Array.isArray(c.gate.allowlist) ? c.gate.allowlist : [];
            if (!c.gate.allowlist.some((x) => String(x).trim().toLowerCase() === o)) {
              c.gate.allowlist.push(o);
              await chrome.storage.local.set({ hapi: c });   // read-modify-write (v0.9.14 lesson)
              swLog("gate: allowlisted " + o);
            }
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); break; }
          pushGateState();   // Phase 3 slice C: bridge's `status` stays honest
          sendResponse({ ok: true }); break;
        }
        case "remove_origin": {
          // Phase 3 slice C: options page — drop an origin from the gate allowlist.
          const o = String(msg.args || "").trim().toLowerCase();
          if (!o) { sendResponse({ ok: false, error: "missing origin" }); break; }
          try {
            const r = await chrome.storage.local.get(["hapi"]);
            const c = r.hapi || {};
            c.gate = Object.assign({}, c.gate);
            c.gate.allowlist = Array.isArray(c.gate.allowlist) ? c.gate.allowlist : [];
            const before = c.gate.allowlist.length;
            c.gate.allowlist = c.gate.allowlist.filter((x) => String(x).trim().toLowerCase() !== o);
            if (c.gate.allowlist.length !== before) {
              await chrome.storage.local.set({ hapi: c });   // read-modify-write (v0.9.14 lesson)
              swLog("gate: removed " + o + " from allowlist");
              pushGateState();
            }
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); break; }
          sendResponse({ ok: true }); break;
        }
        case "set_gate_mode": {
          // Phase 3 slice C: single write path for the gate mode (popup + options page),
          // so the SW always knows and can push gate_state to the bridge.
          const m = String(msg.args || "");
          if (m !== "auto" && m !== "ask") { sendResponse({ ok: false, error: "mode must be auto|ask" }); break; }
          try {
            const r = await chrome.storage.local.get(["hapi"]);
            const c = r.hapi || {};
            c.gate = Object.assign({}, c.gate, { mode: m });
            await chrome.storage.local.set({ hapi: c });   // read-modify-write (v0.9.14 lesson)
            swLog("gate: mode → " + m);
            pushGateState();
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); break; }
          sendResponse({ ok: true }); break;
        }
        case "notify_set": {
          // v1: opt-in auto-error indicator — hapi.notify.auto_error (default OFF).
          // Read-modify-write of hapi.notify so on_complete (task-completion badge)
          // SURVIVES the write (v0.9.14 wipe lesson). Only the auto_error key is
          // written in v1; other keys are ignored. The SW reads the setting fresh on
          // every op error (maybeAutoErrorBadge), so no push/reconnect is needed.
          const a = (msg.args && typeof msg.args === "object") ? msg.args : {};
          if (typeof a.auto_error !== "boolean") { sendResponse({ ok: false, error: "auto_error must be a boolean" }); break; }
          try {
            const r = await chrome.storage.local.get(["hapi"]);
            const c = r.hapi || {};
            c.notify = Object.assign({}, c.notify, { auto_error: a.auto_error });
            await chrome.storage.local.set({ hapi: c });   // read-modify-write — on_complete survives
            swLog("notify: auto_error → " + (a.auto_error ? "ON" : "OFF"));
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); break; }
          sendResponse({ ok: true }); break;
        }
        case "task_notify_set": {
          // v1 polish 3/4: per-task completion bell — hapi.taskNotify map {session: true}.
          // ON adds the session key, OFF deletes it; every OTHER session key survives
          // (read-modify-write via the pure taskNotifyRmw in badge.js, v0.9.14 wipe
          // lesson). maybeNotifyCompletion re-reads hapi fresh on every chat_reply done
          // frame, so no push/reconnect is needed.
          const tna = (msg.args && typeof msg.args === "object") ? msg.args : {};
          const tns = String(tna.session || "").slice(0, 200);
          swSend({ t: "sw_event", ev: "task_notify_recv", session: tns, on: tna.on });   // v0.9.71 hotfix: bridge-visible receipt — bell no-click diagnosis
          if (!tns) { swSend({ t: "sw_event", ev: "task_notify_reject", reason: "session required" }); sendResponse({ ok: false, error: "session required" }); break; }
          if (typeof tna.on !== "boolean") { swSend({ t: "sw_event", ev: "task_notify_reject", reason: "on must be a boolean" }); sendResponse({ ok: false, error: "on must be a boolean" }); break; }
          try {
            const r = await chrome.storage.local.get(["hapi"]);
            const c = r.hapi || {};
            c.taskNotify = taskNotifyRmw(c.taskNotify, tns, tna.on);   // pure RMW — other keys survive
            await chrome.storage.local.set({ hapi: c });
            swLog("taskNotify: " + tns + " → " + (tna.on ? "ON" : "OFF"));
            swSend({ t: "sw_event", ev: "task_notify_ok", session: tns, on: tna.on });
          } catch (e) { swSend({ t: "sw_event", ev: "task_notify_error", error: String(e.message || e).slice(0, 200) }); sendResponse({ ok: false, error: String(e.message || e) }); break; }
          sendResponse({ ok: true }); break;
        }
        // ---- popup ----
        case "status": {
          const s = await resolveStatus();
          s.version = chrome.runtime.getManifest().version;
          s.ua = navigator.userAgent;
          // v0.9.89 identity + slot state for the Connection settings page.
          if (!sw.clientId) await ensureClientId();
          s.client_id = sw.clientId; s.client_label = sw.clientLabel;
          s.slot_busy = sw.busy || "";   // set when the bridge refused us (4402)
          // Window-focus awareness: lets the agent know upfront if a tab's window
          // is unfocused (the exact condition where CDP clicks won't move focus).
          try { s.window_focus = await windowFocusInfo(s.attached); } catch (_) {}
          sendResponse(s); break;
        }
        case "pairBridge": {
          sendResponse(await pairBridge(msg.args || {})); break;
        }
        case "forgetBridge": {
          sendResponse(await forgetBridge()); break;
        }
        case "setConfig": {
          await resolveSetConfig(msg.args || {});
          sendResponse({ ok: true }); break;
        }
        case "attachTab": {
          // v0.9.49: popup may send {tabId, agent} (explicit attach-as pick); legacy numeric arg still works.
          const aArg = msg.args && typeof msg.args === "object" ? msg.args : { tabId: msg.args };
          const gres = await tabTxn(aArg.tabId, async () => {   // D3: per-tab serialization (see tabTxn)
            await ensureBoot();   // D3e: a command that WAKES the SW must not decide against a half-hydrated registry (boot's hydrate + the command can no longer interleave)
            const tab = await chrome.tabs.get(aArg.tabId);
            if (!tab.url || !/^https?:/i.test(tab.url)) throw new Error("cannot attach to non-http(s) tab: " + tab.url);
            const meta = { title: tab.title, url: tab.url, origin: new URL(tab.url).origin };
            // v0.9.55: no host-permission gate — chrome.debugger works on any http(s) tab with just the
            // `debugger` permission (Chrome docs), so attach is zero-prompt end to end.
            const targetAgent = await attachTargetAgent(aArg.agent || "");   // v0.9.49: explicit popup pick wins over picker/default
            await resolveAttach(aArg.tabId, meta, targetAgent);
            const g = await hapiGroupAdd(aArg.tabId, targetAgent);   // Claude-in-Chrome parity: agent tabs live in a visible group
            await settleGid(aArg.tabId);   // D3: baseline = where OUR completed action left the tab
            return { meta, g };
          });
          sendResponse({ ok: true, data: gres.meta, group: gres.g }); break;
        }
        case "detachTab": {
          await tabTxn(msg.args, async () => { await ensureBoot(); await resolveDetach(msg.args); await hapiGroupRemove(msg.args); await settleGid(msg.args); });   // D3: awaited + serialized per tab (D3e: boot first)
          sendResponse({ ok: true }); break;
        }
        case "detachAll": {
          await ensureBoot();   // D3e
          const st = await resolveStatus();
          for (const a of st.attached || []) { await tabTxn(a.tabId, async () => { await resolveDetach(a.tabId); await hapiGroupRemove(a.tabId); await settleGid(a.tabId); }); }   // D3
          sendResponse({ ok: true }); break;
        }
        case "panel_open_tab": {
          // Phase 5 slice D: shortcut start URL — open through the NORMAL gate path and
          // WAIT for the human decision so the panel only sends the task once the tab is
          // real. Reject/timeout → error back to the panel, nothing sent.
          const url = String((msg.args && msg.args.url) || "");
          if (!/^https?:/i.test(url)) { sendResponse({ ok: false, error: "open_tab needs an http(s) url" }); break; }
          try {
            const origin = new URL(url).origin;
            const gmsg = { id: "panel_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8), op: "open_tab", args: { url }, tabId: null };
            if (await gateIntercept(gmsg, origin)) {
              // Queued for approval — wait on the queue entry's resolution.
              const outcome = await new Promise((res) => {
                const entry = gateQueue.get(gmsg.id);
                if (!entry) return res({ ok: false, error: "gate queue lost" });
                entry.waiters = entry.waiters || [];
                entry.waiters.push(res);
              });
              sendResponse(outcome.ok ? { ok: true, tabId: outcome.tabId } : { ok: false, error: outcome.error });
            } else {
              const data = await doOpenTab({ url });
              sendResponse({ ok: true, tabId: data.tabId });
            }
          } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); }
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown cmd: " + msg.cmd });
      }
    } catch (e) {
      // Preserve structured error fields (e.g. needs_user_click, target_selector)
      // so the CLI/agent can act on them instead of only seeing a message string.
      const resp = { ok: false, error: String((e && e.message) || e) };
      if (msg.cmd === "exec") journalOp({ tabId: Number(msg.tabId), origin: null, op: msg.op, ok: false, error: String((e && e.message) || e), ...(VISUAL_OPS.has(msg.op) ? { cursor: cursorEnabled(msg.args || {}), fast: !!(msg.args || {}).fast } : {}) });   // v0.9.112 R6: mirror parity on the error path too
      if (e && typeof e === "object") {
        for (const k of ["needs_user_click", "target_selector", "focused", "activeEl", "hasFocus", "tab_paused", "code"]) {   // v0.9.98 F1: tab_paused + code carry through (panel/offscreen exec path whitelist)
          if (k in e) resp[k] = e[k];
        }
      }
      if (msg.cmd === "exec" && msg.tabId != null) maybeAutoErrorBadge(Number(msg.tabId), e);   // v1: needs_user_click errors surface here too (offscreen-mode exec)
      sendResponse(resp);
    }
  })();
  return true; // async
});

// Phase 5 slice D: manifest `commands` — "Toggle side panel" (row appears at
// chrome://extensions/shortcuts, configured from the options page Options tab).
try {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "toggle-panel") return;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.sidePanel.open({ tabId: tab.id });
      swLog("side panel opened via keyboard command");
    } catch (e) { swLog("toggle-panel failed: " + String(e.message || e)); }
  });
} catch (_) {}   // commands API unavailable → options-page Configure link still works

// ============================================================ injected command
// Serialized into the attached tab's ISOLATED WORLD. No closure over SW scope.
function makeCommand(op, args) {
  const W = (typeof document !== "undefined" && document.defaultView) ||
            (typeof window !== "undefined" ? window : null) || {};
  const cap = (s, n) => (typeof s === "string" && s.length > n) ? s.slice(0, n) + "…[truncated]" : s;
  const q = (sel) => { const el = document.querySelector(sel); if (!el) throw new Error("selector not found: " + sel); return el; };
  const path = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = []; let n = el;
    while (n && n.nodeType === 1 && parts.length < 6) {
      let p = n.tagName.toLowerCase();
      if (n.id) { parts.unshift(p + "#" + CSS.escape(n.id)); break; }
      const parent = n.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === n.tagName);
        if (sibs.length > 1) p += ":nth-child(" + (sibs.indexOf(n) + 1) + ")";
      }
      parts.unshift(p); n = parent;
    }
    return parts.join(">");
  };
  const reactSet = (el, text) => {
    const proto = el.tagName === "TEXTAREA" ? W.HTMLTextAreaElement.prototype
      : el.tagName === "INPUT" ? W.HTMLInputElement.prototype
      : el.tagName === "SELECT" ? W.HTMLSelectElement.prototype : null;
    const d = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (d && d.set) d.set.call(el, text); else el.value = text;
    el.dispatchEvent(new W.Event("input", { bubbles: true }));
    el.dispatchEvent(new W.Event("change", { bubbles: true }));
  };
  const fire = (el, type, extra) => {
    let Ctor;
    if (type === "pointerdown" || type === "pointerup" || type === "pointercancel") Ctor = W.PointerEvent || W.MouseEvent;
    else if (type.startsWith("mouse")) Ctor = W.MouseEvent;
    else Ctor = W.KeyboardEvent;
    el.dispatchEvent(new Ctor(type, Object.assign({ bubbles: true, cancelable: true, view: W }, extra || {})));
  };
  // v0.9.63 T3: per-phase buttons like a real mouse — 1 on down phases, 0 on up/click (was 1 everywhere).
  const pt = (x, y, type) => ({ clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", button: 0, buttons: (type === "pointerdown" || type === "mousedown") ? 1 : 0 });

  // v0.7.9: catch THROWN errors and return them as data — executeScript's
  // exceptionDetails reporting proved unreliable here (a bad-selector query
  // came back as success/null on Chrome 154). The envelope is deterministic.
  try {
  switch (op) {
    case "navigate": location.href = args.url; return { navigating: args.url };
    case "back": history.back(); return { ok: true };
    case "title_url": return { title: document.title, url: location.href };
    case "get_text": {
      const el = args.selector ? q(args.selector) : document.body;
      // v0.9.98 F1: banner/cursor overlay text must never leak into agent reads —
      // hapiTextNoOverlays hides our subtree, reads, RESTORES (never removes).
      return cap(hapiTextNoOverlays(el), args.max != null ? args.max : 20000);
    }
    case "html": return cap(hapiHtmlNoOverlays(q(args.selector)), args.max != null ? args.max : 50000);   // v0.9.98 F1: overlays stripped from the CLONE — live DOM untouched
    case "query": {
      const el = q(args.selector);
      return { tag: el.tagName, text: cap((hapiTextNoOverlays(el) || "").trim(), 200), selector: path(el) };   // v0.9.98 F1: overlay-aware text
    }
    case "click": {
      const el = q(args.selector);
      el.scrollIntoView({ block: "center" });
      // Full pointer sequence at the element center (React listens for
      // pointerdown/up, not just click). Fallback to el.click() if no rect.
      let center = null;
      try {
        const r = el.getBoundingClientRect();
        if (r && r.width) center = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      } catch (_) {}
      if (center) {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) fire(el, type, pt(center.x, center.y, type));   // v0.9.63 T3: per-phase buttons
      } else {
        el.click();
      }
      return { clicked: el.tagName, selector: path(el), center: center || null };
    }
    case "click_xy": {
      const el = document.elementFromPoint(args.x, args.y);
      if (!el) throw new Error("no element at " + args.x + "," + args.y);
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) fire(el, type, pt(args.x, args.y, type));   // v0.9.63 T3: per-phase buttons
      return { clicked: el.tagName, x: args.x, y: args.y, selector: path(el) };
    }
    case "type": {
      const el = q(args.selector);
      el.focus();
      reactSet(el, args.text || "");
      return { typed: el.tagName };
    }
    case "press": {
      const el = document.activeElement || document.body;
      const extra = { key: args.key, code: args.key, which: 0 };
      fire(el, "keydown", extra); fire(el, "keyup", extra);
      return { pressed: args.key };
    }
    case "scroll": {
      if (args.selector) { q(args.selector).scrollIntoView({ block: "center" }); return { scrolled: "selector" }; }
      W.scrollBy(0, args.dy != null ? args.dy : 800);
      return { scrollY: W.scrollY };
    }
    case "find": {
      const needle = (args.text || "").toLowerCase();
      if (!needle) throw new Error("find needs --text");
      const cands = [];
      // v0.9.98 F1: FILTER_REJECT on [data-hapi-overlay] subtrees skips the whole banner/
      // cursor (so "Take over" can never match --text) WITHOUT touching the live DOM.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, (n) => (hapiIsOverlay(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT));
      while (walker.nextNode()) {
        const el = walker.currentNode;
        const direct = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim();
        if (direct && direct.toLowerCase().includes(needle)) cands.push({ el, len: direct.length, text: direct });
      }
      cands.sort((a, b) => a.len - b.len);
      return { count: cands.length, matches: cands.slice(0, args.limit || 5).map((c) => ({
        text: cap(c.text, 120), selector: path(c.el), tag: c.el.tagName.toLowerCase(),
        disabled: !!(c.el.disabled || c.el.getAttribute("aria-disabled") === "true"),
      })) };
    }
    case "forms": {
      const out = []; const seen = new Set();
      for (const s of ["input", "textarea", "select", "button", "[role=button]", "a[href]"]) {
        for (const el of document.querySelectorAll(s)) {
          if (seen.has(el)) continue; seen.add(el);
          if (hapiIsOverlay(el)) continue;   // v0.9.98 F1: our "Take over" button must never appear in `hapi forms`
          const text = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
          out.push({
            tag: el.tagName.toLowerCase(), type: el.type || "", id: el.id || undefined, name: el.name || undefined,
            placeholder: el.placeholder || undefined, text: text ? cap(text, 60) : undefined,
            href: el.href || undefined, disabled: el.disabled || undefined, selector: path(el),
          });
          if (out.length >= 100) break;
        }
      }
      return out;
    }
    case "eval":
      try {
        const f = new W.Function("return (" + args.js + ")");
        const r = f();
        return { result: typeof r === "object" ? JSON.stringify(r).slice(0, 20000) : String(r).slice(0, 20000) };
      } catch (e) {
        throw new Error("eval failed (page CSP may block it): " + e.message);
      }
    case "capture":
      return { note: "capture is handled by the service worker (chrome.tabs.captureVisibleTab), not in-page" };
    default:
      throw new Error("unknown op: " + op);
  }
  } catch (e) {
    return { __hapi_err: String((e && e.message) || e) };
  }
}

// ============================================================ v0.9.47 per-agent tab isolation
// Boot: load the gear-toggle mode into sw state so hello carries it on first connect.
(async () => {
  try {
    const r = await chrome.storage.local.get(["hapi"]);
    sw.tabMode = (((r.hapi || {}).tabMode) === "shared") ? "shared" : "isolated";
    await ensureClientId();   // v0.9.89: identity ready before the first hello
    if (HAS_OFFSCREEN && sw.tabMode === "isolated") {
      swLog("NOTE: offscreen socket mode is active — per-agent isolation frames are SW-path only; attached tabs may show as unowned until re-attached");
    }
  } catch (_) {}
})();
// Gear toggle fired while the SW is alive → push the new mode to the bridge LIVE and refresh
// every attached tab's ownership frame so enforcement flips without a reconnect.
// v0.9.89: renaming this browser in Connection settings applies live (next hello carries it).
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !changes.hapi) return;
  const lbl = ((changes.hapi.newValue || {}).clientLabel) || "";
  if (lbl && String(lbl) !== sw.clientLabel) {
    sw.clientLabel = String(lbl).slice(0, 40);
    swLog("this browser is now labelled \"" + sw.clientLabel + "\"");
    if (sw.ws && sw.ws.readyState === WebSocket.OPEN) await swSend({ t: "client_label", label: sw.clientLabel });
  }
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !changes.hapi) return;
  const nv = changes.hapi.newValue || {};
  const ov = changes.hapi.oldValue || {};
  // v0.9.49: agent label rename → retitle already-created groups so their tabs stay owned.
  // Gid-based (hapi.agentGids) — race-safe even when sw.agents was empty at event time or the
  // event is missed entirely (a later syncAgentGroupTitles call picks it up). ISSUE #1 fix.
  const nl = (typeof nv.agentLabels === "object" && nv.agentLabels) ? nv.agentLabels : {};
  const ol = (typeof ov.agentLabels === "object" && ov.agentLabels) ? ov.agentLabels : {};
  if (JSON.stringify(nl) !== JSON.stringify(ol)) syncAgentGroupTitles();
  if ((nv.tabMode || "isolated") === (ov.tabMode || "isolated")) return;   // only mode flips matter here
  sw.tabMode = (nv.tabMode === "shared") ? "shared" : "isolated";
  try { swSend({ t: "tab_mode_set", mode: sw.tabMode }); } catch (_) {}
  for (const tabId of Object.keys(sw.attached)) {
    const ag = await tabOwnerAgent(tabId);
    if ((swTabOwners[tabId] || "") !== ag) {
      swTabOwners[tabId] = ag;
      try { swSend({ t: "tab_agent", tabId: Number(tabId), agent: ag }); } catch (_) {}
    }
  }
  swLog("tab mode → " + sw.tabMode);
});
