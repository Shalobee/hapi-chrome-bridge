# AI Install Prompt

Hand this to your AI assistant (Claude, Codex, Cursor, …) with terminal access on the **bridge host** machine. Fill in the one slot at the top first. It will walk the whole setup end-to-end and verify each step before moving on.

---

```
You are helping me install "Hapi Chrome Bridge" — a self-written MV3 Chrome extension + Python
WebSocket bridge that lets an AI agent drive browser tabs I explicitly attach, with a two-way chat
panel in Chrome's side panel. The code is 100% open source and readable; there is no third-party
runtime to trust beyond Python stdlib + websockets + PyYAML.

SOURCE: <paste the git URL here, or the local path / archive location where I put the code>

Do this in order. After EACH step, verify it worked (run the given check) and show me the output
before moving on. If a check fails, stop and show me the error verbatim — do not guess fixes.

STEP 0 — Environment discovery (read-only):
- Report: OS + version, `python3 --version` (need >= 3.10), whether `websockets` and `yaml` import
  (`python3 -c "import websockets, yaml"`), whether systemd user sessions exist
  (`systemctl --user is-system-running || true`), the machine's LAN IP(s) (`hostname -I`), and whether a Hermes
  Agent install exists here (`test -d ~/.hermes && echo yes || echo no`) — that decides which backends are viable.
- If python < 3.10 or deps are missing: tell me what's needed and wait for my go-ahead before
  installing anything (prefer `pip install --user websockets PyYAML` if allowed). On PEP 668 /
  externally-managed distros (Arch/CachyOS, Debian/Ubuntu ≥ 12) system pip is refused — use a venv:
  `uv venv .venv && uv pip install websockets PyYAML` then `export PATH="$PWD/.venv/bin:$PATH"`
  BEFORE running the installer (the systemd unit picks up that python automatically).

STEP 1 — Place the code:
- Clone/copy SOURCE to ~/hapi-chrome-bridge (if it's already there, verify it contains
  bridge/server.py, extension/manifest.json, scripts/install_bridge.sh and use it as-is).
- Check: `ls ~/hapi-chrome-bridge/bridge/server.py ~/hapi-chrome-bridge/scripts/install_bridge.sh`

STEP 2 — Token + config (the installer does this; run it):
- `bash ~/hapi-chrome-bridge/scripts/install_bridge.sh`
- It generates a 32-hex-char token in .hapi_token, writes .env from .env.example (default TURN_BACKEND=hermes),
  and installs + starts the systemd user service. DO NOT print the token value in your output — refer to it as
  "the token" only. If the script is missing or fails, fall back to the manual steps in INSTALL.md §3
  (manual section) and show me each command before running it.
- If my chosen backend (RULES below) isn't hermes: set `TURN_BACKEND=<that>` in .env NOW and restart the service,
  so first boot routes correctly — verify with `grep '^TURN_BACKEND' ~/hapi-chrome-bridge/.env`.
- Model picker: nothing to configure — it reads from my agent's own provider setup. Only if I ask
  for LM Studio in the picker do we add a source entry per bridge/backends/README.md.

STEP 3 — Verify the bridge is up:
- `systemctl --user status hapi-bridge.service` → must be active (running). If this box has no
  systemd user session, run the manual foreground command from INSTALL.md in a background process
  instead and tell me that's what you did.
- Port check: `ss -ltnp | grep 16319` → listening on 0.0.0.0 (or 127.0.0.1 if I asked for loopback).
- Smoke test WITHOUT a browser: run the repo's in-process suite
  `cd ~/hapi-chrome-bridge && python3 tests_chat_relay.py` → expect "42/42 tests passed".

STEP 4 — Headless survival (Linux only):
- Run `loginctl enable-linger $USER` so the service survives logout. Report the result.

STEP 5 — Chrome side (I do this part; you prepare it):
- Tell me exactly: which folder to "Load unpacked" from (~/hapi-chrome-bridge/extension), my bridge
  host's LAN IP for the options page URL (ws://<ip>:16319), and remind me the token is in .hapi_token.
- If this machine ALSO runs Chrome locally, offer to walk through chrome://extensions with me.

STEP 6 — End-to-end check (after I've loaded the extension + connected it):
- `export HAPI_TOKEN="$(cat ~/hapi-chrome-bridge/.hapi_token)"`
- `python3 ~/hapi-chrome-bridge/bridge/hapi_cli.py status` → must show ext_connected: true.
  If false, check out/bridge-events.log for hello_rejected (token mismatch) or nothing at all
  (wrong IP / firewall — re-check the options page URL against STEP 0's LAN IP).
- Then I'll attach a tab and send one chat message from the side panel; confirm you see
  chat_turn_start + chat_turn_done in `tail out/bridge-events.log`.

RULES:
- Never print, echo, or log the token value.
- Backend choice (decide BEFORE STEP 2, so .env is right on first boot): if I've already told you which agent
  backend to use, use it. Otherwise ask me — offering only what this box can actually run: hermes needs a Hermes
  Agent install with a dedicated profile here (STEP 0's check — if it found none, do NOT offer hermes as the
  default); opencode is local and free; claude is the ☁ online one (Anthropic cloud under a Claude subscription —
  if I don't have that, say so); gemini is the other ☁ online one (Google's Antigravity CLI under my personal
  Google account, free tier — if I don't have a Google account, say so).
  If I pick opencode, claude, or gemini: set `TURN_BACKEND=<that>` in .env per STEP 2 (or tell me to click ⚑ next
  to it in the side panel's agent picker instead; both make it the bridge-wide default). For claude also run the
  two one-time steps from INSTALL.md "Claude Code setup" (`npm install -g @anthropic-ai/claude-code` +
  `claude auth login --claudeai`). For gemini run the two one-time steps from INSTALL.md "Gemini setup" (the
  official `agy` installer + a one-shot Google OAuth in its TUI). If I pick opencode: make sure it's installed and
  has a provider configured per INSTALL.md "Opencode-only setup" (`~/.config/opencode/opencode.json`) — without
  that, turns fail with a clear model error (the bridge itself boots fine either way).
- Don't modify files in the repo except .env / .hapi_token (created by the installer). If something
  seems broken in the code itself, stop and show me — don't patch it silently.
```

---

**What to expect:** on a clean Linux box with Python, this is ~5 minutes of AI work plus your own 2-minute Chrome setup (load unpacked → options page → attach a tab) — with or without Hermes Agent already present. Without it, the backend question in RULES steers you to opencode (local/free), claude ☁, or gemini ☁; nothing about the bridge requires hermes. The friend's machine layout varies, so the prompt starts read-only and asks before installing anything.
