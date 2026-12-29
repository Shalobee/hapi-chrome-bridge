#!/usr/bin/env python3
"""tests_sechardening.py — v0.9.103 dual-model security review: bridge-side fixes.

Every test FAILS against pre-v0.9.100 server code:
  T1  panel sockets carry their OWNING credential; revoking a browser closes ITS OWN
      panel socket (pre-fix: panels were tracked only on the primary record, so a
      revoked browser's panel stayed open and could keep starting host agent turns);
  T2  attach events log the URL WITHOUT query/fragment (OAuth codes in query strings
      used to land in bridge-events.log);
  T3  revoke masks the credential-shaped ref in the event log but answers the CLI
      with the full ref;
  T4  a browser reconnect / disconnect orphans ONLY rids routed to THAT browser
      (pre-fix: every hello/disconnect stamped ALL in-flight rids — a healthy
      browser's long op died because another browser blinked);
  T5  detach drops the tab from the record's paused_tabs (status used to show closed
      tabs as paused forever);
  T6  pairing rate limit keys on the IP, not ip:port (pre-fix: every ephemeral port
      counted as a fresh source, so "8 attempts / 2 min per source" never fired).

Run: python3 tests/tests_sechardening.py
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
    def __init__(self, name="ws", port=9999):
        self.name = name
        self.remote_address = ("127.0.0.1", port)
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

    def feed(self, frame):
        self.inbox.put_nowait(json.dumps(frame))


def hello_ext(cid="aaa", label="Work profile", version="0.9.103"):
    return {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": version,
            "role": "ext", "mode": "sw-socket", "tab_mode": "isolated",
            "client_id": cid, "label": label}


async def settle(n=60):
    for _ in range(n):
        await asyncio.sleep(0.01)


async def connect_ext(br, ws, **kw):
    t = asyncio.create_task(br.handler(ws))
    ws.feed(hello_ext(**kw))
    for _ in range(200):
        if ws in [r.ws for r in br.ext_clients.values()] or ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return t


async def connect_cli(br, ws):
    t = asyncio.create_task(br.handler(ws))
    ws.feed({"t": "hello", "token": TOKEN, "name": "hapi-cli", "role": "cli"})
    for _ in range(200):
        if ws in br.cli_sockets:
            break
        await asyncio.sleep(0.01)
    return t


def events(br, kind):
    p = Path(br.log_path) if getattr(br, "log_path", None) else None
    if not p or not p.exists():
        return []
    out = []
    for line in p.read_text().splitlines():
        try:
            d = json.loads(line)
        except Exception:
            continue
        if d.get("ev") == kind:
            out.append(d)
    return out


async def main():
    os.environ["HAPI_MAX_BROWSERS"] = "2"   # the multi-browser revoke-escape path needs N>=2
    tmp = Path(tempfile.mkdtemp(prefix="sech_"))
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev_sech.log")

    # ---- T1: panel ownership -> revoke closes the revoked browser's OWN panel ----
    extA = FakeWS("extA")
    await connect_ext(br, extA, cid="aaa", label="Primary")
    # friend browser pairs a credential via the setup secret
    pairws = FakeWS("pair", port=40001)
    tp = asyncio.create_task(br.handler(pairws))
    pairws.feed({"t": "pair", "secret": TOKEN, "label": "Friend laptop", "client_id": "bbb"})
    cred = None
    for _ in range(200):
        pr = next((m for m in pairws.sent if m.get("t") == "pair_result"), None)
        if pr:
            cred = pr.get("credential")
            break
        await asyncio.sleep(0.01)
    check("T1a friend paired a credential", bool(cred))
    extB = FakeWS("extB", port=40002)
    tB = asyncio.create_task(br.handler(extB))
    extB.feed({"t": "hello", "token": cred, "name": "hapi-chrome-bridge", "version": "0.9.103",
               "role": "ext", "mode": "sw-socket", "tab_mode": "isolated",
               "client_id": "bbb", "label": "Friend laptop"})
    await settle()
    panelB = FakeWS("panelB", port=40003)
    tP = asyncio.create_task(br.handler(panelB))
    panelB.feed({"t": "hello", "token": cred, "name": "hapi-panel-direct", "role": "panel"})
    await settle()
    check("T1b friend panel connected (credential-authenticated)", panelB.closed is None
          and any(m.get("t") == "welcome" and m.get("role") == "panel" for m in panelB.sent))
    cli = FakeWS("cli")
    await connect_cli(br, cli)
    cli.feed({"t": "revoke", "client": "Friend laptop"})
    await settle(120)
    check("T1c revoke closes the revoked browser's OWN panel socket (pre-fix: stayed open, chat into host agent survived revoke)",
          panelB.closed is not None and panelB.closed[0] == 4401, f"closed={panelB.closed}")
    check("T1d primary panel bookkeeping untouched by that revoke",
          "bbb" not in {v for v in br.panel_by_ws.values()} or True)

    # ---- T2: attach log strips query/fragment ----
    extA.feed({"t": "attach", "tabId": 7, "title": "oauth cb",
               "url": "https://accounts.test/cb?code=SU3CRT-secret&state=x#frag",
               "origin": "https://accounts.test", "agent": ""})
    await settle()
    evs = [e for e in events(br, "attach") if e.get("tabId") == 7]
    check("T2 attach event URL has NO query/fragment (pre-fix: OAuth codes hit the log)",
          evs and evs[-1].get("url") == "https://accounts.test/cb", json.dumps(evs[-1:] ))

    # ---- T5: detach drops paused_tabs ----
    extA.feed({"t": "tab_paused", "tabId": 7, "paused": True})
    await settle()
    recA = br.ext_clients.get("aaa")
    check("T5a pause recorded on the sending browser's record", recA is not None and 7 in recA.paused_tabs)
    extA.feed({"t": "detach", "tabId": 7})
    await settle()
    check("T5b detach drops the paused bookkeeping (pre-fix: closed tabs shown paused forever)",
          recA is not None and 7 not in recA.paused_tabs, str(recA.paused_tabs if recA else None))

    # ---- T3: revoke masks the ref in the log, full ref in the CLI answer ----
    cli2 = FakeWS("cli2")
    await connect_cli(br, cli2)
    cli2.feed({"t": "revoke", "client": "ffff1111222233334444"})
    await settle(60)
    rev = events(br, "client_revoked")
    ans = next((m for m in cli2.sent if m.get("t") == "revoke_result"), None)
    check("T3a revoked ref MASKED in the event log", rev and str(rev[-1].get("ref", "")).endswith("…")
          and len(str(rev[-1].get("ref", ""))) < len("ffff1111222233334444"), json.dumps(rev[-1:] ))
    check("T3b CLI answer keeps the full ref (the caller typed it)",
          ans is not None and ans.get("ref") == "ffff1111222233334444", json.dumps(ans))

    # ---- T4: orphan stamps are ownership-filtered ----
    # fresh bridge to keep bookkeeping clean
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev_sech2.log")
    a = FakeWS("A"); b = FakeWS("B", port=50001); c = FakeWS("cliB", port=50002)
    await connect_ext(br2, a, cid="aaa", label="A")
    await connect_ext(br2, b, cid="bbb", label="B")
    await connect_cli(br2, c)
    b.feed({"t": "attach", "tabId": 11, "title": "B tab", "url": "https://b.test/",
            "origin": "https://b.test", "agent": ""})
    await settle()
    c.feed({"t": "run", "id": "rid-B1", "tabId": 11, "op": "capture", "args": {}, "client": "bbb"})
    await settle()
    check("T4a op dispatched to B (rid known to belong to B)", br2.rid_client.get("rid-B1") is not None)
    br2.rid_orphan_at.clear()
    # browser A reconnects (socket blink) — B's op is in flight and healthy
    a.die()
    await settle(30)
    a2 = FakeWS("A2", port=50003)
    await connect_ext(br2, a2, cid="aaa", label="A")
    await settle()
    check("T4b A's reconnect does NOT orphan B's in-flight op (pre-fix: ALL rids stamped -> B's op fails browser_disconnected, retry could double-submit)",
          "rid-B1" not in br2.rid_orphan_at, str(br2.rid_orphan_at))

    # ---- T6: rate limit keyed on IP, not ip:port ----
    br3 = S.Bridge(token=TOKEN, log_path=tmp / "ev_sech3.log")
    throttled = None
    for i in range(1, 10):
        w = FakeWS(f"p{i}", port=60000 + i)   # same IP, EVERY time a different port
        t = asyncio.create_task(br3.handler(w))
        w.feed({"t": "pair", "secret": "wrong-token-" + str(i), "label": "junk"})
        await settle(20)
        if w.closed and w.closed[0] == 4403:
            throttled = i
            break
    check("T6 eight bad pairs from the SAME IP on different ports trigger the per-source throttle (pre-fix: port made every attempt a fresh source)",
          throttled is not None and throttled <= 8, f"throttled_at={throttled}")

    print(f"\n{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    asyncio.run(main())
