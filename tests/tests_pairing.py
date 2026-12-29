#!/usr/bin/env python3
"""tests_pairing.py — v0.9.90 secure onboarding: pair a new browser without pasting the shared secret.

What it locks down:
  * `invite` (CLI-role only) mints a single-use 6-digit code; the extension types THAT instead of the
    bridge's long credential.
  * A `pair` frame may be the FIRST frame on an unauthenticated socket; the bridge answers with its
    own minted 32-hex credential (or accepts a well-formed client-generated one) and never reveals
    whether a label exists.
  * Codes are single-use and expire; attempts are rate-limited per peer (4403).
  * Bootstrap path (paste an existing token) requires the SETUP secret, not some other browser's
    credential — a paired client cannot enrol a second browser.
  * The paired credential authenticates future hellos, is listed/masked, and REVOKING it cuts that
    browser off (4401) while the setup secret keeps working for older extensions.

Every pairing test FAILS against pre-0.9.90 code (the first frame must be hello there, so `pair`
gets closed 1008 "expected hello").
Run: python3 tests/tests_pairing.py
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge"))
import server as S  # noqa: E402

TOKEN = "setup-secret-abc"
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


class _End:
    pass


END = _End()


class FakeWS:
    def __init__(self, name="ws"):
        self.name = name
        self.remote_address = ("127.0.0.1", 9900 + len(name))
        self.sent: list[dict] = []
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.closed: tuple | None = None

    async def recv(self):
        return await self.inbox.get()

    async def send(self, data):
        self.sent.append(json.loads(data))

    async def close(self, code=1000, reason=""):
        if self.closed is None:
            self.closed = (code, str(reason))
        await self.inbox.put(END)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is END:
            raise StopAsyncIteration
        return item

    async def feed(self, frame):
        await self.inbox.put(json.dumps(frame))

    def got(self, kind):
        return next((f for f in self.sent if f.get("t") == kind), None)

    async def wait_closed(self, timeout=2.0):
        for _ in range(int(timeout * 100)):
            if self.closed is not None:
                return self.closed
            await asyncio.sleep(0.01)
        return None


async def cli(br):
    ws = FakeWS("cli")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "op-cli", "role": "cli"})
    for _ in range(100):
        if ws.got("welcome"):
            break
        await asyncio.sleep(0.01)
    return ws, task


async def ask(ws, frame, want, timeout=2.0):
    await ws.feed(frame)
    _base = len(ws.sent)   # v0.9.106: only frames from THIS ask onward — two revokes
    # on one CLI socket must not read back the FIRST revoke_result (stale-answer bug).
    for _ in range(int(timeout * 100)):
        for f in ws.sent[_base:]:
            if f.get("t") == want:
                return f
        await asyncio.sleep(0.01)
    return None


async def pair(ws_url_ignored, br, frame):
    """A browser socket whose FIRST frame is `pair`."""
    ws = FakeWS("browser")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "pair", **frame})
    res = None
    for _ in range(200):
        res = ws.got("pair_result")
        if res:
            break
        await asyncio.sleep(0.01)
    closed = await ws.wait_closed()
    task.cancel()
    return res, closed


async def hello_ext(br, token, cid="cid-x", label=None):
    ws = FakeWS("ext")
    task = asyncio.create_task(br.handler(ws))
    f = {"t": "hello", "token": token, "name": "hapi-chrome-bridge", "version": "0.9.90",
         "role": "ext", "mode": "sw-socket", "tab_mode": "isolated", "client_id": cid}
    if label is not None:
        f["label"] = label
    await ws.feed(f)
    accepted = None
    for _ in range(200):
        if br.ext_ws is ws:
            accepted = True
            break
        if ws.closed is not None:
            accepted = False
            break
        await asyncio.sleep(0.01)
    return ws, task, accepted, ws.closed


async def release(br, ws, task):
    """Give up the single extension slot so the next hello isn't refused by the v0.9.89 rule."""
    await ws.close()
    for _ in range(200):
        if br.ext_ws is None:
            break
        await asyncio.sleep(0.01)
    task.cancel()


def reset_pair(br):
    """Clear the v0.9.91 lockout between phases (product behaviour is: 3 failures in 10 min locks)."""
    br._pair_fails = []
    br._pair_lock_until = 0.0
    br._pair_rl = {}
    br.pair_codes.clear()


async def main():
    tmp = Path(tempfile.mkdtemp())
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev.log")
    br.tokens.path = tmp / "clients.json"   # never touch a real store from a test

    # ---- invite (operator path) ----
    cws, ctask = await cli(br)
    inv = await ask(cws, {"t": "invite", "label": "Work profile", "minutes": 10}, "invite_result")
    check("invite returns a 6-digit code", bool(inv) and re.fullmatch(r"\d{6}", str(inv.get("code"))), f"{inv}")
    code = (inv or {}).get("code", "")

    # ---- pair with the code (browser never sees the shared secret) ----
    res, closed = await pair(None, br, {"code": code, "label": "Work profile", "client_id": "cid-work"})
    check("pair(code) issues a credential", bool(res) and res.get("ok") and re.fullmatch(r"[0-9a-f]{32}", str(res.get("credential"))), f"{res}")
    check("socket closed after pairing", bool(closed) and closed[0] == 1000, f"{closed}")
    cred = (res or {}).get("credential", "")

    # ---- the credential authenticates, and identity comes from the store ----
    ws, t1, accepted, closed2 = await hello_ext(br, cred, "cid-work")
    check("paired credential authenticates hello", accepted is True, f"closed={closed2}")
    check("store label is authoritative", br.ext_client.get("credential") == "Work profile", f"{br.ext_client}")

    # ---- code is single-use ----
    res2, _ = await pair(None, br, {"code": code, "label": "attacker", "client_id": "cid-att"})
    check("code is single-use (reuse refused)", bool(res2) and not res2.get("ok"), f"{res2}")

    # ---- expired code refused ----
    reset_pair(br)
    code2 = br._mk_code("Temp", "", 1)
    br.pair_codes[code2]["expires"] = time.time() - 1
    res3, _ = await pair(None, br, {"code": code2, "label": "Late", "client_id": ""})
    check("expired code refused", bool(res3) and not res3.get("ok"), f"{res3}")

    # ---- bootstrap path needs the SETUP secret, not a client credential ----
    reset_pair(br)
    res_empty, _ = await pair(None, br, {"label": "NoProof", "client_id": "cid-nop"})
    check("pair with neither code nor secret is refused (no unauthenticated bypass)",
          bool(res_empty) and not res_empty.get("ok") and not res_empty.get("credential"), f"{res_empty}")
    reset_pair(br)
    res4, _ = await pair(None, br, {"secret": "wrong-secret", "label": "X", "client_id": ""})
    check("bootstrap with wrong secret refused", bool(res4) and not res4.get("ok"), f"{res4}")
    res5, _ = await pair(None, br, {"secret": cred, "label": "Escalate", "client_id": ""})
    check("a PAIRED client credential cannot enrol browsers", bool(res5) and not res5.get("ok"), f"{res5}")

    # ---- a paired browser credential cannot authenticate as CLI (operator role) ----
    cli_bad = FakeWS("cli-paired")
    cli_bad_task = asyncio.create_task(br.handler(cli_bad))
    await cli_bad.feed({"t": "hello", "token": cred, "name": "rogue-cli", "role": "cli"})
    cli_bad_closed = await cli_bad.wait_closed()
    cli_bad_task.cancel()
    check("paired browser credential is refused role=cli (4401)",
          bool(cli_bad_closed) and cli_bad_closed[0] == 4401 and not cli_bad.got("welcome"),
          f"closed={cli_bad_closed} sent={cli_bad.sent}")

    res6, _ = await pair(None, br, {"secret": TOKEN, "label": "Personal laptop", "client_id": "cid-pers"})
    check("bootstrap with the setup secret enrols a browser", bool(res6) and res6.get("ok"), f"{res6}")
    cred2 = (res6 or {}).get("credential", "")

    # ---- weak client-chosen credential is replaced, not accepted ----
    res7, _ = await pair(None, br, {"secret": TOKEN, "label": "Weak", "client_id": "", "credential": "password123"})
    ok7 = bool(res7) and res7.get("ok") and re.fullmatch(r"[0-9a-f]{32}", str(res7.get("credential")))
    check("client-chosen credential must be 16-64 hex, else bridge mints one", bool(ok7), f"{res7}")
    res8, _ = await pair(None, br, {"secret": TOKEN, "label": "Own", "client_id": "", "credential": "a" * 32})
    check("a well-formed client-generated credential is honoured",
          bool(res8) and res8.get("credential") == "a" * 32, f"{res8}")

    # ---- setup secret still works (older extensions never break) ----
    await release(br, ws, t1)          # hand the slot over (v0.9.89 refuses a different client_id)
    ws2, t2, acc2, _ = await hello_ext(br, TOKEN, "cid-old")
    check("setup secret still authenticates (pre-0.9.90 extension unaffected)", acc2 is True)
    check("setup-secret connect is not labelled as a paired browser",
          br.ext_client.get("credential", "") == "", f"{br.ext_client}")

    # ---- pre-0.9.91 plaintext entry still works, and is upgraded in place ----
    legacy = "dead" * 16
    (tmp / "clients.json").write_text(json.dumps(
        {"clients": {legacy: {"label": "Legacy laptop", "id": "cid-legacy", "created": 1.0, "last_seen": 1.0}}}))
    old = S.Bridge(token=TOKEN, log_path=None)
    old.tokens.path = tmp / "clients.json"
    old.tokens.load()
    hit = old.tokens.check(legacy)
    check("a legacy plaintext entry authenticates (nobody has to re-pair)", hit is not None, f"{hit}")
    check("...and is upgraded to a verifier immediately",
          legacy not in old.tokens.clients and (tmp / "clients.json").read_text().count(legacy) == 0,
          f"{list(old.tokens.clients)[:2]}")

    # ---- a credential copied into another install is refused ----
    reset_pair(br)
    ws5, t5, acc5, closed5 = await hello_ext(br, cred2, "cid-SOMEBODY-ELSE")
    check("credential bound to its install: wrong client_id -> 4405",
          acc5 is False and bool(closed5) and closed5[0] == 4405, f"{closed5}")

    # ---- setup credential strength is reported (hand-chosen passwords) ----
    import io, logging as _lg
    buf = io.StringIO()
    h = _lg.StreamHandler(buf)
    log_root = __import__("logging").getLogger("hapi-bridge")
    log_root.addHandler(h)
    S.Bridge(token="hunter2", log_path=None)
    log_root.removeHandler(h)
    check("hand-chosen setup password warns at startup", "hand-chosen" in buf.getvalue(), buf.getvalue()[:120])

    # ---- list + revoke ----
    lst = await ask(cws, {"t": "clients"}, "clients_result")
    labels = {c.get("label") for c in (lst or {}).get("clients", [])}
    check("clients listed with labels", {"Work profile", "Personal laptop"} <= labels, f"{labels}")
    check("credentials masked in listings",
          all(c.get("fingerprint") for c in (lst or {}).get("clients", [])), f"{lst}")
    txt_store = (tmp / "clients.json").read_text()
    check("the client store holds NO plaintext credential (keyed verifier only)",
          cred not in txt_store and cred2 not in txt_store and "verifier" not in cred,
          f"{txt_store[:120]}")
    rv = await ask(cws, {"t": "revoke", "client": "Work profile"}, "revoke_result")
    check("revoke by label removes it", bool(rv) and rv.get("revoked") == 1, f"{rv}")
    ws3, t3, acc3, closed3 = await hello_ext(br, cred, "cid-work")
    check("revoked credential is refused 4401", acc3 is False and bool(closed3) and closed3[0] == 4401, f"{closed3}")
    await release(br, ws2, t2)
    ws4, t4, acc4, _ = await hello_ext(br, cred2, "cid-pers")
    check("the other browser's credential still works", acc4 is True)

    # ---- persistence across restart ----
    br2 = S.Bridge(token=TOKEN, log_path=None)
    br2.tokens.path = tmp / "clients.json"
    br2.tokens.load()
    check("paired credentials survive a bridge restart",
          br2.tokens.check(cred2) is not None and br2.tokens.check(cred) is None,
          f"{[c['label'] for c in br2.tokens.listed()]}")

    # ---- 3 failed attempts lock pairing for everyone (defeats multi-IP guessing) ----
    reset_pair(br)
    code3 = br._mk_code("Target", "", 10)
    for guess in ("000000", "111111", "222222"):
        await pair(None, br, {"code": guess, "label": "attacker", "client_id": "cid-a"})
    locked, lclosed = await pair(None, br, {"code": code3, "label": "legit user", "client_id": "cid-b"})
    check("pairing locked after 3 failures: even the RIGHT code is refused (4403)",
          locked is None and bool(lclosed) and lclosed[0] == 4403, f"{lclosed}")
    check("outstanding codes are burned by the lockout",
          not br.pair_codes, f"{list(br.pair_codes)}")
    reset_pair(br)
    code4 = br._mk_code("After unlock", "", 10)
    res_open, _ = await pair(None, br, {"code": code4, "label": "Works", "client_id": "cid-c"})
    check("pairing works again after the lock is cleared", bool(res_open) and res_open.get("ok"), f"{res_open}")

    # ---- pairing kill switch ----
    reset_pair(br)
    br.pairing_enabled = False
    rc_, cc_ = await pair(None, br, {"secret": TOKEN, "label": "x", "client_id": ""})
    check("HAPI_PAIRING=off closes the enrol path (4404)",
          rc_ is None and bool(cc_) and cc_[0] == 4404, f"{cc_}")
    br.pairing_enabled = True

    # ---- pairing attempts are rate-limited ----
    before = len(br._pair_rl)
    throttled = None
    for _ in range(12):
        r_, c_ = await pair(None, br, {"secret": "nope", "label": "flood", "client_id": ""})
        if c_ and c_[0] == 4403:
            throttled = c_
            break
    check("pairing attempts rate-limited (4403)", throttled is not None, f"{throttled}")

    evs = (tmp / "ev.log").read_text()
    check("pairing auditable in the event log", '"pair_ok"' in evs and '"pair_fail"' in evs)

    # ---- v0.9.106 B6b: pair_result label == the label the STORE holds ----
    reset_pair(br)
    code5 = br._mk_code("", "", 10)                    # invite minted with NO label
    res9, _ = await pair(None, br, {"code": code5, "label": "", "client_id": "cid-b6b"})
    check("B6 pair_result label matches the stored label (no store/reply split)",
          bool(res9) and res9.get("ok") and res9.get("label") == "unnamed browser"
          and br.tokens.verifier(res9["credential"]) in br.tokens.clients
          and br.tokens.clients[br.tokens.verifier(res9["credential"])]["label"] == "unnamed browser",
          res9)
    reset_pair(br)
    code6 = br._mk_code("Invite label", "", 10)
    res10, _ = await pair(None, br, {"code": code6, "label": "", "client_id": "cid-b6b2"})
    check("B6 empty pair label adopts the INVITE label in BOTH store and reply",
          bool(res10) and res10.get("ok") and res10.get("label") == "Invite label"
          and br.tokens.clients[br.tokens.verifier(res10["credential"])]["label"] == "Invite label",
          res10)

    # ---- v0.9.106 B6a: mid-session rename syncs the PAIRING store ----
    tmp2 = Path(tempfile.mkdtemp())
    br3 = S.Bridge(token=TOKEN, log_path=tmp2 / "ev3.log")
    br3.tokens.path = tmp2 / "clients.json"
    reset_pair(br3)
    res11, _ = await pair(None, br3, {"secret": TOKEN, "label": "Old name", "client_id": "cid-ren"})
    cred_ren = (res11 or {}).get("credential", "")
    wsR, tR, accR, _ = await hello_ext(br3, cred_ren, "cid-ren", label="Old name")
    check("B6 rename preflight: store + live record show the old label",
          accR is True and br3.tokens.match("Old name"), br3.tokens.listed())
    await wsR.feed({"t": "client_label", "label": "Renamed rig"})
    for _ in range(100):
        lst3 = next((c for c in br3.tokens.listed() if c.get("id") == "cid-ren"), None)
        if lst3 and lst3.get("label") == "Renamed rig":
            break
        await asyncio.sleep(0.01)
    check("B6 rename updates the PAIRING store (hapi clients shows the visible label)",
          lst3 is not None and lst3.get("label") == "Renamed rig", br3.tokens.listed())
    rv_old = await ask(cws3 := (await cli(br3))[0], {"t": "revoke", "client": "Old name"}, "revoke_result")
    check("B6 revoke by the STALE label no longer silently no-ops (ref: 0 matches)",
          rv_old is not None and rv_old.get("revoked") == 0, rv_old)
    rv_new = await ask(cws3, {"t": "revoke", "client": "Renamed rig"}, "revoke_result")
    check("B6 revoke by the NEW visible label removes exactly the entry",
          rv_new is not None and rv_new.get("revoked") == 1, rv_new)
    await release(br3, wsR, tR)
    _wsx, _tx, acc_ren, closed_ren = await hello_ext(br3, cred_ren, "cid-ren")
    check("B6 the renamed browser is really cut off (revocation by visible label works)",
          acc_ren is False and bool(closed_ren) and closed_ren[0] == 4401, closed_ren)

    # ---- v0.9.106 B6c: revoke by exact client_id, by listing fingerprint, and
    # AMBIGUOUS label = refusal listing the ids (never bulk-revoke). ----
    tmp3 = Path(tempfile.mkdtemp())
    br4 = S.Bridge(token=TOKEN, log_path=tmp3 / "ev4.log")
    br4.tokens.path = tmp3 / "clients.json"
    cws4, _t4 = await cli(br4)
    reset_pair(br4)
    ra, _ = await pair(None, br4, {"secret": TOKEN, "label": "Twin", "client_id": "cid-twin-a"})
    rb, _ = await pair(None, br4, {"secret": TOKEN, "label": "Twin", "client_id": "cid-twin-b"})
    cred_a, cred_b = ra["credential"], rb["credential"]
    amb = await ask(cws4, {"t": "revoke", "client": "Twin"}, "revoke_result")
    check("B6 multi-label revoke REFUSES instead of silently revoking all",
          amb is not None and amb.get("revoked") == 0 and amb.get("ambiguous") is True
          and "cid-twin-a" in str(amb.get("client_ids")) and "cid-twin-b" in str(amb.get("client_ids"))
          and "error" in amb, amb)
    check("B6 refusal left BOTH twins enrolled",
          br4.tokens.check(cred_a) is not None and br4.tokens.check(cred_b) is not None)
    rv_id = await ask(cws4, {"t": "revoke", "client": "cid-twin-a"}, "revoke_result")
    check("B6 revoke by exact client_id (pre-fix: unrevokable)",
          rv_id is not None and rv_id.get("revoked") == 1 and br4.tokens.check(cred_a) is None
          and br4.tokens.check(cred_b) is not None, rv_id)
    fp_b = next(c["fingerprint"] for c in br4.tokens.listed() if c.get("id") == "cid-twin-b")
    rv_fp = await ask(cws4, {"t": "revoke", "client": fp_b}, "revoke_result")
    check("B6 revoke by the fingerprint shown in the listing",
          rv_fp is not None and rv_fp.get("revoked") == 1 and br4.tokens.check(cred_b) is None,
          rv_fp)

    for t in (ctask, t1, t2, t3, t4, tR, _tx, _t4):
        t.cancel()
    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
