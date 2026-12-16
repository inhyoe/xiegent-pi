# Using the device-qa flow guide

Use [flow.md](flow.md) for real iPhone checks (signing, GPS, etc.), repeatable comparisons on real Android devices, and tests that must preserve installed apps and data. Use device-qa for exploration and flutter test for unit/widget tests. Leave design judgment to the user. The lead installs or updates the app beforehand.

## Before delegation
1. Prepare one installed app on one device, a checklist, device/team/app IDs, test record names and data protection rules. For iPhone verify the Xcode account, driver bundle ID and trust settings in [flow.md](flow.md).
2. Send one message in the user's language. First line: “If your iPhone asks for a passcode, enter it once and leave the phone untouched until the test finishes. Press both volume buttons together to stop.” Second line: any personal action needed, such as trusting a developer.
3. Have QA read flow.md first. Split work into batches of at most 20 minutes. Run serially on one device and in parallel across different devices. Use `addMedia` for photos and files.

## Output
In the evidence directory, save the flow YAML, `reports/<time>/report.json` and screenshots. Report PASS / FAIL / BLOCKED / NOT RUN per item, screen paths and text, iPhone run count, remaining test records (target zero) and restored settings.

Example: run pin creation, details, editing, photo and deletion in one session. Confirm zero test pins and restored settings; record both with the run count.
