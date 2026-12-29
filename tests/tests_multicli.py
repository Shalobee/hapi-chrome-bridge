#!/usr/bin/env python3
"""Multi-CLI concurrency gate — per-socket result routing (v0.9.68 B).

Why this exists: the bridge used to hold a SINGLE self.cli_ws pointer; every one-shot
hapi_cli.py invocation registers as role "cli" and overwrote it, so an op's `result`
frame was forwarded to whichever CLI socket registered LAST. Two concurrent invocations
in the same second therefore stole each other's responses: the victim hung until its
45s asyncio timeout (rc=1) while the winner got both frames (its own + the misrouted
one, which it silently skips on id mismatch).

This script is the standing regression gate for that fix. It spawns THREE concurrent
hapi_cli.py invocations against the live bridge — two `get_text --tab <TAB>` on one tab
plus one `status` — and asserts ALL rc=0 with value-returning payloads (non-empty page
text, a real status frame). Pre-fix: at least one get_text victim times out (~45s) and
the script exits non-zero — if the `status` process registers last, BOTH results are
forwarded to its already-closed socket and both ops die. Post-fix: every result is routed
to the socket that sent its request, so registration order no longer matters — 3/3 PASS
regardless of timing.

Requires: bridge running (hapi-bridge.service), at least one attached tab with real page
content, extension connected. Read-only ops only — safe against a live browser session.

Usage:
  python3 tests_multicli.py --tab TABID [--rounds N]

Exit code = number of failed checks across all rounds (0 = all green).
"""
import argparse
import os
import json
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = [sys.executable, f"{HERE}/bridge/hapi_cli.py"]


def find_tab():
    p = subprocess.run(CLI + ["list"], capture_output=True, text=True, timeout=30)
    d = json.loads(p.stdout or "{}")
    tabs = d.get("tabs") or []
    if isinstance(tabs, dict):
        tabs = list(tabs.values())
    for t in tabs:
        tid = t.get("tab_id", t.get("tabId"))
        if tid is not None and (t.get("attached") is True or "attachedAt" in t):
            return int(tid)
    if tabs:
        return int(tabs[0].get("tab_id", tabs[0]["tabId"]))
    raise RuntimeError("no attached tab — attach one in the extension, or pass --tab")


def run_round(tab: int, overall_deadline_s: float = 75.0):
    """One concurrent batch: two get_text on `tab` + one status, all spawned at once.

    Returns (results, elapsed) where results is a list of (name, ok, detail)."""
    t0 = time.time()
    procs = {
        "op1 get_text": subprocess.Popen(CLI + ["get_text", "--tab", str(tab), "--max", "2000"],
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True),
        "op2 get_text": subprocess.Popen(CLI + ["get_text", "--tab", str(tab), "--max", "2000"],
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True),
        "status":       subprocess.Popen(CLI + ["status"],
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True),
    }
    results = []
    for name, p in procs.items():
        try:
            out, err = p.communicate(timeout=overall_deadline_s)
        except subprocess.TimeoutExpired:
            p.kill()
            p.communicate()
            results.append((name, False, f"still running after {int(overall_deadline_s)}s (killed)"))
            continue
        rc = p.returncode
        out = (out or "").strip()
        err = (err or "").strip()
        if name == "status":
            try:
                d = json.loads(out) if out else {}
            except json.JSONDecodeError:
                d = {}
            ok = rc == 0 and d.get("t") == "status" and d.get("ext_connected") is True
            detail = (f"rc={rc} ext_connected={d.get('ext_connected')} tabs={len(d.get('tabs') or [])}"
                      if ok else f"rc={rc} out={out[:120]!r} err={err[-160:]!r}")
            results.append((name, ok, detail))
        else:
            # get_text payload is the page text itself, JSON-encoded (a string)
            try:
                text = json.loads(out) if out else None
            except json.JSONDecodeError:
                text = None
            if rc == 0 and isinstance(text, str) and len(text.strip()) > 0:
                results.append((name, True, f"rc={rc} {len(text)} chars of page text"))
            else:
                results.append((name, False, f"rc={rc} out={out[:120]!r} err={err[-160:]!r}"))
    return results, time.time() - t0


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tab", type=int, default=None, help="attached tabId (see `hapi list`)")
    ap.add_argument("--rounds", type=int, default=1,
                    help="repeat the concurrent batch N times (default 1; more rounds make a "
                         "pre-fix misroute harder to miss under load)")
    a = ap.parse_args()

    tab = a.tab or find_tab()
    rounds = max(1, a.rounds)
    print(f"multi-CLI gate: {rounds} round(s) x [get_text, get_text, status] on tab {tab}")

    all_results = []
    for r in range(rounds):
        results, elapsed = run_round(tab)
        tag = f"r{r + 1}" if rounds > 1 else ""
        for name, ok, detail in results:
            label = f"{name} {tag}".strip()
            all_results.append((label, ok))
            print(f"{'PASS' if ok else 'FAIL'}  {label:24s} {detail}")
        print(f"      (round {r + 1} took {elapsed:.1f}s)")

    failed = [n for n, ok in all_results if not ok]
    total = len(all_results)
    if total == 0:
        print("\nMULTICLI GATE: ERROR — no checks ran (harness bug); refusing a vacuous pass")
        sys.exit(1)
    print(f"\nMULTICLI GATE: {total - len(failed)}/{total} PASS" +
          (f" — FAILED: {failed}" if failed else "  (per-socket routing intact)"))
    sys.exit(len(failed))


if __name__ == "__main__":
    main()
