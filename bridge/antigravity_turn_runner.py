#!/usr/bin/env python3
"""Hapi Chrome Bridge — Antigravity (Gemini) turn runner (fourth agent, 2026-10-25, v0.9.59).

Thin stdlib-only adapter that lets `agy -p --output-format stream-json` plug into the bridge's
existing stream rules with zero relay changes. It emits the SAME stream-json line format the hermes
CLI emits:

    {"type":"tool_use",   "name":..., "input":{...}}
    {"type":"tool_result","name":..., "is_error":false, "output":"", "duration_ms":N}
    {"type":"text",       "text":<delta>}
    {"type":"result",     "text":<final>, "session_id":<cid>}      <- terminal

Responsibilities (the YAML command template can't do any of these):
  1. name -> conversation-id resolution via the bridge-owned mirror store
     (~/.config/gemini-hapi/sessions.db). Continuations pass `--conversation <cid>`; NEW tasks have
     no pre-pinning flag in agy (probed v1.4.7 — unlike claude's --session-id), so the cid arrives
     in the init event and mirror registration happens post-spawn (opencode pattern). For
     continuations the cid IS known pre-spawn, so the user message lands in the mirror immediately.
  2. workspace: ~/gemini-workspaces/<slug> with AGENTS.md/README.md/bridge symlinks + an AGENTS.md
     carrying the static tab-control block. agy auto-discovers GEMINI.md/AGENTS.md from cwd (both
     confirmed in the v1.4.7 binary), so no per-prompt environment append is needed; the relay's
     per-turn [Panel context] line still rides in the prompt itself.
  3. event normalization: agy's stream-json (init → step_update text_delta fragments / tool
     ACTIVE+DONE pairs keyed by step_index → terminal result with usage) -> hermes shapes. Tool
     errors are detected from "exited with code N" in tool_info.output on the DONE event.
  4. mirror writes: user message pre-spawn (continuations) or at init (new tasks), assistant reply
     after — so the panel's task dropdown + history view work exactly like hermes/opencode/claude.

Auth: one-time interactive `agy` → "Google OAuth" → browser approval (+ paste-back code if needed).
Personal Google account = free tier, zero spend. An unauthed turn surfaces the CLI's own JSON error
envelope ({"status":"ERROR","error":...}) as the panel reply instead of dying silent — T40 pins it.

Permissions: headless turns run with `--dangerously-skip-permissions` because -p mode cannot answer
permission prompts — probed v1.4.7: without it, shell tools are soft-denied (result carries
denied_actions and an EMPTY response). This runs as the user on his own Pi — the same trust level as any
terminal he opens; the consent boundary this project actually enforces is the user's signed-in Chrome
tabs, which hapi_cli gates independently of local perms.

Exit codes: 0 = clean result line emitted; 1 = turn error surfaced to the panel;
2 = stream died mid-turn without a result event.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time


def mirror_db_path() -> str:
    return os.environ.get("HAPI_GEMINI_DB", os.path.expanduser("~/.config/gemini-hapi/sessions.db"))


def agy_binary() -> str:
    b = os.environ.get("AGY_BIN") or shutil.which("agy") or os.path.expanduser("~/.local/bin/agy")
    if not os.path.exists(b):
        raise SystemExit(f"agy binary not found (set AGY_BIN; tried {b})")
    return b


def link_bridge_into(d: str) -> None:
    """Symlink README.md/bridge into a task workspace so agy can see the bridge CLI + environment
    docs (single source of truth stays in the repo; best-effort, never fatal). AGENTS.md is written
    separately below — it carries the tab-control block."""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for item in ("README.md", "bridge"):
        src, dst = os.path.join(root, item), os.path.join(d, item)
        if os.path.exists(src) and not os.path.lexists(dst):
            try:
                os.symlink(src, dst)
            except OSError:
                pass


AGENTS_MD = """# Hapi Chrome Bridge workspace

You DO have browser tab control — do not claim otherwise. Tabs the user explicitly attached in
their real signed-in Chrome are drivable from here via the bridge CLI in this directory:

  python3 bridge/hapi_cli.py list                              # attached tabs + their ids
  python3 bridge/hapi_cli.py get_text --tab <id> --max 8000    # read what's on screen (logged-in session)
  python3 bridge/hapi_cli.py find --tab <id> --text "..."      # locate an element -> returns a selector
  python3 bridge/hapi_cli.py click/type/navigate --tab <id> ...

When asked about 'this tab' or anything on screen: run list, then get_text/find. Do not offer
webfetch/MCP/Playwright for attached tabs — the CLI reads the live logged-in page. Full docs: README.md.
"""


def task_cwd(name: str) -> str:
    """Per-task working dir: ~/gemini-workspaces/<slug> unless the mirror row carries an explicit cwd."""
    base = os.environ.get("HAPI_GEMINI_WORKSPACES", os.path.expanduser("~/gemini-workspaces"))
    slug = "".join(c if c.isalnum() or c in "-_" else "-" for c in name.strip().lower())[:60] or "task"
    d = os.path.join(base, slug)
    os.makedirs(d, exist_ok=True)
    return d


def db(mode: str = "rw") -> sqlite3.Connection:
    p = mirror_db_path()
    if mode == "rw":
        os.makedirs(os.path.dirname(p), exist_ok=True)
        uri_mode = "rwc"   # rw alone REFUSES to create a missing file (opencode runner lesson); rwc creates it
    else:
        uri_mode = mode
    con = sqlite3.connect(f"file:{p}?mode={uri_mode}", uri=True, timeout=5)
    if mode == "rw":
        con.executescript("""
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'gemini',
                archived INTEGER NOT NULL DEFAULT 0, auto_archived INTEGER NOT NULL DEFAULT 0,
                cwd TEXT, created_at REAL, last_activity REAL);
            CREATE TABLE IF NOT EXISTS messages (
                session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, timestamp REAL);
        """)
    return con


def resolve_cid(name: str) -> tuple[str | None, str | None]:
    """(cid, cwd) from the mirror; (None, None) for a brand-new task."""
    try:
        con = db("ro")
        row = con.execute("SELECT id, cwd FROM sessions WHERE title=? AND archived=0 LIMIT 1",
                          (name,)).fetchone()
        con.close()
        if row:
            return str(row[0]), (str(row[1]) if row[1] else None)
    except sqlite3.Error:
        pass   # no mirror yet -> new task
    return None, None


def register_session(cid: str, name: str, cwd: str | None) -> None:
    try:
        con = db("rw")
        now = time.time()
        con.execute("""INSERT INTO sessions (id, title, source, archived, auto_archived, cwd, created_at, last_activity)
                       VALUES (?, ?, 'gemini', 0, 0, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET title=excluded.title, last_activity=excluded.last_activity""",
                    (cid, name, cwd, now, now))
        con.commit()
        con.close()
    except sqlite3.Error as e:
        print(f"gemini runner: mirror register failed for {cid}: {e}", file=sys.stderr)


def record_message(cid: str, role: str, content: str) -> None:
    if not cid or not content:
        return
    try:
        con = db("rw")
        con.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
                    (cid, role, content, time.time()))
        con.execute("UPDATE sessions SET last_activity=? WHERE id=?", (time.time(), cid))
        con.commit()
        con.close()
    except sqlite3.Error as e:
        print(f"gemini runner: mirror message write failed for {cid}: {e}", file=sys.stderr)


def tool_brief(name: str, raw_in) -> str:
    """One-line label for the panel's tool_start row (opencode/claude parity)."""
    if isinstance(raw_in, dict):
        cmd = str(raw_in.get("CommandLine") or raw_in.get("command") or "")
        if cmd:
            return f"{name}: {cmd[:160]}"
        fp = str(raw_in.get("file_path") or raw_in.get("path") or "")
        if fp:
            return f"{name}: {fp[:160]}"
    try:
        return json.dumps(raw_in, ensure_ascii=False)[:160]
    except (TypeError, ValueError):
        return name


def tool_error_from_output(out: str) -> bool:
    """agy's DONE events carry the command transcript in tool_info.output; non-zero exit = error."""
    m = re.search(r"exited with code (\d+)", out or "")
    return bool(m and m.group(1) != "0")


def build_argv(binary: str, prompt: str, model: str | None = None,
               cid: str | None = None) -> list[str]:
    """v0.9.76: argv as a pure function → unit-testable.
    ORDER MATTERS (live bug, fixed 2026-10-25): agy's -p GREEDILY CONSUMES ITS NEXT ARG as the
    prompt — the prompt must be attached to the flag; every other flag rides AFTER it (probed
    shape, re-probed with --model 2026-11-16). `--model` rides only on a panel pick → no pick =
    byte-exact legacy argv (the account's default model runs)."""
    argv = [binary, "-p", prompt, "--output-format", "stream-json", "--dangerously-skip-permissions"]
    if model:
        argv += ["--model", model]
    if cid:
        argv += ["--conversation", cid]   # continuation — mirror-resolved identity
    return argv


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", required=True)          # task name (title in the mirror)
    ap.add_argument("--prompt", required=True)           # full prompt incl. panel tab context
    ap.add_argument("--model", default=None)             # v0.9.76: panel pick → `--model <slug>`; absent = account default
    args = ap.parse_args()

    cid, row_cwd = resolve_cid(args.session)
    cwd = row_cwd or task_cwd(args.session)
    link_bridge_into(cwd)   # existing mirror rows carry an explicit cwd that bypasses task_cwd — link for EVERY turn
    try:
        with open(os.path.join(cwd, "AGENTS.md"), "w", encoding="utf-8") as f:
            f.write(AGENTS_MD)   # idempotent every turn; agy auto-discovers it from cwd (probed in binary)
    except OSError:
        pass

    argv = build_argv(agy_binary(), args.prompt, model=args.model, cid=cid)

    if cid:
        record_message(cid, "user", args.prompt)   # known pre-spawn (continuation) → user msg lands immediately
    # NEW task: no pinning flag exists in agy — the init event reveals the cid; register + record then.

    def emit(obj: dict) -> None:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()   # the relay reads line-by-line; a buffered delta is a dead panel

    try:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd)
    except OSError as e:
        print(f"gemini runner: spawn failed: {e}", file=sys.stderr)
        return 2

    text_parts: list[str] = []
    tool_starts: dict[object, tuple[str, float]] = {}   # step_index -> (name, start_ts)
    finished = False
    turn_error = ""
    final_from_result = ""
    registered_new = bool(cid)   # True when the mirror row already existed pre-spawn

    try:
        out_pipe = proc.stdout
        if out_pipe is None:   # PIPE was requested; None would be a Popen bug — fail loud
            print("gemini runner: no stdout pipe from agy", file=sys.stderr)
            return 2
        for raw in out_pipe:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue   # non-JSON noise (banners, warnings) — ignore
            if not isinstance(ev, dict):
                continue

            et = str(ev.get("event") or "")
            if not et and "status" in ev:
                # Bare JSON envelope with no event key — agy's fatal/unauthed shape (probed v1.4.7):
                # {"conversation_id":"","status":"ERROR","response":"","error":"authentication failed..."}
                finished = True
                turn_error = str(ev.get("error") or ev.get("status") or "turn failed")[:300]
                continue

            if et == "init":
                wire_cid = str(ev.get("conversation_id") or "")
                if wire_cid:
                    cid = wire_cid
                    if not registered_new:   # NEW task: identity arrives here (no pre-pinning in agy)
                        register_session(cid, args.session.strip(), cwd)
                        record_message(cid, "user", args.prompt)
                        registered_new = True
            elif et == "step_update":
                su = ev.get("step_update")
                if not isinstance(su, dict):
                    su = {}
                stype = str(su.get("step_type") or "")
                state = str(su.get("state") or "")
                idx = su.get("step_index")
                if stype == "agent_response" and su.get("text_delta"):
                    txt = str(su["text_delta"])
                    text_parts.append(txt)
                    emit({"type": "text", "text": txt})
                elif stype == "tool":
                    tname = str(su.get("tool_name") or "?")
                    ti = su.get("tool_info")
                    if not isinstance(ti, dict):
                        ti = {}
                    if state == "ACTIVE":
                        tool_starts[idx] = (tname, time.time())
                        emit({"type": "tool_use", "name": tname,
                              "input": {"label": tool_brief(tname, ti.get("parameters") or {})}})
                    elif state == "DONE":
                        done_name, started = tool_starts.pop(idx, (tname, time.time()))
                        out = str(ti.get("output") or "")
                        is_err = tool_error_from_output(out)
                        dur_s = su.get("duration_seconds")
                        emit({"type": "tool_result", "name": done_name, "is_error": is_err,
                              "output": out[:200] if is_err else "",   # snippet ONLY on error (hermes invariant)
                              "duration_ms": int(float(dur_s) * 1000) if dur_s not in (None, "")
                              else int((time.time() - started) * 1000)})
            elif et == "result":
                finished = True
                r = ev.get("result")
                if not isinstance(r, dict):
                    r = {}
                final_from_result = str(r.get("response") or "")
                status = str(r.get("status") or "").upper()
                if status and status != "SUCCESS" and r.get("error"):
                    turn_error = str(r["error"])[:300]
    except Exception as e:
        print(f"gemini runner: stream read failed mid-turn: {e}", file=sys.stderr)
        try:
            proc.kill()
        except OSError:
            pass
        return 2

    rc = proc.wait(timeout=60)
    stderr_tail = ""
    try:
        if proc.stderr is not None:
            stderr_tail = (proc.stderr.read() or b"").decode("utf-8", "replace")[-500:]
    except Exception:
        pass

    final = (final_from_result or "".join(text_parts)).strip()

    if turn_error and not final:
        # Failed turn with zero content: surface the error in the panel instead of silence
        # (same hardening as opencode/claude — a silent exit-0 looks like "nothing happened").
        msg = f"gemini turn failed: {turn_error}" + (f" | stderr: {stderr_tail.strip()[-200:]}" if stderr_tail.strip() else "")
        emit({"type": "text", "text": msg})
        emit({"type": "result", "text": msg, "session_id": cid or ""})
        print(f"gemini runner: turn error (no content): {turn_error}", file=sys.stderr)
        return 1
    if not finished and not final:
        detail = f" | stderr: {stderr_tail.strip()[-300:]}" if stderr_tail.strip() else ""
        print(f"gemini runner: stream ended without result event and no content (rc={rc}){detail}", file=sys.stderr)
        return 2
    record_message(cid or "", "assistant", final)
    emit({"type": "result", "text": final, "session_id": cid or ""})
    return 0


if __name__ == "__main__":
    sys.exit(main())
