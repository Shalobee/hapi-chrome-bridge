# Multi-Browser Simultaneous Connections — Architecture Design

**Repo HEAD:** `5f16e93` (`v0.9.91`) · **Scope:** Multi-client seam across `bridge/` and `extension/` · **Mode:** Design-only (no files modified)

---

## Current-state inventory

Every fact below was verified directly against HEAD `5f16e93`:

### Hard-constraint verification
1. **Python dependencies (`requirements.txt`, `bridge/server.py:33-54`, `bridge/hapi_cli.py:53-61`, `bridge/turns.py:27-36,303`):** Core uses Python stdlib plus `websockets>=12.0` (`server.py`, `hapi_cli.py`) and lazily imported `PyYAML>=6.0` (`turns.py`). No other third-party libraries exist. This design adds **zero** new dependencies.
2. **MV3 service worker lifecycle (`extension/background.js:swConnect`, `bridge/server.py:Bridge.handler:715-727`, `bridge/server.py:Bridge._ext_keepalive:1803-1860`):** SWs can be evicted or throttled mid-turn. The bridge never clears `tabs` on disconnect (`server.py:719-725`); extensions persist attachments in `chrome.storage` and re-announce on `onopen` (`background.js:365-383`), and the bridge runs a 15s inbound keepalive + stale force-close (`STALE_EXT_CLOSE_S = 75`, `STALE_EXT_CLOSE_TURN_S = 300`, close code `4503`).
3. **CLI first-class (`bridge/hapi_cli.py:main`, `bridge/hapi_mcp.py:TOOL_SPECS`, `bridge/hapi_batch.py:STEP_OPS`):** `hapi_mcp.py` delegates WS transport to `hapi_cli._call` (`hapi_mcp.py:399-401`) and `hapi_batch.py` reuses `hapi_mcp`'s builders (`hapi_batch.py:30-71`).
4. **Per-browser credentials & pairing (`bridge/server.py:TokenStore`, `Bridge._handle_pair`, `Bridge.handler:551-610`):** `.hapi_clients.json` already stores HMAC-SHA256 keyed verifiers keyed by setup secret (`TokenStore.verifier`), binds credentials to `client_id` (mismatch → close `4405`, `server.py:600-610`), and supports `invite`/`clients`/`revoke` (CLI-only, `server.py:1295-1315`) plus global pairing lockout (`4403`) and `HAPI_PAIRING=off` (`4404`). Note a verified gap: `revoke` (`server.py:1313-1315`) removes the verifier for future hellos, while `self._ext_credential` (`server.py:645`) is recorded but never checked to kick an already-connected socket.
5. **RFC 6455 close-reason cap (`bridge/server.py:626-630`, `tests_multi_ext.py:153-154`):** Close reasons must be `<= 123` UTF-8 bytes; longer reasons cause `websockets` to fail the close frame and the peer sees `1011`. Currently only the `4402` refusal at `server.py:630` truncates to 123 UTF-8 bytes.
6. **v0.9.88 reconcile & 2026-10-27 stale-registry guarantee (`bridge/server.py:296-319,664-682,792-837`, `BRIEFING_bridge_bugs_20261027.md`, `extension/reconcile.js:prunePlan`, `tests_stale_tabs.py`):** Extension-side periodic reconcile (`reconcile.js:prunePlan`, `background.js:2898-2935`) prunes dead tabs against `chrome.tabs.query({})`. Bridge-side preserves tabs across socket blinks (Oct-27 guarantee), prunes >30-min entries at hello (`server.py:664-667`), and runs generation-scoped `_reconcile_tabs(gen, floor, cands)` driven by `announce_done` (exact fast path, 0.3s settle) or quiescence fallback (`reconcile_min_wait=4.0`, `reconcile_quiet=2.0`, `reconcile_cap=25.0`).

### Inventory of single-browser assumptions to lift
| Seam | Current code (`file:symbol`) | Single-browser assumption |
|---|---|---|
| Extension slot | `bridge/server.py:Bridge.__init__:295,335-344,368` | Single `self.ext_ws`, `self.ext_client`, `self.ext_name`, `self.ext_mode`, `self.ext_last_seen`, `self._ext_credential`, `self.ext_refused`. Different `client_id` closed with `4402` (`server.py:611-631`). |
| Tab registry | `bridge/server.py:Bridge.__init__:286`, `Tab:243-253`, `list_tabs:1861-1868` | `self.tabs: dict[int, Tab]` keyed only by Chrome integer `tabId`; two browsers can issue identical `tabId`s. |
| Reconcile state | `bridge/server.py:Bridge.__init__:314-319`, `handler:664-682`, `_reconcile_tabs:792-837` | Single `_reconcile_gen`, `_reconcile_floor`, `_reconcile_cands`, `_last_attach_at`, `_announce_done`, `_reconcile_task` over global `self.tabs`. |
| In-flight CLI ops | `bridge/server.py:Bridge.__init__:333-334`, `handler:683-684`, `_dispatch:980-1008,1410-1435` | `cli_pending` and `cli_ws_by_rid` are flat maps without `client_id`. Any ext hello calls `.clear()` globally (`server.py:683-684`). Ext disconnect (`server.py:715-727`) does not fail fast in-flight CLIs. |
| Policy & leases | `bridge/server.py:Bridge.__init__:292-294,367`, `_tab_lease_check:751-790`, `_dispatch:885-889,946-954,1398-1409` | Single `self.gate_state`, single `self.tab_mode` (a second browser sending `tab_mode:"shared"` would downgrade the first), `self.tab_leases: dict[int, dict]` keyed by bare `tabId`. |
| Panel & chat relay | `bridge/server.py:Bridge.__init__:322,326-327,379`, `handler:573-596,688-701`, `_ext_send:1440-1485`, `_run_chat_turn:1570-1701` | Single `self.panel_ws` (2nd panel kicked with `4000`, `server.py:579`), single `self.active_tab`, single `self.pending_done`; `_ext_send()` always sends to `self.ext_ws`. `extension/panel.js:101` sends no `client_id` on `role:"panel"` hello. |
| Extension offscreen | `extension/offscreen.js:79` | `hello` frame omits `client_id`, `label`, and `tab_mode` (unlike `extension/background.js:361`). |
| Async eval handles | `extension/background.js:1541`, `bridge/server.py:59,1377` | Handle format is `ev_<tabId>_<name|seq>` (no client id); `eval_status`/`eval_cancel` are in `EXT_LEVEL_OPS` (`tabId: null`), so the bridge has no client hint without tracking handle ownership. |
| CLI / MCP / Batch | `bridge/hapi_cli.py:_call:90-157,169-170`, `bridge/hapi_mcp.py:44,182-272`, `bridge/hapi_batch.py:90-145` | `--tab` is `type=int` (`hapi_cli.py:170`), `_TAB` schema is `{"type":"integer"}` (`hapi_mcp.py:44`), no `--client` / `client` / `HAPI_CLIENT` selector. |
| Existing test hooks | `tests_chat_relay.py:215,375,404,446,1360`, `tests_stale_tabs.py:115,151,292,330,369`, `tests_multi_ext.py:113,144,150,205`, `tests_pairing.py:145,159,193` | Tests directly inspect `br.ext_ws`, `br.panel_ws`, `br.tabs`, `br.tab_leases`, `br.ext_client`, `br.tab_mode`, `br._reconcile_task`; `tests_chat_relay.py:375` assigns `bridge.ext_ws = DeadWS("dead-ext")`. |

---

## Design

### 1. Data model & socket management (`bridge/server.py`)

Replace the flat single-slot fields on `Bridge` with a per-browser `ExtClient` record stored in `self.clients: dict[str, ExtClient]` (keyed by canonical `client_id`), plus O(1) reverse lookup `self._ws_to_cid: dict[object, str]` and unified in-flight op tracking `self.inflight: dict[str, InFlightOp]`.

```python
@dataclass
class Tab:
    tab_id: int
    title: str
    url: str
    origin: str
    attached_at: float
    agent: str = ""
    client_id: str = ""   # owning ExtClient.client_id

@dataclass
class ExtClient:
    client_id: str                                      # hello.client_id, entry["id"], or "__legacy__"
    label: str = ""                                     # human label (authoritative from TokenStore if paired)
    credential_label: str = ""                          # TokenStore label when auth kind == "client"
    cred_verifier: str | None = None                    # verifier key in TokenStore (for live revoke kick)
    ws: object | None = None                            # live extension WS (None while disconnected)
    panel_ws: object | None = None                      # live direct panel WS for THIS browser
    ext_name: str = ""
    ext_mode: str = "unknown"
    tab_mode: str = "isolated"                          # per-client unless Bridge.tab_mode_env pins globally
    gate_state: dict | None = None                      # {mode, allowlist} pushed by THIS extension
    last_seen: float | None = None
    panel_last_seen: float | None = None
    connected_at: float = 0.0
    disconnected_at: float | None = None
    active_tab: dict | None = None                      # per-browser active_tab from its panel
    pending_done: dict[str, dict] = field(default_factory=dict)  # session -> {session, frame, ts}
    tabs: dict[int, Tab] = field(default_factory=dict)  # Chrome tabId -> Tab (isolated per client)
    tab_leases: dict[int, dict] = field(default_factory=dict)
    inflight_rids: set[str] = field(default_factory=set)
    # v0.9.88 per-client snapshot reconcile (identical algorithm, scoped to THIS client)
    reconcile_gen: int = 0
    reconcile_floor: float = 0.0
    reconcile_cands: set[int] = field(default_factory=set)
    last_attach_at: float = 0.0
    announce_done: bool = False
    reconcile_task: asyncio.Task | None = None

@dataclass
class InFlightOp:
    rid: str
    client_id: str
    cli_ws: object
    op: str
    tab_id: int | None
    started_at: float
    gated: bool = False
    future: asyncio.Future | None = None
```

#### Connection lifecycle rules (`Bridge.handler`)
1. **Canonical `client_id` resolution on `role != "cli"` / `role != "panel"` (extension hello):**
   - `cid = str(hello.get("client_id") or "").strip()[:32]`
   - If `entry["kind"] == "client"`: keep the existing v0.9.91 mismatch check (`enrolled and cid and enrolled != cid` → close `4405`, `server.py:600-610`). If `cid` is empty (e.g. legacy `offscreen.js` using a paired token) and `enrolled` is non-empty, adopt `cid = enrolled`.
   - If `cid` is still empty (pre-0.9.89 extension or unpatched `offscreen.js` using setup secret): assign `cid = "__legacy__"`.
2. **Same `client_id` reconnect (SW restart):**
   - `client = self.clients.get(cid)` exists with `client.ws is not None and client.ws is not ws`.
   - Close old `client.ws` with `4000 "replaced by newer extension"` (same as `server.py:633`).
   - Fail fast only `client.inflight_rids` (see §4), swap `client.ws = ws`, update `_ws_to_cid`, preserve `client.tabs`, and arm ONLY `client`'s v0.9.88 reconcile pass.
3. **Different `client_id` connects:**
   - Check capacity limit `self.max_clients = int(os.environ.get("HAPI_MAX_CLIENTS", "16"))` (clamped `>= 1`).
   - Count currently connected clients (`sum(1 for c in self.clients.values() if c.ws is not None)`). If `cid` is not already connected and `connected >= self.max_clients`:
     - Record refusal in `self.ext_refusals` (ring buffer, cap 10) and `self.ext_refused` (latest).
     - Emit `_ev("ext_refused", id=cid, label=clabel, code=4402, reason=..., ip=str(peer))`.
     - Close with `4402` and `_close_reason(...)` strictly capped at **123 UTF-8 bytes**.
     - Note: `HAPI_MAX_CLIENTS=1` explicitly reproduces v0.9.89 single-browser refusal behavior as an operator kill-switch (and keeps the refusal message naming the holder).
   - Otherwise create (or reuse retained disconnected) `ExtClient(client_id=cid)` and coexist!
   - A `"__legacy__"` extension (no `client_id`) replaces only `"__legacy__"` with `4000`; it never evicts named clients, and named clients never evict `"__legacy__"`.
4. **Disconnect cleanup (`finally:` in `Bridge.handler`):**
   - Look up `cid = self._ws_to_cid.pop(ws, None)`.
   - Only act if `client.ws is ws` (prevents a slow-closing replaced socket from clobbering the newer socket's state).
   - Set `client.ws = None`, `client.last_seen = None`, `client.disconnected_at = time.time()`.
   - **Do NOT clear `client.tabs` or delete `self.clients[cid]`** (preserves the 2026-10-27 / `server.py:719` guarantee).
   - Fail fast every `rid` in `list(client.inflight_rids)` (see §4).
   - Background sweep in `_ext_keepalive` removes disconnected `ExtClient` entries only after `STALE_CLIENT_TTL_S = 1800` (30 min, matching `server.py:664`) with `ws is None` and `panel_ws is None`.
5. **RFC 6455 close-reason helper:**
   ```python
   def _close_reason(text: str) -> str:
       return text.encode("utf-8")[:123].decode("utf-8", "ignore")
   ```
   Used on every `ws.close(code, _close_reason(...))` call across `4000`, `4401`, `4402`, `4403`, `4404`, `4405`, `4503`.
6. **Single-client fast path & backward-compat properties:**
   - When `len(connected_clients) == 1`, target resolution is a single O(1) dictionary lookup (`next(iter(...))`), with zero N-way iteration on `run` or `reannounce`.
   - For internal callers and existing test harnesses (`tests_stale_tabs.py`, `tests_chat_relay.py`, `tests_pairing.py`), `Bridge` exposes thin compatibility properties (`ext_ws` with setter for `tests_chat_relay.py:375`, `panel_ws`, `ext_client`, `tabs` single-client view, `tab_leases` single-client view, `tab_mode`, `gate_state`, `_reconcile_task`) that delegate to the sole/primary `ExtClient` when N <= 1.

---

### 2. Addressing model & tab ID collision resolution

#### Tab registry key & client slugs
- Logical primary key: `(client_id, tab_id)` via `self.clients[cid].tabs[tab_id]`. Identical Chrome integer `tabId`s (e.g. `101` on Work and `101` on Personal) never collide.
- Each `ExtClient` has a computed URL/CLI-safe **slug** (`client_slug(client)`):
  - Lowercase ASCII `[a-z0-9-]+` derived from `client.label` (e.g., `"Work profile"` → `"work-profile"`, fallback to `client.client_id[:8]`, or `"legacy"` for `"__legacy__"`).
  - If two active clients normalize to the same slug, both automatically disambiguate with `-<id[:4]>` (e.g., `chrome-a1b2`, `chrome-f6e5`).
- Every tab returned by `list_tabs()` carries both the integer `tabId` (unchanged for backward compatibility) and additive addressing fields:
  - `clientId`: `"a1b2c3d4e5f6"`
  - `clientLabel`: `"Work profile"`
  - `clientSlug`: `"work-profile"`
  - `tabRef`: `"work-profile/1559436965"`

#### Addressing syntax (CLI, MCP, Batch, Env)
Users and agents can address a browser in three composable ways, evaluated in strict precedence order:
1. **Composite tab reference (`<client>/<tabId>`)** on `--tab` (CLI) or `tab` (Batch / defensive MCP parser), e.g.:
   ```bash
   python3 bridge/hapi_cli.py click --tab work-profile/1559436965 --selector "#buy"
   ```
   Client parser splits on the first `/` into `(client_ref, int(tab_id))`. (If both composite `--tab c1/42` and `--client c2` are passed with `c1 != c2`, reject immediately with `conflicting_client` error — never guess.)
2. **Explicit `--client <ref>` (CLI) / `client: "<ref>"` (MCP & Batch):**
   ```bash
   python3 bridge/hapi_cli.py --client "Work profile" click --tab 1559436965 --selector "#buy"
   python3 bridge/hapi_cli.py open --client personal --url https://example.com
   python3 bridge/hapi_cli.py list --client work-profile
   python3 bridge/hapi_cli.py reannounce --client personal
   ```
   CLI accepts `--client` both before and after the subcommand (via shared parent parser in `hapi_cli.py`).
   - **MCP schema detail (`bridge/hapi_mcp.py:44,182-272`):** Keep `tab` typed as `{"type": "integer"}` (avoiding JSON Schema union types `["integer", "string"]` that strict MCP tool validators reject) and add an optional `"client": {"type": "string", "description": "Target browser label, slug, or id (required when 2+ browsers are connected)"}` property to every browser-targeting tool (`hapi_list_tabs`, `hapi_open_tab`, `hapi_navigate`, `hapi_click`, …, `hapi_notify`, `hapi_groups`, `hapi_reannounce`, `hapi_eval_status`, `hapi_eval_cancel`, and both top-level and per-step in `hapi_batch`). Defensively, `hapi_mcp.py` also parses string `"slug/123"` if an LLM passes a `tabRef` in `tab`.
3. **Environment variable `HAPI_CLIENT`:** Read by `hapi_cli.py` (alongside `HAPI_URL`, `HAPI_TOKEN`, `HAPI_TASK` at `hapi_cli.py:63-75`). Automatically injected by `turns.py:spawn_env` for panel-originated chat turns so panel agents seamlessly default to their own browser while still able to pass `--client <other>` explicitly.
4. **Implicit default (zero-config fast path):** When **exactly 1** browser is connected (`connected_count == 1`) and no `client` is given, route directly to that sole client. Single-browser users see **zero** behavior change.

#### Matching rules for `<ref>` on the bridge (`Bridge._resolve_client(ref)`)
1. Exact `client_id` match (case-insensitive).
2. Exact `client_slug` match (case-insensitive).
3. Exact `label` or `credential_label` match (case-insensitive).
4. Unique `client_id` prefix match (`len(ref) >= 4`).
- If >1 connected client matches (e.g., two browsers both labelled `"Chrome"`): return `ok: false, code: "ambiguous_label"` with `matches: [...]`.
- If 0 clients match: return `ok: false, code: "unknown_client"` with `clients: [...]`.
- If matched client exists in `self.clients` with `ws is None`: return `ok: false, code: "client_disconnected"`.

#### What happens when 2+ browsers are connected and the caller omits `client`?
- **Aggregate/read-only discovery ops (`status`, `list`):** Allowed with no `client` — return combined view across all connected clients (or filtered to one client when `client` is provided).
- **`reannounce` without `client`:** Fans out `{"t": "reannounce"}` to all connected clients concurrently, waits 0.4s, and returns combined counts + per-client status. (Safe and idempotent.)
- **All tab-scoped ops (`click`, `get_text`, `release_tab`, …) and targeted ext-level ops (`open_tab`, `notify`, `group_state`):** **Strictly rejected** with structured error `code: "ambiguous_client"` — even if the bare integer `tabId` happens to exist on only one browser right now!
  - *Why strict instead of unique-tab fallback?* Eliminates TOCTOU mis-addressing: if Browser A closes tab `42` and Browser B opens tab `42`, a bare `click --tab 42` would silently click in the wrong Chrome profile (e.g., corporate vs personal). Requiring `client` (or `tabRef` or `HAPI_CLIENT`) whenever `N >= 2` makes mis-addressing structurally impossible.
- **`eval_status` / `eval_cancel` without `client`:** When any `eval --async` returns `{"handle": h}` from client `cid`, the bridge records `self._eval_handle_owners[h].add(cid)` (bounded FIFO of 256 handles). When `eval_status`/`eval_cancel` arrives with no `client`, if `len(owners) == 1` it auto-routes to that client; if `len(owners) > 1` or unknown with `N >= 2`, it fails with `ambiguous_client`. Callers may also pass `--client` or `<slug>/<handle>` (bridge strips `<slug>/` before forwarding to SW, requiring zero SW changes).

---

### 3. Wire protocol changes (100% additive)

No existing frame type is renamed or removed; every new field is additive and safely ignored by older peers.

#### CLI → Bridge: `run` (additive `client`, or string `tabRef` in `tabId`)
```json
{
  "t": "run",
  "id": "a9f31c02e1b4",
  "client": "work-profile",
  "tabId": 1559436965,
  "op": "click",
  "args": {"selector": "#buy"},
  "owner": "etsy-task"
}
```
*(Bridge also accepts `"tabId": "work-profile/1559436965"` and normalizes `(client, int_tabId)` before forwarding `{... "tabId": 1559436965}` to the extension — extension wire format for `run` is completely unchanged!)*

#### CLI → Bridge: `request_list` / `reannounce` (optional `client` filter)
```json
{"t": "request_list", "client": "work-profile"}
{"t": "reannounce", "client": "work-profile"}
```

#### Bridge → CLI: `tabs` (additive per-tab client identity)
```json
{
  "t": "tabs",
  "tabs": [
    {
      "tabId": 1559436965,
      "tabRef": "work-profile/1559436965",
      "clientId": "a1b2c3d4e5f6",
      "clientLabel": "Work profile",
      "clientSlug": "work-profile",
      "title": "Etsy Shop Manager",
      "url": "https://www.etsy.com/your/shops/me",
      "origin": "https://www.etsy.com",
      "attachedAt": 1764134100.123,
      "active": true
    }
  ]
}
```

#### Bridge → CLI: `result` error shapes (`ambiguous_client`, `ambiguous_label`, `unknown_client`, `client_disconnected`, `client_stale`)
```json
{
  "t": "result",
  "id": "a9f31c02e1b4",
  "ok": false,
  "code": "ambiguous_client",
  "error": "2 browsers are connected — pass --client <label|id> or --tab <client>/<tabId>. Connected: work-profile (a1b2c3d4e5f6, 3 tabs), personal (f6e5d4c3b2a1, 1 tab)",
  "clients": [
    {"id": "a1b2c3d4e5f6", "label": "Work profile", "slug": "work-profile", "tabs": 3},
    {"id": "f6e5d4c3b2a1", "label": "Personal", "slug": "personal", "tabs": 1}
  ]
}
```
(`hapi_cli.py:155` extends its structured-error copy tuple to preserve `"code"`, `"clients"`, `"matches"`, `"client"` so both CLI stdout JSON and MCP `isError: true` return machine-readable fields.)

#### Bridge → CLI: `pending` (additive client attribution for approval gate)
```json
{
  "t": "pending",
  "id": "a9f31c02e1b4",
  "op": "click",
  "origin": "https://www.etsy.com",
  "timeout_ms": 60000,
  "client": {"id": "a1b2c3d4e5f6", "label": "Work profile", "slug": "work-profile"}
}
```
(`hapi_cli.py:147` prints `⏳ awaiting approval on "Work profile": click on https://www.etsy.com …`.)

#### Bridge → CLI: `status` (additive `connected_count`, `ext_clients`, `ext_refusals`; legacy top-level fields retained)
```json
{
  "t": "status",
  "ext_connected": true,
  "connected_count": 2,
  "panel_connected": true,
  "panel_idle_s": 2.1,
  "ext_name": "hapi-chrome-bridge v0.9.92",
  "ext_mode": "sw-socket",
  "ext_client": {"id": "a1b2c3d4e5f6", "label": "Work profile", "credential": "Work profile"},
  "ext_clients": [
    {
      "id": "a1b2c3d4e5f6",
      "label": "Work profile",
      "slug": "work-profile",
      "credential": "Work profile",
      "connected": true,
      "ext_name": "hapi-chrome-bridge v0.9.92",
      "ext_mode": "sw-socket",
      "tab_mode": "isolated",
      "last_seen": 1764134400.123,
      "idle_s": 4.2,
      "panel_connected": true,
      "panel_idle_s": 2.1,
      "gate": {"mode": "ask", "allowlist": ["https://www.etsy.com"]},
      "tab_count": 2,
      "tab_leases": {"1559436965": "etsy-task"},
      "inflight_count": 0
    },
    {
      "id": "f6e5d4c3b2a1",
      "label": "Personal",
      "slug": "personal",
      "credential": "Personal",
      "connected": true,
      "ext_name": "hapi-chrome-bridge v0.9.91",
      "ext_mode": "sw-socket",
      "tab_mode": "shared",
      "last_seen": 1764134398.500,
      "idle_s": 5.8,
      "panel_connected": false,
      "panel_idle_s": null,
      "gate": {"mode": "auto", "allowlist": []},
      "tab_count": 1,
      "tab_leases": {},
      "inflight_count": 1
    }
  ],
  "clients": [{"label": "Work profile", "id": "a1b2c3d4e5f6", "created": 1764100000.0, "fingerprint": "9a8b7c6d", "stored": "verifier"}],
  "ext_refused": null,
  "ext_refusals": [],
  "gate": {"mode": "ask", "allowlist": ["https://www.etsy.com"]},
  "ext_last_seen": 1764134400.123,
  "ext_idle_s": 4.2,
  "tab_count": 3,
  "tabs": ["..."],
  "tab_leases": {"work-profile/1559436965": "etsy-task"},
  "time": 1764134404.323
}
```
*Single-client fidelity:* When `connected_count == 1`, top-level `ext_client`, `ext_name`, `ext_mode`, `gate`, `ext_last_seen`, `ext_idle_s`, `panel_connected`, `panel_idle_s`, and `tab_leases` (`{"1559436965": "etsy-task"}`) match pre-feature output identically. When `connected_count >= 2`, top-level `tab_leases` uses `"<slug>/<tabId>"` keys to avoid collision while each `ext_clients[i].tab_leases` holds per-client integer-string keys.

#### Panel → Bridge & Offscreen → Bridge: `hello` (additive `client_id`)
```json
{"t": "hello", "role": "panel", "token": "<cred>", "name": "hapi-panel-direct", "client_id": "a1b2c3d4e5f6"}
{"t": "hello", "role": "ext", "mode": "offscreen", "token": "<cred>", "name": "hapi-chrome-bridge", "version": "0.9.92", "client_id": "a1b2c3d4e5f6", "label": "Work profile"}
```
#### Bridge → Panel: `welcome` (additive browser summary for panel UI)
```json
{
  "t": "welcome",
  "role": "panel",
  "agents": ["claude", "hermes", "opencode"],
  "cloud_agents": ["claude"],
  "default_agent": "hermes",
  "client": {"id": "a1b2c3d4e5f6", "label": "Work profile", "slug": "work-profile"},
  "connected_browsers": 2
}
```

---

### 4. Routing, op correlation & timeouts

1. **Dispatch (`run` frame in `Bridge._dispatch`):**
   - `chat_stop_cli` remains bridge-local (no browser needed).
   - Resolve target `ExtClient` via `(tabRef_client, msg.get("client"))` → fails fast on `ambiguous_client`, `ambiguous_label`, `unknown_client`, `client_disconnected`.
   - Per-client liveness guard: if `client.last_seen and now - client.last_seen > 45`, fail fast with `code: "client_stale"` naming `client.label` (other browsers unaffected).
   - Check `tab_id in client.tabs` (for non-`EXT_LEVEL_OPS`); if missing, include `client.label` and that client's attached tabs in the error.
   - `release_tab` clears `client.tab_leases[tab_id]`.
   - Lease check operates on `client.tab_leases[tab_id]`; isolation check operates on `client.tab_mode` and `client.tabs[tab_id].agent`.
   - Register `InFlightOp(rid, client.client_id, ws, op, tab_id, time.time(), future=fut)` in `self.inflight[rid]` and add `rid` to `client.inflight_rids`.
   - Strip `"client"` and ensure numeric `"tabId"` on `fwd` before `await client.ws.send(json.dumps(fwd))` so the extension receives the exact pre-feature `run` shape.
2. **Response matching (`result` / `pending` from extension `ws`):**
   - Resolve sender `cid = self._ws_to_cid.get(ws)`.
   - Look up `entry = self.inflight.get(rid)`.
   - **Cross-client spoofing guard:** If `entry is None` or `entry.client_id != cid`: drop the frame and log `_ev("result_client_mismatch", rid=rid, got_client=cid, want_client=entry.client_id if entry else None)`. (No fallback to `self.cli_ws` when `N >= 2` — prevents leaking one browser's stray frame to another CLI.)
   - For `pending`: `entry.gated = True`, inject additive `"client": {"id": cid, "label": client.label, "slug": client.slug}`, forward to `entry.cli_ws`.
   - For `result`: pop from `self.inflight` and `client.inflight_rids`; if `entry.op == "eval"` and `msg.get("ok")` and `isinstance(msg.get("data"), dict)` and `msg["data"].get("handle")`, record `self._eval_handle_owners[handle].add(cid)`. Forward to `entry.cli_ws`.
3. **Mid-op browser death & reconnect isolation:**
   - Helper `await self._fail_client_inflight(client, reason_code, detail)` iterates ONLY `list(client.inflight_rids)`, removes each from `self.inflight`, and sends `{"t": "result", "id": rid, "ok": False, "code": reason_code, "error": detail}` to `entry.cli_ws` (suppressing `ConnectionClosed`).
   - Called on (a) `client.ws` disconnect, (b) same-client `4000` replacement, and (c) `4503` stale keepalive close.
   - Replaces the global `self.cli_pending.clear(); self.cli_ws_by_rid.clear()` at `server.py:683-684` which would otherwise kill every other browser's live ops.
4. **Per-client keepalive (`Bridge._ext_keepalive`):**
   - Snapshot `for client in list(self.clients.values()):`.
   - Ping `client.panel_ws` and `client.ws` independently; apply `STALE_EXT_CLOSE_TURN_S` only if THIS client has an active chat turn (`any(cid == client.client_id for cid in self.chat_origin.values())`), else `STALE_EXT_CLOSE_S`. Force-close stale sockets with `4503` without affecting healthy peers.

---

### 5. Per-client v0.9.88 snapshot reconcile

Preserve the exact algorithm in `Bridge._reconcile_tabs` (`server.py:792-837`) and `extension/reconcile.js:prunePlan` — lift all 6 state fields onto `ExtClient`:

- On `cid` extension `hello`:
  1. 30-min TTL prune runs **only** over `client.tabs` (and pops pruned ids from `client.tab_leases`).
  2. `client.reconcile_floor = time.time()`
  3. `client.reconcile_cands = {k for k, t in client.tabs.items() if t.attached_at < client.reconcile_floor}`
  4. `client.last_attach_at = client.reconcile_floor`, `client.announce_done = False`
  5. `client.reconcile_gen += 1`
  6. Cancel **only** `client.reconcile_task` and spawn `self._reconcile_tabs(cid, client.reconcile_gen, client.reconcile_floor, set(client.reconcile_cands))`.
- On `attach` from `ws` (`cid = _ws_to_cid[ws]`): writes `client.tabs[tid]`, discards `tid` from `client.reconcile_cands`, updates `client.last_attach_at`.
- On `announce_done` from `ws`: sets `client.announce_done = True`, logs `_ev("announce_done", client_id=cid, count=..., bridge_tabs=len(client.tabs), cands=sorted(client.reconcile_cands))`.
- Inside `_reconcile_tabs(cid, gen, floor, cands)`:
  - Loops identically against `self.reconcile_cap`, `client.announce_done` (0.3s settle), and `self.reconcile_min_wait` + `self.reconcile_quiet` (bridge-level tuning knobs preserved so `tests_stale_tabs.py:tight(br)` works unchanged).
  - Aborts if `gen != client.reconcile_gen` or `client.ws is None` (`_ev("tab_reconcile_skipped", client_id=cid, reason="ext socket gone")`).
  - Computes `ghosts` strictly from `client.tabs`, pops from `client.tabs` and `client.tab_leases`, logs `_ev("tab_reconcile", client_id=cid, client_label=client.label, dropped=ghosts, ...)`.
- **Guarantee:** A reconnect storm or SW reload on Browser B cannot cancel, trigger, or prune anything in Browser A's registry.

---

### 6. Per-client vs global policy surfaces

| Surface | Scope | Where enforced | Security consequence |
|---|---|---|---|
| **Approval gate (`mode`: `ask\|auto`, `allowlist`)** | **Per-client** (`ExtClient.gate_state`) | Extension-side (`extension/gate.js:shouldGate`, `background.js:gateIntercept`) | **Prevents privilege escalation.** Allowlisting a site on a personal/sandbox Chrome profile cannot bypass `"Ask first"` on a work/finance Chrome profile. Bridge surfaces each client's gate config separately in `status.ext_clients[i].gate`. |
| **Tab isolation (`tab_mode`: `isolated\|shared`)** | **Per-client** (`ExtClient.tab_mode`), with global `TAB_MODE` env pin | Bridge `run` dispatch (`server.py:1398-1409`) | **Prevents cross-browser policy downgrade.** A second browser connecting in `shared` mode cannot silently disable `isolated` agent-group boundaries on the first browser. Setting `TAB_MODE=isolated` in env enforces an un-downgradable bridge-wide floor. |
| **Per-tab checkout leases (`tab_leases`)** | **Per-client** (`ExtClient.tab_leases`, logical key `(cid, tabId)`) | Bridge (`_tab_lease_check`, `_release_tab_lease`) | **Prevents cross-browser lock collision / lease theft.** Task A leasing tab `42` on Browser A neither blocks nor steals Task B's lease on tab `42` in Browser B. `_release_task_leases(task)` sweeps all `self.clients.values()` at turn end. |
| **Credentials, pairing, lockout & kill-switch (`TokenStore`, `pair_codes`, `_pair_fails`, `HAPI_PAIRING`)** | **Global** (per-browser verifier rows inside global `TokenStore`) | Bridge (`TokenStore`, `_handle_pair`, `handler:557-610`) | Preserves v0.9.90/91 global brute-force lockout (attacker cannot evade 3-strike lockout across client IDs). **Security hardening added:** `revoke` (`server.py:1313`) now also immediately closes (`4401 "credential revoked"`) any live `client.ws` and `client.panel_ws` matching a revoked `cred_verifier`! |
| **Agent backends, `default_agent`, `TASKS_FILE`** | **Global** (host-scoped) | Bridge (`self.backends`, `.hapi_defaults.json`, `.hapi_tasks.json`) | Agents execute on the bridge host, not in Chrome; any connected panel can resume a task, while active turn output routes back only to the originating client (below). |

---

### 7. Chat relay & side panel UX

#### Panel direct-channel binding (`role == "panel"`)
- `extension/panel.js:101` adds `client_id: cfg.clientId` (falling back to querying SW `status` once if `cfg.clientId` is absent on cold install) to its `hello` frame.
- Bridge binds the socket to `self.clients[cid].panel_ws` (replacing only THAT client's previous `panel_ws` with `4000`, never another browser's panel!).
- Enforce the same `4405` credential-to-`client_id` check on `role == "panel"` as on `role == "ext"`.
- **Zero-upgrade compat for v0.9.90/91 panels:** If a panel hello omits `client_id`, derive `cid = entry["id"]` when authenticated with a paired credential; otherwise bind to the sole connected client (if N==1) or `"__legacy__"`.

#### Turn affinity & relay routing (`_ext_send(frame, client_id=...)`)
- Add `self.chat_origin: dict[str, str] = {}` (`task_name -> client_id`).
- When a `chat` frame arrives on `ws` (either `client.panel_ws` or `client.ws`), resolve `origin_cid = self._ws_to_cid[ws]`, record `self.chat_origin[name] = origin_cid`, and pass `origin_cid` to `_run_chat_turn` and `_steer_followup`.
- **Targeted delivery (private to `origin_cid`):** `chat_reply`, `chat_status`, `chat_tool`, `chat_state`, `chat_model_loading` all call `await self._ext_send(frame, client_id=origin_cid)`. Browser B never sees Browser A's chat stream, tool output, or completion toast.
- **Per-client `pending_done`:** Stored in `client.pending_done[session]` and replayed only when THAT `client_id` reconnects (`< 300s` fresh).
- **Direct RPC replies:** `chat_list` → `chat_tasks`, `chat_history` → `chat_history_result`, `chat_models` → `model_catalog`, `chat_rename`, `chat_delete` continue answering on the requesting `ws`; `task_cwd_set` answers via `_ext_send(..., client_id=origin_cid)` (so it works whether sent over `panel_ws` or `ext_ws`).
- **Global state broadcast:** `chat_default_agent` (`chat_default_set`) broadcasts to all connected clients so every open panel's `⚑` default indicator stays synchronized.
- **Cross-browser steer of a live task:** If Browser B sends a steer for task `X` while Browser A owns `chat_origin[X]`, send `{"t": "chat_state", "running": False, "session": X}` to Browser A (clearing A's toolbar `⏹` badge), re-bind `chat_origin[X] = B`, and stream the steered follow-up turn to Browser B.
- **Per-client `active_tab` & `[Panel context]` injection:**
  - `active_tab` moves to `client.active_tab`. `_run_chat_turn` checks `at["tabId"] in client.tabs` and `client.tab_mode`.
  - When `connected_count == 1`: `[Panel context: user is viewing tab 42 "Title" (url) — attached]` (byte-identical to today).
  - When `connected_count >= 2`: `[Panel context: browser "Work profile" (client: work-profile), user is viewing tab work-profile/42 "Title" (url) — attached]`.
  - `turns.py:spawn_env(name, client_id=...)` sets `HAPI_CLIENT=<origin_cid>` in the spawned process environment (when non-empty), giving direct CLI runners zero-friction routing to the user's current browser while the prompt context line ensures daemonized backends (see Risks) still know the exact `client` / `tabRef`.
- **Panel UI when N >= 2 (`extension/panel.js`, `extension/options.js`):**
  - Panel header displays a compact browser pill (e.g., `Work profile · 2 connected`, populated from `welcome.client` + `welcome.connected_browsers`) so the user knows which browser's tabs/approvals this panel controls.
  - Each panel's tab list, journal, and approval cards remain strictly local to its own Chrome SW (already true in `background.js`), eliminating cross-browser visual clutter.
  - `options.js:380-394` updates copy from single-slot framing while still surfacing `slot_busy` if the bridge returns `4402` (e.g. `HAPI_MAX_CLIENTS` reached).

---

### 8. Failure modes & auditability

| Failure mode | Handling in this design |
|---|---|
| **Browser A vanishes mid-op; Browser B healthy** | `handler` `finally` pops only `clients["A"].inflight_rids` and immediately sends `result {ok:false, code:"client_disconnected"}` to those CLIs (no 45s hang). Browser B's ops, tabs, and leases are untouched. |
| **Partial announce (SW dies mid-burst)** | `clients["A"].announce_done` stays `False`; `_reconcile_tabs` checks `client.ws is None` and skips (`tab_reconcile_skipped`) without pruning. Next reconnect increments `client.reconcile_gen` and starts a fresh snapshot. |
| **Reconnect storm on Browser B** | Only `clients["B"].reconcile_gen` / `reconcile_task` / `inflight_rids` churn. Browser A's registry and ops are isolated. |
| **Mis-addressing (wrong browser clicked)** | Strict rejection (`ambiguous_client`) on bare `tabId` / `open_tab` / `notify` whenever `N >= 2`; `ambiguous_label` on duplicate labels; cross-client `result` validation (`result_client_mismatch`); approval `pending` prints target browser label. |
| **Duplicate `eval` handle (`ev_42_loop`) across 2 browsers** | `_eval_handle_owners[handle]` is a `set[str]`; `len > 1` without explicit `--client` fails with `ambiguous_client` instead of cancelling the wrong browser's eval. |
| **Revoked browser stays connected** | `revoke` scans `self.clients.values()` for `cred_verifier in gone` and actively closes both `client.ws` and `client.panel_ws` with `4401 "credential revoked"`. |
| **Audit log (`--log-file` JSONL)** | Every extension/tab/op/lease/gate/reconcile/panel event includes additive `client_id` (and `client_label` on connect/disconnect/rename/refuse/reconcile). |

---

## Alternatives considered

| Decision | Option | Pros | Cons | Verdict |
|---|---|---|---|---|
| **Tab addressing UX** | **A. `--client` + composite `slug/tabId` + strict when N>=2** | Zero-config when N=1; one-arg copy-paste (`tabRef`) AND ergonomic `--client` / `HAPI_CLIENT`; eliminates TOCTOU wrong-browser clicks; MCP stays strict-schema (`tab: int, client?: str`). | Slightly more verbose when N>=2 if user doesn't set `HAPI_CLIENT` or use `tabRef`. | **Chosen** |
| | B. Composite `tabId` strings everywhere (replace integer `tabId`) | Single identifier everywhere; never ambiguous. | Breaks every existing CLI script, MCP `integer` schema, `selftest.py`, `tests_multicli.py`, `tests_live_smoke.py`, and pre-feature clients. | **Rejected** (violates additive wire constraint) |
| | C. Bare `tabId` auto-resolved if unique across browsers, error only on integer collision | Fewer flags when N>=2 and tabIds happen not to collide. | Dangerous TOCTOU: if Browser A closes tab 42 and Browser B opens tab 42, a retry clicks the wrong profile silently; still doesn't solve `open_tab`/`notify`. | **Rejected** (unsafe mis-addressing failure mode) |
| | D. Bridge-minted synthetic global integer tab IDs (remap on wire) | Preserves integer `tabId` with no collisions. | Breaks mental model & debugging (bridge id ≠ Chrome id ≠ `ev_<tabId>_*` handles ≠ panel `active_tab` ≠ extension logs); loses stability across bridge restarts. | **Rejected** |
| **Policy surfaces (`gate`, `tab_mode`, `leases`)** | **A. Per-client `gate`, `tab_mode` (with `TAB_MODE` env floor), `leases`; global `TokenStore` / lockout** | Preserves trust boundaries between profiles/machines; prevents policy downgrade; prevents cross-browser lease collisions; preserves global brute-force lockout. | Slightly larger `status` payload (`ext_clients[]`). | **Chosen** |
| | B. Global `tab_mode` and global merged `gate.allowlist` | Simpler `Bridge` state. | **Security regression:** a permissive profile disables isolation or allowlists origins for a sensitive profile. | **Rejected** |
| **Chat relay routing** | **A. Originating-client affinity (`chat_origin[session]`) + targeted `_ext_send` + global `chat_default_set` broadcast** | Private turns stay on the browser that asked; no duplicate completion toasts/TTS on idle machines; `pending_done` replays to the right browser. | A user watching the same task on two monitors only sees live streaming on the browser that initiated/steered the turn (can pull history after). | **Chosen** |
| | B. Broadcast all chat frames to every connected browser | Both monitors stream live simultaneously. | Leaks private chat/tool output across browsers/machines, double-fires TTS (`panel.js:1665`) and completion toasts, confuses toolbar `⏹` badge state. | **Rejected** |
| **Legacy (no-`client_id`) extensions** | **A. Reserved `"__legacy__"` slot (1 max, isolated from named clients)** | Pre-0.9.89 extensions and `selftest.py` keep working; never evicts modern browsers. | Two un-updated pre-0.9.89 extensions still replace each other with `4000` (same as today). | **Chosen** |
| | B. Assign random ephemeral `client_id` per connection on bridge | Multiple legacy browsers could connect. | Breaks SW-restart identity: every blink creates a new ghost client + leaks tabs for 30 min and breaks v0.9.88 reconcile. | **Rejected** |

---

## Milestones

| Milestone | Scope & files | Rough effort | What it unlocks (independently shippable) |
|---|---|---|---|
| **M1: Bridge multi-client core** | `bridge/server.py` (`ExtClient`, `self.clients`, `_ws_to_cid`, `InFlightOp`, per-client tabs/leases/reconcile/gate/tab_mode/keepalive, `_resolve_client`, additive `status`/`tabs`/`run`, `HAPI_MAX_CLIENTS`, live revoke kick, N=1 compat properties) + `tests_multi_browser.py` + `tests_multi_ext.py` update for `HAPI_MAX_CLIENTS=1` | **2–3 days** | Multiple Chrome browsers (v0.9.89–v0.9.91, zero extension changes!) connect to one bridge concurrently without 4402 wars; N=1 is byte-compatible; mid-op browser death fails fast without hurting peers. |
| **M2: First-class addressing (CLI, MCP, Batch)** | `bridge/hapi_cli.py` (`--client`, `HAPI_CLIENT`, composite `--tab <client>/<id>`, structured error keys, client-attributed `pending` message), `bridge/hapi_mcp.py` (optional `client` arg on all browser tools + defensive `tabRef` parse), `bridge/hapi_batch.py` (batch-level + per-step `client`), `tests_hapi_mcp.py`, `tests_batch.py` | **1–2 days** | Humans and AI agents can cleanly inspect and drive multiple browsers through CLI, MCP, and batch mode. |
| **M3: Multi-browser chat relay, panel & extension polish** | `bridge/server.py` (per-client `panel_ws`, `active_tab`, `pending_done`, `chat_origin` affinity, cross-browser steer handoff), `bridge/turns.py` (`spawn_env(..., client_id)` → `HAPI_CLIENT`), `extension/panel.js` (`client_id` on panel hello, header browser pill), `extension/offscreen.js` (`client_id`/`label` on hello), `extension/options.js` (multi-browser copy) | **2 days** | Multiple side panels chat concurrently with isolated streams, active-tab anchoring, and auto-targeted `HAPI_CLIENT` / `[Panel context]`; offscreen-mode Chrome builds gain stable identity. |
| **M4: Live two-Chrome E2E proof & docs** | `e2e_multi_chrome.py` (two headless Chromium profiles against one isolated bridge), `README.md`, `AGENTS.md` | **1 day** | End-to-end live verification across two real Chrome instances + updated agent operating instructions. |

---

## Risks & open questions

1. **UNVERIFIED — Persistent gateway daemon env propagation (`bridge/gateway_turn_runner.py`, `bridge/server.py:1528`):**
   `bridge/turns.py:spawn_env` (`turns.py:685-694`) passes env vars to the spawned runner process, and `gateway_turn_runner.py:284` reads `HAPI_TASK`, but Hermes runs a long-lived multiplexed gateway daemon (`server.py:1528`). It is **UNVERIFIED** whether `HAPI_CLIENT` placed in `spawn_env()` propagates into shell/tool calls executed by that persistent gateway daemon.
   - *How to settle:* Inspect `bridge/gateway_turn_runner.py` (full file) and test whether a tool call inside a Hermes gateway turn sees an env var set on the runner subprocess.
   - *Mitigation built into this design:* Do NOT depend solely on `HAPI_CLIENT` — the `[Panel context: browser "Work profile" (client: work-profile), tab work-profile/42 ...]` line injected into the prompt works for every backend (including daemonized gateways).
2. **UNVERIFIED — External scripts / Hermes skill prompts parsing `hapi list` or `hapi status`:**
   We verified `selftest.py`, `tests_multicli.py`, and `tests_live_smoke.py` in this repo, but any external Hermes skill prompt or user automation outside the repo (e.g. `~/.hermes/` skills) is **UNVERIFIED**.
   - *How to settle:* Grep external Hermes skill files / automation scripts for `hapi_cli.py`, `ext_client`, `tab_leases`, and `list`.
   - *Mitigation:* All wire changes are strictly additive; N=1 preserves every existing top-level key and `tabId: int`.
3. **UNVERIFIED — Cold-install race between `background.js:ensureClientId()` and `panel.js:ctlConnect()`:**
   `extension/background.js:3669` runs `ensureClientId()` inside an async boot IIFE; if the side panel opens before SW boot writes `hapi.clientId` to `chrome.storage.local`, `panel.js:95` could read `cfg.clientId === undefined`.
   - *How to settle:* Test cold install with side panel opened immediately, and have `panel.js:ctlConnect()` fall back to `chrome.runtime.sendMessage({cmd: "status"})` (which awaits `ensureClientId()` at `background.js:3416`) when `cfg.clientId` is missing.
4. **Open design question — `tests_multi_ext.py` contract evolution:**
   `tests_multi_ext.py` T1 (`tests_multi_ext.py:141-167`) asserts that a second distinct `client_id` is refused with `4402` by default (v0.9.89's single-slot contract). Under this feature, the default becomes multi-client (`HAPI_MAX_CLIENTS=16`) and `4402` fires when the cap is reached (or when `HAPI_MAX_CLIENTS=1`). Confirm with maintainer whether `tests_multi_ext.py` should explicitly configure `br.max_clients = 1` to keep guarding the `4402` refusal path while `tests_multi_browser.py` guards concurrent coexistence.
5. **Open UX question — `hapi_mcp.py` schema token budget:**
   Adding optional `client` to 30+ MCP tool schemas adds ~450–600 tokens to `HAPI_MCP_TOOLSET=full` (`hapi_mcp.py:275-279` tracks measured token budgets). Keeping the description ultra-terse (`"Browser label/slug/id (if >1 connected)"`) bounds the overhead to ~250 tokens; `HAPI_MCP_TOOLSET=batch` stays minimal.

---

## Test plan

### Unit harnesses (in-memory `FakeWS` driving real `bridge/server.py:Bridge`)

#### 1. New `tests_multi_browser.py` (modeled on `tests_multi_ext.py` & `tests_stale_tabs.py`)
Every check below **demonstrably fails against HEAD `5f16e93`** (failure mode noted in brackets):
1. **Concurrent coexistence:** Connect `cid-work` ("Work profile") and `cid-personal` ("Personal") → both sockets remain open, `status.connected_count == 2`, both appear in `status.ext_clients`. *[Pre-feature fails: 2nd socket closed with `4402`.]*
2. **Tab ID collision isolation:** Both browsers attach integer `tabId: 101` with different titles/URLs → `list_tabs()` returns 2 entries with distinct `clientId`/`tabRef` (`work-profile/101`, `personal/101`), neither overwrites the other. *[Pre-feature fails: 2nd browser refused; even if accepted, `br.tabs[101]` collides.]*
3. **Explicit & composite routing:** Concurrent CLIs send `get_text` via `{"client": "Work profile", "tabId": 101}` and `{"tabId": "personal/101"}` → each lands on its exact `FakeWS` with integer `tabId: 101` and returns to its originating CLI socket. *[Pre-feature fails: bridge ignores `client`, fails string `tabId`, has one `ext_ws`.]*
4. **Strict ambiguity rejection (N >= 2):** Bare `{"tabId": 101}` (and `open_tab` / `notify` with no `client`) returns `ok: false, code: "ambiguous_client"` with both clients listed; bare `{"tabId": 999}` existing only on Work ALSO returns `ambiguous_client` (no TOCTOU guess). *[Pre-feature fails: no `ambiguous_client` code.]*
5. **Duplicate label disambiguation:** Two browsers both labelled `"Chrome"` → `--client Chrome` fails with `code: "ambiguous_label"` listing both `client_id`s and disambiguated slugs (`chrome-<id4>`), while addressing by `client_id` or disambiguated slug succeeds. *[Pre-feature fails: 2nd browser refused.]*
6. **Zero-config N=1 fast path:** With only 1 browser connected, bare `{"tabId": 101}`, `open_tab`, and `status` legacy fields (`ext_connected`, `ext_client`, `gate`, `tab_leases`) work unchanged.
7. **Mid-op browser death isolation:** CLI1 sends op to Work, CLI2 sends op to Personal; close Work's `FakeWS` → CLI1 immediately receives `result {ok: false, code: "client_disconnected"}` (<200ms, no 45s hang), while Personal replies to CLI2 and succeeds. *[Pre-feature fails: no fail-fast on disconnect; single `ext_ws`.]*
8. **Cross-client result spoofing guard:** CLI1 sends op `rid-A` to Work; Personal sends `{"t":"result","id":"rid-A","ok":true,"data":"forged"}` → bridge drops it, logs `result_client_mismatch`, and delivers Work's genuine result to CLI1. *[Pre-feature fails: no `client_id` check on `result`.]*
9. **Per-client v0.9.88 reconcile isolation:** Work attaches `{101, 102}`, Personal attaches `{101, 102}`. Personal disconnects, reconnects, re-announces only `{102}` + `announce_done(1)` → Personal's `101` is pruned; Work's `{101, 102}` remain intact. Repeat with 5x rapid reconnect storm on Personal → Work's tabs and live ops unaffected. *[Pre-feature fails: single `_reconcile_cands` / `ext_ws`.]*
10. **Per-client policy isolation:** Work is `tab_mode: "isolated"`, `gate: ask`; Personal connects with `tab_mode: "shared"`, `gate: auto` → Work still rejects cross-agent ops (`reason="agent_isolation"`), `status.ext_clients` reports each gate independently, and `taskA` leasing tab `101` on Work does not block `taskB` on Personal's tab `101`. *[Pre-feature fails: single `self.tab_mode`, `self.gate_state`, `self.tab_leases`.]*
11. **Per-client chat relay & panel binding:** Work and Personal both connect `role: "panel"` with their `client_id`s (neither gets `4000`). Work starts a chat turn with `active_tab: 101`; Personal sends `active_tab: 202` → `chat_reply`/`chat_status`/`chat_state` arrive ONLY on Work's ext socket, never Personal's; Work's `[Panel context]` stays anchored to Work's tab `101`; `pending_done` on Work disconnect replays ONLY on Work reconnect. *[Pre-feature fails: 2nd panel kicked `4000`; single `active_tab`/`ext_ws`/`pending_done`.]*
12. **Live revoke kick:** `revoke --client "Work profile"` closes Work's live `ext` and `panel` WS with `4401` while Personal stays connected. *[Pre-feature fails: `revoke` does not close live sockets.]*
13. **Legacy & cap=1 compatibility + RFC 6455 cap:** Pre-0.9.89 hello (no `client_id`) lands in `"__legacy__"` without kicking a named browser; `max_clients = 1` refuses 2nd browser with `4402` and `len(reason.encode("utf-8")) <= 123` even with 40-char multibyte UTF-8 labels.
14. **Async eval handle routing:** Work runs `eval --async` returning `ev_101_loop`; bare `eval_status --handle ev_101_loop` routes to Work; if Personal also returns `ev_101_loop`, bare `eval_status` returns `ambiguous_client` while `--client Personal` routes cleanly. *[Pre-feature fails: no handle-owner map.]*

#### 2. Existing unit suites updated/verified
- `tests_hapi_mcp.py`: verify optional `client` passes through every tool builder + `hapi_batch`, and `ambiguous_client` surfaces structured JSON on `isError: true`.
- `tests_batch.py`: verify top-level `client` default, per-step `client` override, and composite `tab: "work/42"`.
- `tests_multi_ext.py`: pin `br.max_clients = 1` for T1–T5 to keep guarding single-slot `4402` refusal semantics.
- `tests_stale_tabs.py`, `tests_pairing.py`, `tests_chat_relay.py`, `selftest.py`: must remain 100% green without relaxing assertions.

### Live proof (two real Chrome instances)

Build `e2e_multi_chrome.py` on the existing `e2e_chrome.py` pattern (which spawns an isolated bridge on `127.0.0.1:16320` so production `:16319` is never touched):
1. Start isolated test bridge on `:16320` + local HTTP server serving `/a` (`"BROWSER A PAGE"`) and `/b` (`"BROWSER B PAGE"`).
2. Mint two one-time codes via `hapi_cli.py invite --label "Browser A"` and `--label "Browser B"`.
3. Launch **two** independent Chromium instances (`--headless=new --user-data-dir=/tmp/hapi-e2e-a --remote-debugging-port=9333` and `/tmp/hapi-e2e-b` on `:9334`), both loading the extension, pairing with their respective invite codes, and attaching `/a` and `/b`.
4. **Verify pre-feature failure:** Running this script against `5f16e93` immediately fails at step 3 because Browser B's SW receives close `4402` (`"another browser is connected (Browser A)..."`) and never appears in `hapi status`.
5. **Post-feature assertions:**
   - `hapi status` reports `connected_count == 2` and both paired labels.
   - Bare `hapi get_text --tab <idA>` exits `1` with JSON `code: "ambiguous_client"`.
   - Concurrent `hapi get_text --client "Browser A" --tab <idA>` and `hapi get_text --tab browser-b/<idB>` (mirroring `tests_multicli.py`) both exit `0` returning `"BROWSER A PAGE"` and `"BROWSER B PAGE"` respectively.
   - `hapi open --client browser-b --url http://127.0.0.1:<port>/b` opens and attaches a new tab in Browser B only; Browser A's tab count is unchanged.
   - `SIGKILL` Browser B mid-`wait_for` → CLI targeting B fails fast (`client_disconnected`) in <2s while a simultaneous `get_text` on Browser A exits `0`.
   - Restart Browser B with one fewer tab → Browser B's ghost tab prunes via v0.9.88 reconcile while Browser A's tabs remain untouched.
6. **Real-world two-machine smoke (manual deploy gate):** Pair a second Chrome profile (or Linux Chrome alongside the user's Windows Chrome) against production `:16319`, open both side panels, verify independent `active_tab` anchoring, independent approval gates (`ask` on one, `auto` on the other), and concurrent `hapi_cli.py` + MCP driving.
