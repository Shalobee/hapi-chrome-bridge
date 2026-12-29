#!/usr/bin/env python3
"""tests_takeover.py — v0.9.98 F1: bridge passthrough for the in-page Take over pause.

Asserts (fails against pre-fix HEAD — the tab_paused frame type, the paused_tabs status
fields, the --no-banner frame passthrough, and the tab_paused error rendering are absent):
  * {t:"tab_paused"} from the extension ingests onto the SENDING browser's ExtClient
    record (per-record: two browsers report independently — M2a), and a tab_paused audit
    event lands in the events log;
  * `status` surfaces top-level paused_tabs AND a paused_tabs row per ext_clients entry;
  * pause state survives a socket blink on the same client_id (record outlives the ws);
  * CLI --no-banner rides the run FRAME as banner:false (and is absent without it);
  * CLI turns a tab_paused result frame into a code-tagged nonzero exit with the
    tab_paused field in the structured payload;
  * hapi_mcp renders an explicit tab_paused line into the TEXT its clients see.

FakeWS cannot emit CDP events — the SW-facing binding/bundle contract lives in
tests_banner.js; that split is by design (plan Test plan).

Run: python3 tests/tests_takeover.py
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import server as S  # noqa: E402
import hapi_cli  # noqa: E402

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

    def feed(self, frame):
        self.inbox.put_nowait(json.dumps(frame))


def hello_ext(cid="aaa", label="Work profile", version="0.9.97"):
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
        if br.ext_ws is ws or ws.closed is not None:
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


async def feed_attach(br, ws, tab_id):
    ws.feed({"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": "https://x.test/",
             "origin": "https://x.test", "agent": ""})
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
    cli.feed({"t": "status"})
    for _ in range(200):
        if any(f.get("t") == "status" for f in cli.sent[before:]):
            break
        await asyncio.sleep(0.01)
    return next((f for f in reversed(cli.sent) if f.get("t") == "status"), None)


# ---- in-process CLI loopback (same pattern as tests_typevis.py) ----
FRAMES = []


class _CliFakeWS:
    def __init__(self, answer=None):
        self._inbox = []
        self._answer = answer or {}

    async def send(self, raw):
        frame = json.loads(raw)
        FRAMES.append(frame)
        if frame.get("t") == "hello":
            self._inbox.append(json.dumps({"t": "welcome", "tab_count": 0}))
        elif frame.get("t") == "run":
            if self._answer:
                self._inbox.append(json.dumps({**self._answer, "id": frame["id"]}))
            else:
                self._inbox.append(json.dumps({"t": "result", "id": frame["id"], "ok": True,
                                               "data": {"ok": True}}))

    async def recv(self):
        return self._inbox.pop(0) if self._inbox else json.dumps({"t": "pong"})

    async def close(self):
        pass


@contextlib.asynccontextmanager
async def _fake_connect(url, **kw):
    ws = _CliFakeWS(answer=_fake_connect.answer)
    try:
        yield ws
    finally:
        await ws.close()


def cli(*argv, answer=None):
    FRAMES.clear()
    _fake_connect.answer = answer or {}
    real_connect = hapi_cli.websockets.connect
    hapi_cli.websockets.connect = _fake_connect
    argv_backup = sys.argv
    sys.argv = ["hapi", *argv]
    err = None
    try:
        rc = hapi_cli.main()
    except SystemExit as e:
        rc = e.code
    except hapi_cli.HapiError as e:
        rc, err = 1, e
    finally:
        hapi_cli.websockets.connect = real_connect
        sys.argv = argv_backup
    runs = [f for f in FRAMES if f.get("t") == "run"]
    return rc, (runs[0] if runs else None), err


def cli_tests() -> int:
    """Synchronous CLI/MCP contracts — must run OUTSIDE the bridge event loop
    (hapi_cli.main() calls asyncio.run internally; same split as tests_typevis.py)."""
    # ==================== T6: CLI --no-banner rides the run frame ====================
    rc, fr, _ = cli("click", "--tab", "999999", "--selector", "#x")
    check("T6 run frame carries no banner key by default",
          fr is not None and "banner" not in fr, f"rc={rc} frame={fr}")
    # v0.9.112: presence is enforced — --no-banner is a NO-OP. The run frame must
    # NEVER carry banner:false (that suppression path is gone); the flag may still
    # ride as a key, but the banner itself is always on. Pin the doctrine.
    rc, fr, _ = cli("click", "--tab", "999999", "--selector", "#x", "--no-banner")
    check("T6 --no-banner cannot suppress the frame banner (v0.9.112 doctrine)",
          fr is not None and fr.get("banner") is not False,
          f"rc={rc} frame={fr}")
    rc, fr, _ = cli("scroll", "--tab", "999999", "--dy", "100")   # leak guard: the PREVIOUS call had --no-banner
    check("T6 --no-banner never leaks into the next call",
          fr is not None and "banner" not in fr, f"frame={fr}")

    # ==================== T7: CLI renders tab_paused machine-readably ====================
    rc, fr, err = cli("click", "--tab", "999999", "--selector", "#x",
                      answer={"t": "result", "ok": False, "code": "tab_paused",
                              "tab_paused": True, "error": "tab_paused: the user clicked Take over"})
    check("T7 tab_paused exits nonzero with the structured payload",
          rc != 0 and err is not None and err.data.get("tab_paused") is True
          and err.data.get("code") == "tab_paused", f"rc={rc} err={err and err.data}")

    # ==================== T8: MCP text rendering (source-shape contract) ====================
    root = Path(__file__).resolve().parent.parent
    mcp_src = (root / "bridge" / "hapi_mcp.py").read_text(encoding="utf-8")
    check("T8 hapi_mcp names tab_paused in the TEXT render path",
          "tab_paused" in mcp_src and "took over" in mcp_src and "Resume" in mcp_src,
          "explicit render line missing")
    return 1 if FAIL else 0


async def bridge_tests() -> int:
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")
    os.environ["HAPI_MAX_BROWSERS"] = "4"   # M2a cap is 1 by default — T5 needs two live records

    # ==================== T1: per-record ingest + audit event ====================
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev_takeover.log")
    ext = FakeWS("ext")
    t_ext = await connect_ext(br, ext, cid="cid-a", label="Box A")
    await feed_attach(br, ext, 101)
    ext.feed({"t": "tab_paused", "tabId": 101, "paused": True})
    await settle()
    rec = br.ext_clients.get("cid-a")
    check("T1 tab_paused ingests onto the SENDING record", rec is not None and rec.paused_tabs == {101},
          getattr(rec, "paused_tabs", None))
    ev = events(br, "tab_paused")
    check("T1 tab_paused audit event {tabId, paused, client}",
          bool(ev) and ev[-1].get("tabId") == 101 and ev[-1].get("paused") is True
          and ev[-1].get("client") == "cid-a", ev)

    # ==================== T2: status surfaces it (top-level + per-client row) ====================
    cli_ws = FakeWS("cli")
    t_cli = await connect_cli(br, cli_ws)
    st = await get_status(br, cli_ws)
    check("T2 status.paused_tabs = [101]", st is not None and st.get("paused_tabs") == [101], st)
    rows = {r.get("id"): r for r in (st or {}).get("ext_clients", [])}
    check("T2 ext_clients row carries paused_tabs [101]",
          "cid-a" in rows and rows["cid-a"].get("paused_tabs") == [101], rows)

    # ==================== T3: resume clears it ====================
    ext.feed({"t": "tab_paused", "tabId": 101, "paused": False})
    await settle()
    check("T3 paused:false discards (resume path)", rec.paused_tabs == set(), rec.paused_tabs)
    st = await get_status(br, cli_ws)
    check("T3 status.paused_tabs back to []", st.get("paused_tabs") == [], st)

    # ==================== T4: pause survives a socket blink (record outlives ws) ====================
    ext.feed({"t": "tab_paused", "tabId": 101, "paused": True})
    await settle()
    check("T4 paused again", rec.paused_tabs == {101}, rec.paused_tabs)
    ext.die()
    await settle()
    t_ext.cancel()
    ext2 = FakeWS("ext2")
    t_ext2 = await connect_ext(br, ext2, cid="cid-a", label="Box A")
    check("T4 after reconnect the SAME record still carries the takeover",
          br.ext_clients["cid-a"].paused_tabs == {101}, br.ext_clients["cid-a"].paused_tabs)

    # ==================== T5: per-record independence (M2a: two browsers) ====================
    ext3 = FakeWS("ext3")
    t_ext3 = await connect_ext(br, ext3, cid="cid-b", label="Box B")
    await feed_attach(br, ext3, 202)
    ext3.feed({"t": "tab_paused", "tabId": 202, "paused": True})
    await settle()
    st = await get_status(br, cli_ws)
    rows = {r.get("id"): r for r in (st or {}).get("ext_clients", [])}
    check("T5 per-client rows independent (A keeps 101, B gains 202)",
          rows.get("cid-a", {}).get("paused_tabs") == [101] and rows.get("cid-b", {}).get("paused_tabs") == [202],
          {k: v.get("paused_tabs") for k, v in rows.items()})
    check("T5 legacy top-level follows the PRIMARY (sticky) record only",
          st.get("paused_tabs") == [101], st.get("paused_tabs"))   # sticky primary stays cid-a (M2 "sticky primary browser")
    for t in (t_cli, t_ext2, t_ext3):
        t.cancel()

    # ==================== T9: banner "<who>" agent name (MCP door) ====================
    # The CLI already stamps run frames with HAPI_TASK (frame["owner"] -> banner "<who>").
    # The MCP door shares hapi_cli._call; when the MCP process has no HAPI_TASK set,
    # hapi_mcp must name it "MCP agent" — and an explicit name must always win.
    os.environ.setdefault("HAPI_TOKEN", "throwaway-test-token")  # import-time token read only
    import hapi_cli as _hc
    import hapi_mcp as _hm
    _real = _hc._call
    seen: list[str] = []

    async def _fake_call(op, tab, a, timeout=10, client=None):
        seen.append(_hc.TASK)
        return {"ok": True}

    _hc._call = _fake_call
    try:
        _hc.TASK = ""
        await _hm._real_call("click", 1, {}, 5)
        check("T9 MCP op with no HAPI_TASK stamps banner who 'MCP agent'",
              seen == ["MCP agent"], seen)
        seen.clear()
        _hc.TASK = "pod-design"
        await _hm._real_call("click", 1, {}, 5)
        check("T9 explicit HAPI_TASK (agent name) always wins",
              seen == ["pod-design"], seen)
    finally:
        _hc._call = _real

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    rc_cli = cli_tests()                      # sync first — hapi_cli.main() owns its own loop
    rc_bridge = asyncio.run(bridge_tests())
    sys.exit(1 if (rc_cli or rc_bridge) else 0)
