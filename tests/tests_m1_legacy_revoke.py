#!/usr/bin/env python3
"""tests_m1_legacy_revoke.py — M1b: __legacy__ slot coexistence + enrolled-id adoption + live revoke kick.

Three bugs at cap=1, each pre-approved by ARCHITECTURE_MULTIBROWSER.md "Socket rules" items 3 and 5:

BUG 1 — a hello with NO client_id (a pre-0.9.89 install) fell through the v0.9.89 refusal guard
        straight into the replace path and CLOSED the live modern extension with
        4000 "replaced by newer extension". On a LAN with one old Chrome and one modern one, the
        old install kicks the modern one off, forever (both auto-reconnect on backoff).
        Rule 3: a legacy hello binds the "__legacy__" record and replaces ONLY "__legacy__"; it
        never closes a named client's socket, so the two COEXIST (still effectively one NAMED
        client at M1 — "__legacy__" does not count against HAPI_MAX_BROWSERS).

BUG 2 — a hello authenticating with a PAIRED credential but sending no/empty client_id landed in
        the shared "__legacy__" slot instead of the record of the install that credential was
        enrolled for (the store already knows the enrolled id). Rule 3: adopt the enrolled id.
        Fully-legacy setup-secret hellos keep the "__legacy__" slot.

BUG 3 — `revoke` removed the credential from the store but the revoked browser's LIVE sockets kept
        full control until it happened to reconnect; revocation was not enforced live.
        Rule 5: the revoke op closes that client's ext socket AND panel socket with
        4401 "credential revoked", records disconnected_at, and emits `client_kicked`
        (client id + label — never any credential text).

Harness copied from tests_multi_ext.py / tests_pairing.py. FakeWS.close() records
`closed = (code, reason)`, which is the harness equivalent of a real peer's
ConnectionClosed.rcvd.code (what `await asyncio.wait_for(ws.recv(), 2.0)` would raise).

Run: python3 tests_m1_legacy_revoke.py
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import server as S  # noqa: E402

TOKEN = "setup-secret-abc"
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
        self.remote_address = ("127.0.0.1", 9800 + len(name))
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

    def got(self, kind):
        return next((f for f in self.sent if f.get("t") == kind), None)

    async def wait_closed(self, timeout=2.0):
        for _ in range(int(timeout * 100)):
            if self.closed is not None:
                return self.closed
            await asyncio.sleep(0.01)
        return None


def hello_ext(token: str = TOKEN, client_id: str | None = "aaa", label: str | None = "Work profile",
              version: str = "0.9.89"):
    f = {"t": "hello", "token": token, "name": "hapi-chrome-bridge", "version": version,
         "role": "ext", "mode": "sw-socket", "tab_mode": "isolated"}
    if client_id is not None:
        f["client_id"] = client_id
    if label is not None:
        f["label"] = label
    return f


def attach(tab_id):
    return {"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": "https://x.test/",
            "origin": "https://x.test", "agent": ""}


def live_ext(br):
    """Records of THIS bridge that currently hold a live extension socket."""
    return [r for r in br.ext_clients.values() if getattr(r, "ws", None) is not None]


async def connect_ext(br, ws, client_id: str | None = "aaa", label: str | None = "Work profile",
                      token: str = TOKEN, version: str = "0.9.89"):
    """Feed an ext hello and wait for the bridge to accept it (ext hellos get no welcome frame,
    so gate on the compat pointer moving OR the socket being closed — tests_multi_ext pattern)."""
    br_task = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(token=token, client_id=client_id, label=label, version=version))
    for _ in range(200):
        if ws.closed is not None or ws in br._ext_by_ws:
            break
        await asyncio.sleep(0.01)
    return br_task


async def feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    for _ in range(100):
        if tab_id in getattr(br, "ext_clients", {}) and any(
                tab_id in r.tabs for r in br.ext_clients.values()):
            return True
        await asyncio.sleep(0.01)
    return False


async def cli(br):
    ws = FakeWS("cli")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "op-cli", "role": "cli"})
    for _ in range(100):
        if ws.got("welcome"):
            break
        await asyncio.sleep(0.01)
    return ws, task


async def ask(ws, frame, want, timeout=2.0):
    await ws.feed(frame)
    for _ in range(int(timeout * 100)):
        m = ws.got(want)
        if m:
            return m
        await asyncio.sleep(0.01)
    return None


async def pair(br, frame):
    """A browser socket whose FIRST frame is `pair` (tests_pairing pattern)."""
    ws = FakeWS("browser")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "pair", **frame})
    res = None
    for _ in range(200):
        res = ws.got("pair_result")
        if res:
            break
        await asyncio.sleep(0.01)
    await ws.wait_closed()
    task.cancel()
    return res


async def connect_panel(br, ws):
    br_task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "hapi-panel", "role": "panel"})
    for _ in range(200):
        if ws.got("welcome") or ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return br_task


async def main():
    tmp = Path(tempfile.mkdtemp())

    # ================= T1: a legacy hello must NOT evict a modern holder (Bug 1) =========
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev1.log")
    br.tokens.path = tmp / "clients.json"
    a = FakeWS("modern")
    t_a = await connect_ext(br, a, "abc123def456", "Work profile")
    check("T1 modern extension holds its slot", br.ext_ws is a and a.closed is None, f"{a.closed}")
    await feed_attach(br, a, 101)

    l1 = FakeWS("legacy1")
    t_l1 = await connect_ext(br, l1, client_id=None, label=None, version="0.9.87")
    check("T1 legacy (pre-0.9.89, no client_id) hello is ACCEPTED",
          l1.closed is None and br.ext_clients.get("__legacy__") is not None
          and br.ext_clients["__legacy__"].ws is l1,
          f"closed={l1.closed} keys={sorted(br.ext_clients)}")
    check("T1 THE MODERN SOCKET SURVIVES the legacy connect (pre-fix: closed 4000)",
          a.closed is None and br.ext_clients["abc123def456"].ws is a,
          f"modern closed={a.closed} holder_rec={br.ext_clients.get('abc123def456') and br.ext_clients['abc123def456'].ws}")
    check("T1 the two browsers COEXIST: two live ext records",
          len(live_ext(br)) == 2, f"{[(r.key, bool(r.ws)) for r in br.ext_clients.values()]}")
    check("T1 the legacy slot never stacks / never takes the named record",
          sorted(br.ext_clients) == ["__legacy__", "abc123def456"], f"{sorted(br.ext_clients)}")
    lrec = br.ext_clients["__legacy__"]
    check("T1 each browser's tabs stay on its OWN record (no cross-browser merge)",
          101 in br.ext_clients["abc123def456"].tabs and 101 not in lrec.tabs,
          f"named={sorted(br.ext_clients['abc123def456'].tabs)} legacy={sorted(lrec.tabs)}")

    # ---- T2: second legacy hello replaces ONLY the legacy slot ----
    l2 = FakeWS("legacy2")
    t_l2 = await connect_ext(br, l2, client_id=None, label=None, version="0.9.87")
    check("T2 second legacy hello replaces the FIRST legacy socket with 4000",
          l1.closed is not None and l1.closed[0] == 4000
          and l1.closed[1] == "replaced by newer extension", f"{l1.closed}")
    check("T2 the legacy slot never stacks: one record, the new socket",
          br.ext_clients.get("__legacy__") is lrec and lrec.ws is l2,
          f"{br.ext_clients.get('__legacy__') is lrec} rec.ws={lrec.ws and lrec.ws.name}")
    check("T2 the named holder is STILL untouched by legacy churn",
          a.closed is None and br.ext_clients["abc123def456"].ws is a, f"{a.closed}")
    check("T2 still exactly two live ext sockets", len(live_ext(br)) == 2,
          f"{[(r.key, bool(r.ws)) for r in br.ext_clients.values()]}")

    # ---- T3: modern-path rules UNCHANGED (4402 refusal is about named clients, not legacy) ----
    b = FakeWS("other-named")
    t_b = await connect_ext(br, b, "cid-personal", "Personal laptop")
    closed = await b.wait_closed()
    check("T3 a DIFFERENT named client is refused 4402 naming the holder (v0.9.89 text)",
          bool(closed) and closed[0] == 4402 and "Work profile" in closed[1], f"{closed}")
    check("T3 the refusal harms neither live socket (named + legacy both survive)",
          a.closed is None and l2.closed is None, f"a={a.closed} legacy={l2.closed}")
    check("T3 still two live ext records after the refusal", len(live_ext(br)) == 2,
          f"{[(r.key, bool(r.ws)) for r in br.ext_clients.values()]}")

    # ---- T3b: a NAMED hello while ONLY a legacy socket is live keeps today's rule ----
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev2.log")
    br2.tokens.path = tmp / "clients2.json"
    lg = FakeWS("legacy-only")
    t_lg = await connect_ext(br2, lg, client_id=None, label=None, version="0.9.87")
    md = FakeWS("modern-in")
    t_md = await connect_ext(br2, md, "cid-new", "Modern install")
    check("T3b named hello while only a legacy socket is live follows today's rule: legacy replaced",
          lg.closed is not None and lg.closed[0] == 4000 and md.closed is None
          and br2.ext_ws is md, f"legacy={lg.closed} modern={md.closed}")

    # ================= T4: paired credential + empty client_id adopts the enrolled id (Bug 2) =
    br3 = S.Bridge(token=TOKEN, log_path=tmp / "ev3.log")
    br3.tokens.path = tmp / "clients3.json"
    cws, ctask = await cli(br3)
    inv = await ask(cws, {"t": "invite", "label": "Studio desktop", "minutes": 10}, "invite_result")
    code = (inv or {}).get("code", "")
    check("T4 invite minted a code", bool(re.fullmatch(r"\d{6}", str(code))), f"{code}")
    pres = await pair(br3, {"code": code, "label": "Studio desktop", "client_id": "cid-studio-9"})
    cred = (pres or {}).get("credential", "")
    check("T4 pairing enrolled the browser for client_id cid-studio-9",
          bool(pres) and pres.get("ok") and br3.tokens.check(cred, ) is not None
          and br3.tokens.check(cred).get("id") == "cid-studio-9", f"{pres}")

    pe = FakeWS("paired-empty-cid")
    t_pe = await connect_ext(br3, pe, client_id="", label=None, token=cred)
    check("T4 paired credential with EMPTY client_id is accepted",
          pe.closed is None and br3.ext_ws is pe, f"{pe.closed}")
    check("T4 record keyed by the ENROLLED id, not the shared __legacy__ slot (pre-fix: __legacy__)",
          "cid-studio-9" in br3.ext_clients and "__legacy__" not in br3.ext_clients,
          f"{sorted(br3.ext_clients)}")
    check("T4 the record's identity IS the enrolled id",
          br3.ext_client.get("id") == "cid-studio-9", f"{br3.ext_client}")
    check("T4 the credential label still rides the record (operator revoke list stays accurate)",
          br3.ext_client.get("credential") == "Studio desktop", f"{br3.ext_client}")

    # T4b: paired credential whose hello omits client_id entirely (offscreen/panel-era hellos)
    br3b = S.Bridge(token=TOKEN, log_path=tmp / "ev3b.log")
    br3b.tokens.path = tmp / "clients3b.json"
    pres2 = await pair(br3b, {"secret": TOKEN, "label": "Laptop", "client_id": "cid-laptop-7"})
    cred2 = (pres2 or {}).get("credential", "")
    pe2 = FakeWS("paired-omitted-cid")
    t_pe2 = await connect_ext(br3b, pe2, client_id=None, label=None, token=cred2)
    check("T4b paired credential with client_id ABSENT also adopts the enrolled id",
          "cid-laptop-7" in br3b.ext_clients and "__legacy__" not in br3b.ext_clients
          and br3b.ext_client.get("id") == "cid-laptop-7",
          f"keys={sorted(br3b.ext_clients)} id={br3b.ext_client.get('id')}")

    # ---- T5: a fully-legacy SETUP-SECRET hello still uses the __legacy__ slot ----
    br4 = S.Bridge(token=TOKEN, log_path=tmp / "ev4.log")
    br4.tokens.path = tmp / "clients4.json"
    lg4 = FakeWS("legacy-setup")
    t_lg4 = await connect_ext(br4, lg4, client_id=None, label=None, version="0.9.87")
    check("T5 setup-secret legacy hello keeps the __legacy__ record",
          "__legacy__" in br4.ext_clients and br4.ext_clients["__legacy__"].ws is lg4
          and br4.ext_client.get("id") == "", f"{sorted(br4.ext_clients)} {br4.ext_client}")

    # ================= T6: revoke closes the LIVE sockets (Bug 3) =========================
    br5 = S.Bridge(token=TOKEN, log_path=tmp / "ev5.log")
    br5.tokens.path = tmp / "clients5.json"
    cws5, ctask5 = await cli(br5)
    pres5 = await pair(br5, {"secret": TOKEN, "label": "Revokeme", "client_id": "cid-kick-1"})
    cred5 = (pres5 or {}).get("credential", "")
    k = FakeWS("revoked-browser")
    t_k = await connect_ext(br5, k, "cid-kick-1", "Revokeme", token=cred5)
    check("T6 paired browser connected before the revoke", br5.ext_ws is k and k.closed is None,
          f"{k.closed}")
    await feed_attach(br5, k, 501)
    pn = FakeWS("panel-of-revoked")
    t_pn = await connect_panel(br5, pn)
    check("T6 its panel channel is live", br5.ext_clients["cid-kick-1"].panel_ws is pn,
          f"{br5.panel_ws}")
    # an unrelated LEGACY browser coexists (post-M1b) and must NOT be kicked
    lg5 = FakeWS("innocent-legacy")
    t_lg5 = await connect_ext(br5, lg5, client_id=None, label=None, version="0.9.87")
    check("T6 an unrelated legacy browser is live alongside it", lg5.closed is None
          and any(r.key == "__legacy__" and r.ws is lg5 for r in br5.ext_clients.values()),
          f"{lg5.closed} keys={sorted(br5.ext_clients)}")

    rv = await ask(cws5, {"t": "revoke", "client": "Revokeme"}, "revoke_result")
    check("T6 revoke by label reports 1 removed", bool(rv) and rv.get("revoked") == 1, f"{rv}")
    kclose = await k.wait_closed()
    check("T6 LIVE ext socket of the revoked browser is closed 4401 (pre-fix: it stayed open)",
          bool(kclose) and kclose[0] == 4401, f"{kclose}")
    check("T6 close reason is 'credential revoked' (<=123 bytes via _close_reason)",
          bool(kclose) and kclose[1] == "credential revoked" and len(str(kclose[1]).encode()) <= 123,
          f"{kclose}")
    pclose = await pn.wait_closed()
    check("T6 the revoked browser's PANEL socket is closed 4401 too (pre-fix: stayed open)",
          bool(pclose) and pclose[0] == 4401, f"{pclose}")
    krec = br5.ext_clients.get("cid-kick-1")
    check("T6 record sockets cleared + disconnected_at recorded",
          krec is not None and krec.ws is None and krec.panel_ws is None
          and getattr(krec, "disconnected_at", None) is not None,
          f"rec={krec and (krec.ws, krec.panel_ws, getattr(krec, 'disconnected_at', None))}")
    check("T6 the INNOCENT legacy browser is not kicked",
          lg5.closed is None and br5.ext_clients["__legacy__"].ws is lg5, f"{lg5.closed}")
    ev_text = (tmp / "ev5.log").read_text()
    kicks = [json.loads(l) for l in ev_text.splitlines() if '"client_kicked"' in l]
    check("T6 client_kicked event recorded with client id + label",
          bool(kicks) and kicks[-1].get("id") == "cid-kick-1"
          and kicks[-1].get("label") == "Revokeme", f"{kicks}")
    check("T6 the kick event carries NO credential text",
          bool(kicks) and cred5 not in json.dumps(kicks[-1]) and cred5 not in ev_text,
          f"{json.dumps(kicks[-1:])[:200]}")
    # and the revoked credential can never come back
    back = FakeWS("reconnect")
    t_back = await connect_ext(br5, back, "cid-kick-1", "Revokeme", token=cred5)
    bclosed = await back.wait_closed()
    check("T6 reconnect with the revoked credential is refused 4401",
          bool(bclosed) and bclosed[0] == 4401, f"{bclosed}")

    for t in (t_a, t_l1, t_l2, t_b, t_lg, t_md, ctask, t_pe, t_pe2, t_lg4,
              t_k, t_pn, t_lg5, ctask5, t_back):
        t.cancel()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
