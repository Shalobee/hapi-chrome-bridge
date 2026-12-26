#!/usr/bin/env python3
"""End-to-end test of the REAL extension in headless Chromium via CDP.

Runs against an ISOLATED bridge instance (port 16320, spawned here) so it
never displaces the production extension on 16319 — the bridge allows only
one extension at a time.

Flow:
  1. spawn test bridge on 127.0.0.1:16320 (same token as production)
  2. find service_worker target in headless Chromium (CDP :9333)
  3. grant origin permission programmatically (headless has no user to click)
  4. set config (test bridge URL + token) and connect
  5. open a local HTTP test page, attach it
  6. from the CLI: list / title_url / get_text / find / click / type_in
     (--real-keys) / press Backspace / wait_for / logs / navigate
  7. assert effects (read-back values prove real key events landed)

Exits 0 on full pass, 1 otherwise.
"""
from __future__ import annotations
import asyncio, http.server, json, os, socketserver, subprocess, sys, threading, time

CDP = "http://127.0.0.1:9333"
PORT = 8899
BASE = f"http://127.0.0.1:{PORT}"
TEST_BRIDGE_PORT = 16320
TEST_URL = f"ws://127.0.0.1:{TEST_BRIDGE_PORT}"

PAGE_HTML = """<!doctype html><html><head><meta charset='utf-8'><title>HAPI E2E PAGE</title></head>
<body>
  <h1 id="head">Hello Hapi</h1>
  <p class="para">The quick brown fox jumps over the lazy dog.</p>
  <button id="btn" onclick="this.textContent='CLICKED'">Press me</button>
  <input id="name" placeholder="type here">
  <a id="link" href="#top">a link</a>
  <script>
    console.log("hapi-e2e page loaded");
    setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'appeared late'; document.body.appendChild(d); }, 1500);
  </script>
</body></html>"""

FAILS = []

def check(name, cond, detail=""):
    print(("  PASS  " if cond else "  FAIL  ") + name + ("" if cond else f"   {detail}"))
    if not cond:
        FAILS.append(name)


async def http_req(path: str, method: str = "GET"):
    import urllib.request
    req = urllib.request.Request(CDP + path, method=method)
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode())

async def eval_in(ws_url: str, expr: str, timeout: float = 20.0):
    import websockets
    async with websockets.connect(ws_url, open_timeout=5) as ws:
        await ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                                  "params": {"expression": expr, "awaitPromise": True, "returnByValue": True}}))
        while True:
            m = json.loads(await asyncio.wait_for(ws.recv(), timeout))
            if m.get("id") == 1:
                res = m.get("result", {})
                if "exceptionDetails" in res:
                    raise RuntimeError(str(res["exceptionDetails"])[:400])
                return res.get("result", {}).get("value")


def main() -> int:
    # ---- isolated test bridge (never touches production 16319) ----
    TOKEN = open("<HOME>/AIprojects/Hermes/hapi-chrome-bridge/.hapi_token").read().strip()
    root = os.path.dirname(os.path.abspath(__file__))

    # Test-only extension copy: identical code, but with an EXPLICIT host
    # permission for the local test page (headless has no user to click the
    # consent prompt and stable Chrome exposes no programmatic grant API).
    import shutil
    test_ext = "/tmp/hapi-e2e-ext"
    shutil.rmtree(test_ext, ignore_errors=True)
    shutil.copytree(os.path.join(root, "extension"), test_ext)
    mf_path = os.path.join(test_ext, "manifest.json")
    mf = json.load(open(mf_path))
    mf["host_permissions"] = [BASE + "/*"]
    json.dump(mf, open(mf_path, "w"))

    srv_proc = subprocess.Popen(
        [sys.executable, "bridge/server.py", "--bind", "127.0.0.1",
         "--port", str(TEST_BRIDGE_PORT), "--token", TOKEN],
        cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browser = None
    try:
        for _ in range(40):
            if srv_proc.poll() is not None:
                print("FAIL: test bridge exited early"); return 1
            time.sleep(0.25)

        # ---- local HTTP server for the test page ----
        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = PAGE_HTML.encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *a): pass
        srv = socketserver.TCPServer(("127.0.0.1", PORT), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        print(f"test page: {BASE}/   test bridge: {TEST_URL}")

        # ---- launch our OWN headless Chromium (isolated profile + test ext) ----
        import shutil as _sh
        prof = "/tmp/hapi-e2e-profile"
        _sh.rmtree(prof, ignore_errors=True)
        browser = subprocess.Popen(
            ["chromium", "--headless=new", "--no-sandbox", "--disable-gpu",
             "--remote-debugging-port=9333", f"--user-data-dir={prof}",
             f"--load-extension={test_ext}", "about:blank"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # wait for CDP + find the SW target (SW spawn can take ~30s on slow
        # hosts — poll patiently)
        targets = None
        for _ in range(90):
            if browser.poll() is not None:
                print("FAIL: chromium exited early"); return 1
            try:
                targets = asyncio.run(http_req("/json"))
                break
            except Exception:
                time.sleep(1)
        if not targets:
            print("FAIL: CDP not reachable"); return 1
        sw = next((t for t in targets if t["type"] == "service_worker"), None)
        if not sw:
            print("FAIL: no service_worker target; targets:", [(t["type"], t.get("url", ""))[:40] for t in targets])
            return 1
        print("SW:", sw["url"])

        def ev(expr):
            return asyncio.run(eval_in(sw["webSocketDebuggerUrl"], expr))

        # Host permission for the test page: pre-seeded into the profile's
        # Preferences (chrome.permissions.grant is not exposed on stable).
        g = ev("""(async()=>{try{return await chrome.permissions.contains({origins:['%s/*']}) ? 'granted' : 'MISSING';}catch(e){return 'contains-fail: '+e.message;}})()""" % BASE)
        print("permission check:", g)
        if g != "granted":
            print("FAIL: host permission not pre-seeded"); return 1

        cfg = ev("""(async()=>{
          await chrome.storage.local.set({hapi:{url:'%s',token:'%s'}});
          // The SW may be terminated (MV3 idle kill) — retry until it wakes.
          let r1 = null;
          for (let i = 0; i < 6 && !(r1 && r1.ok); i++) {
            try { r1 = await new Promise(res=>chrome.runtime.sendMessage({cmd:'setConfig',args:{url:'%s',token:'%s'}},res)); }
            catch(e) { r1 = null; }
            if (!(r1 && r1.ok)) await new Promise(s=>setTimeout(s,800));
          }
          await new Promise(s=>setTimeout(s,2500));
          const st = await new Promise(res=>chrome.runtime.sendMessage({cmd:'status'},res));
          return {r1:!!(r1&&r1.ok), r1raw:r1 ? JSON.stringify(r1).slice(0,300) : 'null', st};
        })()""" % (TEST_URL, TOKEN, TEST_URL, TOKEN))
        print("config:", json.dumps(cfg, default=str)[:400])
        st = cfg.get("st", {})
        if not st.get("connected"):
            print("FAIL: not connected. phase:", st.get("phase"), "log:", st.get("log"))
            return 1

        newtab = asyncio.run(http_req("/json/new?" + BASE + "/", method="PUT"))
        page_id = int(newtab["id"])
        print("page tab:", page_id, newtab.get("url"))
        time.sleep(1)

        att = ev("""(async()=>{
          const t = await chrome.tabs.get(%d);
          const r = await new Promise(res=>chrome.runtime.sendMessage({cmd:'attachTab',args:t.id},res));
          return r;
        })()""" % page_id)
        print("attach:", json.dumps(att, default=str)[:300])
        if not (att and att.get("ok")):
            print("FAIL attach"); return 1
        time.sleep(0.5)

        env = dict(os.environ, HAPI_TOKEN=TOKEN, HAPI_URL=TEST_URL)
        CLI = f"python3 {root}/bridge/hapi_cli.py"
        def cli(*args):
            p = subprocess.run(f"{CLI} {' '.join(args)}", shell=True, capture_output=True, text=True, env=env, timeout=60)
            if p.returncode != 0:
                raise RuntimeError(f"cli {args} failed: {p.stderr or p.stdout}")
            return json.loads(p.stdout)

        print("[1] registry + reads")
        tabs = cli("list").get("tabs", [])
        check("tab in bridge registry", any(t["tabId"] == page_id for t in tabs), str(tabs))
        tu = cli("title_url", "--tab", str(page_id))
        check("title_url", tu.get("title") == "HAPI E2E PAGE", str(tu))
        txt = cli("get_text", "--tab", str(page_id), "--max", "2000")
        check("get_text", "quick brown fox" in txt.lower(), str(txt)[:120])

        print("[2] find + trusted click")
        found = cli("find", "--tab", str(page_id), "--text", "Press me")
        sel = found["matches"][0]["selector"]
        clicked = cli("click", "--tab", str(page_id), "--selector", sel)
        after = cli("get_text", "--tab", str(page_id), "--max", "500")
        check("click effect (CLICKED)", "CLICKED" in after, str(after)[:120])

        print("[3] type_in --real-keys (atomic focus->clear->type->read-back)")
        ti = cli("type_in", "--tab", str(page_id), "--selector", "#name", "--text", "the user Hapi", "--real-keys")
        check("type_in readback value", ti.get("readback", {}).get("value") == "the user Hapi", json.dumps(ti))
        check("type_in via cdp-atomic", ti.get("via") == "cdp-atomic", str(ti))

        print("[4] press Backspace x3 (real key events delete chars)")
        for _ in range(3):
            cli("press", "--tab", str(page_id), "--key", "Backspace")
        forms = cli("forms", "--tab", str(page_id))
        namef = [f for f in forms if f.get("id") == "name"]
        val = (namef[0].get("text") or "") if namef else ""
        check("backspaces landed (value='the user Ha')", val == "the user Ha", f"value={val!r}")

        print("[5] press --modifiers ctrl + 'a' then type_in clear path")
        cli("press", "--tab", str(page_id), "--key", "a", "--modifiers", "ctrl")
        ti2 = cli("type_in", "--tab", str(page_id), "--selector", "#name", "--text", "x")
        check("clear+replace readback", ti2.get("readback", {}).get("value") == "x", json.dumps(ti2))

        print("[6] wait_for (element appears after 1.5s)")
        wf = cli("wait_for", "--tab", str(page_id), "--selector", "#late", "--timeout-ms", "8000")
        check("wait_for found #late", wf.get("found") is True, str(wf))

        print("[7] logs (console captured during debugger sessions)")
        lg = cli("logs", "--tab", str(page_id), "--limit", "20")
        console_texts = [c.get("text", "") for c in lg.get("console", [])]
        check("console entry captured", any("hapi-e2e page loaded" in t for t in console_texts), json.dumps(console_texts)[:300])

        print("[8] navigate")
        nav = cli("navigate", "--tab", str(page_id), "--url", "about:blank")
        check("navigate ack", bool(nav.get("navigating")), str(nav))

    finally:
        if browser is not None:
            browser.terminate()
            try:
                browser.wait(timeout=5)
            except Exception:
                browser.kill()
        srv_proc.terminate()
        try:
            srv_proc.wait(timeout=5)
        except Exception:
            srv_proc.kill()

    print(f"\n{'ALL E2E CHECKS PASSED' if not FAILS else 'FAILURES: ' + ', '.join(FAILS)}")
    return 0 if not FAILS else 1


if __name__ == "__main__":
    sys.exit(main())
