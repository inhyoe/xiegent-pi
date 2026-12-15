---
name: device-qa
description: "Run QA checklists on installed Android apps via adb, labels and screenshots, or parallel headless emulators. Real iPhone and Maestro flows. Not code or unit tests."
---

# Device QA kit
For real iPhones (one automation session/run) or repeatable, data-preserving Maestro flows on real phones, use `flow.md`. The lead may read state with at most three commands; qa handles screen operation and checklists.

## Setup per run
```bash
export QA_DEVICES="lg=<serial>,pixel=<serial>,emu1=emulator-5560"   # aliases; the lead gives the serials
export QA_SHOTS=<dir for screenshots>
UI="python3 <this skill dir>/scripts/ui.py"
```
WSL defaults to Windows adb. Never start or kill adb servers. Use local labels from `uiautomator dump` (Flutter: `desc=`), including translated system dialogs. Fit the current screen; don't reuse another device's coordinates.

## Commands
- `$UI dump <dev>`: visible bounds, flags (C = clickable), class, text and description.
- `$UI tap <dev> '<regex>' [index]`: tap matching label's centre (default first; exit 2 if absent).
- `$UI wait <dev> '<regex>' [seconds]`: check every 2 s; exit 3 on timeout.
- `$UI shot <dev> <name>`: save `<QA_SHOTS>/<name>.png`. First run `uv run --with pillow python3 <skill>/scripts/ui.py small <png>` and read `_s.jpg`.
- After `adb -s <serial> shell`: `input tap X Y`, `input swipe x1 y1 x2 y2 300`, `input keyevent KEYCODE_BACK`, `input text 'abc'` or `cmd connectivity airplane-mode enable|disable`. Use `pm clear <package>` only on devices the lead marked disposable.
- Notifications: `adb -s <serial> shell dumpsys notification --noredact | grep -A40 'pkg=<package>'`. Keep raw output private; redact sensitive data before reporting.

An adb command or invalid capture exits nonzero without reporting a tap or publishing a new screenshot. Do not use an older file at the same name as evidence for the failed attempt. Verify a sent tap by observing the expected screen or state.

## Emulators for parallel areas
Independent areas only; one headless emulator each (~3 GB RAM, ~2 min boot).
```bash
SDK='C:\Users\<user>\AppData\Local\Android\Sdk'
powershell.exe -NoProfile -c "Start-Process -WindowStyle Hidden -FilePath '$SDK\emulator\emulator.exe' -ArgumentList '-avd','<AVD>','-port','5560','-no-window','-no-audio','-no-boot-anim','-no-snapshot','-dns-server','8.8.8.8','-gpu','host'"
adb -s emulator-5560 shell getprop sys.boot_completed   # poll every 2 s until 1
```
Use host GPU and profile/release builds on x86 to avoid dropped taps. Test HTTP (`toybox nc -w 5 <host> 80`), not ICMP. Play billing requires a signed-in license tester on a real device.
