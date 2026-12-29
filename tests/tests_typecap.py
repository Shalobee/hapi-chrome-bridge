#!/usr/bin/env python3
"""tests_typecap.py — long-typing timeout fix + MCP fast/speed/clear passthrough.

Asserts (EVERY case FAILS against pre-fix HEAD 340f8f1):
  T1  hapi_cli.op_timeout scales a typing op's deadline by payload (and leaves
      non-typing ops at the flat base; fast ops keep the base; speed scales;
      form_fill sums field texts; a hard ceiling caps it);
  T2  CLI --timeout is accepted on the typing verbs and stays OFF the wire args;
  T3  a client deadline sends an op_cancel frame for the run's rid over the socket;
  T4  an op_cancel_result ack frame sharing the rid is NOT consumed as the result
      (pre-fix: any id-matching frame without ok = bogus 'unknown error' exit);
  T5  the timeout exit is a STRUCTURED HapiError (op_timeout + retry_contract +
      typed_so_far when the stopped result reports chars), not a raw TimeoutError;
  T6  bridge routes op_cancel to the OWNING browser and acks the CLI (forwarded);
  T7  unknown rid -> forwarded:false (no phantom cancels);
  T8  a different CLI socket can never cancel another driver's rid;
  T9  a CLI that VANISHES mid-op makes the bridge cancel the op extension-side
      (no zombie typist for a client that is gone);
  T10 resolved ops are not cancelled on disconnect, and ext op_cancel_ack lands
      in the audit log;
  T11 hapi_mcp._b_type_focused forwards fast/speed/cadence (pre-fix: DROPPED —
      the card's 'documented but no-op' defect) + payload-scaled timeout;
  T12 tool schemas: hapi_type_focused carries fast/speed/cadence, hapi_type_in
      carries clear (pin of the reviewed claim);
  T13 MCP end-to-end through handle(): args reach call_fn with fast/speed intact;
  T14 batch STEP_OPS: type_focused forwards fast; a type step's timeout scales;
  T15 hapi_retry.py refuses to auto-retry an op_timeout result (double-type guard).

Run: python3 tests/tests_typecap.py
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "bridge"))
os.environ.setdefault("HAPI_TOKEN", "test-token")   # hapi_cli reads TOKEN at import
# v0.9.106 B: the extra Bridge instances below must never touch the real client store.
os.environ["HAPI_CLIENTS_FILE"] = str(Path(tempfile.mkdtemp()) / "typecap-clients.json")
import server as hapi_server  # noqa: E402
import hapi_cli  # noqa: E402
import hapi_mcp  # noqa: E402
import hapi_batch  # noqa: E402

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


# ====================== sync: hapi_cli formula + loopback ======================
def t1_formula():
    try:
        ot = hapi_cli.op_timeout
    except AttributeError as e:
        check("T1 op_timeout exists", False, str(e))
        return
    check("T1 1000-char type scales past the old 45 s window",
          ot("type", {"text": "x" * 1000}) > 110, ot("type", {"text": "x" * 1000}))
    check("T1 fast keeps the flat base",
          ot("type_in", {"text": "x" * 5000, "fast": True}) == 45.0)
    check("T1 speed 2 halves the estimate above base",
          ot("type", {"text": "x" * 1000, "speed": 2}) < ot("type", {"text": "x" * 1000}))
    check("T1 speed 0 = real keys zero pauses (fast but not base)",
          45 < ot("type", {"text": "x" * 2000, "speed": 0}) < 150)
    check("T1 form_fill sums field texts (25-field ext cap mirrored)",
          ot("form_fill", {"fields": [{"text": "y" * 200} for _ in range(10)]}, base=120.0) > 200)
    check("T1 ceiling caps absurd payloads",
          ot("type", {"text": "x" * 100_000}) <= 1800.0)
    check("T1 non-typing ops untouched",
          ot("click", {"text": "x" * 5000}) == 45.0)
    # v0.9.106 B5 pins (pre-fix formula has neither term):
    _sent = ("word " * 4 + "x " * 44) * 5          # 240 chars, NO punctuation
    _punct = ("word. " * 4 + "x " * 43 + ". ") * 5  # 240 chars, 20 sentence ends
    check("B5 sentence-end surcharge counts .!?,;: after a prev char (inputcad parity)",
          ot("type", {"text": _punct}) - ot("type", {"text": _sent}) >= 20 * 0.3 - 1e-9,
          (ot("type", {"text": _punct}), ot("type", {"text": _sent})))
    check("B5 per-key CDP floor survives high speed",
          ot("type", {"text": "x" * 1000, "speed": 4}) >= 1000 * 0.04 + 20,
          ot("type", {"text": "x" * 1000, "speed": 4}))


FRAMES = []


class _ScriptedWS:
    """Loopback fake with a script driven by frame type:
      on_run: 'silence' (never answer a run) | 'stop_after_cancel' | 'ack_then_result'
    """
    def __init__(self, on_run="silence"):
        self._inbox = []
        self._on_run = on_run

    async def send(self, raw):
        frame = json.loads(raw)
        FRAMES.append(frame)
        if frame.get("t") == "hello":
            self._inbox.append(json.dumps({"t": "welcome", "tab_count": 0}))
        elif frame.get("t") == "run":
            self._rid = frame["id"]
            if self._on_run == "ack_then_result":
                self._inbox.append(json.dumps({"t": "op_cancel_result", "id": frame["id"],
                                               "forwarded": True}))
                self._inbox.append(json.dumps({"t": "result", "id": frame["id"], "ok": True,
                                               "data": {"typed": True}}))
            elif self._on_run == "browser_blip":
                # v0.9.106 B1 pin: the bridge's orphan sweep resolves the in-flight op
                # with a structured browser_disconnected frame (op verb named).
                self._inbox.append(json.dumps({
                    "t": "result", "id": frame["id"], "ok": False,
                    "code": "browser_disconnected", "op": frame.get("op"),
                    "browser_disconnected": True,
                    "retry_contract": "partial state — do NOT auto-retry",
                    "error": "the browser connection dropped mid-op"}))
        elif frame.get("t") == "op_cancel":
            if self._on_run == "stop_after_cancel":
                self._inbox.append(json.dumps({
                    "t": "result", "id": self._rid, "ok": True,
                    "data": {"typed": False, "chars": 12, "paused_midway": True,
                             "cancelled": True, "chars_requested": 1000}}))

    async def recv(self):
        if self._inbox:
            return self._inbox.pop(0)
        # Idle: block forever — the CLI's own wait_for(deadline) is the only way
        # this ends (that is exactly the timeout path under test).
        await asyncio.sleep(3600)
        return json.dumps({"t": "pong"})

    async def close(self):
        pass


def _conn_factory(on_run):
    @contextlib.asynccontextmanager
    async def _conn(url, **kw):
        ws = _ScriptedWS(on_run=on_run)
        try:
            yield ws
        finally:
            await ws.close()
    return _conn


def cli(argv, on_run="silence", cancel_wait=0.3):
    FRAMES.clear()
    real_connect = hapi_cli.websockets.connect
    real_wait = getattr(hapi_cli, "CANCEL_WAIT_S", None)   # pre-fix HEAD: absent — degrade, don't crash the suite
    hapi_cli.websockets.connect = _conn_factory(on_run)
    if real_wait is not None:
        hapi_cli.CANCEL_WAIT_S = cancel_wait
    argv_backup = sys.argv
    sys.argv = ["hapi", *argv]
    rc, err = None, None
    try:
        rc = hapi_cli.main()
    except SystemExit as e:
        rc = e.code
    except hapi_cli.HapiError as e:
        rc, err = 1, e
    except (TimeoutError, asyncio.TimeoutError) as e:
        rc, err = 99, e          # pre-fix shape: raw timeout escapes main()
    except Exception as e:       # pre-fix: op_timeout missing etc.
        rc, err = 98, e
    finally:
        hapi_cli.websockets.connect = real_connect
        if real_wait is not None:
            hapi_cli.CANCEL_WAIT_S = real_wait
        sys.argv = argv_backup
    runs = [f for f in FRAMES if f.get("t") == "run"]
    cancels = [f for f in FRAMES if f.get("t") == "op_cancel"]
    return rc, (runs[0] if runs else None), (cancels[0] if cancels else None), err


@contextlib.asynccontextmanager
async def _conn(on_run):
    ws = _ScriptedWS(on_run=on_run)
    try:
        yield ws
    finally:
        await ws.close()


def t2_t5_cli():
    rc, fr, _c, _e = cli(["type", "--tab", "9", "--selector", "#x",
                          "--text", "hello", "--timeout", "0.1"])
    check("T2 --timeout accepted by the type parser (rc != argparse-2)", rc != 2, f"rc={rc}")
    check("T2 --timeout stays OFF the wire args", fr is not None and "timeout" not in fr["args"], fr and fr["args"])

    rc, fr, cancel, err = cli(["type_in", "--tab", "9", "--selector", "#x",
                               "--text", "z" * 1000, "--timeout", "0.1"],
                              on_run="stop_after_cancel")
    check("T3 client deadline sends op_cancel for the run's rid",
          cancel is not None and fr is not None and cancel.get("id") == fr["id"],
          f"rc={rc} cancel={cancel}")
    check("T5 timeout exit is structured (op_timeout + typed_so_far + retry_contract)",
          isinstance(err, hapi_cli.HapiError) and err.data.get("op_timeout") is True
          and err.data.get("typed_so_far") == 12
          and err.data.get("chars_requested") == 1000
          and "retry" in err.data.get("retry_contract", "").lower(),
          f"rc={rc} err={getattr(err, 'data', err)}")

    rc, fr, _c, err = cli(["type_in", "--tab", "9", "--selector", "#x",
                           "--text", "z" * 50, "--timeout", "0.1"],
                          on_run="ack_then_result")
    check("T4 op_cancel_result ack (same rid) is not consumed as the result",
          rc == 0 and err is None, f"rc={rc} err={err}")

    rc, fr, cancel, err = cli(["type_focused", "--tab", "9", "--text", "z" * 10,
                               "--timeout", "0.1"], on_run="silence", cancel_wait=0.2)
    check("T5 no stopped result -> still structured, cancel_requested True",
         isinstance(err, hapi_cli.HapiError) and err.data.get("op_timeout") is True
          and err.data.get("cancel_requested") is True and "typed_so_far" not in err.data,
          f"rc={rc} err={getattr(err, 'data', err)}")


# ====================== async: bridge routing (FakeWS pattern) ======================
TOKEN = "test-token"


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


class _End:
    pass


END = _End()


def hello_ext(cid="cafe", label="Test box"):
    return {"t": "hello", "token": TOKEN, "name": "hapi-chrome-bridge", "version": "0.9.99",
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
    out = []
    if p and p.exists():
        for line in p.read_text().splitlines():
            try:
                d = json.loads(line)
            except Exception:
                continue
            if d.get("ev") == kind:
                out.append(d)
    return out


async def bridge_tests() -> int:
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")

    br = None
    try:
        br = hapi_server.Bridge(token=TOKEN, log_path=tmp / "ev_typecap.log")
    except Exception as e:
        check("bridge boots (import server)", False, str(e))
        return 1

    ext = FakeWS("ext")
    t_ext = await connect_ext(br, ext, cid="cafe")
    await feed_attach(br, ext, 101)
    cli_ws = FakeWS("cli")
    t_cli = await connect_cli(br, cli_ws)

    # ---- T6: run a type op, then cancel it through the bridge ----
    cli_ws.feed({"t": "run", "id": "r1", "tabId": 101, "op": "type_in",
                 "args": {"selector": "#x", "text": "y" * 1000}})
    await settle()
    run1 = next((f for f in ext.sent if f.get("t") == "run" and f.get("id") == "r1"), None)
    check("T6 run reaches the ext", run1 is not None, ext.sent)
    cli_ws.feed({"t": "op_cancel", "id": "r1"})
    await settle()
    oc = next((f for f in ext.sent if f.get("t") == "op_cancel" and f.get("id") == "r1"), None)
    check("T6 op_cancel forwarded to the OWNING browser", oc is not None, ext.sent[-4:])
    ack = next((f for f in cli_ws.sent
                if f.get("t") == "op_cancel_result" and f.get("id") == "r1"), None)
    check("T6 CLI gets op_cancel_result forwarded:true",
          ack is not None and ack.get("forwarded") is True, ack)
    ev = [e for e in events(br, "op_cancel") if e.get("id") == "r1"]
    check("T6 audit event op_cancel carries op name + forwarded",
          bool(ev) and ev[-1].get("op") == "type_in" and ev[-1].get("forwarded") is True, ev)

    # ---- T10: ext op_cancel_ack lands in the audit log ----
    ext.feed({"t": "op_cancel_ack", "id": "r1"})
    await settle()
    check("T10 ext op_cancel_ack audited", bool(events(br, "op_cancel_ack")), events(br, "op_cancel_ack"))

    # ---- T7: unknown rid never forwarded ----
    n_oc = sum(1 for f in ext.sent if f.get("t") == "op_cancel")
    cli_ws.feed({"t": "op_cancel", "id": "nope"})
    await settle()
    ack2 = next((f for f in cli_ws.sent
                 if f.get("t") == "op_cancel_result" and f.get("id") == "nope"), None)
    check("T7 unknown rid -> forwarded:false + reason",
          ack2 is not None and ack2.get("forwarded") is False and ack2.get("reason"), ack2)
    check("T7 unknown rid produced NO ext frame",
          sum(1 for f in ext.sent if f.get("t") == "op_cancel") == n_oc)

    # ---- T8: foreign CLI cannot cancel another driver's rid ----
    cli_ws.feed({"t": "run", "id": "r2", "tabId": 101, "op": "type",
                 "args": {"selector": "#x", "text": "hi"}})
    await settle()
    cli2 = FakeWS("cli2")
    t_cli2 = await connect_cli(br, cli2)
    cli2.feed({"t": "op_cancel", "id": "r2"})
    await settle()
    ack3 = next((f for f in cli2.sent
                 if f.get("t") == "op_cancel_result" and f.get("id") == "r2"), None)
    check("T8 foreign CLI cancel refused (unknown_or_foreign_rid)",
          ack3 is not None and ack3.get("forwarded") is False
          and ack3.get("reason") == "unknown_or_foreign_rid", ack3)

    # ---- T15/T9: resolved op NOT cancelled on disconnect; in-flight op IS ----
    ext.feed({"t": "result", "id": "r2", "ok": True, "data": {"typed": True}})
    await settle()
    n_oc = sum(1 for f in ext.sent if f.get("t") == "op_cancel")
    cli_ws.feed({"t": "run", "id": "r3", "tabId": 101, "op": "type_focused",
                 "args": {"text": "z" * 900}})
    await settle()
    cli_ws.die()                      # client VANISHES with r3 still in flight
    await settle()
    check("T15 resolved rid did NOT get cancelled on the same disconnect",
          all(f.get("id") != "r2" for f in ext.sent if f.get("t") == "op_cancel"))
    oc3 = next((f for f in ext.sent if f.get("t") == "op_cancel" and f.get("id") == "r3"), None)
    check("T9 vanished client -> bridge cancels the in-flight op extension-side",
          oc3 is not None, ext.sent[-4:])
    ev3 = [e for e in events(br, "op_cancel") if e.get("id") == "r3"]
    check("T9 client_disconnect audit with op name",
          bool(ev3) and ev3[-1].get("reason") == "client_disconnect"
          and ev3[-1].get("op") == "type_focused", ev3)

    for t in (t_ext, t_cli, t_cli2):
        t.cancel()
    return 0


# ====================== sync: MCP builders / schemas / handle ======================
def t11_t14_mcp():
    op, tab, ta, to = hapi_mcp._b_type_focused({"tab": 1, "text": "w" * 1000,
                                                "fast": True, "speed": 2, "cadence": 3})
    check("T11 _b_type_focused forwards fast/speed/cadence (pre-fix: DROPPED)",
          ta.get("fast") is True and ta.get("speed") == 2 and ta.get("cadence") == 3, ta)
    check("T11 fast type_focused keeps base timeout", to == 45.0, to)
    op, tab, ta, to = hapi_mcp._b_type_focused({"tab": 1, "text": "w" * 1000})
    check("T11 type_focused timeout scales with text", to > 110, to)

    props = hapi_mcp.TOOL_SPECS["hapi_type_focused"][1]["properties"]
    check("T12 hapi_type_focused schema exposes fast/speed/cadence",
          all(k in props for k in ("fast", "speed", "cadence")), list(props))
    props_in = hapi_mcp.TOOL_SPECS["hapi_type_in"][1]["properties"]
    check("T12 hapi_type_in schema exposes clear (pin)", "clear" in props_in, list(props_in))
    _op, _tab, ta_in, to_in = hapi_mcp._b_type_in({"tab": 1, "selector": "#a",
                                                   "text": "q" * 1000, "clear": False})
    check("T12 _b_type_in forwards clear:false + scales timeout",
          ta_in.get("clear") is False and to_in > 110, (ta_in, to_in))

    seen = {}

    async def fake_call(op, tab_id, args, timeout, client=None):
        seen.update(op=op, args=args, timeout=timeout)
        return {"typed": True}

    msg = {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
           "params": {"name": "hapi_type_focused",
                      "arguments": {"tab": 1, "text": "t" * 800, "fast": True, "speed": 0}}}
    resp = asyncio.run(hapi_mcp.handle(msg, fake_call))
    check("T13 MCP tools/call delivers fast/speed to call_fn (end-to-end)",
          resp.get("result") and seen.get("args", {}).get("fast") is True
          and seen.get("args", {}).get("speed") == 0
          and seen.get("timeout") == 45.0, (seen, resp))

    step_op, _st, step_args, step_to = hapi_batch.STEP_OPS["type_focused"](
        {"tab": 3, "text": "hello", "fast": True})
    check("T14 batch type_focused step forwards fast", step_args.get("fast") is True, step_args)
    _o, _t, _a, step_to2 = hapi_batch.STEP_OPS["type"](
        {"tab": 3, "selector": "#x", "text": "v" * 1000})
    check("T14 batch type step timeout scales with text", step_to2 > 110, step_to2)


def t15_retry():
    src = (ROOT / "hapi_retry.py").read_text(encoding="utf-8")
    i = src.find("op_timed_out")   # marker ONLY emitted on the refuse-to-retry path
    check("T15 hapi_retry refuses to auto-retry an op_timeout result",
          i != -1 and "return 1" in src[i - 600:i + 600] and "op_timeout" in src,
          "no op_timeout non-retry guard")


# ================= v0.9.106 B1/B2/B3: orphan-cancel, rid_op lifecycle, hello filter ==========
def t16_blip_frame_cli():
    """B1 (CLI half): the browser_disconnected error reaches hapi_cli STRUCTURED —
    code + op verb + retry_contract on stdout — so hapi_retry can apply the
    typing-verb non-retry decision (pre-fix: plain stderr line, no JSON)."""
    rc, fr, _c, err = cli(["type_in", "--tab", "9", "--selector", "#x",
                           "--text", "z" * 40], on_run="browser_blip")
    check("T16 browser_disconnected exit is structured (browser_disconnected + op + contract)",
          isinstance(err, hapi_cli.HapiError) and err.data.get("browser_disconnected") is True
          and err.data.get("op") == "type_in" and "retry" in str(err.data.get("retry_contract", "")).lower(),
          f"rc={rc} err={getattr(err, 'data', err)}")


async def bridge_b_tests():
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_MAX_BROWSERS"] = "2"     # T20 needs a real N=2 fleet (default cap is 1,
    br = hapi_server.Bridge(token=TOKEN, log_path=tmp / "ev_b.log")   # which would silently
    # refuse browser B and make the T20 pins vacuous at the pre-fix baseline).

    extA = FakeWS("extA")
    tA = await connect_ext(br, extA, cid="cidA", label="Browser A")
    await feed_attach(br, extA, 101)
    cli1 = FakeWS("cli1")
    tc1 = await connect_cli(br, cli1)

    # ---- T17 (B1): ext socket blip -> sweep CANCELS the still-running op before
    # failing the CLI (the SW survived; only the socket died). ----
    cli1.feed({"t": "run", "id": "r5", "tabId": 101, "op": "type_in",
               "args": {"selector": "#x", "text": "y" * 1000}})
    await settle()
    extA.die()                       # socket blip (SW survives)
    await settle()
    check("T17 blip orphan-marks the in-flight rid", "r5" in br.rid_orphan_at, list(br.rid_orphan_at))
    br.rid_orphan_at["r5"] -= 999    # past the grace, no sleeping in the suite
    await br._sweep_orphaned_rids()
    res5 = next((f for f in cli1.sent
                 if f.get("t") == "result" and f.get("id") == "r5"), None)
    check("T17 sweep still fails the CLI with browser_disconnected (M0 contract intact)",
          res5 is not None and res5.get("ok") is False
          and res5.get("code") == "browser_disconnected", res5)
    check("T17 the frame names the OP VERB (hapi_retry contract input)",
          res5 is not None and res5.get("op") == "type_in"
          and res5.get("browser_disconnected") is True, res5)

    # ---- T18 (B1, reconnect variant): a reconnect already restored the record's
    # socket — the cancel must reach the NEW socket so the surviving typist stops. ----
    extB = FakeWS("extB")
    tB = await connect_ext(br, extB, cid="cidA", label="Browser A")   # same browser reconnects
    await feed_attach(br, extB, 101)
    cli2 = FakeWS("cli2")
    tc2 = await connect_cli(br, cli2)
    cli2.feed({"t": "run", "id": "r6", "tabId": 101, "op": "type_focused",
               "args": {"text": "z" * 900}})
    await settle()
    extB.die()                       # blip #2
    await settle()
    extC = FakeWS("extC")
    tC = await connect_ext(br, extC, cid="cidA", label="Browser A")   # reconnected BEFORE the sweep
    await feed_attach(br, extC, 101)
    br.rid_orphan_at["r6"] -= 999
    await br._sweep_orphaned_rids()
    oc = next((f for f in extC.sent if f.get("t") == "op_cancel" and f.get("id") == "r6"), None)
    check("T18 reconnect-restored socket receives op_cancel for the surviving op",
          oc is not None, extC.sent[-4:])
    ev = [e for e in events(br, "op_cancel") if e.get("id") == "r6"]
    check("T18 cancel audited with op name + browser",
          bool(ev) and ev[-1].get("op") == "type_focused" and ev[-1].get("client") == "cidA", ev)

    # ---- T19 (B2): the NORMAL result path pops rid_op (pre-fix: leaked forever). ----
    cli2.feed({"t": "run", "id": "r7", "tabId": 101, "op": "type_in",
               "args": {"selector": "#x", "text": "hi"}})
    await settle()
    check("T19 dispatch records rid_op", br.rid_op.get("r7") == "type_in", br.rid_op)
    extC.feed({"t": "result", "id": "r7", "ok": True, "data": {"typed": True}})
    await settle()
    check("T19 answered rid fully popped from EVERY per-rid map (no rid_op leak)",
          all("r7" not in m for m in (br.rid_op, br.rid_client, br.cli_ws_by_rid, br.rid_orphan_at)),
          {"rid_op": list(br.rid_op), "rid_client": list(br.rid_client)})

    # ---- T20 (B3): BROWSER B's hello must not clear browser A's in-flight op's
    # bookkeeping (pre-fix: unconditional cli_pending.clear() + the other-browser
    # rid lost its disconnect-cancel future). Browser B FLAPS on purpose: its own
    # rid must still orphan-mark (M0/v0.9.103 behavior), A's must stay untouched. ----
    extD = FakeWS("extD")
    tD = await connect_ext(br, extD, cid="cidB", label="Browser B")   # second browser connects
    await feed_attach(br, extD, 201)
    cli3 = FakeWS("cli3")
    tc3 = await connect_cli(br, cli3)
    cli3.feed({"t": "run", "id": "r9", "tabId": 201, "op": "type_in", "client": "cidB",
               "args": {"selector": "#x", "text": "y" * 800}})      # routed to B
    await settle()
    check("T20 preflight: r9 routed to B with a live future", br.rid_op.get("r9") == "type_in"
          and br.rid_client.get("r9") == "cidB" and "r9" in br.cli_pending,
          (br.rid_op, br.rid_client))
    extD.die()                         # B blips
    await settle()
    check("T20 B's OWN rid orphan-marks on B's disconnect (M0 rule intact at N=2)",
          "r9" in br.rid_orphan_at, list(br.rid_orphan_at))
    extE = FakeWS("extE")
    tE = await connect_ext(br, extE, cid="cidB", label="Browser B")   # B REconnects
    await feed_attach(br, extE, 201)
    cli3.feed({"t": "run", "id": "r8", "tabId": 101, "op": "type_in", "client": "cidA",
               "args": {"selector": "#x", "text": "y" * 800}})       # routed to A (extC)
    await settle()
    check("T20 preflight: r8 routed to A with a live future", br.rid_op.get("r8") == "type_in"
          and "r8" in br.cli_pending, (br.rid_op, list(br.cli_pending)))
    extF = FakeWS("extF")
    tF = await connect_ext(br, extF, cid="cidB", label="Browser B")   # B flaps AGAIN mid-r8
    await feed_attach(br, extF, 201)
    check("T20 B's hello did NOT orphan A's in-flight rid", "r8" not in br.rid_orphan_at,
          list(br.rid_orphan_at))
    check("T20 B's hello did NOT clear A's in-flight future (cli_pending filtered by owner)",
          "r8" in br.cli_pending, list(br.cli_pending))
    _mark = len(extC.sent)           # only frames caused by THIS step
    cli3.die()                       # A's CLI vanishes with r8 unresolved
    await settle()
    oc8 = next((f for f in extC.sent[_mark:]
                if f.get("t") == "op_cancel" and f.get("id") == "r8"), None)
    check("T20 A's still-pending op IS cancelled when its CLI dies (future survived B's hello)",
          oc8 is not None, extC.sent[-4:])

    # ---- T21 (B1 targeting): the blip-cancel must reach the browser that RAN the op —
    # its restored socket — and never the other live browser. Insertion order is rigged
    # (browser B registers FIRST) so a bridge that just iterates ext_clients answers the
    # wrong browser: this pin fails on that shape. ----
    br2 = hapi_server.Bridge(token=TOKEN, log_path=tmp / "ev_b2.log")
    extB1 = FakeWS("extB1")
    tB1 = await connect_ext(br2, extB1, cid="cidB", label="Browser B")   # B registers FIRST
    await feed_attach(br2, extB1, 201)
    extA1 = FakeWS("extA1")
    tA1 = await connect_ext(br2, extA1, cid="cidA", label="Browser A")
    await feed_attach(br2, extA1, 101)
    cli4 = FakeWS("cli4")
    tc4 = await connect_cli(br2, cli4)
    cli4.feed({"t": "run", "id": "r10", "tabId": 101, "op": "type_in", "client": "cidA",
               "args": {"selector": "#x", "text": "y" * 900}})
    await settle()
    check("T21 preflight: r10 routed to A", br2.rid_client.get("r10") == "cidA", br2.rid_client)
    extA1.die()                          # A blips mid-typing (B stays connected)
    await settle()
    extA2 = FakeWS("extA2")
    tA2 = await connect_ext(br2, extA2, cid="cidA", label="Browser A")   # A reconnects
    await feed_attach(br2, extA2, 101)
    _markB = len(extB1.sent)
    br2.rid_orphan_at["r10"] -= 999
    await br2._sweep_orphaned_rids()
    oc10 = next((f for f in extA2.sent
                 if f.get("t") == "op_cancel" and f.get("id") == "r10"), None)
    check("T21 the blip-cancel reaches the OWNING browser's restored socket",
          oc10 is not None, extA2.sent[-4:])
    check("T21 the OTHER live browser never receives the foreign cancel",
          not [f for f in extB1.sent[_markB:]
               if f.get("t") == "op_cancel" and f.get("id") == "r10"], extB1.sent[_markB:])

    for t in (tA, tB, tC, tD, tE, tF, tc1, tc2, tc3, tB1, tA1, tA2, tc4):
        t.cancel()


def main() -> int:
    t1_formula()
    t2_t5_cli()                              # sync first — hapi_cli.main() owns its own loop
    t16_blip_frame_cli()
    asyncio.run(bridge_tests())
    asyncio.run(bridge_b_tests())
    t11_t14_mcp()
    t15_retry()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
