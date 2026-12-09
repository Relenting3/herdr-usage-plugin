#!/usr/bin/env python3
"""Rebuild the main-usage layout from Herdr's shipped main layout.

Herdr restores its shipped layouts/main.json on every update, and a copy of it
(a clone or a -edited file) is never updated. So instead of keeping a copy by hand,
this script derives one: it reads the shipped main.json, puts the usage bar in place
of its empty bottom strip, adds the Session panel (session-changes) beside Files and
Changes in the right-hand panel, and writes layouts/main-usage.json. A launchd job runs it
whenever main.json changes, so Herdr's layout updates reach the copy on their own.

It never touches Herdr's own files. When the shipped layout no longer has the
expected bottom strip, it leaves main-usage.json as it was and writes the reason to
the status file, which the usage bar shows as a warning. When only the right-hand
panel changed shape, it still writes the layout with the bar, leaves the Session panel
out, and reports that as a warning the same way.

Exit codes: 0 built or already up to date; 1 the shipped layout can't be used (or
Herdr rejected the result, which was then rolled back); 2 unexpected error.
"""

import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERDR_HOME = Path(os.environ.get("HERDR_APP_HOME", Path.home() / ".config" / "herdr-app"))
SHIPPED_LAYOUT = HERDR_HOME / "layouts" / "main.json"
BUILT_LAYOUT = HERDR_HOME / "layouts" / "main-usage.json"
# Not .json: Herdr loads every layouts/*.json as a layout.
PREVIOUS_LAYOUT = HERDR_HOME / "layouts" / "main-usage.json.prev"
STATUS_FILE = Path.home() / ".cache" / "herdr-usage" / "layout-status.json"

# The shipped layout's empty strip under the work area (8px since Herdr 0.1.19).
SPACER_ID = "work-bottom"
USAGE_BLOCK = {
    "id": "usage",
    "type": "block",
    "size": {"px": 28},
    "content": {"mod": "workspace-status-usage"},
}
# The right-hand panel's stack of Files and Changes; the Session panel joins it.
PANEL_STACK_ID = "panel-body"
SESSION_BLOCK = {
    "id": "session",
    "type": "block",
    "content": {"mod": "session-changes", "props": {"bare": True, "panel": True}},
}
# Herdr reloads a saved layout at once; give it a moment before asking for errors.
RELOAD_WAIT_SECONDS = 2


class LayoutChanged(Exception):
    """The shipped layout no longer has the shape this script relies on."""


def find_nodes(node, node_id, parent=None):
    """Every (parent, node) pair in the layout tree whose id is node_id."""
    found = [(parent, node)] if node.get("id") == node_id else []
    for child in node.get("children", []):
        found.extend(find_nodes(child, node_id, node))
    return found


def build(shipped):
    """The shipped layout with the usage bar in place of its bottom strip.

    Raises LayoutChanged when the strip is missing, appears more than once, is no
    longer an empty row, or when the shipped layout already uses the bar's id.
    """
    if find_nodes(shipped, USAGE_BLOCK["id"]):
        raise LayoutChanged(f'the shipped layout already has a block with id "{USAGE_BLOCK["id"]}"')
    matches = find_nodes(shipped, SPACER_ID)
    if len(matches) != 1:
        raise LayoutChanged(f'expected one "{SPACER_ID}" block in the shipped layout, found {len(matches)}')
    parent, spacer = matches[0]
    if parent is None or parent.get("type") != "column":
        raise LayoutChanged(f'"{SPACER_ID}" is no longer at the bottom of a column')
    if spacer.get("children") or spacer.get("content"):
        raise LayoutChanged(f'"{SPACER_ID}" is no longer empty')
    built = json.loads(json.dumps(shipped))
    built_parent, _ = find_nodes(built, SPACER_ID)[0]
    index = next(i for i, child in enumerate(built_parent["children"]) if child.get("id") == SPACER_ID)
    built_parent["children"][index] = dict(USAGE_BLOCK)
    return built


def add_session_panel(built):
    """Adds the Session block to the right-hand panel's stack, in place.

    Raises LayoutChanged when the stack is missing, appears more than once, is no
    longer a stack, or already has a block with the Session block's id.
    """
    if find_nodes(built, SESSION_BLOCK["id"]):
        raise LayoutChanged(f'the shipped layout already has a block with id "{SESSION_BLOCK["id"]}"')
    matches = find_nodes(built, PANEL_STACK_ID)
    if len(matches) != 1:
        raise LayoutChanged(f'expected one "{PANEL_STACK_ID}" stack in the shipped layout, found {len(matches)}')
    _, stack = matches[0]
    if stack.get("type") != "stack" or not isinstance(stack.get("children"), list):
        raise LayoutChanged(f'"{PANEL_STACK_ID}" is no longer a stack of panels')
    stack["children"].append(json.loads(json.dumps(SESSION_BLOCK)))


def write_atomically(path, text):
    temporary = path.with_name(f".{path.name}.tmp")
    temporary.write_text(text)
    os.replace(temporary, path)


def write_status(ok, message, herdr_version=None):
    STATUS_FILE.parent.mkdir(parents=True, exist_ok=True)
    status = {
        "ok": ok,
        "message": message,
        "herdr_version": herdr_version,
        "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    write_atomically(STATUS_FILE, json.dumps(status, indent=2) + "\n")


def herdr_version():
    """The version Herdr last ran, or None when its bookkeeping file can't be read."""
    try:
        return json.loads((HERDR_HOME / "update-notes.json").read_text()).get("last_run")
    except (OSError, ValueError) as error:
        log(f"could not read Herdr's version: {error}")
        return None


def herdr_errors_about(layout_name):
    """Errors the running Herdr reports for the layout, or None when Herdr isn't running."""
    try:
        result = subprocess.run(["herdr-app", "status"], capture_output=True, text=True, timeout=10)
        status = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError) as error:
        log(f"could not ask Herdr for errors (is it running?): {error}")
        return None
    return [error for error in status.get("errors", []) if layout_name in json.dumps(error)]


def log(message):
    print(f"{datetime.now().isoformat(timespec='seconds')} {message}", flush=True)


def main():
    version = herdr_version()
    try:
        shipped = json.loads(SHIPPED_LAYOUT.read_text())
        built = build(shipped)
    except (OSError, ValueError, LayoutChanged) as error:
        message = f"main-usage was not rebuilt for Herdr {version}: {error}"
        log(message)
        write_status(False, message, version)
        return 1
    # The usage bar still follows Herdr's update when only the Session panel can't be placed.
    session_warning = None
    try:
        add_session_panel(built)
    except LayoutChanged as error:
        session_warning = f"main-usage was rebuilt for Herdr {version} without the Session panel: {error}"
        log(session_warning)

    text = json.dumps(built, indent=2) + "\n"
    if BUILT_LAYOUT.exists() and BUILT_LAYOUT.read_text() == text:
        log(f"main-usage is already up to date with Herdr {version}'s main layout")
        write_status(session_warning is None, session_warning or "up to date", version)
        return 0

    if BUILT_LAYOUT.exists():
        shutil.copyfile(BUILT_LAYOUT, PREVIOUS_LAYOUT)
    write_atomically(BUILT_LAYOUT, text)
    time.sleep(RELOAD_WAIT_SECONDS)
    errors = herdr_errors_about(BUILT_LAYOUT.stem)
    if errors:
        if PREVIOUS_LAYOUT.exists():
            os.replace(PREVIOUS_LAYOUT, BUILT_LAYOUT)
        message = f"Herdr {version} rejected the rebuilt main-usage, so the previous one was kept: {errors}"
        log(message)
        write_status(False, message, version)
        return 1

    log(f"rebuilt main-usage from Herdr {version}'s main layout")
    write_status(session_warning is None, session_warning or "rebuilt", version)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # noqa: BLE001 - report anything unexpected through the bar, too
        message = f"main-usage rebuild failed unexpectedly: {error!r}"
        log(message)
        try:
            write_status(False, message)
        except OSError as status_error:
            log(f"could not write the status file: {status_error}")
        sys.exit(2)
