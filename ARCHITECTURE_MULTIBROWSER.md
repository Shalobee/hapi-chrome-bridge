# Multi-browser simultaneous connections — CONSOLIDATED design (best of two architects)

Two independent design passes were run against HEAD `5f16e93` with an identical brief:
- `ARCH_agy_v1.md` — Antigravity (52 KB)
- `ARCH_claude_v1.md` — Claude Code (38 KB)

Both reports were verified against the live code before adoption (every load-bearing `file:symbol`
claim spot-checked). Where they agree, confidence is high. Where they disagree, the row says who
won and by what consequence. Effort numbers are the two reports' merged estimates.

## Bugs both/one found that pre-date the feature (verified real → fixed in M0, ship regardless)

| Bug | Evidence (verified) | Found by |
|---|---|---|
| `_tab_req` emits `"required": ["tab","tab"]` → strict MCP clients reject 12 `hapi_*` tools | `hapi_mcp.py:_tab_req` default `req_extra=("tab",)` + `list(req_extra) + ["tab"]` | Claude (confirmed by its own client's schema error) |
| Late `result` frames misroute to the MOST RECENT CLI | hello clears `cli_pending`/`cli_ws_by_rid` globally (`server.py:683-684`); unknown rid → `or self.cli_ws` (`server.py:988,1003`); extension `swQueue` flushes across reconnect | Claude |
| `revoke` never disconnects a live socket (`_ext_credential` recorded, never enforced) | `server.py:645` | agy + Claude |
| A pre-0.9.89 hello (no `client_id`) evicts a modern extension's slot | v0.9.89 compat fall-through (comment in code) | Claude |
| `offscreen.js:79` and `panel.js:101` hellos carry no `client_id` | both lines checked | agy (+ Claude for panel-eviction-fight consequence) |
| Close reasons: only the 4402 site byte-truncates to 123 | single inline site | both → shared `_close()` helper |

## Core model (unanimous)

`ExtClient` record per browser install, **outliving its socket** (keeps the 2026-10-27
never-clear-the-registry rule), keyed by `client_id` (or `_legacy` for pre-0.9.89 hellos):

- `Bridge.ext_clients: dict[key, ExtClient]` + `Bridge._ext_by_ws: dict[ws, ExtClient]` (O(1) is_ext + sender).
- Moved **per record**: `ws`, `panel_ws`, `tabs`, `tab_leases` (keyed `(key, tab_id)`), `tab_mode`,
  `gate_state`, `active_tab`, `pending_done`, `last_seen/connected_at/disconnected_at`, and the full
  v0.9.88 reconcile state (`reconcile_gen/floor/cands`, `last_attach_at`, `announce_done`, `reconcile_task`)
  — reconcile body stays line-for-line, only its state moves.
- Per-record 30-min TTL prune (today prunes every browser's tabs).
- GC of disconnected records after 30 min, only when N≥2 (N=1 behavior untouched).
- N=1 compatibility properties (`ext_ws` incl. setter — `tests_chat_relay.py` assigns it —,
  `ext_client`, `tabs`, `tab_leases`, `tab_mode`, `gate_state`, `_reconcile_task`) delegate to the
  sole/primary record so all existing suites run unmodified.
- Why per-record dicts, not one flat `(cid,tabId)` map (unanimous, both reports gave the same
  reason): reconcile/TTL/GC are per-browser; per-record dicts make cross-browser damage structural,
  not a filter someone forgets later.

## Socket rules

1. Same `key` reconnect → `4000` replace own socket (SW-restart path, semantics unchanged); replaced
   sockets enter a short draining state so their late `swQueue` results still route (Claude).
2. New `key` → coexist up to `HAPI_MAX_BROWSERS` (env). At cap: `4402` with reason naming the holder
   (cap==1 → exactly v0.9.89's text) or the limit. `4402` keeps its meaning; v0.9.89+ extensions
   already back off 30 s.
3. Paired-credential hello with empty `client_id` → adopt the enrolled id (agy); fully-legacy hello →
   `_legacy` slot which replaces only `_legacy` and never a named client (both).
4. Disconnect: clear `rec.ws` only; keep tabs; fail-fast that record's in-flight ops (see routing).
5. `revoke` also closes the live ext+panel sockets `4401 "credential revoked"` (both).
6. Every close goes through `_close(ws, code, why)` with the 123-byte cap helper (both).

## Addressing (merged; the one real disagreement, adjudicated)

- Selector forms (unanimous): `--client <ref>` (CLI, before or after subcommand), `client` field
  (wire/MCP/batch per-step), composite tab ref `<slug>/<tabId>` (split on **last** `/`), env
  `HAPI_CLIENT`. `--tab`/MCP `tab` stays **integer** on the wire; MCP schema keeps `tab: integer` +
  optional `client: string` (both rejected union types — strict validators choke).
- Slug: label → lowercase `[a-z0-9-]+`; collisions disambiguate BOTH sides with `-<id4>` (agy).
- Ref resolution (unanimous): exact id → slug → label → unique id-prefix ≥4; multi-match
  `ambiguous_label`, zero `unknown_client`, known-but-disconnected `client_disconnected` — all with a
  machine-readable `clients: [...]` array (both).
- **N≥2 bare `tabId` on tab-scoped ops: REJECT with `ambiguous_client` — always, even when the id
  currently matches exactly one browser. (agy's strict rule wins over Claude's unique-match fallback.)**
  Deciding consequence: TOCTOU mis-addressing — browser A closes tab 42, browser B opens tab 42, a
  retry clicks the wrong signed-in profile. Claude itself flagged this as its top residual risk and
  proposed strict mode as the fix; making it the default removes the class instead of documenting it.
  Claude's escape hatch survives as opt-OUT env `HAPI_TAB_ADDRESSING=lenient`.
- Ext-level ops (`open_tab`, `notify`, `group_state`) with no selector: single browser → it; else the
  op's `owner` (HAPI_TASK) bound via `task_client[task]=key` (Claude's mechanism — works for every
  backend with zero runner changes; agy's `spawn_env` HAPI_CLIENT injection was self-marked
  UNVERIFIED through the gateway daemon, so it is demoted to a later convenience); else `needs_client`.
- Eval handles: `eval_handles[handle] = key` recorded on `eval --async` results (both); ambiguous/unknown
  handle with N≥2 → `needs_client`; `<slug>/<handle>` accepted and prefix-stripped by the bridge (zero SW change).
- New CLI verb: `hapi browsers` (Claude) — table of slug/label/connected/tabs/gate/idle.

## Op correlation (merged)

- `run` forwards to `rec.ws` only; `rid_client[rid] = key` (+ op/cli_ws — agy's InFlightOp fields);
  ext result frames accepted only from the rid's owner browser, else dropped + `result_wrong_client`
  event (both, same name chosen independently).
- A hello no longer clears other browsers' (nor even its own) pending map. rids stay routable across
  that browser's reconnect with `EXT_OP_GRACE_S = 15`; past grace → synthetic
  `{ok:false, code:"browser_disconnected", error:"op may or may not have run; check state"}` (Claude)
  — this also fixes the pre-existing single-browser swQueue misroute and the silent 45 s timeout.
- Unknown rid: fallback to `cli_ws` ONLY when N==1 (today's behavior); N>1 drop + log (agy).
- Per-browser keepalive loop over `rec.last_seen` (45 s stale guard, 75/300 s `4503` force-close);
  N==1 costs one iteration (both).

## Policy surfaces (unanimous, and security-motivated)

| Surface | Scope | Consequence |
|---|---|---|
| Approval gate (mode + allowlist) | per-browser (already enforced extension-side; bridge mirror per record) | trust for bank.com in profile A never leaks to B; approval card appears in the owning browser — `pending` gains `client`/`client_label`, CLI prints "awaiting approval in 'Home'"; 60 s auto-reject fails closed |
| `tab_mode` | per-browser + `TAB_MODE` env floor | B connecting `shared` cannot strip A's isolation (agy's floor) |
| Leases | `(client, tab_id)`; owners global | no cross-browser lease collision/theft; `_release_task_leases` sweeps all records |
| Credentials/pairing/lockout | global (v0.9.90/91 unchanged) | attacker cannot dodge the 3-strike lockout across client ids |
| Backends/default agent/TASKS_FILE | global | turns run on the bridge host, not in Chrome |
| `HAPI_MAX_BROWSERS` | global | caps signed-in surface exposure |

## Chat relay & panel (merged)

- `panel.js` hello gains `client_id` (storage `hapi.clientId`; cold-boot fallback via SW `status`
  message — agy's race note); panels stored per record, replace-same-browser only; legacy panel →
  `_legacy` panel slot. Fixes the (code-verified) panel eviction fight: today a second browser's
  panel evicts the first's even while its SW was refused 4402.
- Turn origin: chat sender socket → record; `task_client[task] = key` doubles as the default-browser
  binding for that task's CLI ops (Claude). `_ext_send(frame, client=key)` resolves that record's
  CURRENT socket at send time (keeps v0.9.1 turn-survives-reconnect).
- `chat_reply/status/tool/state/model_loading` private to origin; `chat_default_set` broadcasts to all;
  steer re-binds origin to the steering browser and clears the old badge (both); `pending_done` per record.
- `[Panel context: …]` byte-identical while N==1-ever; else `tab work/5 (browser "Work profile")`.
- Panel header pill "Work profile · 2 connected"; task list stays global, remote tasks show `running (Home)` via additive `chat_state.origin_label`.

## Status & audit (merged)

- Every legacy `status` key preserved, computed from the primary record (N≤1 output byte-identical);
  additive `connected_count`, `ext_clients[]` (per-client tabs/gate/leases/idle/inflight), `ext_refusals[]` ring;
  `tab_leases` keys become refs only when N>1 (agy's `tab_leases_v2` dropped — one key scheme, fewer concepts).
- Every existing event gains `client`; new events: `result_wrong_client`, `op_orphaned`,
  `ext_record_gc`, `ext_reconnect_storm` (>10 self-replaces in 60 s — Claude's cloned-profile tell),
  `client_kicked` (revoke), `cred_mismatch`/`pairing_locked` already exist.

## Alternatives both rejected (high confidence)

Globally remapped synthetic tab ids (rewrite surface in `ev_<tabId>_*` handles, open_tab payloads,
panel active_tab, restart stability); composite-ref-only (breaks zero-config + every existing example);
one-bridge-per-port status quo (the workaround being removed); bridge-wide shared gate/allowlist
(cross-profile trust leak); binding the client at CLI hello time (CLIs are one-shot; batch steps mix
browsers); ephemeral bridge-minted ids for legacy hellos (breaks SW-restart identity + reconcile).

## Milestones (Claude's phasing + agy's test rigor; ~11-13 engineering days)

| # | Scope | Effort | Ships |
|---|---|---|---|
| **M0** | The verified pre-existing bugs: `_tab_req` dup-required (restores 12 MCP tools), `_close()` byte-cap helper everywhere, per-rid routing across reconnect (fixes swQueue misroute + silent timeout at N=1) | 0.5-1 d | standalone bugfix release |
| **M1** | `ExtClient` refactor, `HAPI_MAX_BROWSERS=1` default (v0.9.89 contract byte-identical), per-record reconcile/TTL/gate/keepalive, compat properties, result-sender validation, `browser_disconnected`, additive `ext_clients`, `_legacy` slot | 3-4 d | invisible; all suites pass unmodified |
| **M2** | Addressing: refs/`--client`/`HAPI_CLIENT`/`task_client`/eval-handle map, error codes, `hapi browsers`, MCP+batch `client`, per-key leases, revoke kicks sockets, `HAPI_MAX_BROWSERS>1` opt-in | 3 d | **CLI/MCP agents drive several browsers (opt-in)** |
| **M3** | Panel/offscreen hello `client_id`, per-browser panel slots, turn-origin relay, per-browser active_tab/Panel context, header pill | 3 d | panel chat from any browser |
| **M4** | Live two-Chrome proof, default cap → 4, README/AGENTS (retire the one-browser paragraph), cloned-profile `4406 duplicate client_id` (regen id on id-clash across peers), storm telemetry | 1-2 d | GA |

## Merged test plan (each fails pre-feature unless marked)

New `tests_multi_browser.py` (FakeWS harness per tests_multi_ext.py pattern) ~16 checks: coexistence
(cap 4) / same-key replace isolation / tabId-collision both retained with refs / explicit+composite
routing lands on the right FakeWS / forged cross-client result dropped / strict `ambiguous_client`
even for currently-unique bare ints / duplicate labels → `ambiguous_label` + disambiguated slugs /
mid-op death isolation with grace period / **N=1 swQueue reconnect result reaches the ORIGINATING
CLI (fails at N=1 today — pins the pre-existing bug)** / golden byte-identical forwarded frame at
N=1 (regression guard) / reconcile storm isolation / per-browser gate+tab_mode+leases / relay privacy +
panel slots / revoke kick / legacy coexist / `HAPI_MAX_BROWSERS=1` → `tests_multi_ext.py` passes
unmodified (pins old contract) / every close reason ≤123 bytes incl. multibyte labels.
Ref-parser table; `tools/list` no-dup-required gate; existing suites (stale_tabs, chat_relay,
pairing, multicli, hapi_mcp, batch, node suites) run unmodified at every milestone.
Live proof `tests_live_multi_browser.py`: two real Chromes (separate `--user-data-dir`; second machine
if handy) both paired; `hapi browsers`; concurrent ops per ref; SIGKILL one mid-`wait_for` → peer
untouched; SW stop → `tab_reconcile client=A` only; per-browser gate demo (ask vs auto); re-run with
cap=1 → v0.9.89 refusal (rollback proof); the run itself measures whether Chrome ever collides tab ids.

## Open questions (both reports' unresolved, with the settling move)

1. Chrome tabId collision frequency across instances — measured by the M4 live run over time; design is safe either way.
2. Cloned profile dirs sharing `chrome.storage.local` → same `client_id` → 4000 war (same as today);
   `4406` + client-side regen in M4; settle by copying a profile dir and testing.
3. `e2e_chrome.py` dual-instance capability — read it before writing the M4 script.
4. MCP token budget: `client` param on ~30 schemas ≈ +250-600 tokens in toolset `full` (agy measured
   discipline); terse description "Browser label/slug/id (if >1 connected)"; `batch` toolset unaffected.
5. External skills/automation parsing `hapi list`/`status` — all changes additive + N=1 byte-identical;
   grep `~/.hermes/skills` for `hapi_cli` before M2 (this chat's own Hapi skill gets updated in M4).
