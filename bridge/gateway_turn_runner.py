#!/usr/bin/env python3
"""Hapi Chrome Bridge — M4 gateway turn runner (resident transport, consumer #1).

Thin stdlib-only client that replaces `hermes chat` as the per-turn process: instead of
spawning the heavy hermes CLI (interpreter + imports + WS connect ≈ 6-7s cold start), it
POSTs straight to the already-resident multiplexed gateway on :8642 and streams SSE back.

It speaks the SAME stream-json line format on stdout that the hermes CLI emits, so the
bridge's existing YAML stream rules (backends/hermes.yaml — the gateway transport folded in at lock-down, 2026-10-24) translate its output with
zero relay changes:

    {"type":"tool_use",   "name":..., "input":{...}}
    {"type":"tool_result","name":..., "is_error":false, "output":"", "duration_ms":N}
    {"type":"text",       "text":<delta>}
    {"type":"result",     "text":<final>, "session_id":<sid>}      <- terminal

Session continuity: X-Hermes-Session-Id header. The sid is resolved via a local task→sid map
(bridge/.hapi_gateway_sids.json) with this order (M4 re-cutover, 2026-10-24):

  1. Map hit (and the sid still exists in state.db) → use it.
  2. Title lookup in the profile store: a non-`local-` id is API-continuable → record + use.
  3. Legacy `local-` twin (CLI-created, pre-M4): gateway admission rejects those ids with
     permission_denied (#143686), so archive+rename it to "<name> (pre-M4)" FIRST (frees the
     title — no duplicate-title ambiguity for get_session_by_title), then create a fresh
     API session via POST /api/sessions {title, source:"tool"} and record its id.
  4. No row at all → same API create as 3.

Probe results behind this file: references/m4-gateway-resident-transport.md in the hapi-chrome-bridge skill.

Stop/steer: this process is just an HTTP client. The bridge stops a turn via its existing
path — kill this process group + backend.interrupt_turn(sid) (gateway session.interrupt RPC).
Probe 3C showed closing the connection alone does NOT reliably stop a turn blocked in a long
silent tool call, which is why interrupt_turn stays primary and must not be skipped.

The run id (chatcmpl-… from the first SSE chunk) is parked in .hapi_runs/<task>.json so the
native POST /v1/runs/{id}/stop endpoint (probe 3A: kills turn+tool in ~0.3s) can be wired in
later without a protocol change.

Exit codes: 0 = clean result line emitted; 1 = HTTP/protocol error (details on stderr);
2 = stream died mid-turn without [DONE]; 3 = config/auth setup failure.
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def load_key(keyfile: str) -> str | None:
    """API_SERVER_KEY from the profile .env. PITFALL (2026-10-23): the stored line ends with a
    stray trailing double-quote — strip surrounding quotes or auth 401s."""
    try:
        for line in open(os.path.expanduser(keyfile)):
            if line.startswith("API_SERVER_KEY="):
                k = line.strip().split("=", 1)[1].strip().strip('"')
                return k if len(k) >= 16 else None
    except OSError:
        pass
    return None


def api(base: str, prefix: str, method: str, path: str, key: str, body=None, sid=None, timeout=30.0):
    headers = {"Authorization": f"Bearer {key}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if sid:
        headers["X-Hermes-Session-Id"] = sid
    req = urllib.request.Request(base + prefix + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
        return r.status, (json.loads(raw.decode()) if raw else {})


SIDMAP_PATH = Path(__file__).resolve().parent / ".hapi_gateway_sids.json"


def load_sidmap() -> dict:
    try:
        m = json.loads(SIDMAP_PATH.read_text())
        return m if isinstance(m, dict) else {}
    except (OSError, ValueError):
        return {}


def save_sidmap(m: dict) -> None:
    """Atomic write — same tmp+replace pattern as .hapi_tasks.json."""
    try:
        tmp = SIDMAP_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(m, indent=1))
        os.replace(tmp, SIDMAP_PATH)
    except OSError:
        pass   # map is a cache; losing an entry just re-resolves next turn


def _sid_exists(statedb: str, sid: str) -> bool:
    """Map-entry validity probe. v0.9.110: MUST reject archived rows. A panel delete is
    archive + rename to '<title> (deleted)' — the row STAYS in state.db. 2026-12-27 incident:
    every 'Hermes N' sidmap entry pointed at an archived=1 row, so every turn (and every
    /model lock) silently targeted the dead session while the panel showed a fresh same-name one."""
    try:
        con = sqlite3.connect(f"file:{os.path.expanduser(statedb)}?mode=ro", uri=True, timeout=2)
        try:
            row = con.execute("SELECT 1 FROM sessions WHERE id=? AND archived=0", (sid,)).fetchone()
        except sqlite3.OperationalError:   # store predates the archived column — existence is the best signal
            row = con.execute("SELECT 1 FROM sessions WHERE id=?", (sid,)).fetchone()
        con.close()
        return bool(row)
    except Exception:
        return False


def _archive_legacy_twin(statedb: str, legacy_id: str, name: str) -> None:
    """Archive + rename a CLI-created local- session so its title is free for the fresh API
    session. auto_archived=1 (system migration, not a user delete); history stays in state.db.
    WAL mode → this short rw transaction is safe alongside a running hermes."""
    try:
        con = sqlite3.connect(os.path.expanduser(statedb), timeout=5)
        cur = con.execute(
            "UPDATE sessions SET archived=1, auto_archived=1, title=? WHERE id=? AND archived=0",
            (f"{name} (pre-M4)", legacy_id))
        con.commit()
        con.close()
        if not cur.rowcount:
            print(f"gateway runner: legacy twin {legacy_id[:16]}… vanished before archive; continuing",
                  file=sys.stderr)
    except Exception as e:
        # Non-fatal: worst case the title lookup stays ambiguous for this task until manual cleanup.
        print(f"gateway runner: could not archive legacy twin {legacy_id[:16]}… ({e})", file=sys.stderr)


def _create_api_session(name: str, base: str, prefix: str, key: str) -> str:
    status, data = api(base, prefix, "POST", "/api/sessions", key, body={"title": name, "source": "tool"})
    sess = data.get("session") if isinstance(data, dict) else None
    sid = str(sess.get("id") or "") if isinstance(sess, dict) else (str(data.get("id") or "") if isinstance(data, dict) else "")
    if not sid:
        raise RuntimeError(f"session create returned no id (status {status}): {str(data)[:200]}")
    return sid


def resolve_sid(name: str, statedb: str, findsql: str, base: str, prefix: str, key: str) -> str:
    """Map → title lookup (API-continuable ids only) → legacy migration / fresh create."""
    m = load_sidmap()

    # 1. Map hit — trust it unless the session was deleted out from under us.
    sid = str((m.get(name) or {}).get("sid") or "")
    if sid and _sid_exists(statedb, sid):
        return sid
    if sid:
        m.pop(name, None)   # stale entry (session gone) — re-resolve below

    # 2. Title lookup in the profile store (mirrors --continue). v0.9.110: when several rows
    #    share a title, prefer the LIVE one — non-ended first, then most recently active.
    row = None
    try:
        con = sqlite3.connect(f"file:{os.path.expanduser(statedb)}?mode=ro", uri=True, timeout=2)
        try:
            row = con.execute(findsql, (name,)).fetchone()
        except sqlite3.OperationalError:
            # Store lacks columns the preference ordering names (end_reason/last_activity_at).
            row = con.execute(findsql.split(" ORDER BY ")[0].rstrip() + " LIMIT 1", (name,)).fetchone()
        con.close()
    except Exception:
        pass   # store unreadable -> fall through to API create

    if row:
        rid = str(row[0])
        if not rid.startswith("local-"):
            m[name] = {"sid": rid, "ts": round(time.time(), 3)}
            save_sidmap(m)
            return rid
        # 3. Legacy CLI-created session: the gateway refuses to continue local- ids
        #    (permission_denied, #143686). Free its title, then start a fresh API session.
        _archive_legacy_twin(statedb, rid, name)

    # 3/4. Fresh API session under the task's title.
    sid = _create_api_session(name, base, prefix, key)
    m[name] = {"sid": sid, "ts": round(time.time(), 3)}
    save_sidmap(m)
    return sid


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()   # the relay reads line-by-line; a buffered delta is a dead panel


def write_run_sidecar(task: str, run_id: str, sid: str) -> None:
    """Park the live run id for the native /v1/runs/{id}/stop endpoint + debugging."""
    try:
        d = Path(__file__).resolve().parent / ".hapi_runs"
        d.mkdir(exist_ok=True)
        (d / f"{task or 'unknown'}.json").write_text(
            json.dumps({"run_id": run_id, "sid": sid, "ts": round(time.time(), 3)}))
    except OSError:
        pass   # sidecar is best-effort; never fail a turn on it


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", required=True)          # task name (title in the profile store)
    ap.add_argument("--prompt", required=True)           # full prompt incl. panel tab context
    ap.add_argument("--base", default="http://127.0.0.1:8642")
    ap.add_argument("--prefix", default="/p/hapi-panel")  # profile routing prefix
    ap.add_argument("--keyfile", required=True)          # profile .env holding API_SERVER_KEY
    ap.add_argument("--statedb", required=True)          # profile state.db (title lookup)
    ap.add_argument("--findsql", default="SELECT id FROM sessions WHERE title=? AND archived=0"
                                        " ORDER BY (end_reason IS NOT NULL), last_activity_at DESC LIMIT 1")
    ap.add_argument("--model", default="")               # panel model pick (M3 parity, best-effort lock)
    ap.add_argument("--provider", default="")
    args = ap.parse_args()

    key = load_key(args.keyfile)
    if not key:
        print(f"gateway runner: no usable API_SERVER_KEY in {args.keyfile}", file=sys.stderr)
        return 3

    try:
        sid = resolve_sid(args.session, args.statedb, args.findsql, args.base, args.prefix, key)
    except Exception as e:
        print(f"gateway runner: session resolution failed for {args.session!r}: {e}", file=sys.stderr)
        return 3

    # M3 parity: user-issued /model lock wins over static route config. v0.9.110 (lock
    # provability — 2026-12-27 incident): failure used to be a stderr line captured nowhere and
    # the turn silently ran the session default. Now: one retry WITHOUT provider (provider
    # strings drift), then a machine-readable model_lock_failed line on the stream (the bridge
    # turns it into a panel notice). A successful lock echoes the session's applied model as a
    # model_applied line so the panel can prove WHICH model the gateway session actually holds.
    # The turn never blocks on the lock either way.
    if args.model.strip():
        model = args.model.strip()
        body = {"model": model}
        if args.provider.strip():
            body["provider"] = args.provider.strip()
        detail, lock_data = "", None
        try:
            _, lock_data = api(args.base, args.prefix, "POST", f"/api/sessions/{sid}/model", key, body=body)
        except Exception as e:
            detail = str(e)
            try:   # provider is a routing hint, not load-bearing for the lock — retry bare
                _, lock_data = api(args.base, args.prefix, "POST", f"/api/sessions/{sid}/model", key,
                                   body={"model": model})
                detail = ""
            except Exception as e2:
                detail = f"{detail} ; providerless retry: {e2}"
        if isinstance(lock_data, dict):
            sess = lock_data.get("session") if isinstance(lock_data.get("session"), dict) else lock_data
            applied = str(sess.get("model") or "")
            if applied:
                emit({"type": "model_applied", "model": applied})
        if detail:
            emit({"type": "model_lock_failed", "model": model, "detail": detail[:200]})
            print(f"gateway runner: model lock for {model!r} failed ({detail[:200]}); continuing on session default",
                  file=sys.stderr)

    body = {"stream": True, "messages": [{"role": "user", "content": args.prompt}]}
    if args.model.strip():
        body["model"] = args.model.strip()   # per-request signal too (lower priority than the lock)
    req = urllib.request.Request(
        args.base + args.prefix + "/v1/chat/completions", data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json",
                 "X-Hermes-Session-Id": sid}, method="POST")

    run_id = ""
    tool_started: dict[str, float] = {}   # toolCallId -> t (for real duration_ms on done)
    text_parts: list[str] = []
    event_name = "message"
    got_done = False
    api_error = ""                        # API-level turn failure arrives as a STANDARD chunk
                                          # (finish_reason:"error" + error object, stream still ends
                                          # with [DONE]) — e.g. RuntimeStoreError('permission_denied')
                                          # on cross-surface continuation (2026-10-23). Must not be
                                          # swallowed: a silent exit-0/zero-content turn looks like
                                          # "nothing happened" in the panel.

    try:
        resp = urllib.request.urlopen(req, timeout=3600.0)   # long turn; per-line reads below
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode(errors="replace")[:400]
        except Exception:
            pass
        print(f"gateway runner: HTTP {e.code} from completions: {detail}", file=sys.stderr)
        return 1
    except Exception as e:
        print(f"gateway runner: cannot reach gateway at {args.base}: {e}", file=sys.stderr)
        return 1

    try:
        while True:
            raw = resp.readline()
            if not raw:
                break   # EOF — [DONE] missing or connection dropped
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("event:"):
                event_name = line[6:].strip()
                continue   # the type applies to the NEXT data dispatch only — never consume it here
            if not line.startswith("data:"):
                continue
            payload, ev_type, event_name = line[5:].strip(), event_name, "message"   # SSE spec: reset after each dispatch
            if payload == "[DONE]":
                got_done = True
                break
            try:
                ev = json.loads(payload)
            except Exception:
                continue
            if not run_id and isinstance(ev, dict):
                run_id = str(ev.get("id") or "")
                if run_id:
                    write_run_sidecar(os.environ.get("HAPI_TASK", ""), run_id, sid)
            if ev_type == "hermes.tool.progress":
                tcid = str(ev.get("toolCallId") or ev.get("tool") or "?")
                tool = str(ev.get("tool") or "")
                status = str(ev.get("status") or "")
                if status == "running" and tcid not in tool_started:
                    tool_started[tcid] = time.time()
                    emit({"type": "tool_use", "name": tool,
                          "input": {"label": str(ev.get("label") or "")[:160]}})
                elif status == "completed" and tcid in tool_started:
                    dur_ms = int((time.time() - tool_started.pop(tcid)) * 1000)
                    emit({"type": "tool_result", "name": tool, "is_error": False,
                          "output": "", "duration_ms": dur_ms})
            elif ev_type != "message":
                continue   # hermes.status / approval.request — no stream-json analog yet
            else:
                if ev.get("error"):
                    e = ev["error"]
                    api_error = str(e.get("message") or e) if isinstance(e, dict) else str(e)
                ch = (ev.get("choices") or [{}])[0]
                delta = (ch.get("delta") or {}).get("content")
                if delta:
                    text_parts.append(delta)
                    emit({"type": "text", "text": delta})
    except Exception as e:
        print(f"gateway runner: stream read failed mid-turn: {e}", file=sys.stderr)
        return 2

    final = "".join(text_parts)
    if api_error and not final:
        # Failed turn with zero content: surface the error in the panel instead of silence.
        msg = f"gateway turn failed: {api_error}"
        emit({"type": "text", "text": msg})
        emit({"type": "result", "text": msg, "session_id": sid})
        print(f"gateway runner: API error chunk (no content): {api_error}", file=sys.stderr)
        return 1
    if api_error and final:
        # Partial content then failure: keep the content, flag it on stderr for bridge-events.
        print(f"gateway runner: API error after partial content ({len(final)} chars): {api_error}", file=sys.stderr)
    if not got_done and not final:
        print("gateway runner: stream ended with no [DONE] and no content", file=sys.stderr)
        return 2
    emit({"type": "result", "text": final, "session_id": sid})
    return 0


if __name__ == "__main__":
    sys.exit(main())
