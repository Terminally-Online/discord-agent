#!/bin/bash
# <xbar.title>Agent Status</xbar.title>
# <xbar.version>1.0</xbar.version>
# <xbar.desc>Menu-bar dot for the Discord agent. Click to toggle online/offline.</xbar.desc>
# SwiftBar status dot — click the dot to pause/play the daemon.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CTL="$DIR/menubar/bibloctl.sh"

PID=$(/usr/bin/pgrep -f "/dist/daemon/index.js" | head -1)
if /usr/bin/curl -s -m 2 http://127.0.0.1:11434/api/version >/dev/null 2>&1; then OLLAMA="up"; else OLLAMA="down"; fi

if [ -n "$PID" ] && [ "$OLLAMA" = "up" ]; then
  DOT="🟢"
elif [ -n "$PID" ]; then
  DOT="🟡"
else
  DOT="🔴"
fi

if [ -n "$PID" ]; then STATE="running (pid $PID)"; ACTION="Stop"; else STATE="stopped"; ACTION="Start"; fi

echo "$DOT"
echo "---"
echo "daemon: $STATE"
echo "ollama: $OLLAMA"
echo "---"
echo "$ACTION | bash=\"$CTL\" param1=\"toggle\" terminal=false refresh=true"
echo "Refresh | refresh=true"
