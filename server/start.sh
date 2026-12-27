#!/usr/bin/env bash
# Runner shuru karta hai. Dobara chalane par koi nuksaan nahi (idempotent).
#   bash server/start.sh            -> nigraan na chal raha ho to chalu karo, chal raha ho to kuch nahi
#   bash server/start.sh --reload   -> chalta server restart (naya code uthane ke liye)
#                                       DHYAN: app ke terminal se mat chalana, wo terminal bhi kat jayega
cd "$(dirname "$0")" || exit 1
[ -d node_modules/node-pty ] || npm install --omit=dev

if pgrep -f "[s]upervisor.sh" >/dev/null; then
  echo "nigraan pehle se chal raha hai"
  # nigraan 2 second me naya server utha dega
  [ "$1" = "--reload" ] && pkill -f "[n]ode server.js" 2>/dev/null
  exit 0
fi

# Purane tareeke se chala koi akela server ho to hata do, phir nigraan ko chalao
pkill -f "[n]ode server.js" 2>/dev/null || true
setsid -f bash ./supervisor.sh </dev/null >>/tmp/alphacode-server.log 2>&1
echo "nigraan chalu ho gaya. Log: /tmp/alphacode-server.log, model: /tmp/alphacode-model.log"
