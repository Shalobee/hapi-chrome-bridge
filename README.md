# Hapi Chrome Bridge

![License: MIT](https://img.shields.io/badge/license-MIT-blue) ![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-yellowgreen) ![Python](https://img.shields.io/badge/Python-3.10%2B-green) ![Host permissions](https://img.shields.io/badge/host%20permissions-none-brightgreen)

A fully self-written MV3 Chrome extension + local Python bridge so an AI agent can drive **tabs you explicitly attach** in your real, signed-in browser — with a two-way chat panel, multi-agent routing, per-agent tab isolation, and an approval gate. No third-party code, no host permissions of any kind, no minified worker, no data declarations beyond what the feature requires.

Input is delivered via `chrome.debugger` (CDP) — the same mechanism Claude in Chrome uses — so clicks/keys are **genuinely trusted** (`isTrusted: true`) and React/CSP-strict apps (Canva, YouTube Studio, most consoles) actually accept them. `eval` runs via CDP `Runtime.evaluate`, which is CSP-proof.

## See it in action

| The side panel **mid-turn** — every tool call streams live with timings | The **approval gate** — every state-changing op waits for your click |
|---|---|
| ![mid-turn](assets/readme/panel-working.png) | ![approval card](assets/readme/panel-gate.png) |
| ![completed turn](assets/readme/panel-chat.png) | ![attach popup](assets/readme/popup-attach.png) |

*Captured on Linux/Chromium with the real extension driving a local demo page (scripted agent replies, sample data — no real accounts involved). The middle-right card is the whole philosophy: the agent found the button, and **you** decide whether it gets clicked.*

## Quickstart

```bash
# 1) bridge host — any Linux box (a Raspberry Pi is plenty)
git clone https://github.com/Shalobee/hapi-chrome-bridge && cd hapi-chrome-bridge
scripts/install_bridge.sh          # checks deps, installs the service, mints a token, prints next steps

# 2) browser machine — chrome://extensions → Developer mode → "Load unpacked" → the extension/ dir
#    then the extension's Options page: bridge ws:// URL + the token the installer printed
```

That's it: open the popup, attach a tab, and message your agent from the side panel.

## Download

- **Latest release (recommended):** grab `hapi-chrome-bridge-v<version>.tar.gz` from [Releases](../../releases) — it is the exact audited bundle (extension + bridge + installer + full test suites) with a published sha256.
- **Or clone:** `git clone https://github.com/Shalobee/hapi-chrome-bridge.git` — same tracked files; the tarball additionally carries a CHANGELOG copy and is what the changelog's box marker (a package icon) refers to.

Then follow [INSTALL.md](INSTALL.md) (5 minutes: bridge host = any Linux box, browser machine = Chrome), or hand `docs/AI_INSTALL_PROMPT.md` to your coding agent and let it install both sides.

## What it does

- **Attach/detach tabs** from the popup or side panel — the agent can drive *only* attached tabs (per-tab consent; detach = undrivable immediately).
- **Two-way chat**: persistent named tasks in a Chrome side panel with streaming replies, mid-turn stop, and steer (interrupt + redirect while it works).
- **Multi-agent routing**: every backend is loaded at boot from a declarative YAML (`bridge/backends/`); each task routes to its stamped agent. Ships with **Hermes Agent** (resident gateway transport — no per-send cold start) and **opencode**. Add your own agent by dropping one file in; nothing else changes.
- **Per-agent tab isolation**: each agent drives only the tabs in its own Chrome group (lazily created, colored + titled per agent). "Shared" mode is an opt-in toggle in the gear menu.
- **Approval gate**: state-changing ops (including `eval`, `upload_file`, `drag`, `open_tab`) can run behind an Approve/Reject card ("ask first", 60s auto-reject), with a per-site whitelist ("always allow this site").
- **Model picker** with live catalog + auto-load (LM Studio native API, OpenRouter/Gemini/Ollama caches); picks are per-agent.

## Architecture

```
┌────────────── Your PC — Chrome ──────────────┐      ┌──────── Agent host (any Linux box / Pi) ────────┐
│ Hapi Chrome Bridge extension (MV3, self-     │  WS   │ hapi-bridge — Python (stdlib + websockets +    │
│ written):                                    │◄────►│ PyYAML only):                                     │
│  • popup: attach/detach, agent picker        │ LAN  │  server.py — token auth, tab registry, run      │
│  • side panel: chat tasks, streaming, stop   │:16319│ dispatch, approval gate, event log             │
│  • service worker: CDP command execution     │      │  turns.py + backends/*.yaml — per-turn runner  │
└───────────────────────────────────────────────┘      │ processes (transport-agnostic spawn/pump/stop) │
                                                       └──────────────────────────────────────────────────┘
```

**One extension connection by default; opt-in multi-browser** (`HAPI_MAX_BROWSERS=2+`, see Multiple browsers below). The CLI is a **stateless peer** — each command opens, authenticates, runs, closes. Chat turns run as background processes the bridge supervises; stop = interrupt RPC first, process-group kill as bounded fallback.

## Security model (read this)

| Property | Hapi Chrome Bridge |
|---|---|
| Host permissions | **None.** All host grants were removed in v0.9.55 — `chrome.debugger` needs only the `debugger` permission, and CDP ops run on tabs you attached. Attaching a tab is one click with zero prompts. |
| Tab scope | The agent can drive **only** tabs you explicitly attached (per browser session). Detach = undrivable immediately. |
| Action gate | Optional "ask first" mode: state-changing ops (and `eval`, which can execute arbitrary page JS) queue for an Approve/Reject card (60s auto-reject); per-site whitelist via "always allow this site". Read-only ops are never gated. |
| Code | **100% of this repo**, readable — `background.js` ~2k lines, no minified worker. |
| Auth | Per-connection **credential**; wrong credential → close 4401 + logged; never in a URL query string. v0.9.90: each browser holds its OWN credential (minted by pairing — `hapi invite` → 6-digit code), listed by `hapi clients` and cut off by `hapi revoke`. v0.9.91: the bridge stores only a **keyed verifier** (`HMAC-SHA256` under the setup secret), never the credential, and a credential is **bound to the install** that enrolled it (replay elsewhere → `4405`). The installer's setup secret keeps working for every older install. Pairing attempts are rate-limited (`4403`), codes are single-use/expiring, and a paired credential can never enrol another browser. |
| Network | Single WebSocket to your bridge host (LAN or SSH tunnel). Loopback bind available for belt-and-suspenders setups. |
| Data persistence | Opt-in JSONL event log on the bridge; the extension stores only URL+token (`chrome.storage.local`) and session-scoped attach state. Cookies are never read. |

Honest limitations, stated up front:

- The agent executes **DOM-level actions in the attached tab**. It does not expose CDP cookie-jar APIs (so `HttpOnly` cookies stay inaccessible), but `eval` runs in the page's origin (which can see page-accessible storage and non-`HttpOnly` `document.cookie`, and is gated in "ask first" mode) — same trust boundary as running DevTools Console in that tab yourself.
- Cross-origin iframes (e.g. some editor panels) are not reachable by injected scripts; CDP covers most cases, but a design living inside a third-party iframe may need a different approach for that specific step.
- The port is reachable on your LAN. Bind loopback if you can: `--bind 127.0.0.1` plus an SSH tunnel from the browser machine (`ssh -R 16319:127.0.0.1:16319 user@bridgehost`), then point the extension at `ws://127.0.0.1:16319`. **Never port-forward 16319 to the internet.** `ws://` is unencrypted, so on a shared network an on-path attacker can sniff a pairing code and race you to use it — loopback/tunnel or a TLS reverse proxy removes that. Set `HAPI_PAIRING=off` once all your browsers are paired.

### Can someone from the outside hijack it?

The bridge authenticates **possession of a credential**, never *which browser* connected. That is a
deliberate limit, not an oversight: over a raw WebSocket any client can send identical frames and forge
any header (`Origin: chrome-extension://…` included), so browser identity can only ever be advisory —
`client_id` exists to label and arbitrate, not to authenticate. The credential is the gate.

| Scenario | What actually happens |
|---|---|
| Outsider reaches the port, knows nothing | `hello` → `4401`. `pair` while no code is outstanding → the same generic refusal as a wrong code (no oracle). |
| Outsider guesses pairing codes | 8 attempts / 2 min per source **and** 3 failures lock enrolment for *everyone* for 10 min, burning outstanding codes. `HAPI_PAIRING=off` closes the path outright. |
| Outsider enrols **their own** browser (they saw a live code) | They drive *their* browser through *your* agent and can feed content into your agent's context. They get **no access to your tabs**: your tabs enter the registry only while your browser is connected, and only one browser holds the slot (`4402` refuses the other). Kill it with `hapi clients` → `hapi revoke`. |
| `.hapi_clients.json` leaks (backup / Drive / pasted log) | It holds keyed **verifiers**, not credentials — useless without the bridge's setup secret; credentials are 128-bit random, so not crackable offline. Invite codes and credentials are masked in the event log too. |
| Credential copied into another browser | `4405` — bound to the enrolled `client_id`, mismatch audited as `cred_mismatch`. |
| A web page in your browser opens a socket to the bridge | It cannot read `chrome.storage`, so it has no credential; without a code or credential it gets `4401`/refusal. (An `Origin` check would be a UX guard at best — the header is forgeable by any non-browser client.) |
| Your machine is already compromised | Out of scope: malware can read your browser storage and your tokens. Same boundary as every password manager. |

Audit trail: `hello_rejected`, `pair_fail`, `pairing_locked`, `enrolled`, `cred_mismatch`,
`credential_revoked`, `ext_refused` — every refusal is logged with the peer IP, secrets masked.

- When a tab's **window lacks OS focus** (backgrounded), CDP clicks land but don't move DOM focus, so typing silently no-ops. The bridge detects this and returns a structured `{needs_user_click:true}` error instead of fake success; `--focus-window` brings the window forward as an opt-in bypass.

## Quickstart

Full steps in [INSTALL.md](INSTALL.md). Host names in this repo (`BRIDGE-HOST`, `INFERNIX-HOST`, `GPU-BOX-HOST`, `<INSTALL_DIR>`, `<HOME>`) are placeholders — a private deployment's real LAN hosts/paths were scrubbed before publishing; substitute your own. TL;DR:

```bash
git clone <this-repo> hapi-chrome-bridge && cd hapi-chrome-bridge
pip install websockets PyYAML
scripts/install_bridge.sh        # token + .env + systemd user service (Linux)
```

Then in Chrome: `chrome://extensions` → Developer mode → **Load unpacked** → select the `extension/` folder → open the Hapi options page, paste `ws://<bridge-host-ip>:16319` + your token → Connect. Attach a tab, open the side panel, send a message.

### One bridge, several browsers
Onboard a new browser with a pairing code instead of sharing a secret: `python3 bridge/hapi_cli.py invite --label "Work profile"` prints a single-use 6-digit code (10 min), which the user types into options → **Connection → Pair with a bridge**; the browser then holds its own revocable credential (`hapi clients`, `hapi revoke --client "Work profile"`, or "Forget this bridge" in the browser). The installer's setup secret (`scripts/install_bridge.sh` writes `.hapi_token`; `cat .hapi_token`) still works for every older install, and a browser already holding it can upgrade itself with **Register this token as this browser's own**.

Every browser that connects is stamped with a stable per-install `client_id` + an editable label (options page → **Connection → This browser**), so `hapi status` always says which browser holds the slot. A bridge drives **one browser at a time**: a second one is refused with `4402 "another browser is already connected (label)"` — it does not steal the slot, and the refused side retries slowly. To run two browsers against the same machine at once, run a second bridge instance:
```bash
openssl rand -hex 16 > .hapi_token_work && chmod 600 .hapi_token_work
HAPI_TOKEN=$(cat .hapi_token_work) HAPI_TASKS_FILE=.hapi_tasks_work.json \
  python3 bridge/server.py --port 16320 --log-file out/bridge-work.log
```
then point that profile at `ws://<host>:16320`. (Per-browser token issuance/pairing from the options page is a v1.0 roadmap item.)

**Multiple agents:** every backend in `bridge/backends/` loads at boot (hermes, opencode, claude, and gemini ship). ☁ marks online agents — claude runs turns in Anthropic's cloud under a Claude subscription (one-time `claude auth login --claudeai`, see INSTALL.md); gemini runs them on Google's cloud via the Antigravity CLI under your personal Google account free tier (one-time OAuth, see INSTALL.md); hermes/opencode run locally. New tasks follow your pick in the side panel's agent picker; ⚑ on any row makes that agent the bridge-wide default — persisted across restarts, so it also covers legacy/unstamped tasks and other browsers.

**AI-assisted install:** hand your AI assistant the prompt in [docs/AI_INSTALL_PROMPT.md](docs/AI_INSTALL_PROMPT.md) — it walks the whole setup end-to-end and verifies each step.

## Repo layout

```
extension/            ← load this in Chrome (unpacked)
  manifest.json       MV3; perms: tabs, tabGroups, storage, offscreen, alarms, debugger, windows, notifications, sidePanel — no host grants
  background.js       service worker: WS client, attach registry, CDP command execution, approval-gate intercept
  gate.js             the 12 gated ops + shouldGate/whitelist logic (unit-tested by tests_gate.js)
  popup.html/js       attach/detach UI, agent picker, bridge URL+token
  panel.html/js/css   side-panel chat: tasks, streaming, stop/steer, model picker
  options.html/js     connection settings (URL + token), gate mode, tab-isolation toggle
bridge/
  server.py           the relay: auth, registry, run dispatch, approval gate, chat turns
  turns.py            backend execution core (YAML-driven, agent-agnostic)
  backends/*.yaml     one file per agent — command template, stream rules, session store, models
  gateway_turn_runner.py   hermes resident transport (POSTs to the already-running gateway daemon)
  opencode_turn_runner.py  opencode CLI runner
  hapi_cli.py         `hapi` CLI for agents / humans
packaging/            systemd unit template
scripts/install_bridge.sh   idempotent installer (token, .env, service)
tests_chat_relay.py   32-check in-process suite (fake extension — no browser needed)
selftest.py           live round-trip smoke test on a scratch port
```

## Agent CLI reference

**Errors worth knowing:** if the browser connection drops mid-op and the op never recovers, the CLI
gets `code: "browser_disconnected"` after `HAPI_OP_GRACE_S` (default 15s) instead of waiting out its
own timeout. The op *may* have landed before the blink — check tab state before retrying.

`bridge/hapi_cli.py` is the surface an agent (or you) uses to drive attached tabs. Env: `HAPI_URL` (default `ws://127.0.0.1:16319`), token from `HAPI_TOKEN` or the `.hapi_token` file next to `bridge/`.

```bash
export HAPI_TOKEN="$(cat .hapi_token)"
python3 bridge/hapi_cli.py status                 # ext connected? gate mode? tabs?
python3 bridge/hapi_cli.py list                   # attached tabs (tabIds, titles, agents)
python3 bridge/hapi_cli.py find  --tab 7 --text "Export"     # locate a control by visible text
python3 bridge/hapi_cli.py click --tab 7 --selector "#export"   # or --xy 320,412 for unstyled controls
python3 bridge/hapi_cli.py type  --tab 7 --selector "#name" --text "Hapi Forge"
python3 bridge/hapi_cli.py get_text --tab 7 --max 8000        # read page text
python3 bridge/hapi_cli.py forms --tab 7                      # list inputs/buttons/links
python3 bridge/hapi_cli.py press --tab 7 --key Enter
python3 bridge/hapi_cli.py navigate --tab 7 --url https://studio.youtube.com
python3 bridge/hapi_cli.py batch --steps '[{"op":"find","tab":7,"args":{"text":"Export"}},{"op":"click","tab":7,"args":{"selector":"#export"}}]'
```

`find` returns candidate selectors (shortest text match first) — use those with `click`/`type`. For React/controlled inputs, `type` fires the proper events. `--xy` clicks exist for canvas-heavy UIs.

**Ops** (executed in the attached tab; interaction ops via CDP for trusted input):
- **Reads:** `title_url`, `get_text{selector,max}`, `html{selector,max}`, `query{selector}`, `find{text,limit}`, `forms`, `eval{js}` (CSP-proof), `logs{limit,clear}` (console+net captured during ops)
- **Navigation:** `navigate{url}`, `back`
- **Clicks:** `click{selector|xy}`, `click_xy{x,y}`, `dom_click{selector|label|text}` (JS `.click()`; `--text` matches plain-div buttons by innerText), `click_and_verify{selector,wait_ms}` (atomic click + read back activeElement/URL). Interaction ops animate a blue arrow cursor by default (~200ms); disable per-call with `--no-cursor`, scale with `--cursor-speed N`.
- **Typing:** `type{selector,text}`, `type_focused{text}`, `type_in{selector,text,real_keys?,clear?}` (ATOMIC focus→clear→type→read-back; verified focus), `form_fill{fields[],focus_window?}` (multi-field atomic)
- **Keys:** `press{key,modifiers?}` — real key events incl. chords (`ctrl+a`); `windowsVirtualKeyCode` set so Backspace/Enter/arrows run their default actions
- **Waiting:** `wait_for{selector,timeout_ms,gone?}`, `autocomplete_check{limit}` (read the focused field's suggestion dropdown)
- **Extension-level:** `notify{title,message,type}` — Chrome toast, no tab needed

## MCP server (v0.9.85) — drive Chrome from ANY MCP-capable agent

`bridge/hapi_mcp.py` exposes the browser ops as **MCP tools** over stdio
(newline-delimited JSON-RPC 2.0). One server, **34 tools — full parity with
every `hapi_cli.py` op** (`hapi_status`, `hapi_list_tabs`, `hapi_click`,
`hapi_click_and_verify`, `hapi_dom_click`, `hapi_type_in`, `hapi_type_focused`,
`hapi_form_fill`, `hapi_drag`, `hapi_upload`, `hapi_capture` → returned as a
native MCP *image* you can see inline, plus `hapi_logs`, `hapi_html`,
`hapi_title_url`, `hapi_focus`, `hapi_autocomplete_check`, `hapi_eval_cancel`,
`hapi_groups`, `hapi_reannounce`, `hapi_stop_turn`, …). It reuses the same relay
+ token as the CLI, so the approval gate, per-tab checkout, and cursor defaults
all behave identically. The plain CLI stays the fallback for MCP-less agents
(e.g. Aider).

**Toolset tiers** (the `tools/list` schema is re-sent every model turn, so its size
is a recurring cost — measured on the live payload at ~3.6 chars/token):

| `HAPI_MCP_TOOLSET` | tools | schema tokens |
|---|---|---|
| `full` (default) | 35 | ~3,950 |
| `basic` | 22 | ~2,440 |
| `batch` | 7 (`hapi_batch` + status/list/find/click/type_in/get_text) | ~1,110 |

Pair the `batch` tier with the `hapi_batch` tool below: tiny local models pay ~1.1k
tokens of schema instead of ~4k, and one batch call replaces N model turns.

Register per client (replace `/path/to` with the repo checkout):

```
# OpenAI Codex CLI
codex mcp add hapi -- python3 /path/to/bridge/hapi_mcp.py
# Claude Code
claude mcp add hapi -- python3 /path/to/bridge/hapi_mcp.py
# Gemini CLI
gemini mcp add hapi python3 /path/to/bridge/hapi_mcp.py
# Cursor CLI / editor: put into ~/.cursor/mcp.json
#   {"mcpServers": {"hapi": {"command": "python3", "args": ["/path/to/bridge/hapi_mcp.py"]}}}
# Cline (CLI/JetBrains): mcpServers in ~/.cline/data/settings/cline_mcp_settings.json
#   (VS Code ext: MCP Servers panel -> Configure MCP Servers)
# Goose: ~/.config/goose/config.yaml
#   extensions: {hapi: {type: stdio, cmd: python3, args: ["/path/to/bridge/hapi_mcp.py"]}}
# GitHub Copilot CLI: mcp configuration per docs.github.com/copilot/copilot-cli
```

`python3 bridge/hapi_cli.py mcp-serve` is an equivalent entry point.
Env: `HAPI_URL` (default `ws://127.0.0.1:16319`), `HAPI_TOKEN` (falls back to
the repo's `.hapi_token`). Remote agents: point `HAPI_URL` at the Pi's LAN
address; keep the port LAN-only.

## Batch mode (v0.9.87) — one call, many ops

An agent that drives Chrome op-by-op pays a **model turn per op** (full context
re-prefill + its own reasoning tokens each time). A batch runs N relay ops
sequentially inside one call and returns per-step results. Same engine, two front
doors — pick whichever the harness has:

```bash
# 1. CLI door (any harness with a shell — Hermes, Codex, Gemini CLI, Aider, opencode)
python3 bridge/hapi_cli.py batch --steps \'[
  {"op":"find","tab":7,"args":{"text":"Export"}},
  {"op":"click_and_verify","tab":7,"args":{"selector":"#export","probe":"download"}}
]\'
# also: --file steps.json, --quiet (ok/error only), --continue-on-error
```

```jsonc
// 2. MCP door (MCP-only harnesses — Cline, Goose, Cursor)
{"name": "hapi_batch", "arguments": {"steps": [{"op": "status"}, {"op": "list"}], "quiet": true}}
```

Guarantees, identical through both doors:
- step `op`/`args` are **exactly** the CLI names, mapped by the same builders the MCP tools use — a batch step cannot drift from what `hapi <op>` sends on the wire;
- a step whose probe reports `verified:false` (or that raises) counts as **failed**: `all_ok:false`, MCP `isError:true`, CLI exit code **1** — a batch never claims a click landed when it did not;
- default `stop_on_error:true` (per-step override, or `--continue-on-error` / `"stop_on_error": false`);
- `capture` inside a batch never inlines its base64 screenshot into the report — give it `save_path` and it writes the file, reporting only path + byte counts;
- unknown `op` returns an error naming the valid set, so a small model can self-correct on the next turn.

## Multiple browsers (v0.9.94, opt-in)

Set `HAPI_MAX_BROWSERS=2` (or more) on the bridge service to let several Chrome installs drive
one bridge simultaneously. Then:

```bash
hapi browsers                                  # who is connected (slug/label/tabs/gate/id)
hapi --client work-laptop click --tab 42 12    # explicit browser for one command
HAPI_CLIENT=work-laptop hapi status            # or pin it in the environment
hapi click --tab work-laptop/42 12             # composite ref: <slug>/<tabId>
```

With 2+ browsers connected a bare `--tab 42` is refused (`ambiguous_client`) — the error lists
every connected browser so the next command names one; this is deliberate: tab ids collide
across browsers and the bridge will not guess which signed-in profile gets the click. MCP tools
take the same selector as an optional `client` argument, and `hapi batch` steps each carry
their own `client`. Revoking a browser (`hapi revoke <client_id>`) cuts it off immediately.

## Wire protocol (abridged)

| Frame | From → To | Shape |
|---|---|---|
| `hello` | ext / cli → bridge | `{t, token, name, version?, role, client_id?, label?}` — wrong token ⇒ close 4401. v0.9.89: ext hello carries a stable per-install `client_id` + human `label`; a second browser taking the slot is refused with 4402 instead of replacing the first. |
| `welcome` | bridge → cli/panel | `{t:"welcome", role, agents?, default_agent?}` (panel welcome carries the agent list) |
| `attach` / `detach` | ext → bridge | `{t, tabId, title, url, origin, agent?}` |
| `announce_done` {count} | ext → bridge (v0.9.88) | SW's re-announce burst is complete → bridge prunes registry entries it never re-announced (ghost tabs after a reload) |
| `client_label` {label} | ext → bridge (v0.9.89) | user renamed this browser in Connection settings while connected — keeps `status.ext_client.label` honest |
| `pair` {code\|secret, label, client_id, credential?} | browser → bridge (v0.9.90) | **first frame instead of hello**, on an unauthenticated socket: answers `pair_result{ok, credential?}` then closes. Code path = single-use `hapi invite` code; secret path = proof you hold the setup credential |
| `invite` / `clients` / `revoke` | cli → bridge (v0.9.90) | operator onboarding controls (CLI role only) → `invite_result{code,minutes}` / `clients_result{clients[]}` / `revoke_result{revoked}` |
| `agent_list` | ext → bridge | reply: `{agents, default_agent, tab_mode}` |
| `run` | cli → ext (via bridge) | `{t, id, tabId, op, args}` — gated ops queue for approval first |
| `result` | ext → cli | `{t, id, ok, data\|error}` |
| `chat` / `chat_stop` | panel/ext → bridge | named-task turns; stop = interrupt RPC + bounded kill |

## Testing

Release bar: **every fix ships with a test that fails without the fix** (red-first — proven failing at the base commit in a git worktree), behavioral fakes over source-regex assertions, and a full 149-check end-to-end suite against real headless Chromium on an isolated bridge before any release.

```bash
python3 tests_release_e2e.py   # 149 checks — real headless Chromium, isolated bridge (the release gate)
node tests_group_churn.js      # 42 checks — attach/detach race suite, both SW modes
python3 tests_chat_relay.py    # 42/42 — in-process fake extension + backends, no browser needed
node tests_gate.js             # approval-gate unit checks (pure JS)
# (plus per-subsystem suites: banner, holds, inputvis, offscreen, offparity, typecancel,
#  takeover, reconcile, retry-timeout, mcp-stdio — see CHANGELOG for what each one pins shut)
# live smoke test on a scratch port (never touches the running service):
HAPI_TOKEN=test-token-123 python3 bridge/server.py --bind 127.0.0.1 --port 16320 &
HAPI_URL=ws://127.0.0.1:16320 HAPI_TOKEN=test-token-123 python3 selftest.py
```

## Teardown

```bash
systemctl --user disable --now hapi-bridge.service   # (Linux)
```

Remove the extension from `chrome://extensions`. Attached-tab state dies with the browser session (`chrome.storage.session`); URL+token live in `chrome.storage.local` of that profile only.

## License

MIT — see [LICENSE](LICENSE).
