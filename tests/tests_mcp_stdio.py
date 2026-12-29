#!/usr/bin/env python3
"""tests_mcp_stdio.py — v0.9.106 B7: the MCP stdio loop must stay LIVE during a call.

Pre-fix serve_stdio did `resp = await handle(msg)` inline: one 30-minute tool call
serialized the ENTIRE session — notifications/cancelled was never read (so an MCP
client could never cancel a running op), and even hapi_status queued behind it.

Harness: real bridge subprocess (port 16401) + one fake extension whose async-eval
run frame is answered 20 s late (a long op, in-flight at the MCP layer), then a REAL
`python3 bridge/hapi_mcp.py` subprocess driven over its stdio:

  B7a a hapi_status tools/call ANSWERS within 5 s while the eval call is still
      pending (pre-fix: its response can only arrive AFTER the eval one -> timeout);
  B7b the ordering proves concurrency: the status response is read BEFORE the
      long eval response;
  B7c notifications/cancelled{requestId} reaches the fake EXTENSION as op_cancel
      for the eval's bridge rid (pre-fix the notification was never even read);
  B7d the server survives a malformed stdin line and keeps answering.

NEVER touches production port 16319 or the real .hapi_token.
Run: python3 tests/tests_mcp_stdio.py
"""
from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import websockets

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 16401
TOKEN = "b7-stdio-test-token"
TASKS_TMP = Path(tempfile.mkdtemp()) / "tasks.json"
PASS = 0
FAIL = 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok  {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {extra}")


def start_bridge():
    # A bridge left listening on THIS throwaway port by an interrupted earlier run
    # would silently absorb the harness's connections (a stale build answering the
    # pins). Reap exactly the listener on PORT, then bind fresh.
    try:
        out = subprocess.run(["fuser", "-k", f"{PORT}/tcp"], capture_output=True, timeout=5)
        time.sleep(0.3)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass
    env = dict(os.environ)
    env.pop("HAPI_TAB_ADDRESSING", None)
    env.pop("HAPI_CLIENT", None)
    env.pop("HAPI_TASK", None)   # worker env may set HAPI_TASK -> owner skew
    # task registry repointed to a throwaway file: the repo's .hapi_tasks.json must
    # not decide which agent owns this test's tabs (or get written by the test).
    env["HAPI_TASKS_FILE"] = str(TASKS_TMP)
    return subprocess.Popen(
        [sys.executable, os.path.join(HERE, "bridge", "server.py"),
         "--bind", "127.0.0.1", "--port", str(PORT), "--token", TOKEN,
         "--log-file", f"/tmp/hapi_b7_bridge_{PORT}.log"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def wait_port(port, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            s = socket.create_connection(("127.0.0.1", port), timeout=0.3)
            s.close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


class FakeExt:
    """hello+attach; an async eval run is answered 20 s late unless op_cancel'd first
    (then a 'stopped' result answers immediately). op_cancel frames are recorded."""

    def __init__(self, url):
        self.url = url
        self.runs: list[dict] = []
        self.cancels: list[dict] = []
        self.ws = None

    async def connect(self):
        self.ws = await websockets.connect(self.url, open_timeout=5)
        await self.ws.send(json.dumps({
            "t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge",
            "version": "0.9.106", "role": "ext", "mode": "sw-socket",
            "tab_mode": "isolated", "client_id": "cid-b7", "label": "b7 fake"}))
        await self.ws.send(json.dumps({"t": "attach", "tabId": 77, "title": "b7 tab",
                                       "url": "https://x.test/", "origin": "https://x.test",
                                       "agent": "hermes"}))  # bridge default_agent (TURN_BACKEND default)
        asyncio.create_task(self._pump())

    async def _pump(self):
        try:
            async for raw in self.ws:
                m = json.loads(raw)
                if m.get("t") == "op_cancel":
                    self.cancels.append(m)
                    continue
                if m.get("t") != "run":
                    continue
                self.runs.append(m)
                args = m.get("args") or {}
                rid = m.get("id")
                if m.get("op") == "eval" and args.get("async"):
                    asyncio.create_task(self._slow_eval(rid))
                else:
                    await self.ws.send(json.dumps({"t": "result", "id": rid, "ok": True,
                                                   "data": {"from": "fake"}}))
        except Exception:
            pass

    async def _slow_eval(self, rid):
        """A long async eval: the handle only lands after 20 s — UNLESS op_cancel
        arrives first, which answers with the standard stopped result."""
        for _ in range(2000):
            await asyncio.sleep(0.01)
            if any(c.get("id") == rid for c in self.cancels):
                try:
                    await self.ws.send(json.dumps({
                        "t": "result", "id": rid, "ok": True,
                        "data": {"status": "stopped", "cancelRequested": True,
                                 "stopped": True}}))
                except Exception:
                    pass
                return
        try:
            await self.ws.send(json.dumps({"t": "result", "id": rid, "ok": True,
                                           "data": {"handle": "ev_77_b7loop",
                                                    "status": "running"}}))
        except Exception:
            pass


class McpPipe:
    """Line-framed reader for the MCP subprocess stdout (non-blocking via a queue)."""

    def __init__(self, proc):
        import queue
        import threading
        self.q: "queue.Queue[str | None]" = queue.Queue()
        self.proc = proc

        def _reader():
            for line in proc.stdout:
                self.q.put(line)
            self.q.put(None)

        threading.Thread(target=_reader, daemon=True).start()

    def send(self, msg):
        self.proc.stdin.write((json.dumps(msg) + "\n").encode())
        self.proc.stdin.flush()

    async def recv(self, timeout=5.0):
        loop = asyncio.get_event_loop()
        try:
            line = await asyncio.wait_for(loop.run_in_executor(None, self.q.get), timeout)
        except asyncio.TimeoutError:
            return None
        if line is None:
            return None
        try:
            return json.loads(line.decode())
        except (ValueError, UnicodeDecodeError):
            return {"t": "_malformed"}


async def main() -> int:
    if not wait_port((br := start_bridge()).pid and PORT):
        check("bridge boots", False)
        return 1
    url = f"ws://127.0.0.1:{PORT}"
    ext = FakeExt(url)
    try:
        await ext.connect()
    except Exception as e:
        check("fake extension connects", False, str(e))
        br.terminate()
        return 1

    env = dict(os.environ, HAPI_URL=url, HAPI_TOKEN=TOKEN)
    env.pop("HAPI_CLIENT", None)
    env.pop("HAPI_TAB_ADDRESSING", None)
    env.pop("HAPI_TASK", None)   # let hapi_mcp stamp its own 'MCP agent' owner (matches attach)
    proc = subprocess.Popen([sys.executable, os.path.join(HERE, "bridge", "hapi_mcp.py")],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=env)
    pipe = McpPipe(proc)

    pipe.send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
               "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                          "clientInfo": {"name": "b7", "version": "1"}}})
    init = await pipe.recv(10)
    check("MCP server boots and answers initialize",
          init is not None and init.get("id") == 0, init)

    # ---- start a LONG op (async eval whose handle lands 20 s late) ----
    pipe.send({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": "hapi_eval",
                          "arguments": {"tab": 77, "js": "for(;;){await sleep(1)}",
                                        "async_eval": True, "name": "b7loop"}}})
    await asyncio.sleep(1.0)   # the eval run frame is definitely in-flight at the MCP layer
    check("B7 eval run frame reached the extension (op is live)",
          any(r.get("op") == "eval" for r in ext.runs), ext.runs)

    # ---- B7a/B7b: a status call DURING the long op answers, and answers FIRST ----
    t0 = time.time()
    pipe.send({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
               "params": {"name": "hapi_status", "arguments": {}}})
    resp2 = None
    _other = []
    for _ in range(500):
        m = await pipe.recv(5.0)
        if m is None:
            break
        if m.get("id") == 2:
            resp2 = m
            break
        if m.get("id") == 1:
            # pre-fix shape: the LONG op's response is the only thing readable
            _other.append(m)
            break
    dt = time.time() - t0
    check("B7 hapi_status ANSWERS within 5 s while a 20 s op is in flight (no serialization)",
          resp2 is not None and dt < 5.0, (resp2 or _other or "none", round(dt, 2)))

    # ---- B7c: notifications/cancelled -> op_cancel to the extension for that rid ----
    eval_run = next((r for r in ext.runs if r.get("op") == "eval"), None)
    if eval_run is None:
        check("B7 notifications/cancelled routes op_cancel for the call's bridge rid",
              False, "no eval run frame was ever recorded")
    else:
        pipe.send({"jsonrpc": "2.0", "method": "notifications/cancelled",
                   "params": {"requestId": 1}})
        sent_cancel = False
        for _ in range(500):
            if ext.cancels:
                sent_cancel = True
                break
            await asyncio.sleep(0.01)
        check("B7 notifications/cancelled routes op_cancel for the call's bridge rid",
              sent_cancel and ext.cancels[0].get("id") == eval_run.get("id"),
              (ext.cancels, eval_run.get("id")))

    # ---- B7d: malformed line does not kill the server ----
    proc.stdin.write(b"{not json at all\n")
    proc.stdin.flush()
    pipe.send({"jsonrpc": "2.0", "id": 3, "method": "ping", "params": {}})
    ping = await pipe.recv(5)
    check("B7 server survives a malformed stdin line and keeps answering",
          ping is not None and ping.get("id") == 3, ping)

    # Close stdin and reap the MCP process WITHOUT blocking the event loop: a pre-fix
    # server wedged in an inline await ignores EOF and never exits (a blocking
    # proc.wait() on the loop then hangs the whole harness).
    proc.stdin.close()
    for _ in range(100):
        if proc.poll() is not None:
            break
        await asyncio.sleep(0.05)
    else:
        proc.kill()
        for _ in range(100):
            if proc.poll() is not None:
                break
            await asyncio.sleep(0.05)
    # Reap the bridge without ever parking a non-daemon thread on br.wait: a pre-fix
    # server wedged in an inline await may not notice SIGTERM (an orphaned join thread
    # then hangs interpreter exit). poll/kill, then a bounded wait.
    br.terminate()
    for _ in range(200):
        if br.poll() is not None:
            break
        await asyncio.sleep(0.05)
    else:
        br.kill()
        for _ in range(100):
            if br.poll() is not None:
                break
            await asyncio.sleep(0.05)
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    # Teardown watchdog: if the interpreter hangs AFTER main() returns (wedged executor
    # / non-daemon thread), dump all stacks so the pin run never dies silently.
    import faulthandler
    faulthandler.dump_traceback_later(25, exit=True)
    rc = asyncio.run(main())
    faulthandler.cancel_dump_traceback_later()
    print("main returned rc=", rc, flush=True)
    sys.exit(rc)
