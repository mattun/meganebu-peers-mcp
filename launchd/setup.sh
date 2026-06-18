#!/bin/bash
# Setup claude-peers broker as a launchd service
#
# Usage (on Mac mini):
#   cd /Users/flowos/meganebu-harness/tools/claude-peers-mcp
#   bash launchd/setup.sh
#
# Management:
#   launchctl stop  com.claude-peers.broker   # Stop
#   launchctl start com.claude-peers.broker   # Start
#   tail -f /tmp/claude-peers-broker.log      # View logs
#   launchctl unload ~/Library/LaunchAgents/com.claude-peers.broker.plist  # Disable

set -e

PLIST_NAME="com.claude-peers.broker.plist"
PLIST_SRC="$(cd "$(dirname "$0")" && pwd)/$PLIST_NAME"
PLIST_DST="$HOME/Library/LaunchAgents/$PLIST_NAME"
PEERS_DIR="${CLAUDE_PEERS_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"

# Resolve bun binary: PATH → ~/.bun/bin → /opt/homebrew/bin
if command -v bun >/dev/null 2>&1; then
  BUN_BIN=$(command -v bun)
elif [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_BIN="$HOME/.bun/bin/bun"
elif [ -x /opt/homebrew/bin/bun ]; then
  BUN_BIN=/opt/homebrew/bin/bun
else
  echo "bun not found in PATH, ~/.bun/bin, or /opt/homebrew/bin" >&2
  exit 127
fi

echo "=== claude-peers broker setup ==="
echo "Bun: $BUN_BIN"

# 1. Kill any existing broker processes
echo "Checking for existing broker processes..."
EXISTING=$(lsof -ti :7899 2>/dev/null || true)
if [ -n "$EXISTING" ]; then
    echo "Killing existing processes on port 7899: $EXISTING"
    kill $EXISTING 2>/dev/null || true
    sleep 1
fi

# 2. Unload existing launchd job if present
if launchctl list | grep -q "com.claude-peers.broker"; then
    echo "Unloading existing launchd job..."
    launchctl unload "$PLIST_DST" 2>/dev/null || true
fi

# 3. Install plist pointing at the harness-bundled peers path and resolved bun
sed -e "s|/Users/flowos/meganebu-harness/tools/claude-peers-mcp|$PEERS_DIR|g" \
    -e "s|/opt/homebrew/bin/bun|$BUN_BIN|g" "$PLIST_SRC" > "$PLIST_DST"
echo "Installed plist: $PLIST_DST"
echo "WorkingDirectory: $PEERS_DIR"

# 4. Load and start
launchctl load "$PLIST_DST"
sleep 2

# 5. Verify
if curl -s http://localhost:7899/health | grep -q "ok"; then
    echo ""
    echo "✅ Broker is running!"
    echo "   Port: 7899"
    echo "   Logs: /tmp/claude-peers-broker.log"
    echo ""
    echo "Management commands:"
    echo "  launchctl stop  com.claude-peers.broker"
    echo "  launchctl start com.claude-peers.broker"
    echo "  tail -f /tmp/claude-peers-broker.log"
else
    echo ""
    echo "❌ Broker failed to start. Check logs:"
    echo "   cat /tmp/claude-peers-broker.log"
    exit 1
fi
