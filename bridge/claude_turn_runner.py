#!/usr/bin/env python3
"""Hapi Chrome Bridge — Claude Code turn runner (third agent / fourth backend file, 2026-10-25, v0.9.58).

Thin stdlib-only adapter that lets `claude -p --verbose --output-format stream-json` plug into the
bridge's existing stream rules with zero relay changes. It emits the SAME stream-json line format
the hermes CLI emits:

    {"type":"tool_use",   "name":..., "input":{...}}
    {"type":"tool_result","name":..., "is_error":false, "output":"", "duration_ms":N}
    {"type":"text",       "text":<delta>}
    {"type":"result",     "text":<final>, "session_id":<sid>}      <- terminal

Responsibilities (the YAML command template can't do any of these):
  1. name -> sid resolution via the bridge-owned mirror store (~/.config/claude-hapi/sessions.db).
     NEW tasks get a bridge-generated UUID passed as `--session-id <uuid>`; continuations pass
     `--resume <sid>`. Both flags probed on v2.1.310 — session identity is deterministic, so the
     user message can land in the mirror BEFORE spawn (no "wait for first event" dance).
  2. workspace: ~/claude-workspaces/<slug> with AGENTS.md/README.md/bridge symlinks + a CLAUDE.md
     carrying the static tab-control block. Claude auto-discovers CLAUDE.md from cwd every session,
     so (unlike opencode) no per-prompt environment append is needed; the relay's per-turn
     [Panel context] line still rides in the prompt itself.
  3. event normalization: claude's stream-json (system/init → assistant content blocks → user
     tool_result blocks → terminal result with cost) -> hermes shapes. Tool calls pair by
     tool_use_id with start-time tracking for duration_ms.
  4. mirror writes: user message before spawn, assistant reply after — so the panel's task
     dropdown + history view work exactly like they do for hermes/opencode tasks.

Auth: one-time `claude auth login --claudeai` (Claude subscription; browser approval). An unauthed
turn surfaces the CLI's own "Not logged in · Please run /login" text as the panel reply instead of
dying silent — T37 pins that exact envelope.

Permissions: headless turns run with `--dangerously-skip-permissions` because -p mode cannot answer
permission prompts (anything unapproved would be auto-denied mid-turn). This runs as the user on his
own Pi — the same trust level as any terminal he opens; the consent boundary this project actually
enforces is the user's signed-in Chrome tabs, which hapi_cli gates independently of local perms.

Exit codes: 0 = clean result line emitted; 1 = turn error surfaced to the panel;
2 = stream died mid-turn without a result event.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid


def mirror_db_path() -> str:
    return os.environ.get("HAPI_CLAUDE_DB", os.path.expanduser("~/.config/claude-hapi/sessions.db"))


def claude_binary() -> str:
    b = os.environ.get("CLAUDE_BIN") or shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
    if not os.path.exists(b):
        raise SystemExit(f"claude binary not found (set CLAUDE_BIN; tried {b})")
    return b


def link_bridge_into(d: str) -> None:
    """Symlink AGENTS.md/README.md/bridge into a task workspace so claude can see the bridge CLI +
    environment docs (single source of truth stays in the repo; best-effort, never fatal)."""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for item in ("AGENTS.md", "README.md", "bridge"):
        src, dst = os.path.join(root, item), os.path.join(d, item)
        if os.path.exists(src) and not os.path.lexists(dst):
            try:
                os.symlink(src, dst)
            except OSError:
                pass


CLAUDE_MD = """# Hapi Chrome Bridge workspace

You DO have browser tab control — do not claim otherwise. Tabs the user explicitly attached in
their real signed-in Chrome are drivable from here via the bridge CLI in this directory:

  python3 bridge/hapi_cli.py list                              # attached tabs + their ids
  python3 bridge/hapi_cli.py get_text --tab <id> --max 8000    # read what's on screen (logged-in session)
  python3 bridge/hapi_cli.py find --tab <id> --text "..."      # locate an element -> returns a selector
  python3 bridge/hapi_cli.py click/type/navigate --tab <id> ...

When asked about 'this tab' or anything on screen: run list, then get_text/find. Do not offer
webfetch/MCP/Playwright for attached tabs — the CLI reads the live logged-in page. Full docs: AGENTS.md.
"""


def task_cwd(name: str) -> str:
    """Per-task working dir: ~/claude-workspaces/<slug> unless the mirror row carries an explicit cwd."""
    base = os.environ.get("HAPI_CLAUDE_WORKSPACES", os.path.expanduser("~/claude-workspaces"))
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
                id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'claude',
                archived INTEGER NOT NULL DEFAULT 0, auto_archived INTEGER NOT NULL DEFAULT 0,
                cwd TEXT, created_at REAL, last_activity REAL);
            CREATE TABLE IF NOT EXISTS messages (
                session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, timestamp REAL);
        """)
    return con


def resolve_sid(name: str) -> tuple[str | None, str | None]:
    """(sid, cwd) from the mirror; (None, None) for a brand-new task."""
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


def register_session(sid: str, name: str, cwd: str | None) -> None:
    try:
        con = db("rw")
        now = time.time()
        con.execute("""INSERT INTO sessions (id, title, source, archived, auto_archived, cwd, created_at, last_activity)
                       VALUES (?, ?, 'claude', 0, 0, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET title=excluded.title, last_activity=excluded.last_activity""",
                    (sid, name, cwd, now, now))
        con.commit()
        con.close()
    except sqlite3.Error as e:
        print(f"claude runner: mirror register failed for {sid}: {e}", file=sys.stderr)


def record_message(sid: str, role: str, content: str) -> None:
    if not sid or not content:
        return
    try:
        con = db("rw")
        con.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)",
                    (sid, role, content, time.time()))
        con.execute("UPDATE sessions SET last_activity=? WHERE id=?", (time.time(), sid))
        con.commit()
        con.close()
    except sqlite3.Error as e:
        print(f"claude runner: mirror message write failed for {sid}: {e}", file=sys.stderr)


def tool_brief(name: str, raw_in) -> str:
    """One-line label for the panel's tool_start row (opencode parity)."""
    if isinstance(raw_in, dict):
        cmd = str(raw_in.get("command") or "")
        if cmd:
            return f"{name}: {cmd[:160]}"
        fp = str(raw_in.get("file_path") or raw_in.get("path") or "")
        if fp:
            return f"{name}: {fp[:160]}"
    try:
        return json.dumps(raw_in, ensure_ascii=False)[:160]
    except (TypeError, ValueError):
        return name


def build_argv(binary: str, session: str, prompt: str, model: str | None = None,
               resume_sid: str | None = None, new_sid: str | None = None,
               effort: str | None = None) -> list[str]:
    """v0.9.76: argv as a pure function → unit-testable. Probed flag order (v2.1.310); the
    prompt is ALWAYS the last positional. `--model` rides only on a panel pick → no pick =
    byte-exact legacy argv (the subscription's default model runs). v0.9.77: `--effort <level>`
    rides the same way — independent of the model pick; a no-pick stays byte-exact (the model's
    own default effort runs)."""
    argv = [binary, "-p", "--verbose", "--output-format", "stream-json",
            "--dangerously-skip-permissions", "-n", session.strip()[:60]]
    if model:
        argv += ["--model", model]
    if effort:
        argv += ["--effort", effort]
    if resume_sid:
        argv += ["--resume", resume_sid]
    elif new_sid:
        argv += ["--session-id", new_sid]
    argv.append(prompt)
    return argv


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", required=True)          # task name (title in the mirror)
    ap.add_argument("--prompt", required=True)           # full prompt incl. panel tab context
    ap.add_argument("--model", default=None)             # v0.9.76: panel pick → `--model <id>`; absent = plan default
    ap.add_argument("--effort", default=None)            # v0.9.77: panel pick → `--effort <level>`; absent = model's own default
    args = ap.parse_args()

    sid, row_cwd = resolve_sid(args.session)
    cwd = row_cwd or task_cwd(args.session)
    link_bridge_into(cwd)   # existing mirror rows carry an explicit cwd that bypasses task_cwd — link for EVERY turn
    try:
        with open(os.path.join(cwd, "CLAUDE.md"), "w", encoding="utf-8") as f:
            f.write(CLAUDE_MD)   # idempotent every turn; Claude auto-discovers it from cwd (non-bare mode)
    except OSError:
        pass

    resolved_sid = sid   # mirror-resolved (continuation) or None (new task)
    if not sid:
        sid = str(uuid.uuid4())   # bridge-pinned identity (probed v2.1.310) — known BEFORE spawn
    argv = build_argv(claude_binary(), args.session, args.prompt,
                      model=args.model, resume_sid=resolved_sid,
                      new_sid=None if resolved_sid else sid, effort=args.effort)

    register_session(sid, args.session.strip(), cwd)     # deterministic id → mirror row exists pre-spawn
    record_message(sid, "user", args.prompt)             # …and so does the user message (opencode had to wait for an event)

    def emit(obj: dict) -> None:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()   # the relay reads line-by-line; a buffered delta is a dead panel

    try:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd)
    except OSError as e:
        print(f"claude runner: spawn failed: {e}", file=sys.stderr)
        return 2

    text_parts: list[str] = []
    tool_starts: dict[str, tuple[str, float]] = {}   # tool_use_id -> (name, start_ts)
    finished = False
    turn_error = ""
    final_from_result = ""

    try:
        out_pipe = proc.stdout
        if out_pipe is None:   # PIPE was requested; None would be a Popen bug — fail loud
            print("claude runner: no stdout pipe from claude", file=sys.stderr)
            return 2
        for raw in out_pipe:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue   # non-JSON noise (banners, warnings) — ignore
            t = str(ev.get("type") or "")
            if t == "system" and str(ev.get("subtype") or "") == "init":
                wire_sid = str(ev.get("session_id") or "")
                if wire_sid:   # we pinned the id; trust the wire as confirmation (defensive, not load-bearing)
                    sid = wire_sid
            elif t == "assistant":
                msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
                content = msg.get("content")
                blocks = content if isinstance(content, list) else ([{"type": "text", "text": str(content)}]
                                                                    if content not in (None, "") else [])
                for block in blocks:
                    if not isinstance(block, dict):
                        continue
                    bt = str(block.get("type") or "")
                    if bt == "text" and block.get("text"):
                        txt = str(block["text"])
                        text_parts.append(txt)
                        emit({"type": "text", "text": txt})
                    elif bt == "tool_use":
                        tid = str(block.get("id") or "")
                        name = str(block.get("name") or "?")
                        if tid:
                            tool_starts[tid] = (name, time.time())
                        emit({"type": "tool_use", "name": name, "input": {"label": tool_brief(name, block.get("input"))}})
                if ev.get("error") or ev.get("is_api_error_message"):
                    turn_error = str(ev.get("error") or "api error")[:300]
            elif t == "user":
                # claude delivers tool RESULTS as user-role events with tool_result content blocks
                msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
                content = msg.get("content")
                if not isinstance(content, list):
                    continue
                for block in content:
                    if not isinstance(block, dict) or str(block.get("type") or "") != "tool_result":
                        continue
                    tid = str(block.get("tool_use_id") or "")
                    name, started = tool_starts.pop(tid, ("?", time.time()))
                    is_err = bool(block.get("is_error"))
                    rc = block.get("content")
                    if isinstance(rc, list):   # [{type:text,text:...}] shape
                        rc = " ".join(str(x.get("text") or "") for x in rc if isinstance(x, dict))
                    out_snip = str(rc)[:200] if is_err else ""   # snippet ONLY on error (hermes invariant)
                    emit({"type": "tool_result", "name": name, "is_error": is_err,
                          "output": out_snip, "duration_ms": int((time.time() - started) * 1000)})
            elif t == "result":
                finished = True
                final_from_result = str(ev.get("result") or "")
                cost = ev.get("total_cost_usd")
                if cost not in (None, ""):
                    print(f"claude runner: turn cost ${cost} ({ev.get('duration_ms')} ms)", file=sys.stderr)
    except Exception as e:
        print(f"claude runner: stream read failed mid-turn: {e}", file=sys.stderr)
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
        # (same hardening as opencode — a silent exit-0 looks like "nothing happened").
        msg = f"claude turn failed: {turn_error}" + (f" | stderr: {stderr_tail.strip()[-200:]}" if stderr_tail.strip() else "")
        emit({"type": "text", "text": msg})
        emit({"type": "result", "text": msg, "session_id": sid or ""})
        print(f"claude runner: turn error (no content): {turn_error}", file=sys.stderr)
        return 1
    if not finished and not final:
        detail = f" | stderr: {stderr_tail.strip()[-300:]}" if stderr_tail.strip() else ""
        print(f"claude runner: stream ended without result event and no content (rc={rc}){detail}", file=sys.stderr)
        return 2
    record_message(sid, "assistant", final)
    emit({"type": "result", "text": final, "session_id": sid or ""})
    return 0


if __name__ == "__main__":
    sys.exit(main())
