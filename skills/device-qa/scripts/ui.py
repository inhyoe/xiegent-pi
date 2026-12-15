#!/usr/bin/env python3
"""adb UI helper for device QA: dump, tap, wait, shot, small.

Environment:
  QA_ADB      adb binary (default: Windows adb via WSL interop, else `adb`)
  QA_DEVICES  aliases, e.g. "lg=LMV500N962cf514,pixel=11081FDD4002NN,emu1=emulator-5560"
  QA_SHOTS    screenshot directory (default: ./qa-shots)
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET

WIN_ADB_TAIL = "AppData/Local/Android/Sdk/platform-tools/adb.exe"
# Folders under /mnt/c/Users that are not user accounts. "Public" is writable by every local user,
# so an adb.exe planted there must never be chosen.
NOT_ACCOUNTS = {".", "..", "public", "default", "default user", "all users"}


def find_win_adb(users_dir="/mnt/c/Users", home=None):
    """Windows adb reached through WSL interop, or None when no account has the Android SDK.

    The Windows account name is not hard-coded: the account named like the home folder is tried
    first, then every other account under users_dir in sorted order. Shared folders such as Public
    are not accounts and are skipped."""
    if home is None:
        home = os.path.expanduser("~")
    names = [os.path.basename(home.rstrip("/\\"))]
    try:
        names += sorted(os.listdir(users_dir))
    except OSError:
        pass
    for name in names:
        if not name or name.lower() in NOT_ACCOUNTS:
            continue
        candidate = os.path.join(users_dir, name, WIN_ADB_TAIL)
        if os.path.exists(candidate):
            return candidate
    return None


ADB = os.environ.get("QA_ADB") or find_win_adb() or shutil.which("adb") or "adb"
ALIAS = dict(p.split("=", 1) for p in os.environ.get("QA_DEVICES", "").split(",") if "=" in p)
SHOTS = os.environ.get("QA_SHOTS", os.path.join(os.getcwd(), "qa-shots"))


class AdbError(Exception):
    """adb did not complete the requested operation."""


def adb(serial, *args, binary=False, timeout=60):
    op = f"adb {args[0]}"
    try:
        result = subprocess.run(
            [ADB, "-s", ALIAS.get(serial, serial), *args], capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise AdbError(f"{op} timed out after {timeout} seconds") from error
    except OSError as error:
        raise AdbError(f"{op} could not start: {error}") from error
    if result.returncode != 0:
        details = result.stderr.strip() or (result.stdout.strip() if not binary else b"")
        hint = details.decode("utf-8", "replace").splitlines()
        raise AdbError(f"{op} exited {result.returncode}: {hint[0][:300] if hint else 'no diagnostic'}")
    return result.stdout if binary else result.stdout.decode("utf-8", "replace").replace("\r", "")


def sh(serial, cmd, timeout=60):
    return adb(serial, "shell", cmd, timeout=timeout)


def dump(serial):
    """Fresh UI tree. The old file is removed first: a failed dump (for example
    'could not get idle state') would otherwise leave a stale screen behind."""
    last = ""
    for attempt in range(3):
        try:
            out = sh(serial, "rm -f /sdcard/ui.xml && uiautomator dump /sdcard/ui.xml 2>&1 && cat /sdcard/ui.xml")
            i = out.find("<?xml")
            if i >= 0:
                try:
                    return ET.fromstring(out[i:].encode("utf-8"))
                except ET.ParseError:
                    pass
            last = out.strip().splitlines()[0] if out.strip() else "no output"
        except AdbError as error:
            last = str(error)
        if attempt < 2:
            time.sleep(1)
    raise SystemExit(f"dump failed (fresh dump unavailable): {last}. If it says 'could not get idle state', set the global animation scales to 0.")


def nodes(root):
    for n in root.iter("node"):
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds", ""))
        if m:
            yield n, tuple(map(int, m.groups()))


def label(n):
    desc = n.get("content-desc")
    return (n.get("text") or "") + (" | desc=" + desc if desc else "")


def find(serial, pattern, index=0):
    rx = re.compile(pattern, re.S)
    hits = [(n, b) for n, b in nodes(dump(serial)) if rx.search(label(n))]
    return hits[index] if len(hits) > index else None


def cmd_dump(serial, *_):
    for n, (x1, y1, x2, y2) in nodes(dump(serial)):
        t = label(n).strip()
        flags = "".join(c for c, k in (("C", "clickable"), ("K", "checkable"), ("S", "scrollable")) if n.get(k) == "true")
        if t or flags:
            print(f"[{x1},{y1},{x2},{y2}] {flags:3} {n.get('class', '').split('.')[-1]:14} {t[:140]!r}")


def cmd_tap(serial, pattern, index="0"):
    h = find(serial, pattern, int(index))
    if not h:
        print(f"NOT FOUND: {pattern}")
        sys.exit(2)
    n, (x1, y1, x2, y2) = h
    x, y = (x1 + x2) // 2, (y1 + y2) // 2
    sh(serial, f"input tap {x} {y}")
    print(f"tapped {label(n)[:80]!r} at {x},{y}")


def cmd_wait(serial, pattern, timeout="20"):
    end = time.time() + float(timeout)
    while time.time() < end:
        if find(serial, pattern):
            print(f"found {pattern}")
            return
        time.sleep(2)
    print(f"TIMEOUT waiting {pattern}")
    sys.exit(3)


def cmd_shot(serial, name):
    data = adb(serial, "exec-out", "screencap", "-p", binary=True)
    # A complete PNG starts with the signature and IHDR and ends with IEND. Do not
    # create or replace evidence for an empty, non-PNG or visibly cut-off result.
    if not (data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
            and data.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")):
        raise AdbError("adb screencap did not return a complete PNG")
    path = os.path.join(SHOTS, f"{name}.png")
    temporary = None
    try:
        os.makedirs(SHOTS, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=os.path.dirname(path), prefix=".qa-shot-", delete=False) as f:
            temporary = f.name
            f.write(data)
        os.replace(temporary, path)
        temporary = None
    except OSError as error:
        raise SystemExit(f"could not save screenshot: {error}") from error
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass
    print(path)


def cmd_small(path, *_):
    """Downscale a screenshot to a JPEG small enough to read (needs Pillow: run via `uv run --with pillow`)."""
    from PIL import Image

    im = Image.open(path).convert("RGB")
    im.thumbnail((432, 936))
    out = re.sub(r"\.png$", "", path) + "_s.jpg"
    im.save(out, quality=80)
    print(out)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    c, target, *rest = sys.argv[1:]
    try:
        {"dump": cmd_dump, "tap": cmd_tap, "wait": cmd_wait, "shot": cmd_shot, "small": cmd_small}[c](target, *rest)
    except AdbError as error:
        sys.exit(str(error))
