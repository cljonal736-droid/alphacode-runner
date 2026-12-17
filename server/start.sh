#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
[ -d node_modules/ws ] || npm install --omit=dev --ignore-scripts
pkill -f "[n]ode server.js" 2>/dev/null || true
setsid -f node server.js </dev/null >/tmp/alphacode-server.log 2>&1
