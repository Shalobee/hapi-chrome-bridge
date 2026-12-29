#!/usr/bin/env python3
"""tests_typevis.py — v0.9.98 F2: CLI/MCP plumbing for human-visible typing.

Asserts (fails against pre-fix HEAD):
  * CLI parsers accept --fast/--speed on type, type_in, type_focused, form_fill
    and --cadence on type_in/form_fill (--real-keys stays as a legacy no-op);
  * the wire frame carries fast/cadence/speed when set (and omits them when not);
  * MCP builders + tool schemas forward fast/cadence/speed for type_in + form_fill;
  * the MCP descriptions no longer sell real_keys as the opt-in path.

The CLI is driven IN-PROCESS through main() with websockets.connect patched by a
loopback fake: it records the exact run frame hapi_cli would put on the wire and
answers with a canned result — no socket, no Chrome.

Run: python3 tests/tests_typevis.py
"""
from __future__ import annotations

import contextlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "bridge"))
import hapi_cli  # noqa: E402
import hapi_mcp  # noqa: E402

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


# ---- loopback fake: capture the exact run frame, answer with a canned result ----
FRAMES = []


class _FakeWS:
    def __init__(self):
        self._inbox = []

    async def send(self, raw):
        frame = json.loads(raw)
        FRAMES.append(frame)
        if frame.get("t") == "hello":
            self._inbox.append(json.dumps({"t": "welcome", "tab_count": 0}))
        elif frame.get("t") == "run":
            self._inbox.append(json.dumps({"t": "result", "id": frame["id"], "ok": True,
                                           "data": {"typed": True, "via": "fake"}}))

    async def recv(self):
        return self._inbox.pop(0) if self._inbox else json.dumps({"t": "pong"})

    async def close(self):
        pass


@contextlib.asynccontextmanager
async def _fake_connect(url, **kw):
    ws = _FakeWS()
    try:
        yield ws
    finally:
        await ws.close()


def cli(*argv):
    """Run hapi_cli.main() with argv (minus program name); return rc + the run frame sent."""
    FRAMES.clear()
    real_connect = hapi_cli.websockets.connect
    hapi_cli.websockets.connect = _fake_connect
    argv_backup = sys.argv
    sys.argv = ["hapi", *argv]
    try:
        rc = hapi_cli.main()
    except SystemExit as e:   # argparse reject (rc=2) must surface as a FAIL, not kill the suite
        rc = e.code
    finally:
        hapi_cli.websockets.connect = real_connect
        sys.argv = argv_backup
    runs = [f for f in FRAMES if f.get("t") == "run"]
    return rc, (runs[0] if runs else None)


def main() -> int:
    # ---- CLI parsers + wire frame: all four typed verbs ----
    rc, fr = cli("type", "--tab", "999999", "--selector", "#x", "--text", "hi", "--fast", "--speed", "2.5")
    check("T1 type accepts --fast/--speed", fr is not None, f"rc={rc}")
    check("T2 type wire frame carries fast+speed (cadence only when set; extension key is speed)",
          fr is not None and fr["op"] == "type"
          and fr["args"].get("fast") is True and fr["args"].get("speed") == 2.5,
          f"frame={fr}")

    rc, fr = cli("type", "--tab", "999999", "--selector", "#x", "--text", "hi")
    check("T3 type without flags omits fast/speed/cadence",
          fr is not None and "fast" not in fr["args"] and "speed" not in fr["args"] and "cadence" not in fr["args"],
          f"frame={fr}")

    rc, fr = cli("type_focused", "--tab", "999999", "--text", "hi", "--fast", "--speed", "0")
    check("T4 type_focused accepts --fast/--speed (speed 0 rides)",
          fr is not None and fr["op"] == "type_focused"
          and fr["args"].get("fast") is True and fr["args"].get("speed") == 0.0,
          f"frame={fr}")

    rc, fr = cli("type_in", "--tab", "999999", "--selector", "#x", "--text", "hi",
                 "--fast", "--speed", "1.5", "--cadence", "0.8")
    check("T5 type_in accepts --fast/--speed/--cadence",
          fr is not None and fr["op"] == "type_in"
          and fr["args"].get("fast") is True and fr["args"].get("speed") == 1.5 and fr["args"].get("cadence") == 0.8,
          f"frame={fr}")

    rc, fr = cli("type_in", "--tab", "999999", "--selector", "#x", "--text", "hi", "--real-keys")
    check("T6 type_in keeps legacy --real-keys accepted (no-op; real keys are default)",
          fr is not None and fr["op"] == "type_in",
          f"rc={rc}")

    rc, fr = cli("form_fill", "--tab", "999999",
                 "--fields", '[{"selector":"#a","text":"x","fast":true}]',
                 "--speed", "3", "--cadence", "0.5")
    check("T7 form_fill accepts --speed/--cadence + per-field fast rides",
          fr is not None and fr["op"] == "form_fill"
          and fr["args"].get("speed") == 3.0 and fr["args"].get("cadence") == 0.5
          and fr["args"]["fields"][0].get("fast") is True,
          f"frame={fr}")

    rc, fr = cli("form_fill", "--tab", "999999", "--fields", '[{"selector":"#a","text":"x"}]')
    check("T8 form_fill without flags omits speed/cadence",
          fr is not None and "speed" not in fr["args"] and "cadence" not in fr["args"],
          f"frame={fr}")

    # ---- MCP builders forward fast/cadence/speed ----
    op, tab, ta, to = hapi_mcp._b_type_in({"tab": 7, "selector": "#x", "text": "hi",
                                           "fast": True, "cadence": 0.5, "speed": 2.0})
    check("T9 MCP _b_type_in forwards fast/cadence/speed",
          op == "type_in" and ta.get("fast") is True and ta.get("cadence") == 0.5 and ta.get("speed") == 2.0,
          f"ta={ta}")

    op, tab, ff, to = hapi_mcp._b_form_fill({"tab": 7, "fields": [{"selector": "#a", "text": "x", "fast": True}],
                                             "cadence": 0.8, "speed": 1.5})
    check("T10 MCP _b_form_fill forwards cadence/speed + per-field fast rides",
          op == "form_fill" and ff.get("cadence") == 0.8 and ff.get("speed") == 1.5
          and ff["fields"][0].get("fast") is True,
          f"ff={ff}")

    # ---- MCP tool schemas advertise the new knobs ----
    src = (ROOT / "bridge" / "hapi_mcp.py").read_text(encoding="utf-8")
    ti = src.split('"hapi_type_in"', 1)[1].split("_b_type_in", 1)[0]
    ffseg = src.split('"hapi_form_fill"', 1)[1].split("_b_form_fill", 1)[0]
    for key in ('"fast"', '"cadence"', '"speed"'):
        check(f"T11 hapi_type_in schema has {key}", key in ti, ti[:200])
        check(f"T12 hapi_form_fill schema has {key}", key in ffseg, ffseg[:200])

    # ---- descriptions tell the truth about the new default ----
    check("T13 type_in description states the default + the fast opt-out",
          "default" in ti and "fast=true" in ti, ti[:200])
    check("T14 type_in description no longer sells real_keys=true as the opt-in",
          "real_keys=true fires" not in ti, ti[:200])

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
