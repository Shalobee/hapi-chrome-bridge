#!/usr/bin/env python3
"""Fake hermes CLI for bridge tests. Emits stream-json events like the real one."""
import sys, time, json, os
args = sys.argv[1:]
text = ""
# M4 lock-down fold (2026-10-24): production argv is now the runner shape (--prompt/--model);
# -q/-m kept as fallback so the fake tracks whichever template hermes.yaml carries.
if "--prompt" in args:
    text = args[args.index("--prompt") + 1]
elif "-q" in args:
    text = args[args.index("-q") + 1]
if os.environ.get("FAKE_HERMES_FAIL"):   # v0.9.42 T26: non-zero exit WITH stderr — exercises the capture path (the T4 incident shape)
    sys.stderr.write(os.environ["FAKE_HERMES_FAIL"] + "\n")
    sys.exit(3)
delay = float(os.environ.get("FAKE_HERMES_DELAY", "0.2"))
slow = os.environ.get("FAKE_HERMES_SLOW") == "1"
hold = float(os.environ.get("FAKE_HERMES_HOLD", "4"))
time.sleep(delay)
print(json.dumps({"type": "tool_use", "name": "terminal",
                  "input": {"command": f"echo {text[:30]}"}}), flush=True)
time.sleep(0.05)
if slow:
    print(json.dumps({"type": "text", "text": "partial work done"}), flush=True)
    time.sleep(hold)   # stay alive so stop/steer can hit it
# v0.9.32: echo the model pick back in the result text so tests can prove argv end-to-end
extra = ""
if "--model" in args:
    extra = f" [model={args[args.index('--model') + 1]}"
    if "--provider" in args:
        extra += f" provider={args[args.index('--provider') + 1]}"
    extra += "]"
elif "-m" in args:
    extra = f" [model={args[args.index('-m') + 1]}"
    if "--provider" in args:
        extra += f" provider={args[args.index('--provider') + 1]}"
    extra += "]"
print(json.dumps({"type": "text", "text": f"fake reply to: {text}"}), flush=True)
print(json.dumps({"type": "result", "text": f"final answer for: {text}{extra}",
                  "session_id": "sess-fake-1"}), flush=True)
