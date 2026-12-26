#!/usr/bin/env python3
"""Fake `agy` CLI for the bridge test suite (v0.9.59).

Emits the REAL Antigravity CLI v1.4.7 stream-json envelope shapes (probed 2026-10-25):
init → step_update user_input DONE → agent_response text_delta fragments → tool ACTIVE/DONE pair
(tool_info.output rides on the DONE event) → terminal result with usage. The antigravity_turn_runner
under test must normalize exactly this wire format; if the real CLI's envelope changes, update BOTH
here and the runner (same contract as fake_claude.py for claude).

Test controls:
  FAKE_AGY_ARGV_FILE=<path>   dump sys.argv as JSON there (argv assertions: --conversation present/absent)
  prompt containing "UNAUTH"  emit the exact unauthed envelope — a BARE {"status":"ERROR",...} object
                              with no event key, captured verbatim from an unauthenticated v1.4.7 run
"""
import json
import os
import sys
import time


def main() -> int:
    argv = sys.argv[1:]
    out_file = os.environ.get("FAKE_AGY_ARGV_FILE", "")
    if out_file:
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump(argv, f)

    cid = ""
    if "--conversation" in argv:
        cid = argv[argv.index("--conversation") + 1]   # continuation — echo the mirror's id back
    else:
        cid = "fake-agy-cid-new"                        # new task — deterministic for assertions
    prompt = argv[argv.index("-p") + 1]                 # agy's -p takes its value as the NEXT arg (probed v1.4.7)

    def emit(obj: dict) -> None:
        print(json.dumps(obj, ensure_ascii=False), flush=True)

    usage = {"input_tokens": 6701, "output_tokens": 26, "thinking_tokens": 25,
             "cache_read_tokens": 0, "total_tokens": 6727}

    if "UNAUTH" in prompt:
        # Exact unauthed envelope captured 2026-10-25 (bare object — NO event key)
        emit({"conversation_id": "", "status": "ERROR", "response": "",
              "error": "authentication failed or timed out", "duration_seconds": 0, "num_turns": 0,
              "usage": {"input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0,
                        "cache_read_tokens": 0, "total_tokens": 0}})
        return 0

    # Normal turn: init → user_input → text fragment → tool round-trip (run_command via hapi_cli)
    # → final text fragments → terminal result. Shapes match the probed v1.4.7 wire byte-for-byte
    # in structure (ids/tokens are fakes).
    emit({"event": "init", "conversation_id": cid,
          "init": {"cwd": os.getcwd(), "tools": ["run_command", "view_file", "write_to_file"],
                   "permission_mode": "request-review"}})
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 0, "state": "DONE",
                          "step_type": "user_input"}})
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 1, "state": "ACTIVE",
                          "step_type": "agent_response", "text_delta": "Checking attached tabs"}})
    time.sleep(0.05)   # give the runner a real (tiny) duration to measure on the tool pair
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 2, "state": "ACTIVE",
                          "step_type": "tool", "tool_name": "run_command",
                          "tool_info": {"name": "run_command",
                                        "parameters": {"CommandLine": "python3 bridge/hapi_cli.py list"}}}})
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 2, "state": "DONE",
                          "step_type": "tool", "tool_name": "run_command", "duration_seconds": 0.05,
                          "tool_info": {"name": "run_command",
                                        "parameters": {"CommandLine": "python3 bridge/hapi_cli.py list"},
                                        "output": "Command exited with code 0.\n\n"
                                                   "Command output:\ntab 123: https://example.com/\r\n"}}})
    final = f"Found one attached tab. (echo: {prompt[:40]})"
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 3, "state": "ACTIVE",
                          "step_type": "agent_response", "text_delta": final}})
    emit({"event": "step_update",
          "step_update": {"conversation_id": cid, "step_index": 3, "state": "DONE",
                          "step_type": "agent_response", "text_delta": "\n",
                          "duration_seconds": 2.05, "usage": usage}})
    emit({"event": "result",
          "result": {"conversation_id": cid, "status": "SUCCESS", "response": final + "\n",
                     "duration_seconds": 4.21, "num_turns": 1, "usage": usage}})
    return 0


if __name__ == "__main__":
    sys.exit(main())
