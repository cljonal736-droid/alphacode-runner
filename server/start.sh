#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
[ -d node_modules/node-pty ] || npm install --omit=dev
pkill -f "[n]ode server.js" 2>/dev/null || true
setsid -f node server.js </dev/null >/tmp/alphacode-server.log 2>&1
