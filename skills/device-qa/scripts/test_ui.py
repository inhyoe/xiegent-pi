"""Tests for ui.py: Windows adb lookup and fake-adb command evidence.

Run: python skills/device-qa/scripts/test_ui.py
"""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import os
import re
import runpy
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib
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


class CommandEvidenceTest(unittest.TestCase):
    XML = (b'<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\n'
           b'<hierarchy><node text="Open settings" bounds="[10,20][50,60]"/></hierarchy>')

    @staticmethod
    def png(rgb=b"\x10\x20\x30"):
        def chunk(kind, payload):
            return (struct.pack(">I", len(payload)) + kind + payload
                    + struct.pack(">I", zlib.crc32(kind + payload)))

        return (b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(b"\0" + rgb)) + chunk(b"IEND", b""))

    @staticmethod
    def adb_result(code=0, output=b"", error=b""):
        return subprocess.CompletedProcess([], code, stdout=output, stderr=error)

    def run_ui(self, *args, results):
        with tempfile.TemporaryDirectory() as tmp:
            shots = Path(tmp)
            before = self.png()
            (shots / "existing.png").write_bytes(before)
            config = {"QA_ADB": "fake-adb", "QA_DEVICES": "phone=test-serial", "QA_SHOTS": tmp}
            out, err = io.StringIO(), io.StringIO()
            status = 0
            with (patch.dict(os.environ, config), patch.object(sys, "argv", [str(SCRIPT), *args]),
                  patch("subprocess.run", side_effect=results) as adb,
                  patch("time.sleep"), redirect_stdout(out), redirect_stderr(err)):
                try:
                    runpy.run_path(str(SCRIPT), run_name="__main__")
                except SystemExit as exc:
                    status = exc.code or 0
                    if isinstance(status, str):
                        print(status, file=sys.stderr)
                        status = 1
            return (status, out.getvalue(), err.getvalue(), adb.call_args_list,
                    {p.name: p.read_bytes() for p in shots.iterdir()})

    def test_tap_success_and_device_offline(self):
        ok, output, error, calls, _ = self.run_ui(
            "tap", "phone", "Open settings",
            results=[self.adb_result(output=self.XML), self.adb_result()])
        self.assertEqual((ok, error), (0, ""))
        self.assertIn("tapped 'Open settings' at 30,40", output)
        self.assertEqual(calls[-1].args[0], ["fake-adb", "-s", "test-serial", "shell", "input tap 30 40"])

        denied, output, error, _, _ = self.run_ui(
            "tap", "phone", "Open settings",
            results=[self.adb_result(output=self.XML), self.adb_result(1, error=b"error: device offline")])
        self.assertNotEqual(denied, 0)
        self.assertIn("device offline", error)
        self.assertNotIn("tapped", output)

    def test_shot_success_publishes_one_complete_png(self):
        png = self.png(b"\x80\xa0\xc0")
        status, output, error, calls, files = self.run_ui(
            "shot", "phone", "existing", results=[self.adb_result(output=png)])
        self.assertEqual((status, error), (0, ""))
        self.assertTrue(output.strip().endswith("existing.png"))
        self.assertEqual(calls[0].args[0], ["fake-adb", "-s", "test-serial", "exec-out", "screencap", "-p"])
        self.assertEqual(files, {"existing.png": png})

    def test_shot_failure_preserves_older_evidence_without_announcing_it(self):
        cases = [
            (self.adb_result(1, output=self.png(), error=b"error: device offline"), "device offline"),
            (self.adb_result(), "PNG"),
            (self.adb_result(output=self.png()[:-12]), "PNG"),
            (subprocess.TimeoutExpired(["fake-adb"], 60), "timed out"),
        ]
        for result, diagnostic in cases:
            with self.subTest(diagnostic=diagnostic):
                status, out, error, _, files = self.run_ui("shot", "phone", "existing", results=[result])
                self.assertNotEqual(status, 0)
                self.assertEqual(out, "")
                self.assertIn(diagnostic, error)
                self.assertEqual(files, {"existing.png": self.png()})

    def test_dump_retries_without_using_xml_from_a_failed_command(self):
        bad = self.adb_result(1, output=self.XML, error=b"could not get idle state")
        retry_status, output, error, calls, _ = self.run_ui(
            "dump", "phone", results=[bad, self.adb_result(output=self.XML)])
        self.assertEqual((retry_status, error), (0, ""))
        self.assertIn("Open settings", output)
        self.assertEqual(len(calls), 2)
        self.assertIn("&& uiautomator dump ", calls[0].args[0][-1])
        self.assertIn("&& cat ", calls[0].args[0][-1])

        status, output, error, calls, _ = self.run_ui("dump", "phone", results=[bad, bad, bad])
        self.assertNotEqual(status, 0)
        self.assertNotIn("Open settings", output)
        self.assertIn("could not get idle state", error)
        self.assertEqual(len(calls), 3)


class SourceTest(unittest.TestCase):
    def test_no_fixed_windows_user_path_in_the_source(self):
        source = SCRIPT.read_text(encoding="utf-8")
        # both separators: /mnt/c/Users/<name> and C:\Users\<name>, with or without a trailing one
        self.assertIsNone(re.search(r"Users[\\/]+(?!<)[A-Za-z0-9._-]+", source))
        self.assertIsNotNone(re.search(r"Users[\\/]+(?!<)[A-Za-z0-9._-]+", "C:\\Users\\bob"), "the pattern must see a backslash path")


if __name__ == "__main__":
    unittest.main()
