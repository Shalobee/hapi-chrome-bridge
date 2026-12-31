#!/usr/bin/env python3
"""Hapi Chrome Bridge — MCP stdio server (v0.9.85, full CLI parity in v0.9.86).

Exposes the bridge's browser-driving ops as MCP tools (full hapi_cli parity: 34 tools) so ANY MCP-capable agent
(Codex CLI, Claude Code, Gemini CLI, Cline, Goose, Copilot CLI, Cursor CLI, ...)
can drive the user's real signed-in Chrome with a one-line config change, instead of
shell-prompt-engineering per agent. The plain CLI (hapi_cli.py) stays as the
fallback surface for MCP-less agents.

Transport: MCP stdio — newline-delimited JSON-RPC 2.0 on stdin/stdout.
stdout is reserved for the protocol; ALL diagnostics go to stderr.
Each tool call opens one WS connection to the relay exactly like the CLI does
(reuses hapi_cli._call — same token/HAPI_URL/env rules, same approval-gate
`pending` handling).

Register examples:
  codex mcp add hapi -- python3 /path/to/bridge/hapi_mcp.py
  claude mcp add hapi -- python3 /path/to/bridge/hapi_mcp.py
  gemini mcp add hapi python3 /path/to/bridge/hapi_mcp.py
  goose:  ~/.config/goose/config.yaml -> extensions: {hapi: {type: stdio, cmd: python3, args: [.../hapi_mcp.py]}}
  cline:  cline_mcp_settings.json -> {"mcpServers": {"hapi": {"command": "python3", "args": [".../hapi_mcp.py"]}}}

Structure: pure `handle(msg, call_fn)` -> response dict | None, and a tiny
stdio loop around it, so tests can drive the protocol with a fake call_fn and
never touch the network.
"""
from __future__ import annotations

import asyncio
import base64
import json
import sys

SERVER_NAME = "hapi-chrome-bridge"
SERVER_VERSION = "0.9.87"
# Newest protocol version we fully implement; older clients echo their own.
SUPPORTED_PROTOCOL = ["2025-06-18", "2025-03-26", "2024-11-05"]
LATEST_PROTOCOL = SUPPORTED_PROTOCOL[0]

# ---------------------------------------------------------------- tools -----
# Each entry: name -> (description, inputSchema, builder)
# builder(args) -> (op, tab_id, op_args, timeout) — mirrors hapi_cli dispatch.

_TAB = {"type": "integer", "description": "Chrome tab id (from hapi_list_tabs)"}
# M2c multi-browser addressing: OPTIONAL browser selector on every browser-reaching tool
# (same ref grammar + error codes as the CLI's --client, ARCHITECTURE_MULTIBROWSER.md
# "Addressing"). tab stays INTEGER on the wire — strict MCP clients choke on union types,
# so there is deliberately no <slug>/<tabId> union here (the composite form in `tab` is
# rejected by the server, not parsed by this layer).
_CLIENT = {"type": "string", "description": (
    "Browser selector (multi-browser fleets): exact client_id, slug, label or unique "
    "id-prefix >= 4. With >= 2 browsers connected every tab op MUST name one. Addressing "
    "errors return a clients[] list — re-issue with one of those refs.")}
# v0.9.112 R5: the presence cursor is the USER's right — this door never forwards
# show_cursor:false unless the OPERATOR sets HAPI_ALLOW_NO_CURSOR=1 (the user's headless
# runs + tests). Same policy as hapi_cli._cursor_flag; agents cannot hide the cursor.
import os as _os
_ALLOW_NO_CURSOR = _os.environ.get("HAPI_ALLOW_NO_CURSOR") == "1"


def _cur(v):
    return True if (v is False and not _ALLOW_NO_CURSOR) else v


# v0.9.113: turbo — fast but FULLY visible (flick cursor + zero-pause real keys).
# Mirrors hapi_cli; hides nothing, so agents may use it freely. Operator default
# HAPI_TURBO=1. `batch` steps are turbo by default via the shared hapi_batch core.
_TURBO = _os.environ.get("HAPI_TURBO") == "1"


def _turbo_on(a):
    v = a.get("turbo")
    return _TURBO if v is None else bool(v)


_CURSOR = {
    "show_cursor": {"type": "boolean", "description": "Show the animated cursor (ALWAYS true since v0.9.112 — passing false is ignored unless the operator env HAPI_ALLOW_NO_CURSOR=1 is set)"},
    "turbo": {"type": "boolean", "description": "v0.9.113: fast but fully visible — quick cursor flick + (typing) real keystrokes with no pauses; hides nothing. batch does this by default; operator default HAPI_TURBO=1"},
    "cursor_speed": {"type": "number", "description": "Cursor animation speed multiplier (1 = normal, 2.5 = slow)"},
}
_XY = {"type": "object", "properties": {"x": {"type": "number"}, "y": {"type": "number"}}, "required": ["x", "y"]}


def _b_status(a): return ("status", None, {}, 5.0)
def _b_list(a): return ("list", None, {}, 5.0)


def _b_open(a):
    oa = {"url": a["url"]}
    if a.get("agent"):
        oa["agent"] = a["agent"]
    return ("open_tab", None, oa, 60.0)


def _b_navigate(a): return ("navigate", a["tab"], {"url": a["url"]}, 45.0)
def _b_get_text(a): return ("get_text", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_query(a): return ("query", a["tab"], {"selector": a["selector"]}, 45.0)
def _b_find(a): return ("find", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_forms(a): return ("forms", a["tab"], {}, 45.0)
def _b_press(a):
    pa = {"key": a["key"]}
    if a.get("modifiers"):
        pa["modifiers"] = a["modifiers"]
    return ("press", a["tab"], pa, 45.0)
def _b_scroll(a): return ("scroll", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_wait(a):
    wa = {"selector": a["selector"], "timeout_ms": a.get("timeout_ms", 10000)}
    if a.get("gone"):
        wa["gone"] = True
    return ("wait_for", a["tab"], wa, 45.0)
def _b_release(a): return ("release_tab", a["tab"], {}, 10.0)
def _b_netlog(a):
    # mirrors hapi_cli: reading arms continuous capture; disarm is exclusive
    if a.get("disarm"):
        return ("netlog", a["tab"], {"disarm": True}, 45.0)
    na = {"limit": a.get("limit") or 30}
    if a.get("since") is not None:
        na["since"] = a["since"]
    if a.get("type"):
        na["type"] = a["type"]
    return ("netlog", a["tab"], na, 45.0)


def _b_click(a):
    ca = {k: v for k, v in a.items() if k not in ("tab", "selector", "xy", "turbo") and v is not None}
    if "show_cursor" in ca:
        ca["show_cursor"] = _cur(ca["show_cursor"])   # v0.9.116 (external review): v0.9.112 policy was bypassable here — click/drag/dom_click copied show_cursor RAW while type_in/form_fill/click_verify applied _cur. Agents cannot hide the cursor; only operator HAPI_ALLOW_NO_CURSOR=1 passes false through.
    if _turbo_on(a):
        ca.setdefault("cursor_speed", 0.25)   # v0.9.113: flick, never off
    if a.get("xy"):
        ca["x"], ca["y"] = a["xy"]["x"], a["xy"]["y"]
        return ("click_xy", a["tab"], ca, 45.0)
    ca["selector"] = a["selector"]
    return ("click", a["tab"], ca, 45.0)


def _b_type_in(a):
    ta = {"selector": a["selector"], "text": a.get("text", "")}
    for k in ("real_keys", "clear", "focus_window", "show_cursor", "cursor_speed",
              "fast", "cadence", "speed"):   # v0.9.98 F2: fast/cadence/speed forwarded (real keys are the DEFAULT)
        if a.get(k) is not None:
            ta[k] = _cur(a[k]) if k == "show_cursor" else a[k]   # v0.9.112 R5
    if _turbo_on(a):   # v0.9.113: flick + zero-pause real keys (explicit values above win)
        ta.setdefault("cursor_speed", 0.25)
        ta.setdefault("speed", 0)
    return ("type_in", a["tab"], ta, _op_timeout("type_in", ta))


def _op_timeout(op, args, base=45.0):
    """Payload-scaled client deadline (long-typing fix). The scaling rules live
    in hapi_cli.op_timeout — ONE source for CLI and MCP so a 1000-char type
    never dies client-side at a flat 45 s on one door and survives on the other."""
    from hapi_cli import op_timeout   # lazy: hapi_batch imports this module, keep import graph quiet
    return op_timeout(op, args, base=base)


def _b_form_fill(a):
    ff = {"fields": a["fields"]}
    for k in ("focus_window", "show_cursor", "cursor_speed",
              "fast", "cadence", "speed"):   # v0.9.98 F2: op-level fast + cadence for all fields
        if a.get(k) is not None:
            ff[k] = _cur(a[k]) if k == "show_cursor" else a[k]   # v0.9.112 R5
    if _turbo_on(a):   # v0.9.113
        ff.setdefault("cursor_speed", 0.25)
        ff.setdefault("speed", 0)
    return ("form_fill", a["tab"], ff, _op_timeout("form_fill", ff, base=120.0))


def _b_eval(a):
    ea = {"js": a["js"]}
    if a.get("async_eval"):
        ea["async"] = True
    if a.get("name"):
        ea["name"] = a["name"]
    return ("eval", a["tab"], ea, 45.0)


def _b_eval_status(a): return ("eval_status", None, {"handle": a["handle"]}, 45.0)


def _b_drag(a):
    da = {k: v for k, v in a.items() if k not in ("tab", "from", "to", "from_xy", "to_xy", "turbo") and v is not None}
    if "show_cursor" in da:
        da["show_cursor"] = _cur(da["show_cursor"])   # v0.9.116 cursor policy (see _b_click)
    if _turbo_on(a):
        da.setdefault("cursor_speed", 0.25)
    da.setdefault("step_delay", 60)
    da.setdefault("hold_ms", 300)
    if a.get("from"):
        da["from_selector"] = a["from"]
    if a.get("to"):
        da["to_selector"] = a["to"]
    if a.get("from_xy"):
        da["from_xy"] = {"x": a["from_xy"]["x"], "y": a["from_xy"]["y"]}
    if a.get("to_xy"):
        da["to_xy"] = {"x": a["to_xy"]["x"], "y": a["to_xy"]["y"]}
    return ("drag", a["tab"], da, 120.0)


def _b_upload(a): return ("upload_file", a["tab"], {"selector": a["selector"], "files": a["files"]}, 60.0)
def _b_capture(a): return ("capture", a["tab"], {"full": bool(a.get("full")), "format": "jpeg", "quality": 82}, 120.0)
def _b_notify(a): return ("notify", None, {"title": a.get("title", "Hapi Agent"), "message": a["message"], "type": a.get("type")}, 10.0)


def _b_title_url(a): return ("title_url", a["tab"], {}, 15.0)
def _b_html(a): return ("html", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_type_focused(a):
    ta = {"text": a["text"]}
    for k in ("fast", "speed", "cadence"):   # long-typing fix: these were DROPPED here, making fast/speed documented-but-no-op through the MCP door (the extension always supported them)
        if a.get(k) is not None:
            ta[k] = a[k]
    if _turbo_on(a):   # v0.9.113: zero-pause real keys (no cursor to flick here)
        ta.setdefault("speed", 0)
    return ("type_focused", a["tab"], ta, _op_timeout("type_focused", ta))


def _b_dom_click(a):
    da = {k: v for k, v in a.items() if k not in ("tab", "turbo") and v is not None}
    if "show_cursor" in da:
        da["show_cursor"] = _cur(da["show_cursor"])   # v0.9.116 cursor policy (see _b_click)
    if _turbo_on(a):
        da.setdefault("cursor_speed", 0.25)
    return ("dom_click", a["tab"], da, 45.0)


def _b_click_verify(a):
    ca = {"selector": a["selector"]}
    for k in ("wait_ms", "probe", "show_cursor", "cursor_speed"):
        if a.get(k) is not None:
            ca[k] = _cur(a[k]) if k == "show_cursor" else a[k]   # v0.9.112 R5
    if _turbo_on(a):
        ca.setdefault("cursor_speed", 0.25)
    return ("click_and_verify", a["tab"], ca, 45.0)


def _b_autocomplete(a): return ("autocomplete_check", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_logs(a): return ("logs", a["tab"], {k: v for k, v in a.items() if k != "tab" and v is not None}, 45.0)
def _b_focus(a): return ("focus", a["tab"], {"selector": a["selector"]}, 45.0)
def _b_groups(a): return ("group_state", None, {}, 15.0)
def _b_reannounce(a): return ("reannounce", None, {}, 15.0)
def _b_eval_cancel(a): return ("eval_cancel", None, {"handle": a["handle"]}, 45.0)
def _b_stop_turn(a): return ("chat_stop_cli", None, {"session": a.get("session") or ""}, 15.0)


def _b_batch(a):
    # v0.9.87: pseudo-op — handle() runs the batch executor instead of one relay call.
    return ("batch", None, {"steps": a["steps"], "quiet": bool(a.get("quiet")),
                            "stop_on_error": bool(a.get("stop_on_error", True))}, 300.0)


def _tab_req(extra_props, req_extra=("tab",)):
    # v0.9.92 M0: the default req_extra=("tab",) used to make required=["tab","tab"].
    # Strict MCP clients (Codex CLI and friends) reject the WHOLE tool on a duplicate
    # required entry — 12 hapi tools silently vanished from their tool lists. Dedupe,
    # order-stable, so per-tool required lists stay exactly as documented.
    req = list(dict.fromkeys(list(req_extra) + ["tab"]))
    # M2c: `client` rides EVERY tab-scoped tool's properties as an OPTIONAL entry —
    # required lists stay exactly as before (no-dup gate + strict-client friendliness).
    return {"type": "object", "properties": {"tab": _TAB, "client": _CLIENT, **extra_props},
            "required": req}


TOOL_SPECS = {
    "hapi_status": ("Bridge + extension status (extension version, attached tabs).",
                    {"type": "object", "properties": {}}, _b_status),
    "hapi_list_tabs": ("List attached Chrome tabs (ids, titles, urls) — the tab ids every other tool needs.",
                       {"type": "object", "properties": {}}, _b_list),
    "hapi_open_tab": ("Open a NEW tab in the user's real Chrome (agent-owned, auto-attached + grouped). Returns tab_id.",
                      {"type": "object", "properties": {"url": {"type": "string"}, "agent": {"type": "string"}, "client": _CLIENT}, "required": ["url"]}, _b_open),
    "hapi_navigate": ("Navigate an attached tab to a URL.",
                      _tab_req({"url": {"type": "string"}}, ("url",)), _b_navigate),
    "hapi_get_text": ("Visible text of the page (or a selector subtree).",
                      _tab_req({"selector": {"type": "string"}, "max": {"type": "integer"}}), _b_get_text),
    "hapi_query": ("Query CSS selector -> matching elements summary.",
                   _tab_req({"selector": {"type": "string"}}, ("selector",)), _b_query),
    "hapi_find": ("Find elements by visible text; returns selectors you can click.",
                  _tab_req({"text": {"type": "string"}, "limit": {"type": "integer"}}, ("text",)), _b_find),
    "hapi_forms": ("List forms and inputs on the page (name/type/current value).",
                   _tab_req({}), _b_forms),
    "hapi_click": ("Trusted human-like click (CDP) by CSS selector or viewport xy. Verifies via activeElement probe when given --probe.",
                   _tab_req({"selector": {"type": "string"}, "xy": _XY, "probe": {"type": "string", "description": "JS expression evaluated after click; falsy = click failed to land"},
                             "synthetic": {"type": "boolean", "description": "Untrusted JS pointer fallback (last resort)"}, **_CURSOR}), _b_click),
    "hapi_type_in": ("Focus a field by selector and type text (default select-all+delete first). Real per-character key events with human cadence are the DEFAULT (fires autocomplete/debounce, visible caret); fast=true opts back into instant insertText (bulk fills); speed scales the cadence (0=no pauses). Verified focus: fails with needs_user_click when the window can't give focus.",
                     _tab_req({"selector": {"type": "string"}, "text": {"type": "string"},
                               "fast": {"type": "boolean", "description": "true = instant insertText, no key events/caret (bulk-fill escape; default is real per-key events)"},
                               "speed": {"type": "number", "description": "typing cadence multiplier (0 = real keys with zero pauses, 2 = twice as fast)"},
                               "cadence": {"type": "number", "description": "alias of speed"},
                               "real_keys": {"type": "boolean", "description": "LEGACY no-op — real keys are the default since v0.9.98"},
                               "clear": {"type": "boolean", "description": "false = append instead of select-all+delete first"},
                               "focus_window": {"type": "boolean", "description": "bring the window to front first (steals OS focus; use when CDP clicks cannot move DOM focus)"}, **_CURSOR}, ("selector",)), _b_type_in),
    "hapi_form_fill": ("Fill many fields in one op. fields=[{selector,text,fast?}]. Real per-key events + human cadence by DEFAULT; per-field fast=true (or op-level fast) = instant insertText; speed scales the cadence (0=no pauses).",
                       _tab_req({"fields": {"type": "array", "items": {"type": "object", "properties": {"selector": {"type": "string"}, "text": {"type": "string"}, "fast": {"type": "boolean", "description": "true = instant insertText for this field"}}}},
                                 "fast": {"type": "boolean", "description": "instant insertText for ALL fields (POD bulk-fill escape)"},
                                 "speed": {"type": "number", "description": "typing cadence multiplier for every field (0 = no pauses)"},
                                 "cadence": {"type": "number", "description": "alias of speed"},
                                 "focus_window": {"type": "boolean"}, **_CURSOR}, ("fields",)), _b_form_fill),
    "hapi_press": ("Press a key/combo (Enter, Tab, Escape, Control+s).",
                   _tab_req({"key": {"type": "string"}, "modifiers": {"type": "string", "description": "comma list: alt,ctrl,shift,meta (ctrl -> Ctrl+A)"}}, ("key",)), _b_press),
    "hapi_scroll": ("Scroll the page (dy positive=down) or a container selector.",
                    _tab_req({"dy": {"type": "integer"}, "selector": {"type": "string"}}), _b_scroll),
    "hapi_wait_for": ("Wait until a selector exists in the DOM.",
                      _tab_req({"selector": {"type": "string"}, "timeout_ms": {"type": "integer"}, "gone": {"type": "boolean", "description": "wait until the selector DISAPPEARS"}}, ("selector",)), _b_wait),
    "hapi_eval": ("Run JS in the page; returns the value. async_eval=true for long scripts (poll hapi_eval_status).",
                  _tab_req({"js": {"type": "string"}, "async_eval": {"type": "boolean"}, "name": {"type": "string"}}, ("js",)), _b_eval),
    "hapi_eval_status": ("Result of an async hapi_eval handle. handle accepts <slug>/<handle> to name the browser; at >= 2 browsers a bare handle resolves through the bridge's recorded owner.",
                         {"type": "object", "properties": {"handle": {"type": "string"}, "client": _CLIENT}, "required": ["handle"]}, _b_eval_status),
    "hapi_drag": ("Trusted CDP mouse drag (sortable/dnd-kit grids): from/to are CSS selectors or {x,y}. ONE held debugger session; verifies DOM index moved.",
                  _tab_req({"from": {"type": "string"}, "to": {"type": "string"}, "from_xy": _XY, "to_xy": _XY,
                            "step_delay": {"type": "integer"}, "hold_ms": {"type": "integer"}, "probe": {"type": "string"}, **_CURSOR}), _b_drag),
    "hapi_upload": ("Set file(s) on an <input type=file> via CDP — no file dialog. files are absolute paths ON THE BROWSER'S machine (e.g. C:\\\\...).",
                    _tab_req({"selector": {"type": "string"}, "files": {"type": "array", "items": {"type": "string"}}}, ("selector", "files")), _b_upload),
    "hapi_capture": ("Screenshot the tab (JPEG) — returned as an MCP image you can SEE inline.",
                     _tab_req({"full": {"type": "boolean", "description": "full page instead of viewport"}, "save_path": {"type": "string", "description": "also write the JPEG to this path on the MCP server machine"}}), _b_capture),
    "hapi_netlog": ("Per-tab network journal (method/url/status/timing; reading arms capture).",
                    _tab_req({"limit": {"type": "integer"}, "since": {"type": "number", "description": "only entries from the last N seconds"}, "type": {"type": "string", "description": "comma list of resource types (XHR,Fetch,Document)"}, "disarm": {"type": "boolean", "description": "stop continuous capture (releases the persistent attach)"}}), _b_netlog),
    "hapi_release": ("Release a tab's checkout lease so another driver can take it.",
                     _tab_req({}), _b_release),
    "hapi_notify": ("Show a Chrome toast for the human user.",
                    {"type": "object", "properties": {"message": {"type": "string"}, "title": {"type": "string"}, "type": {"type": "string", "enum": ["info", "warning", "error"]}, "client": _CLIENT}, "required": ["message"]}, _b_notify),
    # ---- v0.9.86 parity tier: every remaining hapi_cli op, same wire args ----
    "hapi_title_url": ("Cheap tab title + url check (lighter than hapi_get_text; use to confirm navigation).",
                       _tab_req({}), _b_title_url),
    "hapi_html": ("outerHTML of a selector (for structure/attrs get_text can't show).",
                  _tab_req({"selector": {"type": "string"}, "max": {"type": "integer"}}, ("selector",)), _b_html),
    "hapi_dom_click": ("Click by text/label/selector: trusted CDP click at the element center first (visual cursor by default), in-page .click() as fallback. Use for plain-div buttons or when trusted input is wedged.",
                       _tab_req({"selector": {"type": "string"}, "label": {"type": "string", "description": "aria-label match if no selector"}, "text": {"type": "string", "description": "match by trimmed innerText (deepest wins)"}, **_CURSOR}), _b_dom_click),
    "hapi_click_and_verify": ("Click + read back activeElement and URL in ONE round-trip. Preferred over click+get_text for verifying a click landed.",
                              _tab_req({"selector": {"type": "string"}, "wait_ms": {"type": "integer"}, "probe": {"type": "string", "description": "truthy JS; if falsy auto-retries synthetic and reports which path worked (via)"}, **_CURSOR}, ("selector",)), _b_click_verify),
    "hapi_type_focused": ("Type trusted CDP text into the ALREADY-focused field (no selector lookup, no clear). Real per-character key events with human cadence are the DEFAULT (fires autocomplete/debounce, visible caret); fast=true opts back into instant insertText (bulk fills); speed scales the cadence (0=no pauses). Long texts get a payload-scaled deadline; on timeout the op is cancelled extension-side and the error reports typed_so_far — do NOT retry blindly (double-typing).",
                          _tab_req({"text": {"type": "string"},
                                    "fast": {"type": "boolean", "description": "true = instant insertText, no key events/caret (bulk-fill escape; default is real per-key events)"},
                                    "speed": {"type": "number", "description": "typing cadence multiplier (0 = real keys with zero pauses, 2 = twice as fast)"},
                                    "cadence": {"type": "number", "description": "alias of speed"}}, ("text",)), _b_type_focused),
    "hapi_focus": ("Attempt .focus() and report whether activeElement actually moved (dead-input diagnostic).",
                   _tab_req({"selector": {"type": "string"}}, ("selector",)), _b_focus),
    "hapi_autocomplete_check": ("Read the current autocomplete/combobox suggestions under the focused input.",
                                _tab_req({"limit": {"type": "integer"}}), _b_autocomplete),
    "hapi_logs": ("Page console + error journal for the tab (diagnose broken pages without a DevTools attach).",
                  _tab_req({"limit": {"type": "integer"}, "clear": {"type": "boolean", "description": "empty the buffers after reading"}}), _b_logs),
    "hapi_groups": ("Extension-side tab-group state + service-worker log (diagnostic when tabs look lost).",
                    {"type": "object", "properties": {"client": _CLIENT}}, _b_groups),
    "hapi_reannounce": ("Ask the extension to re-send its attached tabs — fixes a stale tab list after an SW reload.",
                        {"type": "object", "properties": {"client": _CLIENT}}, _b_reannounce),
    "hapi_eval_cancel": ("Cancel a running async hapi_eval (sets the cancel flag and kills the pending call). handle accepts <slug>/<handle> to name the browser.",
                         {"type": "object", "properties": {"handle": {"type": "string"}, "client": _CLIENT}, "required": ["handle"]}, _b_eval_cancel),
    "hapi_stop_turn": ("Stop a running chat-relay turn (escape hatch when Chrome sockets stall). session=name, or omit for the single running turn.",
                       {"type": "object", "properties": {"session": {"type": "string"}}}, _b_stop_turn),
    "hapi_batch": ("Run MANY browser ops in ONE call (sequentially) — one model turn instead of N, which is the cheap way to drive Chrome. steps=[{op, tab?, client?, args?, stop_on_error?}]; op names and args match the hapi CLI exactly; client picks the browser per step (one batch can drive several browsers). Returns per-step results; a step with verified:false counts as failed.",
                   {"type": "object", "properties": {
                       "steps": {"type": "array", "items": {"type": "object", "properties": {
                           "op": {"type": "string", "description": "status, list, open, navigate, get_text, html, title_url, query, find, forms, click, click_xy via click+xy, click_and_verify, dom_click, type, type_in, type_focused, form_fill, press, scroll, eval, eval_status, eval_cancel, drag, upload, wait_for, autocomplete_check, logs, focus, netlog, capture, groups, reannounce, release, stop"},
                           "tab": {"type": "integer", "description": "tab id for tab-scoped ops"},
                           "client": _CLIENT,
                           "args": {"type": "object", "description": "op args, same names as hapi_cli flags (selector, text, xy:{x,y}, probe, real_keys, full, save_path, ...)"}},
                           "required": ["op"]}},
                       "quiet": {"type": "boolean", "description": "return ok/error per step only (no payloads) — cheapest"},
                       "stop_on_error": {"type": "boolean", "description": "default true; false keeps going after a failed step"}},
                       "required": ["steps"]}, _b_batch),
}


# Token budget control (MEASURED on the tools/list payload, ~3.6 chars/token):
#   full  = 35 tools, ~3949 tokens — every hapi_cli op as its own typed tool (default)
#   basic = 22 tools, ~2443 tokens — the core driving set
#   batch =  7 tools, ~1114 tokens — hapi_batch + the 6 hottest tools; batches do the rest
# Set HAPI_MCP_TOOLSET=basic|batch to shrink the per-turn schema cost.
BASIC_TOOLS = {
    "hapi_status", "hapi_list_tabs", "hapi_open_tab", "hapi_navigate", "hapi_get_text",
    "hapi_query", "hapi_find", "hapi_forms", "hapi_click", "hapi_type_in", "hapi_form_fill",
    "hapi_press", "hapi_scroll", "hapi_wait_for", "hapi_eval", "hapi_eval_status",
    "hapi_drag", "hapi_upload", "hapi_capture", "hapi_netlog", "hapi_release", "hapi_notify",
}
BATCH_TOOLS = {
    "hapi_batch", "hapi_status", "hapi_list_tabs", "hapi_find", "hapi_click",
    "hapi_type_in", "hapi_get_text",
}


def active_tool_specs() -> dict:
    import os
    prof = os.environ.get("HAPI_MCP_TOOLSET", "full").strip().lower()
    if prof in ("basic", "minimal"):
        return {k: v for k, v in TOOL_SPECS.items() if k in BASIC_TOOLS}
    if prof == "batch":
        return {k: v for k, v in TOOL_SPECS.items() if k in BATCH_TOOLS}
    return TOOL_SPECS


def tool_descriptors() -> list:
    out = []
    for name, (desc, schema, _) in active_tool_specs().items():
        out.append({"name": name, "description": desc, "inputSchema": schema})
    return out


# ------------------------------------------------------- protocol core ------
def _err(rid, code, message):
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}


def _result(rid, result):
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def _text_payload(payload) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2)


# ---- v0.9.106 B7: live-call registry --------------------------------------------------
# serve_stdio runs every message as its own task, so a `notifications/cancelled` for a
# running tools/call actually lands WHILE the call runs. The registry maps the MCP
# request id -> {task, cancel}: `task` is the handler task (cancelled -> hapi_cli._call
# sends op_cancel for the bridge rid before propagating), and `cancel` is an optional
# call_fn-provided callback (cancel_cb kwarg) for transports that want to cancel the
# underlying bridge op directly. In-process `handle()` without serve_stdio keeps working
# unchanged: call_fns without a cancel_cb kwarg are called byte-identically.
_inflight: dict = {}


def _accepts_kw(fn, name: str) -> bool:
    try:
        import inspect
        sig = inspect.signature(fn)
        return (name in sig.parameters or
                any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()))
    except (TypeError, ValueError):
        return False


async def _with_cancel_ctx(rid, call_fn, op, tab_id, op_args, timeout, client=None):
    """Register this live call (task + cancel callback) around the call_fn invocation."""
    cb = _live_cancel(rid) if rid is not None else None
    if rid is not None:
        _inflight[rid] = {"task": asyncio.current_task(), "cancel": cb}
    try:
        if _accepts_kw(call_fn, "cancel_cb"):
            if client is not None:
                return await call_fn(op, tab_id, op_args, timeout, client=client, cancel_cb=cb)
            return await call_fn(op, tab_id, op_args, timeout, cancel_cb=cb)
        if client is not None:
            return await call_fn(op, tab_id, op_args, timeout, client=client)
        return await call_fn(op, tab_id, op_args, timeout)
    finally:
        if rid is not None:
            _inflight.pop(rid, None)


def _live_cancel(rid):
    """cancel_cb handed to aware call_fns: cancelling the handler TASK is what actually
    stops the bridge op (hapi_cli._call's CancelledError branch sends op_cancel), so the
    callback marks the task for cancellation."""
    def _cb():
        e = _inflight.get(rid)
        if e and e.get("task") is not None:
            e["task"].cancel()
    return _cb


async def handle(msg: dict, call_fn) -> dict | None:
    """Pure JSON-RPC/MCP handler. call_fn(op, tab_id, args, timeout) -> payload
    (async; raises on op failure). Returns the response dict, or None for notifications."""
    method = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        asked = params.get("protocolVersion")
        pv = asked if asked in SUPPORTED_PROTOCOL else LATEST_PROTOCOL
        return _result(rid, {
            "protocolVersion": pv,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        })
    if method in ("notifications/initialized", "notifications/cancelled", "initialized"):
        return None
    if method == "ping":
        return _result(rid, {})
    if method == "tools/list":
        return _result(rid, {"tools": tool_descriptors()})
    if method == "tools/call":
        name = params.get("name") or ""
        args = params.get("arguments") or {}
        spec = active_tool_specs().get(name)
        if spec is None:
            return _err(rid, -32602, f"unknown tool: {name}")
        _, _, builder = spec
        # M2c: the optional browser selector rides its OWN field on the wire run frame
        # (alongside tabId) — pop it centrally so it can never leak into the op args of
        # the many builders that pass through unknown keys.
        client_ref = str(args.pop("client", "") or "").strip() or None
        try:
            op, tab_id, op_args, timeout = builder(args)
        except (KeyError, TypeError) as e:
            return _err(rid, -32602, f"invalid arguments for {name}: {e}")
        if op == "batch":
            # v0.9.87: batch = N relay ops in one tool call. Imported lazily (hapi_batch
            # imports this module, so a top-level import would be circular).
            # M2c per-step routing: a step may carry its own `client` (one batch can drive
            # several browsers); hapi_batch.run_batch threads it to call_fn per step.
            import hapi_batch
            summary = await hapi_batch.run_batch(op_args["steps"], call_fn,
                                                 stop_on_error=op_args["stop_on_error"],
                                                 quiet=op_args["quiet"])
            return _result(rid, {"content": [{"type": "text", "text": _text_payload(summary)}],
                                 "isError": not summary["all_ok"]})
        try:
            if client_ref:
                payload = await _with_cancel_ctx(rid, call_fn, op, tab_id, op_args, timeout, client_ref)
            else:
                payload = await _with_cancel_ctx(rid, call_fn, op, tab_id, op_args, timeout)
        except Exception as e:  # bridge/op failure -> tool error, not protocol error
            data = getattr(e, "data", None) or {}
            text = f"error: {e}"
            # v0.9.98 F1: MCP clients see errors as TEXT only — name the machine-readable
            # tab_paused code explicitly so "the user took over this tab" is never lost:
            # the agent must wait for a Resume (or ask the user), not retry-loop a tab a
            # human now owns.
            if data.get("tab_paused") or data.get("code") == "tab_paused":
                text += ("\nnote: tab_paused — the user clicked Take over in this tab and holds "
                         "control; every op on it is refused until they click Resume in the banner "
                         "(do not retry — ask them to resume instead).")
            if data:
                text += "\n" + json.dumps(data, ensure_ascii=False)
            return _result(rid, {"content": [{"type": "text", "text": text}], "isError": True})

        # capture: return the screenshot as native MCP image content
        if name == "hapi_capture" and isinstance(payload, dict) and payload.get("image"):
            data_url = payload["image"]
            mime = data_url.split(";", 1)[0].removeprefix("data:") or "image/jpeg"
            b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
            content = [{"type": "image", "data": b64, "mimeType": mime}]
            save_path = args.get("save_path")
            if save_path:  # mirrors CLI --out: also leave a file for downstream tools
                import hapi_batch
                pth, nbytes = hapi_batch.save_capture(save_path, b64)
                content.append({"type": "text", "text": f"saved: {pth} ({nbytes} bytes, {mime})"})
            return _result(rid, {"content": content})

        # verified-style ops: surface unverified results as tool errors (matches CLI rc=1)
        unverified = isinstance(payload, dict) and (
            (not payload.get("verified") and "verified" in payload) or payload.get("probe_error"))
        text = _text_payload(payload)
        if unverified:
            text = ("NOT verified (page may be input-wedged; try synthetic:true last-resort): "
                    + text)
        return _result(rid, {"content": [{"type": "text", "text": text}], "isError": bool(unverified)})

    if rid is not None:
        return _err(rid, -32601, f"method not found: {method}")
    return None


async def _real_call(op, tab_id, args, timeout, client=None):
    import hapi_cli  # same relay, same token rules, same pending-approval wait
    # v0.9.98 F1 banner "<who>": the CLI stamps run frames with HAPI_TASK (the agent/task
    # name) which feeds the in-page banner. An MCP session that never set HAPI_TASK would
    # render as anonymous "an agent" — name it instead. An explicit HAPI_TASK (agent or
    # profile name) always wins; we only fill the blank.
    if not hapi_cli.TASK:
        hapi_cli.TASK = "MCP agent"
    # M2c: the browser selector rides its own field on the wire run frame (hapi_cli._call).
    return await hapi_cli._call(op, tab_id, args, timeout=timeout, client=client)


def _route_cancelled(msg: dict) -> None:
    """v0.9.106 B7: MCP `notifications/cancelled` -> cancel the live call for that id.
    Cancelling the handler task runs hapi_cli._call's CancelledError branch, which sends
    op_cancel for the bridge rid before propagating — pre-fix this notification was
    parsed, ignored by handle() (it carries no id handler), and the tool call kept
    running to its full 30-minute deadline."""
    rid = msg.get("requestId", msg.get("params", {}).get("requestId")
                 if isinstance(msg.get("params"), dict) else None)
    if rid is None:
        return
    e = _inflight.get(rid)
    if e:
        cb = e.get("cancel")
        try:
            (cb or _live_cancel(rid))()
        except Exception:
            pass


async def serve_stdio() -> None:
    """v0.9.106 B7: the read loop stays LIVE while a tool call runs. Pre-fix serve_stdio
    `await handle(msg)` inline: a 30-minute hapi_type_in blocked EVERYTHING — no
    notifications/cancelled was ever read, no hapi_status could be answered, the whole
    MCP session serialized behind one op. Now every message is its own task; writes are
    serialized through a lock so responses never interleave mid-line."""
    stdin_buf = sys.stdin.buffer
    stdout_buf = sys.stdout.buffer
    w_lock = asyncio.Lock()

    async def emit(resp):
        async with w_lock:
            stdout_buf.write((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
            stdout_buf.flush()

    async def run_one(msg):
        try:
            resp = await handle(msg, _real_call)
        except asyncio.CancelledError:
            # The client cancelled this call (notifications/cancelled): per MCP, no
            # response is required for a cancelled request; the op itself was already
            # op_cancel'd by hapi_cli._call's CancelledError branch.
            return
        except Exception as e:  # never let one bad call kill the server
            sys.stderr.write(f"[hapi-mcp] handler error: {e}\n")
            rid = msg.get("id")
            if rid is not None:
                await emit(_err(rid, -32603, f"internal error: {e}"))
            return
        if resp is not None:
            await emit(resp)

    tasks: dict = {}
    while True:
        line = await asyncio.to_thread(stdin_buf.readline)
        if not line:
            break
        try:
            msg = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(msg, dict):
            continue
        if msg.get("method") == "notifications/cancelled":
            _route_cancelled(msg)
            continue
        t = asyncio.create_task(run_one(msg))
        if msg.get("id") is not None:
            tasks[msg["id"]] = t
            t.add_done_callback(lambda _t, _id=msg["id"]: tasks.pop(_id, None))
    for t in list(tasks.values()):
        t.cancel()


def main() -> int:
    print(f"[hapi-mcp] serving MCP stdio (bridge at {__import__('os').environ.get('HAPI_URL', 'ws://127.0.0.1:16319')})", file=sys.stderr)
    try:
        asyncio.run(serve_stdio())
    except (KeyboardInterrupt, EOFError):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
