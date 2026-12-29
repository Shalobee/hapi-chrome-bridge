#!/usr/bin/env python3
"""tests_m2_primary.py — sticky primary (bridge): the legacy compat pointer must NOT be
stolen by a second browser's hello, and must re-home immediately when the primary's socket
dies. Born from the first real two-browser deployment (2026-12-05): the 5080 box's hello
made _primary_key follow the NEWEST hello, so `hapi list`/legacy tab_count showed the fresh
browser's EMPTY registry and every legacy single-browser view went blind to the 7-tab
production browser.

Rule (replaces the M1a "most recent hello wins" note):
  - hello sets primary ONLY when there is no primary, or the primary's record is
    disconnected (ws None), or the hello IS the primary record (reconnect — same key).
  - the primary record's socket dying re-homes primary to any CONNECTED record
    immediately (not at GC time); with no other connected record, primary stays put
    (the N==1 never-clear guarantee is untouched).
  - N==1 behavior stays byte-identical — that is the acceptance bar.

Harness copied from tests_m1_perrecord.py. Run: python3 tests_m2_primary.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import server as S  # noqa: E402

TOKEN = "test-token"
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


class _End:
    pass


END = _End()


class FakeWS:
    def __init__(self, name="ws"):
        self.name = name
        self.remote_address = ("127.0.0.1", 9999)
        self.sent: list[dict] = []
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.closed: tuple | None = None

    async def recv(self):
        return await self.inbox.get()

    async def send(self, data):
        self.sent.append(json.loads(data))

    async def close(self, code=1000, reason=""):
        if self.closed is None:
            self.closed = (code, str(reason))
        await self.inbox.put(END)

    def die(self):
        self.inbox.put_nowait(END)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is END:
            raise StopAsyncIteration
        return item

    async def feed(self, frame):
        await self.inbox.put(json.dumps(frame))


def hello_ext(cid="aaa", label="Work profile", version="0.9.96"):
    f = {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": version,
         "role": "ext", "mode": "sw-socket", "tab_mode": "isolated"}
    if cid is not None:
        f["client_id"] = cid
    if label is not None:
        f["label"] = label
    return f


def attach(tab_id):
    return {"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": "https://x.test/",
            "origin": "https://x.test", "agent": ""}


async def settle(n=60):
    for _ in range(n):
        await asyncio.sleep(0.01)


async def connect_ext(br, ws, **kw):
    t = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(**kw))
    for _ in range(200):
        if br.ext_ws is ws or ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return t


async def feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    await ws.feed({"t": "announce_done", "count": 1})
    await settle()


async def main():
    tmp = Path(tempfile.mkdtemp(prefix="m2primary"))
    os.environ["HAPI_TOKEN"] = TOKEN
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")
    os.environ["HAPI_MAX_BROWSERS"] = "2"
    os.environ["HAPI_TAB_ADDRESSING"] = "lenient"   # production deployment config

    # ===== T1: second browser's hello must NOT steal the legacy compat pointer =====
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev1.log")
    a = FakeWS("forge")
    ta = await connect_ext(br, a, cid="cid-a", label="Hapi Forge")
    await feed_attach(br, a, 101)
    b = FakeWS("5080")
    tb = await connect_ext(br, b, cid="cid-b", label="5080")
    await settle()
    check("T1 primary stays with the FIRST connected browser after a second hello",
          br._primary_key == "cid-a", f"primary={br._primary_key}")
    check("T1 legacy tabs property still shows browser A's registry",
          101 in br.tabs, dict(br.tabs))
    check("T1 legacy ext_ws property still points at A",
          br.ext_ws is a, repr(br.ext_ws))
    check("T1 B still has its own live record (nothing else lost)",
          br.ext_clients["cid-b"].ws is b)

    # ===== T2: CLI request_list (`hapi list`) must see A's tabs; at N>=2 merge both =====
    cli = FakeWS("cli")
    tcli = asyncio.create_task(br.handler(cli))
    await cli.feed({"t": "hello", "token": TOKEN, "name": "hapi-cli", "role": "cli"})
    await settle()
    await cli.feed({"t": "request_list"})
    await settle()
    tabs = next((f.get("tabs") for f in cli.sent if f.get("t") == "tabs"), None)
    check("T2 hapi list (N=2) sees browser A's attached tab",
          bool(tabs) and any(t.get("tabId") == 101 for t in tabs), tabs)
    check("T2 N=2 entries carry the client stamp for client-scoped refs",
          bool(tabs) and all("client" in t for t in tabs)
          and any(t["client"]["slug"] == "hapi-forge" for t in tabs), tabs)
    # B attaches its own tab -> merged list shows BOTH registries, each stamped.
    await feed_attach(br, b, 202)
    cli.sent.clear()
    await cli.feed({"t": "request_list"})
    await settle()
    tabs = next((f.get("tabs") for f in cli.sent if f.get("t") == "tabs"), None)
    check("T2 merged list shows BOTH browsers' tabs with correct client slugs",
          bool(tabs) and any(t.get("tabId") == 101 and t["client"]["slug"] == "hapi-forge" for t in tabs)
          and any(t.get("tabId") == 202 and t["client"]["slug"] == "5080" for t in tabs), tabs)

    # ===== T3: primary's socket dies -> immediate re-home to the CONNECTED record =====
    a.die()
    await settle(120)
    check("T3 primary re-homes to B the instant A's socket dies",
          br._primary_key == "cid-b", f"primary={br._primary_key}")
    check("T3 legacy ext_ws follows B", br.ext_ws is b, repr(br.ext_ws))

    # ===== T4: re-home is sticky — an ex-primary's reconnect does NOT reclaim it =====
    a2 = FakeWS("forge2")
    ta2 = await connect_ext(br, a2, cid="cid-a", label="Hapi Forge")
    await settle()
    check("T4 reconnect of a NON-primary record does not steal primary",
          br._primary_key == "cid-b", f"primary={br._primary_key}")
    await b.close()
    await settle(120)
    check("T4 primary B dying re-homes immediately to live A",
          br._primary_key == "cid-a", f"primary={br._primary_key}")
    b2 = FakeWS("5080b")
    tb2 = await connect_ext(br, b2, cid="cid-b", label="5080")
    await settle()
    check("T4 ex-primary reconnect while the inheritor is alive does NOT reclaim primary",
          br._primary_key == "cid-a", f"primary={br._primary_key}")

    # ===== T5: N==1 regression — single browser reconnect behaves exactly as before =====
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev2.log")
    x1 = FakeWS("x1")
    tx = await connect_ext(br2, x1, cid="cid-x", label="Solo")
    await feed_attach(br2, x1, 201)
    check("T5 N==1: primary = the only record", br2._primary_key == "cid-x")
    x1.die()
    await settle(120)
    check("T5 N==1: primary NEVER clears on the lone disconnect (never-clear rule)",
          br2._primary_key == "cid-x", f"primary={br2._primary_key}")
    x2 = FakeWS("x2")
    tx2 = await connect_ext(br2, x2, cid="cid-x", label="Solo")
    await settle()
    check("T5 N==1: SW-restart reconnect restores ext_ws to the same record",
          br2.ext_ws is x2 and br2._primary_key == "cid-x")
    check("T5 N==1: tabs survived the blink", 201 in br2.tabs, dict(br2.tabs))

    for t in (ta, tb, tcli, ta2, tb2, tx, tx2):
        if not t.done():
            t.cancel()
    print(f"\ntests_m2_primary: {PASS} passed, {FAIL} failed")
    return FAIL


sys.exit(asyncio.run(main()))
