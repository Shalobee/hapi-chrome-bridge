#!/usr/bin/env python3
"""v0.9.117 panel life-support: multi-panel coexistence + per-session chat fan-out.

Bug class (external review + LIVE 2026-12-31): every display frame (chat_status/
chat_reply/chat_state) rode _ext_send -> the PRIMARY record's SW socket, so a panel
in any other browser was blind (the user's kaomojis vanished from his second browser's
panel), and the single global panel_ws slot meant two open panels EVICTED each
other every reconnect (~1s war, close 4000).

Fixes under test:
  T1  two panel sockets coexist (no 4000 eviction); latest becomes the legacy
      primary slot (single-panel consumers keep working)
  T2  chat_status + chat_state frames reach the NON-primary browser's ext socket too
      (each SW relays to its own panel -> every panel sees every session; the panel
      filters by its current task client-side)
  T3  the authoritative done frame (chat_reply done + full) fans out as well
  T4  panel socket cleanup on disconnect (no zombie in the set)

ALL of T1-T3 FAIL against the pre-fix server (single-slot eviction + primary-only
fan-out). Run: python3 tests/tests_panel_fanout.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time
from pathlib import Path

os.environ["HAPI_MAX_BROWSERS"] = "2"   # two live browsers: the exact fleet shape that broke

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import server as S  # noqa: E402

HERE = Path(__file__).parent.parent
TOKEN = "test-token"

sys.path.insert(0, str(HERE / "tests"))
import tests_chat_relay as CR  # noqa: E402  reuse the proven fake-backend harness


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
        await self.inbox.put(CR.END)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is CR.END:
            raise StopAsyncIteration
        return item


async def hello(br, ws, frame):
    t = asyncio.create_task(br.handler(ws))
    await ws.inbox.put(json.dumps(frame))
    return t


def ext_hello(cid, label):
    return {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": "0.9.117",
            "role": "ext", "mode": "sw-socket", "tab_mode": "isolated",
            "client_id": cid, "label": label}


async def wait_until(pred, timeout=6.0, what="condition"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if pred():
            return
        await asyncio.sleep(0.02)
    raise AssertionError(f"timeout waiting for {what}")


FAILS = 0


def check(name, ok, extra=""):
    global FAILS
    if ok:
        print(f"  ok {name}")
    else:
        FAILS += 1
        print(f"FAIL {name} {extra}")


async def main():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        br = CR.make_bridge(tmp)   # fake hermes + isolated state.db + tasks.json (proven harness)

        # two browsers (browser A connects first -> primary)
        extA, extB = FakeWS("extA"), FakeWS("extB")
        await hello(br, extA, ext_hello("aaa", "Browser A"))
        await wait_until(lambda: extA.closed is None and len(br._ext_by_ws) == 1, what="extA hello")
        await hello(br, extB, ext_hello("bbb", "Browser B"))
        await wait_until(lambda: extB.closed is None and len(br._ext_by_ws) == 2, what="extB hello (4402?")

        # T1: two panels coexist
        p1, p2 = FakeWS("panel1"), FakeWS("panel2")
        await hello(br, p1, {"t": "hello", "token": TOKEN, "role": "panel", "name": "p1"})
        await wait_until(lambda: br.panel_ws is p1, what="p1 registered")
        await hello(br, p2, {"t": "hello", "token": TOKEN, "role": "panel", "name": "p2"})
        await wait_until(lambda: br.panel_ws is p2, what="p2 registered as latest")
        check("T1 panel1 SURVIVES panel2 connecting (no 4000 eviction war)",
              p1.closed is None, f"p1.closed={p1.closed}")
        check("T1 latest panel owns the legacy primary slot", br.panel_ws is p2)

        # T2/T3: chat from panel2 (Browser B's panel) -> frames must reach BOTH
        # browsers' ext sockets, not just the primary (A).
        await p2.inbox.put(json.dumps({"t": "chat", "text": "hello fanout", "session": ""}))
        await wait_until(lambda: any(f.get("t") == "chat_state" and f.get("running") for f in extA.sent),
                         what="chat_state running on extA")
        gotA_status = any(f.get("t") == "chat_status" for f in extA.sent)
        gotB_status = any(f.get("t") == "chat_status" for f in extB.sent)
        gotB_state = any(f.get("t") == "chat_state" and f.get("running") for f in extB.sent)
        check("T2 chat_status reaches the PRIMARY browser socket (regression pin)", gotA_status)
        check("T2 chat_status reaches the NON-primary browser socket (was: blind panel)", gotB_status)
        check("T2 chat_state reaches the NON-primary browser socket", gotB_state)

        await wait_until(lambda: any(f.get("t") == "chat_reply" and f.get("done") for f in extA.sent),
                         timeout=15, what="done frame on extA")
        doneB = [f for f in extB.sent if f.get("t") == "chat_reply" and f.get("done")]
        check("T3 authoritative done frame fans out to the non-primary browser too",
              bool(doneB) and doneB[0].get("full"), f"got={[f.get('t') for f in extB.sent]}")

        # T4: panel disconnect cleanup — p2 close must not resurrect a zombie slot ref
        await p2.inbox.put(json.dumps({"t": "ping"}))  # keep-alive shape
        await p2.close()
        await wait_until(lambda: br.panel_ws is not p2, what="panel_ws released on close")
        check("T4 panel_ws released on disconnect", br.panel_ws is not p2)
        # p1 must STILL be alive after p2's departure (no collateral close)
        check("T4 surviving panel untouched", p1.closed is None, f"{p1.closed}")

    print(f"\n{'FAILS: ' + str(FAILS) if FAILS else 'ALL PANEL FAN-OUT CHECKS PASSED'}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
