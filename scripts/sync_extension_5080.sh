#!/usr/bin/env bash
# sync_extension_5080.sh — push the canonical extension/ to a second Windows box's load path.
# That box runs Chrome with the Hapi extension unpacked at
#   C:\AIprojects\Chrome extension\extension\
# This script mirrors canonical extension/ there and md5-verifies the two hot files.
# Target is env-supplied (no LAN topology in shipped packages):
#   HAPI_5080_HOST=user@that-box-ip bash scripts/sync_extension_5080.sh
# Since v0.9.115 no ↻ is needed — the running SW self-reloads onto synced files when idle.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${HAPI_5080_HOST:?set HAPI_5080_HOST=user@box-ip to the target Windows box}"
DEST="C:/AIprojects/Chrome extension/extension"
ssh -o BatchMode=yes "$HOST" "if not exist \"${DEST//\//\\}\" mkdir \"${DEST//\//\\}\" && mkdir \"${DEST//\//\\}\\icons\" 2>nul"
scp -q "$REPO"/extension/*.js "$REPO"/extension/*.html "$REPO"/extension/manifest.json "$HOST:$DEST/"
scp -q "$REPO"/extension/icons/* "$HOST:$DEST/icons/"
for f in manifest.json background.js; do
  a=$(md5sum "$REPO/extension/$f" | awk '{print $1}')
  b=$(ssh -o BatchMode=yes "$HOST" "certutil -hashfile \"${DEST//\//\\}\\$f\" MD5" | tr -d '\r' | sed -n 2p | tr 'A-F' 'a-f')
  [ "$a" = "$b" ] && echo "md5 ok: $f" || { echo "MD5 MISMATCH: $f ($a vs $b)"; exit 1; }
done
echo "5080 extension synced: $(grep '"version"' "$REPO/extension/manifest.json" | tr -d ' ,') — click ↻ on chrome://extensions to apply"
