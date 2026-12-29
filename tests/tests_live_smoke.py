#!/usr/bin/env python3
"""Live smoke for the eval pipeline — runs against a REAL attached tab.

Why this exists (round-4 lesson, 2026-11-06): the node suites cannot gate CDP
behaviour. tests_wrap.js was 18/18 while `eval --async` returned "null" for
every value-returning script in the browser — node has no CSP, no
Runtime.compileScript, and no page. A green suite count is NOT a deploy gate
for anything in the eval/attach path; this script is.

Requires: bridge running (hapi-bridge.service), at least one attached tab,
extension reloaded to the version under test.

v0.9.67: +3 value probes — H1 (`//` inside a string literal must not be
comment-stripped), M2 (top-level-await STATEMENT returns its trailing value),
M1 (a runtime SyntaxError surfaces exactly once; side effects never double).

Usage:
  python3 tests_live_smoke.py [--tab TABID] [--expect-version 0.9.67] [--timeout 15]

Exit code = number of failed probes (0 = all green).
"""
import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = [sys.executable, f"{HERE}/bridge/hapi_cli.py"]


def cli(*args):
    p = subprocess.run(CLI + [str(x) for x in args], capture_output=True, text=True, timeout=60)
    out = (p.stdout or "").strip()
    try:
        return json.loads(out) if out else {}
    except json.JSONDecodeError:
        raise RuntimeError(f"hapi_cli {args} -> rc={p.returncode}\n{out[:400]}\n{(p.stderr or '')[:200]}")


def find_tab():
    d = cli("list")
    tabs = d.get("tabs") or []
    if isinstance(tabs, dict):
        tabs = list(tabs.values())
    cands = [int(t.get("tab_id", t.get("tabId"))) for t in tabs
             if t.get("tab_id", t.get("tabId")) is not None
             and (t.get("attached") is True or "attachedAt" in t)]
    if not cands and tabs:
        cands = [int(tabs[0].get("tab_id", tabs[0]["tabId"]))]
    if not cands:
        raise RuntimeError("no attached tab — attach one in the extension, or pass --tab")
    # v1 polish gate fix: the bridge-side list can go STALE after an SW reload — the
    # bridge only learns a tab is gone via a detach frame, and a restarted SW has no
    # memory to send one (no full-list sync on ext_connected yet). So a listed "attached"
    # tab may be undrivable ("tab N is not attached"). Probe each candidate with a
    # lightweight read and adopt the first one that actually answers.
    last = None
    for tid in cands:
        try:
            r = cli("eval", "--tab", tid, "--js", "document.title")
            if isinstance(r, dict) and "result" in r:
                return tid
            last = f"no result in {str(r)[:80]}"
        except Exception as e:
            last = str(e)[:120]
    raise RuntimeError(f"no drivable attached tab (list may be stale after SW reload): {last}")


def wait_status(handle, timeout):
    deadline = time.time() + timeout
    last = {}
    while time.time() < deadline:
        try:
            last = cli("eval-status", "--handle", handle)
        except RuntimeError as e:
            print(f"  status poll error: {e}")
            return {"status": "poll_error"}
        if last.get("status") in ("done", "error", "cancelled"):
            return last
        time.sleep(0.25)
    return last or {"status": "timeout"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tab", type=int, default=None)
    # Default tracks the repo manifest instead of a frozen literal, so the live smoke test doesn't
    # cry wolf on every release (it verifies the RUNNING bridge matches what we just shipped).
    _mf = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "extension", "manifest.json")
    try:
        with open(_mf, encoding="utf-8") as _fh:
            _mv = json.loads(_fh.read()).get("version", "0")
    except Exception:
        _mv = "0"
    ap.add_argument("--expect-version", default=_mv)
    ap.add_argument("--timeout", type=float, default=15.0)
    a = ap.parse_args()

    tab = a.tab or find_tab()
    ts = int(time.time())
    results = []  # (name, ok, detail)
    handles_to_cancel = []

    def check(name, ok, detail=""):
        results.append((name, bool(ok), detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name:28s} {detail}")

    # 0. version gate — the whole point is to catch a stale SW after reload
    try:
        st = subprocess.run(CLI + ["status"], capture_output=True, text=True, timeout=30)
        raw = (st.stdout or "") + (st.stderr or "")
        check("version", f"v{a.expect_version}" in raw,
              f"(expected v{a.expect_version} in `hapi status`)" if f"v{a.expect_version}" not in raw else "ok")
    except Exception as e:
        check("version", False, str(e)[:120])

    # 1. expression IIFE returns its value (the v0.9.65 regression)
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p1", "--js", '(async () => "hello-return")()')["handle"]
    r = wait_status(h, a.timeout)
    check("expr IIFE value", r.get("status") == "done" and r.get("result") == "hello-return", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 2. plain expression returns the page's actual value (not "null")
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p2", "--js", "document.title.slice(0,12)")["handle"]
    r = wait_status(h, a.timeout)
    res = r.get("result")
    check("plain expr value", r.get("status") == "done" and isinstance(res, str) and len(res) > 0 and res != "null", f"{r.get('status')} {str(res)[:40]}")

    # 3. top-level await (H3: must be classified as expression/async-capable)
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p3", "--js", "await Promise.resolve(7)")["handle"]
    r = wait_status(h, a.timeout)
    check("top-level await", r.get("status") == "done" and str(r.get("result")) == "7", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 4. statement completion value (H2: was dropped pre-v0.9.66)
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p4", "--js", "const a = 1; a + 1")["handle"]
    r = wait_status(h, a.timeout)
    check("stmt completion value", r.get("status") == "done" and str(r.get("result")) == "2", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 5. side effect + value in one statement script
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p5",
            "--js", f"window.__smoke_{ts} = 1; window.__smoke_{ts} + 41")["handle"]
    r = wait_status(h, a.timeout)
    check("stmt side-effect+value", r.get("status") == "done" and str(r.get("result")) == "42", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 6. cancel stops the loop without hanging (M1-era behaviour)
    loop_name = f"smk{ts}loop"
    h = cli("eval", "--tab", tab, "--async", "--name", loop_name,
            "--js", f"window.__c_{ts} = 0; while (true) {{ if (window.__hapi_cancel[__hapi_self]) break; window.__c_{ts}++; await new Promise(r => setTimeout(r, 250)); }}")["handle"]
    handles_to_cancel.append(h)
    time.sleep(1.2)
    n1 = cli("eval", "--tab", tab, "--js", f"window.__c_{ts}")["result"]
    c = cli("eval-cancel", "--handle", h)
    r = wait_status(h, a.timeout)
    check("cancel settles", c.get("cancelled") is True and r.get("status") in ("done", "cancelled"), f"counter={n1} cancel={c.get('cancelled')} status={r.get('status')}")

    # 7. reuse-after-cancel: the orphaned loop must STAY dead (B1 — per-run key)
    h2 = cli("eval", "--tab", tab, "--async", "--name", loop_name, "--js", f"window.__mark_{ts} = 1;")["handle"]
    handles_to_cancel.append(h2)
    time.sleep(1.5)
    n2 = cli("eval", "--tab", tab, "--js", f"window.__c_{ts}")["result"]
    grew = int(n2 or 0) - int(n1 or 0)
    check("orphan stays dead after reuse", grew <= 1, f"counter {n1} -> {n2} (grew {grew}; alive loop would grow ~6)")

    # 8. H1: `//` inside a string literal must NOT be comment-stripped (v0.9.67 — live-confirmed HIGH)
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p9", "--js", '"a//b"')["handle"]
    r = wait_status(h, a.timeout)
    check("expr // in string (H1)", r.get("status") == "done" and r.get("result") == "a//b", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 9. M2: top-level-await STATEMENT returns its trailing value (was done/null pre-v0.9.67)
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p10", "--js", "const r = await Promise.resolve(5); r + 1")["handle"]
    r = wait_status(h, a.timeout)
    check("TLA stmt value (M2)", r.get("status") == "done" and str(r.get("result")) == "6", f"{r.get('status')} {str(r.get('result'))[:40]}")

    # 10. M1: runtime SyntaxError surfaces exactly once — side effect must NOT double (was counter=2 pre-v0.9.67)
    nkey = f"__smk_n_{ts}"
    h = cli("eval", "--tab", tab, "--async", "--name", f"smk{ts}p11", "--js", f"window.{nkey} = (window.{nkey}||0) + 1; JSON.parse(\"{{\")")["handle"]
    r = wait_status(h, a.timeout)
    cnt = cli("eval", "--tab", tab, "--js", f"window.{nkey}")["result"]
    check("runtime err once (M1)", r.get("status") == "error" and "SyntaxError" in str(r.get("error", "")) and int(cnt or 0) == 1,
          f"{r.get('status')} cnt={cnt} {str(r.get('error'))[:50]}")

    # 11. P12 (v0.9.70): upload_file — CDP DOM.setFileInputFiles on a real <input type=file>.
    # The page is served from a scratch dir on a share the BROWSER machine can also read
    # natively, over a LAN interface both machines can reach — so the remote Chrome can
    # LOAD the page (http://<LAN_IP>:<port>/) and READ the file at its own local path.
    # Pre-fix this probe FAILS with "unknown op: upload_file" (the op fell through to
    # the in-page makeCommand switch).
    # Operator-specific surface (a LAN interface + an SMB mount readable by the browser
    # machine). Set HAPI_LAN_IP + HAPI_SMB_SHARE to run this section; skipped otherwise.
    LAN_IP = os.environ.get("HAPI_LAN_IP", "")
    SHARE = os.environ.get("HAPI_SMB_SHARE", "")
    if not LAN_IP or not SHARE:
        print("  skip 11 (upload_file LAN probe): set HAPI_LAN_IP + HAPI_SMB_SHARE to run")
        return
    scratch = os.path.join(SHARE, f"hapi_p12_{ts}")
    os.makedirs(scratch, exist_ok=True)
    with open(os.path.join(scratch, "upload_test.html"), "w") as f:
        f.write('<!doctype html><html><head><title>hapi p12</title></head>'
                '<body><h1>upload test</h1><input type="file" id="f"></body></html>')
    with open(os.path.join(scratch, "scratch.txt"), "w") as f:
        f.write("hapi p12 scratch\n")
    s = socket.socket()
    s.bind((LAN_IP, 0))           # let the kernel pick a free port ON the LAN interface
    port = s.getsockname()[1]
    s.close()
    srv = subprocess.Popen([sys.executable, "-m", "http.server", str(port),
                            "--bind", LAN_IP, "--directory", scratch],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    p12_tab = None
    try:
        time.sleep(0.5)           # let the server accept before Chrome loads
        # `hapi open` prints a standalone `tab_id=N` line AND a JSON payload —
        # the shared cli() json-parses the WHOLE stdout and would choke, so parse
        # the dedicated line instead (v0.9.62 Bug 2 / v0.9.63 T3 Bug 4 contract).
        op = subprocess.run(CLI + ["open", "--url", f"http://{LAN_IP}:{port}/upload_test.html"],
                            capture_output=True, text=True, timeout=60)
        m = re.search(r"^tab_id=(\d+)$", op.stdout or "", re.M)
        if op.returncode != 0 or not m:
            raise RuntimeError(f"hapi open rc={op.returncode}\n{(op.stdout or '')[:200]}\n{(op.stderr or '')[:200]}")
        p12_tab = int(m.group(1))
        time.sleep(1.0)           # page load
        # upload: run raw so a failure's stderr (e.g. "unknown op: upload_file"
        # pre-fix) lands in the probe detail instead of being swallowed as {}.
        up_p = subprocess.run(CLI + ["upload", "--tab", str(p12_tab), "--selector", "input[type=file]",
                                     "--file", f"C:\\Users\\the user\\AIprojects\\Hermes\\hapi_p12_{ts}\\scratch.txt"],
                              capture_output=True, text=True, timeout=60)
        out = (up_p.stdout or "").strip()
        try:
            up = json.loads(out) if out else {}
        except json.JSONDecodeError:
            up = {}
        err = (up_p.stderr or "").strip()
        check("P12 upload_file", up_p.returncode == 0 and up.get("files") == 1 and up.get("names") == ["scratch.txt"],
              f"{json.dumps(up)[:60]} {err[:80]}".strip())
    except Exception as e:
        check("P12 upload_file", False, str(e)[:120])
    finally:
        srv.terminate()           # tear the scratch server down no matter what
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()
        if p12_tab:               # leave the tab in a clean state (server is down by now)
            try:
                cli("navigate", "--tab", p12_tab, "--url", "about:blank")
            except Exception:
                pass
        shutil.rmtree(scratch, ignore_errors=True)

    # cleanup: cancel anything still running (best effort)
    for h in handles_to_cancel:
        try:
            cli("eval-cancel", "--handle", h)
        except Exception:
            pass

    failed = [n for n, ok, _ in results if not ok]
    print(f"\nLIVE SMOKE: {len(results) - len(failed)}/{len(results)} PASS" + (f" — FAILED: {failed}" if failed else "  (tab %d)" % tab))
    sys.exit(len(failed))


if __name__ == "__main__":
    main()
