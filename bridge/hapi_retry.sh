#!/usr/bin/env bash
# hapi_retry.sh — wait for extension connect, then run one CLI command (single round-trip)
set -u
export HAPI_TOKEN=$(cat <INSTALL_DIR>/.hapi_token 2>/dev/null || cat <MOUNT>/Hermes/hapi-chrome-bridge/.hapi_token 2>/dev/null)
CLI=<INSTALL_DIR>/bridge/hapi_cli.py

for i in $(seq 1 15); do
  if python3 $CLI status 2>/dev/null | grep -q '"ext_connected": true'; then
    break
  fi
  sleep 4
done

python3 $CLI "$@"
