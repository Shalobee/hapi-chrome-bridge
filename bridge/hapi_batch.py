#!/usr/bin/env python3
"""Hapi Chrome Bridge — batch executor (v0.9.87).

One batch engine, two front doors:
  CLI:  hapi batch --steps '[{"op":"find","tab":123,"args":{"text":"Export"}}]'
  MCP:  hapi_batch tool  (bridge/hapi_mcp.py delegates here)

Why: an agent driving Chrome over MCP pays one model turn (full context
re-prefill + its own reasoning tokens) per op. A batch is ONE tool call that
runs N relay ops sequentially and returns per-step results — same semantics as
the CLI, so shell-capable harnesses get the identical win without MCP.

Each step reuses the MCP tool builders (single source of truth for op/arg
mapping), so a batch step cannot drift from what `hapi <op>` sends on the wire.
v0.9.98: typed ops (type/type_in/type_focused/form_fill) default to real per-key
events. v0.9.113: batch steps default to TURBO (real keys with NO inter-key pauses +
a quick cursor flick) — fully visible, just fast. Opt a step back to human cadence
with "turbo": false, or use normal per-op calls for watchable single actions.
"""
from __future__ import annotations

import base64
import inspect
import json
from pathlib import Path

import hapi_mcp as _mcp


# ---------------------------------------------------------------- step ops --
# Keyed by the CLI subcommand names (what a harness actually types). Values are
# the SAME builder functions the MCP tools use: builder(step_args) ->
# (wire_op, tab_id, wire_args, timeout). step_args always carries "tab" merged
# in when the step supplies one.
# v0.9.113: interaction ops that receive the turbo defaults (see run_batch).
_TURBO_STEP_OPS = {"click", "click_and_verify", "dom_click", "drag",
                   "type", "type_in", "type_focused", "form_fill"}

STEP_OPS = {
    "status": _mcp._b_status,
    "list": _mcp._b_list,
    "reannounce": _mcp._b_reannounce,
    "groups": _mcp._b_groups,
    "open": _mcp._b_open,
    "release": _mcp._b_release,
    "stop": _mcp._b_stop_turn,
    "notify": _mcp._b_notify,
    "eval_status": _mcp._b_eval_status,
    "eval_status_handle": _mcp._b_eval_status,   # alias
    "eval_cancel": _mcp._b_eval_cancel,
    "title_url": _mcp._b_title_url,
    "get_text": _mcp._b_get_text,
    "html": _mcp._b_html,
    "query": _mcp._b_query,
    "find": _mcp._b_find,
    "forms": _mcp._b_forms,
    "click": _mcp._b_click,
    "click_and_verify": _mcp._b_click_verify,
    "dom_click": _mcp._b_dom_click,
    "type": lambda a: (lambda ta: ("type", a["tab"], ta, _mcp._op_timeout("type", ta)))(
        {k: v for k, v in a.items() if k not in ("tab",) and v is not None}),
    "type_focused": _mcp._b_type_focused,
    "type_in": _mcp._b_type_in,
    "form_fill": _mcp._b_form_fill,
    "press": _mcp._b_press,
    "scroll": _mcp._b_scroll,
    "eval": _mcp._b_eval,
    "drag": _mcp._b_drag,
    "upload": _mcp._b_upload,
    "wait_for": _mcp._b_wait,
    "autocomplete_check": _mcp._b_autocomplete,
    "logs": _mcp._b_logs,
    "focus": _mcp._b_focus,
    "netlog": _mcp._b_netlog,
    "capture": _mcp._b_capture,
    "navigate": _mcp._b_navigate,
}
# Accept the hyphenated CLI spelling too (`hapi eval-status`).
STEP_OPS["eval-status"] = _mcp._b_eval_status
STEP_OPS["eval-cancel"] = _mcp._b_eval_cancel

VALID_OPS = sorted(STEP_OPS)


def save_capture(save_path: str, b64: str):
    """Write a capture payload to disk (mirrors CLI --out). Returns (path, bytes)."""
    p = Path(save_path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(base64.b64decode(b64))
    return p, p.stat().st_size


def _unverified(payload) -> bool:
    if not isinstance(payload, dict):
        return False
    return bool((not payload.get("verified") and "verified" in payload) or payload.get("probe_error"))


_KW_CACHE: dict[int, bool] = {}


def _accepts_client_kwarg(call_fn) -> bool:
    """M2c: does this call_fn take the `client=` kwarg? Probed once per callable (id-
    keyed cache) instead of try/except at call time — a genuine TypeError raised INSIDE
    an op must never be mistaken for a signature mismatch and re-run the step."""
    k = id(call_fn)
    hit = _KW_CACHE.get(k)
    if hit is not None:
        return hit
    try:
        sig = inspect.signature(call_fn)
        ok = ("client" in sig.parameters
              or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()))
    except (TypeError, ValueError):
        ok = False
    _KW_CACHE[k] = ok
    return ok


async def run_batch(steps: list, call_fn, stop_on_error: bool = True, quiet: bool = False) -> dict:
    """Execute steps sequentially. call_fn(op, tab_id, args, timeout) -> payload.

    Returns {"all_ok": bool, "ran": n, "results": [{"i", "op", "ok", ...}]}.
    A step with verified:false / probe_error counts as NOT ok (same contract as
    `hapi <op>` exiting 1), so a batch never reports success on a click that
    did not land.
    """
    results = []
    all_ok = True
    aborted = False
    for i, step in enumerate(steps or []):
        if not isinstance(step, dict):
            results.append({"i": i, "ok": False, "error": "step must be an object {op, tab?, args?}"})
            all_ok = False
            if stop_on_error:
                aborted = True
                break
            continue
        op_name = step.get("op") or ""
        builder = STEP_OPS.get(op_name)
        if builder is None:
            results.append({"i": i, "op": op_name, "ok": False,
                            "error": f"unknown op {op_name!r}; valid: {', '.join(VALID_OPS)}"})
            all_ok = False
            if stop_on_error:
                aborted = True
                break
            continue
        sargs = dict(step.get("args") or {})
        if step.get("tab") is not None:
            sargs["tab"] = step["tab"]
        # v0.9.113: batch = volume mode → TURBO by default (flick cursor + zero-pause
        # real keys; hides NOTHING, so it is always safe/visible). Only interaction
        # steps (read ops stay byte-clean). A step can opt OUT with "turbo": false
        # for human pacing; explicit cursor_speed/speed win either way. The shared
        # builders apply the values.
        if op_name in _TURBO_STEP_OPS and sargs.get("turbo") is not False:
            sargs["turbo"] = True
        try:
            op, tab_id, op_args, timeout = builder(sargs)
        except (KeyError, TypeError) as e:
            results.append({"i": i, "op": op_name, "ok": False,
                            "error": f"invalid args for {op_name}: {e}"})
            all_ok = False
            if stop_on_error:
                aborted = True
                break
            continue
        try:
            # M2c per-step browser selector: a step may carry `client` (one batch can
            # drive several browsers). Passed as a kwarg ONLY when the step names one —
            # legacy three-positional call_fns keep working, and steps without a client
            # keep hapi_cli._RUN_CLIENT's CLI-level default (unchanged M2b behavior).
            # Signature is probed BEFORE the call: a TypeError from the op itself must
            # never trigger a second execution of a side-effecting step.
            step_client = str(step.get("client") or "").strip() or None
            if step_client and _accepts_client_kwarg(call_fn):
                payload = await call_fn(op, tab_id, op_args, timeout, client=step_client)
            else:
                payload = await call_fn(op, tab_id, op_args, timeout)
        except Exception as e:
            data = getattr(e, "data", None) or {}
            rec = {"i": i, "op": op_name, "ok": False, "error": str(e)}
            if data:
                rec["detail"] = data
            results.append(rec)
            all_ok = False
            if step.get("stop_on_error", stop_on_error):
                aborted = True
                break
            continue

        rec = {"i": i, "op": op_name, "ok": True}
        # capture: honour save_path inside a batch the same way the CLI --out does,
        # and never ship the base64 blob inside the batch report.
        if op == "capture" and isinstance(payload, dict) and payload.get("image"):
            b64 = payload["image"].split(",", 1)[1] if "," in payload["image"] else payload["image"]
            # never inline a screenshot blob in a batch report — that is the token cost we
            # are trying to avoid. Report size + (optional) saved path; the blob goes to disk.
            rec["image_bytes"] = len(b64)
            rec["mime"] = payload["image"].split(";", 1)[0].removeprefix("data:") or "image/jpeg"
            rec["result"] = {"captured": rec["mime"], "image_bytes": rec["image_bytes"]}
            if sargs.get("save_path"):
                path, nbytes = save_capture(sargs["save_path"], b64)
                rec["saved"] = str(path)
                rec["saved_bytes"] = nbytes
        elif _unverified(payload):
            rec["ok"] = False
            rec["not_verified"] = True
            rec["payload"] = payload if not quiet else {"verified": False}
            all_ok = False
            results.append(rec)
            if step.get("stop_on_error", stop_on_error):
                aborted = True
                break
            continue
        if not quiet and "result" not in rec:
            rec["result"] = payload
        results.append(rec)
    return {"all_ok": all_ok, "ran": len(results), "planned": len(steps or []),
            "aborted": aborted, "results": results}


def parse_steps(steps_json: str | None = None, file_path: str | None = None) -> list:
    """Parse --steps JSON (or a wrapper object {"steps": [...]}) / --file."""
    raw = None
    if file_path:
        raw = Path(file_path).expanduser().read_text(encoding="utf-8")
    elif steps_json:
        raw = steps_json
    else:
        raise ValueError("batch needs --steps '<json>' or --file <path>")
    data = json.loads(raw)
    if isinstance(data, dict):
        data = data.get("steps")
    if not isinstance(data, list):
        raise ValueError('steps must be a JSON array (or {"steps": [...]}) of {op, tab?, args?}')
    return data


def usage() -> str:
    return ("steps=[{op, tab?, args?, stop_on_error?}] — op is one of: " + ", ".join(VALID_OPS)
            + "\n  args use the same names as hapi_cli flags (selector, text, xy={x,y}, probe, real_keys, ...)")
