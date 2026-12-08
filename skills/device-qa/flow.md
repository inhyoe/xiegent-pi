# Flow device QA

Part of the `device-qa` skill (was the separate `flow-device-qa` skill until 2026-11-17). Use it when a QA checklist must run on a real iPhone, or as repeatable Maestro flows on a real Android phone, without reinstalling the app.

maestro-runner (devicelab-dev, Apache-2.0) runs Maestro YAML flows on real iPhones and Android phones. It drives the app that is already installed: no `--app-file`, no reinstall. Use it where the other paths fail:
- Official Maestro has no real-iPhone support.
- `flutter test integration_test` / `flutter drive` on a real iPhone (iOS 26+) can hang on "Dart VM Service was not discovered" and leave the app on its splash screen.

Background and the failures behind each rule: `flow-research.md`. When to use it and what the lead prepares: `flow-usage.md`.

## Commands
```bash
MR="npx -y maestro-runner"
# iPhone (UDID from `xcrun xctrace list devices` or `$MR devices`)
DEVICELAB_IOS_AGENT_BUNDLE_ID=<bundle prefix the team owns>.qaagent \
  $MR --platform ios --device <UDID> --team-id <TEAM_ID> test --output <evidence>/reports f1.yaml f2.yaml
# Android
$MR --platform android --device <adb serial> test --output <evidence>/reports f1.yaml
$MR lint f1.yaml f2.yaml                          # syntax check, does not touch a device
$MR --platform <p> --device <id> hierarchy --compact --screenshot <evidence>/now.png
```
The lead gives the UDID or serial, the team id, and the agent bundle id. Several flow files in one `test` call run in that order in one session. Different devices can run at the same time; one device runs one session at a time.

## iPhone: one session per run
Every `test`, `hierarchy` or `screenshot` call on an iPhone starts a new UI-automation session. iOS shows "Automation Running" and makes the owner type the phone passcode for each new session, and there is no setting to skip it. So on an iPhone:
1. Write every flow first and `lint` them.
2. Run them all in ONE `test` call. Do not call `hierarchy` or `screenshot` separately; put `takeScreenshot` steps inside the flows instead.
3. Use at most one more call, only to clean up or re-check a failure.

The lead tells the owner before the run starts: enter the passcode once, then do not touch the phone. Pressing both volume buttons stops the automation.

## One-time iPhone setup (lead or owner, not the qa run)
- Xcode > Settings > Accounts is signed in to the Apple ID of the signing team. Without it the run fails with "No Accounts" or "No profiles for dev.devicelab.agent".
- A personal team cannot register the default agent id `dev.devicelab.agent`. Set `DEVICELAB_IOS_AGENT_BUNDLE_ID` to an id under a prefix the team owns (example: `com.<company>.qaagent`).
- On the first run the phone may show "Untrusted Developer". Trust it in Settings > General > VPN & Device Management.
- The first run builds and signs the agent (about 30 s). Later runs reuse it.

## Flow template
```yaml
appId: <bundle id or applicationId>
---
- launchApp:
    stopApp: true          # never clearState: true - it wipes the app's data
- extendedWaitUntil:
    visible: {id: <home screen id>}
    timeout: 30000
- takeScreenshot: <evidence>/01_home        # absolute path, no .png
```
- Selectors: Flutter `Semantics(identifier: 'x')` is matched by `id: x`, in release builds too. Find them with `rg "identifier: '" lib`. Match anything else by text regex: `tapOn: ".*(저장|Save).*"`.
- System dialogs and screens that may or may not appear: `runFlow: {when: {visible: "<regex>"}, commands: [...]}`, or `optional: true` on the step, so one surprise does not abort the rest of the session.
- Screens whose hierarchy you have never seen (system sheets, camera, payment): mark the step `optional: true` with a coordinate fallback. Right after a step that needs the owner's hand, do not make a guessed selector a required step.
- iOS: `hideKeyboard` often fails. Tap a non-input area (a section title) instead.
- Android with a Korean keyboard: typed Latin letters turn into Hangul. Use digit-only test data.
- Repo flows that start with `clearState: true` (often `common/launch.yaml`) are for disposable emulators. Copy their steps, never run them as-is on a real phone.

## Real-data phones
A personal phone holds the owner's real records. On it:
- Never uninstall, reinstall, `clearState`, or `--app-file`. Never log out, restore a backup, buy, or press anything that spends a paid credit.
- Give every test record a unique name the owner would never use (digits such as `71011`). Delete each one before the run ends. Never edit or delete a record you did not create.
- Start with a cleanup flow that removes leftover test records from an earlier, interrupted run. It must match only those exact names, guarded by `runFlow: when: visible:`.
- Close unsaved forms with X and choose discard. Close share sheets and export dialogs without sending.
- Before changing a setting, screenshot its current value. Put it back in the same session and screenshot again.

## Evidence
```bash
python3 - <<'PY'
import json, glob
r = json.load(open(sorted(glob.glob('<evidence>/reports/*/report.json'))[-1]))
print(r['status'], r['summary'])
for f in r['flows']: print(f['name'], f['status'], f['commands'])
PY
```
Per-flow step results are in `flows/flow-NNN.json` next to `report.json`, failure screenshots in `assets/`, and the driver log in `maestro-runner.log`. Shrink screenshots before reading them: `sips -Z 900 in.png --out in_s.png` (macOS), or `ui.py small` from `device-qa`. A PASS cites a screenshot and the on-screen text it shows. A step marked passed only proves the step ran; check the screenshot for the expected result.
