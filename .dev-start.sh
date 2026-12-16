#!/bin/sh
cd /workspace/chats/b674a7601459fcfa6e56fff3 || exit 1
if [ ! -d node_modules/express ] || [ ! -d node_modules/better-sqlite3 ]; then
  echo "[dev-start] installing dependencies (workspace was restored without node_modules)"
  npm ci --no-audit --no-fund >> .npm-install.log 2>&1 || { echo "[dev-start] npm ci failed, see .npm-install.log"; exit 1; }
fi
export PORT=3000
exec node server.js
