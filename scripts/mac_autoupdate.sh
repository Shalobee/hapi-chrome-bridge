#!/bin/bash
# v0.9.115: Mac-side auto-updater for the Hapi unpacked extension.
# Pulls the LATEST GitHub release straight into the unpacked load path; the
# extension's own selfReloadCheck then applies it the next idle keepalive tick
# (deferred while any agent session is live). No ssh into the Mac, no clicks.
# Install on the Mac via ~/Library/LaunchAgents/com.hapi.bridge.autoupdate.plist
# (runs every 30 min; also safe to run by hand).
set -euo pipefail
DIR="$HOME/AIprojects/hapi-chrome-bridge"
REPO="Shalobee/hapi-chrome-bridge"
LOG="$DIR/.mac_update.log"
[ -d "$DIR/extension" ] || exit 0

api=$(curl -fsS -m 20 "https://api.github.com/repos/$REPO/releases/latest") || exit 0
tag=$(printf '%s' "$api" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("tag_name",""))')
url=$(printf '%s' "$api" | python3 -c 'import json,sys; a=json.load(sys.stdin).get("assets",[]); print(a[0]["browser_download_url"] if a else "")')
[ -n "$tag" ] && [ -n "$url" ] || exit 0
want=${tag#v}
cur=$(python3 -c "import json;print(json.load(open('$DIR/extension/manifest.json'))['version'])" 2>/dev/null || echo "")
[ "$cur" = "$want" ] && exit 0

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -m 180 -o "$tmp/dl.tgz" "$url" || exit 0
tar xzf "$tmp/dl.tgz" -C "$tmp"
# Release asset layout: either a top-level "hapi-chrome-bridge/" wrapper or flat.
SRC="$tmp/extension"
[ -d "$SRC" ] || SRC="$tmp/hapi-chrome-bridge/extension"
[ -f "$SRC/manifest.json" ] || exit 0
got=$(python3 -c "import json;print(json.load(open('$SRC/manifest.json'))['version'])")
[ "$got" = "$want" ] || exit 0   # never install a mismatched payload
rsync -a --delete "$SRC/" "$DIR/extension/"
echo "$(date -u '+%F %T') updated extension $cur -> $want (selfReload applies when idle)" >> "$LOG"
