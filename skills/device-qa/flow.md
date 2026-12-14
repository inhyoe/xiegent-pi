# Flow device QA

Part of `device-qa`. Use it to run a QA checklist on a real iPhone, or as repeatable Maestro flows on a real Android phone, without reinstalling the app.

maestro-runner (devicelab-dev, Apache-2.0) runs Maestro YAML flows against the already-installed app (no `--app-file`, no reinstall). It covers what the alternatives cannot: official Maestro has no real-iPhone support, and `flutter test integration_test` / `flutter drive` on an iOS 26+ iPhone can hang on "Dart VM Service was not discovered", leaving the app on its splash screen.

Failure background: `flow-research.md`. When to use it and lead preparation: `flow-usage.md`.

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
The lead supplies the UDID or serial, team id, and agent bundle id. Flow files in one `test` call run in order in one session. Different devices run at the same time; one device runs one session at a time.

## iPhone: one session per run
Each `test`, `hierarchy`, or `screenshot` call opens a new automation session, and iOS makes the owner type the passcode for each one (no setting skips it). So:
1. Write and `lint` every flow first.
2. Run them all in ONE `test` call, with `takeScreenshot` steps inside the flows and no separate `hierarchy` or `screenshot` calls.
3. Make at most one more call, only to clean up or re-check a failure.

The lead tells the owner beforehand: enter the passcode once, then don't touch the phone. Both volume buttons together stop the automation.

## One-time iPhone setup (lead or owner, not the qa run)
- Xcode > Settings > Accounts is signed in to the signing team's Apple ID; otherwise the run fails with "No Accounts" or "No profiles for dev.devicelab.agent".
- A personal team cannot register the default id `dev.devicelab.agent`: set `DEVICELAB_IOS_AGENT_BUNDLE_ID` to an id under a prefix the team owns (e.g. `com.<company>.qaagent`).
- If the phone shows "Untrusted Developer", trust it under Settings > General > VPN & Device Management.
- The first run builds and signs the agent (about 30 s); later runs reuse it.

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
- Selectors: Flutter `Semantics(identifier: 'x')` matches `id: x` (release builds too); find them with `rg "identifier: '" lib`. Otherwise match text by regex: `tapOn: ".*(저장|Save).*"`.
- Dialogs or screens that may not appear: `runFlow: {when: {visible: "<regex>"}, commands: [...]}` or `optional: true`, so one surprise doesn't abort the session.
- Unseen screens (system sheets, camera, payment): `optional: true` with a coordinate fallback. After a step that needs the owner's hand, keep guessed selectors optional.
- iOS `hideKeyboard` often fails; tap a non-input area (a section title).
- Android Korean keyboard turns typed Latin letters into Hangul; use digit-only test data.
- Repo flows starting with `clearState: true` (often `common/launch.yaml`) are for disposable emulators: copy their steps, never run them as-is on a real phone.

## Real-data phones
A personal phone holds the owner's records. On it:
- Never uninstall, reinstall, `clearState`, or `--app-file`; never log out, restore a backup, buy, or spend a paid credit.
- Name every test record uniquely, with something the owner would never use (digits such as `71011`), and delete each before the run ends. Never edit or delete a record you did not create.
- Start with a cleanup flow that removes leftovers from an interrupted run, matching only those exact names, guarded by `runFlow: when: visible:`.
- Close unsaved forms with X and discard; close share sheets and export dialogs without sending.
- Screenshot a setting before changing it, restore it in the same session, and screenshot again.

## Evidence
```bash
python3 - <<'PY'
import json, glob
r = json.load(open(sorted(glob.glob('<evidence>/reports/*/report.json'))[-1]))
print(r['status'], r['summary'])
for f in r['flows']: print(f['name'], f['status'], f['commands'])
PY
```
Step results are in `flows/flow-NNN.json` beside `report.json`, failure screenshots in `assets/`, the driver log in `maestro-runner.log`. Shrink screenshots before reading: `sips -Z 900 in.png --out in_s.png` (macOS) or `ui.py small` from `device-qa`. A PASS cites a screenshot and the on-screen text; a passed step only proves it ran, so check the screenshot for the expected result.
