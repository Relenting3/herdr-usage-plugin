"""Tests for build_layout.py's layout edits. Run: python3 -m unittest herdr/layout-sync/test_build_layout.py"""

import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import build_layout  # noqa: E402


def shipped_layout():
    return {
        "id": "root",
        "type": "row",
        "children": [
            {
                "id": "work",
                "type": "column",
                "children": [
                    {"id": "terminals", "type": "block", "content": {"terminals": True}},
                    {"id": build_layout.SPACER_ID, "type": "block", "size": {"px": 8}},
                ],
            },
            {
                "id": "panel",
                "type": "column",
                "hidden": True,
                "children": [
                    {
                        "id": build_layout.PANEL_STACK_ID,
                        "type": "stack",
                        "active": "files",
                        "children": [
                            {"id": "files", "type": "block", "content": {"mod": "files", "props": {"bare": True}}},
                            {"id": "changes", "type": "block", "content": {"mod": "changes", "props": {"bare": True}}},
                        ],
                    }
                ],
            },
        ],
    }


class BuildTest(unittest.TestCase):
    def test_replaces_the_bottom_strip_with_the_usage_bar(self):
        built = build_layout.build(shipped_layout())
        work = build_layout.find_nodes(built, "work")[0][1]
        self.assertEqual(work["children"][1], build_layout.USAGE_BLOCK)

    def test_leaves_the_shipped_layout_untouched(self):
        shipped = shipped_layout()
        before = copy.deepcopy(shipped)
        build_layout.add_session_panel(build_layout.build(shipped))
        self.assertEqual(shipped, before)


class AddSessionPanelTest(unittest.TestCase):
    def test_appends_the_session_block_to_the_panel_stack(self):
        built = build_layout.build(shipped_layout())
        build_layout.add_session_panel(built)
        stack = build_layout.find_nodes(built, build_layout.PANEL_STACK_ID)[0][1]
        self.assertEqual([child["id"] for child in stack["children"]], ["files", "changes", "session"])
        self.assertEqual(stack["children"][2], build_layout.SESSION_BLOCK)
        self.assertEqual(stack["active"], "files")

    def test_refuses_a_layout_without_the_panel_stack(self):
        layout = shipped_layout()
        layout["children"].pop()
        with self.assertRaisesRegex(build_layout.LayoutChanged, "found 0"):
            build_layout.add_session_panel(layout)

    def test_refuses_a_panel_body_that_is_no_longer_a_stack(self):
        layout = shipped_layout()
        build_layout.find_nodes(layout, build_layout.PANEL_STACK_ID)[0][1]["type"] = "column"
        with self.assertRaisesRegex(build_layout.LayoutChanged, "no longer a stack"):
            build_layout.add_session_panel(layout)

    def test_refuses_a_layout_that_already_has_a_session_block(self):
        layout = shipped_layout()
        layout["children"].append({"id": "session", "type": "block"})
        with self.assertRaisesRegex(build_layout.LayoutChanged, "already has a block"):
            build_layout.add_session_panel(layout)


if __name__ == "__main__":
    unittest.main()
