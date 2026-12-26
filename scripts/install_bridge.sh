#!/usr/bin/env bash
# Hapi Chrome Bridge installer — idempotent. Safe to re-run; keeps existing token/.env.
# Usage: scripts/install_bridge.sh [repo_dir]     (default: this script's repo root)
set -euo pipefail

REPO="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PYTHON="$(command -v python3)"

# Headless/cron shells often lack XDG_RUNTIME_DIR — systemd --user needs it.
if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi

echo "→ repo:   $REPO"
echo "→ python: $PYTHON ($("$PYTHON" --version 2>&1))"

# 1) deps ---------------------------------------------------------------
if ! "$PYTHON" -c 'import websockets, yaml' >/dev/null 2>&1; then
  echo "✗ missing Python deps for $PYTHON. Install them first:"
  echo "    pip install websockets PyYAML"
  echo ""
  echo "  PEP 668 distros (Arch/CachyOS, Debian/Ubuntu ≥ 12) — system python is externally-managed,"
  echo "  so use a venv instead (this becomes the documented happy path):"
  echo "    uv venv .venv && uv pip install websockets PyYAML     # or: python3 -m venv .venv && .venv/bin/pip install ..."
  echo "    export PATH=\"$PWD/.venv/bin:\$PATH\"                   # then re-run this installer —"
  echo "                                                           # the systemd unit picks up the venv python automatically (__PYTHON__)"
  exit 1
fi
echo "✓ python deps present (websockets, yaml)"

# 2) token --------------------------------------------------------------
if [ ! -f "$REPO/.hapi_token" ]; then
  TOKEN="$(openssl rand -hex 16)"
  printf '%s' "$TOKEN" > "$REPO/.hapi_token"
  chmod 600 "$REPO/.hapi_token"
  echo "✓ generated .hapi_token (32 hex chars) — you'll paste this into the extension options page"
else
  echo "✓ .hapi_token already exists — keeping it"
fi

# 3) .env ---------------------------------------------------------------
if [ ! -f "$REPO/.env" ]; then
  sed "s/^HAPI_TOKEN=.*/HAPI_TOKEN=$(cat "$REPO/.hapi_token")/" \
    "$REPO/.env.example" > "$REPO/.env"
  chmod 600 "$REPO/.env"
  echo "✓ created .env from .env.example (token wired in)"
else
  echo "✓ .env already exists — keeping it (check HAPI_TOKEN matches .hapi_token if auth fails)"
fi

# 3b) runtime dirs -------------------------------------------------------
mkdir -p "$REPO/out"   # v0.9.61 (Kirk I5): event-log dir; server.py also self-creates it, but the unit's --log-file path should exist pre-boot

# 4) systemd user service (Linux only) ----------------------------------
if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  # v0.9.61 (Kirk I7): bind address is a config line, not unit-file surgery — HAPI_BIND in .env
  # (same-machine installs: 127.0.0.1), defaulting to the LAN-reachable 0.0.0.0 two-machine design.
  HAPI_BIND="$(grep -E '^HAPI_BIND=' "$REPO/.env" 2>/dev/null | tail -n1 | cut -d= -f2-)"
  HAPI_BIND="${HAPI_BIND:-0.0.0.0}"
  sed -e "s|__REPO_DIR__|$REPO|g" -e "s|__PYTHON__|$PYTHON|g" -e "s|__HAPI_BIND__|$HAPI_BIND|g" \
    "$REPO/packaging/hapi-bridge.service" > "$UNIT_DIR/hapi-bridge.service"
  systemctl --user daemon-reload
  systemctl --user enable --now hapi-bridge.service
  echo "✓ systemd user service installed + started:"
  echo "      systemctl --user status hapi-bridge.service"
  echo "    headless box? keep it alive after logout:  loginctl enable-linger $USER"
else
  echo "→ no usable systemd user session — run the bridge manually instead:"
  echo "      cd $REPO && HAPI_TOKEN=\$(cat .hapi_token) \\"
  echo "        python3 bridge/server.py --bind 0.0.0.0 --port 16319 --log-file out/bridge-events.log"
fi

# 5) next steps ----------------------------------------------------------
echo ""
echo "Next (browser machine):"
echo "  1. chrome://extensions → Developer mode → Load unpacked → $REPO/extension"
echo "     (copy the extension/ folder over first if Chrome runs on another machine)"
echo "  2. Hapi options page: URL ws://<this-host-LAN-ip>:16319 + your token → Connect"
echo "  3. Attach a tab, open the side panel, send a message."
