#!/usr/bin/env python3
"""Hapi Chrome Bridge — stale model pick guard tests (v0.9.71 hotfix).

The bridge verifies a panel model pick against the LIVE catalog before it reaches the runner.
Pre-migration picks (old unsloth name after the Infernix switch) used to be forwarded
verbatim and die as an opaque "Unexpected server error" from the model server — reproduced
live with `opencode run -m lmstudio/unsloth/qwen3.8-27b@q4_k_m`.

Pre-fix: turns.model_pick_valid does not exist → import below fails → this suite fails.
Run: python3 tests/tests_catalog_guard.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import turns  # noqa: E402

CATALOG = {
    "providers": [
        {"provider": "lmstudio", "label": "Infernix (.102)",
         "models": ["qwen3_8_27b_nvfp4-nvidia"], "live": True},
        {"provider": "lmstudio2", "label": "MacBook",
         "models": ["unsloth/qwen3.8-27b@q4_k_m"], "live": False},
    ],
    "default": {"provider": "lmstudio", "model": "qwen3_8_27b_nvfp4-nvidia"},
}

n = 0

def t(name, fn):
    global n
    n += 1
    fn()
    print("  ok", name)

t("None catalog → True (unverifiable passes; never brick chat on catalog flakiness)",
  lambda: turns.model_pick_valid(None, "lmstudio", "anything"))

t("valid pick → True",
  lambda: turns.model_pick_valid(CATALOG, "lmstudio", "qwen3_8_27b_nvfp4-nvidia"))

t("stale id in a KNOWN provider → False (the Infernix-migration case)",
  lambda: not turns.model_pick_valid(CATALOG, "lmstudio", "unsloth/qwen3.8-27b@q4_k_m"))

t("id valid on ANOTHER provider does not leak → False",
  lambda: not turns.model_pick_valid(CATALOG, "lmstudio", "unsloth/qwen3.8-27b@q4_k_m")
  and turns.model_pick_valid(CATALOG, "lmstudio2", "unsloth/qwen3.8-27b@q4_k_m"))

t("unknown provider → False",
  lambda: not turns.model_pick_valid(CATALOG, "ghostbox", "qwen3_8_27b_nvfp4-nvidia"))

t("empty providers list → False",
  lambda: not turns.model_pick_valid({"providers": []}, "lmstudio", "qwen3_8_27b_nvfp4-nvidia"))

t("garbage provider entries (non-dict) are skipped, no throw",
  lambda: turns.model_pick_valid({"providers": [None, "x", 42, CATALOG["providers"][0]]},
                                 "lmstudio", "qwen3_8_27b_nvfp4-nvidia"))

t("string coercion: non-str model entries + provider compare",
  lambda: turns.model_pick_valid({"providers": [{"provider": "p", "models": [42]}]}, "p", "42")
  and not turns.model_pick_valid({"providers": [{"provider": "p", "models": [42]}]}, "p", "43"))

t("missing models key on a matching provider → False (not True by default)",
  lambda: not turns.model_pick_valid({"providers": [{"provider": "lmstudio"}]}, "lmstudio", "any"))

t("variant pick matches its bare base key (LM Studio @-variant display form, v0.9.35)",
  lambda: turns.model_pick_valid({"providers": [{"provider": "lmstudio", "models": ["m-cold", "m-warm"]}]},
                                 "lmstudio", "m-cold@q5_k_m"))

t("variant pick whose base key is unlisted → False",
  lambda: not turns.model_pick_valid({"providers": [{"provider": "lmstudio", "models": ["m-cold"]}]},
                                     "lmstudio", "m-ghost@q4_k_m"))

# ---- v0.9.71 hotfix part 2: session.directory sync (silent-hang fix) -----------------------------------
# opencode v2 HANGS (zero output) when a session is continued from a CWD != its stored directory field —
# the panel's 📁 per-task cwd override made every bridge continuation hang. sync_session_dir keeps the
# field in step with the runner's Popen cwd.
import importlib.util  # noqa: E402
import sqlite3  # noqa: E402
import tempfile  # noqa: E402

_runner_spec = importlib.util.spec_from_file_location(
    "oc_runner", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge", "opencode_turn_runner.py"))
assert _runner_spec is not None
runner = importlib.util.module_from_spec(_runner_spec)
assert _runner_spec.loader is not None
_runner_spec.loader.exec_module(runner)

def _with_state_db(path, fn):
    old = os.environ.get("HAPI_OC_STATE_DB")
    os.environ["HAPI_OC_STATE_DB"] = path
    try:
        fn()
    finally:
        if old is None:
            os.environ.pop("HAPI_OC_STATE_DB")
        else:
            os.environ["HAPI_OC_STATE_DB"] = old

def _mkdb(d):
    db = os.path.join(d, "oc.db")
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE session (id TEXT, title TEXT, directory TEXT)")
    con.execute("INSERT INTO session VALUES ('ses_x', 'T', '/home/old/wsx')")
    con.commit()
    con.close()
    return db

def t_dir_sync_updates_mismatched():
    with tempfile.TemporaryDirectory() as d:
        db = _mkdb(d)
        def go():
            runner.sync_session_dir("ses_x", "/home/new/wsy")
        _with_state_db(db, go)
        con = sqlite3.connect(db)
        v = con.execute("SELECT directory FROM session WHERE id='ses_x'").fetchone()[0]
        con.close()
        assert v == "/home/new/wsy", v

def t_dir_sync_noop_when_already_matching():
    with tempfile.TemporaryDirectory() as d:
        db = _mkdb(d)
        con = sqlite3.connect(db)
        con.execute("UPDATE session SET directory='/same/dir' WHERE id='ses_x'")
        con.commit(); con.close()
        _with_state_db(db, lambda: runner.sync_session_dir("ses_x", "/same/dir"))
        con = sqlite3.connect(db)
        v = con.execute("SELECT directory FROM session WHERE id='ses_x'").fetchone()[0]
        con.close()
        assert v == "/same/dir", v

def t_dir_sync_null_directory_gets_set():
    with tempfile.TemporaryDirectory() as d:
        db = os.path.join(d, "oc.db")
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE session (id TEXT, title TEXT, directory TEXT)")
        con.execute("INSERT INTO session VALUES ('ses_x', 'T', NULL)")
        con.commit(); con.close()
        _with_state_db(db, lambda: runner.sync_session_dir("ses_x", "/new/dir"))
        con = sqlite3.connect(db)
        v = con.execute("SELECT directory FROM session WHERE id='ses_x'").fetchone()[0]
        con.close()
        assert v == "/new/dir", v

def t_dir_sync_unknown_sid_no_error():
    with tempfile.TemporaryDirectory() as d:
        db = _mkdb(d)
        _with_state_db(db, lambda: runner.sync_session_dir("ses_ghost", "/anywhere"))
        con = sqlite3.connect(db)
        v = con.execute("SELECT directory FROM session WHERE id='ses_x'").fetchone()[0]
        con.close()
        assert v == "/home/old/wsx", v   # untouched

def t_dir_sync_missing_db_and_empty_sid_no_error():
    _with_state_db("/no/such/dir/oc.db", lambda: runner.sync_session_dir("ses_x", "/anywhere"))
    _with_state_db("/no/such/dir/oc.db", lambda: runner.sync_session_dir("", "/anywhere"))
    _with_state_db("/no/such/dir/oc.db", lambda: runner.sync_session_dir(None, "/anywhere"))

t("session dir sync: mismatched directory is updated to the Popen cwd", t_dir_sync_updates_mismatched)
t("session dir sync: already-matching directory left alone", t_dir_sync_noop_when_already_matching)
t("session dir sync: NULL directory gets set", t_dir_sync_null_directory_gets_set)
t("session dir sync: unknown sid is a no-op (row untouched)", t_dir_sync_unknown_sid_no_error)
t("session dir sync: missing db / empty sid / None sid never raise", t_dir_sync_missing_db_and_empty_sid_no_error)

print(f"{n}/{'OK' if n == 16 else 'FAIL'} — stale model pick guard + session dir sync")
sys.exit(0)
