# Using device-qa

For checklist testing of an installed Android app. Not for implementation, unit tests or design judgment.

1. Obtain the app map, device alias and checklist. Record the original value of every setting to be changed.
2. Use labels from the UI dump and the actual screen dimensions. Check for the next screen every two seconds. Not found or timed out is not a pass.
3. Use separate headless emulators only for independent areas. Use hardware GPU and profile or release builds. Inspect payments only on real devices.
4. Stop if the dump fails. For an idle-state error, recommend setting animation scale to zero. Inspect reduced screenshots first. If a screenshot has zero bytes, retry or save on the device and retrieve it.
5. Restore settings and prove it with a dump. Give each verdict and its dump, screenshot or log evidence. Mark blocked items BLOCKED with the one thing needed, and untested items NOT RUN.

Output: first line `QA: PASS|FAIL|BLOCKED|PARTIAL`, results table and evidence of restoration.
