// banner.js — v0.9.98 F1: in-page "agent at work" banner + Take over pause.
// Pure and node-testable (tests_banner.js), mirroring the holds.js/swheal.js/inputcad.js
// pattern: no chrome APIs, importScripts'd into the SW, functions land in global scope.
//
// Why: the user wants Claude/Gemini-style presence — a strip across the top of a tab while
// the agent works there, with a "Take over" button that pauses the agent (machine-readable
// tab_paused rejections) until he clicks Resume. The four design fixes this slice carries:
//  (i)   the banner's LIVE LIFETIME is held by a named CDP hold "banner" (background.js) —
//        bindings/banner die at the per-op detach, so without the hold Take over is a dead
//        button exactly in the idle window it exists for;
//  (ii)  pause persists via chrome.storage hapi.pausedTabs (SW glue; this slice only renders);
//  (iii) read ops FILTER [data-hapi-overlay] subtrees IN PLACE (never remove mid-op — that
//        destroys the live indicator); helper source lives here, injected around makeCommand;
//  (iv)  hide is a PAGE-SIDE self-timer (this file) — an SW setTimeout dies with the SW and
//        chrome.alarms floor is 30s. The SW only injects/updates; when the timer fires the
//        page reports itself through the takeover binding ({a:"hide"}) so the SW releases
//        the "banner" hold and the debugger detaches again.
"use strict";

const BANNER_ID = "__hapi_banner";
// ONE binding name everywhere (Runtime.addBinding + window.__hapiTakeover + the page-side
// payload calls). Unique enough to dodge name collisions — addBinding REJECTS on collision
// (it does not shadow), so the SW swallows "already exists" and keeps the page's binding.
const TAKEOVER_BINDING = "__hapiTakeover";
// Idle self-hide (ms). Every bannerShow inject resets it (idempotent install below).
const BANNER_IDLE_MS = 6000;
// v0.9.102 whole-window frame (the user's exact-Claude ask): the "agent owns this window"
// border. Shares the pill's idempotent install + self-timer lifecycle.
const FRAME_ID = "__hapi_frame";

// bannerOpsSet(gatedOps) — the ops that show the banner: GATED_OPS ∪ {scroll}, DERIVED
// from gate.js's export (single source — never hand-list, or the two drift). scroll is
// state-changing enough to be visible but stays ungated. background.js calls this with
// GATED_OPS; tests pin the derived shape.
function bannerOpsSet(gatedOps) {
  const s = new Set();
  try { for (const x of (gatedOps || [])) s.add(String(x)); } catch (_) { /* non-iterable → scroll-only */ }
  s.add("scroll");
  // v0.9.114 (the user doctrine: "the pill shows no matter what, like the blue border"):
  // an agent doing eval-heavy work (YouTube upload editing field report) made the pill
  // vanish entirely — eval-family ops ride the debugger session but armed nothing, so
  // between gated ops the pill never existed. These ops ALWAYS have a live CDP session
  // anyway (no extra attach); read-only binding-path ops (find/get_text/…) stay out to
  // avoid spinning up a debugger just for presence — the 6 s idle window + neighboring
  // ops cover those gaps.
  s.add("eval"); s.add("eval_status"); s.add("capture");
  return s;
}

// bannerShouldShow({configOn, bannerFlag}) — pure decision for one op:
//  configOn: hapi.banner !== "off" (config-off ⇒ no inject at all);
//  bannerFlag: run-frame `banner` (CLI --no-banner sends false; missing = true).
function bannerShouldShow(opts) {
  const o = opts || {};
  if (o.configOn === false) return false;
  if (o.bannerFlag === false) return false;
  return true;
}

// takeoverPayload(action) — the binding payload contract (page → SW):
// JSON text {a: "pause" | "resume" | "hide"}. "hide" comes from the page-side self-timer.
function takeoverPayload(action) {
  return JSON.stringify({ a: String(action) });
}

// bannerInjectExpr(opts) — JS expression that IDEMPOTENTLY installs/updates the presence.
// v0.9.102 (the user, exact-Claude shape): TWO parts while the agent works —
//  1. a FRAME around the WHOLE WINDOW (blue border inset at the viewport edge — Claude's
//     "working in this window" outline, not a per-element ring), and
//  2. a small rounded PILL pinned FLUSH to the top edge of the page (its top touches the
//     page top, like Claude's): "«who» is working here" + Take over link (the ONLY
//     pointer-events:auto element — the presence never steals clicks).
// opts: { who, paused, nonce }. nonce: SW-issued per-render secret the binding payload
// must carry (see call() below) — without it every takeover action is unauthenticated.
// paused ⇒ pill says "You have control", the FRAME is REMOVED (the
// agent is not working — the human is), NO self-timer (the pause pill must stay live until
// Resume; the "banner" hold keeps the debugger attached so the binding lands).
// who text goes through JSON.stringify + textContent — quotes/emoji-safe, never HTML-parsed.
function bannerInjectExpr(opts) {
  const o = opts || {};
  const who = String(o.who == null ? "an agent" : o.who).slice(0, 60) || "an agent";
  const paused = !!o.paused;
  const nonce = String(o.nonce || "");
  return `(() => {
    const ID = ${JSON.stringify(BANNER_ID)};
    const FID = ${JSON.stringify(FRAME_ID)};
    const WHO = ${JSON.stringify(who)};
    const PAUSED = ${paused};
    const BIND = ${JSON.stringify(TAKEOVER_BINDING)};
    const NONCE = ${JSON.stringify(nonce || "")};
    const IDLE_MS = ${BANNER_IDLE_MS};
    // v0.9.103 security review: EVERY binding call carries the SW-issued NONCE for the
    // CURRENT render (page closures cannot be read from outside; stale payloads fail),
    // and only a TRUSTED user click may invoke it — a page script calling the binding
    // directly, or faking btn.click(), gets nothing. This is what makes "only a human
    // can resume" actually true against hostile page JS and planted async evals.
    const call = (action) => { try { if (NONCE && typeof window[BIND] === "function") window[BIND](JSON.stringify({ a: action, n: NONCE })); } catch (e) {} }
    // 1. WHOLE-WINDOW FRAME — the "agent owns this window" outline. Removed while paused.
    let fr = document.getElementById(FID);
    if (PAUSED) {
      if (fr) fr.remove();
    } else {
      if (!fr) {
        fr = document.createElement("div");
        fr.id = FID;
        fr.setAttribute("data-hapi-overlay", "");
        fr.style.cssText = "position:fixed;inset:0;z-index:2147483000;border:3px solid rgba(59,130,246,.85);box-shadow:inset 0 0 12px rgba(59,130,246,.35);pointer-events:none;";
        (document.body || document.documentElement).appendChild(fr);
      }
      fr.style.transition = "none"; fr.style.opacity = "1";
    }
    // 2. PILL flush to the top edge.
    let b = document.getElementById(ID);
    if (!b) {
      b = document.createElement("div");
      b.id = ID;
      b.setAttribute("data-hapi-overlay", "");   // read ops + covered_by guard skip our subtree
      b.style.cssText = "position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483646;display:inline-flex;align-items:center;gap:7px;padding:5px 14px;background:rgba(240,246,255,.97);border:1.5px solid #3b82f6;border-top:0;border-radius:0 0 999px 999px;color:#1e293b;font:13px/1.2 system-ui,sans-serif;box-shadow:0 2px 10px rgba(37,99,235,.28);pointer-events:none;opacity:1;max-width:min(92vw,520px);";
      const sp = document.createElement("div");
      sp.style.cssText = "width:14px;height:14px;flex:0 0 14px;";
      // v0.9.114: SVG built via createElementNS, NOT innerHTML — Trusted Types pages
      // (YouTube) reject raw HTML assignment and threw the pill away entirely
      // (field report 2026-12-30). DOM construction APIs are never filtered.
      const SVGNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(SVGNS, "svg");
      svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
      const circ = document.createElementNS(SVGNS, "circle");
      circ.setAttribute("cx", "12"); circ.setAttribute("cy", "12"); circ.setAttribute("r", "9");
      circ.setAttribute("fill", "none"); circ.setAttribute("stroke", "#3b82f6"); circ.setAttribute("stroke-width", "3");
      circ.setAttribute("stroke-dasharray", "14 42"); circ.setAttribute("stroke-linecap", "round");
      const anim = document.createElementNS(SVGNS, "animateTransform");
      anim.setAttribute("attributeName", "transform"); anim.setAttribute("type", "rotate");
      anim.setAttribute("from", "0 12 12"); anim.setAttribute("to", "360 12 12");
      anim.setAttribute("dur", "1.1s"); anim.setAttribute("repeatCount", "indefinite");
      circ.appendChild(anim); svg.appendChild(circ); sp.appendChild(svg);
      const msg = document.createElement("span");
      msg.id = ID + "_msg";
      msg.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      const btn = document.createElement("button");
      btn.id = ID + "_btn";
      btn.style.cssText = "flex:0 0 auto;pointer-events:auto;background:none;border:0;color:#2563eb;font:600 12.5px system-ui,sans-serif;cursor:pointer;padding:0 2px;";
      b.appendChild(sp); b.appendChild(msg); b.appendChild(btn);
      (document.body || document.documentElement).appendChild(b);
    }
    // Self-timer reset (mirror of the cursor overlay's removal pattern): any previous
    // hide is cancelled, so successive ops keep the presence alive while work continues.
    if (window.__hapiBannerT) { clearTimeout(window.__hapiBannerT); window.__hapiBannerT = 0; }
    b.style.transition = "none"; b.style.opacity = "1";
    const msg = document.getElementById(ID + "_msg");
    const btn = document.getElementById(ID + "_btn");
    if (PAUSED) {
      msg.textContent = "You have control — agent paused";
      btn.textContent = "Resume";
    } else {
      msg.textContent = WHO + " is working here";
      btn.textContent = "Take over";
    }
    btn.onclick = (e) => { if (!e.isTrusted) return; call(PAUSED ? "resume" : "pause"); };   // v0.9.103: synthetic dispatchEvent/.click() from page JS is not trusted — the button only answers real user input
    if (!PAUSED) {
      // v0.9.106 C3: the schedule tail is exposed (one line — no new logic) so a long
      // op's bannerRearm can re-arm the SAME hide closure without a re-render (nonce stays).
      window.__hapiBannerArm = () => {
        window.__hapiBannerT = setTimeout(() => {
          window.__hapiBannerT = 0;
          for (const id of [ID, FID]) {
            const el = document.getElementById(id);
            if (!el) continue;
            el.style.transition = "opacity .3s ease-out"; el.style.opacity = "0";
            setTimeout(((i) => () => { const el2 = document.getElementById(i); if (el2) el2.remove(); })(id), 320);
          }
          call("hide");
        }, IDLE_MS);
      };
      // (iv) PAGE-SIDE hide: SW never schedules. On fire BOTH parts fade out together and
      // we report through the binding so the SW releases the "banner" hold.
      window.__hapiBannerArm();
    } else {
      window.__hapiBannerArm = null;   // paused: a touch must never re-arm the work-mode hide
    }
    return true;
  })()`;
}

// overlayFilterHelperSrc() — helper source injected in the SAME scope as makeCommand
// (runInTab wraps the eval: `(() => { <helpers> return (makeCommand)(op,args) })()`).
// These are the in-place overlay FILTER used by read ops (get_text/html/query/find/
// forms + dom_click matchers). Rules:
//  - hapiIsOverlay: node inside a [data-hapi-overlay] subtree (walk with closest).
//  - hapiTextNoOverlays: layout-aware innerText with overlay descendants hidden via
//    style.display=none, then RESTORED. Synchronous → the browser paints nothing in
//    between; nodes are never removed (the banner/cursor survive their own read).
//  - hapiHtmlNoOverlays: serialize via a CLONE with overlay descendants removed — the
//    live DOM is never touched.
function overlayFilterHelperSrc() {
  return `
  const hapiIsOverlay = (el) => { try { return !!(el && el.closest && el.closest("[data-hapi-overlay]")); } catch (e) { return false; } };
  const hapiTextNoOverlays = (el) => {
    let hidden = [];
    try { hidden = Array.from(el.querySelectorAll("[data-hapi-overlay]")); } catch (e) {}
    const prev = hidden.map((h) => h.style.display);
    for (const h of hidden) h.style.display = "none";
    let t;
    try { t = el.innerText; } catch (e) { t = undefined; }
    if (t == null) t = el.textContent || "";
    hidden.forEach((h, i) => { h.style.display = prev[i] != null ? prev[i] : ""; });
    return t;
  };
  const hapiHtmlNoOverlays = (el) => {
    try {
      const c = el.cloneNode(true);
      c.querySelectorAll("[data-hapi-overlay]").forEach((n) => n.remove());
      return c.outerHTML;
    } catch (e) { try { return el.outerHTML; } catch (_) { return ""; } }
  };`;
}

// v0.9.105: banner identity fallback. A run frame with no `owner` (bare CLI without
// HAPI_TASK, MCP client without a label) must NOT render the anonymous "an agent" filler —
// fall back to the agent that ACTUALLY OWNS the tab in the extension (attach-registry /
// group ownership), which is exactly the name the popup and group labels show.
function bannerWhoLabel(ctxWho, tabAgent) {
  const w = String(ctxWho == null ? "" : ctxWho).trim();
  if (w) return w.slice(0, 60);
  const a = String(tabAgent == null ? "" : tabAgent).trim();
  if (a) return a.slice(0, 60);
  return "an agent";
}

// bannerRearmExpr() — v0.9.106 (defect C3): a LONG op (real-keys typing runs minutes for
// 1000 chars) re-arms the page-side idle timer WITHOUT a full re-inject. The one-line
// schedule tail of bannerInjectExpr is stored on the window AT EVERY RENDER, so the re-arm
// re-arms the hide through the SAME closure the render left behind — the takeover NONCE
// inside the pill's handlers is never rotated mid-op, and a paused pill (which never
// stores a tail) is never re-armed (the page stays honest with the human's control).
// Returns false when the pill vanished (a re-arm racing the timer, or the page removed it)
// — the SW then falls back to a full bannerRender.
function bannerRearmExpr() {
  return `(() => {
    const ID = ${JSON.stringify(BANNER_ID)};
    if (!document.getElementById(ID)) return false;
    if (typeof window.__hapiBannerArm === "function") window.__hapiBannerArm();
    else if (window.__hapiBannerT) { clearTimeout(window.__hapiBannerT); window.__hapiBannerT = 0; }   // paused pill: no schedule tail — leave it alone
    return true;
  })()`;
}

// Node test hook — inert in the service worker (no `module` global there).
if (typeof module !== "undefined" && module.exports) {
  module.exports = { BANNER_ID, FRAME_ID, TAKEOVER_BINDING, BANNER_IDLE_MS, bannerOpsSet, bannerShouldShow, takeoverPayload, bannerInjectExpr, bannerRearmExpr, overlayFilterHelperSrc, bannerWhoLabel };
}
