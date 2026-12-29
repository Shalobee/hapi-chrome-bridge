#!/usr/bin/env python3
"""tests_m1_records.py — M1a: ExtClient record skeleton + N=1 compat properties.

Multi-browser refactor (ARCHITECTURE_MULTIBROWSER.md "Core model" + "Socket rules"):
per-browser state moves into ExtClient records keyed by client_id (or "__legacy__"),
OUTLIVING their sockets, while the old Bridge attrs (ext_ws w/ setter, ext_client, tabs,
tab_leases, tab_mode, gate_state, active_tab, pending_done, panel_ws, _reconcile_task)
become properties delegating to the PRIMARY record. ZERO behavior change intended at
N=1 — the refusal/replacement decision logic is untouched.

Harness copied from tests_multi_ext.py (FakeWS + connect_ext pattern).
Run: python3 tests_m1_records.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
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

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is END:
            raise StopAsyncIteration
        return item

    async def feed(self, frame):
        await self.inbox.put(json.dumps(frame))

    def raw_frames(self):
        # re-read exactly what the bridge put on THIS socket, as raw JSON text
        return [json.dumps(f) for f in self.sent]


def hello_ext(client_id=None, label=None, version="0.9.89"):
    f = {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": version,
         "role": "ext", "mode": "sw-socket", "tab_mode": "isolated"}
    if client_id is not None:
        f["client_id"] = client_id
    if label is not None:
        f["label"] = label
    return f


def attach(tab_id):
    return {"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": "https://x.test/",
            "origin": "https://x.test", "agent": ""}


async def connect_ext(br, ws, cid="aaa", label="Work profile"):
    """Feed an ext hello and wait for the bridge to accept it (no welcome frame on ext)."""
    br_task = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(cid, label))
    for _ in range(200):
        if br.ext_ws is ws or ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return br_task


async def wait_ext_gone(br, timeout=2.0):
    for _ in range(int(timeout * 100)):
        if br.ext_ws is None:
            return True
        await asyncio.sleep(0.01)
    return False


async def main():
    tmp = Path(tempfile.mkdtemp())

    # ---- T1: keyed record created on hello with a client_id ----
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev1.log")
    a = FakeWS("work")
    t_a = await connect_ext(br, a, "abc123", "Work profile")
    check("record keyed by client_id exists in bridge.ext_clients",
          "abc123" in getattr(br, "ext_clients", {}), f"{sorted(getattr(br, 'ext_clients', {}))}")
    rec = getattr(br, "ext_clients", {}).get("abc123")
    check("_ext_by_ws maps the live socket to that record (O(1) sender lookup)",
          rec is not None and getattr(br, "_ext_by_ws", {}).get(a) is rec,
          f"{getattr(br, '_ext_by_ws', None)}")
    check("compat property: bridge.ext_ws is the live socket", br.ext_ws is a)
    check("compat property: bridge.ext_client carries the client_id",
          br.ext_client.get("id") == "abc123", f"{br.ext_client}")
    check("record holds the tabs dict the attach frames land in",
          (await _feed_attach(br, a, 101)) and rec is not None and 101 in rec.tabs,
          f"{rec.tabs if rec else None}")
    check("compat bridge.tabs IS the record's tabs dict (mutation-visible identity)",
          101 in br.tabs and br.tabs is rec.tabs)
    check("record tracks socket liveness timestamps",
          rec is not None and getattr(rec, "connected_at", None) is not None
          and getattr(rec, "last_seen", None) is not None)

    # ---- T2: legacy hello (no client_id) keys the "__legacy__" record ----
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev2.log")
    lg = FakeWS("legacy")
    t_lg = await connect_ext(br2, lg, cid=None, label=None)
    check("legacy hello (no client_id) creates the __legacy__ record",
          "__legacy__" in getattr(br2, "ext_clients", {}), f"{sorted(getattr(br2, 'ext_clients', {}))}")
    check("legacy socket resolves through _ext_by_ws to that record",
          getattr(br2, "_ext_by_ws", {}).get(lg) is getattr(br2, "ext_clients", {}).get("__legacy__"))
    check("legacy compat ext_client id stays empty (v0.9.89 semantics unchanged)",
          br2.ext_client.get("id") == "", f"{br2.ext_client}")

    # ---- T3: compat property round-trip (tests_chat_relay T8 pattern: direct assign) ----
    fake2 = FakeWS("fake2")
    br.ext_ws = fake2
    check("bridge.ext_ws setter round-trips (chat_relay assigns it directly)",
          br.ext_ws is fake2)
    check("the setter moved the PRIMARY record's ws", rec.ws is fake2, f"rec.ws={rec.ws.name if getattr(rec, 'ws', None) else None}")
    check("the setter re-registered _ext_by_ws for the new socket",
          br._ext_by_ws.get(fake2) is rec)

    # ---- T4: disconnect keeps the RECORD and its tabs; only the socket clears ----
    br3 = S.Bridge(token=TOKEN, log_path=tmp / "ev3.log")
    d = FakeWS("holder")
    t_d = await connect_ext(br3, d, "keep9", "Holder")
    await _feed_attach(br3, d, 301)
    await d.feed(attach(302))
    for _ in range(100):
        if 302 in br3.tabs:
            break
        await asyncio.sleep(0.01)
    drec = br3.ext_clients["keep9"]
    await d.close()
    await asyncio.wait_for(t_d, timeout=5)
    check("disconnect clears the record's ws", drec.ws is None, f"{drec.ws}")
    check("the socket is dropped from _ext_by_ws", d not in br3._ext_by_ws)
    check("RECORD SURVIVES the socket blink (outlives its socket)",
          "keep9" in br3.ext_clients and br3.ext_clients["keep9"] is drec)
    check("tabs survive the socket blink (2026-10-27 never-clear rule)",
          sorted(br3.tabs) == [301, 302] and sorted(drec.tabs) == [301, 302],
          f"compat={sorted(br3.tabs)} rec={sorted(drec.tabs)}")
    check("record records disconnected_at", getattr(drec, "disconnected_at", None) is not None)
    check("compat ext_ws is None-safe while disconnected", br3.ext_ws is None)
    check("compat ext_client reports no holder while disconnected",
          br3.ext_client.get("id") == "", f"{br3.ext_client}")

    # ---- T5: forwarded run frame content stays byte-identical ----
    br4 = S.Bridge(token=TOKEN, log_path=tmp / "ev5.log")
    e = FakeWS("run-target")
    t_e = await connect_ext(br4, e, "run9", "Runner")
    await _feed_attach(br4, e, 401)
    cli = FakeWS("cli")
    t_cli = asyncio.create_task(br4.handler(cli))
    await cli.feed({"t": "hello", "token": TOKEN, "name": "cli", "role": "cli"})
    run_frame = {"t": "run", "id": "rid-1", "tabId": 401, "op": "get_text",
                 "args": {"max": 100}}   # no owner = manual op (never agent-isolation-blocked)
    await cli.feed(run_frame)
    fwd = None
    for _ in range(200):
        fwd = next((f for f in e.sent if f.get("t") == "run"), None)
        if fwd:
            break
        await asyncio.sleep(0.01)
    expected = {**run_frame, "id": "rid-1"}
    check("run frame forwarded to the extension is byte-identical (no extra fields)",
          fwd == expected, f"got={fwd}")
    # drive the record through the SAME socket as a second hello generation would:
    # sender-record routing must still land on the keyed record
    check("sender record for run dispatch resolved via _ext_by_ws",
          br4._ext_by_ws.get(e) is br4.ext_clients["run9"])
    await cli.close()
    await e.close()
    t_cli.cancel()
    t_e.cancel()

    for t in (t_a, t_lg, t_d):
        t.cancel()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


async def _feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    for _ in range(100):
        if tab_id in br.tabs:
            return True
        await asyncio.sleep(0.01)
    return False


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
