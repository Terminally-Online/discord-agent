#!/bin/bash
# Start / stop / restart / toggle the agent's launchd daemon. Invoked by the SwiftBar menu.
# The launchd label is read from menubar/label.local (see label.local.example).
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="$(cat "$DIR/menubar/label.local" 2>/dev/null || echo "com.local.discord-agent")"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

case "$1" in
  start)
    /bin/launchctl enable "$DOMAIN/$LABEL"
    /bin/launchctl bootstrap "$DOMAIN" "$PLIST"
    ;;
  stop)
    /bin/launchctl bootout "$DOMAIN/$LABEL"
    /bin/launchctl disable "$DOMAIN/$LABEL"
    ;;
  restart)
    /bin/launchctl kickstart -k "$DOMAIN/$LABEL"
    ;;
  toggle)
    if /usr/bin/pgrep -f "/dist/daemon/index.js" >/dev/null 2>&1; then
      /bin/launchctl bootout "$DOMAIN/$LABEL"
      /bin/launchctl disable "$DOMAIN/$LABEL"
    else
      /bin/launchctl enable "$DOMAIN/$LABEL"
      /bin/launchctl bootstrap "$DOMAIN" "$PLIST"
    fi
    ;;
  *)
    echo "usage: bibloctl.sh {start|stop|restart|toggle}" >&2
    exit 1
    ;;
esac
