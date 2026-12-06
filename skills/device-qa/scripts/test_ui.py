"""Tests for ui.py's Windows adb lookup: the account name is looked up, never written in the code.

Run: python skills/device-qa/scripts/test_ui.py
"""
import importlib.util
import os
import re
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().with_name("ui.py")


def load_ui():
    spec = importlib.util.spec_from_file_location("ui_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FindWinAdbTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.users = Path(os.path.realpath(self._tmp.name)) / "Users"
        self.users.mkdir()
        self.ui = load_ui()

    def install_adb(self, account):
        adb = self.users / account / self.ui.WIN_ADB_TAIL
        adb.parent.mkdir(parents=True)
        adb.write_text("")
        return str(adb)

    def find(self, home):
        return self.ui.find_win_adb(users_dir=str(self.users), home=home)

    def assertSamePath(self, got, expected):
        # Windows hosts mix "/" and "\\" in the joined path; compare the normalised forms
        self.assertIsNotNone(got)
        self.assertEqual(os.path.normpath(got), os.path.normpath(expected))

    def test_account_named_like_the_home_folder_is_found(self):
        adb = self.install_adb("alice")
        self.assertSamePath(self.find("/home/alice"), adb)

    def test_home_account_wins_over_other_accounts(self):
        self.install_adb("aaron")
        adb = self.install_adb("alice")
        self.assertSamePath(self.find("/home/alice"), adb)

    def test_other_account_is_used_when_the_home_name_has_no_sdk(self):
        self.install_adb("bob")
        (self.users / "alice").mkdir()
        self.assertSamePath(self.find("/home/alice"), str(self.users / "bob" / self.ui.WIN_ADB_TAIL))

    def test_accounts_are_tried_in_sorted_order(self):
        adb = self.install_adb("amy")
        self.install_adb("zed")
        self.assertSamePath(self.find("/home/nobody"), adb)

    def test_trailing_separators_on_home_are_ignored(self):
        adb = self.install_adb("alice")
        self.assertSamePath(self.find("/home/alice/"), adb)
        self.assertSamePath(self.find("/home/alice\\"), adb)

    def test_none_when_no_account_has_the_sdk(self):
        (self.users / "alice").mkdir()
        self.assertIsNone(self.find("/home/alice"))

    def test_none_when_the_users_folder_is_missing(self):
        self.assertIsNone(self.ui.find_win_adb(users_dir=str(self.users / "missing"), home="/home/alice"))

    def test_explicit_empty_home_is_not_replaced_by_the_real_home(self):
        # "" means "no home-named account"; only None falls back to the real home folder
        real = os.path.basename(os.path.expanduser("~").rstrip("/\\"))
        self.install_adb("!first")
        if real and real != "!first":
            self.install_adb(real)
        self.assertSamePath(self.find(""), str(self.users / "!first" / self.ui.WIN_ADB_TAIL))
        self.assertSamePath(self.ui.find_win_adb(users_dir=str(self.users)), str(self.users / (real if real and real != "!first" else "!first") / self.ui.WIN_ADB_TAIL))

    def test_shared_folders_are_not_accounts(self):
        # Public is writable by every local user: a planted adb.exe there must not be picked
        for shared in ("Public", "Default", "Default User", "All Users"):
            self.install_adb(shared)
        self.assertIsNone(self.find("/home/alice"))
        self.assertIsNone(self.find("/home/Public"))
        adb = self.install_adb("bob")
        self.assertSamePath(self.find("/home/alice"), adb)

    def test_dot_names_in_home_cannot_leave_the_users_folder(self):
        outside = self.users.parent / self.ui.WIN_ADB_TAIL
        outside.parent.mkdir(parents=True)
        outside.write_text("")
        self.assertIsNone(self.find("/x/.."))
        self.assertIsNone(self.find("/x/."))

    def test_empty_home_does_not_match_the_users_folder_itself(self):
        # an empty basename must be skipped, not joined into users_dir/adb-tail
        (self.users / self.ui.WIN_ADB_TAIL).parent.mkdir(parents=True)
        (self.users / self.ui.WIN_ADB_TAIL).write_text("")
        self.assertIsNone(self.find("/"))


class SourceTest(unittest.TestCase):
    def test_no_fixed_windows_user_path_in_the_source(self):
        source = SCRIPT.read_text(encoding="utf-8")
        # both separators: /mnt/c/Users/<name> and C:\Users\<name>, with or without a trailing one
        self.assertIsNone(re.search(r"Users[\\/]+(?!<)[A-Za-z0-9._-]+", source))
        self.assertIsNotNone(re.search(r"Users[\\/]+(?!<)[A-Za-z0-9._-]+", "C:\\Users\\bob"), "the pattern must see a backslash path")


if __name__ == "__main__":
    unittest.main()
