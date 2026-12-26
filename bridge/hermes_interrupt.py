#!/usr/bin/env python3
"""v0.9.44: stop an in-flight hermes turn via the gateway's own session.interrupt RPC.

Why not just kill the daemon? SIGTERM triggers a graceful DRAIN that waits for the in-flight
turn to finish NATURALLY (observed 2026-10-22: 3 min on a terminal tool loop) — LM Studio keeps
churning and new messages are rejected with "Gateway draining: not_ready" until it ends. The
gateway's own Stop button uses session.interrupt instead: the turn is cancelled immediately and
the daemon stays warm, so the next message starts instantly (no drain race, no cold start).

Protocol note (learned live 2026-10-22): session-scoped RPCs go through the gateway's Authority
layer, which fences every mutation on an execution generation: `session.interrupt` without a
matching `execution_generation` param is refused RuntimeStoreError('stale_generation') even for a
live in-flight turn. The TUI gets that value from its resume payload — so do we: session.resume
first (lightweight, omit_messages), read execution_generation + running off the reply, then
interrupt with it. Resuming an already-live session ATTACHES alongside the existing streamers
(it does not take their slot), and close_on_disconnect defaults to false, so our exit cannot kill
their turn.

Usage: hermes_interrupt.py <stored_session_id>
Env:   HERMES_HOME = the profile home whose gateway owns the session.
Exit:  0 iff the runtime confirmed status=interrupted (or the session was already idle — nothing
        to cancel); 1 on any failure (caller falls back to the v0.9.43 daemon-kill path so an
        orphan can never run unbounded).
"""
import asyncio
import json
import os
import sys


def main() -> int:
    if len(sys.argv) != 2 or not sys.argv[1].strip():
        print("usage: hermes_interrupt.py <stored_session_id>", file=sys.stderr)
        return 2
    sid = sys.argv[1].strip()
    root = os.environ.get("HERMES_AGENT_ROOT") or os.path.expanduser("~/.hermes/hermes-agent")
    if not os.path.isdir(root):
        print(f"hermes agent root missing: {root}", file=sys.stderr)
        return 3
    sys.path.insert(0, root)
    # This helper is spawned by the bridge's systemd service — bare system python3 with a MINIMAL env.
    # A plain `import hermes_cli` fails there on missing third-party deps (ruamel.yaml). hermes_bootstrap
    # re-adds the install's dependency venv to sys.path exactly like the hermes launcher does (verified
    # under env -i, 2026-10-22 — prod incident: helper rc=1 in 0.2s → fallback daemon kill → drain).
    os.environ.pop("PYTHONHOME", None)
    os.environ.pop("PYTHONPATH", None)
    import hermes_bootstrap  # noqa: F401 — must run before ANY hermes_cli import
    from hermes_cli.gateway_client import connect_gateway

    async def run() -> int:
        # endpoint=None => attach to this home's gateway (starts an idle one if absent — it self-exits).
        async with connect_gateway() as client:
            # Step 1 — resolve STORED id -> RUNTIME id. omit_messages keeps the live-reuse fast path
            # light (no history copy over WS); a cold resume of an already-ended turn is harmless
            # (transient entry, TTL-reaped) and we skip the interrupt for it below.
            try:
                res = await client.rpc("session.resume", session_id=sid, omit_messages=True, _timeout=8)
            except Exception as e:
                print(f"resume failed: {type(e).__name__}: {e}", file=sys.stderr)
                return 1
            if not isinstance(res, dict):
                print(f"unexpected resume payload: {res!r}"[:200], file=sys.stderr)
                return 1
            runtime_sid = str(res.get("session_id") or "")
            if not runtime_sid:
                print(f"resume returned no session_id: {str(res)[:200]}", file=sys.stderr)
                return 1
            # Idle (turn already ended): nothing to cancel — success, and skip the interrupt so we don't
            # mint a live entry for a dead turn. Missing "running" = unknown -> proceed (no-op interrupt).
            if res.get("running") is False:
                print(json.dumps({"ok": True, "sid": sid, "note": "session idle — nothing to interrupt"}))
                return 0
            generation = res.get("execution_generation")
            if not isinstance(generation, int):
                print(f"resume payload has no execution_generation (got {generation!r}) — cannot fence the interrupt", file=sys.stderr)
                return 1
            # Step 2 — cancel the turn inside the runtime (what hermes' own Stop button does). The
            # Authority layer refuses a mismatched/missing generation with stale_generation, so pass
            # exactly what resume just reported. Success = no exception: the reply is the session's
            # handle dict (execution_state etc.), not {"status": "interrupted"}.
            try:
                result = await client.rpc("session.interrupt", session_id=runtime_sid,
                                          execution_generation=generation, _timeout=8)
            except Exception as e:
                print(f"interrupt failed (gen {generation}): {type(e).__name__}: {e}", file=sys.stderr)
                return 1
        ok = isinstance(result, dict) and ("execution_generation" in result or "status" in result)
        if not ok:
            print(f"not interrupted: {result!r}"[:200], file=sys.stderr)
        else:
            print(json.dumps({"ok": True, "sid": sid, "runtime_sid": runtime_sid}))
        return 0 if ok else 1

    return asyncio.run(run())


if __name__ == "__main__":
    sys.exit(main())
