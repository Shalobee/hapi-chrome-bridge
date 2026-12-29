#!/usr/bin/env python3
"""hapi — agent-side CLI for Hapi Chrome Bridge.

Usage:
  hapi list
  hapi title_url --tab 5
  hapi get_text --tab 5 [--selector "#x"] [--max 20000]
  hapi find --tab 5 --text "Add to cart" [--limit 5]
  hapi click --tab 5 --selector "#buy" [--synthetic] [--probe "JS expr"]
       v0.9.62: --synthetic = untrusted JS pointer-sequence click (works when trusted CDP input is wedged);
       --probe = truthy expression evaluated after the click — verified:false or probe_error → exit 1
  hapi click_and_verify --tab 5 --selector "#buy" [--wait-ms 250] [--probe "JS expr"]
       atomic click + read back activeElement/URL; with --probe, auto-falls-back CDP→synthetic and reports via: cdp|synthetic
  hapi dom_click --tab 5 (--selector "#x" | --label "Submit" | --text "GENERATE")  # text mode matches plain-div buttons
  hapi type  --tab 5 --selector "#search" --text "hello" [--fast] [--speed N]
       v0.9.98: SAME atomic path as type_in (verified focus + cursor + read-back,
       no clear). Real per-key events by DEFAULT (visible caret); --fast = instant
       insertText. Focus failure => needs_user_click + exit 1 (behavior change).
  hapi type_in --tab 5 --selector "#search" --text "math teacher gift" [--fast] [--speed N] [--no-clear]
       ATOMIC focus->clear->type->read-back in one round-trip. v0.9.98: real
       per-character keydown/char/keyup with human cadence is the DEFAULT (fires
       autocomplete/debounce handlers); --fast = instant insertText (bulk fills),
       --speed 0 = real keys with zero pauses.
  hapi form_fill --tab 5 --fields '[{"selector":"#a","text":"x"},{"selector":"#b","text":"y"}]'
  hapi press --tab 5 --key Enter [--modifiers ctrl]   # real key events; modifiers: alt,ctrl,shift,meta
  hapi wait_for --tab 5 --selector ".results" [--timeout-ms 10000] [--gone]
  hapi autocomplete_check --tab 5 [--limit 8]         # read the focused field's suggestion dropdown
  hapi logs --tab 5 [--limit 30] [--clear]            # console + network captured during ops
  hapi netlog --tab 5 [--limit 30] [--since 60] [--type XHR,Fetch] [--disarm]
       v0.9.62: persistent per-tab network journal (method/url/status/timing; survives reloads).
       Reading auto-arms continuous capture on the tab (debugger bar stays up); --disarm releases it.
  hapi focus --tab 5 --selector "#search"             # v0.9.62: attempt .focus() and report whether activeElement actually moved (dead-input diagnostic)
  hapi upload --tab 5 --selector "input[type=file]" --file "C:\\path\\file.txt" [--file more]
       v0.9.70: set file(s) on a page's <input type=file> via CDP DOM.setFileInputFiles
       (trusted; no file dialog). --file paths are absolute on the PAGE's machine
       (C:\\... on Windows — the extension's debugger reads them there); repeatable, >= 1.
  hapi scroll --tab 5 [--dy 800]
  hapi forms --tab 5
  hapi html  --tab 5 --selector ".card" [--max 50000]
  hapi eval  --tab 5 --js "document.title"            # last resort (big blobs trip the scanner)
       [--async] [--name myloop]   v0.9.62: non-blocking long-running script → returns a handle;
       then `hapi eval-status --handle <h>` / `hapi eval-cancel --handle <h>` (no --tab needed).
       Cancellable loops (v0.9.63): poll window.__hapi_cancel[__hapi_self] inside the loop — the wrapper binds
       __hapi_self LEXICALLY to this handle, so a second eval on the tab can't clobber your cancel key. The global
       window.__hapi_self is still set for back-compat but CAN be clobbered by a concurrent eval — never poll it.
  hapi navigate --tab 5 --url https://example.com
  hapi open --url https://example.com          # v0.9.13: agent opens its OWN tab (auto-attached + grouped; returns tabId)
  hapi notify --message "task done" [--title "Hapi Agent"] [--type info|warning|error]   # Chrome toast (no tab needed)
  hapi browsers                          # M2b: one row per connected browser: slug|label|connected|tabs|gate|idle_s|id

Multi-browser addressing (M2b, ARCHITECTURE_MULTIBROWSER.md "Addressing"):
  --client <ref> (accepted BEFORE or AFTER the subcommand) picks which browser an op
  targets: exact client_id, slug, label (case-insensitive) or unique id-prefix >= 4.
  HAPI_CLIENT env sets the same selector for every call; the flag overrides the env.
  Composite tab refs: --tab <slug>/<tabId> (also <id>/<tabId> or <idprefix>/<tabId>) —
  split on the LAST '/', the tab part must be an integer; the slug part becomes the
  client selector. With >= 2 browsers connected a bare --tab is rejected
  (ambiguous_client) — name the browser with --client, HAPI_CLIENT or a composite ref.
  `hapi browsers` lists the fleet (slug column = what --client wants).

Phase 3 approval gate (v0.9.15): when the popup gate is set to "Ask first", state-changing
ops print "⏳ awaiting approval …" and block until you Approve/Reject in the Hapi popup
(auto-rejects after 60s). Read-only ops are never gated.

Timeouts + RETRY CONTRACT: typing ops (type/type_in/type_focused/form_fill) scale their
client deadline with payload (~0.15 s per char at speed 1 + focus/clear/readback headroom,
capped at 30 min); every other op gets a flat 45 s (form_fill base 120 s). --timeout N
overrides on the typing verbs. On expiry the CLI asks the bridge to CANCEL the op
extension-side (no zombie typist finishing after you gave up) and exits 1 with a JSON
error {"op_timeout": true, "typed_so_far": N, ...}. The op may have PARTIALLY applied —
a blind retry after a timeout DOUBLE-TYPES (or double-submits). Read the field first
(hapi forms / eval), then send only the remainder. hapi_retry.py refuses to retry an
op_timeout error for exactly this reason.

Env: HAPI_URL (default ws://127.0.0.1:16319), HAPI_TOKEN, HAPI_CLIENT (M2b browser selector).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path

import websockets

URL = os.environ.get("HAPI_URL", "ws://127.0.0.1:16319")
TOKEN = os.environ.get("HAPI_TOKEN", "")
if not TOKEN:
    # v0.9.1 fallback: agents often forget to source the env var — read the repo's
    # .hapi_token (sits next to bridge/) so bare `python3 hapi_cli.py ...` just works.
    _tok = Path(__file__).resolve().parent.parent / ".hapi_token"
    if _tok.exists():
        TOKEN = _tok.read_text(encoding="utf-8").strip()

# v0.9.2 per-tab checkout: the bridge stamps every op with this task's name so a tab
# being driven by one session can't be driven by another (set automatically for
# panel-chat turns; unset -> owner "manual").
TASK = os.environ.get("HAPI_TASK", "")

# M2b multi-browser addressing: default browser selector (same ref forms as --client:
# exact client_id / slug / label / unique id-prefix >= 4). --client <ref> overrides it;
# with neither set the server decides per its rules (single browser -> it; N>=2 bare
# tab -> ambiguous_client; ext-level -> task binding or needs_client).
CLIENT_ENV = os.environ.get("HAPI_CLIENT", "").strip()

# M2b: the bridge's addressing error codes (ARCHITECTURE_MULTIBROWSER.md
# "Addressing"). Every one of these arrives with a machine-readable `clients: [...]`
# array, which we render as copy-pastable `--client <ref>` rows (task M2b UX rule:
# print the error-code line + the client rows; exit nonzero as today).
# v0.9.98 F1: tab_paused rides the SAME code line (the extension stamps it on the
# result frame after the user clicked "Take over" in the in-page banner) — but it has
# no clients[] rows, so the print helper just emits the [tab_paused] line.
CLIENT_ERROR_CODES = {"ambiguous_client", "unknown_client", "ambiguous_label",
                      "needs_client", "client_disconnected", "tab_paused"}


def _print_client_rows(clients) -> None:
    rows = [c for c in (clients or []) if isinstance(c, dict)]
    if not rows:
        return
    print("browsers (re-issue with one of these):", file=sys.stderr)
    for c in rows:
        ref = c.get("slug") or c.get("id") or "?"
        state = "connected" if c.get("connected") else "DISCONNECTED"
        label = c.get("label") or ""
        print(f"  --client {ref:<24} {label:<24} {state:<12} id={c.get('id', '')}",
              file=sys.stderr)


def parse_tab_ref(value) -> tuple[int, str | None]:
    """M2b composite tab ref: `--tab 5` (plain) or `<client-ref>/<tabId>` — split on
    the LAST '/', the tab part MUST be an integer (the wire stays tab: integer); the
    front part is the browser selector (slug, exact id, or id-prefix — whatever
    resolve_client accepts). Returns (tab_id, client_selector_or_None)."""
    s = str(value)
    if "/" not in s:
        try:
            return int(s), None
        except ValueError:
            raise HapiError(f"--tab must be a tab id or <client>/<tabId>, got {s!r}")
    sel, _, tab = s.rpartition("/")
    try:
        return int(tab), (sel.strip() or None)
    except ValueError:
        raise HapiError(f"the tab part of a composite --tab ref must be an integer: {s!r} "
                        f"(forms: <slug>/<tabId>, <id>/<tabId>, <idprefix>/<tabId>)")


def split_handle_ref(value) -> tuple[str, str | None]:
    """M2b: async-eval handles also address composite: `<client-ref>/<handle>` (the
    bridge prefix-strips it; ARCHITECTURE_MULTIBROWSER.md "Addressing"). Plain handles
    pass through untouched — they never contain '/'."""
    s = str(value)
    if "/" not in s:
        return s, None
    sel, _, handle = s.rpartition("/")
    return handle, (sel.strip() or None)

# Phase 3 approval gate (v0.9.15): when the extension answers `pending`, we wait for
# the human decision — longer than the op's own timeout, past the SW's 60s auto-reject.
APPROVAL_WAIT_S = 90.0

# ---- payload-scaled op timeouts (long-typing fix) --------------------------
# Human-cadence typing (extension/inputcad.js) costs ~0.10-0.13 s/char at speed 1
# (35-90 ms base + word-boundary bonus), so the old flat 45 s window ALWAYS cut
# legitimate typing past ~400 chars — and the CLI socket was the only deadline:
# the extension kept typing after the client died. Measured live pre-fix: a
# 1000-char type_in died client-side at 46 s with 380 chars typed, 725 chars in
# the field 40 s later (zombie typist). Scale: chars x SEC_PER_CHAR / speed +
# headroom; fast (insertText) ops keep the flat base. On expiry the CLI now
# asks the bridge to CANCEL the op extension-side (op_cancel) and exits with a
# structured {"op_timeout": true, ...} error — never a bare traceback.
DEFAULT_OP_TIMEOUT_S = 45.0
TYPE_OPS = ("type", "type_in", "type_focused", "form_fill")
CADENCE_S_PER_CHAR = 0.15     # covers ~130 ms/char worst-case mean at speed 1
TYPE_HEADROOM_S = 20.0        # focus + clear + readback + CDP round trips
ZERO_SPEED_S_PER_CHAR = 0.03  # speed 0: real key events, zero pauses
MAX_OP_TIMEOUT_S = 1800.0     # 30 min hard ceiling (--timeout can override freely)
CANCEL_WAIT_S = 10.0          # after op_cancel: how long to await the stopped result
# v0.9.106 B5 (deadline math): the old est = n*0.15/speed mis-scaled two ways.
# (a) inputcad.js adds a FIXED 300 ms bonus after . ! ? , ; : (prev char),
#     which grows with punctuation density and vanished in the division;
# (b) per-key CDP dispatch has a floor cost (~30-50 ms/char) that does NOT
#     shrink with --speed — dividing 0.15/speed to 0.0375 at speed 4 promised
#     a deadline below what the wire can physically do.
SENTENCE_END_S = 0.3          # mirrors CADENCE.sentenceEndMs in extension/inputcad.js
PER_KEY_FLOOR_S_PER_CHAR = 0.04   # per-key CDP roundtrip floor (speed-independent)


def _sentence_ends(text: str) -> int:
    """Sentence-end surcharge count: chars in .!?,;: whose PREVIOUS char is a
    word char (mirrors inputcad.js: `if (prev && ".!?,;:".includes(prev))` —
    the bonus rides on the char AFTER the mark; a leading mark has no prev)."""
    n = 0
    prev = ""
    for ch in text:
        if prev and ch in ".!?,;:":
            n += 1
        prev = ch
    return n


def _type_chars(args) -> int:
    """Chars that drive typing time: the op's text, or form_fill's summed field
    texts (the extension caps fields at 25 — mirror that so the estimate is real)."""
    if not isinstance(args, dict):
        return 0
    if isinstance(args.get("text"), str):
        return len(args["text"])
    fields = args.get("fields")
    if isinstance(fields, list):
        return sum(len(str(f.get("text") or "")) for f in fields[:25] if isinstance(f, dict))
    return 0


def op_timeout(op: str, args, base: float = DEFAULT_OP_TIMEOUT_S) -> float:
    """Client deadline for one op, scaled by payload for typing ops.
    Explicit --timeout at the call site overrides this entirely."""
    if op not in TYPE_OPS:
        return base
    n = _type_chars(args)
    if not n:
        return base
    if (args or {}).get("fast"):
        return base  # insertText: no per-key delays to wait for
    speed = (args or {}).get("speed")
    if speed is None:
        speed = (args or {}).get("cadence")
    try:
        speed = 1.0 if speed is None else float(speed)
    except (TypeError, ValueError):
        speed = 1.0
    if speed <= 0:
        est = n * ZERO_SPEED_S_PER_CHAR   # real keys, zero pauses
    else:
        per_char = max(CADENCE_S_PER_CHAR / speed, PER_KEY_FLOOR_S_PER_CHAR)
        text = args.get("text") if isinstance(args.get("text"), str) else ""
        est = n * per_char + _sentence_ends(text) * SENTENCE_END_S
    return min(MAX_OP_TIMEOUT_S, max(base, est + TYPE_HEADROOM_S))


class HapiError(Exception):
    # Carries optional structured fields (needs_user_click, target_selector,
    # activeEl, hasFocus) so a focus failure is machine-readable by the agent.
    def __init__(self, message: str, data: dict | None = None):
        super().__init__(message)
        self.data = data or {}


# M2b: the browser selector resolved by main() (--client > composite ref > HAPI_CLIENT).
# Module-level so paths that call _call without threading it through (batch steps via
# hapi_batch.run_batch, which owns its call_fn signature) inherit it too.
_RUN_CLIENT: str | None = None

# v0.9.98 F1: --no-banner resolved by main(); rode the RUN FRAME (frame["banner"]=False).
# v0.9.112 R4: the frame flag is DEAD — the pill shows no matter what, like the blue group
# border (the user 2026-12-28). The flag still parses (old scripts don't break) but only prints
# a note; the SW treats frame-level banner:false as a no-op too, in depth.
_BANNER_OFF: bool = False

# v0.9.112 R5: the presence cursor is the USER's right. --no-cursor is IGNORED at the
# agent doors unless the OPERATOR sets HAPI_ALLOW_NO_CURSOR=1 in the environment
# (the user's own headless runs + the test suite). Agents cannot hide the cursor.
_ALLOW_NO_CURSOR = os.environ.get("HAPI_ALLOW_NO_CURSOR") == "1"

# v0.9.113: TURBO — fast but FULLY visible: cursor does a quick flick (0.25x anim),
# typing is REAL keystrokes with zero pauses (speed 0). Hides nothing — unlike the
# retired suppress flags agents may use it freely. `batch` runs turbo by default
# (hapi_batch core); single ops opt in with --turbo or the operator env HAPI_TURBO=1.
_TURBO = os.environ.get("HAPI_TURBO") == "1"
TURBO_CURSOR_SPEED = 0.25
TURBO_TYPE_SPEED = 0.0
_TURBO_CURSORS = {"click", "click_xy", "click_and_verify", "dom_click", "drag",
                  "type", "type_in", "type_focused", "form_fill"}
_TURBO_TYPES = {"type", "type_in", "type_focused", "form_fill"}


def _cursor_flag(a: dict):
    """Single CLI-side decision: False only survives with the operator env set."""
    v = a.get("show_cursor", True)
    return True if (v is False and not _ALLOW_NO_CURSOR) else v


async def _send_cancel(ws, rid: str) -> None:
    """Ask the bridge to stop an in-flight op (best effort — the bridge's
    cli-disconnect path covers the case where this socket is already gone)."""
    try:
        await ws.send(json.dumps({"t": "op_cancel", "id": rid}))
    except Exception:
        pass


async def _timeout_cancel(ws, rid: str, op: str, args, timeout: float) -> HapiError:
    """The client deadline hit while the op was still in flight. Never surface a
    bare TimeoutError traceback:
      1) send op_cancel — the extension's typing loops poll it at the SAME
         per-key / per-field boundary as the human Take over pause, so the
         client walking away does not leave a zombie typist behind;
      2) wait briefly for the op's stopped result so the error can honestly
         report how much was applied (typed_so_far);
      3) raise a STRUCTURED error so no caller (hapi_retry.py and friends) can
         treat this as an ordinary transient failure: a blind retry of a typed
         op after a partial application DOUBLE-TYPES. The retry contract rides
         in the payload and the --help text."""
    await _send_cancel(ws, rid)
    typed_so_far = None
    stopped = None
    end = time.monotonic() + CANCEL_WAIT_S
    while time.monotonic() < end:
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout=max(0.2, end - time.monotonic()))
            m = json.loads(raw)
        except Exception:
            break
        if m.get("id") != rid or m.get("t") != "result":
            continue
        stopped = m
        break
    if stopped is not None:
        d = stopped.get("data")
        if isinstance(d, dict) and isinstance(d.get("chars"), int):
            typed_so_far = d["chars"]
    n = _type_chars(args)
    data = {
        "op_timeout": True,
        "op": op,
        "timeout_s": timeout,
        "cancel_requested": True,
        "retry_contract": ("op timed out client-side; CANCEL was requested extension-side but the op "
                           "may have PARTIALLY applied. Do NOT auto-retry the same op (double-typing / "
                           "double-submit): read the current state first (hapi forms / eval the field), "
                           "then send only the remainder."),
    }
    if typed_so_far is not None:
        data["typed_so_far"] = typed_so_far
    if n:
        data["chars_requested"] = n
    if stopped is not None and not stopped.get("ok"):
        data["cancel_error"] = stopped.get("error")
    return HapiError(
        f"op '{op}' exceeded its {timeout:.0f}s deadline — cancelled extension-side "
        f"(may be PARTIALLY applied; do NOT retry blindly)", data)


async def _call(op: str, tab_id: int | None, args: dict, timeout: float = DEFAULT_OP_TIMEOUT_S,
                client: str | None = None) -> dict:
    if not TOKEN:
        raise HapiError("HAPI_TOKEN not set")
    async with websockets.connect(URL, open_timeout=5) as ws:
        await ws.send(json.dumps({"t": "hello", "token": TOKEN, "name": "hapi-cli", "role": "cli"}))
        # server replies with nothing on hello; but if it rejects, close 4401
        # We piggyback on the same socket: server sends a `welcome` frame.
        welcome = await asyncio.wait_for(ws.recv(), timeout=3)
        wmsg = json.loads(welcome)
        if wmsg.get("t") == "error":
            raise HapiError(wmsg.get("error", "rejected"))

        if op == "list":
            await ws.send(json.dumps({"t": "request_list"}))
            raw = await asyncio.wait_for(ws.recv(), timeout=5)
            m = json.loads(raw)
            if m.get("t") != "tabs":
                raise HapiError(f"expected tabs, got {m.get('t')}")
            return m
        if op == "status":
            await ws.send(json.dumps({"t": "status"}))
            raw = await asyncio.wait_for(ws.recv(), timeout=5)
            m = json.loads(raw)
            if m.get("t") != "status":
                raise HapiError(f"expected status, got {m.get('t')}")
            return m
        if op == "reannounce":
            await ws.send(json.dumps({"t": "reannounce"}))
            raw = await asyncio.wait_for(ws.recv(), timeout=5)
            m = json.loads(raw)
            if m.get("t") != "status":
                raise HapiError(f"expected status ack, got {m.get('t')}")
            return m
        if op in ("invite", "clients", "revoke"):
            # v0.9.90 onboarding controls (operator-side; CLI role proves bridge-host access)
            await ws.send(json.dumps({"t": op, **(args or {})}))
            raw = await asyncio.wait_for(ws.recv(), timeout=5)
            m = json.loads(raw)
            if m.get("t") != f"{op}_result":
                raise HapiError(f"expected {op}_result, got {m.get('t')}")
            return m

        import uuid
        rid = uuid.uuid4().hex[:12]
        frame = {"t": "run", "id": rid, "tabId": tab_id, "op": op, "args": args}
        if TASK:
            frame["owner"] = TASK   # v0.9.2: per-tab checkout - bridge enforces one driver per tab; v0.9.98 F1: also feeds the banner's "<who>"
        if _BANNER_OFF:
            # v0.9.112 R4: --no-banner is a NO-OP — the pill always shows, like the blue
            # group border. Nothing rides the frame; the SW ignores banner:false anyway.
            print("note: --no-banner is ignored (v0.9.112): the work pill always shows.", file=sys.stderr)
        sel = client if client is not None else _RUN_CLIENT
        if sel:
            frame["client"] = sel   # M2b: browser selector (id / slug / label / id-prefix)
        await ws.send(json.dumps(frame))
        deadline = time.monotonic() + timeout
        while True:
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=max(1.0, deadline - time.monotonic()))
            except (asyncio.TimeoutError, TimeoutError):
                # Deadline: cancel extension-side + structured error (retry contract).
                raise await _timeout_cancel(ws, rid, op, args, timeout)
            except asyncio.CancelledError:
                # The CALLER (e.g. an MCP harness enforcing its own tool deadline)
                # cancelled this coroutine mid-op. Ask the bridge to stop the op
                # before propagating, so our departure does not leave a zombie
                # typist running in the user's Chrome.
                try:
                    await asyncio.shield(_send_cancel(ws, rid))
                except Exception:
                    pass
                raise
            m = json.loads(raw)
            if m.get("id") != rid:
                continue
            if m.get("t") == "op_cancel_result":
                # Ack of a cancel request (timeout path) — never terminal:
                # the op's own result frame stays authoritative.
                continue
            if m.get("t") == "pending":
                # Phase 3 approval gate (v0.9.15): the op is queued for a human decision
                # in Chrome (popup/panel). Keep waiting — extend past the SW's auto-reject.
                print(f"⏳ awaiting approval: {m.get('op')} on {m.get('origin') or '?'} "
                      f"— approve/reject in the Hapi side panel or popup (auto-rejects after "
                      f"{int(m.get('timeout_ms', 60000) // 1000)}s)", file=sys.stderr, flush=True)
                deadline = time.monotonic() + max(timeout, APPROVAL_WAIT_S)
                continue
            if not m.get("ok"):
                # Preserve structured error fields (needs_user_click etc.) so a
                # focus failure is machine-readable by the agent.
                extra = {k: m[k] for k in ("needs_user_click", "target_selector", "focused", "activeEl", "hasFocus", "tab_paused") if k in m}   # v0.9.63 T4: + focused — distinguishes "focus moved to wrong element" from "focus did not move"; v0.9.98 F1: + tab_paused — the user took the tab over
                # v0.9.106 B1: browser_disconnected must reach the caller STRUCTURED (stdout
                # JSON via the HapiError payload at the bottom of main()): the browser-side
                # typing loop may still be running when the socket blinked. hapi_retry and
                # friends key the NON-retry decision on code+op (partial state — inspect first),
                # exactly like the op_timeout contract.
                if m.get("code") == "browser_disconnected":
                    extra["browser_disconnected"] = True
                    extra["code"] = "browser_disconnected"
                    for _k in ("op", "retry_contract"):
                        if m.get(_k) is not None:
                            extra[_k] = m[_k]
                # M2b addressing UX: when the bridge rejects for a browser-addressing
                # reason, print the machine-readable code line + the clients[] rows as
                # copy-pastable `--client <ref>` commands, and carry code+clients in the
                # structured payload (machine-readable) alongside. Exit stays nonzero.
                _code = m.get("code") or ""
                if _code in CLIENT_ERROR_CODES:
                    print(f"error: [{_code}] {m.get('error', 'unknown error')}",
                          file=sys.stderr, flush=True)
                    _print_client_rows(m.get("clients"))
                    extra["code"] = _code
                    extra["clients"] = m.get("clients") or []
                raise HapiError(m.get("error", "unknown error"), extra or None)
            return m.get("data")


def _print_browsers(status: dict) -> None:
    """M2b `hapi browsers`: one row per bridge-known browser from the status frame's
    ext_clients (id/label/connected/tab_count/gate/idle_s). The status frame carries
    NO slug — slugs are recomputed with the bridge's OWN server.client_slugs so the
    column always matches what resolve_client accepts (label collisions renamed to
    <slug>-<id4>; the __legacy__ slot never gets a slug)."""
    rows = [r for r in (status.get("ext_clients") or []) if isinstance(r, dict)]
    slugs = _browsers_slugs(rows)
    hdr = f"{'slug':<26} {'label':<22} {'connected':<9} {'tabs':>4} {'gate':<6} {'idle_s':>7}  id"
    print(hdr)
    print("-" * len(hdr))
    for r in rows:
        cid = str(r.get("id") or "")
        key = cid or "__legacy__"          # a legacy install's record reports id ""
        slug = slugs.get(key, "") or ("__legacy__" if key == "__legacy__" else "")
        gate = r.get("gate")
        idle = r.get("idle_s")
        print(f"{slug:<26} {str(r.get('label') or ''):<22} "
              f"{str(bool(r.get('connected'))):<9} {int(r.get('tab_count') or 0):>4} "
              f"{('-' if gate is None else str(gate)):<6} "
              f"{('-' if idle is None else str(idle)):>7}  {key}")
    if not rows:
        print("(no browsers known)")


class _SlugRec:
    """Minimal ExtClient shim for server.client_slugs (it only reads .client)."""
    def __init__(self, cid: str, label: str):
        self.client = {"id": cid, "label": label}


def _local_client_slugs(records: dict) -> dict:
    """Fallback mirror of bridge/server.py::client_slugs (canonical) for a standalone
    hapi_cli.py copy that can't import server. tests_m2_cli B10d pins equality on a
    label-collision pair: BOTH sides rename to <slug>-<first4ofid>."""
    import re as _re

    def _slug(label):
        return _re.sub(r"[^a-z0-9]+", "-", str(label or "").strip().lower()).strip("-")
    slugs = {k: ("" if k == "__legacy__" else _slug(r.client.get("label", "")))
             for k, r in records.items()}
    seen: dict[str, list] = {}
    for k, s in slugs.items():
        if s:
            seen.setdefault(s, []).append(k)
    for s, keys in seen.items():
        if len(keys) > 1:
            for k in keys:
                slugs[k] = f"{s}-{str(records[k].client.get('id') or k)[:4]}"
    return slugs


def _browsers_slugs(rows: list) -> dict:
    recs = {}
    for r in rows:
        cid = str(r.get("id") or "")
        recs[cid or "__legacy__"] = _SlugRec(cid, str(r.get("label") or ""))
    try:
        from server import client_slugs      # canonical slug rules (bridge/ is on sys.path)
    except Exception:
        client_slugs = _local_client_slugs
    return client_slugs(recs)


def main() -> int:
    ap = argparse.ArgumentParser(prog="hapi", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    # M2b: `--client <ref>` is accepted BOTH before and after the subcommand: a top-level
    # option plus the same option on every browser-reaching subparser (cp below). The
    # subparser copy uses default=SUPPRESS so an absent post-subcommand flag never
    # clobbers a pre-subcommand value (standard parent-parser option merge).
    ap.add_argument("--client", default=None, metavar="REF",
                    help="browser selector: id / slug / label / unique id-prefix >= 4 "
                         "(see `hapi browsers`); overrides HAPI_CLIENT; a composite "
                         "--tab <slug>/<tabId> names the browser instead")
    sub = ap.add_subparsers(dest="op", required=True)

    sub.add_parser("list", help="list attached tabs")
    sub.add_parser("status", help="bridge + extension status")
    sub.add_parser("reannounce", help="ask extension to re-send its attached tabs (fixes lost attaches)")
    sub.add_parser("browsers", help="M2b: list every browser the bridge knows (slug/label/connected/tabs/gate/idle/id) — the slug column feeds --client")

    # cp: the shared --client parent for every verb that reaches the browser. NOTE:
    # `revoke` deliberately does NOT get it — its own pre-existing required --client
    # (v0.9.90) names the credential/label to REVOKE, a different concept.
    cp = argparse.ArgumentParser(add_help=False)
    cp.add_argument("--client", default=argparse.SUPPRESS, metavar="REF",
                    help="browser selector: id / slug / label / unique id-prefix >= 4")

    def add_common(p):
        # v0.9.113: --turbo / --no-turbo (fast but fully visible; batch defaults ON)
        p.add_argument("--turbo", dest="turbo", action="store_true", default=None,
                       help="v0.9.113: fast but FULLY visible — quick cursor flick + real keystrokes with no pauses; hides nothing (batch does this by default; operator default HAPI_TURBO=1)")
        p.add_argument("--no-turbo", dest="turbo", action="store_false",
                       help="opt out of turbo (or HAPI_TURBO=1) for this call")
        # M2b: --tab accepts a plain tabId OR a composite <client-ref>/<tabId>
        # (split on the LAST '/'); the wire stays tab: integer (parsed in main).
        p.add_argument("--tab", required=True,
                       help="tabId (see `hapi list`) or <client>/<tabId> "
                            "(e.g. work-profile/5 — see `hapi browsers`)")
        # v0.9.98 F1: per-call escape from the in-page "agent at work" banner
        # (rides the run FRAME as banner:false, not op args). Global off: options
        # Connection tab / chrome.storage hapi.banner = "off".
        p.add_argument("--no-banner", dest="no_banner", action="store_true",
                       help="DEPRECATED (v0.9.112): ignored — the in-page work pill always shows, like the blue group border")

    p = sub.add_parser("title_url", parents=[cp]); add_common(p)
    p = sub.add_parser("get_text", parents=[cp]); add_common(p); p.add_argument("--selector"); p.add_argument("--max", type=int, default=20000)
    p = sub.add_parser("html", parents=[cp]); add_common(p); p.add_argument("--selector", required=True); p.add_argument("--max", type=int, default=50000)
    p = sub.add_parser("query", parents=[cp]); add_common(p); p.add_argument("--selector", required=True)
    p = sub.add_parser("click", parents=[cp]); add_common(p); g = p.add_mutually_exclusive_group(required=True); g.add_argument("--selector"); g.add_argument("--xy", help="x,y")
    p.add_argument("--show-cursor", dest="show_cursor", action="store_const", const=True, default=True, help="(default) animate the blue cursor to the click point + pulse (~200ms)")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="animation duration multiplier (4 = slow-mo demo; 1 = normal)")
    p.add_argument("--synthetic", action="store_true", help="v0.9.62: untrusted JS pointer-sequence click instead of trusted CDP input (works when trusted input is wedged — Bug 1, Etsy 2026-10-28)")
    p.add_argument("--probe", default=None, help='v0.9.62: truthy JS expression evaluated after the click; verified:false or probe_error → exit 1 (e.g. "document.querySelector(\'#bulk-bar\').offsetParent !== null")')
    p = sub.add_parser("click_and_verify", parents=[cp]); add_common(p); p.add_argument("--selector", required=True, help="CSS selector to click; reads back activeElement + URL in one round-trip")
    p.add_argument("--wait-ms", type=int, default=250, help="ms to wait before reading back (default 250)")
    p.add_argument("--probe", default=None, help='v0.9.62: truthy JS expression checked after the click; if falsy, auto-retries with a synthetic JS pointer sequence and reports which path worked (via)')
    p.add_argument("--show-cursor", dest="show_cursor", action="store_const", const=True, default=True, help="(default) animate the blue cursor to the click point + pulse")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="animation duration multiplier (4 = slow-mo demo)")
    p = sub.add_parser("drag", parents=[cp], help="v0.9.80: trusted CDP mouse drag — pick up --from, drop on --to, in ONE held debugger session (dnd-kit / sortable grids)")
    add_common(p)
    gf = p.add_mutually_exclusive_group(required=True); gf.add_argument("--from", help="CSS selector of the source element"); gf.add_argument("--from-xy", dest="from_xy", help="x,y source point")
    gt = p.add_mutually_exclusive_group(required=True); gt.add_argument("--to", help="CSS selector of the target element"); gt.add_argument("--to-xy", dest="to_xy", help="x,y target point")
    p.add_argument("--step-delay", dest="step_delay", type=int, default=60, help="ms between pointer-move steps (default 60; dnd-kit needs movement to activate)")
    p.add_argument("--hold-ms", dest="hold_ms", type=int, default=300, help="ms to hold at the target before release so dnd-kit collision detection lands (default 300)")
    p.add_argument("--probe", default=None, help='truthy JS checked after the drop; verified:false or probe_error → exit 1 (e.g. "document.querySelectorAll(\'[aria-roledescription=sortable]\')[0].textContent.includes(\'8946429171\')")')
    p.add_argument("--show-cursor", dest="show_cursor", action="store_const", const=True, default=True, help="(default) animate the blue cursor along the drag")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="cursor animation duration multiplier (4 = slow-mo demo)")
    p = sub.add_parser("type", parents=[cp]); add_common(p); p.add_argument("--selector", required=True); p.add_argument("--text", required=True)
    p.add_argument("--fast", action="store_true", help="v0.9.98: instant insertText (no key events/caret). DEFAULT is now real per-key events — --fast opts back out for bulk fills")
    p.add_argument("--speed", type=float, default=None, help="typing cadence multiplier (0=real keys with zero pauses, 2=twice as fast, 0.5=twice as slow)")
    p.add_argument("--cadence", type=float, default=None, help="alias of --speed")
    p.add_argument("--timeout", type=float, default=None, help="client deadline (s). Default scales with text length (~0.15s/char at speed 1 + headroom). On expiry the op is CANCELLED extension-side and the JSON error carries op_timeout + typed_so_far — do NOT auto-retry (double-typing); read the field, then send the remainder.")
    p = sub.add_parser("type_focused", parents=[cp]); add_common(p); p.add_argument("--text", required=True, help="trusted CDP text into the already-focused field")
    p.add_argument("--fast", action="store_true", help="v0.9.98: instant insertText (no key events). DEFAULT is real per-key events")
    p.add_argument("--speed", type=float, default=None, help="typing cadence multiplier (0=no pauses)")
    p.add_argument("--cadence", type=float, default=None, help="alias of --speed")
    p.add_argument("--timeout", type=float, default=None, help="client deadline (s), scaled by text length by default; on expiry the op is cancelled extension-side (see the retry contract in 'type')")
    p = sub.add_parser("type_in", parents=[cp]); add_common(p); p.add_argument("--selector", required=True); p.add_argument("--text", default="", required=False)
    p.add_argument("--real-keys", dest="real_keys", action="store_true", help="LEGACY no-op: real per-key events are the DEFAULT since v0.9.98 (use --fast for instant insertText)")
    p.add_argument("--fast", action="store_true", help="v0.9.98: instant insertText (no key events/caret). DEFAULT is real per-key events — --fast opts back out for bulk fills")
    p.add_argument("--speed", type=float, default=None, help="typing cadence multiplier (0=real keys with zero pauses, 2=twice as fast, 0.5=twice as slow)")
    p.add_argument("--cadence", type=float, default=None, help="alias of --speed")
    p.add_argument("--timeout", type=float, default=None, help="client deadline (s), scaled by text length by default; on expiry the op is cancelled extension-side (see the retry contract in 'type')")
    p.add_argument("--no-clear", dest="clear", action="store_false", help="append instead of select-all+delete first")
    p.add_argument("--focus-window", dest="focus_window", action="store_true", help="STEALS OS focus: bring the tab's window to front so CDP clicks can move DOM focus (use when the window is unfocused)")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", default=None, help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="animation duration multiplier (4 = slow-mo)")
    p = sub.add_parser("form_fill", parents=[cp]); add_common(p); p.add_argument("--fields", required=True, help='JSON array: [{"selector":"#a","text":"x"},...] (per-field fast/clear supported; fast=true = instant insertText)')
    p.add_argument("--fast", action="store_true", help="v0.9.98: instant insertText for ALL fields (no key events/caret) — the POD bulk-fill escape; DEFAULT is real per-key events")
    p.add_argument("--speed", type=float, default=None, help="typing cadence multiplier for every field (0=real keys with zero pauses)")
    p.add_argument("--cadence", type=float, default=None, help="alias of --speed")
    p.add_argument("--timeout", type=float, default=None, help="client deadline (s); default 120s scaled UP by total field text length (same cancel + retry contract as 'type')")
    p.add_argument("--focus-window", dest="focus_window", action="store_true", help="STEALS OS focus: bring the tab's window to front so CDP clicks can move DOM focus")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", default=None, help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="animation duration multiplier (4 = slow-mo)")
    p = sub.add_parser("dom_click", parents=[cp]); add_common(p); p.add_argument("--selector", help="CSS selector of the button")
    p.add_argument("--label", help="aria-label to match on button/[role=button] if no selector")
    p.add_argument("--text", help="match ANY element by trimmed innerText (deepest wins) — for plain-div buttons like higgsfield GENERATE")
    p.add_argument("--no-cursor", dest="show_cursor", action="store_false", default=None, help="DEPRECATED (v0.9.112): ignored unless operator env HAPI_ALLOW_NO_CURSOR=1")
    p.add_argument("--cursor-speed", dest="cursor_speed", type=float, default=None, help="animation duration multiplier (4 = slow-mo)")
    p = sub.add_parser("press", parents=[cp]); add_common(p); p.add_argument("--key", required=True)
    p.add_argument("--modifiers", default="", help="comma list: alt,ctrl,shift,meta (e.g. --modifiers ctrl for Ctrl+A)")
    p = sub.add_parser("scroll", parents=[cp]); add_common(p); p.add_argument("--dy", type=int, default=800); p.add_argument("--selector")
    p = sub.add_parser("find", parents=[cp]); add_common(p); p.add_argument("--text", required=True); p.add_argument("--limit", type=int, default=5)
    p = sub.add_parser("forms", parents=[cp]); add_common(p)
    p = sub.add_parser("eval", parents=[cp]); add_common(p); p.add_argument("--js", required=True)
    p.add_argument("--async", dest="async_eval", action="store_true", help="v0.9.62: run non-blocking; returns a handle (ev_<tabId>_<name>, or ev_<tabId>_<seq> when unnamed) for eval-status/eval-cancel (script should be an async IIFE returning a promise). v0.9.63+: cancellable loops poll window.__hapi_cancel[__hapi_self] — the wrapper binds __hapi_self lexically to this handle; the global window.__hapi_self exists for back-compat but a concurrent eval can clobber it")
    p.add_argument("--name", default=None, help="v0.9.62: name the async handle (ev_<tabId>_<name>; unnamed runs get ev_<tabId>_<seq>) so long loops can poll window.__hapi_cancel[__hapi_self] — __hapi_self is bound lexically to this handle; the global window.__hapi_self exists for back-compat but a concurrent eval can clobber it")
    p = sub.add_parser("netlog", parents=[cp], help="v0.9.62: persistent per-tab network journal (method/url/status/timing; survives reloads)"); add_common(p)
    p.add_argument("--limit", type=int, default=30, help="max entries to return (default 30)")
    p.add_argument("--since", type=float, default=None, help="only entries from the last N seconds")
    p.add_argument("--type", dest="ntype", default=None, help="comma list of resource types to keep (XHR,Fetch,Document,...)")
    p.add_argument("--disarm", action="store_true", help="stop continuous capture on this tab (release the persistent attach)")
    p = sub.add_parser("focus", parents=[cp], help="v0.9.62: attempt .focus() and report whether activeElement actually moved (dead-input diagnostic)"); add_common(p)
    p.add_argument("--selector", required=True)
    p = sub.add_parser("upload", parents=[cp], help="v0.9.70: set file(s) on a page's <input type=file> via CDP (trusted; no file dialog)"); add_common(p)
    p.add_argument("--selector", required=True, help='CSS selector of the <input type=file> (e.g. "input[type=file]")')
    p.add_argument("--file", action="append", required=True, help="absolute path on the PAGE's machine (C:\\... on Windows); repeatable, at least one")
    p = sub.add_parser("eval-status", parents=[cp], help="v0.9.62: status/result of an async eval handle")
    p.add_argument("--handle", required=True, help="handle from `hapi eval --async` (M2b: a <client>/<handle> composite names the browser; --client also works)")
    p = sub.add_parser("eval-cancel", parents=[cp], help="v0.9.62: cancel a running async eval (sets window.__hapi_cancel[handle], kills the pending CDP call)")
    p.add_argument("--handle", required=True, help="handle from `hapi eval --async` (M2b: a <client>/<handle> composite names the browser; --client also works)")
    p = sub.add_parser("wait_for", parents=[cp]); add_common(p); p.add_argument("--selector", required=True)
    p.add_argument("--timeout-ms", type=int, default=10000, help="max wait (default 10s)")
    p.add_argument("--gone", action="store_true", help="wait until the selector DISAPPEARS")
    p = sub.add_parser("autocomplete_check", parents=[cp]); add_common(p); p.add_argument("--limit", type=int, default=8, help="max suggestions to return")
    p = sub.add_parser("logs", parents=[cp]); add_common(p); p.add_argument("--limit", type=int, default=30)
    p.add_argument("--clear", action="store_true", help="empty the buffers after reading")
    p = sub.add_parser("capture", parents=[cp]); add_common(p); p.add_argument("--out", default="/tmp/hapi_capture.jpg", help="save image here (default .jpg)"); p.add_argument("--full", action="store_true", help="full page (slower, larger); default is viewport only")
    p = sub.add_parser("navigate", parents=[cp]); add_common(p); p.add_argument("--url", required=True)
    p = sub.add_parser("open", parents=[cp], help="v0.9.13: open a NEW tab in Chrome (agent-owned; auto-attached + grouped)")
    p.add_argument("--url", required=True, help="http(s) url to load")
    p.add_argument("--agent", default=None, help="file the new tab under this agent's group (default: bridge default agent)")
    p.add_argument("--no-banner", dest="no_banner", action="store_true", help="v0.9.98: do not show the in-page banner in the new tab (same rule as --no-banner elsewhere)")
    p = sub.add_parser("notify", parents=[cp]); p.add_argument("--title", default="Hapi Agent")
    p.add_argument("--message", required=True, help="toast body (max 300 chars)")
    p.add_argument("--type", choices=["info", "warning", "error"], default="info")
    sub.add_parser("groups", parents=[cp], help="extension-side tab-group state for attached tabs + recent ext log (diagnostic)")
    p = sub.add_parser("invite", help="v0.9.90: one-time pairing CODE for a new browser — the user types it into the extension's Connection page instead of pasting the shared token")
    p.add_argument("--label", default="", help="name the browser (e.g. 'Work profile') so it can be identified/revoked later")
    p.add_argument("--minutes", type=int, default=10, help="code lifetime (default 10)")
    sub.add_parser("clients", help="v0.9.90: list paired browsers (labels, ids, last seen; credentials masked)")
    p = sub.add_parser("revoke", help="v0.9.90: cut a paired browser off the bridge (by label or credential)")
    p.add_argument("--client", required=True, help="browser label (case-insensitive) or credential")
    p = sub.add_parser("release", parents=[cp], help="v0.9.2: release a tab's checkout lease so another task can drive it")
    add_common(p)
    p = sub.add_parser("stop", help="v0.9.10: stop a running chat turn (escape hatch when Chrome sockets are stalled)")
    p.add_argument("--session", default="", help="task name; omit to stop the single running turn")
    sub.add_parser("mcp-serve", help="v0.9.85: run as an MCP stdio server for any MCP-capable agent (Codex/Claude/Gemini/Cline/Goose/Cursor)")
    p = sub.add_parser("batch", help="v0.9.87: run MANY ops in ONE call (one model turn instead of N) — steps=[{op,tab,args,stop_on_error}]")
    p.add_argument("--steps", help='JSON array (or {"steps":[...]}) of {"op":"find","tab":123,"args":{"text":"Export"}}')
    p.add_argument("--file", help="read the same JSON from a file (or use - for stdin via --file -)")
    p.add_argument("--quiet", action="store_true", help="per-step ok/error only, no payloads")
    p.add_argument("--continue-on-error", dest="stop_on_error", action="store_false", default=True,
                   help="keep going after a failed step (default: stop at the first failure)")

    args = ap.parse_args()
    a = vars(args)
    # ---- M2b browser selector -----------------------------------------------------
    # Precedence: --client (either position) > composite --tab <slug>/<tabId> >
    # HAPI_CLIENT env > none (the bridge decides per its own rules). `revoke` keeps
    # its pre-existing v0.9.90 --client (the credential/label to REVOKE) — it is not
    # an addressing selector and never reaches a run frame.
    global _RUN_CLIENT
    flag_client = a.get("client") if args.op != "revoke" else None
    # v0.9.98 F1: --no-banner → run frame carries banner:false (reset every main() call so
    # a prior --no-banner can never leak into the next verb, in-process or via batch).
    global _BANNER_OFF
    _BANNER_OFF = bool(a.get("no_banner"))
    tab_id = None
    tab_client = None
    if a.get("tab") is not None:
        try:
            tab_id, tab_client = parse_tab_ref(a["tab"])
        except HapiError as e:
            ap.error(str(e))   # same usage-error exit (2) as any other invalid flag
    client_sel = flag_client or tab_client or CLIENT_ENV or None
    _RUN_CLIENT = client_sel   # run frames pick this up even where _call isn't patched
    # -----------------------------------------------------------------------------
    if args.op == "mcp-serve":
        # v0.9.85: hand the process to the MCP stdio server (reads stdin; no JSON print below).
        import hapi_mcp
        return hapi_mcp.main()
    if args.op == "batch":
        # v0.9.87: one call, N relay ops, sequential — same builders the MCP tools use, so a
        # batch step can never drift from what `hapi <op>` sends. A step whose probe reports
        # verified:false counts as a failure (same contract as that op exiting 1).
        import hapi_batch
        try:
            steps = hapi_batch.parse_steps(a.get("steps"), None if a.get("file") in (None, "-") else a.get("file"))
        except (ValueError, json.JSONDecodeError, OSError) as e:
            print(f"error: {e}\n{hapi_batch.usage()}", file=sys.stderr, flush=True)
            return 2
        if a.get("file") == "-":
            steps = hapi_batch.parse_steps(sys.stdin.read())
        if not steps:
            print("error: no steps\n" + hapi_batch.usage(), file=sys.stderr, flush=True)
            return 2
        summary = asyncio.run(hapi_batch.run_batch(steps, _call,
                                                  stop_on_error=a["stop_on_error"], quiet=a["quiet"]))
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0 if summary["all_ok"] else 1
    if args.op == "browsers":
        # M2b fleet view: a table, not an assertion — exit 0 even with zero browsers.
        payload = asyncio.run(_call("status", None, {}))
        _print_browsers(payload if isinstance(payload, dict) else {})
        return 0
    if args.op in ("list", "status", "reannounce"):
        payload = asyncio.run(_call(args.op, None, {}))
    elif args.op == "invite":
        # v0.9.90: print a short code for the user to type into the extension (Connection page).
        payload = asyncio.run(_call("invite", None, {"label": a.get("label"), "minutes": a.get("minutes")}))
        print(f"Pairing code: {payload['code']}   valid {payload['minutes']} min, single use")
        if payload.get("label"):
            print(f"For browser:  {payload['label']}")
        print("In Chrome: Hapi options -> Connection -> Pair with a bridge, and paste this code.")
        return 0
    elif args.op == "clients":
        payload = asyncio.run(_call("clients", None, {}))
    elif args.op == "revoke":
        payload = asyncio.run(_call("revoke", None, {"client": a.get("client")}))
    elif args.op == "notify":
        # Extension-level op: no tab needed. The extension fires a Chrome toast.
        payload = asyncio.run(_call("notify", None, {
            "title": a.get("title"), "message": a.get("message"), "type": a.get("type")}))
    elif args.op == "groups":
        # Extension-level diagnostic: group state + SW log (bridge `status` can't see these).
        payload = asyncio.run(_call("group_state", None, {}))
    elif args.op in ("eval-status", "eval-cancel"):
        # v0.9.62 extension-level ops: the handle carries its own tabId — no --tab needed.
        # M2b: a `<client>/<handle>` composite names the browser (the CLI sends the bare
        # handle + the client field; the server routes on the ref). --client also works.
        _h, _hc = split_handle_ref(a.get("handle"))
        payload = asyncio.run(_call("eval_status" if args.op == "eval-status" else "eval_cancel", None,
                                    {"handle": _h},
                                    client=flag_client or _hc or CLIENT_ENV or None))
    elif args.op == "netlog":
        # v0.9.62: persistent network journal — reading auto-arms continuous capture on the tab.
        na = {}
        if not a.get("disarm"):
            na["limit"] = a.get("limit") or 30
            if a.get("since") is not None:
                na["since"] = a.get("since")
            if a.get("ntype"):
                na["type"] = a.get("ntype")
        else:
            na["disarm"] = True
        payload = asyncio.run(_call("netlog", tab_id, na))
    elif args.op == "open":
        # v0.9.13 extension-level op: the agent opens its OWN tab in Chrome — created in the
        # last-focused window, auto-attached + grouped so it's immediately drivable.
        oa = {"url": a.get("url")}
        if a.get("agent"):
            oa["agent"] = a.get("agent")   # v0.9.60: explicit self-ID (bridge validates against loaded backends)
        payload = asyncio.run(_call("open_tab", None, oa, timeout=60.0))
    elif args.op == "release":
        # v0.9.2 bridge-local op: clears the tab's checkout lease (no ext round-trip).
        payload = asyncio.run(_call("release_tab", tab_id, {}))
    elif args.op == "upload":
        # v0.9.70 tab-scoped CDP op: files must be absolute paths on the PAGE's
        # machine (C:\... on Windows) — the extension's debugger reads them there.
        # --file is action=append, so a["file"] is already a list (argparse enforces >= 1).
        payload = asyncio.run(_call("upload_file", tab_id,
                                    {"selector": a["selector"], "files": a["file"]}, timeout=60.0))
    elif args.op == "stop":
        # v0.9.10 bridge-local op: kills a running chat turn without any Chrome involvement.
        payload = asyncio.run(_call("chat_stop_cli", None, {"session": a.get("session") or ""}))
    elif args.op == "capture":
        # JPEG viewport by default (much smaller than a full-page PNG, so it
        # streams back before the SW socket can be reaped on older Chrome).
        cap_args = {"full": bool(a.get("full")), "format": "jpeg", "quality": 82}
        payload = asyncio.run(_call("capture", tab_id, cap_args, timeout=120.0))
        import base64
        data_url = payload.get("image", "")
        b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
        mime = data_url.split(";", 1)[0] or "data:image/jpeg"
        out = a.get("out") or "/tmp/hapi_capture.jpg"
        Path(out).write_bytes(base64.b64decode(b64))
        print(json.dumps({"saved": out, "mime": mime, "bytes": Path(out).stat().st_size}))
    else:
        if tab_id is None:
            ap.error("--tab is required")
        op = args.op
        # v0.9.113: turbo decision — --turbo > --no-turbo > operator env HAPI_TURBO.
        _tb = a.get("turbo")
        turbo = _TURBO if _tb is None else bool(_tb)
        if op == "click" and a.get("xy"):
            x, y = (int(round(float(v))) for v in a["xy"].split(","))
            xy_args = {"x": x, "y": y,
                       "show_cursor": _cursor_flag(a),   # v0.9.112 R5: on by default; --no-cursor only honored with operator env HAPI_ALLOW_NO_CURSOR=1
                       "cursor_speed": a.get("cursor_speed") or (TURBO_CURSOR_SPEED if turbo else 1.0)}   # v0.9.113: turbo = flick, never off
            if a.get("synthetic"): xy_args["synthetic"] = True      # v0.9.62: untrusted JS pointer sequence at x,y
            if a.get("probe"): xy_args["probe"] = a.get("probe")    # v0.9.62: post-click state probe
            payload = asyncio.run(_call("click_xy", tab_id, xy_args))
            op = "click_xy"
        elif op == "form_fill":
            try:
                fields = json.loads(a["fields"])
            except json.JSONDecodeError as e:
                raise HapiError(f"--fields is not valid JSON: {e}")
            if not isinstance(fields, list):
                raise HapiError("--fields must be a JSON array of {selector, text} objects")
            ff_args = {"fields": fields}
            if a.get("fast"):
                ff_args["fast"] = True   # v0.9.98: op-level fast = all fields insertText (POD bulk escape)
            _sp = a.get("speed")
            if _sp is None and turbo:
                _sp = TURBO_TYPE_SPEED   # v0.9.113: turbo = real keystrokes, zero pauses (still typed_via=real-keys)
            if _sp is not None:
                ff_args["speed"] = _sp   # 0 is meaningful (real keys, zero pauses) — send it
            if a.get("cadence") is not None:
                ff_args["cadence"] = a["cadence"]   # --cadence alias forwarded verbatim (extension reads speed; cadence kept for the wire contract)
            if a.get("focus_window"):
                ff_args["focus_window"] = True
            ff_args["show_cursor"] = _cursor_flag(a)   # v0.9.112 R5: enforced at the door (was: only when explicitly passed)
            _cs = a.get("cursor_speed")
            if _cs is None and turbo:
                _cs = TURBO_CURSOR_SPEED
            if _cs is not None:
                ff_args["cursor_speed"] = _cs
            payload = asyncio.run(_call("form_fill", tab_id, ff_args,
                                        timeout=a.get("timeout") or op_timeout("form_fill", ff_args, base=120.0)))
        elif op == "eval" and a.get("async_eval"):
            # v0.9.62: non-blocking long-running script — SW returns a handle immediately;
            # the result lands under it (poll with `hapi eval-status --handle <h>`).
            ea = {"js": a["js"], "async": True}
            if a.get("name"):
                ea["name"] = a["name"]
            payload = asyncio.run(_call("eval", tab_id, ea))
        elif op == "drag":
            # v0.9.80: build clean from/to args (xy strings → {x,y}); gesture steps are derived
            # in-page by the op, so no --steps to send. verified:false → exit 1 (handled below).
            da = {"show_cursor": _cursor_flag(a), "cursor_speed": a.get("cursor_speed") or (TURBO_CURSOR_SPEED if turbo else 1.0),
                  "step_delay": 60 if a.get("step_delay") is None else a["step_delay"],
                  "hold_ms": 300 if a.get("hold_ms") is None else a["hold_ms"]}
            if a.get("from"): da["from_selector"] = a["from"]
            if a.get("from_xy"):
                _fx, _fy = (int(round(float(v))) for v in a["from_xy"].split(",")); da["from_xy"] = {"x": _fx, "y": _fy}
            if a.get("to"): da["to_selector"] = a["to"]
            if a.get("to_xy"):
                _tx, _ty = (int(round(float(v))) for v in a["to_xy"].split(",")); da["to_xy"] = {"x": _tx, "y": _ty}
            if a.get("probe"): da["probe"] = a["probe"]
            payload = asyncio.run(_call("drag", tab_id, da, timeout=120.0))
            op = "drag"
        else:
            _ga = {k: v for k, v in a.items()
                   if k not in ("op", "tab", "xy", "client", "no_banner", "timeout", "turbo")   # v0.9.98 F1: no_banner rides the FRAME (banner:false), never op args; --timeout is client-side only (op args byte-clean)
                   and v is not None
                   and not (k == "fast" and v is False)   # v0.9.98: unset --fast (store_true False) stays off the wire; extension default IS real keys
                   and not (k == "real_keys" and v is False)}   # legacy flag: only a True rides (harmless no-op)
            if "show_cursor" in _ga:
                _ga["show_cursor"] = _cursor_flag(_ga)   # v0.9.112 R5: type/type_in/type_focused/dom_click/press — enforced at the door too
            if turbo:   # v0.9.113: selector-click/type/etc. paths — flick + zero-pause real keys, visibility untouched
                if op in _TURBO_CURSORS and _ga.get("cursor_speed") is None:
                    _ga["cursor_speed"] = TURBO_CURSOR_SPEED
                if op in _TURBO_TYPES and _ga.get("speed") is None:
                    _ga["speed"] = TURBO_TYPE_SPEED
            # Long-typing fix: typing ops get a payload-scaled deadline (see op_timeout);
            # every other op keeps the flat 45 s. --timeout overrides either.
            payload = asyncio.run(_call(op, tab_id, _ga,
                                        timeout=a.get("timeout") or op_timeout(op, _ga)))
    # v0.9.62 Bug 2: `open` prints tab_id on its own line so automation doesn't need a second status call.
    # v0.9.63 T3 Bug 4: the JSON payload carries tab_id too (append-only key), so a JSON-only consumer
    # needs no parsing trick; the standalone tab_id= line above stays byte-for-byte and in place.
    if args.op == "open" and isinstance(payload, dict) and payload.get("tabId") is not None:
        print(f"tab_id={payload['tabId']}", flush=True)
        payload["tab_id"] = payload["tabId"]
    rc = 0
    # v0.9.62 Bug 1: post-click probe failed → fail fast instead of assuming success.
    if isinstance(payload, dict) and ("verified" in payload or "probe_error" in payload):
        if not payload.get("verified") or payload.get("probe_error"):
            # v0.9.63 T3 Bug 3: evalProbe returns {verified,value,...} — `value` is the primary key;
            # probe_value/probe_error kept as legacy fallbacks. via+verified show which path was tried.
            print(f"⚠️  click NOT verified (via={payload.get('via')}, verified={payload.get('verified')}, value={payload.get('value', payload.get('probe_value', payload.get('probe_error')))}) — page may be input-wedged; try --synthetic", file=sys.stderr, flush=True)
            rc = 1
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    try:
        sys.exit(main())
    except HapiError as e:
        # If the error carries structured fields (e.g. needs_user_click), emit a
        # machine-readable JSON object on stdout so the agent can act on it;
        # otherwise fall back to a plain stderr line.
        if getattr(e, "data", None):
            print(json.dumps({"ok": False, "error": str(e), **e.data}, ensure_ascii=False))
        else:
            print(f"error: {e}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
