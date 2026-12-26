#!/usr/bin/env bash
# Start the Hapi Chrome Bridge on the Pi.
set -euo pipefail
cd "$(dirname "$0")"
TOKEN_FILE="$PWD/.hapi_token"
if [[ ! -f "$TOKEN_FILE" ]]; then
  echo "generating token -> $TOKEN_FILE"
  python3 -c "import secrets;print(secrets.token_hex(16))" | tr -d '\n' > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi
export HAPI_TOKEN="$(cat "$TOKEN_FILE")"
BIND="${BIND:-0.0.0.0}"
PORT="${PORT:-16319}"
LOG_DIR="$PWD/out"
mkdir -p "$LOG_DIR"
echo "bridge: ws://<pi-ip>:$PORT  (bind=$BIND)"
echo "token file: $TOKEN_FILE (chmod 600)"
exec python3 bridge/server.py --bind "$BIND" --port "$PORT" \
  --log-file "$LOG_DIR/bridge-events.log" "$@"
