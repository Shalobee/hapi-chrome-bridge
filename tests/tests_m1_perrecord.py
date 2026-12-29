#!/usr/bin/env python3
"""tests_m1_perrecord.py — M1c: per-record keepalive/GC + result-sender validation + additive status.

Completes the ExtClient refactor (ARCHITECTURE_MULTIBROWSER.md "Core model" TTL/GC bullets,
"Op correlation" result-validation + keepalive bullets, "Status & audit"):

1. CROSS-CLIENT FORGED RESULT: a `result` frame for a known rid is accepted ONLY from the
   browser record the run was dispatched to (rid_client[rid] = key). From any other live
   browser socket it is dropped outright (CLI receives nothing, rid stays routable) and
   `result_wrong_client` is logged. This also requires the ext-frame test to be
   record-based (`ws in _ext_by_ws`), not the single primary pointer — otherwise a
   non-primary browser's frames never reach the result handler to be validated.
2. PER-RECORD TTL: the 30-min prune at hello only touches the reconnecting record's tabs.
3. PER-RECORD KEEPALIVE: one liveness pass per live record (45s stale guard, 75/300s 4503
   force-close, same thresholds); records with ws None are skipped without crashing.
4. GC: DISCONNECTED records older than 30 min are removed from ext_clients/_ext_by_ws
   ONLY when len(ext_clients) >= 2 (the doc rule: N==1 behavior untouched), emitting
   `ext_record_gc`.
5. STATUS: every legacy key preserved (computed from the primary record; N<=1 output
   byte-identical), plus additive connected_count / ext_clients[] / ext_refusals ring(5).

Harness copied from tests_m1_records.py / tests_m0_inflight.py. Run: python3 tests_m1_perrecord.py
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

    def die(self):  # socket death without a close frame (SW eviction)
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


def hello_ext(cid="aaa", label="Work profile", version="0.9.92"):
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


async def connect_cli(br, ws):
    t = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "hapi-cli", "role": "cli"})
    for _ in range(200):
        if ws in br.cli_sockets:
            break
        await asyncio.sleep(0.01)
    return t


async def feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    for _ in range(100):
        if tab_id in br.tabs:
            return True
        await asyncio.sleep(0.01)
    return False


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


async def get_status(br, cli):
    before = len(cli.sent)
    await cli.feed({"t": "status"})
    for _ in range(200):
        if any(f.get("t") == "status" for f in cli.sent[before:]):
            break
        await asyncio.sleep(0.01)
    return next((f for f in reversed(cli.sent) if f.get("t") == "status"), None)


async def main():
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")

    # ==================== T1: cross-client forged result ====================
    # Modern (named) + legacy ext coexist (M1b rule 3). The run must route to the modern
    # record; a result frame forged on the legacy socket must reach the bridge's result
    # handler (record-based is_ext) and be DROPPED there, never delivered to the CLI.
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev_forged.log")
    mod = FakeWS("modern")
    t_mod = await connect_ext(br, mod, cid="cid-mod", label="Modern box")
    await feed_attach(br, mod, 101)
    lg = FakeWS("legacy")
    t_lg = await connect_ext(br, lg, cid=None, label=None, version="0.9.87")
    check("T1 coexistence: named + legacy records both live",
          "cid-mod" in br.ext_clients and "__legacy__" in br.ext_clients
          and br.ext_clients["cid-mod"].ws is mod and br.ext_clients["__legacy__"].ws is lg,
          f"{ {k: (r.ws is not None) for k, r in br.ext_clients.items()} }")
    # The legacy hello connected LAST so the compat pointer sits on it; M2a strict
    # addressing REJECTS a bare tabId at N>=2 (ambiguous_client — a bare id cannot name
    # which browser's tab is meant), so the run now addresses the MODERN record with an
    # explicit client ref. The M1c contract under test — the rid<->browser correlation
    # itself — is unchanged. (M2a pre-authorized re-point; see amended_checks.)
    cli = FakeWS("cli")
    t_cli = await connect_cli(br, cli)
    await cli.feed({"t": "run", "id": "rf-1", "tabId": 101, "op": "get_text", "args": {},
                    "client": "cid-mod"})
    await settle()
    check("T1 run forwarded to the modern socket",
          any(f.get("t") == "run" and f.get("id") == "rf-1" for f in mod.sent), mod.sent)
    check("T1 run never reached the legacy socket",
          not any(f.get("t") == "run" for f in lg.sent), lg.sent)
    # Forge the result from the WRONG browser: must not reach the CLI at all.
    await lg.feed({"t": "result", "id": "rf-1", "ok": True, "data": "FORGED"})
    await settle()
    got = [f for f in cli.sent if f.get("t") == "result" and f.get("id") == "rf-1"]
    check("T1 FORGED result from the wrong browser is NOT delivered to the CLI", not got, got)
    ev = events(br, "result_wrong_client")
    check("T1 result_wrong_client event recorded {id, expected, got}",
          bool(ev) and ev[-1].get("id") == "rf-1" and ev[-1].get("expected") == "cid-mod"
          and ev[-1].get("got") == "__legacy__", ev)
    check("T1 dropped frame leaves the rid still routable", "rf-1" in br.cli_ws_by_rid,
          list(br.cli_ws_by_rid))
    # The genuine result from the owning browser must still land.
    await mod.feed({"t": "result", "id": "rf-1", "ok": True, "data": "real"})
    await settle()
    got = [f for f in cli.sent if f.get("t") == "result" and f.get("id") == "rf-1"]
    check("T1 genuine result from the OWNER browser IS delivered",
          got and got[-1].get("data") == "real", got)
    for t in (t_mod, t_lg, t_cli):
        t.cancel()

    # ==================== T2: per-record TTL prune ====================
    # A's 30-min-stale tab prunes at A's hello reconnect; B's equally-stale tab untouched.
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev_ttl.log")
    a1 = FakeWS("A1")
    await connect_ext(br2, a1, cid="recA", label="Browser A")
    await feed_attach(br2, a1, 501)
    bl = FakeWS("B-legacy")
    await connect_ext(br2, bl, cid=None, label=None, version="0.9.87")  # coexists (rule 3)
    await feed_attach(br2, bl, 601)
    past = time.time() - 31 * 60
    br2.ext_clients["recA"].tabs[501].attached_at = past
    br2.ext_clients["__legacy__"].tabs[601].attached_at = past
    a2 = FakeWS("A2")
    await connect_ext(br2, a2, cid="recA", label="Browser A")   # same-key replace -> TTL arm
    await settle()
    check("T2 record A's stale tab TTL-pruned at A's hello",
          501 not in br2.ext_clients["recA"].tabs, sorted(br2.ext_clients["recA"].tabs))
    check("T2 record B's stale tab SURVIVES A's hello untouched",
          601 in br2.ext_clients["__legacy__"].tabs, sorted(br2.ext_clients["__legacy__"].tabs))
    await bl.close()
    await settle()

    # ==================== T3: per-record keepalive ====================
    # A record with ws None must not crash the tick; a live record whose last_seen went
    # stale is force-closed 4503 (same behavior, per-record loop). Threshold shortened
    # on the module exactly like the constant is production-tunable.
    br3 = S.Bridge(token=TOKEN, log_path=tmp / "ev_ka.log")
    dead = FakeWS("dead")
    t_dead = await connect_ext(br3, dead, cid="cid-dead", label="Dead box")
    dead.die()
    await settle()
    check("T3 disconnected record has ws None + disconnected_at",
          br3.ext_clients["cid-dead"].ws is None
          and br3.ext_clients["cid-dead"].disconnected_at is not None)
    live = FakeWS("live")
    t_live = await connect_ext(br3, live, cid=None, label=None, version="0.9.87")
    br3.ext_clients["__legacy__"].last_seen = time.time() - 10_000
    has_tick = hasattr(br3, "_keepalive_tick")
    check("T3 Bridge._keepalive_tick exists (per-record pass factored out of the loop)", has_tick)
    if has_tick:
        old_thr = S.STALE_EXT_CLOSE_S
        S.STALE_EXT_CLOSE_S = 1
        try:
            await br3._keepalive_tick()   # M1c: one-shot tick factored out of the loop
        finally:
            S.STALE_EXT_CLOSE_S = old_thr
        await settle()
        check("T3 keepalive tick survived a ws-None record (no crash)", True)
        check("T3 stale live record force-closed with 4503",
              live.closed is not None and live.closed[0] == 4503, f"{live.closed}")
        evk = events(br3, "ext_stale_close")
        check("T3 ext_stale_close event recorded", bool(evk) and evk[-1].get("idle_s", 0) > 1, evk)
        check("T3 fresh disconnected record NOT GC'd by the same tick (not stale > 30min)",
              "cid-dead" in br3.ext_clients, sorted(br3.ext_clients))
    for t in (t_dead, t_live):
        t.cancel()

    # ==================== T4: GC of disconnected records (N>=2 rule) ====================
    br4 = S.Bridge(token=TOKEN, log_path=tmp / "ev_gc.log")
    old = FakeWS("old")
    t_old = await connect_ext(br4, old, cid="old-timer", label="Old timer")
    old.die()
    await settle()
    keep = FakeWS("keep")
    t_keep = await connect_ext(br4, keep, cid=None, label=None, version="0.9.87")
    br4.ext_clients["old-timer"].disconnected_at = time.time() - 31 * 60
    has_gc = hasattr(br4, "_gc_ext_records")
    check("T4 Bridge._gc_ext_records exists (record GC wired)", has_gc)
    if has_gc:
        await br4._gc_ext_records()
        await settle()
        check("T4 disconnected record >30min REMOVED when N>=2",
              "old-timer" not in br4.ext_clients, sorted(br4.ext_clients))
        check("T4 removal also cleared _ext_by_ws (no stale sender route)",
              old not in br4._ext_by_ws,
              [getattr(ws_, "name", "?") for ws_ in br4._ext_by_ws])
        evg = events(br4, "ext_record_gc")
        check("T4 ext_record_gc event recorded", bool(evg) and evg[-1].get("id") == "old-timer", evg)
        check("T4 live record untouched by GC",
              br4.ext_clients.get("__legacy__") is not None
              and br4.ext_clients["__legacy__"].ws is keep, sorted(br4.ext_clients))
    # N==1: the doc rule — a single stale disconnected record is NEVER collected.
    br5 = S.Bridge(token=TOKEN, log_path=tmp / "ev_gc1.log")
    solo = FakeWS("solo")
    t_solo = await connect_ext(br5, solo, cid="solo1", label="Solo")
    solo.die()
    await settle()
    br5.ext_clients["solo1"].disconnected_at = time.time() - 90 * 60
    if has_gc:
        await br5._gc_ext_records()
        check("T4 N==1: stale disconnected record NOT GC'd (doc rule, behavior untouched)",
              "solo1" in br5.ext_clients, sorted(br5.ext_clients))
    for t in (t_old, t_keep, t_solo):
        t.cancel()

    # ==================== T5: additive status ====================
    br6 = S.Bridge(token=TOKEN, log_path=tmp / "ev_status.log")
    w = FakeWS("work")
    t_w = await connect_ext(br6, w, cid="cid-work", label="Work profile")
    await feed_attach(br6, w, 701)
    for rid_i, cid_x in enumerate(("cid-x", "cid-y")):
        x = FakeWS(cid_x)
        await connect_ext(br6, x, cid=cid_x, label=f"Refused {rid_i}")
        await settle()
    lg6 = FakeWS("legacy6")
    t_lg6 = await connect_ext(br6, lg6, cid=None, label=None, version="0.9.87")
    await lg6.feed({"t": "gate_state", "mode": "ask", "allowlist": []})
    await settle()
    cli6 = FakeWS("cli6")
    t_cli6 = await connect_cli(br6, cli6)
    st = await get_status(br6, cli6)
    LEGACY_KEYS = {"t", "ext_connected", "panel_connected", "panel_idle_s", "ext_name",
                   "ext_mode", "ext_client", "clients", "ext_refused", "gate",
                   "ext_last_seen", "ext_idle_s", "tab_count", "tabs", "tab_leases", "time"}
    check("T5 every legacy status key still present",
          st is not None and LEGACY_KEYS <= set(st),
          f"missing={LEGACY_KEYS - set(st or {})}")
    # v0.9.97 contract re-point (was: id == "" — under the old "last hello wins" rule the
    # LEGACY record was primary here). Sticky primary: the compat view stays with the
    # first-connected live browser (cid-work); the legacy slot is still listed in
    # ext_clients below — nothing about legacy connectivity changed.
    check("T5 ext_client names the STICKY primary record (first live hello, not last)",
          st is not None and st.get("ext_client", {}).get("id") == "cid-work", f"{st and st.get('ext_client')}")
    check("T5 additive connected_count = live ext records",
          st is not None and st.get("connected_count") == 2, f"{st and st.get('connected_count')}")
    rows = (st or {}).get("ext_clients") or []
    by_id = {r.get("id"): r for r in rows}
    check("T5 ext_clients lists BOTH records incl. fields {id,label,connected,tab_count,gate,idle_s}",
          "cid-work" in by_id and "" in by_id
          and by_id["cid-work"].get("label") == "Work profile"
          and by_id["cid-work"].get("connected") is True
          and by_id["cid-work"].get("tab_count") == 1
          and by_id["cid-work"].get("gate") is False
          and isinstance(by_id["cid-work"].get("idle_s"), float)
          and by_id[""].get("connected") is True
          and by_id[""].get("gate") is True,   # gate_state pushed on the legacy socket
          rows)
    refs = (st or {}).get("ext_refusals") or []
    check("T5 ext_refusals ring carries BOTH refusals",
          {"cid-x", "cid-y"} <= {r.get("id") for r in refs}, refs)
    check("T5 legacy ext_refused key keeps the LAST refusal (unchanged shape)",
          st is not None and (st.get("ext_refused") or {}).get("id") == "cid-y"
          and "age_s" in st["ext_refused"], f"{st and st.get('ext_refused')}")
    # ring cap: 5
    if hasattr(br6, "ext_refusals"):
        for zid in ("z1", "z2", "z3"):
            br6.ext_refusals.append({"id": zid, "label": "", "held_by": "w", "at": time.time()})
        st2 = await get_status(br6, cli6)
        check("T5 ext_refusals ring capped at 5 (oldest dropped)",
              st2 is not None and len(st2.get("ext_refusals") or []) == 5
              and st2["ext_refusals"][-1]["id"] == "z3",
              st2 and st2.get("ext_refusals"))
    else:
        check("T5 Bridge.ext_refusals ring exists", False, "attr missing pre-fix")
    for t in (t_w, t_lg6, t_cli6):
        t.cancel()

    print(f"\n{PASS} passed, {FAIL} failed")
    return FAIL


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
