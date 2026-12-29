#!/usr/bin/env python3
"""tests_retry_timeout.py — v0.9.106 B4 (hapi_retry subprocess budget) + B1-retry pin.

The old hapi_retry.py had a HARD subprocess timeout of 150s: a payload-scaled CLI
deadline (up to 1800s for long typing) was killed mid-op by an uncaught
subprocess.TimeoutExpired — the CLI's own deadline never fired, so the op was
never cancelled extension-side (zombie typist), and the retry wrapper died with
a traceback. Pins (subprocess-run hapi_retry against a STUB CLI):

  P1 a slow CLI with --timeout 10 is NOT killed at 4s (scaled budget > deadline);
  P2 a hung CLI past its scaled budget exits with a structured cli_hung error,
     never a traceback;
  P3 the budget MIRRORS the hapi_cli formula (explicit --timeout respected;
     payload-scaled estimate >= the CLI deadline + headroom);
  P4 (B1) a browser_disconnected result on a TYPING verb is NOT retried —
     the wrapper refuses and surfaces the partial-state contract;
  P5 a browser_disconnected on a NON-typing verb stays retryable (transient).

Run: python3 tests/tests_retry_timeout.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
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


STUB = r'''
import argparse, json, os, sys, time
ap = argparse.ArgumentParser()
ap.add_argument("op"); ap.add_argument("--tab"); ap.add_argument("--text", default="")
ap.add_argument("--timeout", type=float, default=None)
ap.add_argument("--speed", type=float, default=None)
a, _ignored = ap.parse_known_args()
with open(os.environ["HAPI_STUB_LOG"], "a") as f:
    f.write(a.op + "\n")
time.sleep(float(os.environ.get("HAPI_STUB_SLEEP", "0")))
sys.stderr.write(os.environ.get("HAPI_STUB_ERR", "") )
sys.stdout.write(os.environ.get("HAPI_STUB_OUT", ""))
sys.exit(int(os.environ.get("HAPI_STUB_RC", "0")))
'''


def run_retry(stub_dir, argv, env_extra, timeout=60):
    env = dict(os.environ, **env_extra)
    return subprocess.run([sys.executable, str(ROOT / "hapi_retry.py"), *argv],
                          cwd=str(stub_dir), capture_output=True, text=True,
                          timeout=timeout, env=env)


def main() -> int:
    tmp = Path(tempfile.mkdtemp())
    (tmp / "bridge").mkdir()
    (tmp / "bridge/hapi_cli.py").write_text(STUB)
    log = tmp / "calls.log"
    base_env = {"HAPI_STUB_LOG": str(log), "HAPI_RETRIES": "3"}

    def calls():
        return log.read_text().split() if log.exists() else []

    # ---- P1: --timeout 10 -> budget >= 40s; a CLI that finishes in 4s SURVIVES
    # (pre-fix: flat 150 hard timeout does not kill this, but P1 pins the DIRECTION
    # cheaply; P2 is the fatal-shape pin). ----
    log.unlink(missing_ok=True)
    r = run_retry(tmp, ["type_in", "--tab", "1", "--text", "hi", "--timeout", "10"],
                  {**base_env, "HAPI_STUB_SLEEP": "4"})
    check("P1 CLI with --timeout 10 finishing in 4s succeeds (budget >= deadline)",
          r.returncode == 0 and calls() == ["type_in"], (r.returncode, r.stderr[:200], calls()))

    # ---- P2: hung CLI past its scaled budget -> structured cli_hung, NO traceback.
    # --timeout 1 -> budget 31; the stub sleeps 60. Pre-fix: budget 150 -> the
    # subprocess is NOT killed, the outer 60s harness timeout kills the wrapper
    # instead (or with a shorter sleep: TimeoutExpired traceback). We use
    # HAPI_STUB_SLEEP=60 with harness timeout 55: pre-fix the wrapper gets killed
    # by the HARNESS (no cli_hung line, exit -9/-1); post-fix the wrapper itself
    # kills the CLI at 31s and prints cli_hung. ----
    log.unlink(missing_ok=True)
    try:
        r = run_retry(tmp, ["type_in", "--tab", "1", "--text", "hi", "--timeout", "1"],
                      {**base_env, "HAPI_RETRIES": "1", "HAPI_STUB_SLEEP": "60"}, timeout=55)
        check("P2 hung CLI resolved by a structured cli_hung error (no traceback)",
              "cli_hung" in r.stderr and "Traceback" not in r.stderr
              and r.returncode == 1, (r.returncode, r.stderr[:300]))
    except subprocess.TimeoutExpired:
        check("P2 hung CLI resolved by a structured cli_hung error (no traceback)",
              False, "wrapper itself was hung past 55s (pre-fix: 150s budget swallows the 1s deadline)")

    # ---- P3: budget mirrors the payload formula: a 2000-char type (deadline
    # 2000*0.15+20 = 320s) must NOT be cut at 150s: stub sleeps 60s and succeeds
    # quickly — pre-fix budget 150 also survives 60s. So pin the FUNCTION directly. ----
    sys.path.insert(0, str(ROOT))
    import importlib.util
    spec = importlib.util.spec_from_file_location("hapi_retry_mod", ROOT / "hapi_retry.py")
    hr = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hr)
    if not hasattr(hr, "_subprocess_timeout"):
        check("P3 explicit --timeout respected (budget > deadline)", False,
              "hapi_retry has no _subprocess_timeout (pre-fix hard 150)")
        check("P3 payload-scaled budget covers a 2000-char CLI deadline (320s) + headroom", False)
        check("P3 non-typing op keeps a modest budget", False)
    else:
        check("P3 explicit --timeout respected (budget > deadline)",
              hr._subprocess_timeout(["--tab", "1", "--timeout", "1200"]) > 1200,
              hr._subprocess_timeout(["--tab", "1", "--timeout", "1200"]))
        b = hr._subprocess_timeout(["--tab", "1", "--text", "x" * 2000])
        check("P3 payload-scaled budget covers a 2000-char CLI deadline (320s) + headroom",
              b >= 350, b)
        check("P3 non-typing op keeps a modest budget",
              hr._subprocess_timeout(["--tab", "1", "--js", "x" * 500]) < 200,
              hr._subprocess_timeout(["--tab", "1", "--js", "x" * 500]))

    # ---- P4 (B1): browser_disconnected + typing op -> NOT retried. ----
    log.unlink(missing_ok=True)
    bd = json.dumps({"ok": False, "error": "the browser connection dropped mid-op",
                     "code": "browser_disconnected", "op": "type_in",
                     "browser_disconnected": True, "retry_contract": "inspect first"})
    r = run_retry(tmp, ["type_in", "--tab", "1", "--text", "hi"],
                  {**base_env, "HAPI_STUB_RC": "1", "HAPI_STUB_OUT": bd + "\n"})
    check("P4 browser_disconnected on a typing verb is NOT retried (double-type guard)",
          calls() == ["type_in"] and "not_retried" in r.stderr and r.returncode == 1,
          (calls(), r.stderr[:300]))

    # ---- P5: browser_disconnected on a NON-typing verb stays transient. ----
    log.unlink(missing_ok=True)
    bd2 = json.dumps({"ok": False, "error": "the browser connection dropped mid-op",
                      "code": "browser_disconnected", "op": "eval",
                      "browser_disconnected": True})
    r = run_retry(tmp, ["eval", "--tab", "1"],
                  {**base_env, "HAPI_STUB_RC": "1", "HAPI_STUB_OUT": bd2 + "\n"})
    check("P5 browser_disconnected on a non-typing verb stays retryable",
          len(calls()) >= 2 and "not_retried" not in r.stderr, (calls(), r.stderr[:200]))

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
