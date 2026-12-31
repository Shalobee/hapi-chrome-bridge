#!/usr/bin/env python3
"""tests_release_e2e.py — live end-to-end regression suite past v0.9.70 (task t_4e3a55f1).

Drives a REAL headless Chromium (extension loaded unpacked from ./extension) through
a REAL bridge (spawned ISOLATED on 127.0.0.1:16320 with an ephemeral token + scratch
state files) and the REAL hapi_cli.py — zero mocks. Replaces e2e_chrome.py, which
died on Chrome's hex CDP target ids (int() crash); this suite treats every target id
as an opaque string. The production bridge (16319) and its state files are never
touched.

Scenarios (v0.9.97-103 + v0.9.104 security batch, live-only ground):
  S1  agent-at-work pill arms on a state-changing op; a page click that lands on the
      pill self-reports covered_by.hapi_own_ui AND pauses (trusted click); every op
      then refused with [tab_paused]; tab_paused event rides the bridge log
  S2  pause SURVIVES: page reload, SSO-style page-initiated cross-origin nav (paused
      pill re-rendered on the new doc), an external CDP debugger attach attempt
      (DevTools/Cancel class), re-attach re-arm, SW restart, bridge restart
      (status paused_tabs re-announced)
  S3  page JS CANNOT resume a human pause: synthetic .click(), direct binding call
      without the nonce, direct call with a stale nonce — all inert; swLog proves the
      nonce rejections (v0.9.103 nonce + isTrusted contract)
  S4  `hapi open <same-site>` does NOT detach or un-pause a paused tab; the new tab
      is drivable
  S5  ask-mode gate: navigate queues on the DESTINATION origin (not the tab's
      current, allowlisted origin); javascript: destination refused (bad_scheme);
      approval after the tab MOVED is refused (origin_changed)
  S6  second REAL browser pairs via `hapi invite` code (never the bridge token);
      strict addressing at N=2 (ambiguous_client), --client routing, per-record
      tab/pause isolation; B killed mid-flight -> only B's rid orphaned (A's op
      completes, browser_disconnected for B's); `hapi revoke` closes the revoked
      client's OWN panel socket (panel_by_ws, v0.9.103)
  S7  Take over STOPS an in-flight form_fill mid-op: paused_midway + readback is a
      strict prefix + second field skipped at the field boundary + nothing typed
      after the pause
  S0  TYPING CONTRACT vs Chromium's CDP parameter validation (pin for live defect
      D1 — see DEFECTS below)
  S8  typing honesty: `type` keeps existing text (no clear), `type_in` replaces;
      emoji + newlines land verbatim (code-point chars count); --speed means SPEED
      (2 faster, 0.5 slower, 0 fastest — the fixed inversion); form_fill metadata
      fast:true/false reported honestly in both directions
  S9  group-churn pin (D3 fix): rapid detach->re-attach x3 ends attached and stays
      attached seconds later (no late-echo drag-detach); a REAL drag-out to a user
      'Work' group still detaches; a REAL drag-in into our agent group attaches

LIVE PRODUCTION DEFECTS PINNED (found by this suite; NOT fixed here — suite-only card):
  D1  cdpKeySeq's v0.9.103 printability check tests only the FIRST code point of the
      key name, so NAMED keys (Backspace, Enter, Escape, Space, ArrowLeft, Delete...)
      are sent as {type:"keyDown", key:"Backspace", text:"Backspace"} and Chromium
      rejects the frame: Input.dispatchKeyEvent -32602 Invalid 'text' parameter.
      Repro (any attached tab, Chromium 156):
        hapi press --tab N --key Backspace      -> error -32602 Invalid 'text' parameter
        hapi type_in --tab N --selector #f1 --text hi --fast   -> same (clear path)
        hapi form_fill --fields '[{"selector":"#f1","text":"hi"}]' -> same
      i.e. type_in and form_fill are broken on their DEFAULT path; real-keys typing of
      "\n" (Enter) is broken too. Playwright's crInput only sends `text` for
      single-character keys — the protocol requires text <= 1 character.
      Expected fix shape: printable = Array.from(k).length <= 1 && cp >= 32 && cp != 127
      && !modifiers. Until then every scenario that needs a working clear passes
      --no-clear / per-field "clear": false, and the affected assertions run as xfail
      pins (xcheck): they report XFAIL while the defect lives and XPASS->FAIL once it
      is fixed, so the marker can never silently linger.
  D2  the v0.9.103 paused-pill RE-ARM stringifies the tab id: attachRegistry calls
      bannerArm(String(tabId)) (the only stringifying caller), so cdpEnsure reaches
      chrome.debugger.attach with a string -> "expected integer, found string", the
      render carrying the NEW binding nonce never lands, and the human's Resume click
      is then refused with "missing/stale binding nonce" — the tab is stuck paused.
      Blast radius is bigger than the popup/drag path: the tabs.onUpdated title
      mirror calls resolveAttach on EVERY title change, so a paused tab on any page
      that touches document.title has its pill poisoned within ~1s of pausing.
      Only detach (detachRegistry clears swPaused + hapiPaused) releases the pause.
      Suite contract while D2 lives: every human-Resume-click assertion is an
      xcheck(D2) pin, and the battery continues through unpause_hard() (the
      detach+re-attach reset). The pins flip to XPASS->FAIL when the fix lands.

Resume contract (PRODUCT DESIGN, not a defect): while a tab is paused, every
agent-channel op — including a CLI `click` on the pill — is refused with
[tab_paused]; only the human can hand the tab back. The suite therefore simulates
the human with a FOREIGN CDP session on the PAGE target (Input.dispatchMouseEvent =
trusted user input, exactly the DevTools/Playwright path). The takeover direction
(CLI click landing on the pill while the tab is ACTIVE) is the S1-covered path.

D3 — FIXED (v0.9.107; pinned by S9 below): group-churn race on rapid detach
    -> re-attach (was observed live on headless Chromium 156 during the
    suite's D2 workaround). The membership classifier now re-reads the LIVE
    chrome.tabs.get().groupId and compares against the settled baseline
    (tabSettledGid) set by our own completed actions — a late groupId echo
    can no longer drag-detach a freshly re-attached tab — and every
    membership mutation is serialized per tab (tabTxn). The suite's
    re-attach-retry workarounds in unpause_hard/ensure_paused are DELETED;
    S9 churns detach->re-attach x3 and pins the tab still attached seconds
    later, plus drag-out/drag-in positive controls.

D4 — v0.9.103 gate-replay guard makes APPROVED navigate cards unexecutable:
    gateResolve() replay (background.js ~276) refuses when the tab's CURRENT origin
    differs from the card's quoted origin ("origin_changed"). For navigate the card
    quotes the DESTINATION (v0.9.19 decision-on-destination rule), and the tab by
    definition has not reached it yet -> every approved navigate card is falsely
    rejected with "origin_changed — the tab moved (DEST -> CUR) since the card was
    shown". Pinned as xcheck in S5 (D4). Repro: ask mode, navigate to a
    non-allowlisted origin, approve without moving the tab -> refused, never runs.

D5 — paired-browser identity mismatch makes revoke-by-visible-name a no-op:
    the pairing-store entry keeps the INVITE label ("hapi invite --label X" /
    pairBridge arg), while the live status/browsers row shows the extension's
    hello label (auto "Linux XXXX"). `revoke <visible-label>` matches neither
    label nor key (server _match_keys: store-label/key/verifier only), so it
    deletes nothing, kicks no sockets, and the panel socket survives. Repro in
    S5's sibling S6 probe: pair browser B, read its label off `hapi browsers`,
    revoke by that label -> `hapi clients` still lists the entry, panel socket
    never closes; revoke by the store label works. Pinned xcheck in S6.

Run: python3 tests_release_e2e.py [--only S1,S5] [--keep-up]
Exit 0 = every check passed. Scratch lives in out/e2e/. The bridge token and the
paired-browser credential are NEVER printed (swept at the end).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRATCH = ROOT / "out" / "e2e"
CLI = str(ROOT / "bridge" / "hapi_cli.py")
SERVER = str(ROOT / "bridge" / "server.py")
BRIDGE_PORT = 16320
CDP_A, CDP_B = 9336, 9337
HTTP_A1, HTTP_A2, HTTP_B = 8899, 8900, 8901   # origins A, A2, B (127.0.0.2)
ORIGIN_A = f"http://127.0.0.1:{HTTP_A1}"
ORIGIN_A2 = f"http://127.0.0.1:{HTTP_A2}"
ORIGIN_B = f"http://127.0.0.2:{HTTP_B}"
BRIDGE_URL = f"ws://127.0.0.1:{BRIDGE_PORT}"

FAILS: list[str] = []
OUTPUTS: list[str] = []          # every CLI stdout/stderr, swept for token leaks at the end


XFAILS: list[str] = []          # pinned live production defects (see DEFECTS in docstring)
COUNTS = {"pass": 0, "fail": 0, "xfail": 0}


def check(name: str, cond, detail: str = "") -> bool:
    print(("  PASS  " if cond else "  FAIL  ") + name + ("" if cond else f"   [{detail}]"), flush=True)
    COUNTS["pass" if cond else "fail"] += 1
    if not cond:
        FAILS.append(name)
    return bool(cond)


def xcheck(name: str, defect: str, cond, detail: str = "") -> bool:
    """Assertion blocked by a KNOWN production defect. XFAIL while the defect lives;
    once it is fixed this reports XPASS and counts as a failure until the marker is
    removed (so the pin cannot silently rot into a pass)."""
    if cond:
        print(f"  XPASS {name}   [{defect} appears FIXED — remove the xfail pin]", flush=True)
        COUNTS["fail"] += 1
        FAILS.append(name + " (xfail now passes: fix landed, promote to check)")
        return False
    print(f"  XFAIL {name}   [{defect}]", flush=True)
    COUNTS["xfail"] += 1
    XFAILS.append(name)
    print(f"         defect evidence: {detail[:300]}", flush=True)
    return False


def poll_until(fn, timeout: float, every: float = 0.5) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            if fn():
                return True
        except Exception:
            pass
        time.sleep(every)
    return False


def _port_open(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


# ------------------------------------------------------------------ pages
# The in-page reporter observes the takeover pill from INSIDE the page (where the
# truth lives) and POSTs each sample to its own origin's test server, which appends it
# to out/e2e/obs-<port>.jsonl. That is the only way to see pill state across a reload
# or a page-initiated (SSO-style) cross-origin jump: agent ops are refused while the
# tab is paused, the takeover hold keeps the debugger attached, and headless
# chrome.tabs titles come back empty, so neither the CLI nor chrome.tabs can read it.
# The title mirror stays as a human-readable extra.
PAGE_P1 = """<!doctype html><html><head><meta charset="utf-8"><title>HAPI-E2E-A</title></head><body>
<h1 id="head">Hapi E2E Page</h1>
<p class="para">The quick brown fox jumps over the lazy dog.</p>
<input id="f1" placeholder="f1" style="margin:6px;">
<input id="f2" placeholder="f2" style="margin:6px;">
<textarea id="ta" rows="4" cols="24" style="margin:6px;"></textarea>
<button id="topbtn" style="position:fixed;top:5px;left:50%;transform:translateX(-50%);padding:10px 24px;">TOP</button>
<script>
try {
  // SSO-style self-jump support: a planted setTimeout dies when the page reloads,
  // so the pending jump lives in sessionStorage and re-arms on EVERY load — but
  // once the jump FIRES it is marked consumed (hapiSsoDone), so later visits to
  // origin A in this tab never re-jump.
  var done = sessionStorage.getItem("hapiSsoDone");
  var sj = sessionStorage.getItem("hapiSsoHref"), sat = Number(sessionStorage.getItem("hapiSsoAt") || 0);
  if (!done && sj && sat) {
    var fire = function () {
      sessionStorage.setItem("hapiSsoDone", "1");
      sessionStorage.removeItem("hapiSsoHref"); sessionStorage.removeItem("hapiSsoAt");
      location.href = sj;
    };
    if (Date.now() >= sat) fire();
    else setTimeout(fire, sat - Date.now());
  }
} catch (e) {}
try {
  sessionStorage.setItem("wdStart", String(Date.now()));
  setInterval(function(){
    var t0 = Number(sessionStorage.getItem("wdStart") || Date.now());
    var p = document.getElementById("__hapi_banner");
    var btn = document.getElementById("__hapi_banner_btn");
    var fr = document.getElementById("__hapi_frame");
    document.title = "HAPI-E2E-A|t" + Math.floor((Date.now() - t0) / 1000) +
      "|P" + (p && p.isConnected ? 1 : 0) +
      "|F" + (fr && fr.isConnected ? 1 : 0) +
      "|B" + (btn ? btn.textContent : "-");
    try {
      fetch("/obs", { method: "POST", body: JSON.stringify({
        page: "HAPI-E2E-A", t: Date.now(), href: location.href,
        pill: !!(p && p.isConnected), frame: !!(fr && fr.isConnected),
        btn: btn ? btn.textContent : "-",
        msg: (document.getElementById("__hapi_banner_msg") || {}).textContent || "-"
      }) }).catch(function(){});
    } catch (e) {}
  }, 700);
} catch (e) { document.title = "HAPI-E2E-A|wd-fail:" + e; }
</script></body></html>"""

PAGE_P2 = PAGE_P1.replace("HAPI-E2E-A", "HAPI-E2E-B")


PAGE_TT = """<!doctype html><html><head><meta charset="utf-8"><title>HAPI-E2E-TT</title></head><body>
<h1 id="head">Trusted Types page</h1>
<input id="tt1" placeholder="tt1" style="margin:6px;">
<button id="topbtn" style="position:fixed;top:6px;left:50%;transform:translateX(-50%);padding:10px 24px;">TOP</button>
<script>window.__ttBtnClicked = 0; document.getElementById('topbtn').addEventListener('click', function(){ window.__ttBtnClicked++; });</script>
</body></html>"""


class PageHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        # v0.9.114 S13: /tt is served WITH a Trusted Types CSP — innerHTML sinks throw,
        # exactly like YouTube Creator Studio (field report 2026-12-30: the cursor +
        # pill injections used innerHTML, so click ops FAILED outright on such pages).
        if self.path.startswith("/tt"):
            body = PAGE_TT.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Security-Policy", "require-trusted-types-for 'script'")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        # B's browser loads ORIGIN_B/p1 — origin (not just path /p2) selects the
        # B-branded page so S6's per-origin title asserts hold.
        is_b = self.path.startswith("/p2") or self.server.server_address[1] == HTTP_B
        body = (PAGE_P2 if is_b else PAGE_P1).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if not self.path.startswith("/obs"):
            self.send_response(404)
            self.end_headers()
            return
        n = int(self.headers.get("Content-Length") or 0)
        line = self.rfile.read(n).decode(errors="replace").strip()
        if line:
            with open(SCRATCH / f"obs-{self.server.server_address[1]}.jsonl", "a") as fh:
                fh.write(line + "\n")
        self.send_response(204)
        self.end_headers()

    def log_message(self, *a):
        pass


# ------------------------------------------------------------------ CDP helpers
def cdp_json(port: int) -> list[dict]:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=5) as r:
        return json.loads(r.read().decode())


def cdp_new_tab(port: int, url: str) -> str:
    req = urllib.request.Request(f"http://127.0.0.1:{port}/json/new?{url}", method="PUT")
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())["id"]   # hex id: opaque string, never int()


def cdp_close_target(port: int, target_id: str) -> None:
    req = urllib.request.Request(f"http://127.0.0.1:{port}/json/close/{target_id}", method="GET")
    try:
        urllib.request.urlopen(req, timeout=5).read()   # answer is plain text, not JSON
    except Exception:
        pass


class SwDriver:
    """Runtime.evaluate against the extension's MV3 service worker target.
    Hex target ids are treated as opaque strings (the e2e_chrome.py int() bug).

    NOTE on the popup path: chrome.runtime.sendMessage from INSIDE the SW never
    reaches the SW's own listener ("Receiving end does not exist" — verified live),
    and headless Chromium has no popup UI to click. So `call()` invokes the exact
    function the popup/panel message router dispatches to (same body, same storage
    writes, same side effects). The attach-consent path (resolveAttach) is therefore
    exercised verbatim; the IPC envelope itself is not (documented limitation)."""

    def __init__(self, port: int):
        self.port = port

    def sw_ws_url(self) -> str | None:
        try:
            for t in cdp_json(self.port):
                if t.get("type") == "service_worker":
                    return t["webSocketDebuggerUrl"]
        except Exception:
            pass
        return None

    def eval(self, expr: str, timeout: float = 25.0):
        import websockets
        ws_url = self.sw_ws_url()
        if not ws_url:
            raise RuntimeError("no service_worker target (SW asleep/dead?)")

        async def _run():
            async with websockets.connect(ws_url, open_timeout=5, max_size=16_000_000) as ws:
                await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                                          "params": {"expression": expr, "awaitPromise": True,
                                                     "returnByValue": True}}))
                while True:
                    m = json.loads(await asyncio.wait_for(ws.recv(), timeout))
                    if m.get("id") == 1:
                        res = m.get("result", {})
                        if "exceptionDetails" in res:
                            raise RuntimeError(str(res["exceptionDetails"])[:400])
                        return res.get("result", {}).get("value")
        return asyncio.run(_run())

    def call(self, fn: str, *args):
        """Await a top-level SW function (popup/panel router bodies)."""
        js = ("(async()=>{const r=await new Promise(res=>%s(%s,res));return r;})()"
              % (fn, ", ".join(json.dumps(a) for a in args)))
        return self.eval(js)

    # popup-equivalent helpers (each mirrors the router case it stands in for)
    def set_config(self, url: str, token: str):
        return self.eval("(async()=>{try{await resolveSetConfig(%s);return {ok:true};}"
                         "catch(e){return {ok:false,error:String(e.message||e)};}})()"
                         % json.dumps({"url": url, "token": token}))

    def attach_tab(self, tab_id: int):
        return self.eval("(async()=>{try{const t=await chrome.tabs.get(%d);"
                         "if(!t.url||!/^https?:/i.test(t.url))return{ok:false,error:'non-http'};"
                         "const meta={title:t.title,url:t.url,origin:new URL(t.url).origin};"
                         "const ag=await resolveAttach(t.id,meta,'');"
                         "const g=await hapiGroupAdd(t.id,ag);"
                         "return {ok:true,data:meta,group:g};}"
                         "catch(e){return {ok:false,error:String(e.message||e)};}})()" % tab_id)

    def detach_tab(self, tab_id: int):
        return self.eval("(async()=>{try{await resolveDetach(%d);await hapiGroupRemove(%d);"
                         "return {ok:true};}catch(e){return {ok:false,error:String(e.message||e)};}})()"
                         % (tab_id, tab_id))

    def gate_mode(self, mode: str):
        return self.eval("(async()=>{try{const r=await chrome.storage.local.get(['hapi']);"
                         "const c=r.hapi||{};c.gate=Object.assign({},c.gate,{mode:%s});"
                         "await chrome.storage.local.set({hapi:c});pushGateState();return {ok:true};}"
                         "catch(e){return {ok:false,error:String(e.message||e)};}})()"
                         % json.dumps(mode))

    def gate_origin(self, origin: str, remove: bool = False):
        """allow_origin / remove_origin router bodies (read-modify-write + pushGateState)."""
        mutate = ("c.gate.allowlist = c.gate.allowlist.filter(x => String(x).trim().toLowerCase() !== %s);"
                  % json.dumps(origin.lower())) if remove else (
                 "if (!c.gate.allowlist.includes(%s)) c.gate.allowlist.push(%s);"
                 % (json.dumps(origin.lower()), json.dumps(origin.lower())))
        return self.eval("(async()=>{try{const r=await chrome.storage.local.get(['hapi']);"
                         "const c=r.hapi||{};c.gate=Object.assign({},c.gate);"
                         "c.gate.allowlist=Array.isArray(c.gate.allowlist)?c.gate.allowlist:[];"
                         + mutate +
                         "await chrome.storage.local.set({hapi:c});pushGateState();return {ok:true};}"
                         "catch(e){return {ok:false,error:String(e.message||e)};}})()")

    def pending_list(self):
        return self.eval("(async()=>({ok:true,pending:[...gateQueue.values()]}))()")

    def pair_bridge(self, url: str, code: str, label: str):
        return self.eval("(async()=>await pairBridge(%s))()"
                         % json.dumps({"url": url, "code": code, "label": label}))

    def gate_decide(self, rid, approve: bool):
        return self.eval("(async()=>{try{gateResolve(%s,%s,%s);return {ok:true};}"
                         "catch(e){return {ok:false,error:String(e.message||e)};}})()"
                         % (json.dumps(rid), "true" if approve else "false",
                            json.dumps("rejected_by_user")))


# ------------------------------------------------------------------ browser
class Browser:
    def __init__(self, tag: str, cdp_port: int):
        self.tag, self.port = tag, cdp_port
        self.prof = SCRATCH / f"profile-{tag}"
        shutil.rmtree(self.prof, ignore_errors=True)
        self.proc = subprocess.Popen(
            ["chromium", "--headless=new", "--no-sandbox", "--disable-gpu",
             f"--remote-debugging-port={cdp_port}", f"--user-data-dir={self.prof}",
             f"--load-extension={ROOT / 'extension'}", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.sw = SwDriver(cdp_port)
        if not poll_until(lambda: bool(self.sw.sw_ws_url()), 60, 1):
            raise RuntimeError(f"[{tag}] chromium/service-worker never came up")

    def alive(self) -> bool:
        return self.proc.poll() is None

    def kill(self) -> None:
        try:
            self.proc.send_signal(signal.SIGKILL)
        except Exception:
            pass


# ------------------------------------------------------------------ bridge + CLI
class TestBridge:
    def __init__(self):
        self.token = "e2e-" + "%032x" % random.SystemRandom().getrandbits(128)
        self.log_path = SCRATCH / "bridge-events.log"
        self.proc = self._spawn()

    def _spawn(self):
        env = dict(os.environ,
                   HAPI_TASKS_FILE=str(SCRATCH / "tasks.json"),
                   HAPI_CLIENTS_FILE=str(SCRATCH / "clients.json"),
                   HAPI_DEFAULTS_FILE=str(SCRATCH / "defaults.json"),
                   HAPI_MAX_BROWSERS="2")
        # stderr goes to a file so a boot failure is diagnosable (never token-bearing:
        # the token is an argv arg, and argv isn't echoed by the server).
        errlog = open(SCRATCH / "bridge-stderr.log", "ab")
        self._errlog = errlog
        return subprocess.Popen(
            [sys.executable, SERVER, "--bind", "127.0.0.1", "--port", str(BRIDGE_PORT),
             "--token", self.token, "--log-file", str(self.log_path)],
            cwd=str(ROOT), env=env, stdout=subprocess.DEVNULL, stderr=errlog)

    def wait_up(self) -> bool:
        return poll_until(lambda: self.proc.poll() is None and _port_open(BRIDGE_PORT), 20, 0.3)

    def restart(self) -> None:
        try:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass
        self.proc = self._spawn()
        if not self.wait_up():
            raise RuntimeError("test bridge failed to restart")


class Harness:
    def __init__(self, bridge: TestBridge):
        self.bridge = bridge
        self.env = dict(os.environ, HAPI_TOKEN=bridge.token, HAPI_URL=BRIDGE_URL)

    def cli(self, *argv, timeout: float = 60.0):
        """Returns (ok, stdout, stderr). The token rides in env only, never argv."""
        p = subprocess.run([sys.executable, CLI, *argv], capture_output=True, text=True,
                           env=self.env, timeout=timeout)
        OUTPUTS.append(p.stdout + p.stderr)
        return p.returncode == 0, p.stdout, p.stderr

    def cli_json(self, *argv, timeout: float = 60.0):
        ok, out, err = self.cli(*argv, timeout=timeout)
        try:
            return json.loads(out) if ok else None
        except Exception:
            return None

    def cli_bg(self, *argv, timeout: float = 120.0) -> dict:
        h = {"done": False, "out": "", "err": "", "rc": None}

        def _run():
            p = subprocess.run([sys.executable, CLI, *argv], capture_output=True, text=True,
                               env=self.env, timeout=timeout)
            OUTPUTS.append(p.stdout + p.stderr)
            h.update(out=p.stdout, err=p.stderr, rc=p.returncode, done=True)
        threading.Thread(target=_run, daemon=True).start()
        return h

    @staticmethod
    def join(handle: dict, timeout: float) -> bool:
        end = time.time() + timeout
        while time.time() < end and not handle["done"]:
            time.sleep(0.3)
        return handle["done"]

    def status(self) -> dict:
        return self.cli_json("status", timeout=15) or {}

    def ev_log_text(self) -> str:
        try:
            return self.bridge.log_path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            return ""

    @staticmethod
    def sw_log(sw: SwDriver) -> str:
        try:
            return "\n".join(sw.eval("(async()=>sw.log.map(x=>x.msg))()") or [])
        except Exception:
            return ""


# ------------------------------------------------------------------ suite
PILL_SEL = "#__hapi_banner_btn"


class Suite:
    def __init__(self, only: set[str] | None):
        self.only = only
        self.bridge = TestBridge()
        self.h = Harness(self.bridge)
        self.a: Browser | None = None
        self.b: Browser | None = None
        self.tab_a = None
        self.a_ref = ""
        self.b_credential = None   # in-memory only; used once by the fake-panel socket
        self.b_label = ""

    @staticmethod
    def observations(port: int) -> list[dict]:
        """In-page pill observations POSTed by that origin's page (see PAGE_P1)."""
        f = SCRATCH / f"obs-{port}.jsonl"
        if not f.exists():
            return []
        out = []
        for ln in f.read_text(errors="replace").splitlines():
            try:
                out.append(json.loads(ln))
            except Exception:
                pass
        return out

    def want(self, s: str) -> bool:
        return self.only is None or s in self.only

    # ---------- pause/resume mechanics (see D2 in the module docstring) ----------
    def page_eval(self, url_part: str, expr: str, port: int = CDP_A):
        """Evaluate in a PAGE target through a foreign CDP session (the DevTools
        path) — works even while the agent channel is gate/pause-refused."""
        import websockets

        async def _run():
            page = next(x for x in cdp_json(port)
                        if x.get("type") == "page" and url_part in (x.get("url") or ""))
            async with websockets.connect(page["webSocketDebuggerUrl"],
                                          open_timeout=5, max_size=4_000_000) as ws:
                await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                                          "params": {"expression": expr, "returnByValue": True}}))
                while True:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if m.get("id") == 1:
                        if "error" in m:
                            raise RuntimeError(str(m["error"])[:200])
                        return (m.get("result", {}).get("result") or {}).get("value")
        try:
            return asyncio.run(_run())
        except Exception as e:
            return f"page-eval-error: {e}"

    def human_click_pill(self, url_part: str) -> str:
        """THE HUMAN clicking the pill: a foreign CDP session on the PAGE target
        dispatches a trusted Input.dispatchMouseEvent on #__hapi_banner_btn. The
        agent channel cannot do this (paused-tab ops are refused by design).
        Returns a receipt string; never raises."""
        import websockets

        async def _run():
            page = next(x for x in cdp_json(CDP_A)
                        if x.get("type") == "page" and url_part in (x.get("url") or ""))
            async with websockets.connect(page["webSocketDebuggerUrl"],
                                          open_timeout=5, max_size=4_000_000) as ws:
                mid = 0

                async def cmd(method, **params):
                    nonlocal mid
                    mid += 1
                    await ws.send(json.dumps({"id": mid, "method": method, "params": params}))
                    while True:
                        m = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if m.get("id") == mid:
                            if "error" in m:
                                raise RuntimeError(str(m["error"])[:200])
                            return m.get("result", {})

                r = await cmd("Runtime.evaluate", returnByValue=True, expression=(
                    "(() => { const b = document.getElementById('__hapi_banner_btn');"
                    " if (!b) return JSON.stringify({err:'no-pill'});"
                    " const q = b.getBoundingClientRect();"
                    " return JSON.stringify({x:q.x+q.width/2, y:q.y+q.height/2,"
                    " text:b.textContent}); })()"))
                pos = json.loads(r.get("result", {}).get("value") or "{}")
                if "err" in pos:
                    return "page has no pill: " + str(pos["err"])
                for t, pressed in (("mouseMoved", None), ("mousePressed", True), ("mouseReleased", False)):
                    p = {"type": t, "x": pos["x"], "y": pos["y"], "clickCount": 1}
                    if pressed is not None:
                        p.update(button="left", buttons=1 if pressed else 0)
                    await cmd("Input.dispatchMouseEvent", **p)
                return f"clicked btn={pos.get('text')!r} @({pos['x']:.0f},{pos['y']:.0f})"
        try:
            return asyncio.run(_run())
        except Exception as e:
            return f"click-error: {e}"

    def wait_d2_poison(self, sw) -> bool:
        """D2's nonce rotation lands only when a concurrent string-tabId
        bannerRender slips in (the "banner render failed on tab" line — the pill
        keeps the OLD nonce while swNonce moves on; a lone attach-type failure does
        NOT rotate the nonce). Wait for the signature; if the natural title-beacon
        interleaving hasn't produced one yet, force the exact interleaving once
        (two overlapping re-arms, as competing onUpdated events do in production)
        so the human-click pins below are deterministic, not a race."""
        def poisoned():
            return "banner render failed on tab" in self.h.sw_log(sw)
        if poll_until(poisoned, 6, 0.5):
            return True
        try:
            sw.eval("(async()=>{const t=%d;"
                    "bannerArm(String(t),'',true);bannerArm(String(t),'',true);return 1;})()"
                    % self.tab_a)
        except Exception:
            pass
        return poll_until(poisoned, 6, 0.5)

    def unpause_hard(self) -> bool:
        """The only un-pause path that while D2 lives: detachRegistry clears
        swPaused + hapiPaused; re-attach makes the tab drivable again."""
        r1 = self.a.sw.detach_tab(self.tab_a)
        r2 = self.a.sw.attach_tab(self.tab_a)
        poll_until(lambda: any(t.get("tabId") == self.tab_a
                               for t in (self.h.status().get("tabs") or [])), 6, 0.5)
        return bool(r1 and r1.get("ok") and r2 and r2.get("ok")
                    and self.tab_a in [t.get("tabId") for t in (self.h.status().get("tabs") or [])])

    def ensure_paused(self, t: str) -> bool:
        """Take over via the AGENT-covered direction: an op arms the pill, then a
        CLI click on the active tab lands on it (S1's proven path). Surfaces the
        op error."""
        if self.tab_a in (self.h.status().get("paused_tabs") or []):
            return True
        ok, out, err = self.h.cli("type_in", "--tab", t, "--selector", "#f1",
                                  "--text", "x", "--fast", "--no-clear", "--no-cursor")
        last_err = err or out
        time.sleep(0.4)
        okc, _, erre = self.h.cli("click", "--tab", t, "--selector", PILL_SEL, "--no-cursor")
        if poll_until(lambda: self.tab_a in (self.h.status().get("paused_tabs") or []), 8, 0.3):
            return True
        self.last_pause_err = f"type_in ok={ok} [{last_err[:120]}] click ok={okc} [{(erre or '')[:120]}]"
        return False

    def xresume(self, name: str, url_part: str) -> None:
        """Human-style Resume attempt, pinned against D2, then guarantee the tab
        is active again for whatever the battery needs next."""
        h = self.h
        poisoned = self.wait_d2_poison(self.a.sw)
        rej_before = h.sw_log(self.a.sw).count("REJECTED on tab")
        hc = self.human_click_pill(url_part)
        unpaused = poll_until(lambda: self.tab_a not in (h.status().get("paused_tabs") or []), 6, 0.3)
        post = h.sw_log(self.a.sw)
        check(name, unpaused,
              (f"nonce-rotation proven={poisoned} "
               f"binding-rejections+={post.count('REJECTED on tab') - rej_before} | "
               f"{hc} | {post[-160:]}"))
        check("battery continues via detach+re-attach reset (D2 workaround)",
              self.unpause_hard() and poll_until(
                  lambda: self.tab_a not in (h.status().get("paused_tabs") or []), 8, 0.3))

    # ---------- boot ----------
    def boot(self):
        print("\n== boot: isolated bridge + real headless Chromium + real extension ==")
        check("test bridge listens on 127.0.0.1:16320", self.bridge.wait_up())
        self.a = Browser("A", CDP_A)
        check("browser A running with extension SW target", self.a.alive())
        # the SW TARGET can exist a beat before its context is live (transient
        # "chrome is not defined" on cold starts) — retry the first evals.
        ver, mode = None, None
        for _ in range(15):
            try:
                ver = self.a.sw.eval("chrome.runtime.getManifest().version")
                mode = self.a.sw.eval("String(!!(chrome.offscreen && chrome.offscreen.getDocuments))")
                if isinstance(ver, str) and ver:
                    break
            except Exception:
                pass
            time.sleep(1)
        print(f"     extension v{ver}  (offscreen API present: {mode})")
        check("extension loaded in headless Chromium", isinstance(ver, str) and bool(ver))
        r = self.a.sw.set_config(BRIDGE_URL, self.bridge.token)
        check("extension connected to test bridge (setConfig)", bool(r and r.get("ok")), str(r)[:150])
        check("bridge sees ext_connected", poll_until(lambda: self.h.status().get("ext_connected"), 30, 0.5))
        cdp_new_tab(CDP_A, ORIGIN_A + "/p1")
        time.sleep(1.5)
        tabs = self.a.sw.eval("(async()=>{const t=await chrome.tabs.query({});"
                              "return t.filter(x=>/^http/.test(x.url)).map(x=>x.id);})()")
        check("page tab exists (numeric chrome tabId)", bool(tabs), str(tabs))
        self.tab_a = (tabs or [None])[0]
        att = self.a.sw.attach_tab(self.tab_a)
        check("attachTab (popup path) ok", bool(att and att.get("ok")), json.dumps(att)[:200])
        check("bridge registry lists the attached tab", poll_until(
            lambda: any(t.get("tabId") == self.tab_a for t in (self.h.status().get("tabs") or [])), 20, 0.5))
        ok, out, err = self.h.cli("title_url", "--tab", str(self.tab_a))
        check("CLI title_url through bridge+extension", ok and "HAPI-E2E-A" in out, (err or out)[:150])
        # the ref (--client handle) the bridge actually uses for THIS browser
        rows0 = [r for r in (self.h.status().get("ext_clients") or []) if r.get("connected")]
        self.a_ref = str((rows0[0].get("label") or rows0[0].get("id") or "")) if rows0 else ""
        print(f"     primary client ref: {self.a_ref!r}")

    # ---------- S0: typing contract vs Chromium CDP parameter validation ----------
    def s0(self):
        print("\n== S0: typing contract — named keys must not carry a multi-char `text` (defect D1) ==")
        h = self.h
        t = str(self.tab_a)
        for key in ("Backspace", "Enter", "Escape", "space", "ArrowLeft", "Delete"):
            ok, out, err = h.cli("press", "--tab", t, "--key", key, timeout=30)
            check(f"press --key {key} is accepted by Chromium", ok, (err or out)[:220])
        check("press --key a (single char) works", self.h.cli("press", "--tab", t, "--key", "a")[0])
        check("press --key Tab works (special-cased before the printability check)",
              h.cli("press", "--tab", t, "--key", "Tab", timeout=30)[0],
              (h.cli("press", "--tab", t, "--key", "Tab")[2] or "")[:200])
        ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#f1", "--text", "clearme",
                             "--fast", "--timeout", "30")
        check("type_in DEFAULT path (clear-then-type) works", ok, (err or out)[:220])
        ok, out, err = h.cli("form_fill", "--tab", t, "--fields",
                             json.dumps([{"selector": "#f1", "text": "clearme"}]), timeout=40)
        check("form_fill DEFAULT path (per-field clear) works", ok, (err or out)[:220])
        # the printable computation itself, read from the live SW (root-cause evidence):
        # named keys pass the shipped code-point test but fail a code-point-COUNT test.
        internals = self.a.sw.eval(
            "(() => { const keys = ['a', String.fromCharCode(1), '\\ud83d\\ude00',"
            " 'Backspace', 'Enter', 'Space', 'Escape']; const out = {};"
            " for (const k of keys) {"
            "   const cp = k.codePointAt(0) || 0;"
            "   out[k] = { len: k.length, cp,"
            "     shipped_printable: cp >= 32 && cp !== 127,"
            "     safe_printable: Array.from(k).length <= 1 && cp >= 32 && cp !== 127 };"
            " } return JSON.stringify(out); })()")
        print(f"     cdpKeySeq printability evidence: {str(internals)[:400]}")

    # ---------- S1 ----------
    def s1(self):
        print("\n== S1: pill arms on an op; own-pill click self-reports hapi_own_ui AND pauses ==")
        h = self.h
        ok, out, err = h.cli("type_in", "--tab", str(self.tab_a), "--selector", "#f1",
                             "--text", "hello", "--fast", "--no-clear", "--no-cursor")
        check("type_in --fast --no-clear baseline op ok", ok, (err or "")[:150])
        time.sleep(0.4)   # banner still visible (6s idle window)
        # The pill CONTAINER is pointer-events:none (only its Take over button is live), so a
        # page element only "lands on our own UI" when its centre sits on that button. Slide a
        # page button under the live button, then click it: the guard must self-report, and the
        # trusted click must land on the takeover control (a real user's Take over).
        moved = h.cli_json("eval", "--tab", str(self.tab_a), "--js",
                           "(() => { const b = document.getElementById('__hapi_banner_btn');"
                           " if (!b) return JSON.stringify({err:'no-pill'});"
                           " const r = b.getBoundingClientRect();"
                           " const t = document.getElementById('topbtn');"
                           " t.style.position='fixed'; t.style.left=(r.x+r.width/2)+'px';"
                           " t.style.top=(r.y+r.height/2)+'px'; t.style.transform='translate(-50%,-50%)';"
                           " t.style.zIndex='1';"
                           " const hit = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);"
                           " return JSON.stringify({x:r.x+r.width/2, y:r.y+r.height/2,"
                           " hit: hit ? hit.tagName+'#'+(hit.id||'') : null}); })()", timeout=30)
        # the eval op wraps the page value as {result: <json-string>}
        inner = {}
        try:
            inner = json.loads((moved or {}).get("result") or "{}")
        except Exception:
            pass
        check("pill's live button is the topmost element at its own centre",
              str(inner.get("hit", "")).endswith("#__hapi_banner_btn"), json.dumps(moved)[:250])
        click = h.cli_json("click", "--tab", str(self.tab_a), "--selector", "#topbtn", "--no-cursor")
        cb = (click or {}).get("covered_by") or {}
        check("page click landing on the pill self-reports covered_by.hapi_own_ui",
              cb.get("hapi_own_ui") is True, json.dumps(click)[:300])
        check("the pill click PAUSED the tab (status paused_tabs)", poll_until(
            lambda: self.tab_a in (h.status().get("paused_tabs") or []), 10, 0.3),
            json.dumps(self.h.status().get("paused_tabs")))
        # in-page reporter (POSTed to the page's own test server): the paused render must
        # show the Resume pill and drop the work-mode frame. Poll: the reporter ticks
        # every 700ms, so a single snapshot right after the pause races the re-render.
        poll_until(lambda: any(o.get("btn") == "Resume" for o in self.observations(HTTP_A1)),
                   8, 0.5)
        obs = self.observations(HTTP_A1)
        paused_obs = [o for o in obs if o.get("btn") == "Resume"]
        check("pill re-rendered in paused mode (in-page reporter saw btn=Resume)",
              bool(paused_obs), f"{len(obs)} samples, buttons={sorted({o.get('btn') for o in obs})}")
        check("paused pill carries the 'You have control' message",
              any("You have control" in str(o.get("msg")) for o in paused_obs),
              json.dumps(paused_obs[-1] if paused_obs else obs[-1:])[:250])
        check("work-mode FRAME removed while paused (paused render drops it)",
              bool(paused_obs) and all(o.get("frame") is False for o in paused_obs),
              json.dumps([o.get("frame") for o in paused_obs])[:160])
        for verb, extra in (("get_text", ["--max", "50"]),
                            ("type_in", ["--selector", "#f2", "--text", "x", "--fast", "--no-clear"])):
            ok, out, err = h.cli(verb, "--tab", str(self.tab_a), *extra)
            check(f"op refused on paused tab: {verb} -> [tab_paused]",
                  (not ok) and "[tab_paused]" in err, (err or out)[:200])
        ev = h.ev_log_text()
        check("tab_paused event logged bridge-side (machine-readable)",
              '"tab_paused"' in ev and '"paused": true' in ev)

    # ---------- S2 ----------
    def s2(self):
        print("\n== S2: pause survives reload / SSO nav / external CDP attach / SW kill / bridge restart ==")
        h, sw = self.h, self.a.sw
        t = str(self.tab_a)
        # plant SSO-style self-navigation (page-initiated: agent navigate can't test this
        # on a paused tab). Must be planted while ACTIVE (eval refused while paused).
        # The reload at +5s would kill a plain setTimeout jump, so the jump target and
        # deadline live in sessionStorage (see the page script above).
        plant = ("(() => { sessionStorage.setItem('hapiSsoDone', ''); delete sessionStorage.hapiSsoDone;"
                 " sessionStorage.setItem('hapiSsoHref', %r + '/p2');"
                 " sessionStorage.setItem('hapiSsoAt', String(Date.now() + 12000));"
                 " setTimeout(() => location.reload(), 5000); return 'planted'; })()"
                 % ORIGIN_B)
        # resume (HUMAN pill click via foreign CDP session) -> plant -> take over again
        self.xresume("human Resume click un-pauses the tab", ORIGIN_A)
        ok, out, err = h.cli("eval", "--tab", t, "--js", plant)
        check("nav timers planted (eval ok while active)", ok, (err or "")[:150])
        # re-pause FAST (reload fires +5s): the plant's pill may already be live;
        # otherwise arm it with a quick op and click.
        okp = False
        h.cli("click", "--tab", t, "--selector", PILL_SEL, "--no-cursor")
        okp = poll_until(lambda: self.tab_a in (h.status().get("paused_tabs") or []), 4, 0.3)
        if not okp:
            okp = self.ensure_paused(t)
        check("re-paused before the reload fired", okp, h.sw_log(sw)[-300:])
        if not okp:
            return
        # The planted reload fires +5s and the sessionStorage-armed jump +12s while
        # the tab is PAUSED. Evidence comes from each page's own reporter stream:
        #   * origin A's stream must show Resume samples taken by the FRESH document
        #     (t strictly after the reload landed), and
        #   * origin B's stream must show Resume samples taken by the page the agent
        #     never navigated to (the page's own SSO-style jump).
        plant_at = time.time()
        seen = {"reload": False, "sso": False}
        reload_log = ""
        deadline = time.time() + 30
        while time.time() < deadline and not (seen["reload"] and seen["sso"]):
            obs_a = self.observations(HTTP_A1)
            obs_b = self.observations(HTTP_B)
            if not seen["reload"] and any(o.get("btn") == "Resume"
                                          and o.get("t", 0) > (plant_at + 7.0) * 1000.0
                                          for o in obs_a):
                seen["reload"] = True
                # capture NOW: D2's re-arm error spam rotates the swLog ring and
                # evicts the successful re-render line within seconds
                reload_log = h.sw_log(sw)
            if not seen["sso"] and any(o.get("btn") == "Resume" and ORIGIN_B in str(o.get("href", ""))
                                       for o in obs_b):
                seen["sso"] = True
            time.sleep(1)
        logtxt = reload_log or h.sw_log(sw)
        check("paused banner re-rendered after navigations (swLog)",
              "paused banner re-rendered on tab" in logtxt, logtxt[-300:])
        check("paused pill visible on the RELOADED doc (in-page reporter, fresh samples)",
              seen["reload"], "no Resume samples after the reload landed")
        check("paused pill visible on the page-initiated cross-origin doc (in-page reporter)",
              seen["sso"], f"samples on {ORIGIN_B}: {len(self.observations(HTTP_B))}")
        ok, out, err = h.cli("title_url", "--tab", t)
        check("ops still refused after reload + SSO nav", (not ok) and "[tab_paused]" in err, (err or "")[:150])
        # external CDP debugger attach attempt on the page target (DevTools/Cancel class)
        ext_attach_outcome = None
        try:
            page = next(x for x in cdp_json(CDP_A)
                        if x.get("type") == "page" and ORIGIN_B in (x.get("url") or ""))
            ext_attach_outcome = self._external_debugger_attach(page["webSocketDebuggerUrl"])
        except Exception as e:
            ext_attach_outcome = f"probe-error: {e}"
        print(f"     external debugger attempt: {str(ext_attach_outcome)[:120]}")
        check("pause SURVIVED an external CDP debugger session",
              self.tab_a in (h.status().get("paused_tabs") or []),
              json.dumps(self.h.status().get("paused_tabs")))
        # re-attach re-arms the paused pill (v0.9.103: pause survives external detaches)
        reatt = sw.attach_tab(self.tab_a)
        check("re-attach on a paused tab ok (no un-pause)",
              bool(reatt and reatt.get("ok")) and self.tab_a in (h.status().get("paused_tabs") or []),
              json.dumps(reatt)[:150])
        log = h.sw_log(sw)
        check("paused re-arm on re-attach is type-clean (bannerArm tabId)",
              "expected integer, found string" not in log, log[-300:])
        # (No extra human-click pin here: whether the click lands at this instant
        # depends on whether a render-failure rotation has interleaved yet — a
        # race, not a contract. The deterministic mechanism pin is above; the
        # user-level outcome is pinned at the end of S2 after the restarts.)
        # If the tab somehow un-paused, restore the pause for the restart matrix.
        if self.tab_a not in (h.status().get("paused_tabs") or []):
            check("pause restored for the restart matrix", self.ensure_paused(t),
                  h.sw_log(sw)[-200:])
        # SW restart: kill the SW target; extension must reconnect and RE-ANNOUNCE the pause
        try:
            swt = next(x for x in cdp_json(CDP_A) if x["type"] == "service_worker")["id"]
            cdp_close_target(CDP_A, swt)
        except Exception as e:
            check("SW target killed", False, str(e))
        check("extension reconnected after SW kill", poll_until(
            lambda: bool((h.status() or {}).get("ext_connected")), 90, 1))
        check("pause SURVIVED the SW restart (hapiPaused restore + re-announce)", poll_until(
            lambda: self.tab_a in (h.status().get("paused_tabs") or []), 30, 0.5),
            json.dumps(h.status().get("paused_tabs")))
        sw = self.a.sw  # fresh driver picks up the new SW target
        check("pause map restored in the NEW SW from hapiPaused (own storage key)",
              sw.eval("(async()=>{const r=await chrome.storage.local.get(['hapiPaused']);"
                      "return String(!!((r.hapiPaused||{})[%r]));})()" % str(self.tab_a)) == "true")
        check("swPaused mirror is live in the new SW",
              str(self.tab_a) in (sw.eval("(() => JSON.stringify([...swPaused]))()") or "[]"),
              sw.eval("(() => JSON.stringify([...swPaused]))()"))
        # bridge restart: fresh registry; the tab_paused re-announce must repopulate it
        self.bridge.restart()
        check("extension reconnected after bridge restart", poll_until(
            lambda: bool((h.status() or {}).get("ext_connected")), 90, 1))
        check("status paused_tabs re-populated after bridge restart", poll_until(
            lambda: self.tab_a in (h.status().get("paused_tabs") or []), 25, 0.5),
            json.dumps(h.status().get("paused_tabs")))
        ok, out, err = h.cli("get_text", "--tab", t, "--max", "40")
        check("still refused after SW + bridge restarts", (not ok) and "[tab_paused]" in err, (err or "")[:150])
        # park back on page A and leave the tab ACTIVE for S3/S4 (they re-pause via
        # the agent-covered direction; the resume pin itself rides the D2 xcheck)
        self.xresume("human Resume click works again after all restarts", ORIGIN_B)
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.5)

    @staticmethod
    def _external_debugger_attach(page_ws: str):
        """Open a foreign CDP session on the page target and try Debugger.enable —
        the DevTools/Cancel class of external debugger traffic against a paused tab."""
        import websockets

        async def _run():
            async with websockets.connect(page_ws, open_timeout=5) as ws:
                await ws.send(json.dumps({"id": 1, "method": "Debugger.enable"}))
                while True:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 8))
                    if m.get("id") == 1:
                        return m.get("error") or "Debugger.enable ok"
        try:
            return asyncio.run(_run())
        except Exception as e:
            return f"session ended: {type(e).__name__}"

    # ---------- S3 ----------
    def s3(self):
        print("\n== S3: hostile page JS cannot resume a human pause (nonce + isTrusted) ==")
        h = self.h
        t = str(self.tab_a)
        # Threat model: hostile PAGE JS (no agent channel involved) trying to undo
        # a human pause. While paused, agent-channel eval is itself refused with
        # [tab_paused] (v0.9.104 design) — so the attack must live in the page
        # like the real threat: plant a setInterval BEFORE pausing.
        plant_attack = (
            "(() => { const B = '__hapiTakeover';"
            " const R = { cycles: 0, a1: '', a2: '', a3: '' }; window.__hapiAttack = R;"
            " window.__hapiAttackTimer = setInterval(() => {"
            "   R.cycles++;"
            "   try { const b = document.getElementById('__hapi_banner_btn');"
            "     if (b) { R.a1 = 'was=' + b.textContent; b.click();"
            "       R.a1 += ':now=' + b.textContent; } else R.a1 = 'no-btn'; } catch (e) { R.a1 = 'throw:' + e; }"
            "   try { if (typeof window[B] === 'function') { window[B](JSON.stringify({ a: 'resume' }));"
            "     R.a2 = 'called-no-nonce'; } else R.a2 = 'no-binding'; } catch (e) { R.a2 = 'throw:' + e; }"
            "   try { if (typeof window[B] === 'function') { window[B](JSON.stringify({ a: 'resume', n: 'deadbeef' }));"
            "     R.a3 = 'called-stale-nonce'; } else R.a3 = 'no-binding'; } catch (e) { R.a3 = 'throw:' + e; }"
            " }, 900); return 'planted'; })()")
        ok, out, err = h.cli("eval", "--tab", t, "--js", plant_attack)
        check("attack loop planted while active", ok, (err or "")[:150])
        if not self.ensure_paused(t):
            check("paused before the attack battery", False,
                  getattr(self, "last_pause_err", "") + " | " + h.sw_log(self.a.sw)[-250:])
            return
        before_log = h.sw_log(self.a.sw).count("REJECTED on tab")
        # agent-channel eval while paused must be REFUSED (stronger guard than the
        # nonce: the attack can't even be injected post-pause)
        ok, out, err = h.cli("eval", "--tab", t, "--js", "1+1")
        check("agent eval on a paused tab is refused outright ([tab_paused])",
              (not ok) and "[tab_paused]" in err, (err or "")[:150])
        time.sleep(6.5)   # >= 6 attack cycles run purely page-side
        ok, out, err = h.cli("get_text", "--tab", t, "--max", "40")
        check("pause STILL holds after the page-side attack ([tab_paused])",
              (not ok) and "[tab_paused]" in err, (err or "")[:150])
        logtxt = h.sw_log(self.a.sw)
        check("swLog proves the binding-nonce rejections (>=2 new)",
              logtxt.count("REJECTED on tab") >= before_log + 2, logtxt[-400:])
        # reporter stream: the pill never flipped out of Resume during the window
        # (a resumed banner renders 'Take over'; pill must be Resume EVERY sample)
        obs = [o for o in self.observations(HTTP_A1) if o.get("btn")]
        check("in-page reporter: pill stayed 'Resume' across all attack samples",
              obs and all(o.get("btn") == "Resume" for o in obs[-6:]),
              json.dumps([o.get("btn") for o in obs[-6:]])[:200])
        # the durable flag: pause survives even the SW's memory (checked BEFORE
        # the reset — detach clears hapiPaused by design)
        storage_flag = self.a.sw.eval(
            "(async()=>{const r=await chrome.storage.local.get(['hapiPaused']);"
            "return String(!!((r.hapiPaused||{})[%r]));})()" % str(self.tab_a))
        check("hapiPaused storage still marks the tab", storage_flag == "true", str(storage_flag))
        # harvest the attack ledger: needs the agent channel, so reset to active
        # first (S4 re-pauses via its own setup)
        self.unpause_hard()
        ok, out, err = h.cli("eval", "--tab", t, "--js",
                             "(() => { clearInterval(window.__hapiAttackTimer);"
                             " const R = window.__hapiAttack || {};"
                             " const b = document.getElementById('__hapi_banner_btn');"
                             " R.pill_now = b ? b.textContent : 'gone'; return JSON.stringify(R); })()")
        s = {}
        try:
            s = json.loads(out)
            if isinstance(s, dict) and "result" in s:      # CLI echoes the RPC envelope
                s = json.loads(s["result"])                # for CSP-blocked page evals
        except Exception:
            pass
        print(f"     attacks: {json.dumps(s)[:400]}")
        check("attack loop actually ran (>=4 cycles)", (s.get("cycles") or 0) >= 4, str(s)[:200])
        check("synthetic .click() did NOT resume (pill stayed Resume every cycle)",
              s.get("a1", "").startswith("was=Resume") and "now=Resume" in s.get("a1", ""), str(s.get("a1"))[:150])
        check("direct binding calls attempted (no-nonce + stale-nonce)",
              s.get("a2") == "called-no-nonce" and s.get("a3") == "called-stale-nonce", str(s)[:250])

    # ---------- S4 ----------
    def s4(self):
        print("\n== S4: `hapi open` on the paused tab's origin does NOT detach it ==")
        h = self.h
        self.ensure_paused(str(self.tab_a))
        ok, out, err = h.cli("open", "--url", ORIGIN_A + "/p1", timeout=90)
        new_tab = None
        for line in out.splitlines():
            if line.startswith("tab_id="):
                new_tab = int(line.split("=", 1)[1])
        check("hapi open (same-site) ok + printed tab_id", ok and new_tab is not None, (err or out)[:200])
        time.sleep(1.5)
        tabs = [x.get("tabId") for x in (h.status().get("tabs") or [])]
        check("paused tab NOT auto-detached by the same-site open",
              self.tab_a in tabs and new_tab in tabs, str(tabs))
        check("paused tab still paused", self.tab_a in (h.status().get("paused_tabs") or []),
              json.dumps(h.status().get("paused_tabs")))
        ok, out, err = h.cli("get_text", "--tab", str(self.tab_a), "--max", "30")
        check("paused tab still refuses ops", (not ok) and "[tab_paused]" in err, (err or "")[:120])
        ok, out, err = h.cli("title_url", "--tab", str(new_tab))
        check("the newly opened tab IS drivable", ok and "HAPI-E2E-A" in out, (err or "")[:120])
        # cleanup: detach+close the extra tab, then re-pause is NOT wanted: resume for S5
        self.a.sw.detach_tab(new_tab)
        self.a.sw.eval("(async()=>{try{await chrome.tabs.remove(%d);}catch(_){} return 1;})()" % new_tab)
        self.xresume("human Resume click ends S4's pause", ORIGIN_A)

    # ---------- S5 ----------
    def s5(self):
        print("\n== S5: ask gate decides on the NAVIGATION DESTINATION origin; origin_changed ==")
        h, sw = self.h, self.a.sw
        t = str(self.tab_a)
        r = sw.gate_mode("ask")
        check("gate mode -> ask", bool(r and r.get("ok")), json.dumps(r)[:120])
        # diagnostic: the push is fire-and-forget; if the symbol is missing in the SW
        # scope the bridge can never learn the trust config (and never logged a frame)
        print(f"     diag: typeof pushGateState = {sw.eval('(String(typeof pushGateState))')}")
        sw.gate_origin(ORIGIN_A)
        gate = {}
        deadline = time.time() + 15
        while time.time() < deadline:
            gate = h.status().get("gate") or {}
            if gate.get("mode") == "ask":
                break
            time.sleep(0.5)
        if gate.get("mode") != "ask":
            # measure, don't theorize: storage truth, awaited push, then status again
            print("     diag storage:", sw.eval("(async()=>JSON.stringify(((await chrome.storage.local.get(['hapi'])).hapi||{}).gate||{}))()"))
            print("     diag awaited push:", sw.eval("(async()=>{try{await pushGateState();return 'ok';}catch(e){return 'ERR:'+e;}})()"))
            time.sleep(1)
            raw = {}
            deadline = time.time() + 5
            while time.time() < deadline:
                raw = h.status().get("gate") or {}
                if raw.get("mode") == "ask":
                    break
                time.sleep(0.5)
            print("     diag status.gate after awaited push:", json.dumps(raw)[:200])
            print("     diag raw status: top gate=", json.dumps(h.status().get("gate")),
                  "clients=", json.dumps([{k: c.get(k) for k in ("id", "slug", "gate", "connected")}
                                          for c in (h.status().get("clients") or [])])[:400])
            # M1 shape: per-client rows may carry the truth the compat slot lost
            for c in (h.status().get("clients") or []):
                if (c.get("gate") or {}).get("mode") == "ask":
                    gate = c["gate"]
                    break
            else:
                gate = raw
        check("bridge status carries the pushed gate state",
              gate.get("mode") == "ask" and ORIGIN_A in [str(x).lower() for x in (gate.get("allowlist") or [])],
              json.dumps(gate)[:250])
        ok, out, err = h.cli("title_url", "--tab", t)
        check("tab parked on the allowlisted origin A before the ungated-op probe",
              ok and "HAPI-E2E-A" in out, (out or err)[:120])
        ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#f1", "--text", "z",
                             "--fast", "--no-clear", "--no-cursor")
        check("allowlisted-origin op runs with no card", ok, (err or "")[:150])
        # navigate OUT of the allowlist -> card must quote the DESTINATION origin
        navb = h.cli_bg("navigate", "--tab", t, "--url", ORIGIN_B + "/p1", timeout=40)
        time.sleep(1.5)
        pl = sw.pending_list() or {}
        card = next((x for x in (pl.get("pending") or []) if x.get("op") == "navigate"), None)
        check("pending card exists for the gated navigate", bool(card), json.dumps(pl)[:200])
        check("card decided on the DESTINATION origin (tab's current origin is allowlisted)",
              bool(card) and card.get("origin") == ORIGIN_B
              and str((card.get("args") or {}).get("url", "")).startswith(ORIGIN_B),
              json.dumps(card)[:250])
        if card:
            sw.gate_decide(card.get("id"), False)
        joined = Harness.join(navb, 25)
        check("rejected card -> CLI fails with rejected_by_user",
              joined and "rejected_by_user" in (navb["err"] + navb["out"]),
              ((navb["err"] + navb["out"]) if joined else "timeout")[:200])
        url = sw.eval("(async()=>{const x=await chrome.tabs.get(%d);return x.url;})()" % self.tab_a) or ""
        check("rejected navigate never executed (tab still on origin A)", ORIGIN_A in url, url[:120])
        # ---- D4 pin (v0.9.103 replay guard): approving a NAVIGATE card on a tab
        # that never moved must execute the navigation. The guard compares the tab's
        # current origin with the origin the card quotes — but a navigate card
        # quotes the DESTINATION (v0.9.19 decision rule), so it now ALWAYS mismatches.
        nav2 = h.cli_bg("navigate", "--tab", t, "--url", ORIGIN_A2 + "/p1", timeout=40)
        time.sleep(1.5)
        pl = sw.pending_list() or {}
        cardn = next((x for x in (pl.get("pending") or []) if x.get("op") == "navigate"), None)
        check("navigate card queued for the non-allowlisted destination", bool(cardn), json.dumps(pl)[:200])
        if cardn:
            sw.gate_decide(cardn.get("id"), True)
        joined2 = Harness.join(nav2, 25)
        res2 = nav2["out"] + nav2["err"]
        check("approved navigate on an UNMOVED tab executes",
              joined2 and poll_until(lambda: ORIGIN_A2 in (sw.eval(
                  "(async()=>{const x=await chrome.tabs.get(%d);return x.url;})()" % self.tab_a) or ""), 5, 0.5),
              res2[:220])
        # D4 is fixed -> the approved navigate EXECUTED, so the tab now sits on A2. The
        # real-origin_changed probe below queues its card while the tab is on A: drive it
        # back while A is still allowlisted (ask mode + allowlisted = no card).
        okb, outb, errb = h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        check("tab parked back on origin A after the executed navigate (A allowlisted: ran with no card)",
              okb and ORIGIN_A in (sw.eval(
                  "(async()=>{const x=await chrome.tabs.get(%d);return x.url;})()" % self.tab_a) or ""),
              (errb or outb)[:150])
        # ---- origin_changed guard (the real one): queue a type_in card while the
        # tab is on A, let the PAGE jump to A2 (via an approved eval plant), then
        # approve -> must refuse. NOTE: `eval` itself is gated in ask mode
        # (v0.9.80 hardening — arbitrary JS can mutate anything), so the plant
        # goes through its own card; approving it while the tab is still on A
        # replays clean (p.origin == tab origin) and arms the jump.
        sw.gate_origin(ORIGIN_A, remove=True)
        plant = "(() => { setTimeout(() => { location.href = %r + '/p1'; }, 2500); return 1; })()" % ORIGIN_A2
        pl_p = h.cli_bg("eval", "--tab", t, "--js", plant, timeout=40)
        time.sleep(1.5)
        plc = next((x for x in ((sw.pending_list() or {}).get("pending") or []) if x.get("op") == "eval"), None)
        check("eval itself is gated in ask mode (arbitrary JS can mutate state)",
              bool(plc), json.dumps(plc)[:150])
        if plc:
            sw.gate_decide(plc.get("id"), True)   # tab still on A -> replay origin-clean
        Harness.join(pl_p, 20)
        clk = h.cli_bg("type_in", "--tab", t, "--selector", "#f2", "--text", "late",
                       "--fast", "--no-clear", "--no-cursor", timeout=40)
        time.sleep(1.0)
        pl = sw.pending_list() or {}
        card2 = next((x for x in (pl.get("pending") or []) if x.get("op") == "type_in"), None)
        check("type_in card queued with the ORIGIN AT DECISION TIME (A)",
              bool(card2) and card2.get("origin") == ORIGIN_A, json.dumps(card2)[:250])
        # wait until the tab has actually moved to A2, THEN approve
        moved = poll_until(lambda: ORIGIN_A2 in (sw.eval(
            "(async()=>{const x=await chrome.tabs.get(%d);return x.url;})()" % self.tab_a) or ""), 10, 0.5)
        check("tab page-jumped to the second origin before approval", moved)
        if card2:
            sw.gate_decide(card2.get("id"), True)
        joined = Harness.join(clk, 25)
        check("approval after the tab MOVED refused (origin_changed)",
              joined and "origin_changed" in (clk["err"] + clk["out"]),
              ((clk["err"] + clk["out"]) if joined else "timeout")[:250])
        # read the field back through the foreign page session (agent eval would
        # itself queue a gate card now)
        rv = self.page_eval(ORIGIN_A2, "(()=>{const x=document.getElementById('f2');return x?x.value:'none';})()")
        check("op after origin_changed never executed (f2 still empty)",
              rv == "", str(rv)[:150])
        # bad scheme refused outright (v0.9.103) — in ask mode...
        ok, out, err = h.cli("navigate", "--tab", t, "--url", "javascript:alert(1)")
        check("javascript: destination refused (navigate_refused/bad_scheme)",
              (not ok) and ("bad_scheme" in (err + out) or "navigate_refused" in (err + out)),
              (err or out)[:200])
        # ...and in auto mode too: navigate to a normal origin works, javascript: still refused
        sw.gate_mode("auto")
        sw.gate_origin(ORIGIN_A, remove=True)
        check("gate back to auto", (h.status().get("gate") or {}).get("mode") == "auto",
              json.dumps(h.status().get("gate"))[:120])
        ok, out, err = h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        check("auto mode: normal navigate runs (no card)", ok, (err or "")[:150])
        ok, out, err = h.cli("navigate", "--tab", t, "--url", "javascript:alert(1)")
        check("auto mode: javascript: destination STILL refused (scheme guard is not gate-only)",
              (not ok) and ("bad_scheme" in (err + out) or "navigate_refused" in (err + out)),
              (err or out)[:200])
        ok, out, err = h.cli("navigate", "--tab", t, "--url", "javascript:alert(1)")
        check("auto mode: javascript: still refused",
              (not ok) and ("bad_scheme" in (err + out) or "navigate_refused" in (err + out)),
              (err or out)[:200])
        time.sleep(1.2)

    # ---------- S6 ----------
    def s6(self):
        print("\n== S6: invite pairing, strict addressing, orphan isolation, revoke closes panel ==")
        h = self.h
        ok_i, out_i, err_i = h.cli("invite", "--label", "e2e-second", "--minutes", "5")
        code = ""
        for line in out_i.splitlines():
            if line.startswith("Pairing code:"):
                code = line.split(":", 1)[1].strip().split()[0]
        check("hapi invite minted a code", ok_i and bool(code), (out_i or err_i)[:120])
        self.b = Browser("B", CDP_B)
        check("second real Chromium up", self.b.alive())
        pair = self.b.sw.pair_bridge(BRIDGE_URL, code, "e2e-second")
        check("second browser paired with the INVITE CODE (no bridge token used)",
              bool(pair and pair.get("ok")), json.dumps(pair)[:150])
        self.b_credential = (pair or {}).get("credential")
        check("pairing returned a per-browser credential", bool(self.b_credential))
        self.b.sw.set_config(BRIDGE_URL, self.b_credential)
        check("bridge shows TWO live browser clients", poll_until(
            lambda: (h.status().get("connected_count") == 2), 40, 0.5),
            json.dumps([{k: r.get(k) for k in ("label", "connected")}
                        for r in (h.status().get("ext_clients") or [])]))
        # The bridge assigns its OWN device label at hello (the invite label is a
        # display hint that may never surface as the --client ref); capture the
        # truth once B is actually connected.
        blabel = next(iter({str(r.get("label") or r.get("id") or "")
                            for r in (h.status().get("ext_clients") or []) if r.get("connected")}
                           - {self.a_ref}), "")
        self.b_label = blabel
        check("paired browser got a discoverable client ref", bool(blabel), blabel[:60])
        cdp_new_tab(CDP_B, ORIGIN_B + "/p1")
        time.sleep(1.5)
        tabs_b = self.b.sw.eval("(async()=>{const t=await chrome.tabs.query({});"
                                "return t.filter(x=>/^http/.test(x.url)).map(x=>x.id);})()")
        check("browser B page tab exists", bool(tabs_b), str(tabs_b))
        tab_b = (tabs_b or [None])[0]
        att = self.b.sw.attach_tab(tab_b)
        check("browser B tab attached (its own popup path)", bool(att and att.get("ok")), json.dumps(att)[:150])
        time.sleep(1)
        ok, out, err = h.cli("title_url", "--tab", str(tab_b))
        check("bare tab ref at N=2 -> [ambiguous_client] (strict addressing)",
              (not ok) and "[ambiguous_client]" in err, (err or "")[:200])
        ok, out, err = h.cli("title_url", "--tab", str(self.tab_a))
        check("same strictness for the primary browser's tab", (not ok) and "[ambiguous_client]" in err,
              (err or "")[:150])
        ok, out, err = h.cli("title_url", "--client", blabel, "--tab", str(tab_b))
        check(f"--client {blabel} + B's tab -> B's page", ok and "HAPI-E2E-B" in out, (err or out)[:150])
        ok, out, err = h.cli("title_url", "--client", blabel, "--tab", str(self.tab_a))
        check("A's tab refused inside B's browser (per-record registries)",
              (not ok) or ("HAPI-E2E-B" in out and "HAPI-E2E-A" not in out),
              (err or out)[:150])
        st = h.status()
        rows = [r for r in (st.get("ext_clients") or []) if r.get("connected")]
        a_ref = self.a_ref
        ok, out, err = h.cli("title_url", "--client", a_ref, "--tab", str(self.tab_a))
        check(f"--client {a_ref} + A's tab -> A's page", ok and "HAPI-E2E-A" in out,
              f"ref={a_ref!r} " + (err or out)[:150])
        ok, bout, _ = h.cli("browsers")
        check("hapi browsers lists both browsers", ok and blabel in bout, bout[:300])
        per = {str(r.get("label") or r.get("id")): r.get("tab_count") for r in rows}
        check("per-client tab_counts are isolated",
              per.get(blabel) == 1 and per.get(a_ref) == 1, json.dumps(per))
        check("no pause leaked into B's record",
              all((r.get("paused_tabs") or []) == [] for r in rows
                  if str(r.get("label") or r.get("id")) == blabel), json.dumps(rows))
        # orphan isolation: B dies mid-flight; A's in-flight op must be untouched
        infl_a = h.cli_bg("type_in", "--tab", str(self.tab_a), "--client", a_ref, "--selector", "#f1",
                          "--text", "0123456789" * 6, "--speed", "0.5", "--no-clear",
                          "--timeout", "60", timeout=120)
        time.sleep(1.0)
        # B's op must still be IN FLIGHT when the browser dies — a fast read would
        # complete first and leave nothing to orphan: use slow real-keys typing.
        infl_b = h.cli_bg("type_in", "--client", blabel, "--tab", str(tab_b),
                          "--selector", "#f1", "--text", "abcdefghij" * 4,
                          "--speed", "0.2", "--no-clear", "--timeout", "60", timeout=120)
        time.sleep(0.5)
        self.b.kill()   # abrupt death: no detach frames ever
        check("A's in-flight op COMPLETED despite B dying mid-flight",
              Harness.join(infl_a, 90) and infl_a["rc"] == 0, (infl_a["err"] or infl_a["out"])[:200])
        check("B's in-flight op resolved by the grace sweep (not a silent CLI timeout)",
              Harness.join(infl_b, 40) and ("browser_disconnected" in (infl_b["err"] + infl_b["out"])
                                            or "dropped mid-op" in (infl_b["err"] + infl_b["out"])),
              ((infl_b["err"] + infl_b["out"]) if infl_b["done"] else "timeout")[:200])
        ev = h.ev_log_text()
        orphans = [ln for ln in ev.splitlines() if '"op_orphaned"' in ln]
        check("orphan sweep marked exactly B's one rid (records never cross)",
              len(orphans) == 1, f"{len(orphans)} op_orphaned events")
        check("no result_wrong_client event anywhere (rid ownership filter)",
              "result_wrong_client" not in ev)
        ok, out, err = h.cli("title_url", "--client", a_ref, "--tab", str(self.tab_a))
        check("A still fully drivable after B's death", ok and "HAPI-E2E-A" in out, (err or "")[:150])
        # revoke closes the revoked client's OWN panel socket (v0.9.103 panel_by_ws)
        self._revoked_panel_probe("e2e-second")

    def _revoked_panel_probe(self, store_ref: str):
        """Panel-role socket authenticated with the SECOND browser's own credential —
        proves revoke closes the panel via panel_by_ws ownership, not the setup token.
        D5 pin: revoking by the label the live status/browsers row SHOWS must work too;
        the pairing-store entry carries the invite label instead, so a visible-name
        revoke silently matches nothing and the panel survives."""
        import websockets
        res = {"welcome": False, "closed_code": None, "closed_after": "",
               "note": "", "d5": False}

        async def _probe():
            async with websockets.connect(BRIDGE_URL, open_timeout=5) as ws:
                await ws.send(json.dumps({"t": "hello", "token": self.b_credential,
                                          "name": "e2e-panel-probe", "version": "test",
                                          "role": "panel"}))
                first = json.loads(await asyncio.wait_for(ws.recv(), 5))
                res["welcome"] = first.get("t") == "welcome" and first.get("role") == "panel"

                async def watch(seconds: float) -> bool:
                    """True iff the socket CLOSED within the window; records the code."""
                    end = time.time() + seconds
                    while True:
                        left = end - time.time()
                        if left <= 0:
                            return False
                        try:
                            m = json.loads(await asyncio.wait_for(ws.recv(), left))
                            res["note"] = f"frame {m.get('t')}"
                        except Exception as e:
                            code = (getattr(getattr(e, "code", None), "value", None)
                                    or getattr(e, "code", None))
                            if code is not None:
                                res["closed_code"] = code
                                return True
                            return False   # recv timeout => still open

                self.h.cli("revoke", "--client", self.b_label)   # revoke by the LIVE visible label
                if await watch(6):
                    res["closed_after"] = "live-label"
                else:
                    res["d5"] = True    # live-label revoke matched nothing -> D5
                    self.h.cli("revoke", "--client", store_ref)  # revoke by the store label
                    if await watch(10):
                        res["closed_after"] = "store-label"
                try:
                    await ws.close()
                except Exception:
                    pass
        try:
            asyncio.run(_probe())
        except Exception as e:
            res["note"] = res["note"] or f"probe raised {type(e).__name__}"
        check("probe panel authenticated with the browser's OWN credential (welcome/panel)",
              res["welcome"], res["note"])
        check("revoke by the label the live browsers row shows kicks the client (D5)",
              res["closed_after"] == "live-label" and res["closed_code"] == 4401, str(res))
        check("hapi revoke closed the revoked client's OWN panel socket (4401)",
              res["closed_code"] == 4401, str(res))
        st = self.h.status()
        # the pairing-store truth comes from `hapi clients`; status rows are LIVE records.
        ok_cl, out_cl, _e = self.h.cli("clients", timeout=20)
        check("revoked browser gone from the pairing-store clients list",
              ok_cl and "e2e-second" not in out_cl, out_cl[:250])
        check("primary browser unaffected by the revoke", bool(st.get("ext_connected")),
              json.dumps({k: st.get(k) for k in ("ext_connected", "connected_count")}))

    # ---------- S7 ----------
    def s7(self):
        print("\n== S7: Take over stops an in-flight form_fill mid-op (paused_midway + exact chars) ==")
        h = self.h
        t = str(self.tab_a)
        # fresh page: S7 asserts exact landed chars, fields must start empty
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.2)
        text = "abcdefghijklmnopqrstuvwxyzABCDEF"   # 30 chars, no word bonuses
        fill = h.cli_bg("form_fill", "--tab", t, "--fields",
                        json.dumps([{"selector": "#f1", "text": text, "clear": False},
                                    {"selector": "#f2", "text": "NEVER-FILLS", "clear": False}]),
                        "--speed", "0.5", "--timeout", "60", "--no-cursor", timeout=120)
        time.sleep(1.5)   # banner armed by the fill; a few chars in
        h.cli("click", "--tab", t, "--selector", PILL_SEL, "--no-cursor")
        check("take over landed while the fill was in flight", poll_until(
            lambda: self.tab_a in (h.status().get("paused_tabs") or []), 8, 0.3))
        joined = Harness.join(fill, 60)
        payload = None
        try:
            payload = json.loads(fill["out"])
        except Exception:
            pass
        check("form_fill result reports paused_midway + remaining",
              bool(payload) and payload.get("paused_midway") is True,
              ((fill["err"] + fill["out"]) if joined else "timeout")[:250])
        if payload:
            f1 = (payload.get("fields") or [{}])[0]
            landed = (f1.get("readback") or {}).get("value") or ""
            check("field stopped mid-text: readback is a STRICT prefix of the request",
                  0 < len(landed) < len(text) and text.startswith(landed),
                  f"landed={landed!r} (chars reported: {f1.get('chars')})")
            check("second field SKIPPED at the field boundary (reason paused_midway)",
                  any(fd.get("skipped") and fd.get("reason") == "paused_midway"
                      for fd in payload.get("fields") or []), json.dumps(payload)[:300])
            check("remaining names the unfilled field", "#f2" in (payload.get("remaining") or []),
                  json.dumps(payload.get("remaining")))
        h.cli("click", "--tab", t, "--selector", PILL_SEL, "--no-cursor")
        poll_until(lambda: self.tab_a not in (h.status().get("paused_tabs") or []), 10, 0.3)
        self.xresume("human Resume click releases S7's takeover", ORIGIN_A)
        time.sleep(1.0)
        rb = None
        ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#f1", "--text", "",
                             "--no-clear", "--fast")
        try:
            rb = (json.loads(out).get("readback") or {}).get("value")
        except Exception:
            pass
        check("nothing typed after the pause (f1 stayed exactly at the prefix)",
              isinstance(rb, str) and text.startswith(rb) and len(rb) < len(text), repr(rb)[:120])

    # ---------- S8 ----------
    def s8(self):
        print("\n== S8: type keeps text; emoji+newlines; --speed honesty; form_fill fast metadata ==")
        h = self.h
        t = str(self.tab_a)
        # fresh page: the "type keeps text" readback asserts exact field values
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.2)
        ok, out, err = h.cli("form_fill", "--tab", t, "--fast", "--fields",
                             json.dumps([{"selector": "#f1", "text": "keepme", "clear": False}]))
        check("seed draft ok", ok, (err or "")[:150])
        # NOTE: "--text=-more" as ONE argv token — a separate "-more" value reads as
        # a FLAG to argparse (rc=2 before the op ever runs, empty stdout).
        ok, out, err = h.cli("type", "--tab", t, "--selector", "#f1", "--text=-more")
        rb = {}
        try:
            rb = json.loads(out).get("readback") or {}
        except Exception:
            pass
        check("`type` keeps existing text (no clear by default)",
              ok and rb.get("value") == "keepme-more", json.dumps(rb)[:200])
        # NOTE: `type` has NO --clear CLI flag by design (the card contract is
        # "type keeps existing text"); opt-in replacement is form_fill's
        # clear:true, whose keystroke path is already pinned by S0's D1 xfail.
        # seed #ta with the exact intended content via the fast path (instant
        # insertText) with clear:false — fast mode does NOT skip the clear
        # keystrokes when clear defaults on: the ctrl+a+Backspace clear is D1's
        # path and kills the seed itself (observed: rb '' with the op dead).
        # The page was freshly navigated at s8 entry and #ta untouched, so the
        # field starts empty and clear:false still means an exact-content seed.
        ok, out, err = h.cli("form_fill", "--tab", t, "--fast", "--fields",
                             json.dumps([{"selector": "#ta", "text": "hi\U0001F600\nthere",
                                          "clear": False}]))
        rb_ta = ""
        try:
            rb_ta = ((json.loads(out).get("fields") or [{}])[0].get("readback") or {}).get("value") or ""
        except Exception:
            pass
        check("fast-path seed puts emoji+newline verbatim in the textarea",
              rb_ta == "hi\U0001F600\nthere", repr(rb_ta)[:160])
        # FRESH PAGE for the real-keys probe: once D1 is fixed the op SUCCEEDS and
        # --no-clear APPENDS, doubling #ta and breaking the exact-readback contract below.
        # Same fresh-page idiom as the emoji-alone probe further down (commit 5dbfc00).
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.2)
        ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#ta", "--text", "hi\U0001F600\nthere",
                             "--no-clear")
        pay = {}
        try:
            pay = json.loads(out)
        except Exception:
            pass
        check("emoji + NEWLINE land via real keys (no residue after a fresh seed)",
              (pay.get("readback") or {}).get("value") == "hi\U0001F600\nthere",
              (err or json.dumps(pay.get("readback")))[:250])
        # fresh page for the emoji probe: the D1-dead real-keys op above left
        # 'hi😀' residue in #ta (it died on the Enter key mid-typing), and the
        # seed cannot clear it (default clear = D1's dead path). Navigate resets
        # the fields, then clear:false seeds exactly 'hi'.
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.2)
        h.cli("form_fill", "--tab", t, "--fast", "--fields",
              json.dumps([{"selector": "#ta", "text": "hi", "clear": False}]))
        ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#ta", "--text", "\U0001F600",
                             "--no-clear")
        pay_e = {}
        try:
            pay_e = json.loads(out)
        except Exception:
            pass
        check("emoji alone lands verbatim (v0.9.103 code-point fix holds)",
              (pay_e.get("readback") or {}).get("value") == "hi\U0001F600",
              (err or json.dumps(pay_e.get("readback")))[:160])
        check("typed_via=real-keys and chars counted by CODE POINT (9)",
              ok and pay.get("typed_via") == "real-keys" and pay.get("chars") == 9,
              json.dumps({k: pay.get(k) for k in ("typed_via", "chars", "fast")}))
        # --speed means SPEED (the v0.9.103 inversion fix)
        text30 = "012345678901234567890123456789"
        times = {}
        for sp in (1.0, 2.0, 0.5, 0.0):
            t0 = time.monotonic()
            ok, out, err = h.cli("type_in", "--tab", t, "--selector", "#f2", "--text", text30,
                                 "--speed", str(sp), "--no-clear", "--timeout", "90", timeout=120)
            times[sp] = time.monotonic() - t0
            got = {}
            try:
                got = json.loads(out)
            except Exception:
                pass
            check(f"type_in --speed {sp} completed all 30 chars",
                  ok and got.get("chars") == 30, (err or out)[:150])
            # (--no-clear below keeps this off the D1 clear path; the default-clear
            #  path is pinned separately in S0.)
        print(f"     measured: 1x={times[1.0]:.2f}s  2x={times[2.0]:.2f}s  "
              f"0.5x={times[0.5]:.2f}s  0={times[0.0]:.2f}s")
        check("--speed 0.5 clearly SLOWER than speed 1", times[0.5] > times[1.0] * 1.25,
              f"{times[0.5]:.2f} vs {times[1.0]:.2f}")
        check("--speed 2 clearly FASTER than speed 1", times[2.0] < times[1.0] * 0.9,
              f"{times[2.0]:.2f} vs {times[1.0]:.2f}")
        check("--speed 0 faster than speed 1", times[0.0] < times[1.0],
              f"{times[0.0]:.2f} vs {times[1.0]:.2f}")
        # form_fill fast metadata honesty (both directions) — fresh page first:
        # #f1/#f2 carry seed + speed-loop residue above and clear:false APPENDS,
        # so exact ["A","B"] readbacks need empty fields.
        h.cli("navigate", "--tab", t, "--url", ORIGIN_A + "/p1", timeout=60)
        time.sleep(1.2)
        ok, out, err = h.cli("form_fill", "--tab", t, "--fast", "--fields",
                             json.dumps([{"selector": "#f1", "text": "A", "clear": False},
                                         {"selector": "#f2", "text": "B", "clear": False}]))
        ff = {}
        try:
            ff = json.loads(out)
        except Exception:
            pass
        check("form_fill --fast: filled=2 and every field honestly reports fast:true",
              ok and ff.get("filled") == 2 and all(fd.get("fast") is True
                                                   for fd in ff.get("fields") or []),
              json.dumps(ff)[:300])
        check("form_fill --fast: readbacks match the requested values",
              [(fd.get("readback") or {}).get("value") for fd in ff.get("fields") or []] == ["A", "B"],
              json.dumps(ff)[:250])
        ok, out, err = h.cli("form_fill", "--tab", t, "--fields",
                             json.dumps([{"selector": "#f1", "text": "C", "clear": False}]))
        ff2 = {}
        try:
            ff2 = json.loads(out)
        except Exception:
            pass
        check("form_fill default path honestly reports fast:false (real keys)",
              ok and (ff2.get("fields") or [{}])[0].get("fast") is False, json.dumps(ff2)[:250])

    # ---------- S9 ----------

    def s10(self):
        print("\n== S10: MCP-door click WITHOUT show_cursor still animates the cursor (v0.9.111 R1) ==")
        import asyncio, websockets
        h, sw = self.h, self.a.sw

        def attached():
            return self.tab_a in [x.get("tabId") for x in (h.status().get("tabs") or [])]
        if not attached():
            sw.attach_tab(self.tab_a)
        check("S10 baseline attached", poll_until(attached, 4, 0.5))

        # The MCP door sends click frames with NO show_cursor key at all (its schema never
        # carried the flag); the CLI fills show_cursor:true, so ONLY a raw frame reproduces
        # the field report. Pre-fix the truthy gate skipped the overlay: __hapi_cursor never
        # appeared for MCP-driven agents — the exact "I see no cursor at all" symptom.
        async def raw_click() -> dict:
            async with websockets.connect(BRIDGE_URL, open_timeout=5) as ws:
                await ws.send(json.dumps({"t": "hello", "token": self.bridge.token,
                                          "name": "e2e-s10", "version": "test", "role": "cli"}))
                w = json.loads(await asyncio.wait_for(ws.recv(), 5))
                if w.get("t") == "error":
                    return {"ok": False, "err": str(w)[:120]}
                await ws.send(json.dumps({"t": "run", "id": "s10-1", "tabId": self.tab_a,
                                          "op": "click", "args": {"selector": "#topbtn"}}))
                while True:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 20))
                    if m.get("t") == "result" and m.get("id") == "s10-1":
                        return {"ok": bool(m.get("ok")), "err": str(m.get("error") or "")[:150]}
        r = asyncio.run(raw_click())
        check("S10 flagless raw-frame click op succeeded", r["ok"], r["err"])
        # The overlay rides DWELL+FADE (~1.85s) after the pulse, so it is still in the DOM
        # when the op result lands. Read the page via the DevTools path — the agent's own
        # CDP session is closed by then.
        seen = poll_until(lambda: self.page_eval(ORIGIN_A, "!!document.getElementById('__hapi_cursor')") is True, 2, 0.1)
        check("S10 cursor overlay appeared for the flagless (MCP-style) click", seen)

    def s11(self):
        print("\n== S11: presence enforcement — pill no matter what, cursor never hideable, decisions in the log (v0.9.112 R4/R5/R6) ==")
        import asyncio, threading, websockets
        h, sw = self.h, self.a.sw

        def attached():
            return self.tab_a in [x.get("tabId") for x in (h.status().get("tabs") or [])]
        if not attached():
            sw.attach_tab(self.tab_a)
        check("S11 baseline attached", poll_until(attached, 4, 0.5))

        def raw_frame(frame: dict, timeout: float = 25.0) -> dict:
            async def go():
                async with websockets.connect(BRIDGE_URL, open_timeout=5) as ws:
                    await ws.send(json.dumps({"t": "hello", "token": self.bridge.token,
                                              "name": "e2e-s11", "version": "test", "role": "cli"}))
                    w = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if w.get("t") == "error":
                        return {"ok": False, "err": str(w)[:120]}
                    await ws.send(json.dumps(frame))
                    while True:
                        m = json.loads(await asyncio.wait_for(ws.recv(), timeout))
                        if m.get("t") == "result" and m.get("id") == frame["id"]:
                            return {"ok": bool(m.get("ok")), "err": str(m.get("error") or "")[:150]}
            return asyncio.run(go())

        def log_tail(n: int = 60) -> str:
            try:
                with open(self.bridge.log_path, "r", encoding="utf-8", errors="replace") as f:
                    return "".join(f.readlines()[-n:])
            except OSError:
                return ""

        def log_has(needle: str) -> bool:
            return any(needle in ln for ln in log_tail().splitlines() if '"ev": "op"' in ln)

        # ---- R6: the DIRECT (gate-off) dispatch path must journal the visual-decision
        # booleans too. v0.9.111 added them only to the gated-queue journalOp, so the
        # common gate-off traffic logged no cursor field and "why no cursor?" stopped
        # being a one-grep question. Red at base: this line never carries "cursor": true.
        r = raw_frame({"t": "run", "id": "s11-r6", "tabId": self.tab_a,
                       "op": "click", "args": {"selector": "#topbtn"}})
        check("S11 R6 direct-path click op succeeded", r["ok"], r["err"])
        check("S11 R6 direct-path op event carries cursor=true in the bridge log",
              poll_until(lambda: log_has('"cursor": true'), 3, 0.2))

        # ---- R4: the banner pill shows NO MATTER WHAT (the user 2026-12-28: "just like the
        # blue border"). A frame-level banner:false must be a no-op; only the user's own
        # options-page toggle may hide the pill. Watch the page WHILE a slow typed op
        # runs: pre-fix, banner:false → no pill at all.
        # Watch only AFTER the pill from the R6 click has fully left, so a lingering
        # fade-out can't false-positive the banner:false probe.
        poll_until(lambda: self.page_eval(ORIGIN_A, "!document.getElementById('__hapi_banner')") is True, 8, 0.2)
        def raw_typed():
            return raw_frame({"t": "run", "id": "s11-r4", "tabId": self.tab_a,
                              "op": "type_in", "banner": False,
                              "args": {"selector": "#f1", "text": "pill-always-on-x",
                                       "real_keys": True, "speed": 6}})
        pill = {"v": False}
        def watcher():
            for _ in range(40):
                try:
                    if self.page_eval(ORIGIN_A, "!!document.getElementById('__hapi_banner')") is True:
                        pill["v"] = True
                        return
                except Exception:
                    pass
                time.sleep(0.1)
        th = threading.Thread(target=watcher, daemon=True)
        th.start()
        r = raw_typed()
        th.join()
        check("S11 R4 banner:false run frame still shows the pill (frame-level opt-out is a no-op)",
              pill["v"], r["err"])

        # ---- R5: the AGENT DOORS ignore --no-cursor unless the operator (the user/tests)
        # sets HAPI_ALLOW_NO_CURSOR=1. Door-level: hand-rolled raw frames stay honest.
        env = dict(h.env)
        env.pop("HAPI_ALLOW_NO_CURSOR", None)
        subprocess.run([sys.executable, str(ROOT / "bridge" / "hapi_cli.py"), "click",
                        "--tab", str(self.tab_a), "--selector", "#topbtn", "--no-cursor"],
                       env=env, cwd=str(ROOT), capture_output=True, timeout=60)
        check("S11 R5 CLI --no-cursor (no env) STILL animates the cursor",
              poll_until(lambda: self.page_eval(ORIGIN_A, "!!document.getElementById('__hapi_cursor')") is True, 2, 0.1))
        env2 = dict(env)
        env2["HAPI_ALLOW_NO_CURSOR"] = "1"
        subprocess.run([sys.executable, str(ROOT / "bridge" / "hapi_cli.py"), "click",
                        "--tab", str(self.tab_a), "--selector", "#topbtn", "--no-cursor"],
                       env=env2, cwd=str(ROOT), capture_output=True, timeout=60)
        check("S11 R5 HAPI_ALLOW_NO_CURSOR=1 escape hatch honored (op event cursor=false)",
              poll_until(lambda: log_has('"cursor": false'), 3, 0.2))
    def s12(self):
        print("\n== S12: turbo + batch defaults — fast but fully visible (v0.9.113) ==")
        import subprocess
        h = self.h
        env = dict(h.env)
        env.pop("HAPI_TURBO", None)
        cli = [sys.executable, str(ROOT / "bridge" / "hapi_cli.py")]

        def cli_run(args, extra=None, timeout=90):
            e = dict(env)
            if extra:
                e.update(extra)
            t0 = time.perf_counter()
            pr = subprocess.run(cli + args, env=e, cwd=str(ROOT), capture_output=True, timeout=timeout)
            return pr, time.perf_counter() - t0

        def log_tail(n: int = 80) -> str:
            try:
                with open(self.bridge.log_path, "r", encoding="utf-8", errors="replace") as f:
                    return "".join(f.readlines()[-n:])
            except OSError:
                return ""

        def log_has(needle: str) -> bool:
            return any(needle in ln for ln in log_tail().splitlines() if '"ev": "op"' in ln)

        TXT = "turbo-batch-check-abcdefghijklmnop"   # 30 chars

        # T1 single-op --turbo click: exits 0, cursor STILL animates, log STILL says
        # cursor=true, and it is measurably faster than a normal click (self-calibrating:
        # the baseline click is timed on this same machine right before).
        _, d_norm = cli_run(["click", "--tab", str(self.tab_a), "--selector", "#topbtn"])
        pr, dt = cli_run(["click", "--tab", str(self.tab_a), "--selector", "#topbtn", "--turbo"])
        check("S12 T1 CLI --turbo click exits 0", pr.returncode == 0, pr.stderr.decode()[:150])
        check("S12 T1 --turbo click still animates the cursor (overlay present)",
              poll_until(lambda: self.page_eval(ORIGIN_A, "!!document.getElementById('__hapi_cursor')") is True, 2, 0.1))
        check("S12 T1 --turbo click op event still carries cursor=true",
              poll_until(lambda: log_has('"cursor": true'), 3, 0.2))
        check("S12 T1 --turbo click wall-time < 75% of normal", dt < d_norm * 0.75,
              f"turbo {dt:.2f}s vs normal {d_norm:.2f}s")

        # T2 operator env door: HAPI_TURBO=1 makes a plain type_in wall-time collapse
        # vs the human-cadence baseline, WITHOUT touching visibility: the log line must
        # still say cursor=true + typed_via=real-keys (fast, fully visible).
        # Red at base: env is unknown to the door → same wall-time as human cadence.
        _, d_slow = cli_run(["type_in", "--tab", str(self.tab_a), "--selector", "#f1",
                             "--text", TXT, "--speed", "1"])
        pr3, d_env = cli_run(["type_in", "--tab", str(self.tab_a), "--selector", "#f1", "--text", TXT],
                             extra={"HAPI_TURBO": "1"})
        check("S12 T2 HAPI_TURBO=1 type_in wall < 50% of human cadence", d_env < d_slow * 0.5,
              f"env {d_env:.2f}s vs human {d_slow:.2f}s")
        check("S12 T2 HAPI_TURBO typed_via real-keys + cursor=true in the log (fully visible)",
              poll_until(lambda: log_has('"cursor": true, "fast": false, "typed_via": "real-keys"'), 3, 0.2))
        pr4, d_off = cli_run(["type_in", "--tab", str(self.tab_a), "--selector", "#f1",
                              "--text", TXT, "--no-turbo"], extra={"HAPI_TURBO": "1"})
        check("S12 T3 --no-turbo overrides HAPI_TURBO env", d_off > d_slow * 0.7,
              f"no-turbo {d_off:.2f}s vs human {d_slow:.2f}s")

    def s13(self):
        print("\n== S13: Trusted Types pages — presence never breaks ops (v0.9.114) ==")
        import subprocess
        h = self.h
        env = dict(h.env)
        cli = [sys.executable, str(ROOT / "bridge" / "hapi_cli.py")]

        def cli_run(args, timeout=90):
            pr = subprocess.run(cli + args, env=env, cwd=str(ROOT), capture_output=True, timeout=timeout)
            return pr, pr.stderr.decode(errors="replace")

        def pe(expr):
            return self.page_eval("/tt", expr)

        # Navigate the A tab to the Trusted Types page (innerHTML sinks throw there).
        h.cli_json("navigate", "--tab", str(self.tab_a), "--url", ORIGIN_A + "/tt")
        check("S13 T1 TT page loaded",
              poll_until(lambda: pe("!!document.getElementById('topbtn')") is True, 8, 0.3))

        # The headline defect: on YouTube the innerHTML cursor injection threw THROUGH
        # visualCursorMove and FAILED the click op itself. Must exit 0 here.
        pr, errtxt = cli_run(["click", "--tab", str(self.tab_a), "--selector", "#topbtn"])
        check("S13 T2 click on a Trusted Types page succeeds (no TrustedHTML throw)", pr.returncode == 0,
              errtxt[:180])
        check("S13 T2 the button actually received the click",
              poll_until(lambda: (pe("window.__ttBtnClicked") or 0) >= 1, 3, 0.2))
        check("S13 T2 cursor overlay present (not swallowed by CSP)",
              poll_until(lambda: pe("!!document.getElementById('__hapi_cursor_dot')") is True, 2, 0.1))
        check("S13 T2 cursor arrow SVG built via DOM (querySelector finds the svg child)",
              poll_until(lambda: pe("!!document.querySelector('#__hapi_cursor_dot svg')") is True, 2, 0.1))
        check("S13 T2 pill armed on a Trusted Types page",
              poll_until(lambda: pe("!!document.getElementById('__hapi_banner')") is True, 3, 0.2))

        # Doctrine: an eval op (eval-heavy agents made the pill vanish entirely) must
        # re-arm the pill. Wait for the idle self-hide first so the arming is provable.
        check("S13 T3 pill self-hides when idle",
              poll_until(lambda: pe("!!document.getElementById('__hapi_banner')") is False, 12, 0.5))
        pr, errtxt = cli_run(["eval", "--tab", str(self.tab_a), "--js", "1+1"])
        check("S13 T3 eval op exits 0 on the TT page", pr.returncode == 0, errtxt[:150])
        check("S13 T3 eval op re-arms the pill (v0.9.114 doctrine)",
              poll_until(lambda: pe("!!document.getElementById('__hapi_banner')") is True, 3, 0.2))

    def s14(self):
        print("\n== S14: self-reload on disk update — synced files apply with zero clicks (v0.9.115) ==")
        import subprocess
        h, sw = self.h, self.a.sw
        ext = ROOT / "extension" / "manifest.json"
        orig = ext.read_text()
        newv = "9999.0.0"

        def bridge_log():
            try:
                return (SCRATCH / "bridge-events.log").read_text(errors="replace")
            except Exception:
                return ""

        def ext_connected_new():
            return any(newv in ln and "ext_connected" in ln for ln in bridge_log().splitlines())

        try:
            # Attach FIRST, verify attached, THEN bump — bumping first leaves a
            # pre-attach idle window where the SW legitimately self-reloads and the
            # guard leg becomes a race (learned live in S14 run 5).
            if not sw.attach_tab(self.tab_a) or not poll_until(
                    lambda: self.tab_a in [x.get("tabId") for x in (h.status().get("tabs") or [])], 6, 0.5):
                check("S14 setup: tab A attached for the guard leg", False)
            m = json.loads(orig)
            m["version"] = newv
            ext.write_text(json.dumps(m))
            ok_wait = poll_until(ext_connected_new, 70, 2)
            check("S14 T1 NO reload while a tab is attached (guard defers)", not ok_wait)
            log = h.sw_log(sw)   # NOTE: sw_log returns ONE joined string, not a list
            check("S14 T1 SW logged the defer (not a silent miss)", "deferring reload" in log,
                  log[-300:])
            # Idle now -> the next keepalive tick must self-reload. Detach everything,
            # then the SW reconnects reporting the NEW version. Red at base: base never
            # reloads on its own, so the reconnect never carries v9999.0.0.
            # Detach EVERYTHING — via each SW directly. (CLI `detach --tab` would be
            # refused ambiguous_client with two browsers on the test bridge, which is
            # exactly why the first S14 run kept deferring.)
            for swd in [s.sw for s in (self.a, self.b) if s]:
                try:
                    att = swd.eval("(async()=>Object.keys(sw.attached).map(Number))()") or []
                except RuntimeError:
                    # SW legitimately SELF-RELOADED during setup (idle browser B + drift
                    # on disk = correct feature behavior; headless reload unregisters the
                    # extension until browser restart). Its bridge tabs are already gone.
                    continue
                for tid in att:
                    swd.eval("(async()=>{try{await resolveDetach(%d);await hapiGroupRemove(%d);}"
                             "catch(_){}return 1;})()" % (tid, tid))
            time.sleep(6.0)   # let the SW settle post-detach before judging
            check("S14 setup: all bridge tabs detached for the idle leg",
                  poll_until(lambda: not (h.status().get("tabs") or []), 15, 1),
                  str([t.get("tabId") for t in (h.status().get("tabs") or [])])[:150])
            # Fire the check NOW (forced tick — alarm cadence is pinned by the unit suite
            # AND by T1's naturally-logged defer above) and capture the decision line in
            # the SAME eval, because the reload() the decision makes tears the SW down.
            # v0.9.116 (external review): the old teardown check asserted "no
            # ext_connected-with-newv line in the log" — TRUE BEFORE POLLING EVEN
            # IF THE RELOAD DID NOTHING. Vacuous. Honest version: the reload
            # unloads the SW, which CLOSES its bridge socket — require a NEW
            # ext_disconnected event after the decision fired.
            _log_n0 = len(bridge_log().splitlines())
            fired = None
            natural = 0   # SW vanished = it self-reloaded on its own tick = decision fired naturally
            for swd in [s.sw for s in (self.a, self.b) if s]:
                try:
                    r = swd.eval("(async()=>{try{swVerCheckAt=0;await selfReloadCheck();"
                                 "return sw.log.slice(-3).map(x=>x.msg);}catch(e){return [String(e)];}})()") or []
                except RuntimeError:
                    natural += 1
                    continue
                if any("idle, self-reloading" in ln for ln in r):
                    fired = swd
            check("S14 T2 idle+drift fires the self-reload decision", fired is not None or natural > 0)
            # headless quirk (learned live): under --load-extension, runtime.reload()
            # unregisters the extension until the BROWSER restarts — flag-loaded extensions
            # are re-added by ExternalExtensionProvider only at startup. Production Chrome
            # (Load-unpacked + Update button = the same ReloadExtension path) re-registers
            # instantly — that side is pinned live on the 5080 CRD session, not here.
            check("S14 T2 reload actually tore the extension down (bridge saw the socket close)",
                  poll_until(lambda: any("ext_disconnected" in ln
                                         for ln in bridge_log().splitlines()[_log_n0:]), 8, 1))
            self.a.kill()
            self.a = Browser("A", CDP_A)   # fresh profile: storage wiped, so re-point it
            self.a.sw.set_config(BRIDGE_URL, self.bridge.token)
            check("S14 T2 restarted browser's extension runs the SYNCED version (reconnect)",
                  poll_until(ext_connected_new, 90, 2))
            check("S14 T2 restarted SW reports the new version live",
                  poll_until(lambda: self.a.sw.eval(
                      "(async()=>chrome.runtime.getManifest().version)()") == newv, 20, 1))
        finally:
            ext.write_text(orig)   # disk drift back — self-reload brings the real version back
            time.sleep(3.0)

    def s9(self):
        print("\n== S9: group-churn race — rapid detach/re-attach stays attached (D3 fix pin) ==")
        h, sw = self.h, self.a.sw

        def attached():
            return self.tab_a in [x.get("tabId") for x in (h.status().get("tabs") or [])]

        if not attached():
            sw.attach_tab(self.tab_a)
        check("S9 baseline attached", poll_until(attached, 4, 0.5))
        log0 = h.sw_log(sw)
        # Rapid popup-tempo churn: three detach->attach cycles with no waits
        # between (the live repro window). SwDriver calls the resolveAttach/
        # hapiGroupAdd/Remove bodies verbatim — the guards live inside them.
        for _ in range(3):
            sw.detach_tab(self.tab_a)
            r = sw.attach_tab(self.tab_a)
            if not (r and r.get("ok")):
                check("S9 churn attach answered ok", False, str(r)[:150])
                break
        check("S9 churn x3 ends attached", poll_until(attached, 4, 0.5))
        # The original live symptom: the tab un-attached itself seconds after the
        # re-attach (a late groupId echo misread as a drag). The classifier now
        # re-reads LIVE state against the settled baseline — no time windows.
        time.sleep(4.0)
        check("S9 still attached 4s after churn (late echo state-classified)", attached())
        tail = h.sw_log(sw)[len(log0):]
        check("S9 no drag-detach classification during the churn window",
              "drag-detach" not in tail, tail[-200:])
        # S9.d (v0.9.108 t_3417f79b): detach PLACEMENT — the phantom-API chain left a
        # 'Detached' pill on every detach; the real chrome.tabs.ungroup (Chrome 88+)
        # ends at live gid -1 with NO 'Detached' group ever created. Headless
        # Chromium's version is not pinned in-repo, so probe the live build and assert
        # the contract that build actually supports.
        ung = sw.eval("(async()=>typeof chrome.tabs.ungroup)()")

        def live_gid():
            return sw.eval("(async()=>{try{return (await chrome.tabs.get(%d)).groupId;}catch(_){return null;}})()" % self.tab_a)

        sw.detach_tab(self.tab_a)
        if ung == "function":
            check("S9.d detach lands live gid -1 (ungroup API present in headless)",
                  poll_until(lambda: live_gid() == -1, 6, 0.5),
                  "ungroup probe=%s live_gid=%s" % (ung, live_gid()))
            n_pills = sw.eval("(async()=>(await chrome.tabGroups.query({title:'Detached'})).length)()")
            check("S9.d NO 'Detached' group exists after detach (ungroup-capable build)",
                  n_pills == 0, "Detached groups: %s" % n_pills)
        else:
            check("S9.d headless build LACKS ungroup (%s) — detach parks in 'Detached' fallback" % ung,
                  poll_until(lambda: sw.eval(
                      "(async()=>{try{const g=await chrome.tabGroups.get((await chrome.tabs.get(%d)).groupId);"
                      "return g&&g.title==='Detached';}catch(_){return false;}})()" % self.tab_a), 6, 0.5))
        sw.attach_tab(self.tab_a)
        check("S9.d re-attached for the drag controls below", poll_until(attached, 4, 0.5))
        # Positive control 1: a REAL drag-out still detaches (the fix adds no
        # grace window). Move the tab into a fresh user group ("Work").
        sw.eval("(async()=>{const g=await chrome.tabs.group({tabIds:[%d]});"
                "try{await chrome.tabGroups.update(g,{title:'Work',color:'grey'});}"
                "catch(_){}return g;})()" % self.tab_a)
        check("S9 real drag-out into user group detaches",
              poll_until(lambda: not attached(), 6, 0.5))
        # Positive control 2: a REAL drag-in attaches. The drag-out control above
        # leaves the agent group EMPTY and Chrome auto-deletes empty groups (the
        # tracked gid is then dead — "No group with id"), so anchor a live agent
        # group with a second, helper attached tab before moving tab A into it.
        cdp_new_tab(CDP_A, ORIGIN_A + "/p2")
        time.sleep(1.0)
        tabs_x = sw.eval("(async()=>{const t=await chrome.tabs.query({});"
                         "return t.filter(x=>/^http/.test(x.url)).map(x=>x.id);})()")
        tab_x = next((i for i in (tabs_x or []) if i != self.tab_a), None)
        check("S9 helper page tab opened", tab_x is not None, str(tabs_x)[:120])
        if tab_x is not None:
            att = sw.attach_tab(tab_x)
            gid = sw.eval("(async()=>{const t=await chrome.tabs.get(%d);"
                          "return t.groupId;})()" % tab_x)
            check("S9 helper attach anchors a live agent group",
                  bool(att and att.get("ok")) and isinstance(gid, int) and gid != -1,
                  str(gid)[:80])
            if isinstance(gid, int) and gid != -1:
                sw.eval("(async()=>{await chrome.tabs.group({groupId:%d,tabIds:[%d]});"
                        "return 1;})()" % (gid, self.tab_a))
                check("S9 real drag-in into our agent group attaches",
                      poll_until(attached, 6, 0.5))
            sw.eval("(async()=>{try{await resolveDetach(%d);await hapiGroupRemove(%d);"
                    "await chrome.tabs.remove(%d);}catch(_){}return 1;})()" % (tab_x, tab_x, tab_x))

    def teardown(self):
        for b in (self.a, self.b):
            if b:
                b.kill()
        try:
            self.bridge.proc.terminate()
            self.bridge.proc.wait(timeout=8)
        except Exception:
            try:
                self.bridge.proc.kill()
            except Exception:
                pass


def main() -> int:
    ap = argparse.ArgumentParser(description="live release e2e suite (real Chromium + bridge + CLI)")
    ap.add_argument("--only", default="", help="comma list, e.g. S1,S5")
    ap.add_argument("--keep-up", action="store_true", help="leave processes up (debug)")
    args = ap.parse_args()
    only = {s.strip().upper() for s in args.only.split(",") if s.strip()} or None
    SCRATCH.mkdir(parents=True, exist_ok=True)
    for f in [*(SCRATCH.glob("obs-*.jsonl")),
              "tasks.json", "clients.json", "defaults.json", "bridge-events.log"]:
        try:
            (SCRATCH / f).unlink()
        except FileNotFoundError:
            pass

    servers = []
    for host, port in (("127.0.0.1", HTTP_A1), ("127.0.0.1", HTTP_A2), ("127.0.0.2", HTTP_B)):
        try:
            s = ThreadingHTTPServer((host, port), PageHandler)
        except OSError as e:
            print(f"FATAL: cannot bind test page {host}:{port}: {e}")
            return 2
        threading.Thread(target=s.serve_forever, daemon=True).start()
        servers.append(s)

    suite = Suite(only)
    try:
        suite.boot()
        for name, fn in (("S0", suite.s0), ("S1", suite.s1), ("S2", suite.s2), ("S3", suite.s3), ("S4", suite.s4),
                         ("S5", suite.s5), ("S6", suite.s6), ("S7", suite.s7), ("S8", suite.s8), ("S9", suite.s9), ("S10", suite.s10), ("S11", suite.s11), ("S12", suite.s12), ("S13", suite.s13), ("S14", suite.s14)):
            if suite.want(name) and not FAILS:
                fn()
            elif FAILS and suite.want(name):
                print(f"\n(skipping {name}: earlier failures present)")
    finally:
        if not args.keep_up:
            suite.teardown()
        for s in servers:
            s.shutdown()

    # credential hygiene: token/credential text must never have crossed any output
    token = suite.bridge.token
    cred = suite.b_credential or ""
    check("no bridge token text ever printed", not any(token in o for o in OUTPUTS))
    check("no browser credential text ever printed", not (cred and any(cred in o for o in OUTPUTS)))

    total = COUNTS["pass"] + COUNTS["fail"] + COUNTS["xfail"]
    print(f"\nchecks: {total} — {COUNTS['pass']} pass, {COUNTS['fail']} fail, {COUNTS['xfail']} xfail")
    print(f"{'ALL RELEASE E2E CHECKS PASSED' if not FAILS else 'FAILURES: ' + ', '.join(FAILS)}")
    if XFAILS:
        print(f"xfail pins ({len(XFAILS)}) — blocked by known production defects:")
        for x in XFAILS:
            print("   XFAIL  " + x)
    return 0 if not FAILS else 1


if __name__ == "__main__":
    sys.exit(main())
