#!/usr/bin/env python3
"""tests_m0_inflight.py — v0.9.92 M0: in-flight ops survive an extension reconnect, and every
MCP tool schema carries a duplicate-free `required` list.

Two pre-existing bugs closed here (both verified in the code before fixing):

1. LATE-RESULT MISROUTE (single-browser, real): the SW queues results in swQueue while the WS is
   down and flushes them right after the reconnect hello. The bridge used to run
   `cli_ws_by_rid.clear()` on every ext hello, so those late results hit the fallback
   `or self.cli_ws` — the MOST RECENTLY registered CLI — and were delivered to a caller that never
   asked. Fix: rids survive the reconnect, get an orphan stamp, and a late result still routes to
   the CLI that SENT the op. Anything that never recovers within HAPI_OP_GRACE_S gets an explicit
   {code:"browser_disconnected"} instead of the CLI's silent 120s timeout.

2. MCP SCHEMA POISON: _tab_req's default req_extra=("tab",) emitted required=["tab","tab"].
   Strict MCP clients reject the tool outright ("required must NOT have duplicate items") — 12
   hapi_* tools silently vanished from Codex-style harnesses.

T1/T2/T5 fail against pre-0.9.92 code (T1: the LATE result lands on CLI2; T2/T5: no
rid_orphan_at/_sweep_orphaned_rids exist). T6 fails against pre-0.9.92 hapi_mcp (12 duplicates).

Run: python3 tests_m0_inflight.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys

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

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is END:
            raise StopAsyncIteration
        return item

    async def feed(self, frame):
        await self.inbox.put(json.dumps(frame))

    def die(self):  # socket death without a close frame (SW eviction)
        self.inbox.put_nowait(END)


def hello_ext(cid="aaa", label="Work profile"):
    return {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": "0.9.92",
            "role": "ext", "mode": "sw-socket", "tab_mode": "isolated",
            "client_id": cid, "label": label}


def hello_cli(name="hapi-cli"):
    return {"t": "hello", "token": TOKEN, "name": name, "role": "cli"}


async def settle(n=60):
    for _ in range(n):
        await asyncio.sleep(0.01)


async def connect_ext(br, ws, **kw):
    t = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(**kw))
    for _ in range(200):
        if br.ext_ws is ws:
            break
        await asyncio.sleep(0.01)
    return t


async def connect_cli(br, ws):
    t = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_cli())
    for _ in range(200):
        if ws in br.cli_sockets:
            break
        await asyncio.sleep(0.01)
    return t


async def main():
    tmp = os.path.join(os.environ.get("TMPDIR", "/tmp"), "hapi-m0-clients.json")
    if os.path.exists(tmp):
        os.remove(tmp)
    os.environ["HAPI_CLIENTS_FILE"] = tmp
    br = S.Bridge(token=TOKEN, log_path=None)
    br.ext_op_grace = 0.05  # test-visible grace

    # ---- T1: late result after reconnect routes to the ORIGINATING CLI, not the newest ----
    ext1 = FakeWS("ext1"); cli1 = FakeWS("cli1"); cli2 = FakeWS("cli2")
    await connect_ext(br, ext1)
    await connect_cli(br, cli1)
    await cli1.feed({"t": "run", "id": "r1", "op": "notify", "tabId": None, "args": {"text": "hi"}})
    await settle()
    check("T1 op forwarded to the extension", any(f.get("t") == "run" and f.get("id") == "r1" for f in ext1.sent))
    ext1.die()
    await settle()
    await connect_cli(br, cli2)          # a newer CLI registers — the old fallback target
    ext2 = FakeWS("ext2")
    await connect_ext(br, ext2)          # reconnect hello: pre-M0 this CLEARED the rid map
    await ext2.feed({"t": "result", "id": "r1", "ok": True, "data": "late-from-swQueue"})
    await settle()
    got1 = [f for f in cli1.sent if f.get("t") == "result" and f.get("id") == "r1"]
    got2 = [f for f in cli2.sent if f.get("t") == "result" and f.get("id") == "r1"]
    check("T1 late result reaches the CLI that ASKED", got1 and got1[0].get("data") == "late-from-swQueue", got1)
    check("T1 the newest CLI is NOT poisoned by the late result", not got2, got2)

    # ---- T2: an op that never recovers gets an explicit browser_disconnected ----
    br2 = S.Bridge(token=TOKEN, log_path=None)
    br2.ext_op_grace = 0.05
    e1 = FakeWS("extA"); cA = FakeWS("cliA")
    await connect_ext(br2, e1)
    await connect_cli(br2, cA)
    await cA.feed({"t": "run", "id": "r2", "op": "notify", "tabId": None, "args": {"text": "x"}})
    await settle()
    e1.die()
    await settle()
    check("T2 ext disconnect ORPHAN-MARKS the in-flight rid", "r2" in br2.rid_orphan_at, list(br2.rid_orphan_at))
    await asyncio.sleep(0.08)
    await br2._sweep_orphaned_rids()
    await settle()
    res = [f for f in cA.sent if f.get("t") == "result" and f.get("id") == "r2"]
    check("T2 orphaned op resolved with browser_disconnected",
          res and res[0].get("ok") is False and res[0].get("code") == "browser_disconnected", res)
    check("T2 bookkeeping cleaned after the sweep",
          "r2" not in br2.cli_ws_by_rid and "r2" not in br2.rid_orphan_at)

    # ---- T3: healthy flow untouched — answered rids never orphan ----
    br3 = S.Bridge(token=TOKEN, log_path=None)
    e3 = FakeWS("extC"); c3 = FakeWS("cliC")
    await connect_ext(br3, e3)
    await connect_cli(br3, c3)
    await c3.feed({"t": "run", "id": "r3", "op": "notify", "tabId": None, "args": {"text": "x"}})
    await settle()
    await e3.feed({"t": "result", "id": "r3", "ok": True, "data": "fine"})
    await settle()
    await br3._sweep_orphaned_rids()
    await settle()
    ok3 = [f for f in c3.sent if f.get("id") == "r3" and f.get("ok") is True]
    bad3 = [f for f in c3.sent if f.get("id") == "r3" and f.get("code") == "browser_disconnected"]
    check("T3 answered op routes normally", bool(ok3), c3.sent)
    check("T3 answered op is never orphaned later", not bad3 and not br3.rid_orphan_at, br3.rid_orphan_at)
    # unanswered-yet-live op must NOT be swept either (no orphan stamp while ext is healthy)
    await c3.feed({"t": "run", "id": "r4", "op": "notify", "tabId": None, "args": {"text": "x"}})
    await settle()
    await br3._sweep_orphaned_rids()
    await settle()
    check("T3 live in-flight op is NOT swept (only disconnects orphan)",
          "r4" in br3.cli_ws_by_rid and "r4" not in br3.rid_orphan_at)

    # ---- T4: close-reason byte cap helper (RFC 6455: 123 bytes of VALID utf-8) ----
    long_reason = "🧵" * 100 + " tail"
    capped = S._close_reason(long_reason)
    check("T4 _close_reason caps at 123 bytes", len(capped.encode("utf-8")) <= 123, len(capped.encode()))
    check("T4 cap never splits a codepoint", capped.encode("utf-8").decode("utf-8") == capped)

    # ---- T5: every MCP tool schema has a duplicate-free required list ----
    import hapi_mcp as M
    dupes = [name for name, spec in M.TOOL_SPECS.items()
             if isinstance(spec[1], dict)
             and len(spec[1].get("required", [])) != len(set(spec[1].get("required", [])))]
    check("T5 no MCP tool has duplicate required entries", not dupes, dupes)
    check("T5 hapi_get_text required == ['tab']",
          M.TOOL_SPECS["hapi_get_text"][1]["required"] == ["tab"],
          M.TOOL_SPECS["hapi_get_text"][1]["required"])
    n_with_tab_default = sum(1 for name, spec in M.TOOL_SPECS.items()
                             if isinstance(spec[1], dict) and spec[1].get("required") == ["tab"])
    check("T5 the previously-poisoned default tools are restored",
          n_with_tab_default >= 8, n_with_tab_default)

    print(f"\n{PASS} passed, {FAIL} failed")
    return FAIL


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
