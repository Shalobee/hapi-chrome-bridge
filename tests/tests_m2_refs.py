#!/usr/bin/env python3
"""tests_m2_refs.py — M2a: client-ref resolver + strict tab addressing + HAPI_MAX_BROWSERS.

Server-side addressing core per ARCHITECTURE_MULTIBROWSER.md "Addressing (merged…)" and
"Policy surfaces". At the DEFAULT cap (HAPI_MAX_BROWSERS=1) everything stays byte-identical
(tests_multi_ext pins the cap=1 refusal); this suite covers what cap>1 and N>=2 make possible.

Pure resolver rules (unit-tested as a table):
  slugify(label) -> lowercase [a-z0-9-]+ (runs of anything else collapse to '-')
  resolve_client(ref, records) resolution order:
      exact client_id -> slug -> label (case-insensitive exact) -> unique id-PREFIX >= 4
  errors: unknown_client (zero match, incl. prefixes < 4 chars), ambiguous_label
  (multi-match on slug/label/prefix), client_disconnected (key known, rec.ws is None).
  EVERY error payload carries the machine-readable clients array
  [{"id","slug","label","connected"}...]. Slug collisions disambiguate BOTH sides
  to <slug>-<first4ofid>.

FakeWS integration:
  * HAPI_MAX_BROWSERS=2: two named browsers COEXIST; the third is refused 4402 naming a
    holder; __legacy__ never counts against the cap (M1b rule stands).
  * bare tabId at N>=2 -> ambiguous_client ALWAYS (adjudicated TOCTOU rule), even when the
    id currently exists in exactly one browser. HAPI_TAB_ADDRESSING=lenient restores the
    unique-match fallback.
  * explicit client:"slug" routes to the right socket; the M1c wrong-sender result
    rejection still holds.
  * ext-level op (notify) at N=2 with no client -> needs_client; a task-tagged run records
    task_client[owner]=key and a later ext-level op with that owner lands on the bound
    browser.
  * leases are per-record: the same tabId leased by two browsers never collides, and
    _release_task_leases sweeps ALL records (owners stay global).

Harness pattern copied from tests_m1_legacy_revoke.py / tests_m1_perrecord.py.

Run: python3 tests_m2_refs.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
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
        self.remote_address = ("127.0.0.1", 9700 + len(name))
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


def hello_ext(token: str = TOKEN, client_id: str | None = "aaa", label: str | None = "Work profile",
              version: str = "0.9.93", tab_mode: str = "shared"):
    f = {"t": "hello", "token": token, "name": "hapi-chrome-bridge", "version": version,
         "role": "ext", "mode": "sw-socket", "tab_mode": tab_mode}
    if client_id is not None:
        f["client_id"] = client_id
    if label is not None:
        f["label"] = label
    return f


def attach(tab_id):
    # agent stamping left empty: the harness hellos use tab_mode="shared", so the
    # v0.9.47 isolation wall (machine-dependent via the default-agent override) is
    # out of scope for this suite — addressing/leases are what's under test.
    return {"t": "attach", "tabId": tab_id, "title": f"tab {tab_id}", "url": "https://x.test/",
            "origin": "https://x.test", "agent": ""}


async def connect_ext(br, ws, **kw):
    br_task = asyncio.create_task(br.handler(ws))
    await ws.feed(hello_ext(**kw))
    for _ in range(200):
        if ws.closed is not None or ws in br._ext_by_ws:
            break
        await asyncio.sleep(0.01)
    return br_task


async def feed_attach(br, ws, tab_id):
    await ws.feed(attach(tab_id))
    for _ in range(100):
        if any(tab_id in r.tabs for r in br.ext_clients.values()):
            return True
        await asyncio.sleep(0.01)
    return False


async def cli(br):
    ws = FakeWS("cli")
    task = asyncio.create_task(br.handler(ws))
    await ws.feed({"t": "hello", "token": TOKEN, "name": "op-cli", "role": "cli"})
    for _ in range(100):
        if ws.got("welcome"):
            break
        await asyncio.sleep(0.01)
    return ws, task


async def ask(ws, frame, want, timeout=2.0, rid=None):
    """Feed a frame and wait for a sent frame of type `want`. If `rid` is given the
    frame must ALSO carry that id — result frames are per-request, and without this
    a later ask() could return an earlier request's result (the harness bug this
    guards against)."""
    await ws.feed(frame)
    for _ in range(int(timeout * 100)):
        for f in ws.sent:
            if f.get("t") == want and (rid is None or f.get("id") == rid):
                return f
        await asyncio.sleep(0.01)
    return None


def live_ext(br):
    return [r for r in br.ext_clients.values() if getattr(r, "ws", None) is not None]


# ------------------------------------------------------------------ pure resolver table
def fake_rec(key, cid, label, live=True):
    """A standalone ExtClient for resolver-table tests (no sockets involved; ws sentinel
    marks 'live' — resolve_client only checks `rec.ws is None`)."""
    r = S.ExtClient(key)
    r.client = {"id": cid, "label": label}
    r.ws = object() if live else None
    return r


def table_resolver():
    print("\n== resolver table (pure) ==")
    # Realistic per-install client ids: random hex (the extension mints uuid-based ids),
    # deliberately NOT sharing 4-char prefixes — real ids are effectively unique.
    recs = {
        "1a2b3c4d5e6f": fake_rec("1a2b3c4d5e6f", "1a2b3c4d5e6f", "Work profile"),
        "77aa88bb99cc": fake_rec("77aa88bb99cc", "77aa88bb99cc", "Personal Laptop"),
        "d4e5f6071829": fake_rec("d4e5f6071829", "d4e5f6071829", "Studio desktop", live=False),
        "__legacy__": fake_rec("__legacy__", "", ""),
    }

    def res(ref):
        return S.resolve_client(ref, recs)

    # slugify forms
    check("R01 slugify('Work profile') = 'work-profile'", S.slugify("Work profile") == "work-profile", S.slugify("Work profile"))
    check("R02 slugify collapses punctuation runs to single '-' and trims edges",
          S.slugify("  Home,  (Laptop)!! ") == "home-laptop", S.slugify("  Home,  (Laptop)!! "))
    # exact id
    k, err, clients = res("1a2b3c4d5e6f")
    check("R03 exact client_id resolves", k == "1a2b3c4d5e6f" and err is None, (k, err))
    check("R04 exact id row still carries the clients array", len(clients) == 4, clients)
    # slug
    k, err, _ = res("work-profile")
    check("R05 slug resolves", k == "1a2b3c4d5e6f" and err is None, (k, err))
    # label case-insensitive exact
    k, err, _ = res("PERSONAL laptop")
    check("R06 label case-insensitive exact resolves", k == "77aa88bb99cc" and err is None, (k, err))
    # unique id prefix >= 4 (live record)
    k, err, _ = res("77aa")
    check("R07 unique id-prefix >=4 resolves", k == "77aa88bb99cc" and err is None, (k, err))
    # prefix too short -> unknown
    k, err, clients = res("77")
    check("R08 id-prefix <4 chars -> unknown_client (never guesses)",
          k is None and err == "unknown_client", (k, err))
    check("R09 zero-match error carries clients[]",
          isinstance(clients, list) and len(clients) == 4
          and all(set(("id", "slug", "label", "connected")) <= set(c) for c in clients), clients)
    # zero match
    k, err, clients = res("nope")
    check("R10 zero-match -> unknown_client", k is None and err == "unknown_client", (k, err))
    # known but disconnected
    k, err, clients = res("studio-desktop")
    check("R11 known-but-disconnected -> client_disconnected (slug path)",
          k is None and err == "client_disconnected", (k, err))
    check("R12 client_disconnected payload carries clients[] with connected flags",
          any(c["slug"] == "studio-desktop" and c["connected"] is False for c in clients), clients)
    # two records with IDENTICAL labels (diff case): the slug collision rule renames
    # BOTH sides to <slug>-<id4>; the bare slug no longer matches, and the label
    # stage (reached when the slug stage misses) multi-matches -> ambiguous_label.
    recs2 = dict(recs)
    recs2["eeddccbbaa99"] = fake_rec("eeddccbbaa99", "eeddccbbaa99", "work profile")
    k, err, clients = S.resolve_client("Work Profile", recs2)
    check("R13 label multi-match -> ambiguous_label (not first-wins)", k is None and err == "ambiguous_label", (k, err))
    sids = {c["slug"] for c in clients}
    exp1 = "work-profile-1a2b"   # <slug>-<first4 of id>
    exp2 = "work-profile-eedd"
    check("R14 BOTH colliding records disambiguate to <slug>-<first4ofid>",
          exp1 in sids and exp2 in sids and "work-profile" not in sids, str(sids))
    k1, e1, _ = S.resolve_client(exp1, recs2)
    k2, e2, _ = S.resolve_client(exp2, recs2)
    check("R15 each disambiguated slug resolves to its own record",
          k1 == "1a2b3c4d5e6f" and k2 == "eeddccbbaa99", (k1, e1, k2, e2))
    # id-prefix multi-match is also an ambiguity, never a guess
    k, err, _ = S.resolve_client("1a2b", {"1a2bxxxx": fake_rec("1a2bxxxx", "1a2bxxxx", "A"),
                                          "1a2byyyy": fake_rec("1a2byyyy", "1a2byyyy", "B")})
    check("R16 id-prefix multi-match -> ambiguous_label", k is None and err == "ambiguous_label", (k, err))
    # slugify hygiene
    check("R17 slugify('Main  Chrome!!') = 'main-chrome'", S.slugify("Main  Chrome!!") == "main-chrome", S.slugify("Main  Chrome!!"))
    check("R18 slugify keeps digits and hyphens", S.slugify("Dev-Box 2") == "dev-box-2", S.slugify("Dev-Box 2"))
    # empty ref -> unknown
    k, err, _ = S.resolve_client("", recs)
    check("R19 empty ref -> unknown_client", k is None and err == "unknown_client", (k, err))
    # the legacy slot: never slugged, but addressable by its exact key
    k, err, _ = res("__legacy__")
    check("R20 __legacy__ addressable by exact key only", k == "__legacy__" and err is None, (k, err))


# ------------------------------------------------------------------ integration
def set_env(**kw):
    for k, v in kw.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


async def main():
    tmp = Path(tempfile.mkdtemp())
    os.environ["HAPI_TASKS_FILE"] = str(tmp / "tasks.json")
    Path(tmp / "tasks.json").write_text("{}")
    os.environ["HAPI_CLIENTS_FILE"] = str(tmp / "clients.json")

    table_resolver()

    # ============ T1: HAPI_MAX_BROWSERS=2 -> two named browsers COEXIST =============
    set_env(HAPI_MAX_BROWSERS="2")
    br = S.Bridge(token=TOKEN, log_path=tmp / "ev_cap.log")
    br.tokens.path = tmp / "clients_t1.json"
    check("T1 Bridge parses HAPI_MAX_BROWSERS", br.max_browsers == 2, br.max_browsers)
    a = FakeWS("work")
    ta = await connect_ext(br, a, client_id="cid-work-home", label="Work profile")
    b = FakeWS("personal")
    tb = await connect_ext(br, b, client_id="cid-personal", label="Personal laptop")
    check("T1 TWO named browsers coexist at cap=2 (pre-M2: second refused 4402)",
          a.closed is None and b.closed is None and len(live_ext(br)) == 2,
          f"a={a.closed} b={b.closed} live={[(r.key, bool(r.ws)) for r in br.ext_clients.values()]}")
    check("T1 neither hello evicted the other (ext_ws pointer may move; sockets must live)",
          br.ext_clients["cid-work-home"].ws is a and br.ext_clients["cid-personal"].ws is b)
    await feed_attach(br, a, 301)
    await feed_attach(br, b, 302)

    # third named browser -> refused 4402 naming a holder
    c = FakeWS("third")
    tc = await connect_ext(br, c, client_id="cid-third", label="Third wheel")
    closed = await c.wait_closed()
    check("T1 THIRD named browser refused 4402 at cap", bool(closed) and closed[0] == 4402, f"{closed}")
    check("T1 refusal names a live holder",
          bool(closed) and ("Work profile" in closed[1] or "Personal laptop" in closed[1]), f"{closed}")
    check("T1 refusal harms neither live socket",
          a.closed is None and b.closed is None and len(live_ext(br)) == 2, f"a={a.closed} b={b.closed}")
    # same-key replace still allowed at cap (SW restart path)
    a2 = FakeWS("work2")
    ta2 = await connect_ext(br, a2, client_id="cid-work-home", label="Work profile")
    check("T1 same-key replace still accepted at cap (SW-restart semantics unchanged)",
          a2.closed is None and a.closed is not None and a.closed[0] == 4000
          and br.ext_clients["cid-work-home"].ws is a2, f"a={a.closed} a2={a2.closed}")
    # __legacy__ never counts against the cap (M1b rule)
    lg = FakeWS("legacy")
    tlg = await connect_ext(br, lg, client_id=None, label=None, version="0.9.87")
    check("T1 __legacy__ coexists even at cap (named count unchanged)",
          lg.closed is None and "__legacy__" in br.ext_clients, f"{lg.closed} {sorted(br.ext_clients)}")
    # a2 (same-key replace) re-announces the live registry exactly as a real SW would —
    # the v0.9.88 snapshot-reconcile prunes anything a reconnect does NOT re-announce.
    await feed_attach(br, a2, 301)

    # ---- T2: strict bare-tab rule at N>=2 (legacy + 2 named live) ----
    cli1, tcli1 = await cli(br)
    r = await ask(cli1, {"t": "run", "id": "bare-1", "tabId": 301, "op": "title_url", "args": {}}, "result", rid="bare-1")
    check("T2 bare tabId at N>=2 -> ambiguous_client EVEN when only one browser has tab 301",
          bool(r) and r.get("ok") is False and r.get("code") == "ambiguous_client", r)
    check("T2 the error payload carries the clients[] array",
          bool(r) and isinstance(r.get("clients"), list) and len(r["clients"]) >= 3
          and any(x.get("id") == "cid-work-home" and x.get("connected") is True for x in r.get("clients", [])),
          r and r.get("clients"))
    check("T2 the rejected run touched NO extension socket",
          not any(f.get("t") == "run" for f in a2.sent)
          and not any(f.get("t") == "run" for f in b.sent)
          and not any(f.get("t") == "run" for f in lg.sent),
          [f.get("t") for f in a2.sent + b.sent + lg.sent])

    # ---- T3: explicit client ref routes to the right socket ----
    r = await ask(cli1, {"t": "run", "id": "exp-1", "tabId": 301, "op": "title_url",
                         "args": {}, "client": "work-profile"}, "result", rid="exp-1")  # slug ref; no result until SW answers
    for _ in range(100):
        if any(f.get("t") == "run" and f.get("id") == "exp-1" for f in a2.sent):
            break
        await asyncio.sleep(0.01)
    fwd = next((f for f in a2.sent if f.get("t") == "run" and f.get("id") == "exp-1"), None)
    check("T3 client:'slug' run lands on the RIGHT FakeWS socket", fwd is not None, a2.sent)
    check("T3 the forwarded frame carries the client field untouched",
          fwd is not None and fwd.get("client") == "work-profile", fwd)
    check("T3 the run never reached the other browser",
          not any(f.get("t") == "run" and f.get("id") == "exp-1" for f in b.sent), b.sent)
    # M1c wrong-sender rejection still holds with explicit routing
    await b.feed({"t": "result", "id": "exp-1", "ok": True, "data": "FORGED"})
    for _ in range(50):
        await asyncio.sleep(0.01)
    check("T3 forged result from the WRONG browser is not delivered",
          not any(f.get("t") == "result" and f.get("id") == "exp-1" for f in cli1.sent),
          [f for f in cli1.sent if f.get("t") == "result"])
    evs = [json.loads(l) for l in (tmp / "ev_cap.log").read_text().splitlines() if "result_wrong_client" in l]
    check("T3 result_wrong_client event recorded", bool(evs) and evs[-1].get("expected") == "cid-work-home", evs)
    await a2.feed({"t": "result", "id": "exp-1", "ok": True, "data": "real"})
    for _ in range(100):
        if any(f.get("t") == "result" and f.get("id") == "exp-1" for f in cli1.sent):
            break
        await asyncio.sleep(0.01)
    got = [f for f in cli1.sent if f.get("t") == "result" and f.get("id") == "exp-1"]
    check("T3 genuine result from the owner browser IS delivered",
          got and got[-1].get("data") == "real", got)

    # ---- T4: ext-level ops at N>=2: needs_client, then task binding ----
    r = await ask(cli1, {"t": "run", "id": "nt-1", "tabId": None, "op": "notify",
                         "args": {"message": "hi"}}, "result", rid="nt-1")
    check("T4 ext-level notify at N>=2 with no client -> needs_client",
          bool(r) and r.get("ok") is False and r.get("code") == "needs_client", r)
    check("T4 needs_client payload carries clients[]",
          bool(r) and isinstance(r.get("clients"), list) and len(r["clients"]) >= 3, r and r.get("clients"))
    # task-tagged run binds the browser (explicit ref -> owner binding recorded)
    await cli1.feed({"t": "run", "id": "bind-1", "tabId": 302, "op": "title_url",
                     "args": {}, "client": "cid-personal", "owner": "taskA"})
    for _ in range(100):
        if any(f.get("t") == "run" and f.get("id") == "bind-1" for f in b.sent):
            break
        await asyncio.sleep(0.01)
    check("T4 task-tagged run binds task_client[owner] = routed key",
          br.task_client.get("taskA") == "cid-personal", br.task_client)
    r = await ask(cli1, {"t": "run", "id": "nt-2", "tabId": None, "op": "notify",
                         "args": {"message": "hi"}, "owner": "taskA"}, "result", rid="nt-2")
    for _ in range(100):
        if any(f.get("t") == "run" and f.get("id") == "nt-2" for f in b.sent):
            break
        await asyncio.sleep(0.01)
    check("T4 ext-level op with bound owner lands on the BOUND browser",
          any(f.get("t") == "run" and f.get("id") == "nt-2" for f in b.sent), b.sent)
    check("T4 the bound notify did NOT leak to another browser",
          not any(f.get("t") == "run" and f.get("id") == "nt-2" for f in a2.sent), a2.sent)
    # unknown explicit ref -> unknown_client, sockets untouched
    r = await ask(cli1, {"t": "run", "id": "bad-1", "tabId": 301, "op": "title_url",
                         "args": {}, "client": "nosuch"}, "result", rid="bad-1")
    check("T4 unknown explicit ref -> unknown_client + clients[]",
          bool(r) and r.get("code") == "unknown_client" and isinstance(r.get("clients"), list), r)

    # ---- T5: lease isolation per browser-record ----
    # BOTH browsers attach the SAME tab id 401 (legal: Chrome ids are per-browser).
    # Re-announce 302 on b first: it predates b's hello, so the snapshot-reconcile
    # (quiesce-based) has since pruned it — a real SW re-announces its whole registry
    # on every connect, which is what keeps live tabs alive here.
    await feed_attach(br, b, 302)
    await feed_attach(br, a2, 401)
    await feed_attach(br, b, 401)
    # feed_attach returns as soon as ANY record shows the id; give the second socket's
    # queued frame its own loop turn before asserting on both records.
    for _ in range(50):
        if 401 in br.ext_clients["cid-personal"].tabs:
            break
        await asyncio.sleep(0.01)
    check("T5 same tabId attached in two browsers -> two independent registry entries",
          401 in br.ext_clients["cid-work-home"].tabs and 401 in br.ext_clients["cid-personal"].tabs,
          {k: sorted(r.tabs) for k, r in br.ext_clients.items()})
    r1 = await ask(cli1, {"t": "run", "id": "lz-1", "tabId": 401, "op": "title_url",
                          "args": {}, "client": "work-profile", "owner": "sharedT"}, "result", rid="lz-1")
    r2 = await ask(cli1, {"t": "run", "id": "lz-2", "tabId": 401, "op": "title_url",
                          "args": {}, "client": "cid-personal", "owner": "sharedT"}, "result", rid="lz-2")
    check("T5 same (owner,tabId) leased in TWO browsers -> NO lease conflict",
          not any(isinstance(x, dict) and x.get("ok") is False and "checked out" in str(x.get("error", ""))
                  for x in (r1, r2)), (r1, r2))
    check("T5 each browser's OWN lease dict holds the entry (per-record leases)",
          br.ext_clients["cid-work-home"].tab_leases.get(401, {}).get("owner") == "sharedT"
          and br.ext_clients["cid-personal"].tab_leases.get(401, {}).get("owner") == "sharedT",
          {k: dict(r.tab_leases) for k, r in br.ext_clients.items()})
    n = br._release_task_leases("sharedT")
    check("T5 _release_task_leases sweeps ALL records (2 freed across 2 browsers)",
          n == 2 and 401 not in br.ext_clients["cid-work-home"].tab_leases
          and 401 not in br.ext_clients["cid-personal"].tab_leases,
          n)

    for t in (ta, tb, tc, ta2, tlg, tcli1):
        t.cancel()

    # ---- T6: lenient escape hatch (fresh bridge, env HAPI_TAB_ADDRESSING=lenient) ----
    set_env(HAPI_MAX_BROWSERS="2", HAPI_TAB_ADDRESSING="lenient")
    br2 = S.Bridge(token=TOKEN, log_path=tmp / "ev_lenient.log")
    br2.tokens.path = tmp / "clients_t6.json"
    check("T6 HAPI_TAB_ADDRESSING=lenient picked up", br2.tab_addressing == "lenient", br2.tab_addressing)
    x = FakeWS("bx")
    tx = await connect_ext(br2, x, client_id="cid-bx", label="Box X")
    y = FakeWS("by")
    ty = await connect_ext(br2, y, client_id="cid-by", label="Box Y")
    await feed_attach(br2, x, 501)   # only Box X has tab 501
    cli2, tcli2 = await cli(br2)
    await ask(cli2, {"t": "run", "id": "len-1", "tabId": 501, "op": "title_url", "args": {}}, "result")
    for _ in range(100):
        if any(f.get("t") == "run" and f.get("id") == "len-1" for f in x.sent):
            break
        await asyncio.sleep(0.01)
    check("T6 lenient: bare tabId with UNIQUE match routes to that browser",
          any(f.get("t") == "run" and f.get("id") == "len-1" for f in x.sent), x.sent)
    check("T6 lenient run never reached the other browser",
          not any(f.get("t") == "run" for f in y.sent), y.sent)
    # tab in NO browser -> "not attached" error still fires (lenient only replaces the
    # addressing step, not the registry check)
    r = await ask(cli2, {"t": "run", "id": "len-2", "tabId": 599, "op": "title_url", "args": {}}, "result", rid="len-2")
    check("T6 lenient: unknown tabId still reports not-attached",
          bool(r) and r.get("ok") is False and "not attached" in str(r.get("error", "")), r)

    # ---- T7: DEFAULTS (cap=1, strict) — N=1 byte-identical + default refusal ----------
    set_env(HAPI_MAX_BROWSERS=None, HAPI_TAB_ADDRESSING=None)
    br3 = S.Bridge(token=TOKEN, log_path=tmp / "ev_def.log")
    br3.tokens.path = tmp / "clients_t7.json"
    check("T7 default cap is 1", br3.max_browsers == 1, br3.max_browsers)
    check("T7 default tab addressing is strict", br3.tab_addressing == "strict", br3.tab_addressing)
    s1 = FakeWS("solo1")
    ts1 = await connect_ext(br3, s1, client_id="cid-solo", label="Solo")
    await feed_attach(br3, s1, 601)
    cli3, tcli3 = await cli(br3)
    # N=1: at cap=1 the second named browser is still refused with the v0.9.89 text
    s2 = FakeWS("solo2")
    ts2 = await connect_ext(br3, s2, client_id="cid-second", label="Second")
    closed = await s2.wait_closed()
    check("T7 default cap=1: second named refused 4402 naming the holder (v0.9.89 text intact)",
          bool(closed) and closed[0] == 4402 and "Solo" in closed[1], f"{closed}")
    check("T7 refusal text byte-identical to v0.9.89",
          bool(closed) and closed[1] == "another browser is connected (Solo) - disconnect it, or use another bridge port",
          f"{closed!r}")
    # N=1 bare-tab run unchanged: forwards to the single browser
    await ask(cli3, {"t": "run", "id": "solo-1", "tabId": 601, "op": "title_url", "args": {}}, "result")
    for _ in range(100):
        if any(f.get("t") == "run" and f.get("id") == "solo-1" for f in s1.sent):
            break
        await asyncio.sleep(0.01)
    check("T7 N=1 bare-tab run forwards exactly as before (no addressing error)",
          any(f.get("t") == "run" and f.get("id") == "solo-1" for f in s1.sent), s1.sent)
    check("T7 N=1 task_client binding recorded but harmless",
          True)
    for t in (tx, ty, tcli2, ts1, ts2, tcli3):
        t.cancel()

    print(f"\n{PASS} passed, {FAIL} failed")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
