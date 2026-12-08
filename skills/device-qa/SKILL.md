---
name: device-qa
description: Drives Android phones and emulators over adb to run QA checklists - read the screen as text, tap by label, wait for a label, take and shrink screenshots - and starts headless emulators for parallel test areas. Use when a QA run needs to operate an installed app on a device; not for writing app code or unit tests.
---

# Device QA kit

For a real iPhone, or for repeatable Maestro flows on a real phone that must keep its data, read `flow.md` in this folder instead (maestro-runner; one automation session per iPhone run).

The lead runs at most 3 state-reading commands itself; screen operation and checklists go to the qa role.

`scripts/ui.py` reads the screen through `uiautomator dump`, so you act on labels instead of pixels. Flutter widgets expose their text as `desc=`.

## Setup per run
```bash
export QA_DEVICES="lg=<serial>,pixel=<serial>,emu1=emulator-5560"   # aliases; the lead gives the serials
export QA_SHOTS=<dir for screenshots>
UI="python3 <this skill dir>/scripts/ui.py"
```
On WSL the Windows adb (`/mnt/c/Users/<user>/AppData/Local/Android/Sdk/platform-tools/adb.exe`) is used by default. Do not start or kill adb servers.

## Commands
- `$UI dump <dev>`: list visible nodes as `[x1,y1,x2,y2] flags class 'text | desc=...'` (C = clickable).
- `$UI tap <dev> '<regex>' [index]`: tap the centre of the first node whose label matches. Exit code 2 = not found.
- `$UI wait <dev> '<regex>' [seconds]`: poll every 2 s until a node matches. Exit code 3 = timeout.
- `$UI shot <dev> <name>` saves `<QA_SHOTS>/<name>.png`. Before looking at it, run `uv run --with pillow python3 <skill>/scripts/ui.py small <png>`, then read the `_s.jpg`: full-size screenshots cost about 4 times the tokens.
- Raw input: `adb -s <serial> shell input tap X Y | swipe x1 y1 x2 y2 300 | keyevent KEYCODE_BACK | text 'abc'`.
- Notifications: `adb -s <serial> shell dumpsys notification --noredact | grep -A40 'pkg=<package>'`.
- Airplane mode: `adb -s <serial> shell cmd connectivity airplane-mode enable|disable`.
- Fresh first run: `adb -s <serial> shell pm clear <package>`. Use it only on devices the lead marks as disposable.

## Emulators for parallel areas
Test areas that do not depend on each other run on separate headless emulators (about 3 GB RAM each, 2 minutes to boot):
```bash
SDK='C:\Users\<user>\AppData\Local\Android\Sdk'
powershell.exe -NoProfile -c "Start-Process -WindowStyle Hidden -FilePath '$SDK\emulator\emulator.exe' -ArgumentList '-avd','<AVD>','-port','5560','-no-window','-no-audio','-no-boot-anim','-no-snapshot','-dns-server','8.8.8.8','-gpu','host'"
adb -s emulator-5560 shell getprop sys.boot_completed   # poll every 2 s until 1
```
Use `-gpu host` (hardware GPU). With `swiftshader_indirect`, rendering runs on the CPU, the app can reach 100% CPU and taps are dropped. Flutter debug builds are also too slow on x86 emulators (JIT): install a profile or release build there.
Emulators do not forward ping (ICMP). To check the network, send HTTP instead: `toybox nc -w 5 <host> 80`. Play Store billing needs a signed-in license-tester account, so billing checks belong on real devices.

## Notes
- Fit a check to the screen size you see in `dump`. Do not hard-code coordinates from another device.
- A system dialog in another language (Japanese, Korean) still shows its buttons in `dump`, so match them by their text.
