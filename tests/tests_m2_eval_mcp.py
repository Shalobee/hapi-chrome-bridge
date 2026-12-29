#!/usr/bin/env python3
"""tests_m2_eval_mcp.py — M2c: MCP `client` param + batch per-step `client` + eval-handle browser map.

Groups (ARCHITECTURE_MULTIBROWSER.md "Addressing" + eval-handles bullet):
  S  schema gate (pure): every browser-reaching MCP tool keeps tab:integer and gains an
     OPTIONAL client:string; no client in any required list; no duplicate required entries;
     batch steps carry an optional client.
  C  MCP path against a REAL bridge subprocess + TWO real-websocket fake extensions:
     hapi_get_text with client:"<slug>" lands on A's socket; client:"bad" error text carries
     BOTH client rows; a two-step batch (client A then B) lands on the right sockets;
     composite `tab:"<slug>/<id>"` rides to the server verbatim (MCP stays transparent).
  E  eval-handle map at N=2: async eval on B stamps eval_handles[handle]=B; a bare
     eval_status at N=2 routes through the recorded owner with NO client field;
     <slugA>/<handle> where the handle belongs to B is rejected naming B's owner; an unknown
     bare handle at N=2 -> needs_client; owner disconnected -> client_disconnected.
  N  N==1 regression (byte-identical): bare tab + bare handle forward WITHOUT any client
     field; a slash-y handle that doesn't resolve to a client ref passes through LITERAL.

Harness: bridge subprocess on throwaway port 16399 (N=2) / 16400 (N=1) with a throwaway
token; fake extensions over REAL websockets record every run frame they receive and answer
recognizably. NEVER touches production port 16319 or the real .hapi_token.

Run: python3 tests_m2_eval_mcp.py
Exit: 0 = all green.
"""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

import websockets

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(HERE, "bridge"))

PORT_N2 = 16399
PORT_N1 = 16400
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


def start_bridge(port: int, token: str, max_browsers: int) -> subprocess.Popen:
    env = dict(os.environ, HAPI_MAX_BROWSERS=str(max_browsers))
    env.pop("HAPI_TAB_ADDRESSING", None)
    env.pop("HAPI_CLIENT", None)
    env.pop("HAPI_TASK", None)
    return subprocess.Popen(
        [sys.executable, os.path.join(HERE, "bridge", "server.py"),
         "--bind", "127.0.0.1", "--port", str(port), "--token", token,
         "--log-file", f"/tmp/hapi_m2c_bridge_{port}.log"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


async def wait_port(port: int, timeout=10.0) -> bool:
    import socket
    deadline = asyncio.get_event_loop().time() + timeout
    while asyncio.get_event_loop().time() < deadline:
        try:
            _s = socket.create_connection(("127.0.0.1", port), timeout=0.3)
            _s.close()
            return True
        except OSError:
            await asyncio.sleep(0.1)
    return False


class FakeExt:
    """Fake extension over a real websocket: identity hello + attach; records every run
    frame. An async eval run answers with a handle (like the real SW's startAsyncEval);
    everything else answers {from, op, tab} so the caller can prove WHICH socket got it."""

    def __init__(self, url: str, token: str, client_id: str, label: str,
                 eval_handle: str | None = None):
        self.url, self.token = url, token
        self.client_id, self.label = client_id, label
        self.eval_handle = eval_handle
        self.runs: list[dict] = []
        self.ws = None
        self._task = None

    async def connect(self, attach_tabs=()):
        self.ws = await websockets.connect(self.url, open_timeout=5)
        await self.ws.send(json.dumps({
            "t": "hello", "token": self.token, "name": "hapi-chrome-bridge",
            "version": "0.9.93", "role": "ext", "mode": "sw-socket",
            "tab_mode": "isolated", "client_id": self.client_id, "label": self.label}))
        for tab_id in attach_tabs:
            await self.ws.send(json.dumps({"t": "attach", "tabId": tab_id,
                                           "title": f"tab {tab_id}", "url": "https://x.test/",
                                           "origin": "https://x.test", "agent": ""}))
        self._task = asyncio.create_task(self._pump())

    async def _pump(self):
        try:
            async for raw in self.ws:
                m = json.loads(raw)
                if m.get("t") != "run":
                    continue
                self.runs.append(m)
                args = m.get("args") or {}
                if m.get("op") == "eval" and args.get("async"):
                    data = {"handle": self.eval_handle or "ev_x", "status": "running",
                            "tabId": m.get("tabId")}
                else:
                    data = {"from": self.client_id, "op": m.get("op"), "tab": m.get("tabId")}
                await self.ws.send(json.dumps({"t": "result", "id": m.get("id"),
                                               "ok": True, "data": data}))
        except Exception:
            pass

    def runs_for(self, op):
        return [f for f in self.runs if f.get("op") == op]

    async def close(self):
        if self.ws is not None:
            try:
                await self.ws.close()
            except Exception:
                pass
        if self._task is not None:
            try:
                await asyncio.wait_for(self._task, timeout=2)
            except Exception:
                pass


async def settle(n=60):
    for _ in range(n):
        await asyncio.sleep(0.05)


class McpCall:
    """MCP call_fn pointed at the throwaway bridge (same wire as the real stdio server)."""

    def __init__(self):
        self.seen = []

    async def __call__(self, op, tab_id, args, timeout, client=None):
        self.seen.append({"op": op, "tab": tab_id, "args": args, "client": client})
        from hapi_cli import _call
        return await _call(op, tab_id, args, timeout=timeout, client=client)


def mcp_tool(name, arguments):
    return {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments}}


def tool_text(resp) -> str:
    return resp["result"]["content"][0]["text"]


# ---------------------------------------------------------------- S: schema gate
def schema_group():
    print("\n== S: MCP schema gate (client OPTIONAL, tab still integer) ==")
    import hapi_mcp

    BROWSER_TOOLS = [n for n in hapi_mcp.TOOL_SPECS
                     if n != "hapi_batch"
                     # bridge-local tools never reach a browser: no selector to carry
                     # (status/list answer from the bridge registry; stop_turn is the
                     # chat-relay escape hatch — zero Chrome involvement).
                     and n not in ("hapi_status", "hapi_list_tabs", "hapi_stop_turn")]
    n_with_client = 0
    for n in BROWSER_TOOLS:
        schema = hapi_mcp.TOOL_SPECS[n][1]
        props = schema.get("properties", {})
        if "client" in props:
            n_with_client += 1
            check(f"S1 {n}: client is type string", props["client"].get("type") == "string")
            check(f"S1 {n}: client NOT in required", "client" not in schema.get("required", []))
        if "tab" in props:
            check(f"S1 {n}: tab stays integer", props["tab"].get("type") == "integer")
    check("S1 every browser-reaching tool carries the optional client property",
          n_with_client == len(BROWSER_TOOLS), f"{n_with_client}/{len(BROWSER_TOOLS)}")
    dup = [n for n, s in
           ((n, hapi_mcp.TOOL_SPECS[n][1]) for n in BROWSER_TOOLS)
           if len(s.get("required", [])) != len(set(s.get("required", [])))]
    check("S1 no duplicate required entries anywhere (M0 gate intact)", not dup, dup)
    step_props = hapi_mcp.TOOL_SPECS["hapi_batch"][1]["properties"]["steps"]["items"]["properties"]
    check("S2 batch step schema carries optional client",
          "client" in step_props and step_props["client"].get("type") == "string", step_props.keys())
    check("S2 batch step required list is still just [op]",
          hapi_mcp.TOOL_SPECS["hapi_batch"][1]["properties"]["steps"]["items"].get("required") == ["op"])
    # tools/list stays duplicate-free through the public surface
    tl = hapi_mcp.tool_descriptors()
    check("S3 tools/list duplicate-free", len({t["name"] for t in tl}) == len(tl), len(tl))


# ---------------------------------------------------------------- C+E: N=2 integration
async def integration_group(tok: str):
    print("\n== C: MCP client routing + batch per-step client (N=2) ==")
    proc = start_bridge(PORT_N2, tok, max_browsers=2)
    fa = fb = None
    try:
        if not await wait_port(PORT_N2):
            check("C0 bridge subprocess up on 16399", False)
            return
        url = f"ws://127.0.0.1:{PORT_N2}"
        fa = FakeExt(url, tok, "cid-work-a1", "Work profile")
        fb = FakeExt(url, tok, "cid-home-b2", "Home laptop", eval_handle="ev_201_loop")
        await fa.connect((101,))
        await fb.connect((201,))
        await settle()

        os.environ["HAPI_URL"] = url
        os.environ["HAPI_TOKEN"] = tok
        os.environ.pop("HAPI_CLIENT", None)
        os.environ.pop("HAPI_TASK", None)
        import hapi_mcp
        import hapi_cli
        hapi_cli._RUN_CLIENT = None
        call = McpCall()

        # ---- C1: slug client routes to A's socket ----
        r = await hapi_mcp.handle(mcp_tool("hapi_get_text", {"tab": 101, "client": "work-profile"}), call)
        check("C1 get_text client:'slug' -> tool ok", r["result"]["isError"] is False, tool_text(r)[:200])
        check("C1 result came from A", '"from": "cid-work-a1"' in tool_text(r), tool_text(r)[:200])
        frames = fa.runs_for("get_text")
        check("C1 the run frame landed on A's socket", len(frames) == 1, frames)
        check("C1 wire frame carried client + INTEGER tab", frames and frames[0].get("client") == "work-profile"
              and frames[0].get("tabId") == 101, frames[:1])
        check("C1 client did NOT leak into op args", frames and "client" not in (frames[0].get("args") or {}),
              frames[:1])
        check("C1 the other browser never saw the op", not fb.runs_for("get_text"), fb.runs)

        # ---- C2: exact client_id ref also routes ----
        r = await hapi_mcp.handle(mcp_tool("hapi_title_url", {"tab": 201, "client": "cid-home-b2"}), call)
        check("C2 exact-id client routes to B", r["result"]["isError"] is False
              and any(f.get("op") == "title_url" for f in fb.runs), tool_text(r)[:200])

        # ---- C3: bad client -> tool error carrying BOTH client rows ----
        r = await hapi_mcp.handle(mcp_tool("hapi_get_text", {"tab": 101, "client": "bad"}), call)
        t = tool_text(r)
        check("C3 bad client -> isError true", r["result"]["isError"] is True, t[:200])
        check("C3 error text names the ref + carries unknown_client code",
              "bad" in t and "unknown_client" in t, t[:300])
        check("C3 error text carries BOTH client rows (id + slug)",
              "cid-work-a1" in t and "cid-home-b2" in t
              and "work-profile" in t and "home-laptop" in t, t[:400])
        check("C3 bad ref touched NO browser socket",
              not fa.runs_for("get_text") or len(fa.runs_for("get_text")) == 1,
              [f.get("client") for f in fa.runs])

        # ---- C4: two-step batch, one browser per step ----
        r = await hapi_mcp.handle(mcp_tool("hapi_batch", {"steps": [
            {"op": "title_url", "tab": 101, "client": "work-profile"},
            {"op": "title_url", "tab": 201, "client": "home-laptop"}]}), call)
        summary = json.loads(tool_text(r))
        check("C4 batch of two per-step clients -> all_ok", r["result"]["isError"] is False
              and summary.get("all_ok") is True, tool_text(r)[:300])
        check("C4 step 1 landed on A only",
              [f.get("client") for f in fa.runs_for("title_url")] == ["work-profile"], fa.runs)
        check("C4 step 2 landed on B only",
              any(f.get("client") == "home-laptop" and f.get("tabId") == 201
                  for f in fb.runs_for("title_url")), fb.runs)
        check("C4 the batch added exactly one run frame per browser",
              # Earlier checks in this group also put title_url frames on the sockets;
              # pin EXACTLY one batch frame per side: A's title_url frames carry only
              # the step-1 ref, B carries exactly one `home-laptop` step-2 frame (the
              # other B title_url frames are C2's explicit-id routes).
              [f.get("client") for f in fa.runs_for("title_url")] == ["work-profile"]
              and sum(1 for f in fb.runs_for("title_url") if f.get("client") == "home-laptop") == 1,
              [(f.get("op"), f.get("client"), f.get("tabId")) for f in fa.runs + fb.runs])
        check("C4 batch step client did NOT leak into op args",
              all("client" not in (f.get("args") or {}) for f in fa.runs + fb.runs),
              [f.get("args") for f in fa.runs + fb.runs])

        # ---- C5: composite tab ref rides transparently (server validates) ----
        r = await hapi_mcp.handle(mcp_tool("hapi_get_text",
                                           {"tab": "work-profile/101", "client": "work-profile"}), call)
        t = tool_text(r)
        check("C5 composite tab rides verbatim; server rejects the non-integer id (no MCP mangling)",
              r["result"]["isError"] is True and "work-profile/101" in t, t[:300])
        check("C5 the composite never landed as a tab op on either fake",
              not any(f.get("tabId") == "work-profile/101" for f in fa.runs + fb.runs),
              [f.get("tabId") for f in fa.runs + fb.runs])

        # ---- E: eval-handle browser map ----
        print("\n== E: eval handles (owner map at N=2) ==")
        r = await hapi_mcp.handle(mcp_tool("hapi_eval", {"tab": 201, "js": "1+1", "async_eval": True,
                                                         "name": "loop", "client": "home-laptop"}), call)
        t = tool_text(r)
        check("E1 async eval on B ok + returns handle", r["result"]["isError"] is False
              and "ev_201_loop" in t, t[:200])
        check("E1 the async flag rode the op args",
              any((f.get("args") or {}).get("async") is True for f in fb.runs), fb.runs)

        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "ev_201_loop"}), call)
        st = fb.runs_for("eval_status")
        check("E2 bare handle at N=2 routes to the RECORDED owner (B)",
              len(st) == 1, f"fb runs={st} fa runs={fa.runs_for('eval_status')}")
        check("E2 routed WITHOUT a client field on the frame", st and "client" not in st[0], st[:1])
        check("E2 handle stayed byte-identical on the wire", st and (st[0].get("args") or {}).get("handle") == "ev_201_loop", st[:1])
        check("E2 owner-routed result came back to the caller",
              '"from": "cid-home-b2"' in tool_text(r), tool_text(r)[:200])

        # mismatch via explicit client naming the WRONG browser
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "ev_201_loop",
                                                                "client": "work-profile"}), call)
        t = tool_text(r)
        check("E3 client naming the WRONG owner -> rejected, error names the real owner",
              r["result"]["isError"] is True and "ev_201_loop" in t
              and ("cid-home-b2" in t or "home-laptop" in t), t[:300])
        check("E3 mismatch never reached A's socket", not fa.runs_for("eval_status"), fa.runs)

        # mismatch via composite prefix
        _before = len(fa.runs) + len(fb.runs)
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "work-profile/ev_201_loop"}), call)
        t = tool_text(r)
        check("E4 <slugA>/<handle> where the handle belongs to B -> rejected naming B",
              r["result"]["isError"] is True and ("cid-home-b2" in t or "home-laptop" in t), t[:300])
        check("E4 mismatch never forwarded to any browser",
              len(fa.runs) + len(fb.runs) == _before,
              [f.get("op") for f in fa.runs + fb.runs])

        # correct composite prefix routes to B with the BARE handle
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "home-laptop/ev_201_loop"}), call)
        st2 = fb.runs_for("eval_status")
        check("E5 <slugB>/<handle> routes to B with the prefix stripped",
              len(st2) == 2 and (st2[-1].get("args") or {}).get("handle") == "ev_201_loop",
              [f.get("args") for f in fb.runs])
        check("E5 the prefixed form touched no other browser", not fa.runs_for("eval_status"), fa.runs)

        # unknown handle at N=2 -> needs_client
        _before = len(fa.runs) + len(fb.runs)
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "ev_999_ghost"}), call)
        t = tool_text(r)
        check("E6 unknown bare handle at N=2 -> needs_client + clients rows",
              r["result"]["isError"] is True and "needs_client" in t
              and "cid-work-a1" in t and "cid-home-b2" in t, t[:300])
        check("E6 unknown handle touched no browser",
              len(fa.runs) + len(fb.runs) == _before,
              [f.get("op") for f in fa.runs + fb.runs])

        # ---- v0.9.106 B8: every handle failure mode = a STRUCTURED result frame with
        # BOTH browsers live (never a route_error + silence, never a None-crash). ----
        _before9 = len(fa.runs) + len(fb.runs)
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "no-such-box/ev_1_x"}), call)
        t = tool_text(r)
        check("B8 unknown-prefix handle at N=2 answers a structured unknown_client frame",
              r["result"]["isError"] is True and "unknown_client" in t, t[:250])
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_cancel", {"handle": "ev_ghost_ghost"}), call)
        t = tool_text(r)
        check("B8 unknown BARE handle at N=2 answers needs_client (structured), no browser touched",
              r["result"]["isError"] is True and "needs_client" in t
              and len(fa.runs) + len(fb.runs) == _before9, (t[:200],
              [f.get("op") for f in fa.runs + fb.runs]))
        # the live N=2 crash shape: handle unknown to the owner map + an EXPLICIT client
        # ref. Pre-fix left tgt=None -> AttributeError in the stale-socket guard ->
        # route_error with NO result frame -> the CLI hung its whole 45 s deadline.
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_cancel",
                                           {"handle": "ev_ghost_ghost", "client": "work-profile"}), call)
        t = tool_text(r)
        check("B8 client-named + unmapped handle routes to the NAMED browser (no crash/hang)",
              r["result"]["isError"] is False and "op_timeout" not in t
              and len(fa.runs_for("eval_cancel")) == 1, (t[:200],
              [f.get("op") for f in fa.runs]))

        # owner disconnected -> client_disconnected
        await fb.close()
        await settle()
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_cancel", {"handle": "ev_201_loop"}), call)
        t = tool_text(r)
        check("E7 owner disconnected -> client_disconnected naming the browser",
              r["result"]["isError"] is True and "client_disconnected" in t and "cid-home-b2" in t,
              t[:300])

        # ---- v0.9.106 B8: the owner map is bridge bookkeeping stamped at DISPATCH.
        # E8: named async eval whose START RESULT NEVER REACHES THE BRIDGE (socket blip
        # shape): the CLI never learns the handle, but the loop IS running in the browser.
        # A later bare eval_cancel must resolve through the bridge's own dispatch stamp.
        class _Swallow(FakeExt):
            """Answers nothing to async-eval start frames (the blip shape): the handle
            can only be known if the bridge stamped it at dispatch. Sends keepalive pings
            so the 45 s lost-result deadline does not also trip the stale-socket guard
            for the pins that follow."""
            async def connect(self, attach_tabs=()):
                await super().connect(attach_tabs)
                self._ka = asyncio.create_task(self._keepalive())

            async def _keepalive(self):
                try:
                    while True:
                        await asyncio.sleep(5)
                        await self.ws.send(json.dumps({"t": "ping"}))
                except Exception:
                    pass

            async def _pump(self):
                try:
                    async for raw in self.ws:
                        m = json.loads(raw)
                        if m.get("t") != "run":
                            continue
                        self.runs.append(m)
                        if (m.get("op") == "eval"
                                and (m.get("args") or {}).get("async")):
                            continue        # result LOST — the handle never returns
                        await self.ws.send(json.dumps({
                            "t": "result", "id": m.get("id"), "ok": True,
                            "data": {"from": self.client_id, "op": m.get("op"),
                                     "tab": m.get("tabId")}}))
                except Exception:
                    pass

        # give A the swallowing fake (A is otherwise idle from here on). Distinct
        # client_id/label: the closed original record lingers in the registry, and two
        # records sharing an identity would make the label ref ambiguous. fb2 restores
        # TWO live browsers, so a bare handle genuinely needs the bridge's owner map
        # (with one live browser the single-live fallback would mask the defect).
        await fa.close()
        fa = _Swallow(url, tok, "cid-work-a9", "Work alt", eval_handle="ev_901_blip")
        await fa.connect((901,))
        fb2 = FakeExt(url, tok, "cid-home-b3", "Home alt", eval_handle="ev_801_x")
        await fb2.connect((801,))
        await settle()
        r = await hapi_mcp.handle(mcp_tool("hapi_eval", {"tab": 901, "js": "for(;;){}",
                                                         "async_eval": True, "name": "blip",
                                                         "client": "cid-work-a9"}), call)
        # the eval call itself times out at the MCP layer (result lost) — expected; use a
        # SHORT local timeout so the pin doesn't wait 45s.
        check("E8 lost start-result: eval call errors (no hang-forever)",
              r["result"]["isError"] is True, tool_text(r)[:120])
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_cancel", {"handle": "ev_901_blip"}), call)
        cf = fa.runs_for("eval_cancel")
        t = tool_text(r)
        check("B8 dispatch-stamped owner: BARE handle resolves after a LOST start result",
              len(cf) == 1 and (cf[0].get("args") or {}).get("handle") == "ev_901_blip"
              and "client" not in cf[0]
              and r["result"]["isError"] is False, (t[:200], cf))
        check("B8 the cancel routed to the OWNING browser only", not fb2.runs_for("eval_cancel"),
              [f.get("op") for f in fb2.runs])

        # E9: every handle failure mode = a STRUCTURED result frame (never a route_error
        # + silence, never a None-crash), and the session keeps working afterwards.
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {
                "handle": "ev_ghost_ghost", "client": "cid-work-a9"}), call)
        check("B8 ghost handle + NAMED client is answered (structured, in-time)",
              len(tool_text(r)) > 0 and fa.runs_for("eval_status"), tool_text(r)[:250])
        r = await hapi_mcp.handle(mcp_tool("hapi_get_text", {"tab": 901, "client": "cid-work-a9"}), call)
        check("B8 the CLI session stays usable after every handle failure (socket alive)",
              r["result"]["isError"] is False, tool_text(r)[:200])
    finally:
        for f in (fa, fb):
            if f is not None:
                await f.close()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


# ---------------------------------------------------------------- N: N==1 regression
async def n1_group(tok: str):
    print("\n== N: N==1 byte-identical regression ==")
    proc = start_bridge(PORT_N1, tok, max_browsers=1)
    fa = None
    try:
        if not await wait_port(PORT_N1):
            check("N0 bridge subprocess up on 16400", False)
            return
        url = f"ws://127.0.0.1:{PORT_N1}"
        os.environ["HAPI_URL"] = url
        os.environ["HAPI_TOKEN"] = tok
        fa = FakeExt(url, tok, "cid-solo-9", "Solo box", eval_handle="ev_601_solo")
        await fa.connect((601,))
        await settle()
        import hapi_mcp
        import hapi_cli
        # hapi_cli snapshots HAPI_URL/HAPI_TOKEN at IMPORT time — repoint them at the
        # N=1 bridge explicitly (the integration group already imported it at 16399).
        hapi_cli.URL = url
        hapi_cli.TOKEN = tok
        hapi_cli._RUN_CLIENT = None
        call = McpCall()

        r = await hapi_mcp.handle(mcp_tool("hapi_get_text", {"tab": 601}), call)
        gf = fa.runs_for("get_text")
        check("N1 bare tab at N=1 forwards with NO client field (byte-identical)",
              r["result"]["isError"] is False and len(gf) == 1 and "client" not in gf[0], gf[:1])
        check("N1 bare tab wire frame carries integer tabId", gf and gf[0].get("tabId") == 601, gf[:1])

        r = await hapi_mcp.handle(mcp_tool("hapi_eval", {"tab": 601, "js": "1+1", "async_eval": True,
                                                         "name": "solo"}), call)
        check("N2 async eval at N=1 returns handle", "ev_601_solo" in tool_text(r), tool_text(r)[:200])
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_status", {"handle": "ev_601_solo"}), call)
        st = fa.runs_for("eval_status")
        check("N3 bare handle at N=1 routes with NO client field + byte-identical handle",
              len(st) == 1 and "client" not in st[0]
              and (st[0].get("args") or {}).get("handle") == "ev_601_solo",
              [f.get("args") for f in st])

        # A slash-y handle whose prefix is NOT a client ref must pass through LITERAL
        # (N=1 must never mangle handles — the old wire had no prefix concept at all).
        r = await hapi_mcp.handle(mcp_tool("hapi_eval_cancel", {"handle": "nope-box/ev_601_solo"}), call)
        cx = fa.runs_for("eval_cancel")
        check("N4 unresolvable prefix at N=1 passes the handle through LITERAL",
              len(cx) == 1 and (cx[0].get("args") or {}).get("handle") == "nope-box/ev_601_solo"
              and "client" not in cx[0],
              f"frames={[f.get('args') for f in cx]} text={tool_text(r)[:200]}")
    finally:
        if fa is not None:
            await fa.close()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


async def main() -> int:
    tok = "m2c-test-" + secrets.token_hex(8)   # throwaway token, never .hapi_token
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_TASKS_FILE"] = str(tmp / "tasks.json")
    Path(tmp / "tasks.json").write_text("{}")
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")
    schema_group()
    await integration_group(tok)
    await n1_group(tok)
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
