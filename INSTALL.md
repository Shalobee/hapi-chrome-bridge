# Installation

Two machines are involved: the **bridge host** (runs `server.py` — any Linux box, a Raspberry Pi is plenty) and your **browser machine** (Chrome/Chromium with MV3 support). They talk over one WebSocket on port 16319.

## Prerequisites

| Where | What |
|---|---|
| Bridge host | Python **3.10+**, `websockets` + `PyYAML`, and at least one agent backend: **Hermes Agent** (default) or the **opencode** CLI |
| Browser machine | Chrome/Chromium with Manifest V3 support; Developer mode enabled |

## 1. Get the code (bridge host)

```bash
git clone <this-repo> hapi-chrome-bridge && cd hapi-chrome-bridge
# or unzip a shared archive into ~/hapi-chrome-bridge
```

## 2. Python dependencies

```bash
pip install websockets PyYAML        # or: pipx/venv of your choice; the service just needs `python3` to import both
```

**PEP 668 distros (Arch/CachyOS, Debian/Ubuntu ≥ 12)** — system python is externally-managed and refuses `pip install`. A venv is the documented happy path there:

```bash
uv venv .venv && uv pip install websockets PyYAML     # or: python3 -m venv .venv && .venv/bin/pip install websockets PyYAML
export PATH="$PWD/.venv/bin:$PATH"                     # then run the installer — the systemd unit picks up the venv python automatically (__PYTHON__)
```

## 3. Install the bridge (one command, Linux)

```bash
scripts/install_bridge.sh            # idempotent — safe to re-run
```

It does four things and tells you what it did:

1. Checks that `websockets` + `yaml` import under your `python3`.
2. Generates a 32-hex-char token in `.hapi_token` (kept if one already exists). **You'll paste this into the extension's options page.**
3. Creates `.env` from `.env.example` with the token wired in (`HAPI_TOKEN`, `TURN_BACKEND=hermes`).
4. Installs + starts a systemd **user** service from `packaging/hapi-bridge.service` (paths substituted for you):

```bash
systemctl --user status hapi-bridge.service     # should be active (running)
loginctl enable-linger $USER                    # headless box: keep it alive after logout
```

### Manual / non-systemd alternative

```bash
cd ~/hapi-chrome-bridge
TOKEN=$(openssl rand -hex 16); printf '%s' "$TOKEN" > .hapi_token; chmod 600 .hapi_token
sed "s/^HAPI_TOKEN=.*/HAPI_TOKEN=$TOKEN/" .env.example > .env; chmod 600 .env
HAPI_TOKEN="$TOKEN" python3 bridge/server.py --bind 0.0.0.0 --port 16319 --log-file out/bridge-events.log
```

`--bind 127.0.0.1` + an SSH reverse tunnel is the belt-and-suspenders variant (see README security notes). macOS: run the last line under your launcher of choice (launchd/nohup); Windows: WSL or a small task scheduler entry — the service file itself is Linux-only by design.

## 4. Load the extension (browser machine)

1. Copy/sync the `extension/` folder to the browser machine (it must stay where you load it from — Chrome reads it live).
2. `chrome://extensions` → toggle **Developer mode** (top-right) → **Load unpacked** → select the `extension` folder.
3. Recommended: do this in a **dedicated Chrome profile** and sign into your work accounts there; keep everyday browsing in your main profile, untouched.

## 5. Connect the extension to the bridge

Click the puzzle-piece → **Hapi Chrome Bridge → Options** → **Pair with a bridge**.

1. On the bridge host, mint a one-time code for this browser:
   ```bash
   python3 bridge/hapi_cli.py invite --label "Work profile"
   # Pairing code: 418203   valid 10 min, single use
   ```
2. In the options page: Bridge URL (`ws://<bridge-host-LAN-ip>:16319`), the 6-digit code, a label → **Pair & connect**. The status dot turns green.

No token is ever typed into the browser: the bridge answers with a credential that belongs to *that
browser only*, so you can see who is connected and cut one off:
```bash
python3 bridge/hapi_cli.py clients                          # labels, ids, last seen (credential fingerprints)
python3 bridge/hapi_cli.py revoke --client "Work profile"   # that browser is off the bridge on its next reconnect
```

**Lock the door once everyone is paired.** The bridge stores each credential only as a keyed verifier
(a leaked `.hapi_clients.json` therefore grants nothing on its own), a credential only works in the
install it was enrolled for, and 3 failed pairing attempts in 10 minutes lock enrolment for everyone for
10 minutes. To close enrolment entirely — recommended once all your browsers are paired — add to `.env`:

```bash
HAPI_PAIRING=off      # enrolment closed; existing credentials keep working
```


**Already have the token?** Use the **Bridge connection** card: URL + the 32-hex value from
`.hapi_token` → **Save & reconnect** (works unchanged), or press **Register this token as this
browser's own** to replace the shared secret with a per-browser credential. "Forget this bridge" in
the options page clears it again.

One bridge drives **one browser at a time** — a second gets a clear *another browser is connected*
refusal instead of kicking the first. Two browsers at once = a second bridge on another port
(README → *One bridge, several browsers*).

## 6. Attach a tab and send your first message

1. Open the site you want the agent to use (Canva, YouTube Studio, …).
2. Popup → **Attach this tab**. One click, zero prompts — that attach *is* the consent; only attached tabs are drivable.
3. Open the side panel (the Hapi icon in the toolbar) → type a message → send. First turn on a new task creates it and auto-names it from your message.

Verify from the bridge host:

```bash
export HAPI_TOKEN="$(cat .hapi_token)"
python3 bridge/hapi_cli.py status     # ext_connected: true, gate mode, attached tabs
python3 bridge/hapi_cli.py list       # your tab with its agent stamp
tail -f out/bridge-events.log         # every turn/op lands here (opt-in JSONL)
```

## 7. Backend notes

- **hermes** (`backends/hermes.yaml`): the default. It routes turns to an already-resident Hermes gateway daemon — no per-send cold start. It assumes a dedicated profile (the shipped YAML uses `hapi-panel`) so panel turns never pollute your main session window; create one with your agent's clone command and edit the YAML's prefix/profile paths if yours differs.
- **opencode** (`backends/opencode.yaml`): runs the opencode CLI against its own install/config dir, same providers as you configure there. Each task gets its own scratch workspace (`~/opencode-workspaces/<task>`), and the bridge symlinks `AGENTS.md` + `bridge/` into it so opencode knows how to drive attached tabs (the tab-control docs live in `AGENTS.md` at the repo root).
- **claude** (`backends/claude.yaml`, ☁ online): runs turns through the Claude Code CLI in Anthropic's cloud under your Claude subscription — no LM Studio involvement. One-time setup: `npm install -g @anthropic-ai/claude-code` + `claude auth login --claudeai` (browser approval). Each task gets its own workspace (`~/claude-workspaces/<task>`) with a CLAUDE.md that teaches it the bridge CLI; until you're signed in, turns reply "Not logged in · Please run /login" instead of failing silent.
- **gemini** (`backends/gemini.yaml`, ☁ online): runs turns through Google's Antigravity CLI (`agy`) on your personal Google account — free tier, zero spend, no LM Studio involvement. One-time setup: the official `agy` installer + a one-shot Google OAuth in its TUI (see "Gemini setup" below). Each task gets its own workspace (`~/gemini-workspaces/<task>`) with an AGENTS.md that teaches it the bridge CLI; until you're signed in, turns reply with the CLI's own "authentication failed or timed out" error instead of failing silent.
- The panel's model picker (when shown) reads from the agent's own provider setup — nothing to configure. If you run LM Studio and want it listed with auto-load, add a source entry per `bridge/backends/README.md`.
- Tasks without an explicit agent stamp use `TURN_BACKEND` (`.env`). The panel's picker lets you stamp new tasks per-agent; add your own agent by dropping a new YAML in `backends/` and restarting — nothing else changes.

### Opencode-only setup (no Hermes Agent)

The backends are independent — a machine with only opencode works fine, and the same holds for any single backend: claude ☁ or gemini ☁ run standalone too (their setup sections above). The bridge itself never requires hermes; it's just the default `TURN_BACKEND`.

1. Install opencode (the standard installer lands on the path the bridge expects):
   ```bash
   curl -fsSL https://opencode.ai/install | bash     # → ~/.opencode/bin/opencode
   ```
   Non-standard location (e.g. a distro package at `/usr/bin/opencode`)? Since v0.9.61 the runner falls back to PATH lookup, so most installs need nothing — but if it still can't find opencode, set `OC_BIN=/path/to/opencode` in the bridge `.env` **and restart the service — `.env` is read at boot**.
2. Configure a model provider for opencode (`~/.config/opencode/`) — LM Studio URL or an API key, whatever you'd use with opencode anywhere. Without this, turns fail with a clear model error (the bridge itself boots fine either way).
3. Make opencode the default — either set `TURN_BACKEND=opencode` in `.env` (then restart the service), or after connecting Chrome click ⚑ next to opencode in the side panel's agent picker (persisted on the bridge, no file edit). Without this, agent-less tasks route to hermes and error. The hermes entry stays visible in the picker; just don't pick it.

Everything else (mirror store, per-task workspaces) is auto-created on first turn.

### Claude Code setup (online agent)

claude ships loaded but needs two one-time steps before it can answer:

1. Install the CLI on the bridge host: `npm install -g @anthropic-ai/claude-code`
2. Sign in once with your Claude subscription: `claude auth login --claudeai` — a URL is printed; open it in any browser signed into claude.ai and approve. Credentials persist under `~/.claude/`.

After that, pick ☁ **Claude** from the panel's agent picker (or ⚑ to make it the bridge-wide default). No LM Studio needed — turns run on Anthropic's cloud.

### Gemini setup (online agent)

gemini ships loaded but needs two one-time steps before it can answer:

1. Install the Antigravity CLI on the bridge host: `curl -fsSL https://antigravity.google/cli/install.sh | bash` → lands at `~/.local/bin/agy`.
2. Sign in once with your personal Google account (Free, Pro, or Ultra plan — same one-time sign-in flow; a paid plan just unlocks more models): run `agy`, pick **Google OAuth** in its menu, open the printed URL in any browser signed into that Google account and approve (paste back the authorization code if it doesn't auto-complete). Credentials persist locally.

After that, pick ☁ **Gemini** from the panel's agent picker (or ⚑ to make it the bridge-wide default). No LM Studio needed — turns run on Google's cloud with your account's default model.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Extension dot stays red, log shows `hello_rejected … 4401` | Credential no longer valid — re-pair (`hapi invite`) or re-copy from `.hapi_token` (no trailing newline/space). |
| Log shows `4405 … belongs to a different browser install` | That credential was enrolled for another browser (`client_id` is per-install). Don't copy tokens between profiles — run `hapi invite` and pair the new one. |
| Log shows `pairing_locked` and codes stop working | 3 failed pairing attempts in 10 min tripped the lockout. Wait 10 minutes, then `hapi invite` again. Set `HAPI_PAIRING=off` in the service env once all your browsers are paired so nobody can probe enrolment at all. |
| `hapi clients` shows a browser you don't recognise | Someone else enrolled. `hapi revoke --client <label>` cuts them off at their next hello (`4401`); check who could see your `hapi invite` output. |
| Options page says *another browser is already connected (label)* | By design: one bridge, one browser. Disconnect it there, or run a second bridge on another port. |
| Pairing says "code is wrong or expired" | Codes are single-use and last ~10 min — run `hapi invite` again. "too many pairing attempts" = wait a couple of minutes. |
| No connection at all | Wrong IP in the options page (use the bridge host's LAN IP, not `localhost`, unless same machine); firewall: `ss -ltnp \| grep 16319` on the bridge host should show it listening; check both machines' firewalls for port 16319. |
| Service dies after reboot/logout (Linux) | `loginctl enable-linger $USER`; confirm with `systemctl --user is-enabled hapi-bridge.service`. |
| Model picker empty / wrong models | The backend YAML's `models.sources` point at your providers' live URLs + cache files — adjust to your setup. |
| Stop doesn't kill a turn (hermes) | Check the YAML's `interrupt_helper`/`hermes_home` still resolve on this host; the fallback process-group kill always bounds it. |
| Typing no-ops in a backgrounded window | Expected: click the Chrome window once, or use `--focus-window`. The bridge reports `{needs_user_click:true}` instead of faking success. |

## Teardown

```bash
systemctl --user disable --now hapi-bridge.service
rm ~/.config/systemd/user/hapi-bridge.service && systemctl --user daemon-reload
```

Remove the extension from `chrome://extensions`. Attached-tab state dies with the browser session; URL+token live in that profile's `chrome.storage.local` only.
