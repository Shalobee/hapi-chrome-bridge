#!/usr/bin/env bash
# sync_extension_5080.sh — push the canonical extension/ to the 5080 box (the user-PC) load path.
# The 5080 (GPU-BOX-HOST, kids VLAN) runs Chrome with the Hapi extension unpacked at
#   C:\AIprojects\Chrome extension\extension\
# This script mirrors canonical extension/ there and md5-verifies the two hot files.
# After running, Chrome needs a ↻ on chrome://extensions for the new code to go live.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOST="the user@GPU-BOX-HOST"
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
