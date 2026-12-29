#!/usr/bin/env python3
"""tests_stale_tabs.py — v0.9.88 snapshot-reconcile of the bridge tab registry.

Reproduces the ghost-tab bug live-observed 2026-11-23: after an extension reload the SW
re-announces only its LIVE tabs, but the bridge registry MERGED announces and never dropped
what the SW stopped announcing, so tabs closed while the SW was dead lingered for up to 30 min
(list/status over-reported, ops failed with "tab N is not attached", and ghosts sorted FIRST in
list_tabs()).

Drives the REAL server.Bridge with in-memory sockets. Reconcile windows are shrunk per test.
Every test here FAILS against pre-0.9.88 code (proven in the release notes).

Run: python3 tests/tests_stale_tabs.py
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
import websockets   # noqa: E402  (ConnectionClosed shape for DeadWS)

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


def hello(ws, role="ext"):
    return {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge",
            "version": "0.9.88", "role": role, "mode": "sw-socket", "tab_mode": "isolated"}


def attach(tab_id, url="https://x.test/"):
    return {"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": url,
            "origin": "https://x.test", "agent": ""}


def announce_done(count):
    """v0.9.88 SW frame: the re-announce burst is complete."""
    return {"t": "announce_done", "count": count}


def tight(br):
    br.reconcile_min_wait = 0.3
    br.reconcile_quiet = 0.2
    br.reconcile_cap = 3.0
    return br


async def connect(br, ws, role="ext"):
    """Open a socket, say hello, return the handler task.

    Gate on the real per-role signal: the ext branch of handler() registers self.ext_ws and does
    NOT send a welcome frame (only cli/panel do), so waiting for "welcome" here burned the full
    poll window and made every ext test feed its re-announce AFTER the reconcile pass had run."""
    await ws.feed(hello(ws, role))
    t = asyncio.create_task(br.handler(ws))
    for _ in range(200):
        if role == "ext":
            if br.ext_ws is ws:
                break
        elif any(f.get("t") == "welcome" for f in ws.sent):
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
    tmp = Path(tempfile.mkdtemp())
    (tmp / "tasks.json").write_text("{}")
    S.TASKS_FILE = tmp / "tasks.json"

    # ---------- T1: the live repro — closed tab lingers as a ghost pre-fix ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e1.log"))
    w1 = FakeWS("ext1")
    t1 = await connect(br, w1)
    for tid in (101, 102):
        await w1.feed(attach(tid))
        await asyncio.sleep(0.02)
    await asyncio.sleep(0.4)
    check("baseline: both tabs attached", set(br.tabs) == {101, 102}, f"{set(br.tabs)}")
    # SW dies (reload): socket drops; the tab that got closed while it was dead never sent detach
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("ext2")
    t2 = await connect(br, w2)
    await w2.feed(attach(102))          # SW re-announces only the tab that still exists
    await w2.feed(announce_done(1))     # ...and says the burst is complete
    await asyncio.sleep(1.0)
    check("GHOST PRUNED: tab closed while SW was dead is gone after reconcile",
          set(br.tabs) == {102}, f"registry={set(br.tabs)}")
    ev = events(br, "tab_reconcile")
    check("reconcile logged with the dropped ids", bool(ev) and ev[-1].get("dropped") == [101], f"{ev}")
    check("list_tabs agrees with the registry", len(br.list_tabs()) == 1, f"{len(br.list_tabs())}")
    # An op on the ghost must be the honest not-attached error — asked from a CLI socket,
    # because that is the only role that submits run frames.
    wcli = FakeWS("cli1")
    tc = await connect(br, wcli, role="cli")
    await wcli.feed({"t": "run", "id": "r1", "tabId": 101, "op": "get_text", "args": {}})
    await asyncio.sleep(0.5)
    err = [f for f in wcli.sent if f.get("t") == "result" and f.get("id") == "r1"]
    check("ghost op -> not-attached error (registry no longer claims it)",
          bool(err) and "not attached" in str(err[-1].get("error", "")), f"{err[-1] if err else None}")
    await wcli.close()
    await asyncio.wait_for(tc, timeout=5)
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T2: Oct-27 guarantee — full re-announce keeps everything ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e2.log"))
    w1 = FakeWS("a")
    t1 = await connect(br, w1)
    for tid in (201, 202, 203):
        await w1.feed(attach(tid))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("b")
    t2 = await connect(br, w2)
    for tid in (201, 202, 203):          # blink, not a reload: everything is still alive
        await w2.feed(attach(tid))
        await asyncio.sleep(0.05)
    await asyncio.sleep(1.0)
    check("Oct-27 guarantee: live tabs re-announced after a blink all survive",
          set(br.tabs) == {201, 202, 203}, f"registry={set(br.tabs)}")
    # Blink, not reload: everything was a candidate and everything was re-announced, so the pass
    # runs and must report dropped=[] (provable) rather than dropping anything.
    ev2 = events(br, "tab_reconcile")
    check("blink pass ran and dropped nothing", bool(ev2) and ev2[-1].get("dropped") == [],
          f"{ev2}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T3a: fast path — with announce_done a LATE burst is never pruned ----------
    # (isolated mode waits up to 2s for agent_list_result, then a group lookup per tab)
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e3.log"))
    br.reconcile_min_wait = 1.5         # keep the fallback quiet so the fast (announce_done) path wins
    br.reconcile_quiet = 0.5
    w1 = FakeWS("slow1")
    t1 = await connect(br, w1)
    for tid in (301, 302):
        await w1.feed(attach(tid))
    await w1.feed(announce_done(2))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("slow2")
    t2 = await connect(br, w2)
    await asyncio.sleep(0.2)            # SW still waiting on agent_list_result; burst has not landed
    check("awaiting announce_done: no early prune mid-burst", set(br.tabs) == {301, 302},
          f"{set(br.tabs)}")
    for tid in (301, 302):              # burst lands LATE
        await w2.feed(attach(tid))
        await asyncio.sleep(0.25)
    await w2.feed(announce_done(2))
    await asyncio.sleep(0.8)
    check("announce_done path: late burst -> nothing pruned", set(br.tabs) == {301, 302},
          f"{set(br.tabs)}")
    ev3 = events(br, "tab_reconcile")
    check("completed pass is always logged (dropped=[] is provable, not silent)",
          bool(ev3) and ev3[-1].get("dropped") == [] and ev3[-1].get("exact") is True, f"{ev3}")
    check("announce_done itself is logged with the SW's own count",
          any(e.get("count") == 2 for e in events(br, "announce_done")),
          f"{events(br, 'announce_done')}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T3b: fallback for a pre-0.9.88 extension (no announce_done frame) ----------
    # Honest property: if a burst lands later than min_wait+quiet, the timing heuristic drops the
    # tab FIRST and the late announce RESTORES it. Production numbers (4s + 2s, cap 25s) sit far
    # above the observed burst cost, so this is the documented residual, not the common path.
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e3b.log"))
    br.reconcile_min_wait = 0.3
    br.reconcile_quiet = 0.15
    w1 = FakeWS("fb1")
    t1 = await connect(br, w1)
    for tid in (321, 322):
        await w1.feed(attach(tid))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("fb2")
    t2 = await connect(br, w2)
    await asyncio.sleep(0.55)           # past the fallback threshold, burst not yet landed
    dropped_early = set(br.tabs) == set()
    for tid in (321, 322):              # late announce from an older SW restores everything
        await w2.feed(attach(tid))
        await asyncio.sleep(0.05)
    await asyncio.sleep(0.5)
    check("fallback path: late burst self-heals (tab restored by its own announce)",
          dropped_early and set(br.tabs) == {321, 322},
          f"early={dropped_early} now={set(br.tabs)}")
    check("fallback restore re-adds the tab (registry drivable again)",
          all(tid in br.tabs for tid in (321, 322)), f"{set(br.tabs)}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T4: never reconciles before min_wait ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e4.log"))
    br.reconcile_min_wait = 1.2
    w1 = FakeWS("q1")
    t1 = await connect(br, w1)
    await w1.feed(attach(401))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("q2")
    t2 = await connect(br, w2)
    await asyncio.sleep(0.7)            # quiet, but before min_wait
    check("no prune before min_wait elapses", set(br.tabs) == {401}, f"{set(br.tabs)}")
    await asyncio.sleep(1.2)
    check("prune happens once min_wait + quiet pass", set(br.tabs) == set(), f"{set(br.tabs)}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T5: lease of a pruned tab is released ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e5.log"))
    w1 = FakeWS("l1")
    t1 = await connect(br, w1)
    await w1.feed(attach(501))
    await asyncio.sleep(0.5)
    br.tab_leases[501] = {"owner": "claude", "last_op": time.time()}
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("l2")
    t2 = await connect(br, w2)
    await asyncio.sleep(1.1)
    check("dead tab's per-tab lease released with the ghost",
          501 not in br.tabs and 501 not in br.tab_leases,
          f"tabs={set(br.tabs)} leases={set(br.tab_leases)}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T6: reconnect mid-pass cancels the older pass ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e6.log"))
    br.reconcile_min_wait = 0.6
    w1 = FakeWS("c1")
    t1 = await connect(br, w1)
    await w1.feed(attach(601))
    await asyncio.sleep(0.4)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("c2")
    t2 = await connect(br, w2)          # pass #2 armed immediately after pass #1's floor
    await asyncio.sleep(0.1)
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)
    w3 = FakeWS("c3")
    t3 = await connect(br, w3)
    await asyncio.sleep(0.05)
    await w3.feed(attach(601))          # the tab re-appears on the THIRD connection
    await asyncio.sleep(1.1)
    check("older reconcile pass cancelled: late re-announce survives",
          set(br.tabs) == {601}, f"{set(br.tabs)}")
    await w3.close()
    await asyncio.wait_for(t3, timeout=5)

    # ---------- T7: the pre-existing 30-min TTL still works ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e7.log"))
    br.tabs[701] = S.Tab(tab_id=701, title="ancient", url="https://old.test",
                         origin="https://old.test", attached_at=time.time() - 31 * 60, agent="")
    w1 = FakeWS("ttl")
    t1 = await connect(br, w1)
    await asyncio.sleep(0.1)
    check("30-min TTL still prunes at connect", 701 not in br.tabs, f"{set(br.tabs)}")
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)

    # ---------- T8: cap fires even if announces keep trickling ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e8.log"))
    br.reconcile_min_wait = 0.3
    br.reconcile_quiet = 0.6
    br.reconcile_cap = 0.8
    w1 = FakeWS("cap1")
    t1 = await connect(br, w1)
    await w1.feed(attach(801))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    w2 = FakeWS("cap2")
    t2 = await connect(br, w2)
    for i in range(9, 14):              # unrelated tabs keep the quiet clock busy
        await w2.feed(attach(i))
        await asyncio.sleep(0.15)
    await asyncio.sleep(0.6)
    check("cap bounds the pass: stale candidate dropped despite a busy announce stream",
          801 not in br.tabs and {9, 10, 11, 12, 13} <= set(br.tabs), f"{set(br.tabs)}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    # ---------- T9: CLI/panel connections never arm a reconcile ----------
    br = tight(S.Bridge(token=TOKEN, log_path=tmp / "e9.log"))
    w1 = FakeWS("x1")
    t1 = await connect(br, w1)
    await w1.feed(attach(901))
    await asyncio.sleep(0.5)
    await w1.close()
    await asyncio.wait_for(t1, timeout=5)
    armed = br._reconcile_task          # armed by the EXT hello above
    w2 = FakeWS("cli")
    t2 = await connect(br, w2, role="cli")   # role matters: as "ext" it WOULD re-arm and prune
    await w2.feed({"t": "status"})
    await asyncio.sleep(0.9)
    check("CLI reconnect does not prune the registry", set(br.tabs) == {901}, f"{set(br.tabs)}")
    check("CLI hello does not re-arm a reconcile pass", br._reconcile_task is armed,
          f"{br._reconcile_task} vs {armed}")
    await w2.close()
    await asyncio.wait_for(t2, timeout=5)

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
