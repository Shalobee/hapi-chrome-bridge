#!/usr/bin/env python3
"""tests_hapi_mcp.py — pure tests for the MCP stdio server (v0.9.85).

Drives handle() with a fake call_fn (no WS, no Chrome) and asserts the exact
protocol + tool-builder semantics. Also smoke-tests the real stdio loop as a
subprocess (initialize + tools/list only — no relay needed).

Run: python3 tests/tests_hapi_mcp.py
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "bridge"))
import hapi_mcp  # noqa: E402

PASS = 0
FAIL = 0


def check(name, cond, extra=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok  {name}")
    else:
        FAIL += 1
        print(f"  FAIL {name} {extra}")


class FakeErr(Exception):
    def __init__(self, msg, data=None):
        super().__init__(msg)
        self.data = data or {}


class Calls:
    """Records builder output; returns canned payloads."""
    def __init__(self, payload=None):
        self.seen = []
        self.payload = payload if payload is not None else {"hello": "world"}

    async def __call__(self, op, tab_id, args, timeout):
        self.seen.append((op, tab_id, args, timeout))
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload


import asyncio


def H(msg, fn):
    return asyncio.run(hapi_mcp.handle(msg, fn))


def call_tool(calls, name, arguments):
    return H({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
              "params": {"name": name, "arguments": arguments}}, calls)


def main():
    # --- initialize / lifecycle ---
    r = H({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                         "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                    "clientInfo": {"name": "t", "version": "1"}}}, None)
    check("initialize echoes newest protocol", r["result"]["protocolVersion"] == "2025-06-18")
    check("initialize advertises tools capability", "tools" in r["result"]["capabilities"])
    check("initialize serverInfo", r["result"]["serverInfo"]["name"] == "hapi-chrome-bridge"
          and r["result"]["serverInfo"]["version"] == "0.9.87")

    r = H({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                         "params": {"protocolVersion": "2024-11-05"}}, None)
    check("initialize echoes older client protocol", r["result"]["protocolVersion"] == "2024-11-05")

    check("initialized notification -> no response",
          H({"jsonrpc": "2.0", "method": "notifications/initialized"}, None) is None)
    r = H({"jsonrpc": "2.0", "id": 7, "method": "ping"}, None)
    check("ping -> empty result", r.get("result") == {})

    # --- tools/list ---
    r = H({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, None)
    tools = r["result"]["tools"]
    check("tools/list count >= 20", len(tools) >= 20, f"got {len(tools)}")
    check("every tool has name/description/inputSchema(object)",
          all(t.get("name") and t.get("description") and t["inputSchema"].get("type") == "object" for t in tools))
    names = {t["name"] for t in tools}
    for must in ("hapi_status", "hapi_list_tabs", "hapi_click", "hapi_type_in", "hapi_drag",
                 "hapi_upload", "hapi_capture", "hapi_form_fill", "hapi_eval", "hapi_open_tab"):
        check(f"tool present: {must}", must in names)
    # v0.9.79-era cursor default must be documented visible-by-default;
    # v0.9.112 strengthened the wording to "ALWAYS true" (doors ignore suppress).
    click_tool = next(t for t in tools if t["name"] == "hapi_click")
    _scd = click_tool["inputSchema"]["properties"]["show_cursor"]["description"]
    check("click tool documents cursor always on", "ALWAYS true" in _scd or "default true" in _scd)

    # --- builders: exact op/arg mapping mirrors hapi_cli ---
    c = Calls()
    r = call_tool(c, "hapi_click", {"tab": 42, "xy": {"x": 10, "y": 20}, "show_cursor": False})
    op, tab, args, to = c.seen[0]
    check("click xy -> click_xy + cursor policy enforced (show_cursor:false -> True)",
          op == "click_xy" and tab == 42 and args["x"] == 10 and args["y"] == 20 and args["show_cursor"] is True)
    check("click result isError false", r["result"]["isError"] is False
          and r["result"]["content"][0]["type"] == "text")

    c = Calls()
    call_tool(c, "hapi_click", {"tab": 42, "selector": "#btn", "probe": "x"})
    op, tab, args, to = c.seen[0]
    check("click selector -> click op", op == "click" and args["selector"] == "#btn" and args["probe"] == "x")

    # v0.9.113 turbo: fast but fully visible — flick cursor + (typing) real keys with
    # zero pauses. 'turbo' itself must never ride the wire; explicit values win.
    c = Calls()
    call_tool(c, "hapi_click", {"tab": 42, "selector": "#btn", "turbo": True})
    op, tab, args, to = c.seen[0]
    check("click turbo -> cursor_speed 0.25, no turbo key on wire",
          args.get("cursor_speed") == 0.25 and "turbo" not in args, str(args))
    c = Calls()
    call_tool(c, "hapi_type_in", {"tab": 42, "selector": "#f", "text": "x", "turbo": True})
    op, tab, args, to = c.seen[0]
    check("type_in turbo -> speed 0 + flick cursor", args.get("speed") == 0
          and args.get("cursor_speed") == 0.25 and "turbo" not in args, str(args))
    c = Calls()
    call_tool(c, "hapi_click", {"tab": 42, "selector": "#btn", "turbo": True, "cursor_speed": 1})
    check("explicit cursor_speed survives turbo", c.seen[0][2].get("cursor_speed") == 1,
          str(c.seen[0][2]))

    c = Calls()
    call_tool(c, "hapi_drag", {"tab": 5, "from": "#a", "to": "#b", "hold_ms": 450})
    op, tab, args, to = c.seen[0]
    check("drag from/to -> from_selector/to_selector + defaults + 120s timeout",
          op == "drag" and args["from_selector"] == "#a" and args["to_selector"] == "#b"
          and args["hold_ms"] == 450 and args["step_delay"] == 60 and to == 120.0)

    c = Calls()
    call_tool(c, "hapi_upload", {"tab": 5, "selector": "input[type=file]", "files": ["/a.png", "/b.png"]})
    op, tab, args, to = c.seen[0]
    check("upload -> upload_file with files list", op == "upload_file" and args["files"] == ["/a.png", "/b.png"])

    c = Calls()
    call_tool(c, "hapi_open_tab", {"url": "https://x.test"})
    op, tab, args, to = c.seen[0]
    check("open_tab is bridge-level (tab None)", op == "open_tab" and tab is None and args["url"] == "https://x.test")

    c = Calls()
    call_tool(c, "hapi_eval", {"tab": 3, "js": "1+1", "async_eval": True})
    op, tab, args, to = c.seen[0]
    check("async_eval -> async:true in op args", op == "eval" and args.get("async") is True)

    # --- error semantics ---
    r = call_tool(Calls(), "hapi_bogus", {})
    check("unknown tool -> protocol error -32602", r["error"]["code"] == -32602)

    r = call_tool(Calls(), "hapi_navigate", {"tab": 1})  # missing url
    check("missing required arg -> protocol error -32602", r["error"]["code"] == -32602)

    c = Calls(FakeErr("target not found", {"needs_user_click": True, "activeEl": "BODY"}))
    r = call_tool(c, "hapi_click", {"tab": 1, "selector": "#x"})
    check("op failure -> isError tool result with structured fields",
          r["result"]["isError"] is True and "needs_user_click" in r["result"]["content"][0]["text"])

    c = Calls({"verified": False, "via": "cdp", "value": False})
    r = call_tool(c, "hapi_click", {"tab": 1, "selector": "#x", "probe": "document.activeElement"})
    check("verified:false -> isError true (matches CLI rc=1)", r["result"]["isError"] is True)

    c = Calls({"verified": True, "value": True})
    r = call_tool(c, "hapi_click", {"tab": 1, "selector": "#x", "probe": "1"})
    check("verified:true -> isError false", r["result"]["isError"] is False)

    # --- capture: native MCP image content ---
    png = "data:image/jpeg;base64," + "AAECAw=="
    c = Calls({"image": png})
    r = call_tool(c, "hapi_capture", {"tab": 9})
    content = r["result"]["content"][0]
    check("capture -> image content with raw b64 + mime",
          content["type"] == "image" and content["data"] == "AAECAw==" and content["mimeType"] == "image/jpeg")

    # --- v0.9.87 batch tool: N ops in one tool call, routed to the shared core ---
    check("tool present: hapi_batch", "hapi_batch" in names)
    c = Calls()
    r = call_tool(c, "hapi_batch", {"steps": [{"op": "status"},
                                              {"op": "click", "tab": 4, "args": {"xy": {"x": 1, "y": 2}}},
                                              {"op": "list"}]})
    check("batch runs all steps through the same call_fn",
          [s[0] for s in c.seen] == ["status", "click_xy", "list"], f"{c.seen}")
    summary = json.loads(r["result"]["content"][0]["text"])
    check("batch summary shape + isError false",
          r["result"]["isError"] is False and summary["all_ok"] is True and summary["ran"] == 3)

    c = Calls()
    r = call_tool(c, "hapi_batch", {"steps": [{"op": "status"}, {"op": "bogus"}]})
    summary = json.loads(r["result"]["content"][0]["text"])
    check("batch unknown step -> isError true",
          r["result"]["isError"] is True and summary["all_ok"] is False
          and "valid:" in summary["results"][1]["error"])

    c = Calls({"verified": False, "via": "cdp", "value": False})
    r = call_tool(c, "hapi_batch", {"steps": [{"op": "click_and_verify", "tab": 2,
                                               "args": {"selector": "#b", "probe": "0"}}]})
    check("batch step with verified:false -> isError true (CLI rc=1 contract)",
          r["result"]["isError"] is True)

    c = Calls()
    call_tool(c, "hapi_batch", {"steps": [{"op": "get_text", "tab": 1, "args": {}}], "quiet": True})
    summary = json.loads(call_tool(Calls(), "hapi_batch",
                                   {"steps": [{"op": "status"}], "quiet": True})["result"]["content"][0]["text"])
    check("batch quiet flag forwarded", "result" not in summary["results"][0])

    # toolset tiers (schema token budget)
    import os as _os0
    _os0.environ["HAPI_MCP_TOOLSET"] = "batch"
    try:
        bt = {t["name"] for t in hapi_mcp.tool_descriptors()}
        check("toolset=batch serves batch + 6 hot tools", len(bt) == 7, f"got {len(bt)}")
        check("toolset=batch keeps the hot paths typed",
              {"hapi_find", "hapi_click", "hapi_type_in", "hapi_get_text"} <= bt)
        check("toolset=batch drops the long tail", "hapi_drag" not in bt)
    finally:
        _os0.environ.pop("HAPI_MCP_TOOLSET", None)

    # --- v0.9.86 CLI parity tier: every remaining hapi_cli op reachable over MCP ---
    for must in ("hapi_title_url", "hapi_html", "hapi_dom_click", "hapi_click_and_verify",
                 "hapi_type_focused", "hapi_focus", "hapi_autocomplete_check", "hapi_logs",
                 "hapi_groups", "hapi_reannounce", "hapi_eval_cancel", "hapi_stop_turn"):
        check(f"parity tool present: {must}", must in names)

    c = Calls()
    call_tool(c, "hapi_html", {"tab": 7, "selector": "#root", "max": 1000})
    op, tab, args, to = c.seen[0]
    check("html -> html op with selector+max", op == "html" and tab == 7 and args["selector"] == "#root" and args["max"] == 1000)

    c = Calls()
    call_tool(c, "hapi_click_and_verify", {"tab": 7, "selector": "#b", "wait_ms": 400, "probe": "1"})
    op, tab, args, to = c.seen[0]
    check("click_and_verify -> same wire op, wait_ms/probe forwarded",
          op == "click_and_verify" and args["selector"] == "#b" and args["wait_ms"] == 400 and args["probe"] == "1")

    c = Calls({"verified": False, "via": "cdp", "value": False})
    r = call_tool(c, "hapi_click_and_verify", {"tab": 7, "selector": "#b", "probe": "0"})
    check("click_and_verify verified:false -> isError true", r["result"]["isError"] is True)

    c = Calls()
    call_tool(c, "hapi_dom_click", {"tab": 7, "text": "GENERATE", "show_cursor": False})
    op, tab, args, to = c.seen[0]
    check("dom_click forwards text + cursor policy enforced", op == "dom_click" and args["text"] == "GENERATE" and args["show_cursor"] is True)

    c = Calls()
    call_tool(c, "hapi_type_focused", {"tab": 7, "text": "hi"})
    op, tab, args, to = c.seen[0]
    check("type_focused -> type_focused op with text", op == "type_focused" and args["text"] == "hi")

    c = Calls()
    call_tool(c, "hapi_logs", {"tab": 7, "limit": 5, "clear": True})
    op, tab, args, to = c.seen[0]
    check("logs -> logs op limit/clear", op == "logs" and args["limit"] == 5 and args["clear"] is True)

    c = Calls()
    call_tool(c, "hapi_autocomplete_check", {"tab": 7, "limit": 3})
    op, tab, args, to = c.seen[0]
    check("autocomplete_check forwarded", op == "autocomplete_check" and args["limit"] == 3)

    c = Calls()
    call_tool(c, "hapi_focus", {"tab": 7, "selector": "#q"})
    op, tab, args, to = c.seen[0]
    check("focus -> focus op with selector", op == "focus" and args["selector"] == "#q")

    c = Calls()
    call_tool(c, "hapi_title_url", {"tab": 7})
    op, tab, args, to = c.seen[0]
    check("title_url -> title_url op", op == "title_url" and tab == 7)

    c = Calls()
    call_tool(c, "hapi_groups", {})
    op, tab, args, to = c.seen[0]
    check("groups -> group_state bridge-level", op == "group_state" and tab is None)

    c = Calls()
    call_tool(c, "hapi_reannounce", {})
    op, tab, args, to = c.seen[0]
    check("reannounce bridge-level", op == "reannounce" and tab is None)

    c = Calls()
    call_tool(c, "hapi_eval_cancel", {"handle": "ev_3_loop"})
    op, tab, args, to = c.seen[0]
    check("eval_cancel -> eval_cancel bridge-level with handle", op == "eval_cancel" and tab is None and args["handle"] == "ev_3_loop")

    c = Calls()
    call_tool(c, "hapi_stop_turn", {})
    op, tab, args, to = c.seen[0]
    check("stop_turn -> chat_stop_cli with empty session", op == "chat_stop_cli" and args["session"] == "")

    # flag parity on tools that already existed
    c = Calls()
    call_tool(c, "hapi_type_in", {"tab": 7, "selector": "#q", "text": "x", "real_keys": True,
                                  "clear": False, "focus_window": True})
    op, tab, args, to = c.seen[0]
    check("type_in forwards real_keys/clear/focus_window",
          args["real_keys"] is True and args["clear"] is False and args["focus_window"] is True)

    c = Calls()
    call_tool(c, "hapi_press", {"tab": 7, "key": "a", "modifiers": "ctrl"})
    op, tab, args, to = c.seen[0]
    check("press forwards modifiers", args["modifiers"] == "ctrl")

    c = Calls()
    call_tool(c, "hapi_wait_for", {"tab": 7, "selector": ".busy", "gone": True})
    op, tab, args, to = c.seen[0]
    check("wait_for gone flag + CLI-matching 10s default", args["gone"] is True and args["timeout_ms"] == 10000)

    c = Calls()
    call_tool(c, "hapi_netlog", {"tab": 7, "disarm": True, "limit": 5})
    op, tab, args, to = c.seen[0]
    check("netlog disarm is exclusive (no limit sent)", args == {"disarm": True})

    # capture save_path: file written on the server machine, no save_path on the wire
    import tempfile
    from pathlib import Path as _P
    out = _P(tempfile.mkdtemp()) / "sub" / "cap.jpg"
    c = Calls({"image": png})
    r = call_tool(c, "hapi_capture", {"tab": 9, "save_path": str(out)})
    op, tab, args, to = c.seen[0]
    check("capture save_path not sent to extension", "save_path" not in args)
    check("capture save_path writes file + reports it",
          out.exists() and out.read_bytes() == b"\x00\x01\x02\x03"
          and "saved:" in r["result"]["content"][1]["text"])

    # token-budget tier: HAPI_MCP_TOOLSET=basic serves only the core driving set
    import os as _os
    _os.environ["HAPI_MCP_TOOLSET"] = "basic"
    try:
        basic_names = {t["name"] for t in hapi_mcp.tool_descriptors()}
        check("toolset=basic serves the 22 core tools", len(basic_names) == 22, f"got {len(basic_names)}")
        check("toolset=basic excludes parity tier", "hapi_dom_click" not in basic_names)
        r = call_tool(Calls(), "hapi_dom_click", {"tab": 1, "text": "x"})
        check("toolset=basic rejects parity tool as unknown", r["error"]["code"] == -32602)
    finally:
        _os.environ.pop("HAPI_MCP_TOOLSET", None)
    check("toolset=full by default (parity tier visible again)", "hapi_dom_click" in hapi_mcp.active_tool_specs())

    # --- unknown method ---
    r = H({"jsonrpc": "2.0", "id": 3, "method": "resources/list"}, None)
    check("unknown method with id -> -32601", r["error"]["code"] == -32601)
    check("unknown method notification -> None",
          H({"jsonrpc": "2.0", "method": "resources/list"}, None) is None)

    # --- subprocess smoke: real stdio loop, no relay needed ---
    script = "\n".join([
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                    "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "s", "version": "1"}}}),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    ])
    p = subprocess.run([sys.executable, str(Path(__file__).resolve().parent.parent / "bridge" / "hapi_mcp.py")],
                       input=script, capture_output=True, text=True, timeout=15)
    lines = [json.loads(l) for l in p.stdout.splitlines() if l.strip()]
    check("stdio subprocess: two responses on stdout", len(lines) == 2, f"got {len(lines)}: {p.stdout[:200]} {p.stderr[:200]}")
    check("stdio subprocess: initialize ok over the wire", lines and lines[0].get("id") == 1 and "protocolVersion" in lines[0].get("result", {}))
    check("stdio subprocess: tools/list ok over the wire", len(lines) > 1 and len(lines[1]["result"]["tools"]) >= 34)
    import os as _os2
    _env = dict(_os2.environ, HAPI_MCP_TOOLSET="basic")
    p2 = subprocess.run([sys.executable, str(Path(__file__).resolve().parent.parent / "bridge" / "hapi_mcp.py")],
                        input=script, capture_output=True, text=True, timeout=15, env=_env)
    lines2 = [json.loads(l) for l in p2.stdout.splitlines() if l.strip()]
    check("stdio subprocess honours HAPI_MCP_TOOLSET=basic (22 tools)",
          len(lines2) > 1 and len(lines2[1]["result"]["tools"]) == 22,
          f"got {len(lines2[1]['result']['tools']) if len(lines2) > 1 else 'n/a'}")
    check("stdio subprocess: stdout protocol-clean (logs go to stderr)",
          "[hapi-mcp]" in p.stderr and not any("[hapi-mcp]" in l for l in p.stdout.splitlines()))

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
