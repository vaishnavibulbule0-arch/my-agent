#!/bin/bash

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

# ── Options ──────────────────────────────────────────────────────────────────
# Pass --visible to show the browser window (useful for first-time login)

HEADLESS=true
PORT="${PORT:-3000}"

for arg in "$@"; do
  case $arg in
    --visible) HEADLESS=false ;;
    --port=*)  PORT="${arg#*=}" ;;
  esac
done

export HEADLESS
export PORT

# ── Checks ───────────────────────────────────────────────────────────────────

if ! command -v node &>/dev/null; then
  echo "Error: Node.js is not installed."
  exit 1
fi

if [ ! -d "$DIR/node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

# ── Clear port if already in use ─────────────────────────────────────────────

EXISTING=$(lsof -ti:$PORT 2>/dev/null)
if [ -n "$EXISTING" ]; then
  echo "  Freeing port $PORT (PID $EXISTING)…"
  kill -9 $EXISTING 2>/dev/null
  sleep 1
fi

# ── Start ─────────────────────────────────────────────────────────────────────

echo ""
echo "  AI Bridge"
echo "  ─────────────────────────────────"
echo "  UI  → http://localhost:$PORT"
echo "  API → http://localhost:$PORT/api/chat"
if [ "$HEADLESS" = "false" ]; then
  echo "  Mode: visible browser (login mode)"
else
  echo "  Mode: headless"
fi
echo "  ─────────────────────────────────"
echo "  Press Ctrl+C to stop"
echo ""

# Open browser after a short delay
(sleep 3 && open "http://localhost:$PORT") &

node src/server.js
