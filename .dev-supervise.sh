#!/bin/sh
# Keeps the football app online. If server.js stops, this script starts it again.
# Start it with:  sh .dev-supervise.sh > .dev-server.log 2>&1 &
# Stop it with:   kill "$(cat .dev-supervise.pid)" 2>/dev/null
cd /workspace/chats/b674a7601459fcfa6e56fff3 || exit 1

echo $$ > .dev-supervise.pid

# Dependencies are lost when the workspace is restored. Install them once.
if [ ! -d node_modules/express ] || [ ! -d node_modules/better-sqlite3 ]; then
  echo "[supervise] installing dependencies"
  npm ci --no-audit --no-fund >> .npm-install.log 2>&1
fi

while :; do
  echo "[supervise] starting server $(date -u +%H:%M:%S)"
  PORT=3000 node server.js
  code=$?
  echo "[supervise] server stopped with code $code, restart in 3s"
  sleep 3
done
