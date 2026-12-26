# Design: multiple Chrome browsers connected to one Hapi bridge at the same time

The core change: the bridge's one extension slot becomes a table of per-browser records, keyed by each install's `client_id`. Every op, registry entry, ghost-tab prune, approval prompt and chat reply is scoped to one record. Existing single-browser users see no change: they type no new flags, the wire frames are the same, and the old `status` keys stay.

I read all of this at HEAD `5f16e93`: `bridge/server.py` (about 1,450 of its 1,904 lines), the transport parts of `hapi_cli.py`, `hapi_mcp.py` and `hapi_batch.py`, the connection and dispatch code in `extension/background.js`, the `panel.js` control socket, and the headers and harnesses of `tests_multi_ext.py`, `tests_stale_tabs.py`, `tests_multicli.py` and `tests_chat_relay.py`. I changed no files.

## Current-state inventory

### Socket management
- **One extension slot.** `server.py:Bridge.__init__` sets `self.ext_ws = None`, `self.ext_client = {"id","label"}`, `self.ext_refused = None`, plus one copy of `ext_name`, `ext_mode`, `ext_last_seen`, `gate_state` and `tab_mode`.
- **Refusal (`server.py:Bridge.handler`, extension branch).** When `cid and prev.id and cid != prev.id`, the bridge closes with `4402`. The reason is truncated by hand with `why.encode("utf-8")[:123]`, written inline at that one site. A matching `client_id` closes the old socket with `4000` and takes the slot.
  - A hello with **no** `client_id` falls through to the replace path, so a pre-0.9.89 extension still evicts a modern one today.
- **Credential binding.** `4405` fires when a per-browser credential's enrolled id differs from the hello's `client_id`. `4401` means a bad token. `4403` and `4404` come from pairing (`_handle_pair`).
- **Every extension hello clears all in-flight bookkeeping**: `self.cli_pending.clear()` and `self.cli_ws_by_rid.clear()`, inside `Bridge.handler`.
- **Late results can be misrouted today.** The extension's `swSend` (`background.js`) queues frames in `swQueue` while the socket is down. `ws.onopen` flushes that queue after sending `hello`. A result produced across a reconnect therefore reaches the bridge after its rid was cleared. `_dispatch` then sends it to the fallback `self.cli_ws`, which is the most recently registered CLI, not the one that asked. This is real in single-browser use today.
- **Only the current socket counts as the extension.** `_dispatch` computes `is_ext = ws is self.ext_ws or ws is self.panel_ws`. Frames from any other extension socket fall into the CLI branch.

### Tab registry and ghost-tab reconcile
- `self.tabs: dict[int, Tab]` holds `Tab(tab_id, title, url, origin, attached_at, agent)`.
- `list_tabs()` sorts by `attached_at` and marks entries `active` using one global `self.active_tab`.
- The v0.9.88 reconcile state is all single-instance: `_reconcile_gen`, `_reconcile_floor`, `_reconcile_cands`, `_last_attach_at`, `_announce_done` and `_reconcile_task`.
  - `_reconcile_tabs(gen, floor, cands)` aborts when the generation changes or `ext_ws is None`.
  - It drops `ghosts` and their leases, and always logs a `tab_reconcile` event.
- The 30-minute TTL prune at each extension hello prunes **every** tab, not just that browser's.
- The Oct-27 rule, "never clear `self.tabs` on disconnect", is in the `finally` block of `handler`.

### Op dispatch (`_dispatch`, `t == "run"`)
Checks run in this order:
1. `chat_stop_cli`, which is handled locally.
2. Extension connected, then the 45-second stale guard on `ext_last_seen`.
3. `EXT_LEVEL_OPS = {"notify","group_state","open_tab","eval_status","eval_cancel"}` skip the attached-tab check.
4. `release_tab`, then `_tab_lease_check(tab_id, owner)`.
5. Agent isolation by `self.tab_mode`.
6. Record `cli_pending[rid]` and `cli_ws_by_rid[rid]`, stamp `open_tab` with `op_agent`, and send with `self.ext_ws.send(fwd)`.

Leases are `self.tab_leases: dict[int, {owner,last_op}]` (`_tab_lease_check`, `_release_tab_lease`, `_release_task_leases`).

### Approval gate, tab mode and holds
- **The approval gate is enforced inside the extension, not the bridge.**
  - `background.js:gateIntercept` and `gate.js` decide, using per-profile `chrome.storage.local` `hapi.gate`.
  - The bridge only mirrors the result in `self.gate_state` from the `gate_state` frame.
  - The `pending` frame from the extension is passed to the CLI by rid.
- **Tab mode is global but set by each extension.** Every extension hello's `tab_mode`, and each `tab_mode_set` frame, overwrites `self.tab_mode`. The `TAB_MODE` env var pins it.
- **Holds** (`holds.js`) are purely per-tab inside the extension. The bridge is not involved.

### Chat relay and panel
- `_ext_send(frame)` always sends to the current `self.ext_ws`. That is how a turn survives a service-worker reconnect.
- `pending_done` is a single stash.
- `_run_chat_turn` ignores its `ws` argument for output.
- The `[Panel context: …]` line uses `self.active_tab`.
- **Single panel slot.** `panel_ws` replaces the previous panel with `4000` unconditionally.
  - `panel.js:ctlConnect` sends `{t:"hello", role:"panel", token, name}` with **no client_id**, and `ctlRetry` backs off up to 15 s.
- `chat_default_set` and `task_cwd_set` replies go out through `_ext_send`.
- `touch_task` and `TASKS_FILE` are global and not tied to any browser.
- `turns.py:686` injects `HAPI_TASK=name` into each turn's environment. The CLI stamps it as `owner` (`hapi_cli.py:TASK`).

### Identity and credentials
- `background.js:ensureClientId` creates a 12-hex id in `chrome.storage.local`. The label defaults to `"<platform> <id[:4]>"` (max 40 chars). Every hello carries both.
- `TokenStore` keys entries by HMAC verifier. `check()` returns `{"kind":"setup"}` or `{"kind":"client",label,id}`.
- `revoke()` only edits the store. **It does not close a live socket.**

### CLI, MCP and batch
- `hapi_cli.py:_call(op, tab_id, args)` opens one socket per call and sends `{"t":"run", id, tabId, op, args, owner?}`.
  - `add_common` declares `--tab type=int`.
  - Errors keep only the extra fields `needs_user_click`, `target_selector`, `focused`, `activeEl` and `hasFocus`.
- `hapi_mcp.py:_TAB = {"type":"integer"}`.
- **Existing bug found while reading.** `_tab_req(extra, req_extra=("tab",))` returns `"required": list(req_extra) + ["tab"]`, which gives `["tab","tab"]` for every tool that uses the default. That is why this session's MCP client excluded 12 hapi tools (`hapi_get_text`, `hapi_click`, …) with "required must NOT have duplicate items".
- `hapi_batch.run_batch` steps are `{op, tab?, args?}`.

### Stale-socket keepalive
`_ext_keepalive` checks one `ext_ws` and one `panel_ws` every 15 s. It closes silent sockets with `4503`.

### Tests
- `tests_multi_ext.py`, `tests_stale_tabs.py`, `tests_chat_relay.py` and `tests_pairing.py` are FakeWS in-process harnesses. They read `br.ext_ws`, `br.ext_client` and `br.tabs` directly, and `tests_chat_relay.py` **assigns** `bridge.ext_ws = DeadWS(...)`.
- `tests_multicli.py` is a **live** test (spawns real `hapi_cli.py` processes), not FakeWS.
- `tests_multi_ext.py` T1 asserts the v0.9.89 `4402` refusal of a second browser.

### Hard-constraint checks
1. **Dependencies.** `server.py` imports only the standard library, plus `websockets` and the local `turns` and `opencode_turn_runner`. `turns.py` imports `yaml` lazily (line 303).
   - **Correction to the brief:** `websockets` is not vendored. It is pip-installed (`requirements.txt: websockets>=12.0`; version 15.0.1 resolves from a venv), and so is PyYAML.
   - This design adds no imports.
2. **Service-worker eviction.** Everything below keys state by the stable `client_id` (which survives eviction), never by socket. Recovery is always re-hello plus re-announce.
3. **CLI stays first-class.** Every capability has a CLI form (`--client`, tab refs, `hapi browsers`) before or alongside MCP.
4. **Additive wire changes only.** All new fields are optional and ignored by old peers. New close codes only go to new failure classes (see the wire section).
5. **Pairing model unchanged.** The design reuses `TokenStore`, `4405` and the pairing frames as they are.
6. **N=1 fast path.** With one browser, resolution is a single `len()` check and the forwarded frames are byte-identical (see the test plan).
7. **Close reasons.** One helper `_close(ws, code, why)` does the 123-byte truncation for every refusal, replacing the single inline site.
8. **Reconcile.** The body of `_reconcile_tabs` stays line-for-line. Only its state moves onto a per-browser object. The Oct-27 "no clear on disconnect" rule is kept by letting browser records outlive their sockets.

## Design

### 1. Data model

```python
@dataclass
class ExtClient:                       # one per browser install; OUTLIVES its socket (Oct-27 rule)
    key: str                           # client_id, or "_legacy" for pre-0.9.89 hellos
    label: str = ""
    slug: str = ""                     # addressing handle, see §3
    credential: str = ""               # TokenStore label when kind == "client"
    ws: object | None = None           # current socket (None = disconnected, registry retained)
    panel_ws: object | None = None     # this browser's side-panel direct channel (§7)
    panel_last_seen: float | None = None
    name: str = ""; mode: str = "unknown"; tab_mode: str = "isolated"
    gate_state: dict | None = None
    last_seen: float | None = None; connected_at: float = 0.0; disconnected_at: float | None = None
    replaces: list[float] = field(default_factory=list)      # reconnect-storm telemetry
    tabs: dict[int, Tab] = field(default_factory=dict)       # Chrome tab ids are per-browser
    active_tab: dict | None = None
    pending_done: dict | None = None
    # v0.9.88 reconcile state, moved here verbatim:
    reconcile_gen: int = 0; reconcile_floor: float = 0.0
    reconcile_cands: set = field(default_factory=set)
    last_attach_at: float = 0.0; announce_done: bool = False
    reconcile_task: asyncio.Task | None = None
```

Bridge state:
- `self.ext: dict[str, ExtClient]`, keyed by browser.
- `self._ext_by_ws: dict[ws, ExtClient]`, so `is_ext` and the sender lookup are O(1).
- `self.rid_client: dict[rid, key]`, alongside the existing `cli_pending` and `cli_ws_by_rid`.
- `self.task_client: dict[task_name, key]`, explained in §7.
- `tab_leases` is re-keyed to `(key, tab_id)`.

**Why per-browser dicts rather than one flat `{(cid, tabId): Tab}`:** the reconcile, the 30-minute TTL and the clean-up of dead records are all per-browser. With per-browser dicts, one browser's reconnects cannot even see another browser's tabs, so the protection is structural, not a filter someone could forget.

**Compatibility properties** keep the existing tests and code paths working unchanged:
- `Bridge.ext_ws` and `Bridge.ext_client` return the **primary** browser's values.
- The `ext_ws` setter installs a socket on the primary record, because `tests_chat_relay.py` assigns it.
- `Bridge.tabs` returns the primary record's live dict.
- "Primary" means the only record when N≤1; otherwise the most recently active connected browser.

### 2. Socket management (`handler`, extension branch)

```
key = cid or "_legacy"
rec = self.ext.get(key)
if rec and rec.ws not in (None, ws):          # SAME install → SW restart path (unchanged semantics)
    close(rec.ws, 4000, "replaced by newer extension")
elif not rec or rec.ws is None:               # NEW concurrent install
    live = [c for c in self.ext.values() if c.ws is not None]
    if len(live) >= self.max_browsers:        # HAPI_MAX_BROWSERS
        if self.max_browsers == 1:  why = f"another browser is connected ({holder}) - disconnect it, or use another bridge port"
        else:                       why = f"browser limit reached ({len(live)} connected) - raise HAPI_MAX_BROWSERS"
        record refusal on rec/key; _close(ws, 4402, why); return
rec = self.ext.setdefault(key, ExtClient(key)); rec.ws = ws; self._ext_by_ws[ws] = rec
... identical per-record body: label/credential, tab_mode, 30-min TTL over rec.tabs ONLY,
    reconcile arm on rec, per-record pending_done replay
```

- **Same `client_id`** still replaces its own socket. That is the service-worker restart path, and its behaviour is unchanged.
- **Different `client_id`s** coexist up to `HAPI_MAX_BROWSERS`.
  - In M1 the default is 1, which reproduces v0.9.89 exactly, including the old reason text.
  - M4 raises the default to 4 after the live proof.
  - `4402` keeps its meaning ("the bridge won't take you now"), so v0.9.89+ extensions already handle it: they show "busy" and retry every 30 s.
- **Legacy hellos (no `client_id`)** get their own `_legacy` slot with today's replace-the-older semantics. A legacy extension no longer evicts a modern one; they coexist. This is a deliberate small fix.
- **Disconnect** clears `rec.ws`, `rec.last_seen` and `_ext_by_ws[ws]`, and keeps `rec.tabs`.
- **Garbage collection of dead records.** When there are 2 or more records, the keepalive loop removes a record that has been disconnected for more than 30 minutes, along with its tabs and leases. This matches what the TTL would have done at its next hello. With N=1 no garbage collection runs, so behaviour is exactly as today.
- **Revoke.** Revoking a browser now also closes its live socket with `4401` "credential revoked". This fixes a gap: today revoke does not disconnect anything. It belongs in M2, since an operator with N browsers expects revoke to actually remove one.

### 3. Addressing: what users and agents type

**Browser selector.** Any of these, matched case-insensitively:
- the full `client_id`
- a `client_id` prefix of 4 or more characters, if unique
- the exact label
- the **slug**: the label lowercased with non-`[a-z0-9]` characters replaced by `-`, if unique among known records; otherwise it falls back to `id[:6]`

**Tab references.**

| Form | Example | Meaning |
|---|---|---|
| bare int | `--tab 5` | unique tab id across all known browsers (see resolution rules) |
| composite ref | `--tab work/5` | the CLI splits on the **last** `/`, so labels containing `/` still work → `{tabId:5, client:"work"}` |
| flag | `--client home --tab 5` | same as `home/5` |
| env | `HAPI_CLIENT=home` | default browser for this process, the same pattern as `HAPI_TASK` |

- The wire `tabId` **stays an integer**. The CLI parses refs and sends a separate `client` field. An old bridge receiving `client` ignores it, so a bare-int op behaves exactly as before.
- If both a composite ref and `--client` are given and disagree, the CLI exits 2 before sending anything.

**Resolution in the bridge, in order:**
1. `msg.client` is set: resolve it, or fail with `unknown_client`.
2. An attached-tab op with no client: search every record's `tabs` for `tabId`.
   - Exactly one match → use it.
   - Two or more → `ambiguous_tab`.
   - None → today's "not attached" error.
3. An extension-level op (`open_tab`, `notify`, `group_state`) with no client:
   - exactly one browser connected → use it (zero config);
   - else `owner` (`HAPI_TASK`) is in `task_client` → that task's browser;
   - `notify` only: else the browser the user last chatted from;
   - else `needs_client`.
4. `eval_status` and `eval_cancel`: the bridge remembers `eval_handles[handle] = key` when an `eval --async` result carries `data.handle`. If the handle is unknown or ambiguous across browsers, it fails with `needs_client`.
5. Strict mode (optional): `HAPI_TAB_ADDRESSING=strict` makes bare ints with 2+ known records fail with `needs_client`, even when unique. Off by default.

**Error shape.** All additive. Old CLIs print only `error`, which is self-explanatory on its own.

```json
{"t":"result","id":"a1b2c3","ok":false,"code":"needs_client",
 "error":"2 browsers are connected - say which one: --client work | --client home (or a tab ref like work/5)",
 "clients":[{"id":"9f3a1c22e0b1","slug":"work","label":"Work profile","connected":true},
            {"id":"41d07a9e55c3","slug":"home","label":"Home","connected":true}]}

{"t":"result","id":"a1b2c3","ok":false,"code":"ambiguous_tab",
 "error":"tab 5 exists in 2 browsers - use work/5 or home/5","candidates":["work/5","home/5"]}
```

**What a single-browser user experiences:** nothing changes. Refs and `--client` are optional, `list` shows the same fields plus extras, and the Panel context line stays byte-identical while only one browser has ever been known.

**`list` and `request_list` reply.** Each entry gains `"client":"9f3a1c22e0b1","client_label":"Work profile","ref":"work/5"`. Optional `client` filter.

**MCP.**
- Every tool gains an optional `"client": {"type":"string"}`. `tab` stays `integer`, which avoids union types that strict MCP clients reject.
- `hapi_list_tabs` returns `ref` and `client`.
- `hapi_batch` steps accept `client`, and a step's `tab` may be a ref string (parsed in `hapi_batch`, so the CLI and MCP behave the same).
- The `_tab_req` duplicate-required bug gets fixed in the same change (M0).

**New CLI command: `hapi browsers`.** Prints `status.ext_clients` as a table: slug, label, connected, tabs, gate mode, idle.

### 4. Op correlation and timeouts

- **Forwarding.** The `run` frame goes to `rec.ws` only. The bridge records `rid_client[rid] = key`, and the outgoing frame keeps the CLI's `client` field (the extension ignores unknown fields).
- **Results are accepted only from the browser the op was sent to.** If `_ext_by_ws[sender].key != rid_client[rid]`, the result is dropped with a `result_wrong_client` event.
- **A browser's hello no longer clears everyone's in-flight ops.** That line becomes per-record and **non-destructive**:
  - A rid stays routable to its CLI socket across its own browser's reconnect, so the `swQueue` flush can deliver late results correctly. This fixes the misroute described in the inventory.
  - Another browser's hello never touches it.
- **Mid-op browser death.** When a browser's socket closes, its in-flight rids are marked with `orphan_at = now`.
  - If the same browser re-hellos and answers within `EXT_OP_GRACE_S = 15`, the result routes normally.
  - Otherwise the bridge sends the CLI `{"ok":false,"code":"browser_disconnected","error":"browser 'work' disconnected mid-op - the op may or may not have run; check state before retrying"}`.
  - This replaces today's silent 45-second CLI timeout.
- **Stale entries.** A sweep in `_ext_keepalive` removes rid entries older than 210 s: the CLI's 120 s maximum op timeout plus the 90 s approval wait.
- **Fallback for unknown rids.** The `cli_ws` fallback stays only when N≤1. With N>1 an unknown rid is dropped and logged, because guessing a CLI is exactly the misroute class from v0.9.68.
- **Per-browser checks.** The 45-second stale guard and the 75/300-second force-close in `_ext_keepalive` read `rec.last_seen`, looping over connected records. One record means one iteration, the same cost as today.

### 5. Per-browser ghost-tab reconcile (extends v0.9.88)

- The arming code in `handler` runs against `rec.*` instead of `self.*`.
- `_reconcile_tabs(rec, gen, floor, cands)` has the same body, with these substitutions:
  - `gen != rec.reconcile_gen`
  - `rec.ws is None` → skipped
  - ghosts are computed over `rec.tabs`
  - leases are dropped by `(rec.key, k)`
  - the `tab_reconcile` event gains `client=rec.key`
- `attach` refreshes `rec.reconcile_cands` and `rec.last_attach_at`. `announce_done` sets `rec.announce_done`.
- The bridge→extension `reannounce` command takes an optional `client`. Without it, the bridge sends it to every connected browser.
- The status acknowledgement waits the same 0.4 s and returns per-browser counts.

**What this guarantees.** A reconnect storm from browser A only increases A's generation and only prunes A's candidates, so B's registry is unreachable. Partial announces, such as a service worker evicted mid-burst, behave as today: no `announce_done` means the quiescence fallback is used, and a wrong prune heals on the next announce. All of this is now scoped to one browser.

### 6. Policy: which settings are per-browser and which stay global

| Surface | Decision | Why / security consequence |
|---|---|---|
| Approval gate mode and site allowlist | **Per-browser.** This is already true in the extension; the bridge mirror moves to `rec.gate_state`. | Each profile has its own sign-ins, so trust granted for `bank.com` in profile A must not carry to profile B. The bridge never overrides an extension's gate, so a mis-addressed op still meets *that* browser's gate. **Consequence:** the approval card appears in the browser that owns the tab, which may be on another machine. The bridge adds `client_label` to the forwarded `pending` frame, and the CLI prints "awaiting approval in 'Home'". Unanswered prompts auto-reject after 60 s, so this fails closed. |
| Tab mode (isolated/shared) | **Per-browser** (`rec.tab_mode`); the `TAB_MODE` env var still overrides globally. | Today the last hello wins, so browser B saying `shared` would silently remove A's agent isolation. Per-browser, a browser can only weaken isolation for its own tabs. |
| Leases | Keyed by `(client, tab)`; the owner (task name) stays global. | Two browsers' tab 5 must not block each other. `_release_task_leases` at turn end frees across all browsers. |
| Holds | Unchanged (inside the extension). | Purely per-tab. |
| Credentials, pairing, revoke | Global store, unchanged (v0.9.90/91). | Revoke additionally disconnects the live socket (§2). |
| Default agent, backends, task registry | Global. | Agents and tasks are not tied to a browser. |
| Max browsers | Global env var `HAPI_MAX_BROWSERS`. | Caps exposure: each extra browser is an extra signed-in surface an agent can drive. |

### 7. Chat relay and panel

- **Panel identity.** `panel.js` hello gains `client_id`, read from `chrome.storage.local` `hapi.clientId` (additive).
  - Panel sockets are stored on `rec.panel_ws` with replace-only-same-browser semantics.
  - A panel hello without `client_id` uses the `_legacy` panel slot (today's behaviour).
  - **This also fixes a likely existing bug** (UNVERIFIED live): today a second browser's panel connects freely even though its service worker gets `4402`. It evicts the first browser's panel with `4000`, and both retry, so the panels fight.
- **Turn origin.** A `chat` frame's sender socket (service worker or panel) maps to a record, and the turn stores `origin = rec.key`.
  - `_ext_send(frame, client=origin)` resolves **that browser's current socket** at send time, which keeps the v0.9.1 "turn survives a service-worker reconnect" behaviour.
  - Replies never go to another browser.
  - A steer takes the steering browser as origin for the follow-up turn.
  - `pending_done` is per record.
- **Bridge-wide replies.** `chat_default_set` goes to every connected browser.
- **Panel context.** Taken from `rec.active_tab`.
  - With one browser ever known, the line is byte-identical: `user is viewing tab 5`.
  - Otherwise it reads `user is viewing tab work/5 (browser "Work profile")`.
- **Default browser for agent ops.** The bridge sets `task_client[name] = origin` when a turn starts. An op stamped `owner=<task>` with no client then defaults to the browser the user is chatting from. This works for every backend, including DIY YAML, with no runner change.
- **Panel UX.**
  - The header shows "This browser: Work profile · 2 browsers connected".
  - The task list stays global. A task running from another browser shows "running (Home)", using `chat_state.origin_label`, which old panels ignore.
  - The badge and stop-button state go to the origin browser only.
  - Stop from any browser works, because stop is by task name.

### 8. Status and audit

The `status` reply keeps every legacy key, computed from the primary browser:
- `ext_connected` becomes "any browser connected".
- `tab_leases` keys stay `str(tabId)` while N≤1 and become refs when N>1.
- `ext_refused` holds the most recent refusal.

It adds:

```json
"ext_count": 2,
"ext_clients": [{"id":"9f3a1c22e0b1","slug":"work","label":"Work profile","credential":"Work profile",
                 "connected":true,"name":"hapi-chrome-bridge v0.9.92","mode":"sw-socket","tab_mode":"isolated",
                 "gate":{"mode":"ask","allowlist":["https://github.com"]},"idle_s":3.1,"tab_count":4,
                 "connected_at":1795700000.1,"reconnects_5m":0,"inflight":1}],
"ext_refusals": [{"id":"…","label":"…","reason":"limit","age_s":12.0}],
"tab_leases_v2": [{"ref":"work/5","client":"9f3a1c22e0b1","tabId":5,"owner":"fix-bug"}]
```

Audit: every existing event gains a `client` field. That covers `attach`, `detach`, `op`, `run`, `run_rejected`, `tab_lease`, `tab_reconcile`, `announce_done`, `ext_connected`, `ext_disconnected`, `ws_close`, `gate_pending`, `ext_stale_close` and `ext_refused`. New events:
- `result_wrong_client`
- `op_orphaned` (the browser-disconnected synthetic error)
- `ext_record_gc`
- `ext_reconnect_storm`, emitted when a browser replaces itself more than 10 times in 60 s
- `client_kicked` (revoke)

### Wire changes (all additive)

| Frame | Change |
|---|---|
| ext `hello` | none (`client_id` is already sent) |
| panel `hello` | + `client_id` |
| CLI `run`, `request_list`, `reannounce` | + optional `client` |
| `result` (bridge→CLI) | + `client`; errors + `code`, `clients`, `candidates` |
| `pending` (bridge→CLI) | + `client`, `client_label` |
| `tabs`, `status` | + fields listed above |
| `chat_state` | + `origin_label` |
| Close codes | `4402` keeps "won't take you" (now: limit reached). New refusal classes, if any, get new codes; none are needed in M1–M4. All go through `_close()` with 123-byte truncation. |

## Alternatives considered

| Option | Pros | Cons | Decision |
|---|---|---|---|
| Status quo: one bridge per browser on another port | No code | Two tokens, configs, task registries and agent setups; the agent can't address both from one session | Rejected (it is the workaround this feature removes) |
| Composite refs **required** (`work/5` always) | Never ambiguous | Breaks the zero-config path and every existing prompt/AGENTS.md example | Rejected as mandatory; **kept as optional** syntax |
| Bridge-minted globally unique tab ids (remap Chrome ids) | Stays an `integer` in MCP schemas; no ambiguity | The tab id is embedded in payloads and handles (`open_tab` `data.tabId`, `ev_<tabId>_…` handles, `active_tab`, needs-you/badge paths), so every frame needs rewriting both ways; ids differ from what Chrome and the panel show; the mapping is lost on bridge restart | Rejected (large, fragile rewrite surface) |
| Always require `--client` when 2+ browsers are connected | Mis-addressing is impossible | A unique bare int is already unambiguous, so this adds friction for no gain in the common case | Opt-in strict mode (`HAPI_TAB_ADDRESSING=strict`) |
| Bind the client at CLI hello time (per connection) | One field per session | CLIs are one-shot; batch steps can't mix browsers | Rejected; per-frame `client` instead |
| One bridge-level approval gate for all browsers | One place to configure | The gate lives in each service worker; a shared allowlist would leak trust across profiles | Rejected; per-browser (already the case) |
| Flat registry keyed by `(cid, tabId)` | One dict | Reconcile, TTL and garbage collection all need per-browser filters a future change could forget | Rejected; per-record dicts |
| Clear all in-flight ops on any extension hello (today) | Simple | Wrong with N browsers; already misroutes late `swQueue` results with one browser | Replaced by per-rid ownership with a grace period |

## Milestones

| # | Content | Effort | Unlocks | Wire impact |
|---|---|---|---|---|
| **M0** | Fix the `_tab_req` duplicate-`required` bug (restores 12 MCP tools for strict clients); add the `_close()` byte-cap helper; per-rid routing across reconnect, which fixes the single-browser late-result misroute | 0.5–1 d | Bug fixes on their own | none |
| **M1** | Internal refactor to `ExtClient` records with `HAPI_MAX_BROWSERS=1` default; reconcile, TTL, gate mirror, tab mode, `last_seen`, keepalive and `pending_done` moved per-record; compat properties; result-sender validation; `browser_disconnected` synthetic error; additive `status.ext_clients`; legacy `_legacy` slot | 3–4 d | Nothing user-visible; every existing suite passes **unmodified** | additive status only |
| **M2** | Addressing: resolution rules, error codes, CLI `--client`, `HAPI_CLIENT`, ref parsing, `hapi browsers`; MCP `client` param; batch `client`; eval-handle map; per-key leases; revoke kicks the socket; `task_client` defaults; `HAPI_MAX_BROWSERS>1` opt-in (documented as "panel chat from the 2nd browser needs M3") | 3 d | CLI/MCP agents drive several browsers from one bridge | additive |
| **M3** | Extension: panel hello `client_id`. Bridge: per-browser panel slots, turn-origin relay routing, per-browser `active_tab` and Panel context, `origin_label`, pending-frame `client_label`. Panel header and "running (Home)" | 3 d | Panel chat from any connected browser | additive |
| **M4** | Live two-Chrome proof script; flip `HAPI_MAX_BROWSERS` default to 4; README/AGENTS.md (the "one browser at a time" paragraph in README §86 changes); optional strict mode; storm telemetry | 1–2 d | GA | none |

Total is roughly 11–13 engineering days. Each milestone ships separately because every wire change is optional, and before M4 the default cap keeps the v0.9.89 single-browser contract.

## Risks & open questions

- **UNVERIFIED: how often tab ids collide.** It's unclear how Chrome assigns tab ids across separate instances (separate `--user-data-dir` processes, or separate machines). The values in this repo (e.g. `1559436965`) suggest large ids, but I can't tell how they're allocated. The design is correct regardless of distribution: `ambiguous_tab` makes collisions safe. **To settle:** log `tabId` from both live browsers over a week.
- **Residual mis-addressing risk.** A bare int can resolve to the wrong browser if browser A's tab N was pruned or garbage-collected while browser B has a live tab N. The agent then drives B's tab thinking it is A's.
  - Mitigations: `result.client` tells the caller which browser ran the op; `list` encourages refs; strict mode removes the risk entirely; and the destination browser's own approval gate still applies.
  - **Open question:** should state-changing ops with a bare int require a ref once N≥2? This trades friction for safety, and the owner should decide. My recommendation is off by default, documented.
- **UNVERIFIED: cloned profiles.** A copied Chrome profile directory likely copies `chrome.storage.local`, so two installs would share one `client_id`. They would then replace each other with `4000` indefinitely, which is today's behaviour too. The design detects this (`ext_reconnect_storm`) but does not resolve it.
  - A possible additive fix: `4406` "duplicate client_id", sent only when the old socket sent a frame less than 5 s ago **and** the peer address differs. The extension would then regenerate its id.
  - **To settle:** copy a profile directory and test.
- **UNVERIFIED live: panel eviction fight.** This comes from reading the code (the panel branch in `handler` plus `panel.js:ctlRetry`), not from observation. **To settle:** two profiles with both side panels open against a v0.9.91 bridge, then check `panel_connected` events in the log.
- **Approval prompts on another machine.** An op aimed at machine B's browser waits for approval in B's popup and auto-rejects after 60 s if nobody is there. That fails closed, but it is confusing UX; `client_label` in `pending` is the mitigation.
- **Setup-secret holders can claim any `client_id`** and so replace any browser's socket. This is unchanged from today: the setup secret is operator-level. Paired credentials stay bound by `4405`.
- **Late results from a superseded socket.** Frames arriving on an old extension socket after replacement currently fall into the CLI branch of `_dispatch` (`is_ext` is false). The new `_ext_by_ws` lookup should keep replaced sockets in a short "draining" state, so their late `result` frames still route. This is a design choice that needs a test, not a gap in the code reading.
- **UNVERIFIED: `e2e_chrome.py`.** I couldn't tell whether it can launch two Chrome instances with separate user-data-dirs. Its header doesn't show it. **To settle:** read it in full before writing the M4 live script.
- **Not fully read.** `turns.py` beyond its imports, line 686, and `_run_chat_turn`'s use of `ws` beyond the cited lines. The claim that every `_ext_send` call site can be given an origin is based on the grep list above (lines 429, 1215–1273, 1472–1484, 1608–1681). Any call site added later must pass `client=` or default to "all connected"; a lint-style test should assert this.

## Test plan

### Unit: new `tests_multi_browser.py` (FakeWS harness copied from `tests_multi_ext.py`)

Each row says why the test fails against pre-feature code (HEAD `5f16e93`).

| # | Scenario | Asserts | Why it fails pre-feature |
|---|---|---|---|
| T1 | `HAPI_MAX_BROWSERS=4`; browsers `cid-work` and `cid-home` connect | both sockets open; `status.ext_count==2` | second socket closed with `4402` |
| T2 | `cid-work` reconnects (service-worker restart) while home is live | old work socket gets `4000`; home untouched; home's tabs intact | n/a pre (home refused) → fails at setup |
| T3 | both attach tab 5; `run tabId=5` with no client | `code=="ambiguous_tab"`, `candidates==["home/5","work/5"]`; **no `run` frame in either FakeWS's `sent`** | home's attach never reaches the bridge, so tab 5 resolves to work's |
| T4 | `run client=work tabId=5`; home then sends `result` with that rid | frame only in work's `sent`; home's forged result dropped (`result_wrong_client`); work's result reaches the right CLI FakeWS | no client concept; any extension socket's result is accepted |
| T5 | home has a reconnect storm (10× hello + `announce_done` omitting tab 7) | home's tab 7 pruned (`tab_reconcile client=home`); work's 4 tabs and generation untouched | single generation and registry → work's tabs become candidates on home's hello |
| T6 | work dies mid-op; home op in flight | after the grace period, work's CLI gets `browser_disconnected`; home's result routes; home's hello did not clear work's rid | `cli_pending.clear()` on any hello; no synthetic error |
| T7 | **single browser**: op in flight, service worker reconnects, the `swQueue`-flushed result arrives after hello; two CLIs registered | result goes to the **originating** CLI | misrouted to `cli_ws` (most recent CLI): fails at N=1 too |
| T8 | zero config: one browser, `run tabId=5` and `open_tab` with no client | forwarded frame equals the pre-feature dict exactly (golden comparison); with 2 connected, `open_tab` → `needs_client` | golden half passes (the regression guard); `needs_client` half fails |
| T9 | relay: chat from work's panel socket; work's service worker reconnects mid-turn; home connected | every `chat_reply`/`chat_status`/`chat_state` lands on work's *current* socket; none on home; `pending_done` stored on work | `_ext_send` targets the sole slot; home can't coexist |
| T10 | policy: work sends `gate_state ask`, home sends `auto`; home hello `tab_mode=shared` | `status.ext_clients[*].gate` distinct; isolation still enforced on work's tab | global `gate_state` and `tab_mode` overwritten by the last hello |
| T11 | close reasons: 40-char multibyte labels × N, every refusal path | `len(reason.encode()) <= 123`; codes distinct (`4401`/`4402`/`4403`/`4404`/`4405`) | a new limit path with a long reason would fail unguarded (FakeWS doesn't enforce the cap, so the test must) |
| T12 | legacy hello (no `client_id`) alongside a modern one; a second legacy hello | legacy coexists; second legacy replaces the first | legacy hello evicts the modern socket |
| T13 | `status` shape | all legacy keys present with today's semantics at N=1; `ext_clients` and `tab_leases_v2` present | new keys missing |
| T14 | `HAPI_MAX_BROWSERS=1` | **`tests_multi_ext.py` passes unmodified** with this setting (v0.9.89 contract) | passes pre (pins backward compatibility) |
| T15 | panel slots: two panels with different `client_id`s, then a legacy panel | no `4000` between different browsers; the legacy panel replaces only the legacy panel | second panel evicts the first |
| T16 | revoke a connected browser | its socket gets `4401`; the other stays | revoke leaves the socket live |

### Regression gates (run unmodified at every milestone)
`tests_stale_tabs.py`, `tests_multi_ext.py` (default cap 1 through M3, explicit cap 1 in M4), `tests_chat_relay.py`, `tests_pairing.py`, `tests_hapi_mcp.py`, `tests_batch.py`, and the node suites (`tests_gate.js`, `tests_holds.js`, `tests_reconcile.js`), which are unaffected.

### CLI and MCP unit tests
- **Ref parser table:** `5` → (5, None); `work/5` → (5, "work"); `a/b/5` → (5, "a/b"); `work/x` → exit 2; ref plus a conflicting `--client` → exit 2.
- **Error extras:** `HapiError` keeps `code`, `clients` and `candidates`.
- **MCP `tools/list`:** no tool has duplicate `required` entries (fails today on 12 tools), every tab tool has an optional `client`, and `tab` stays `integer`.

### Live proof (`tests_live_multi_browser.py`, M4)
Two real Chrome instances: profile A on the Pi or desktop, and profile B on a second machine, or a second `--user-data-dir` if a second machine isn't available. Both paired with codes from `hapi invite`.

1. `hapi browsers` shows 2 connected.
2. `hapi open --client work --url https://example.com/?b=work`, and the same for home. `get_text`/`title_url` through each ref returns that browser's marker. The script records whether any tab ids collided, which settles the collision-frequency question.
3. Run a long `wait_for` in each browser at the same time, then kill browser A's Chrome process. A's CLI gets `browser_disconnected` within the grace period plus 1 s; B's op completes; B's `tab_count` is unchanged.
4. Stop A's service worker (`chrome://serviceworker-internals`) and reattach. The event log shows `tab_reconcile client=A` only.
5. Panel chat from each profile; replies appear only in the sending browser's panel. This is a manual check, logged as `chat_reply` events with `client`.
6. Set A's gate to "Ask first" and leave B on "auto". A state-changing op on A prints "awaiting approval in 'A'"; the same op on B runs straight away.
7. Re-run with `HAPI_MAX_BROWSERS=1`: B gets `4402` with the v0.9.89 reason, which proves rollback works.

Against pre-feature code, step 1 already fails (B refused). Step 3, run against M1 with the cap at 1, is the single-browser half of T6/T7.
