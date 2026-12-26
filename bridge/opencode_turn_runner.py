#!/usr/bin/env python3
"""Hapi Chrome Bridge — opencode turn runner (third backend, 2026-10-23).

Thin stdlib-only adapter that lets `opencode run --format json` plug into the bridge's
existing stream rules with zero relay changes. It emits the SAME stream-json line format
the hermes CLI emits:

    {"type":"tool_use",   "name":..., "input":{...}}
    {"type":"tool_result","name":..., "is_error":false, "output":"", "duration_ms":N}
    {"type":"text",       "text":<delta>}
    {"type":"result",     "text":<final>, "session_id":<sid>}      <- terminal

Responsibilities (the YAML command template can't do any of these):
  1. name -> sid resolution via the bridge-owned mirror store (opencode has no
     continue-by-title; -s takes an id). New tasks are created with --title <name> and
     registered in the mirror once opencode's first event reveals its sessionID.
  2. model pick combination: the bridge appends `--model <id>` + `--provider <prov>` as
     separate argv pairs (turns.py); opencode wants ONE combined `-m provider/model`.
  3. event normalization: opencode's JSONL (step_start / text / tool_use-on-completion /
     step_finish) -> hermes stream-json shapes the existing YAML rules already translate.
  4. mirror writes: user message before spawn, assistant reply after — so the panel's
     task dropdown + history view work exactly like they do for hermes tasks.

Deliberately standalone from hermes: reads nothing under ~/.hermes; its own state lives in
~/.config/opencode-hapi/ (mirror DB) and opencode's own config is ~/.config/opencode/.

Exit codes: 0 = clean result line emitted; 1 = turn error surfaced to the panel;
2 = stream died mid-turn without step_finish.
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


def mirror_db_path() -> str:
    return os.environ.get("HAPI_OC_DB", os.path.expanduser("~/.config/opencode-hapi/sessions.db"))


def oc_binary() -> str:
    """OC_BIN env override, else the standard installer location, else PATH lookup.

    v0.9.61 (Kirk I3): distro-packaged installs live at /usr/bin/opencode — a shutil.which
    fallback covers installer/distro/manual uniformly; the explicit error stays for when
    NEITHER resolves."""
    b = os.environ.get("OC_BIN") or ""
    if not b:
        default = os.path.expanduser("~/.opencode/bin/opencode")
        b = default if os.path.exists(default) else (shutil.which("opencode") or "")
    if not b or not (os.path.exists(b) or shutil.which(b)):
        raise SystemExit(f"opencode binary not found at {b or '~/.opencode/bin/opencode'} "
                         "(set OC_BIN in the bridge .env, then restart the service)")
    return b


def link_bridge_into(d: str) -> None:
    """Symlink AGENTS.md/README.md/bridge into a task workspace so opencode can see the bridge CLI +
    environment docs (single source of truth stays in the repo; best-effort, never fatal)."""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for item in ("AGENTS.md", "README.md", "bridge"):
        src, dst = os.path.join(root, item), os.path.join(d, item)
        if os.path.exists(src) and not os.path.lexists(dst):
            try:
                os.symlink(src, dst)
            except OSError:
                pass


def task_cwd(name: str) -> str:
    """Per-task working dir. v1 convention: ~/opencode-workspaces/<slug> unless the mirror
    row carries an explicit cwd — the panel's 📁 picker (v1 polish 4/4) writes that override
    via set_session_cwd and every turn below resolves row_cwd first."""
    base = os.environ.get("HAPI_OC_WORKSPACES", os.path.expanduser("~/opencode-workspaces"))
    slug = "".join(c if c.isalnum() or c in "-_" else "-" for c in name.strip().lower())[:60] or "task"
    d = os.path.join(base, slug)
    os.makedirs(d, exist_ok=True)
    return d


def db(mode: str = "rw") -> sqlite3.Connection:
    p = mirror_db_path()
    if mode == "rw":
        os.makedirs(os.path.dirname(p), exist_ok=True)
        uri_mode = "rwc"   # rw alone REFUSES to create a missing file (bit us live 2026-10-23); rwc creates it
    else:
        uri_mode = mode
    con = sqlite3.connect(f"file:{p}?mode={uri_mode}", uri=True, timeout=5)
    if mode == "rw":
        con.executescript("""
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'opencode',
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
                       VALUES (?, ?, 'opencode', 0, 0, ?, ?, ?)
                       ON CONFLICT(id) DO UPDATE SET title=excluded.title, last_activity=excluded.last_activity""",
                    (sid, name, cwd, now, now))
        con.commit()
        con.close()
    except sqlite3.Error as e:
        print(f"opencode runner: mirror register failed for {sid}: {e}", file=sys.stderr)


def set_session_cwd(name: str, cwd: str | None) -> tuple[bool, str]:
    """v1 polish 4/4: per-task working dir override from the panel — the value the turn's
    Popen runs in (opencode v2 dropped `run --dir`; workspace placement rides on cwd).
    Empty/None cwd CLEARS the override (turns fall back to task_cwd's default workspace).
    Returns (ok, info): info = the effective value after the op ("" when cleared), or an
    error message when the task has no mirror row yet / the write fails."""
    cwd = (cwd or "").strip()
    try:
        con = db("rw")
        row = con.execute("SELECT id FROM sessions WHERE title=? AND archived=0 LIMIT 1", (name,)).fetchone()
        if not row:
            con.close()
            return False, "no opencode session for this task yet — send a message first"
        if cwd:
            con.execute("UPDATE sessions SET cwd=? WHERE id=?", (cwd, row[0]))
        else:
            con.execute("UPDATE sessions SET cwd=NULL WHERE id=?", (row[0],))
        con.commit()
        con.close()
        return True, cwd
    except sqlite3.Error as e:
        print(f"opencode runner: mirror cwd update failed for {name}: {e}", file=sys.stderr)
        return False, f"mirror cwd update failed: {e}"


def mirror_cwds(names) -> dict[str, str]:
    """v1 polish 4/4: {title: cwd} for the given task titles ("" when unset or absent) —
    the chat_tasks payload's .cwd field. ONE read-only connection for the whole batch;
    a missing/broken mirror degrades to {} (the payload then shows "" for every entry)."""
    names = [str(n) for n in names if n]
    out: dict[str, str] = {}
    if not names:
        return out
    try:
        con = db("ro")
        ph = ",".join("?" * len(names))
        rows = con.execute(f"SELECT title, cwd FROM sessions WHERE title IN ({ph}) AND archived=0",
                           names).fetchall()
        con.close()
    except sqlite3.Error:
        return out   # no mirror yet -> every title is unset
    for title, cwd in rows:
        out[str(title)] = str(cwd) if cwd else ""
    return out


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
        print(f"opencode runner: mirror message write failed for {sid}: {e}", file=sys.stderr)


def bridge_env_block(prompt: str) -> str:
    """v1.3: opencode does NOT auto-load AGENTS.md into context — a casual 'can you control this
    tab?' gets answered from the model's own tool list before it ever looks at the docs. So every
    prompt carries a compact environment block naming the CLI and mapping the [Panel context] line
    to an actionable command. Full docs stay in AGENTS.md (symlinked into the workspace)."""
    if "[Panel context" in prompt:
        head = ('The "[Panel context]" line above names a browser tab attached in the user\'s real '
                "signed-in Chrome, and you CAN drive it from here via the bridge CLI in your working directory")
    else:
        head = ("Browser tabs may be attached in the user's real signed-in Chrome; run `list` to see them. "
                "You can drive any attached tab from here via the bridge CLI in your working directory")
    py = os.environ.get("HAPI_PY") or sys.executable   # v0.9.61 (Kirk I6): PEP 668 distros' system python lacks websockets/PyYAML — the bridge exports HAPI_PY = its own interpreter, which has them
    return f"""

[Environment: Hapi Chrome Bridge — you DO have tab control]
{head} (full docs: AGENTS.md):
  {py} bridge/hapi_cli.py list                              # attached tabs + their ids
  {py} bridge/hapi_cli.py get_text --tab <id> --max 8000    # read what's actually on screen (logged-in session)
  {py} bridge/hapi_cli.py find --tab <id> --text "..."      # locate an element -> returns a selector
  {py} bridge/hapi_cli.py click/type/navigate --tab <id> ...
When asked about 'this tab' or anything on screen: run list, then get_text/find. Do not claim you lack browser access, and do not offer webfetch/MCP/Playwright for attached tabs — the CLI reads the live logged-in page."""


def default_model() -> str:
    """v0.9.71 hotfix (2026-11-16): opencode-hapi defaults.yaml → 'provider/model' string.

    When the panel sends no model pick the runner now passes -m EXPLICITLY from this default
    instead of omitting the flag. Why: opencode v2's SessionPrompt.getModel resolves a
    continuation turn's model from the SESSION state (the stored model column). After the
    LM Studio → Infernix engine switch (same endpoint, model name changed to
    qwen3_8_27b_nvfp4-nvidia), every pre-migration session carried a dead
    unsloth/qwen3.8-27b@q4_k_m reference and every continuation died with
    ProviderModelNotFoundError → opaque 'Unexpected server error' in the panel. An explicit
    -m overrides the session-stored model (verified live). Missing/unreadable file → ''
    (omits -m exactly as before — never brick the turn on a config read)."""
    p = os.environ.get("HAPI_OC_DEFAULTS", os.path.expanduser("~/.config/opencode-hapi/defaults.yaml"))
    try:
        import yaml
        d = yaml.safe_load(open(p)) or {}
    except Exception:
        return ""
    m = d.get("model") or {}
    mid = str(m.get("default") or "").strip()
    prov = str(m.get("provider") or "").strip()
    return f"{prov}/{mid}" if prov and mid else mid


def sync_session_dir(sid: "str | None", cwd: str) -> None:
    """v0.9.71 hotfix (2026-11-16): keep opencode's session.directory in step with the Popen cwd.

    opencode v2 HANGS with zero output when a session is continued from a CWD different from the
    directory stored in its session row — verified live 2026-11-16: matching dir → 4-5 s turns,
    mismatched dir → 120 s+ silence, no events, no error (silent hang, worse than any failure).
    The panel's 📁 per-task cwd override (mirror sessions.cwd) changes the runner's Popen cwd, so
    the session's directory field must follow it or every continuation on that task hangs.
    Single-column UPDATE; on ANY failure we keep the old behavior — never brick a turn on a
    state write (same fail-open contract as default_model)."""
    if not sid:
        return
    db = os.environ.get("HAPI_OC_STATE_DB", os.path.expanduser("~/.local/share/opencode/opencode.db"))
    if not os.path.exists(db):
        return
    try:
        con = sqlite3.connect(db, timeout=10)
        try:
            con.execute("UPDATE session SET directory=? WHERE id=? AND (directory IS NULL OR directory != ?)",
                        (cwd, sid, cwd))
            con.commit()
        finally:
            con.close()
    except Exception as e:
        print(f"opencode runner: session directory sync failed: {e} (continuing; turn may hang on v2)", file=sys.stderr)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", required=True)          # task name (title in the mirror)
    ap.add_argument("--prompt", required=True)           # full prompt incl. panel tab context
    ap.add_argument("--model", default="")               # bridge-appended on panel pick
    ap.add_argument("--provider", default="")            # bridge-appended on panel pick
    args = ap.parse_args()

    sid, row_cwd = resolve_sid(args.session)
    cwd = row_cwd or task_cwd(args.session)
    link_bridge_into(cwd)   # v1.2: existing mirror rows carry an explicit cwd that bypasses task_cwd — link for EVERY turn
    sync_session_dir(sid, cwd)   # v0.9.71 hotfix: opencode's session.directory must match the Popen cwd or v2 hangs silently

    # v0.9.61 (Kirk I2): opencode v2 DROPPED `run --dir` — the v1-era argv printed help + exit 1 on
    # every turn. Both majors resolve the project from CWD instead: verified 2026-10-26 on v2.0.32
    # (live tab-driving) and v1.19.4 (session.directory == Popen cwd in opencode.db). T42 pins this argv.
    argv = [oc_binary(), "run", "--format", "json"]
    if sid:
        argv += ["-s", sid]
    else:
        argv += ["--title", args.session.strip()]
    model, prov = args.model.strip(), args.provider.strip()
    if model:
        argv += ["-m", f"{prov}/{model}" if prov else model]
    else:
        # v0.9.71 hotfix: no panel pick → explicit default instead of letting opencode resolve
        # from session state (pre-migration sessions carry a dead model ref — see default_model).
        dm = default_model()
        if dm:
            argv += ["-m", dm]
    argv.append(args.prompt + bridge_env_block(args.prompt))   # v1.3: environment block rides with every prompt

    # user message lands in the mirror before spawn (sid known for existing tasks; new ones
    # get it attached once opencode reveals its id — see below)
    pending_user = args.prompt
    if sid:   # v0.9.61 (caught by T42): continuation turns pre-set got_sid, so the reveal branch below
        record_message(sid, "user", pending_user)   # never fired and EVERY post-first-turn prompt vanished from panel history

    def emit(obj: dict) -> None:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()   # the relay reads line-by-line; a buffered delta is a dead panel

    try:
        # v0.9.61 (Kirk I4): stderr was DEVNULL — opencode's fatal diagnostics (e.g. v2's "unknown flag"
        # help dump) vanished, leaving the panel with an unexplainable rc=1. Pipe it and attach a tail
        # to failure messages (same pattern as the claude/gemini runners).
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd)
    except OSError as e:
        print(f"opencode runner: spawn failed: {e}", file=sys.stderr)
        return 2

    text_parts: list[str] = []
    got_sid = sid or ""
    finished = False
    turn_error = ""

    try:
        out_pipe = proc.stdout
        if out_pipe is None:   # PIPE was requested; None would be a Popen bug — fail loud
            print("opencode runner: no stdout pipe from opencode", file=sys.stderr)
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
            part = ev.get("part") if isinstance(ev.get("part"), dict) else {}
            if not got_sid and ev.get("sessionID"):
                got_sid = str(ev["sessionID"])
                register_session(got_sid, args.session.strip(), cwd)
                record_message(got_sid, "user", pending_user)   # attach the pre-spawn user msg
            if t == "text" and part.get("type") == "text":
                txt = str(part.get("text") or "")
                if txt:
                    text_parts.append(txt)
                    emit({"type": "text", "text": txt})
            elif t == "tool_use":
                tool = str(part.get("tool") or "?")
                raw_state = part.get("state")
                state = raw_state if isinstance(raw_state, dict) else {}
                raw_time = state.get("time")
                stime = raw_time if isinstance(raw_time, dict) else {}
                dur_ms = 0
                try:
                    # opencode timestamps are MILLISECONDS (event "timestamp" + state.time alike) —
                    # the delta IS duration_ms; dividing by 1000 truncates sub-second tools to 0.
                    dur_ms = int(float(stime.get("end", 0)) - float(stime.get("start", 0)))
                except (TypeError, ValueError):
                    pass
                is_err = str(state.get("status") or "") == "error"
                raw_in = state.get("input")
                cmd = ""
                if isinstance(raw_in, dict):
                    cmd = str(raw_in.get("command") or "")[:160]
                label = str(state.get("title") or "")[:160] or (f"{tool}: {cmd}" if cmd else f"{tool} call")
                emit({"type": "tool_use", "name": tool, "input": {"label": label}})
                out = ""
                if is_err:
                    out = str(state.get("error") or "")[:200]   # snippet ONLY on error (hermes invariant)
                emit({"type": "tool_result", "name": tool, "is_error": is_err,
                      "output": out, "duration_ms": dur_ms})
            elif t == "step_finish" and str(part.get("reason") or "") in ("stop",):
                finished = True
            elif t == "error":
                err = ev.get("error") if isinstance(ev.get("error"), dict) else {}
                turn_error = str(err.get("message") or err or ev)[:300]
    except Exception as e:
        print(f"opencode runner: stream read failed mid-turn: {e}", file=sys.stderr)
        try:
            proc.kill()
        except OSError:
            pass
        return 2

    rc = proc.wait(timeout=60)
    stderr_tail = ""   # v0.9.61 (Kirk I4): last ~500 chars of opencode's stderr, attached to failures
    try:
        if proc.stderr is not None:
            stderr_tail = (proc.stderr.read() or b"").decode("utf-8", "replace")[-500:]
    except Exception:
        pass
    final = "".join(text_parts).strip()

    if turn_error and not final:
        # Failed turn with zero content: surface the error in the panel instead of silence
        # (same hardening as the M4 gateway runner — a silent exit-0 looks like "nothing happened").
        msg = f"opencode turn failed: {turn_error}" + (f" | stderr: {stderr_tail.strip()[-200:]}" if stderr_tail.strip() else "")
        emit({"type": "text", "text": msg})
        emit({"type": "result", "text": msg, "session_id": got_sid or ""})
        print(f"opencode runner: turn error (no content): {turn_error}", file=sys.stderr)
        return 1
    if not finished and not final:
        detail = f" | stderr: {stderr_tail.strip()[-300:]}" if stderr_tail.strip() else ""
        print(f"opencode runner: stream ended without step_finish and no content (rc={rc}){detail}", file=sys.stderr)
        return 2
    record_message(got_sid, "assistant", final)
    emit({"type": "result", "text": final, "session_id": got_sid or ""})
    return 0


if __name__ == "__main__":
    sys.exit(main())
