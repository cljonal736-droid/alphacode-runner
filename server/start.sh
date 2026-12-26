#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
[ -d node_modules/node-pty ] || npm install --omit=dev

pkill -f "node.*server\.js" 2>/dev/null || true
echo "=== start $(date -u +%FT%TZ) ===" >> /tmp/alphacode-server.log
nohup node server.js </dev/null >>/tmp/alphacode-server.log 2>&1 &
disown

# Ghost-text ka coding model: pehli baar download hota hai (kuch minute), baad me seedha chalu.
# Band karna ho to devcontainer me ALPHA_MODEL=off rakho. Log: /tmp/alphacode-model.log
if [ "${ALPHA_MODEL:-on}" != "off" ]; then
  nohup node model-setup.js </dev/null >>/tmp/alphacode-model.log 2>&1 &
  disown
fi
