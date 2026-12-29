#!/usr/bin/env python3
"""tests_m2_cli.py — M2b: CLI multi-browser addressing (--client / HAPI_CLIENT /
composite <slug>/<tabId> refs / `hapi browsers` / addressing-error UX).

Harness (per task spec): a REAL bridge SUBPROCESS on a throwaway port with a throwaway
token (`python3 bridge/server.py --bind 127.0.0.1 --port 16397 --token <rand>`,
HAPI_MAX_BROWSERS=2), TWO fake extensions over REAL websockets (distinct
client_id/label hellos + one attach each; each fake RECORDS every run frame it
receives and answers with a recognizable result), and the REAL CLI driven via
subprocess with HAPI_URL/HAPI_TOKEN pointed at the throwaway.

NEVER touches the production port 16319 or the real .hapi_token. Bridge subprocess
is killed in a finally.

Run: python3 tests_m2_cli.py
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
CLI = [sys.executable, os.path.join(HERE, "bridge", "hapi_cli.py")]
SERVER = [sys.executable, os.path.join(HERE, "bridge", "server.py")]
PORT_A = 16397
PORT_B = 16398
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


def start_bridge(port: int, token: str, max_browsers: int = 2,
                 extra_env: dict | None = None) -> subprocess.Popen:
    env = dict(os.environ, HAPI_MAX_BROWSERS=str(max_browsers))
    env.pop("HAPI_TAB_ADDRESSING", None)
    env.pop("HAPI_CLIENT", None)
    env.pop("HAPI_TASK", None)
    if extra_env:
        env.update(extra_env)
    return subprocess.Popen(
        SERVER + ["--bind", "127.0.0.1", "--port", str(port), "--token", token,
                  "--log-file", f"/tmp/hapi_m2b_bridge_{port}.log"],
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
    """A fake extension over a real websocket: hello (identity), attach, then it
    records every `run` frame and answers {ok, data:{from:<id>}} so the CLI's output
    proves WHICH socket the op landed on."""

    def __init__(self, url: str, token: str, client_id: str, label: str):
        self.url, self.token = url, token
        self.client_id, self.label = client_id, label
        self.runs: list[dict] = []
        self.ws = None
        self._task = None
        self.connected = False

    async def connect(self, attach_tabs=()):
        self.ws = await websockets.connect(self.url, open_timeout=5)
        hello = {"t": "hello", "token": self.token, "name": "hapi-chrome-bridge",
                 "version": "0.9.93", "role": "ext", "mode": "sw-socket",
                 "tab_mode": "isolated", "client_id": self.client_id, "label": self.label}
        if not self.client_id:
            hello.pop("client_id")
        if not self.label:
            hello.pop("label")
        await self.ws.send(json.dumps(hello))
        for tab_id in attach_tabs:
            await self.ws.send(json.dumps({"t": "attach", "tabId": tab_id,
                                           "title": f"tab {tab_id}", "url": "https://x.test/",
                                           "origin": "https://x.test", "agent": ""}))
        self.connected = True
        self._task = asyncio.create_task(self._pump())

    async def _pump(self):
        try:
            async for raw in self.ws:
                m = json.loads(raw)
                if m.get("t") == "run":
                    self.runs.append(m)
                    await self.ws.send(json.dumps({
                        "t": "result", "id": m.get("id"), "ok": True,
                        "data": {"from": self.client_id, "op": m.get("op"),
                                 "tab": m.get("tabId")}}))
        except Exception:
            pass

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
            self.connected = False


def cli_env(token: str, port: int, extra: dict | None = None) -> dict:
    env = dict(os.environ, HAPI_URL=f"ws://127.0.0.1:{port}", HAPI_TOKEN=token)
    env.pop("HAPI_CLIENT", None)
    env.pop("HAPI_TASK", None)
    if extra:
        env.update(extra)
    return env


def run_cli(token: str, port: int, *args, env_extra: dict | None = None, timeout=15):
    """Run the REAL CLI as a subprocess. Returns (rc, stdout, stderr)."""
    p = subprocess.run(CLI + [str(x) for x in args],
                       env=cli_env(token, port, env_extra),
                       capture_output=True, text=True, timeout=timeout)
    return p.returncode, (p.stdout or ""), (p.stderr or "")


async def acli(token: str, port: int, *args, env_extra: dict | None = None, timeout=15):
    """run_cli in a WORKER THREAD: the fake extensions pump on this event loop, and a
    blocking subprocess.run would freeze them mid-op (the CLI then times out waiting
    for a result the parked fake never sent). Every CLI call in the suite goes here."""
    import concurrent.futures
    loop = asyncio.get_event_loop()
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:
        return await loop.run_in_executor(
            ex, lambda: run_cli(token, port, *args, env_extra=env_extra, timeout=timeout))


async def settle(n=60):
    for _ in range(n):
        await asyncio.sleep(0.05)


async def main() -> int:
    tok = "m2b-test-" + secrets.token_hex(8)   # throwaway token, never .hapi_token
    procs: list[subprocess.Popen] = []
    fakes: list[FakeExt] = []
    try:
        proc = start_bridge(PORT_A, tok, max_browsers=2)
        procs.append(proc)
        check("B0 bridge subprocess is up on the throwaway port", await wait_port(PORT_A))

        url_a = f"ws://127.0.0.1:{PORT_A}"
        fa = FakeExt(url_a, tok, "cid-work-a1", "Work profile")
        fb = FakeExt(url_a, tok, "cid-home-b2", "Home laptop")
        await fa.connect((101,))
        await fb.connect((201,))
        await settle()

        # ---- B1: `hapi browsers` lists both rows with correct columns ----------
        rc, out, err = await acli(tok, PORT_A, "browsers")
        check("B1 `hapi browsers` exits 0", rc == 0, f"rc={rc} err={err[:200]}")
        check("B1 header has every column",
              all(h in out for h in ("slug", "label", "connected", "tabs", "gate", "idle_s", "id")),
              f"out={out[:300]}")
        check("B1 row for slug work-profile (label Work profile, connected, 1 tab, id shown)",
              "work-profile" in out and "Work profile" in out and "cid-work-a1" in out
              and "True" in out, f"out={out[:400]}")
        check("B1 row for slug home-laptop (label Home laptop)",
              "home-laptop" in out and "Home laptop" in out and "cid-home-b2" in out,
              f"out={out[:400]}")

        # ---- B2: --client <slug> lands on the RIGHT fake socket (flag AFTER subcmd)
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "101", "--client", "work-profile")
        check("B2 --client after subcommand: CLI got the fake's result",
              rc == 0 and '"from": "cid-work-a1"' in out, f"rc={rc} out={out[:200]} err={err[:200]}")
        check("B2 the run frame carried tab 101 as an INTEGER on the wire",
              fa.runs and fa.runs[-1].get("tabId") == 101
              and isinstance(fa.runs[-1].get("tabId"), int), f"{fa.runs[-1:] }")
        check("B2 the run frame carried the client ref",
              fa.runs and str(fa.runs[-1].get("client", "")).lower() == "work-profile",
              f"{fa.runs[-1:] }")
        check("B2 the OTHER fake never saw the op", not fb.runs, f"{fb.runs}")

        # ---- B3: --client BEFORE the subcommand works too ------------------------
        rc, out, err = await acli(tok, PORT_A, "--client", "home-laptop", "get_text", "--tab", "201")
        check("B3 --client before subcommand lands on the other browser",
              rc == 0 and '"from": "cid-home-b2"' in out and fb.runs
              and len(fb.runs) == 1, f"rc={rc} out={out[:200]}")

        # ---- B4: bare --tab at N=2 -> ambiguous_client + both client rows -------
        na, nb = len(fa.runs), len(fb.runs)
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "101")
        check("B4 bare tab at N=2 exits nonzero", rc != 0, f"rc={rc} out={out[:200]}")
        check("B4 prints the ambiguous_client error code",
              "ambiguous_client" in err, f"err={err[:300]}")
        check("B4 prints copy-pastable client rows (both slugs + ids)",
              "work-profile" in err and "home-laptop" in err
              and "cid-work-a1" in err and "cid-home-b2" in err, f"err={err[:400]}")
        check("B4 the op reached NO fake (rejected before any socket)",
              len(fa.runs) == na and len(fb.runs) == nb,
              f"fa={len(fa.runs)} (was {na}) fb={len(fb.runs)} (was {nb})")

        # ---- B5: composite <slug>/<tabId> works WITHOUT --client ----------------
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "work-profile/101")
        check("B5 composite ref exits 0 and lands on the right browser",
              rc == 0 and '"from": "cid-work-a1"' in out, f"rc={rc} out={out[:200]} err={err[:200]}")
        check("B5 wire stayed integer tabId + client field from the composite",
              fa.runs and fa.runs[-1].get("tabId") == 101
              and str(fa.runs[-1].get("client", "")).lower() == "work-profile",
              f"{fa.runs[-1:] }")
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "work-profile/nope")
        check("B5 non-integer tab part of a composite is rejected (exit 2)",
              rc == 2, f"rc={rc} err={err[:200]}")

        # ---- B6: HAPI_CLIENT env path; --client overrides env -------------------
        rc, out, err = await acli(tok, PORT_A, "get_text", "--tab", "201",
                               env_extra={"HAPI_CLIENT": "home-laptop"})
        check("B6 HAPI_CLIENT env routes the op",
              rc == 0 and '"from": "cid-home-b2"' in out, f"rc={rc} out={out[:200]} err={err[:200]}")
        n_fb = len(fb.runs)
        n_fa = len(fa.runs)
        # Tab 101 lives in browser A while HAPI_CLIENT names B: env alone would route to B
        # (and fail "not attached"); the explicit --client must win and land on A.
        rc, out, err = await acli(tok, PORT_A, "--client", "work-profile", "get_text", "--tab", "101",
                                  env_extra={"HAPI_CLIENT": "home-laptop"})
        check("B6 --client flag OVERRIDES HAPI_CLIENT env",
              rc == 0 and '"from": "cid-work-a1"' in out and len(fa.runs) == n_fa + 1
              and len(fb.runs) == n_fb, f"rc={rc} out={out[:200]} fa={len(fa.runs)} fb={len(fb.runs)}")

        # ---- B7: unknown_client UX ----------------------------------------------
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "101", "--client", "nope")
        check("B7 unknown --client exits nonzero with unknown_client + client rows",
              rc != 0 and "unknown_client" in err and "work-profile" in err
              and "home-laptop" in err, f"rc={rc} err={err[:300]}")

        # ---- B8: needs_client UX (ext-level op at N=2, no selector/binding) -----
        rc, out, err = await acli(tok, PORT_A, "notify", "--message", "hi")
        check("B8 ext-level op at N=2 without selector exits nonzero with needs_client + rows",
              rc != 0 and "needs_client" in err and "work-profile" in err and "home-laptop" in err,
              f"rc={rc} err={err[:300]}")
        rc, out, err = await acli(tok, PORT_A, "notify", "--message", "hi", "--client", "work-profile")
        check("B8 --client on an EXT-LEVEL op routes it",
              rc == 0 and fa.runs and fa.runs[-1].get("op") == "notify",
              f"rc={rc} err={err[:200]}")

        # ---- B9: client_disconnected UX (drop one fake, address it by slug) -----
        await fa.close()
        await settle()   # let the bridge observe the close and keep the record
        rc, out, err = await acli(tok, PORT_A, "title_url", "--tab", "101", "--client", "work-profile")
        check("B9 disconnected browser addressed by slug -> clean client_disconnected, exit nonzero",
              rc != 0 and "client_disconnected" in err, f"rc={rc} err={err[:300]}")
        check("B9 client rows printed copy-pastably (both slugs, disconnected one marked)",
              "work-profile" in err and "home-laptop" in err
              and "DISCONNECTED" in err and "connected" in err, f"err={err[:400]}")
        try:
            payload = json.loads(out.strip().splitlines()[-1]) if out.strip() else {}
        except Exception:
            payload = {}
        flags = {c.get("slug"): c.get("connected") for c in (payload.get("clients") or [])}
        check("B9 the structured payload carries code + clients[] with connected flags",
              payload.get("code") == "client_disconnected"
              and flags.get("work-profile") is False and flags.get("home-laptop") is True,
              f"payload={str(payload)[:300]}")
        rc, out, err = await acli(tok, PORT_A, "browsers")
        check("B9 `browsers` still exit 0 and shows the disconnected row",
              rc == 0 and "work-profile" in out and "False" in out, f"rc={rc} out={out[:400]}")

        # ---- B10: legacy row + label-collision slugs on a SECOND bridge --------
        tok_b = "m2b-test-" + secrets.token_hex(8)
        proc_b = start_bridge(PORT_B, tok_b, max_browsers=1)
        procs.append(proc_b)
        check("B10 second throwaway bridge is up", await wait_port(PORT_B))
        url_b = f"ws://127.0.0.1:{PORT_B}"
        lg = FakeExt(url_b, tok_b, "", "")          # fully-legacy hello -> __legacy__ slot
        await lg.connect((301,))
        await settle()
        rc, out, err = await acli(tok_b, PORT_B, "browsers")
        check("B10 trailing __legacy__ row present for a label-less legacy install",
              rc == 0 and "__legacy__" in out, f"rc={rc} out={out[:400]}")
        await lg.close()
        await settle()

        c1 = FakeExt(url_b, tok_b, "aaaa1111bbbb", "Same Face")
        c2 = FakeExt(url_b, tok_b, "bbbb2222cccc", "Same Face")
        # cap=1 on bridge B: raise it via a third connect? No — B was started with cap=2? no, cap=1.
        # (started max_browsers=1 above for the legacy check; legacy never counts, but two named
        #  at cap=1 would be refused) -> the second named fake will be refused; assert that too.
        await c1.connect((401,))
        await settle()
        await c2.connect((402,))
        await settle(10)
        rc, out, err = await acli(tok_b, PORT_B, "browsers")
        check("B10b collision bridge shows the one accepted named browser",
            rc == 0 and "same-face" in out and "aaaa1111bbbb" in out, f"rc={rc} out={out[:400]}")
        await c1.close()
        await c2.close()
        await settle()

        # full collision + disambiguated slug addressing on bridge A's pattern:
        tok_c = "m2b-test-" + secrets.token_hex(8)
        proc_b.terminate()
        try:
            proc_b.wait(timeout=5)
        except Exception:
            proc_b.kill()
        proc_c = start_bridge(PORT_B, tok_c, max_browsers=2)  # replace B on the same throwaway port
        procs.append(proc_c)
        check("B10c collision bridge (cap 2) is up", await wait_port(PORT_B))
        d1 = FakeExt(url_b, tok_c, "aaaa1111bbbb", "Same Face")
        d2 = FakeExt(url_b, tok_c, "bbbb2222cccc", "Same Face")
        await d1.connect((501,))
        await d2.connect((502,))
        await settle()
        rc, out, err = await acli(tok_c, PORT_B, "browsers")
        check("B10d slug COLLISION renames BOTH rows to <slug>-<id4>",
              rc == 0 and "same-face-aaaa" in out and "same-face-bbbb" in out,
              f"rc={rc} out={out[:400]}")
        rc, out, err = await acli(tok_c, PORT_B, "title_url", "--tab", "501", "--client", "same-face")
        # M2a adjudication (tests_m2_refs R14): a slug collision renames BOTH sides, so the
        # BARE slug no longer resolves at all -> unknown_client (not ambiguous_label);
        # ambiguous_label is reserved for multi-match on label / id-prefix. UX contract:
        # the clients[] rows name both disambiguated slugs.
        check("B10e bare colliding slug -> unknown_client UX naming both disambiguated slugs",
              rc != 0 and "unknown_client" in err and "same-face-aaaa" in err
              and "same-face-bbbb" in err, f"rc={rc} err={err[:300]}")
        rc, out, err = await acli(tok_c, PORT_B, "title_url", "--tab", "same-face-bbbb/502")
        check("B10f composite with the DISAMBIGUATED slug routes correctly",
              rc == 0 and '"from": "bbbb2222cccc"' in out, f"rc={rc} out={out[:200]} err={err[:200]}")
        await d1.close()
        await d2.close()

        # ---- B11: `browsers` on an EMPTY bridge exits 0 (a view, not an assertion)
        rc, out, err = await acli(tok_c, PORT_B, "browsers")
        check("B11 `browsers` with zero browsers exits 0",
              rc == 0, f"rc={rc} out={out[:200]} err={err[:200]}")

        print(f"\n{PASS} passed, {FAIL} failed")
        return 1 if FAIL else 0
    finally:
        for p in procs:
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except Exception as e:
        print(f"UNEXPECTED: {type(e).__name__}: {e}")
        sys.exit(1)
