#!/usr/bin/env python3
"""Fake `claude` CLI for the bridge test suite (v0.9.58).

Emits the REAL Claude Code v2.1.310 stream-json envelope shapes (probed 2026-10-25):
system/init → assistant content blocks (text + tool_use) → user tool_result block →
assistant final text → terminal result with cost. The claude_turn_runner under test must
normalize exactly this wire format; if the real CLI's envelope changes, update BOTH here and
the runner (same contract as fake_hermes.py for hermes).

Test controls:
  FAKE_CLAUDE_ARGV_FILE=<path>   dump sys.argv as JSON there (argv assertions: --session-id vs --resume)
  prompt containing "UNAUTH"     emit the exact unauthed envelope (assistant error event + is_error result)
"""
import json
import os
import sys
import time


def main() -> int:
    argv = sys.argv[1:]
    out_file = os.environ.get("FAKE_CLAUDE_ARGV_FILE", "")
    if out_file:
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump(argv, f)

    sid = ""
    if "--session-id" in argv:
        sid = argv[argv.index("--session-id") + 1]
    elif "--resume" in argv:
        sid = argv[argv.index("--resume") + 1]
    prompt = next((a for a in reversed(argv) if not a.startswith("-")), "")

    def emit(obj: dict) -> None:
        print(json.dumps(obj, ensure_ascii=False), flush=True)

    # system/init — session_id echoes what we were given (pinned or resumed)
    emit({"type": "system", "subtype": "init", "cwd": os.getcwd(), "session_id": sid,
          "model": "fake-claude-model", "tools": ["Bash", "Edit", "Read", "Write"],
          "permissionMode": "bypassPermissions", "claude_code_version": "2.1.310"})

    if "UNAUTH" in prompt:
        # Exact unauthed envelope captured 2026-10-25 (assistant error event + is_error result)
        emit({"type": "assistant",
              "message": {"role": "assistant", "model": "<synthetic>",
                          "content": [{"type": "text", "text": "Not logged in · Please run /login"}]},
              "session_id": sid, "error": "authentication_failed", "is_api_error_message": True})
        emit({"type": "result", "subtype": "success", "is_error": True,
              "result": "Not logged in · Please run /login", "session_id": sid,
              "duration_ms": 198, "total_cost_usd": 0, "num_turns": 1})
        return 0

    # Normal turn: text → tool round-trip (Bash via hapi_cli) → final text
    emit({"type": "assistant",
          "message": {"role": "assistant",
                      "content": [{"type": "text", "text": "Checking attached tabs"},
                                  {"type": "tool_use", "id": "toolu_fake1", "name": "Bash",
                                   "input": {"command": "python3 bridge/hapi_cli.py list"}}]},
          "session_id": sid})
    time.sleep(0.05)   # give the runner a real (tiny) duration to measure
    emit({"type": "user",
          "message": {"role": "user",
                      "content": [{"type": "tool_result", "tool_use_id": "toolu_fake1",
                                   "content": "tab 123: https://example.com/"}]}})
    final = f"Found one attached tab. (echo: {prompt[:40]})"
    emit({"type": "assistant",
          "message": {"role": "assistant", "content": [{"type": "text", "text": final}]},
          "session_id": sid})
    emit({"type": "result", "subtype": "success", "is_error": False, "result": final,
          "session_id": sid, "duration_ms": 42, "total_cost_usd": 0.01, "num_turns": 1})
    return 0


if __name__ == "__main__":
    sys.exit(main())
