#!/usr/bin/env python3
"""Fake `opencode` CLI for the bridge test suite (v0.9.61).

Emits the REAL opencode v1.19.4 JSONL envelope shapes (probed 2026-10-26 on the user's machine):
step_start → text (part.type=text, complete part) → step_finish (part.reason=stop), with a
top-level sessionID on every event and MILLISECOND timestamps. The opencode_turn_runner under
test must normalize exactly this wire format; if the real CLI's envelope changes, update BOTH
here and the runner (same contract as fake_agy.py / fake_claude.py).

Test controls:
  FAKE_OC_ARGV_FILE=<path>   dump {"argv": [...], "cwd": ...} there — argv assertions pin Kirk I2
                             (opencode v2 removed `run --dir`; the runner must rely on Popen cwd)
"""
import json
import os
import sys


def main() -> int:
    argv = sys.argv[1:]
    out_file = os.environ.get("FAKE_OC_ARGV_FILE", "")
    if out_file:
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump({"argv": argv, "cwd": os.getcwd()}, f)

    # The runner invokes `opencode run --format json ...` — the fake IS the binary, so strip the subcommand.
    rest = argv[1:] if argv and argv[0] == "run" else argv
    sid = ""
    if "-s" in rest:
        sid = rest[rest.index("-s") + 1]   # continuation — echo the mirror's id back on the wire
    else:
        sid = "fake-opencode-sid-new"       # new task — deterministic for assertions
    prompt = rest[-1]                       # the runner appends prompt+env-block as the LAST argv element

    def emit(obj: dict) -> None:
        print(json.dumps(obj, ensure_ascii=False), flush=True)

    ts = 1793050064239   # ms — opencode's wire uses milliseconds (the runner computes durations from these)
    final = f"Found one attached tab. (echo: {prompt[:40]})"
    emit({"type": "step_start", "timestamp": ts, "sessionID": sid,
          "part": {"id": "prt_fake1", "messageID": "msg_fake1", "sessionID": sid, "type": "step-start"}})
    emit({"type": "text", "timestamp": ts + 3000, "sessionID": sid,
          "part": {"id": "prt_fake2", "messageID": "msg_fake1", "sessionID": sid, "type": "text", "text": final}})
    emit({"type": "step_finish", "timestamp": ts + 3000, "sessionID": sid,
          "part": {"id": "prt_fake3", "reason": "stop", "messageID": "msg_fake1", "sessionID": sid}})
    return 0


if __name__ == "__main__":
    sys.exit(main())
