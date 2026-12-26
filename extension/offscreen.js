"use strict";
// Hapi Chrome Bridge — offscreen document (persistent WebSocket owner).
// MV3 service workers get terminated after ~30s idle, which kills long-lived
// WebSockets. The offscreen document is the official persistent-context
// escape hatch: it stays alive until the browser closes or we remove it.
//
// Responsibilities:
//   - owns the WebSocket to the Pi bridge + reconnect/backoff
//   - keeps the attached-tab registry (chrome.storage.session)
//   - forwards bridge `run` frames to the service worker (chrome.scripting
//     is SW-only) and sends the `result` back over the socket
//
// The service worker owns tab operations (tabs/permissions/scripting) and
// relays popup commands here.

const state = {
  url: "",
  token: "",
  clientId: "",    // v0.9.104: per-install identity (defect F3) — must ride the hello
  clientLabel: "",
  ws: null,
  backoff: 1000,
  phase: "idle", // idle | connecting | connected | error
  attached: {},  // tabId -> {title, url, origin, agent?}
  log: [],
  connectAttempt: null, // in-flight socket (synchronous double-connect guard)
  heartbeat: null,      // 20s keepalive ping interval
};

function log(msg) {
  state.log.push({ t: Date.now(), msg });
  if (state.log.length > 40) state.log.shift();
}

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

async function loadConfig() {
  const r = await chrome.storage.local.get(["hapi"]);
  const c = r.hapi || {};
  state.url = c.url || "";
  state.token = c.token || "";
  // v0.9.104 (defect F3): the SW owns the per-install client_id (ensureClientId); read it
  // here too so a boot-connected hello is never anonymous on the bridge (__legacy__ slot,
  // degraded M2 per-record bookkeeping). setConfig args can also carry it fresh from the SW.
  state.clientId = String(c.clientId || "").slice(0, 32);
  state.clientLabel = String(c.clientLabel || "").slice(0, 40);
}

async function loadAttached() {
  const r = await chrome.storage.session.get(["attached"]);
  state.attached = r.attached || {};
}

async function saveAttached() {
  await chrome.storage.session.set({ attached: state.attached });
}

// v0.9.104: one shape for every wire attach frame (boot announce, reannounce, live attach)
// — title/url/origin plus the resolved owning agent when known (parity with the
// sw-socket frame, background.js swAttach).
function attachFrame(tabId, meta) {
  const f = { t: "attach", tabId, title: meta.title, url: meta.url, origin: meta.origin };
  if (meta.agent) f.agent = String(meta.agent);
  return f;
}

function connect() {
  if (!state.url) { state.phase = "idle"; log("no bridge URL configured"); return; }
  // Synchronous in-flight guard (same as background.js): state.ws is only set
  // in onopen (async), so a concurrent connect() between `new WebSocket` and
  // onopen used to open a SECOND socket -> bridge 4000 detach storm.
  if (state.connectAttempt) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  state.phase = "connecting";
  log("connecting to " + state.url);
  let ws;
  try { ws = new WebSocket(state.url); } catch (e) {
    state.phase = "error"; log("ws ctor fail: " + e.message); scheduleReconnect(); return;
  }
  state.connectAttempt = ws;   // ← synchronous guard
  const t = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) { try { ws.close(); } catch (_) {} } }, 6000);
  ws.onopen = () => {
    clearTimeout(t);
    state.connectAttempt = null;   // hand off to state.ws
    state.backoff = 1000;
    state.ws = ws;
    state.phase = "connected";
    log("connected to bridge");
    send({ t: "hello", token: state.token, name: "hapi-chrome-bridge", version: chrome.runtime.getManifest().version, role: "ext", mode: "offscreen", client_id: state.clientId, label: state.clientLabel });
    for (const [tabId, meta] of Object.entries(state.attached)) {
      send(attachFrame(Number(tabId), meta));   // v0.9.104: agent stamp rides the frame (bridge ownership parity)
    }
    send({ t: "announce_done", count: Object.keys(state.attached).length });   // v0.9.88: burst complete
    // v0.9.104 (defect F4 parity): re-announce human Take overs after EVERY connect
    // (parity with the sw-socket burst, v0.9.103). The pause lives in its own storage
    // key, readable right here — the bridge's status view must never show a paused tab
    // as drivable after a bridge restart.
    chrome.storage.local.get(["hapiPaused"]).then((pr) => {
      for (const tid of Object.keys((pr && pr.hapiPaused) || {})) send({ t: "tab_paused", tabId: Number(tid), paused: true });
    }).catch(() => {});
    startHeartbeat();   // keepalive ping so the bridge never sees us as idle
  };
  ws.onclose = (e) => {
    if (state.connectAttempt === ws) state.connectAttempt = null;
    if (state.ws === ws) { state.ws = null; state.phase = "error"; }
    stopHeartbeat();
    if (e.code === 4401) { log("bridge REJECTED token — check it"); scheduleReconnect(); return; }
    if (e.code === 4000) log("replaced by a newer extension socket (expected)");
    log("disconnected (" + e.code + "), reconnecting");
    scheduleReconnect();
  };
  ws.onerror = () => { log("ws error — check URL/network"); };
  ws.onmessage = (m) => {
    let msg; try { msg = JSON.parse(m.data); } catch (_) { return; }
    if (msg.t === "reannounce") {
      for (const [tabId, meta] of Object.entries(state.attached)) {
        send(attachFrame(Number(tabId), meta));   // v0.9.104: agent stamp survives reannounce
      }
      send({ t: "announce_done", count: Object.keys(state.attached).length });   // v0.9.88
      log("reannounce: " + Object.keys(state.attached).length + " tabs");
      return;
    }
    if (msg.t === "op_cancel") {
      // v0.9.106 (defect O2): the bridge stops an in-flight run with {t:"op_cancel", id}, but
      // the SW owns NO socket in offscreen mode — pre-fix this frame died right here (only
      // reannounce/run were handled) and every exec-path typing op was a zombie typist for a
      // CLI that had already given up. Relay to the SW router (case "op_cancel"), which joins
      // A1's rid-scoped cancel scheme; ack on OUR socket once the SW has recorded it
      // (parity with the sw-socket path's op_cancel_ack).
      chrome.runtime.sendMessage({ cmd: "op_cancel", id: msg.id }, (resp) => {
        if (chrome.runtime.lastError) { log("op_cancel relay failed: " + chrome.runtime.lastError.message); return; }
        send({ t: "op_cancel_ack", id: String(msg.id || "") });
      });
      return;
    }
    if (msg.t === "run") {
      // v0.9.104 (defect F4): owner + banner must survive the hop — they feed the in-page
      // "who is working here" banner and the CLI --no-banner opt-out on the exec path.
      chrome.runtime.sendMessage(
        { cmd: "exec", id: msg.id, tabId: msg.tabId, op: msg.op, args: msg.args || {}, owner: msg.owner, banner: msg.banner },
        (resp) => {
          const err = chrome.runtime.lastError;
          const out = (resp && resp.ok)
            ? { t: "result", id: msg.id, ok: true, data: resp.data }
            : { t: "result", id: msg.id, ok: false, error: (resp && resp.error) || (err && err.message) || "exec failed" };
          send(out);
        }
      );
    }
  };
}

function scheduleReconnect() {
  const delay = state.backoff;
  state.backoff = Math.min(state.backoff * 2, 30000);
  setTimeout(connect, delay);
}
// v0.9.106 (defect O5b): deliberately retire the live/in-flight socket so the NEXT
// connect() speaks with fresh config. Handlers are nulled FIRST so the old socket's
// onclose cannot schedule a competing reconnect behind the new one.
function retireSocket() {
  stopHeartbeat();
  const kill = (ws) => {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch (_) {}
  };
  kill(state.connectAttempt);
  kill(state.ws);
  state.connectAttempt = null;
  state.ws = null;
  state.phase = "idle";
  state.backoff = 1000;
}
// Keepalive ping every 20s (same as SW-socket mode) so the bridge tracks
// liveness and never treats us as idle.
function startHeartbeat() {
  stopHeartbeat();
  state.heartbeat = setInterval(() => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) send({ t: "ping", ts: Date.now() });
  }, 20000);
}
function stopHeartbeat() {
  if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // v0.9.106 (defect O1): chrome.runtime.sendMessage is a BROADCAST — popup, panel, SW
  // and this doc all receive it. Without a target filter the default branch below
  // answered EVERY SW-owned UI cmd (attachTab, detachTab, pairBridge, set_gate_mode,
  // panel_state, approve_pending...) with {unknown cmd}; that sendResponse beats the
  // SW's async path, so those controls were DEAD in offscreen mode while this doc was
  // alive. Only messages explicitly stamped target:"offscreen" (background.js
  // sendToOffscreen) belong to us — everything else returns false, unanswered.
  if (!msg || msg.target !== "offscreen") return false;
  (async () => {
    if (!msg || !msg.cmd) { sendResponse({ ok: false, error: "unknown message" }); return; }
    try {
      switch (msg.cmd) {
        case "status": {
          const s = {
            ok: true,
            connected: state.phase === "connected" && state.ws && state.ws.readyState === WebSocket.OPEN,
            phase: state.phase,
            url: state.url,
            attached: Object.entries(state.attached).map(([id, m]) => ({ tabId: Number(id), title: m.title, url: m.url, origin: m.origin, agent: m.agent || "" })),
            log: state.log.slice(-10),
          };
          sendResponse(s); break;
        }
        case "setConfig": {
          const prev = { url: state.url, token: state.token, clientId: state.clientId, clientLabel: state.clientLabel };
          state.url = (msg.args && msg.args.url) || "";
          state.token = (msg.args && msg.args.token) || "";
          if (msg.args && msg.args.client_id) state.clientId = String(msg.args.client_id).slice(0, 32);
          if (msg.args && msg.args.label) state.clientLabel = String(msg.args.label).slice(0, 40);
          // v0.9.104 (defect F1): READ-MODIFY-WRITE. This line used to write
          // { hapi: { url, token } } — a FULL OVERWRITE of the whole blob, and boot
          // relays setConfig on EVERY SW wake in offscreen mode, so gate settings,
          // the clientId, hapi.attached and group tracking were wiped on each restart.
          // The top-level "hapiPaused" key (v0.9.103) is never touched by this write.
          const r = await chrome.storage.local.get(["hapi"]);
          const h = Object.assign({}, r.hapi || {}, { url: state.url, token: state.token });
          if (state.clientId && !h.clientId) { h.clientId = state.clientId; h.clientLabel = state.clientLabel || h.clientLabel || ""; }
          await chrome.storage.local.set({ hapi: h });
          // v0.9.106 (defect O5b): connect() guards an OPEN/CONNECTING socket, so relaying
          // setConfig while the link was live was a SILENT NO-OP — pairing rotation and
          // credential changes never took effect until the socket died on its own. If the
          // config actually CHANGED, retire the live socket and reconnect on the new one
          // immediately. Identical config (the every-SW-wake boot relay) must NOT churn the
          // link, so the check is value-based, not arrival-based.
          const changed = prev.url !== state.url || prev.token !== state.token ||
                          prev.clientId !== state.clientId || prev.clientLabel !== state.clientLabel;
          if (changed) retireSocket();
          connect();
          sendResponse({ ok: true }); break;
        }
        case "attach": {
          // v0.9.104 (defect F2): background.js sendToOffscreen wraps the payload under
          // `args` — reading msg.tabId/msg.meta off the frame top stored the tab under
          // key "undefined" and sent wire frames with tabId/title/origin undefined.
          // Also stamp the resolved owning agent (parity with swAttach's bridge frame).
          const a = (msg.args && typeof msg.args === "object") ? msg.args : msg;
          const meta = Object.assign({}, a.meta || {});
          if (a.agent) meta.agent = String(a.agent);
          state.attached[a.tabId] = meta;
          await saveAttached();
          send(attachFrame(Number(a.tabId), meta));
          log("attach tab " + a.tabId + " (" + meta.origin + ")" + (meta.agent ? " \u2192 " + meta.agent : ""));
          sendResponse({ ok: true }); break;
        }
        case "detach": {
          const a = (msg.args && typeof msg.args === "object") ? msg.args : msg;
          // v0.9.106 (defect O5a): the bridge/SW may hand us the tabId as a STRING; attach
          // already coerces Number on its wire frame — detach must too, or the bridge keeps
          // a phantom attach under 7 while this doc deleted "7".
          const tid = Number(a.tabId);
          if (String(a.tabId) in state.attached || tid in state.attached) {
            delete state.attached[a.tabId];
            delete state.attached[tid];
            await saveAttached();
            send({ t: "detach", tabId: tid });
            log("detach tab " + tid);
          }
          sendResponse({ ok: true }); break;
        }
        case "syncAttached": {
          // v0.9.106 (defect O5c): attach-registry split-brain fix. The SERVICE WORKER is
          // the single source of truth for attachments: it owns attach/detach consent
          // (resolveAttach/resolveDetach mirror into storage.local hapi.attached) and prunes
          // dead tabs on every boot. This doc's storage.session copy is only a CACHE for
          // announce/reannounce payloads — boot() now pushes the authoritative set as a
          // replaceAll below, so a pruned tab can never be re-announced from a stale cache.
          const m = (msg.args && msg.args.attached) || {};
          state.attached = {};
          for (const [k, v] of Object.entries(m)) {
            const tid = Number(k);
            if (!Number.isFinite(tid) || !v || typeof v !== "object") continue;   // junk-proof the cache
            state.attached[tid] = Object.assign({}, v);
          }
          await saveAttached();
          log("syncAttached: " + Object.keys(state.attached).length + " tabs (SW authoritative)");
          sendResponse({ ok: true }); break;
        }
        case "send": {
          // v0.9.104 (defect F4): SW-originated bridge frames (tab_paused takeover relay,
          // op_event journal mirror) — in offscreen mode the SW has NO socket, so without
          // this channel those decisions dead-letter into swQueue forever and the bridge
          // `status` never learns the tab is paused. Only extension-internal senders reach
          // this listener (chrome.runtime.onMessage), same trust level as "exec".
          const f = msg.args && msg.args.frame;
          if (!f || typeof f.t !== "string") { sendResponse({ ok: false, error: "send needs a frame with a t field" }); break; }
          sendResponse({ ok: send(f) }); break;
        }
        default:
          sendResponse({ ok: false, error: "unknown cmd: " + msg.cmd });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // async
});

(async () => {
  await loadConfig();
  await loadAttached();
  if (state.url) connect();
  // tell the SW we're ready (it may have raced our init)
  chrome.runtime.sendMessage({ cmd: "ready" }, () => void chrome.runtime.lastError);
})();
