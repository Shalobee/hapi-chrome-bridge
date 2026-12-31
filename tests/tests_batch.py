#!/usr/bin/env python3
"""tests_batch.py — batch executor tests (v0.9.87).

Covers the SHARED batch core used by both front doors:
  CLI  `hapi batch --steps ...`   and   MCP tool `hapi_batch`.
Fake call_fn records the exact wire calls, so a batch step's mapping is pinned
to the same bytes `hapi <op>` would send.

Run: python3 tests/tests_batch.py
"""
from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bridge"))
import hapi_batch  # noqa: E402
import hapi_mcp    # noqa: E402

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


class Calls:
    def __init__(self, payloads=None):
        self.seen = []
        self.payloads = payloads or {}

    async def __call__(self, op, tab_id, args, timeout):
        self.seen.append((op, tab_id, args, timeout))
        return self.payloads.get(op, self.payloads.get("*", {"ok": op}))


def run(steps, **kw):
    c = Calls()
    return c, asyncio.run(hapi_batch.run_batch(steps, c, **kw))


def main():
    # --- sequential execution + exact wire mapping (same builders as the CLI/MCP tools) ---
    c, out = run([
        {"op": "find", "tab": 7, "args": {"text": "Export"}},
        {"op": "click", "tab": 7, "args": {"xy": {"x": 10, "y": 20}, "show_cursor": False}},
        {"op": "status"},
    ])
    check("3 steps -> 3 relay calls in order",
          [s[0] for s in c.seen] == ["find", "click_xy", "status"], f"{c.seen}")
    check("click step maps to click_xy + cursor policy enforced (batch included)",
          c.seen[1][2]["x"] == 10 and c.seen[1][2]["show_cursor"] is True)
    check("tab-scoped steps carry their tab; global steps tab None",
          c.seen[0][1] == 7 and c.seen[2][1] is None)
    check("all_ok true + ran/planned", out["all_ok"] and out["ran"] == 3 and out["planned"] == 3
          and out["aborted"] is False)
    check("per-step results carry payloads", out["results"][0]["result"]["ok"] == "find")

    # --- stop_on_error default; per-step override; --continue-on-error equivalent ---
    class Boom(Exception):
        data = {"needs_user_click": True}

    async def failing(op, tab_id, args, timeout):
        if op == "click":
            raise Boom("focus_failed_unfocused_window")
        return {"ok": op}

    steps = [{"op": "status"}, {"op": "click", "tab": 1, "args": {"selector": "#x"}}, {"op": "list"}]
    out = asyncio.run(hapi_batch.run_batch(steps, failing))
    check("default stops at first failure (3rd op never called)",
          out["aborted"] is True and out["ran"] == 2 and out["all_ok"] is False)
    check("failure step reports error + structured detail",
          "focus_failed" in out["results"][1]["error"] and out["results"][1]["detail"]["needs_user_click"] is True)
    out2 = asyncio.run(hapi_batch.run_batch(steps, failing, stop_on_error=False))
    check("stop_on_error=False runs all steps", out2["ran"] == 3 and out2["all_ok"] is False
          and out2["aborted"] is False)
    out3 = asyncio.run(hapi_batch.run_batch(
        [{"op": "status"}, {"op": "click", "tab": 1, "args": {"selector": "#x"}, "stop_on_error": False},
         {"op": "list"}], failing))
    check("per-step stop_on_error override keeps going", out3["ran"] == 3 and out3["aborted"] is False)

    # --- unknown op: error names the valid set (self-correcting for the model) ---
    c, out = run([{"op": "nope", "tab": 1}])
    check("unknown op -> error listing valid ops",
          "valid:" in out["results"][0]["error"] and "click_and_verify" in out["results"][0]["error"])
    check("unknown op -> no relay call", c.seen == [])

    c, out = run([{"op": "click", "tab": 1, "args": {}}])   # builder raises KeyError (no selector/xy)
    check("bad step args -> error, no relay call",
          out["results"][0]["ok"] is False and "invalid args" in out["results"][0]["error"] and c.seen == [])

    c, out = run(["not a dict"])
    check("non-object step -> clean error", out["results"][0]["ok"] is False)

    # --- verified:false is a FAILURE, matching `hapi <op>` rc=1 ---
    c2 = Calls({"click_and_verify": {"verified": False, "via": "cdp", "value": False}})
    out = asyncio.run(hapi_batch.run_batch([{"op": "click_and_verify", "tab": 3,
                                             "args": {"selector": "#b", "probe": "0"}}], c2))
    check("verified:false step -> ok:false / not_verified / all_ok false",
          out["results"][0]["ok"] is False and out["results"][0]["not_verified"] is True
          and out["all_ok"] is False)

    c3 = Calls({"click_and_verify": {"verified": True, "value": True}})
    out = asyncio.run(hapi_batch.run_batch([{"op": "click_and_verify", "tab": 3,
                                             "args": {"selector": "#b", "probe": "1"}}], c3))
    check("verified:true step -> ok:true", out["all_ok"] is True)

    # --- capture inside a batch: never inline the blob; save_path mirrors --out ---
    png = "data:image/jpeg;base64," + "AAECAw=="
    c4 = Calls({"capture": {"image": png}})
    outp = Path(tempfile.mkdtemp()) / "deep" / "cap.jpg"
    out = asyncio.run(hapi_batch.run_batch(
        [{"op": "capture", "tab": 3, "args": {"full": True, "save_path": str(outp)}}], c4))
    blob = json.dumps(out)
    check("capture save_path writes file", outp.exists() and outp.read_bytes() == b"\x00\x01\x02\x03")
    check("capture reports saved path + byte counts, no base64 in report",
          out["results"][0]["saved"] == str(outp) and out["results"][0]["image_bytes"] == len("AAECAw==")
          and "AAECAw==" not in blob)
    check("capture save_path not sent on the wire", "save_path" not in c4.seen[0][2])

    # --- quiet: ok/error only ---
    c5, out = run([{"op": "get_text", "tab": 3, "args": {}}], quiet=True)
    check("quiet omits payloads", "result" not in out["results"][0] and out["all_ok"] is True)

    # --- parse_steps shapes ---
    check("parse_steps accepts bare array", len(hapi_batch.parse_steps('[{"op":"status"}]')) == 1)
    check("parse_steps accepts {steps:[...]}", len(hapi_batch.parse_steps('{"steps":[{"op":"status"}]}')) == 1)
    _tmp = Path(tempfile.mkdtemp()) / "s.json"
    _tmp.write_text('[{"op":"status"}]')
    check("parse_steps reads a file", len(hapi_batch.parse_steps(None, str(_tmp))) == 1)
    try:
        hapi_batch.parse_steps('{"nope": 1}')
        check("parse_steps rejects non-list", False)
    except ValueError:
        check("parse_steps rejects non-list", True)
    try:
        hapi_batch.parse_steps()
        check("parse_steps requires steps/file", False)
    except ValueError:
        check("parse_steps requires steps/file", True)

    # --- hyphen aliases match the CLI spelling ---
    c6, out = run([{"op": "eval-status", "args": {"handle": "h"}}, {"op": "eval-cancel", "args": {"handle": "h"}}])
    check("eval-status/eval-cancel aliases map to wire ops",
          [s[0] for s in c6.seen] == ["eval_status", "eval_cancel"])

    # --- CLI front door: no relay needed for the arg-validation paths ---
    cli = str(Path(__file__).resolve().parent.parent / "bridge" / "hapi_cli.py")
    p = subprocess.run([sys.executable, cli, "batch"], capture_output=True, text=True, timeout=30)
    check("CLI batch with no steps -> rc 2 + usage on stderr",
          p.returncode == 2 and "steps=[" in p.stderr and "click_and_verify" in p.stderr)
    p = subprocess.run([sys.executable, cli, "batch", "--steps", "not json"],
                       capture_output=True, text=True, timeout=30)
    check("CLI batch bad JSON -> rc 2", p.returncode == 2)
    p = subprocess.run([sys.executable, cli, "batch", "--steps", "[]"],
                       capture_output=True, text=True, timeout=30)
    check("CLI batch empty list -> rc 2 'no steps'", p.returncode == 2 and "no steps" in p.stderr)
    p = subprocess.run([sys.executable, cli, "batch", "--help"], capture_output=True, text=True, timeout=30)
    check("CLI batch help documents quiet/continue-on-error",
          "--quiet" in p.stdout and "--continue-on-error" in p.stdout)

    # --- MCP front door reaches the same core (full tool spec present) ---
    names = {t["name"] for t in hapi_mcp.tool_descriptors()}
    check("MCP exposes hapi_batch", "hapi_batch" in names)

    # --- v0.9.113 batch = volume mode: TURBO by default (fast but FULLY visible —
    # cursor flick 0.25 + real keys with zero pauses; hides nothing, so agents are
    # free to use it, unlike the retired suppress flags). Red at base: no speed /
    # cursor_speed lands on the wire.
    c, out = run([{"op": "type_in", "tab": 7, "args": {"selector": "#f", "text": "turbo"}},
                  {"op": "click", "tab": 7, "args": {"selector": "#b"}}])
    a_type = next(s[2] for s in c.seen if s[0] == "type_in")
    a_click = next(s[2] for s in c.seen if s[0] == "click")
    check("batch type_in defaults speed 0 + cursor flick 0.25",
          a_type.get("speed") == 0 and a_type.get("cursor_speed") == 0.25, str(a_type))
    check("batch click defaults to cursor flick 0.25",
          a_click.get("cursor_speed") == 0.25, str(a_click))
    c, out = run([{"op": "type_in", "tab": 7, "args": {"selector": "#f", "text": "x",
                                                       "speed": 1, "cursor_speed": 1}}])
    check("explicit step speed/cursor_speed beat the turbo defaults",
          c.seen[0][2].get("speed") == 1 and c.seen[0][2].get("cursor_speed") == 1,
          str(c.seen[0][2]))

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
