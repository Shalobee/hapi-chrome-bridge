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
# v0.9.116 (external review): assets[0] blindly trusts asset ORDER — if a release ever
# carries a checksum/signature asset first, the updater fetches garbage and silently
# never updates. Pick the tarball by NAME; fall back to the first asset only if none match.
url=$(printf '%s' "$api" | python3 -c 'import json,sys; a=json.load(sys.stdin).get("assets",[]); c=[x for x in a if x.get("name","").endswith((".tar.gz",".tgz"))]; print((c or a)[0]["browser_download_url"] if a else "")')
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
# v0.9.116 (external review): write manifest.json LAST. selfReloadCheck keys on
# manifest version drift — a manifest-first rsync opens a window where the SW
# reloads into a half-synced tree (new manifest, old code). Everything else lands
# first; the manifest flip is the last byte written. (--exclude also shields the
# destination manifest from --delete; cp replaces it atomically-enough at the end.)
rsync -a --delete --exclude manifest.json "$SRC/" "$DIR/extension/"
cp -p "$SRC/manifest.json" "$DIR/extension/manifest.json"
# v0.9.116: self-update the updater. The LaunchAgent only syncs extension/, so
# without this the script itself could never be fixed over the air. mv (not cp)
# is atomic and leaves the RUNNING bash instance on the old inode — no mid-parse
# corruption; the NEXT run executes the new text.
UPD="$tmp/hapi-chrome-bridge/scripts/mac_autoupdate.sh"
[ -f "$UPD" ] || UPD="$tmp/scripts/mac_autoupdate.sh"
[ -f "$UPD" ] && [ -d "$DIR/scripts" ] && mv "$UPD" "$DIR/scripts/mac_autoupdate.sh"
echo "$(date -u '+%F %T') updated extension $cur -> $want (selfReload applies when idle)" >> "$LOG"
