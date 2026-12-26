#!/usr/bin/env python3
"""Self-test: fake-extension + fake-CLI against a live bridge.

Verifies, end to end, without a real browser:
  1. CLI hello accepted, welcome received
  2. bad token rejected (close 4401)
  3. extension attach/detach populates registry (visible to `list`)
  4. run -> result roundtrip (extension replies with echo op)
  5. run to unattached tab -> clear error

Usage: python3 selftest.py   (bridge must be running on 127.0.0.1:16319)
"""
from __future__ import annotations

import asyncio
import json
import sys

import websockets

# HAPI_URL env override (default: production bridge). Run against a SEPARATE
# test instance (e.g. port 16320) so the fake extension never displaces the
# real one on 16319 — the bridge allows only ONE extension at a time.
import os as _os
URL = _os.environ.get("HAPI_URL", "ws://127.0.0.1:16319")
def _load_token():
    import os
    if os.environ.get("HAPI_TOKEN"):
        return os.environ["HAPI_TOKEN"]
    try:
        with open(os.path.join(os.path.dirname(__file__), ".env")) as f:
            for line in f:
                if line.strip().startswith("HAPI_TOKEN="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception:
        pass
    return "test-token-123"

TOKEN = _load_token()

PASS = 0
FAIL = 0


def check(name: str, cond: bool, detail: str = ""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {detail}")


class FakeExtension:
    """Connects as the extension; echoes run frames as results."""

    def __init__(self):
        self.ws = None
        self.attach_events = []
        self.run_events = []

    async def connect(self):
        self.ws = await websockets.connect(URL, open_timeout=5)
        await self.ws.send(json.dumps({"t": "hello", "token": TOKEN,
                                      "name": "fake-ext", "version": "0.0.1", "role": "ext"}))
        self.pump = asyncio.create_task(self.pump_messages())

    async def pump_messages(self):
        async for raw in self.ws:
            m = json.loads(raw)
            if m.get("t") == "run":
                self.run_events.append(m)
                # echo-style result: proves the frame made the round trip
                await self.ws.send(json.dumps({
                    "t": "result", "id": m["id"], "ok": True,
                    "data": {"echo": m["op"], "tabId": m["tabId"], "args": m.get("args"),
                             "proof": "roundtrip-ok"},
                }))
            elif m.get("t") == "close":
                break

    async def attach(self, tab_id: int, url: str, title: str):
        self.attach_events.append(tab_id)
        await self.ws.send(json.dumps({"t": "attach", "tabId": tab_id, "title": title,
                                      "url": url, "origin": "https://example.com"}))

    async def detach(self, tab_id: int):
        await self.ws.send(json.dumps({"t": "detach", "tabId": tab_id}))

    async def close(self):
        try:
            await self.ws.close(1000)
        except Exception:
            pass
        try:
            await self.pump
        except Exception:
            pass


async def cli_hello_ok() -> bool:
    try:
        async with websockets.connect(URL, open_timeout=3) as ws:
            await ws.send(json.dumps({"t": "hello", "token": TOKEN, "role": "cli", "name": "t"}))
            welcome = json.loads(await asyncio.wait_for(ws.recv(), 3))
            return welcome.get("t") == "welcome"
    except Exception:
        return False


async def cli_bad_token_rejected() -> bool:
    try:
        async with websockets.connect(URL, open_timeout=3) as ws:
            await ws.send(json.dumps({"t": "hello", "token": "WRONG", "role": "cli"}))
            # expect close 4401
            try:
                await asyncio.wait_for(ws.recv(), 3)
            except websockets.ConnectionClosed as e:
                return e.rcvd and e.rcvd.code == 4401
    except websockets.ConnectionClosed as e:
        return e.rcvd and e.rcvd.code == 4401
    return False


async def main():
    ext = FakeExtension()
    await ext.connect()
    await asyncio.sleep(0.3)

    print("[1] CLI hello/welcome")
    check("welcome received", await cli_hello_ok())

    print("[2] bad token rejected (4401)")
    check("close code 4401", await cli_bad_token_rejected())

    print("[3] attach/detach registry")
    await ext.attach(42, "https://canva.com/design/abc", "My Shirt Design")
    await asyncio.sleep(0.2)

    async def cli_list():
        async with websockets.connect(URL, open_timeout=3) as ws:
            await ws.send(json.dumps({"t": "hello", "token": TOKEN, "role": "cli", "name": "t"}))
            await asyncio.wait_for(ws.recv(), 3)
            await ws.send(json.dumps({"t": "request_list"}))
            m = json.loads(await asyncio.wait_for(ws.recv(), 3))
            return m

    tabs = await cli_list()
    found = [t for t in tabs.get("tabs", []) if t["tabId"] == 42]
    check("attached tab visible to CLI", bool(found), str(tabs))
    if found:
        check("title carried through", found[0]["title"] == "My Shirt Design")
        check("url carried through", found[0]["url"] == "https://canva.com/design/abc")

    print("[4] run -> result roundtrip")
    async with websockets.connect(URL, open_timeout=3) as ws:
        await ws.send(json.dumps({"t": "hello", "token": TOKEN, "role": "cli", "name": "t"}))
        await asyncio.wait_for(ws.recv(), 3)
        await ws.send(json.dumps({"t": "run", "id": "rid-1", "tabId": 42,
                                  "op": "get_text", "args": {"max": 100}}))
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        check("result id matches", m.get("id") == "rid-1", str(m))
        check("ok flag", m.get("ok") is True)
        check("echo op", m.get("data", {}).get("echo") == "get_text", str(m))
        check("args preserved", m.get("data", {}).get("args") == {"max": 100})

    print("[5] run to unattached tab -> clear error")
    async with websockets.connect(URL, open_timeout=3) as ws:
        await ws.send(json.dumps({"t": "hello", "token": TOKEN, "role": "cli", "name": "t"}))
        await asyncio.wait_for(ws.recv(), 3)
        await ws.send(json.dumps({"t": "run", "id": "rid-2", "tabId": 999, "op": "click",
                                  "args": {"selector": "#x"}}))
        m = json.loads(await asyncio.wait_for(ws.recv(), 5))
        check("rejected", m.get("ok") is False, str(m))
        check("message names the tab", "999" in m.get("error", ""))

    print("[6] detach removes from registry")
    await ext.detach(42)
    await asyncio.sleep(0.2)
    tabs = await cli_list()
    check("tab gone after detach", all(t["tabId"] != 42 for t in tabs.get("tabs", [])), str(tabs))

    await ext.close()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
