#!/bin/sh
# Installs a launchd job that rebuilds Herdr's main-usage layout whenever Herdr's
# shipped layouts/main.json changes (that is, when Herdr updates), then builds it once.
# Safe to run again: it replaces the job. Undo with uninstall.sh.
set -eu

LABEL="local.herdr-usage.layout-sync"
SCRIPT="$(cd "$(dirname "$0")" && pwd)/build_layout.py"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/herdr-usage-layout-sync.log"
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
PYTHON="$(command -v python3)"
HERDR_APP="$(command -v herdr-app || true)"

if [ -z "$HERDR_APP" ]; then
  echo "herdr-app is not on PATH; install Herdr's command line tool first." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PYTHON</string>
    <string>$SCRIPT</string>
  </array>
  <key>WatchPaths</key>
  <array><string>$HERDR_HOME/layouts/main.json</string></array>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(dirname "$HERDR_APP"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>HERDR_APP_HOME</key><string>$HERDR_HOME</string>
  </dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL. It rebuilds $HERDR_HOME/layouts/main-usage.json; log: $LOG"
echo "Switch Herdr to it once with: herdr-app do layout.switch '{\"name\":\"main-usage\"}'"
