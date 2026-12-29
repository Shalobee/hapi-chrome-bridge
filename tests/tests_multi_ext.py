#!/usr/bin/env python3
"""tests_multi_ext.py — v0.9.89 per-install browser identity + polite slot refusal.

Bug being closed: the bridge has ONE extension slot, and a second extension connection silently
CLOSED the first with 4000 "replaced by newer extension". Because both extensions auto-reconnect on
backoff, two Chrome profiles/machines pointing at one bridge oscillate forever — and since v0.9.88
every new connection also runs the registry reconcile, so each side's reconnect DROPPED the other
side's tabs. Nothing was attributable: hello carries only a manifest-constant name, so the bridge
could not even tell the two installs apart.

Fix under test: hello carries a stable per-install client_id + human label; a DIFFERENT client_id
while the slot is live is refused with 4402 naming the holder (no replacement, no war); the same
client_id (SW restart / reload) still replaces normally; a pre-0.9.89 extension (no client_id) is
never locked out.

Every 4402/identity test here FAILS against pre-0.9.89 code (the first socket gets closed instead).
Run: python3 tests/tests_multi_ext.py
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

    async def wait_closed(self, timeout=2.0):
        for _ in range(int(timeout * 100)):
            if self.closed is not None:
                return self.closed
            await asyncio.sleep(0.01)
        return None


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
    """Feed an ext hello and wait for the bridge to accept it. The ext branch sends NO welcome
    frame, so gate on bridge.ext_ws (the lesson from tests_stale_tabs.py)."""
    br_task = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(cid, label))
    for _ in range(200):
        if br.ext_ws is ws or ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return br_task


async def status(br):
    """Ask from a CLI socket (status frames go to CLI/panel clients)."""
    ws = FakeWS("cli")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "cli", "role": "cli"})
    await ws.feed({"t": "status"})
    out = None
    for _ in range(200):
        st = next((f for f in ws.sent if f.get("t") == "status"), None)
        if st:
            out = st
            break
        await asyncio.sleep(0.01)
    await ws.close()
    task.cancel()
    return out


async def main():
    tmp = Path(tempfile.mkdtemp())
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev.log")

    # ---- T1: second, DIFFERENT browser is refused; the holder is untouched ----
    a = FakeWS("work")
    t_a = await connect_ext(br, a, "cid-work", "Work profile")
    check("first browser holds the slot", br.ext_ws is a and a.closed is None)
    await ws_feed_attach(br, a, 101)

    b = FakeWS("personal")
    t_b = await connect_ext(br, b, "cid-personal", "Personal laptop")
    closed = await b.wait_closed()
    check("second browser refused with 4402", bool(closed) and closed[0] == 4402, f"{closed}")
    check("refusal names who holds the slot",
          bool(closed) and "Work profile" in closed[1], f"{closed}")
    check("close reason fits the RFC 6455 123-byte cap (long reason => peer sees 1011)",
          bool(closed) and len(closed[1].encode("utf-8")) <= 123, f"{len(closed[1].encode()) if closed else 0} bytes")
    check("HOLDER SURVIVES the refusal (the pre-fix bug: it was closed with 4000)",
          br.ext_ws is a and a.closed is None, f"ext_ws={br.ext_ws.name if br.ext_ws else None} a.closed={a.closed}")
    st = await status(br)
    check("status says WHICH browser is connected",
          bool(st) and st.get("ext_client", {}).get("id") == "cid-work"
          and st.get("ext_client", {}).get("label") == "Work profile", f"{st and st.get('ext_client')}")
    check("refusal is visible in status", bool(st) and st.get("ext_refused", {})
          and st["ext_refused"].get("id") == "cid-personal"
          and st["ext_refused"].get("held_by") == "Work profile", f"{st and st.get('ext_refused')}")
    check("the refused browser's tabs never entered the registry",
          sorted(br.tabs) == [101], f"{sorted(br.tabs)}")
    evs = [json.loads(l) for l in (tmp / "ev.log").read_text().splitlines() if '"ext_refused"' in l]
    check("refusal logged for forensics", bool(evs) and evs[-1].get("held_by") == "Work profile", f"{evs}")

    # ---- T2: SW restart of the SAME browser still replaces (legit case) ----
    a2 = FakeWS("work2")
    t_a2 = await connect_ext(br, a2, "cid-work", "Work profile")
    check("same client_id reconnect accepted", br.ext_ws is a2 and a2.closed is None)
    check("the older socket of the same install was replaced",
          a.closed is not None and a.closed[0] == 4000, f"{a.closed}")

    # ---- T3: renaming live updates the identity the bridge reports ----
    await a2.feed({"t": "client_label", "label": "Studio desktop"})
    await asyncio.sleep(0.15)
    st = await status(br)
    check("live rename reflected in status",
          bool(st) and st.get("ext_client", {}).get("label") == "Studio desktop", f"{st and st.get('ext_client')}")

    # ---- T4: legacy extension (no client_id) is never locked out ----
    c = FakeWS("legacy")
    br_task = asyncio.create_task(br.handler(c))
    await c.feed(hello_ext(version="0.9.87"))
    for _ in range(200):
        if c.closed is not None or (br.ext_clients.get("__legacy__") is not None
                                    and br.ext_clients["__legacy__"].ws is c):
            break
        await asyncio.sleep(0.01)
    check("pre-0.9.89 extension (no client_id) still connects", c.closed is None,
          f"closed={c.closed}")
    # v0.9.97 contract re-point (was: `br.ext_ws is c` — the pre-sticky rule made the
    # LAST hello the compat view). The legacy connect contract (never locked out) is
    # unchanged; what changed is that a legacy hello must NOT steal the compat view
    # from a live named holder.
    check("v0.9.97 sticky primary: legacy hello does not take the compat view from the live holder",
          br.ext_ws is a2, f"ext_ws_key={br._primary_key}")
    check("legacy connect never touches the named holder (M1b rule 3)",
          a2.closed is None, f"{a2.closed}")

    # ---- T5: once the holder lets go, the other browser gets in ----
    await c.feed({"t": "attach", "tabId": 202, "title": "t", "url": "https://y.test/",
                  "origin": "https://y.test", "agent": ""})
    await asyncio.sleep(0.1)
    # M1b rule 3: the legacy hello COEXISTED with a2 instead of evicting it, so a2 is the
    # live named holder here — close it (and the legacy socket) to genuinely free the slot.
    await a2.close()
    await c.close()
    for _ in range(200):
        if br.ext_ws is None:
            break
        await asyncio.sleep(0.01)
    check("identity clears when the holder disconnects",
          br.ext_client.get("id") == "", f"{br.ext_client}")
    d = FakeWS("personal-retry")
    t_d = await connect_ext(br, d, "cid-personal", "Personal laptop")
    check("previously refused browser connects once the slot frees",
          br.ext_ws is d and d.closed is None, f"closed={d.closed}")

    for t in (t_a, t_a2, t_b, t_d):
        t.cancel()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


async def ws_feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    for _ in range(100):
        if tab_id in br.tabs:
            return
        await asyncio.sleep(0.01)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
