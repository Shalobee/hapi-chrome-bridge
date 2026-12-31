// tests_banner.js — v0.9.98 F1: "agent at work" banner + Take over pause (pure slice + wiring).
// FAILS against pre-fix HEAD (extension/banner.js absent + background.js/server.py/hapi_cli.py
// wiring missing). Mirrors the tests_inputvis.js pattern: pure-slice behavior on mock DOM
// fixtures + SOURCE-SHAPE contracts pinning the wiring in background.js.
// Run: node tests/tests_banner.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ban = require("../extension/banner.js");
const gate = require("../extension/gate.js");
const BG = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("  ok ", name); };

// ---- show-set: DERIVED single source (GATED_OPS ∪ {scroll}) ----
ok("T1 bannerOpsSet = GATED_OPS ∪ {scroll} ∪ CDP-presence ops (v0.9.114 doctrine)", () => {
  const ops = ban.bannerOpsSet(gate.GATED_OPS);
  for (const g of gate.GATED_OPS) assert.ok(ops.has(g), "must contain gated op " + g);
  assert.ok(ops.has("scroll"), "scroll must show the banner");
  // v0.9.114: eval-family ops that ride the debugger session MUST arm the pill —
  // an eval-heavy agent (YouTube upload field report) otherwise shows NO pill at all.
  for (const must of ["eval", "eval_status", "capture"])
    assert.ok(ops.has(must), must + " must show the banner (v0.9.114)");
  // binding-path read ops stay out: arming them would spin up a debugger just for presence.
  for (const ex of ["eval_cancel", "netlog", "get_text", "find", "query", "html", "forms", "wait_for", "title_url"])
    assert.ok(!ops.has(ex), ex + " must NOT show the banner");
});

ok("T2 bannerShouldShow: config-off or bannerFlag false ⇒ no inject; defaults on", () => {
  assert.strictEqual(ban.bannerShouldShow({}), true);
  assert.strictEqual(ban.bannerShouldShow({ configOn: false }), false, "hapi.banner=off ⇒ never inject");
  assert.strictEqual(ban.bannerShouldShow({ bannerFlag: false }), false, "run-frame banner:false ⇒ no inject");
  assert.strictEqual(ban.bannerShouldShow({ configOn: false, bannerFlag: true }), false);
  assert.strictEqual(ban.bannerShouldShow({ configOn: true, bannerFlag: true }), true);
});

// ---- inject-expr on a mock DOM ----
function el(tag) {
  const e = {
    tagName: tag, id: "", attrs: {}, children: [], style: {}, textContent: "", innerHTML: "", onclick: null,
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    appendChild(c) { this.children.push(c); c._parent = this; return c; },
    remove() { const p = this._parent; if (p) p.children = p.children.filter((x) => x !== this); },
    _find(id) { if (this.id === id) return this; for (const c of this.children) { const r = c._find(id); if (r) return r; } return null; },
  };
  return e;
}
function runInject(opts, prevTimers, prevCalls, existingBody) {
  const body = existingBody || el("body");
  const document = { body, getElementById: (id) => body._find(id), createElement: (t) => el(t), createElementNS: (ns, t) => { const e = el(t); e._ns = ns; return e; } };
  const timers = prevTimers || [];
  const calls = prevCalls || [];
  const win = { __hapiTakeover: (p) => calls.push(p) };
  const expr = ban.bannerInjectExpr(Object.assign({ nonce: "NONCE_" + (prevCalls ? prevCalls.length + 2 : 1) }, opts || {}));
  const r = new Function("document", "window", "setTimeout", "clearTimeout", "return " + expr)(
    document, win,
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    () => {});
  return { r, body, timers, calls, win };
}

ok("T3 idempotent install: second inject updates in place, ONE #__hapi_banner node", () => {
  const a = runInject({ who: "task-a" });
  assert.strictEqual(a.r, true);
  const banners = a.body.children.filter((c) => c.id === ban.BANNER_ID);
  assert.strictEqual(banners.length, 1, "first inject creates one banner");
  assert.strictEqual(banners[0].attrs["data-hapi-overlay"], "", "banner carries data-hapi-overlay");
  const b = runInject({ who: "task-b" }, a.timers, a.calls, a.body);
  assert.strictEqual(b.body.children.filter((c) => c.id === ban.BANNER_ID).length, 1, "no duplicate on re-inject");
  const msg = a.body._find(ban.BANNER_ID + "_msg");
  assert.ok(msg.textContent.includes("task-b"), "re-inject updates the who text");
});

ok("T4 renders (v0.9.100 pill copy): work mode = «who» is working here + Take over; pause = You have control + Resume", () => {
  const w = runInject({ who: "job-tracker" });
  const wm = w.body._find(ban.BANNER_ID + "_msg").textContent;
  assert.ok(wm.includes("job-tracker") && wm.includes("is working here"), wm);
  assert.ok(!wm.includes("Hapi ·"), "v0.9.100 dropped the Hapi · prefix — the WHO is the agent name");
  assert.strictEqual(w.body._find(ban.BANNER_ID + "_btn").textContent, "Take over");
  const p = runInject({ who: "x", paused: true });
  const pm = p.body._find(ban.BANNER_ID + "_msg").textContent;
  assert.ok(pm.includes("You have control"), pm);
  assert.strictEqual(p.body._find(ban.BANNER_ID + "_btn").textContent, "Resume");
});

ok("T5 takeover payload contract: ONE binding name __hapiTakeover, {a,n} nonce-bearing; untrusted clicks inert (v0.9.103)", () => {
  assert.strictEqual(ban.TAKEOVER_BINDING, "__hapiTakeover");
  const w = runInject({ who: "a", nonce: "N1" });
  w.body._find(ban.BANNER_ID + "_btn").onclick({ isTrusted: false });
  assert.strictEqual(w.calls.length, 0, "v0.9.103: synthetic (untrusted) click must NOT invoke the binding");
  w.body._find(ban.BANNER_ID + "_btn").onclick({ isTrusted: true });
  assert.strictEqual(w.calls.length, 1);
  assert.deepStrictEqual(JSON.parse(w.calls[0]), { a: "pause", n: "N1" }, "work-mode button must ask to PAUSE with the render nonce");
  const p = runInject({ paused: true, nonce: "N2" }, w.timers, w.calls, w.body);
  p.body._find(ban.BANNER_ID + "_btn").onclick({ isTrusted: true });
  assert.deepStrictEqual(JSON.parse(w.calls[1]), { a: "resume", n: "N2" }, "pause-mode button must ask to RESUME with the CURRENT render nonce");
});

ok("T6 escaping: quotes/emoji/HTML in who stay literal textContent (never HTML-parsed)", () => {
  const who = 'the user "🚀 <b>he said</b>" \\';
  const w = runInject({ who });
  const t = w.body._find(ban.BANNER_ID + "_msg").textContent;
  assert.ok(t.includes(who), "who must survive byte-for-byte, got: " + t);
});

ok("T7 page-side self-timer: work render schedules 6s hide; hide reports {a:hide}; pause renders schedule nothing", () => {
  assert.strictEqual(ban.BANNER_IDLE_MS, 6000);
  const w = runInject({ who: "a" });
  const timers = w.timers.filter((t) => t.ms === 6000);
  assert.strictEqual(timers.length, 1, "one page-side 6s self-timer per work render");
  // Fire it: banner fades out AND reports through the binding so the SW releases the hold.
  timers[0].fn();
  const hide = w.calls.map((c) => JSON.parse(c)).find((o) => o.a === "hide");
  assert.ok(hide, "self-hid must notify the SW via {a:hide}: " + JSON.stringify(w.calls));
  const p = runInject({ paused: true }, [], [], el("body"));
  assert.strictEqual(p.timers.filter((t) => t.ms === 6000).length, 0, "paused banner NEVER self-hides (Resume must stay live)");
});

ok("T8 CSP-safe shape: cssText/DOM only, no <script>, SMIL spinner, z-index 2147483646, only the button is pointer-events:auto", () => {
  const expr = ban.bannerInjectExpr({ who: "x" });
  assert.ok(!/<script|innerHTML\s*=\s*['"]<script/.test(expr), "no inline script");
  assert.ok(/animateTransform/.test(expr), "spinner present (SMIL, markup not script)");
  assert.ok(/z-index:2147483646/.test(expr), "z-index under the cursor overlay (2147483647)");
  const btn = expr.split("btn.style.cssText = \"")[1];
  assert.ok(/pointer-events:auto/.test(btn), "button is clickable");
  const strip = expr.split("b.style.cssText = \"")[1].split("\";")[0];
  assert.ok(/pointer-events:none/.test(strip), "strip never steals clicks");
});

// ---- read-op FILTER fixtures (helpers injected around makeCommand) ----
function helpers() {
  return new Function("document", ban.overlayFilterHelperSrc() + "\nreturn { hapiIsOverlay, hapiTextNoOverlays, hapiHtmlNoOverlays };")({});
}
function domNode(tag, opts) {
  opts = opts || {};
  const n = {
    tagName: tag.toUpperCase(), id: opts.id || "", textContent: opts.text || "",
    style: { display: opts.display || "" }, children: opts.children || [],
    attrs: opts.overlay ? { "data-hapi-overlay": "" } : {},
  };
  n.closest = (sel) => (sel === "[data-hapi-overlay]" && opts.overlay) ? n : (opts.inOverlayNode || null);
  n.querySelectorAll = (sel) => n.children.filter((c) => sel === "[data-hapi-overlay]" ? c.attrs["data-hapi-overlay"] !== undefined : true);
  n.cloneNode = () => { throw new Error("clone not needed in this fixture"); };
  n.innerText = opts.innerText;
  return n;
}

ok("T9 FILTER fixture (forms): Take over button must NOT appear in output AND stays in the DOM", () => {
  const realInput = domNode("input", { text: "" });
  const banner = domNode("div", { id: "__hapi_banner", overlay: true });
  const takeoverBtn = domNode("button", { text: "Take over", inOverlayNode: banner });
  const body = domNode("body", { children: [realInput, banner] });
  const { hapiIsOverlay } = helpers();
  const out = [];
  for (const elx of body.children) {           // the forms loop contract
    if (hapiIsOverlay(elx)) continue;
    out.push(elx);
  }
  assert.ok(!out.includes(banner) && !out.includes(takeoverBtn), "banner subtree must be skipped");
  assert.deepStrictEqual(body.children, [realInput, banner], "NOTHING may be removed mid-op (design fix iii)");
});

ok("T10 FILTER fixture (autocomplete candidates): banner never scores as a candidate container", () => {
  const listbox = domNode("ul", { text: "opt one|opt two" });
  const banner = domNode("div", { id: "__hapi_banner", overlay: true, text: "Hapi · agent is working in this tab|Take over" });
  const { hapiIsOverlay } = helpers();
  const cands = [];
  for (const c of [listbox, banner]) if (!hapiIsOverlay(c)) cands.push(c);
  assert.deepStrictEqual(cands, [listbox], "banner is a textbook candidate match — must be skipped");
});

ok("T11 hapiTextNoOverlays: banner text excluded, display RESTORED, node still in place", () => {
  const banner = domNode("div", { id: "__hapi_banner", overlay: true });
  banner.innerText = "Hapi · agent is working in this tab";
  const content = domNode("p", { text: "real page text" });
  content.innerText = "real page text";
  const body = domNode("body", { children: [content, banner] });
  body.innerText = "real page text\nHapi · agent is working in this tab";   // innerText ignores the hidden node at read time
  const { hapiTextNoOverlays } = helpers();
  const origDisplay = banner.style.display;
  // Simulate layout semantics: innerText getter honors display:none descendants.
  Object.defineProperty(body, "innerText", { configurable: true, get() {
    return this.children.filter((c) => c.style.display !== "none").map((c) => c.innerText || c.textContent).join("\n");
  } });
  const t = hapiTextNoOverlays(body);
  assert.strictEqual(t, "real page text", "banner text must not leak into get_text");
  assert.strictEqual(banner.style.display, origDisplay, "overlay display restored after the read");
  assert.strictEqual(body.children.length, 2, "banner node still in the DOM (never removed)");
});

ok("T12 hapiHtmlNoOverlays strips overlays from the CLONE only", () => {
  const live = { attrs: {}, children: [] };
  const clone = {
    attrs: {},
    children: [{ attrs: { "data-hapi-overlay": "" }, remove() { this.removed = true; } }],
    querySelectorAll() { return this.children; },
    outerHTML: "<html/>",
  };
  const elx = { cloneNode: () => clone, outerHTML: "<html with banner/>" };
  const { hapiHtmlNoOverlays } = helpers();
  const r = hapiHtmlNoOverlays(elx);
  assert.ok(clone.children[0].removed, "overlay removed from the CLONE");
  assert.strictEqual(live.children.length, 0, "live DOM untouched");
  assert.strictEqual(r, "<html/>");
});

// ---- background.js wiring (source-shape contracts; all fail pre-fix) ----
ok("T13 importScripts banner.js", () => {
  assert.ok(/importScripts\("banner\.js"\)/.test(BG));
});

ok("T14 bannerOps DERIVED from gate.js export (single source, never hand-listed)", () => {
  assert.ok(/bannerOpsSet\(GATED_OPS\)/.test(BG), "BANNER_OPS must be derived via bannerOpsSet(GATED_OPS)");
});

ok("T15 banner = NAMED HOLD \"banner\" (design fix i: holdAdd/holdDel via BANNER_HOLD)", () => {
  assert.ok(/holdAdd\((?:tabId|tid), BANNER_HOLD\)/.test(BG), "banner hold add");
  assert.ok(/holdDel\((?:tabId|tid), BANNER_HOLD\)/.test(BG), "banner hold release");
});

ok("T16 ONE binding name: background.js uses TAKEOVER_BINDING, never a second literal", () => {
  assert.ok(/Runtime\.addBinding/.test(BG) && /name: TAKEOVER_BINDING/.test(BG), "addBinding must use the shared constant");
  assert.ok(!/["']__hapiTakeover["']/.test(BG), "background.js must not hardcode a second binding NAME (constants only; comments may name it)");
  assert.ok(/already exists/i.test(BG), "addBinding collision must be swallowed (it REJECTS, does not shadow)");
});

ok("T17 Runtime.bindingCalled handled in the existing debugger.onEvent listener", () => {
  assert.ok(/"Runtime\.bindingCalled"/.test(BG));
  assert.ok(/handleTakeoverAction/.test(BG));
});

ok("T18 pause persists + boot restore + boot/reconcile re-arm (design fix ii; v0.9.104 re-point: boot re-arms read the RESTORED swPaused map, both mode branches)", () => {
  assert.ok(/hapi\.pausedTabs|pausedTabs\[String\(tid\)\]/.test(BG), "storage persistence");
  assert.ok(/swPaused\.set\(Number\(tid\), true\)/.test(BG), "boot restore into the in-memory mirror");
  const rearm = (BG.match(/swPaused\.has\(Number\(tid\)\)\) bannerArm/g)) || [];
  assert.ok(rearm.length >= 2, "boot re-arm of paused banners in BOTH boot branches (pre-v0.9.104 read cfg.pausedTabs, which the hapiPaused migration had already deleted)");
  assert.ok(!/cfg\.pausedTabs \|\| \{\}\)\[tid\]\) bannerArm/.test(BG), "dead cfg.pausedTabs re-arm read must be gone (v0.9.104 boot-rearm fix)");
  assert.ok(/rearmPlan\(new Set\(\[\.\.\.swPaused\.keys\(\)\]\), cdpAttached\)/.test(BG), "reconcile re-arm pass");
});

ok("T19 rejection ordering: paused BEFORE gateIntercept (inline), at replay, in panel exec, and as runInTab belt", () => {
  const inline = BG.slice(BG.indexOf("// Phase 3 slice A: approval gate"), BG.indexOf("// Phase 3 slice A: approval gate") + 2400);
  assert.ok(inline.indexOf("pausedError(msg.tabId)") < inline.indexOf("await gateIntercept(msg)"), "inline: paused check before the gate");
  assert.ok(/paused check at REPLAY/i.test(BG), "gateResolve replay checks paused");
  const panelExec = BG.slice(BG.indexOf('case "exec": {'), BG.indexOf('case "op_cancel": {'));
  assert.ok(panelExec.indexOf("pausedError(msg.tabId)") >= 0 && panelExec.indexOf("pausedError(msg.tabId)") < panelExec.indexOf("shouldGate(msg.op, gOrigin"), "panel exec path checks paused before the gate (v0.9.106 re-point: navigateGuard block sits between them now, so the old 400-char window regex no longer spans)");
  assert.ok(/const perr = pausedError\(tabId\);\s*\n\s*if \(perr\) throw perr;/.test(BG), "runInTab belt");
});

ok("T20 machine-readable fields in ALL THREE background.js error whitelists (fourth lives in hapi_cli.py)", () => {
  const hits = BG.split("\n").filter((l) => /"tab_paused", "code"/.test(l)).length;
  assert.ok(hits >= 3, "expected tab_paused+code in gateResolve/inline/panel whitelists, got " + hits);
});

ok("T21 bridge passthrough frame {t:tab_paused} + navigation/detach/tab-close cleanup (v0.9.104 re-point: rides bridgeSend so offscreen installs deliver it too)", () => {
  assert.ok(/bridgeSend\(\{ t: "tab_paused", tabId: tid, paused: !!paused \}\)/.test(BG), "gate_state-pattern frame via bridgeSend");
  assert.ok(/handleTabNavigated\(tabId\)/.test(BG), "navigation releases the hold + clears pause");
  assert.ok(/swPaused\.delete\(tid\)/.test(BG) && /bindingAdded\.delete\(tabId\)/.test(BG), "tab close + detach cleanup");
});

ok("T22 read-op FILTER wired into every extraction (in place, never remove)", () => {
  assert.ok(/hapiTextNoOverlays\(el\)/.test(BG), "get_text overlay-aware");
  assert.ok(/hapiHtmlNoOverlays\(q\(args\.selector\)\)/.test(BG), "html clone-strip");
  assert.ok(/FILTER_REJECT/.test(BG) && /createTreeWalker/.test(BG), "find skips overlay subtrees");
  assert.ok(/if \(hapiIsOverlay\(el\)\) continue;/.test(BG), "forms skips the Take over button");
  assert.ok(/ov\(el\)\) continue/.test(BG), "autocomplete skips overlay candidates");
  assert.ok(/e\.closest&&e\.closest\("\[data-hapi-overlay\]"\)\)continue/.test(BG), "dom_click --text finder guard");
  assert.ok(/overlayFilterHelperSrc\(\)/.test(BG), "helpers injected around makeCommand");
});

ok("T23 open_tab banner inject runs AFTER attach completes", () => {
  const seg = BG.slice(BG.indexOf("async function doOpenTab"), BG.indexOf("async function ensureClientId"));
  const attachAt = seg.indexOf("resolveAttach(tab.id");
  const injAt = seg.indexOf("bannerArm(tab.id");
  assert.ok(injAt > attachAt && attachAt > 0, "bannerArm must run after resolveAttach in doOpenTab");
});

ok("T24 who = msg.owner stamped by the CLI (no new server stamp); config gate wired", () => {
  assert.ok(/who: String\(msg\.owner \|\| ""\)/.test(BG) || /who: String\(msg\.owner \|\| ''\)/.test(BG), "run path feeds msg.owner");
  assert.ok(/bannerCfgOn\(\)/.test(BG), "hapi.banner config consulted fresh per op");
  assert.ok(/ctx\.bannerOn !== false/.test(BG), "run-frame banner:false honored");
});

// ---- v0.9.102 exact-Claude shape (the user: whole-WINDOW frame, pill FLUSH to the top) ----
const BAN_SRC = fs.readFileSync(path.join(__dirname, "..", "extension", "banner.js"), "utf8");
ok("T25 whole-window frame: blue inset border over the viewport, pointer-events none, overlay-tagged", () => {
  const e = ban.bannerInjectExpr({ who: "x" });
  assert.ok(ban.FRAME_ID === "__hapi_frame", "stable frame id");
  assert.ok(/position:fixed;inset:0/.test(e), "frame spans the WHOLE viewport edge");
  assert.ok(/border:3px solid rgba\(59,130,246,\.85\)/.test(e), "our blue, whole-window (not a per-element ring)");
  assert.ok(/pointer-events:none/.test(e), "frame never eats clicks");
});

ok("T26 pill flush to top edge: top:0, open top border, bottom-rounded; follow/ring fully retired", () => {
  const e = ban.bannerInjectExpr({ who: "x" });
  assert.ok(/top:0;left:50%;transform:translateX\(-50%\)/.test(e), "touches the top of the page, centered");
  assert.ok(/border-top:0/.test(e) && /border-radius:0 0 999px 999px/.test(e), "flat against the top edge");
  assert.ok(!/offsetWidth/.test(e), "v0.9.102 removed the follow-the-action anchoring (the user's ask)");
  assert.ok(!/hlRingExpr/.test(BAN_SRC) && !/bannerTouch/.test(BG), "per-element ring + follow wiring gone from BOTH files");
});

ok("T27 pause removes the FRAME (agent not working) but keeps the pill; hide fades BOTH together", () => {
  const e = ban.bannerInjectExpr({ who: "x", paused: true });
  assert.ok(/if \(fr\) fr\.remove\(\);/.test(e), "paused => frame gone");
  const w = runInject({ who: "x" });
  assert.ok(w.body._find(ban.BANNER_ID) && w.body._find(ban.FRAME_ID), "work render installs pill AND frame");
  const p = runInject({ who: "x", paused: true });
  assert.ok(p.body._find(ban.BANNER_ID) && !p.body._find(ban.FRAME_ID), "pause render: pill stays, frame absent");
  const work = ban.bannerInjectExpr({ who: "x" });
  assert.ok(/for \(const id of \[ID, FID\]\)/.test(work), "idle hide fades pill+frame as one unit");
});

// ---- v0.9.103 security-review contracts (background.js side; every pin FAILS pre-fix) ----
function fnSrc(name) {
  const m = new RegExp("function " + name + "\\([^)]*\\) [{\\s\\S]*?\\n}").exec(BG);
  if (!m) throw new Error("function not found: " + name);
  return m[0];
}
ok("T28 SW-side nonce: render mints+stores, handler REJECTS missing/stale nonce payloads", () => {
  assert.ok(/const swNonce = new Map\(\)/.test(BG), "swNonce map declared");
  assert.ok(/bannerInjectExpr\(\{ who:[^}]*nonce: takeoverNonce\(tid\) \}\)/.test(BG), "every render mints a fresh nonce into the inject");
  const h = fnSrc("handleTakeoverAction");
  assert.ok(/if \(!nonce \|\| nonce !== swNonce\.get\(tid\)\)/.test(h), "handler gates on the CURRENT render nonce");
  assert.ok(/REJECTED on tab/.test(h), "forged/stale payloads are logged (auditable)");
  assert.ok(/handleTakeoverAction\(tabId, a, String\(act\.n \|\| ""\)\)/.test(BG), "bindingCalled forwards the payload nonce (pre-fix: no nonce existed)");
});
ok("T29 pause SURVIVES navigation AND external detach — only Resume/detach/tab-close clears it", () => {
  const nav = fnSrc("handleTabNavigated");
  assert.ok(!/setPaused\(/.test(nav), "pre-fix navigation cleared the pause (silent hand-back to the agent)");
  assert.ok(/bannerRender\(tid, "", true\)/.test(nav), "paused pill is RE-RENDERED into the new document (Resume never stranded)");
  const detachIdx = BG.indexOf("USER PAUSE SURVIVES an external detach");
  assert.ok(detachIdx > 0, "detach path carries the v0.9.103 contract comment");
  assert.ok(!/if \(swPaused\.has\(tabId\)\) setPaused\(tabId, false\)/.test(BG), "pre-fix onDetach cleared the pause (DevTools/Cancel = unprompted un-pause)");
  assert.ok(/if \(swPaused\.has\(Number\(tabId\)\)\) \{\n\s*bannerArm\(String\(tabId\), "", true\)/.test(BG), "swAttach re-arms the paused pill on every re-attach");
});
ok("T30 same-origin auto-follow NEVER detaches a paused tab (hapi open pause-escape closed)", () => {
  assert.ok(/if \(\(rp\.hapiPaused \|\| \{\}\)\[String\(oldTabId\)\]\) return;/.test(BG), "onCreated follow skips when the OLD tab is paused (pre-fix it detached it, deleting the pause)");
});
ok("T31 pause map lives in its OWN storage key (whole-hapi-blob write races can't drop it)", () => {
  const sp = fnSrc("setPaused");
  assert.ok(/chrome\.storage\.local\.set\(\{ hapiPaused: p \}\)/.test(sp), "setPaused writes only hapiPaused");
  assert.ok(!/pausedTabs/.test(sp), "setPaused no longer read-modify-writes the hapi blob");
  assert.ok(/One-time migration from the old nested key/.test(BG), "boot migrates hapi.pausedTabs -> hapiPaused");
});
ok("T32 pause state re-announced to the bridge after every announce burst (status honest after restart; v0.9.104 re-point: frames ride bridgeSend, which is swSend verbatim in sw-socket mode)", () => {
  const n = (BG.match(/for \(const tid of swPaused\.keys\(\)\) bridgeSend\(\{ t: "tab_paused", tabId: Number\(tid\), paused: true \}\)/g) || []).length;
  assert.ok(n >= 2, "both announce paths re-send tab_paused frames (got " + n + ")");
  assert.ok(!/for \(const tid of swPaused\.keys\(\)\) swSend/.test(BG), "no direct-swSend announce left (bridgeSend invariant)");
});
ok("T33 typing: pause stops the key loop mid-op; emoji/newline fixed; type no longer wipes", () => {
  const t = fnSrc("cdpTypeRealKeys");
  assert.ok(/if \(swPaused\.has\(Number\(tabId\)\)\) return \{ typed: i, paused_midway: true \}/.test(t), "loop re-checks the human pause between keys (pre-fix: checked only at dispatch)");
  const ks = fnSrc("cdpKeySeq");
  assert.ok(/k === "\\n" \|\| k === "\\r"/.test(ks) && /"Enter"/.test(ks), "newline maps to a real Enter key (pre-fix: silent rawKeyDown, dropped)");
  assert.ok(/cp >= 32 && cp !== 127/.test(ks), "printable by CODE POINT — emoji survive (pre-fix: k.length===1 dropped them)");
  assert.ok(/op === "type" \? args\.clear === true : args\.clear !== false/.test(BG), "`type` no longer select-all+deletes (documented no-clear default restored)");
  assert.ok(/"Page\.enable"/.test(BG), "Page.enable sent — frameNavigated cleanup was dead code pre-fix");
});

ok("T34 banner who: unnamed driver falls back to the tab's OWN agent, not bare 'an agent'", () => {
  assert.strictEqual(ban.bannerWhoLabel("HAPi-main", "hermes"), "HAPi-main", "explicit frame owner still wins");
  assert.strictEqual(ban.bannerWhoLabel("", "hermes"), "hermes", "no owner → the tab's owning agent (popup/group name)");
  assert.strictEqual(ban.bannerWhoLabel(undefined, " gemini "), "gemini", "null-safe + trimmed");
  assert.strictEqual(ban.bannerWhoLabel("", ""), "an agent", "truly unknown keeps the filler");
  assert.strictEqual(ban.bannerWhoLabel("x".repeat(80), ""), "x".repeat(60), "60-char cap kept");
  assert.ok(/bannerArm\(tabId, bannerWhoLabel\(ctx\.who, swTabAgent\(tabId\)\), false\)/.test(BG), "run path wires the fallback");
  assert.ok(/bannerRender\(tid, bannerWhoLabel\("", swTabAgent\(tid\)\), false\)/.test(BG), "resume render wires the fallback");
  assert.ok(/function swTabAgent\(tabId\)/.test(BG), "swTabAgent helper exists (swTabOwners first, persisted attach entry second)");
});

ok("T35 C3 re-arm never resurrects a PAUSED banner as active (e2e S3 regression)", () => {
  const i = BG.indexOf("async function bannerRearm");
  assert.ok(i !== -1, "bannerRearm exists");
  const body = BG.slice(i, BG.indexOf("\n}", i + 10));
  assert.ok(/swPaused\.has\(Number\(tabId\)\)/.test(body), "re-arm renders the tab's REAL paused state, not hardcoded false");
  assert.ok(!/, false\)/.test(body), "no hardcoded paused=false render in the re-arm path");
});

console.log(`\n${pass} passed`);