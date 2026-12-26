#!/usr/bin/env python3
"""hapi-retry: run a hapi_cli op, retrying until the extension is in a
connected window (SW-socket mode flaps every ~30s). Usage:
  python3 hapi_retry.py <op> --tab <id> [op-args...]
  e.g. python3 hapi_retry.py eval --tab 123 --js "document.title"
       python3 hapi_retry.py capture --tab 123 --out /tmp/x.jpg
"""
from __future__ import annotations
import re, subprocess, sys, time, json, os

# The hapi_cli verbs that TYPE (or fill fields) character by character. A failed
# run of these may have PARTIALLY applied — the no-auto-retry family.
TYPE_VERBS = ("type", "type_in", "type_focused", "form_fill")


def _subprocess_timeout(rest) -> float:
    """v0.9.106 B4: the CLI's client deadline is PAYLOAD-SCALED (up to 30 min for
    long typing). A flat subprocess timeout (the old hard 150s) KILLED the CLI
    mid-op — uncaught subprocess.TimeoutExpired, and worse: the CLI's own
    deadline never fired, so the op was never cancelled extension-side
    (zombie typist). Derive the subprocess budget from the CLI's deadline:
    explicit --timeout wins, else mirror hapi_cli.op_timeout's formula
    (n * 0.15/speed + 20 headroom, base 45, ceiling 1800 — see hapi_cli).
    Headroom past the deadline covers the CLI's cancel handshake + exit."""
    tmo = None
    for i, a in enumerate(rest):
        if a == "--timeout" and i + 1 < len(rest):
            try:
                tmo = float(rest[i + 1])
            except ValueError:
                pass
        elif a.startswith("--timeout="):
            try:
                tmo = float(a.split("=", 1)[1])
            except ValueError:
                pass
    if tmo is not None:
        return tmo + 30.0
    # Estimate only for verbs that actually scale (a non-typing op keeps the
    # flat base + headroom; the old 150s stayed there, so no regression).
    n = 0
    for i, a in enumerate(rest):
        if a in ("--text", "--js") and i + 1 < len(rest):
            n += len(rest[i + 1])
        elif a == "--fields" and i + 1 < len(rest):
            try:
                fs = json.loads(rest[i + 1])
                n += sum(len(str(f.get("text") or "")) for f in fs[:25] if isinstance(f, dict))
            except (ValueError, AttributeError):
                pass
    speed = 1.0
    for i, a in enumerate(rest):
        if a in ("--speed", "--cadence") and i + 1 < len(rest):
            try:
                speed = float(rest[i + 1])
            except ValueError:
                pass
    fast = "--fast" in rest
    if n and not fast:
        # Mirror hapi_cli.op_timeout (v0.9.106 B5 shape): per-char floor at high
        # speed + the sentence-end surcharge; an approximation is fine here
        # because everything lands inside +30s headroom and the ceiling.
        import re as _re
        text = ""
        for i, a in enumerate(rest):
            if a in ("--text", "--js") and i + 1 < len(rest):
                text = rest[i + 1]
        sur = len(_re.findall(r'(?<=.)[.!?,;:]', text))
        per_char = max(0.15 / max(speed, 0.01), 0.04)
        est = min(max(45.0, n * per_char + sur * 0.3 + 20.0), 1800.0)
    else:
        est = 45.0
    return est + 30.0


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print("usage: hapi_retry.py <op> --tab <id> [args]", file=sys.stderr)
        return 2
    op = args[0]
    rest = args[1:]
    max_tries = int(os.environ.get("HAPI_RETRIES", "12"))
    budget = _subprocess_timeout(rest)
    for i in range(1, max_tries + 1):
        try:
            r = subprocess.run([sys.executable, "bridge/hapi_cli.py", op, *rest],
                               capture_output=True, text=True, timeout=budget)
        except subprocess.TimeoutExpired:
            # v0.9.106 B4: the CLI outran even its scaled deadline (hung bridge).
            # Never let the exception escape — and be honest that the op may be
            # running: a hung CLI leaves the browser-side op alive.
            sys.stderr.write(
                f"cli_hung: {op} exceeded the {budget:.0f}s subprocess budget (bridge may be "
                "wedged). The op may be PARTIALLY applied — do NOT auto-retry; inspect the "
                "current state first.\n")
            return 1
        out = (r.stdout or "").strip()
        err = (r.stderr or "").strip()
        combined = out + err
        # op_timeout = the client deadline fired and the op was CANCELLED
        # extension-side, but it may have PARTIALLY applied. Retrying would
        # DOUBLE-TYPE / DOUBLE-SUBMIT: surface the structured error instead.
        if '"op_timeout": true' in combined or '"op_timeout":true' in combined:
            print(out, end="")
            sys.stderr.write("\nop_timed_out: cancel was requested but the op may be PARTIALLY "
                             "applied — NOT retrying (double-apply risk). Inspect the current "
                             "state first (typed_so_far is in the JSON above), then send the remainder.\n")
            return 1
        # v0.9.106 B1: browser_disconnected on a TYPING verb = same contract as
        # op_timeout. The socket blinked but the SW's typing loop may have SURVIVED
        # and still be typing (the bridge cancels it best-effort). Re-firing the
        # whole payload into a half-typed field DOUBLE-TYPES it: refuse.
        m_op = re.search(r'"op"\s*:\s*"([a-z_]+)"', combined)
        verb = m_op.group(1) if m_op else op
        if ('"browser_disconnected": true' in combined
                or '"browser_disconnected":true' in combined) and verb in TYPE_VERBS:
            print(out, end="")
            sys.stderr.write("\nnot_retried: browser socket dropped mid-typing (the browser "
                             "side may still be running the op) — NOT retrying the whole "
                             "payload (double-typing risk). Inspect the current state first, "
                             "then send the remainder.\n")
            return 1
        # success = exit 0 and no "extension not connected" / "not attached"
        if r.returncode == 0 and "not connected" not in combined and "not attached" not in combined:
            # (the old `json.dumps(r)` crashed on an empty-outcome CLI: a
            #  CompletedProcess is not JSON-serializable — emit a plain summary)
            print(out if out else json.dumps({"ok": True, "rc": 0, "op": op}))
            return 0
        # transient? retry
        if "not connected" in combined or r.returncode != 0:
            sys.stderr.write(f"[retry {i}/{max_tries}] {err[:120] or out[:120]}\n")
            time.sleep(2.5)
            continue
        # real error (not transient) -> surface and stop
        print(out, end="")
        print(err, file=sys.stderr, end="")
        return r.returncode or 1
    sys.stderr.write("gave up after retries\n")
    return 3

if __name__ == "__main__":
    sys.exit(main())
