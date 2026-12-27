#!/usr/bin/env bash
# Nigraan: server.js kisi bhi wajah se mare (crash, pkill, restart) to 2 second me dobara chala deta hai.
# Saath me coding model ka dhyan rakhta hai: model server band ho to model-setup.js se dobara uthata hai.
# start.sh isse ek hi baar chalata hai (setsid se, taaki terminal band hone par ye na mare).
cd "$(dirname "$0")" || exit 1

LOG=/tmp/alphacode-server.log
LLAMA_PORT="${ALPHA_LLAMA_PORT:-8012}"
CHAT_PORT="${ALPHA_CHAT_PORT:-8013}" # sirf ALPHA_CHAT=on par dekha jaata hai

# Model watcher (background): model server na chal raha ho to model-setup.js chalao (wo khud download/start sambhalta hai)
if [ "${ALPHA_MODEL:-on}" != "off" ]; then
  (
    while true; do
      { curl -fs -m 2 "http://127.0.0.1:${LLAMA_PORT}/health" >/dev/null 2>&1 \
        && { [ "${ALPHA_CHAT:-off}" != "on" ] || curl -fs -m 2 "http://127.0.0.1:${CHAT_PORT}/health" >/dev/null 2>&1; }; } \
        || node model-setup.js >>/tmp/alphacode-model.log 2>&1
      sleep "${ALPHA_WATCH_SECS:-120}"
    done
  ) &
fi

# Server loop
while true; do
  echo "=== server start $(date -u +%FT%TZ) ===" >>"$LOG"
  node server.js </dev/null >>"$LOG" 2>&1
  echo "=== server band hua (code $?) $(date -u +%FT%TZ), 2s me dobara ===" >>"$LOG"
  sleep 2
done
