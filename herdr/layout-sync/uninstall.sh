#!/bin/sh
# Removes the launchd job install.sh added. Leaves layouts/main-usage.json in place:
# switch Herdr to another layout first if you no longer want it.
set -eu

LABEL="local.herdr-usage.layout-sync"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Removed $LABEL."
