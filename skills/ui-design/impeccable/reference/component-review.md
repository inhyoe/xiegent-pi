# Plan and asset review

Checkpoint for comp-led builds: every raster region has its plate and the plates gate has scored them, before any page code exists. The approved comp is the reference. The user reviews the plates that will ship and the production plan (which regions code draws); a painted region planned as code is the costliest comp-led mistake, caught here. Text, controls and chrome are judged later in the assembled first viewport.

## Plan, capture, serve

1. Run `sh "<skill-base-dir>/scripts/impeccable" component-review plan`. It writes `.impeccable/review/components.json` from the measured spec, comp and plate files, and refuses (naming each) while a raster region lacks its plate. Never write or edit that file: the packet derives from the spec, so every change goes in the regions file.
2. If the harness exposes `component_review`, call it with `manifest_path` = `.impeccable/review/components.json`. The host captures, presents and returns decisions. A suspended request is waiting for the user, not failed or approved.
3. Otherwise: `sh "<skill-base-dir>/scripts/impeccable" component-review capture --manifest .impeccable/review/components.json`, then start `sh "<skill-base-dir>/scripts/impeccable" component-review serve --session <returned session>` in the background, open the printed URL in the available browser, and wait (`serve` exits 0 on submit). Read decisions with `sh "<skill-base-dir>/scripts/impeccable" component-review status --session <id>`; `sh "<skill-base-dir>/scripts/impeccable" component-review verify --manifest .impeccable/review/components.json` confirms approval and refuses pending, needs-work and stale input. Never submit the page or write a receipt for the user.
4. `serve` exits 2 when the session has no browser and 4 after 30 idle minutes without a decision. Either way nobody is reviewing: stop waiting, approve nothing, build nothing past this checkpoint. End the run reporting the review as pending with its session ID so the user can resume. A waiting review is pending work, not a completed build.

## Act on the receipt

Apply the user's decisions as given, never your own favorable verdict. After any regions-file change, rerun `sh "<skill-base-dir>/scripts/impeccable" comp-spec --comp <comp.png> --regions <regions.json>` and produce new plates (with the asset producer when subagents are available).

- **approve**: when every item is approved and the inventory confirmed, advance to the hero.
- **revise** (plate): regenerate it at the same path with the feedback.
- **revise with split** (asset): replace the region with layers: a frame plate with a transparent opening (kind `plate`, same box), the content as its own `image` region at the opening's box, each moving part (shutter, door) as its own plate. Name layers after the original: `<id>-frame`, `<id>-view`, `<id>-shutter-left`.
- **revise** (plan item): edit the regions file per the feedback (resize/extend a raster region, split material into its own plate region, adjust the code region).
- **reclassify** (code region): set its `kind` to the user's choice and rewrite its `note` to describe the material.
- **missing**: add the region; produce its plate if raster.

Then rerun `plan`, `capture`, `serve`. Unchanged decisions carry over. Any spec change, or a plate replaced after acceptance, needs a new round; the build-phase gate stays closed until the current spec's review is accepted.

## Assemble and review

Build the first viewport from the approved plates and plan and run the hero gate; human review does not waive its integrity checks. After three failed hero attempts, or three failed responsive attempts before any first viewport is accepted, stop iterating and present the first-viewport review with the current build.

Write the second manifest at `.impeccable/review/hero.json` (fixed shape):

```json
{
  "schemaVersion": 2,
  "stage": "hero",
  "id": "hero",
  "title": "First viewport",
  "comp": {"path": ".impeccable/mocks/comp.png", "width": 1536, "height": 1024},
  "components": [{
    "id": "first-viewport",
    "name": "First viewport",
    "medium": "HTML / CSS",
    "note": "Assembled first viewport",
    "box": {"x": 0, "y": 0, "w": 1, "h": 1},
    "preview": {"kind": "page", "path": "index.html"},
    "dependencies": ["styles.css", "assets/plates/sky.png", "fonts/display.woff2"]
  }]
}
```

- `schemaVersion` is 2. Version 3 is the plan review packet (stage `components`); `codeRegions` and `specSha256` exist only in v3 and are refused here. `reviewGroup` is refused in hero manifests (v3 rejects it; other versions accept it only on a page preview in a `components`-stage manifest).
- `comp.path` is `comp` from `.impeccable/build/spec.json`; `width`/`height` are that PNG's pixel size.
- Exactly one component, `box` exactly `{"x": 0, "y": 0, "w": 1, "h": 1}`, `name`/`medium`/`note` strings.
- `preview.path` is the page entry the build gates (`artifact` in `.impeccable/build/state.json`).
- `dependencies` lists every other file the page loads (stylesheets, scripts, plates, images, fonts) as bare strings. All paths are project-relative and plain: no leading `./` or `/`, no `..`, no URL, no `?`, `#`, `%`, `:` or backslash. A request to an unlisted file or another host fails the capture.

The reference stays the approved comp. Use the same host tool, or `capture`, `serve`, `verify` with this manifest. Needs-work feedback starts another assembly round.

Acceptance closes human review for this build: never request plan, asset or assembly approval again.
- While the page renders what the user accepted, the hero score, palette check and numeric readings are advisory. Material vetoes still hold: missing or unreferenced plate, SVG illustration, organic clip, clipped plate, invented ink, failed rendered presence.
- A text, control or chrome region the accepted screenshot also lacks is settled by the acceptance. A plate it lacks is a question for the user, spelled out in the gate's reason; carry out their answer, including placing the plate, and don't move off what they accepted on your own.
- If the capture no longer matches the accepted screenshot, restore what they accepted; until then the readings apply.
- Finish the rest of the page, responsive behavior, finish checks and documentation with the accepted first viewport as the direction. This is first-viewport calibration, not a claim the user reviewed the rest. Shared stylesheet edits don't reopen approval; a later explicit user change is a new task.

Assembled-page capture runs inline and declared local scripts from the pinned inputs; network APIs, frames and workers are unavailable, and the initial viewport must settle before capture. Keep the real page and declare its scripts rather than removing behavior to pass review.

<!-- Condensed by Xiegent. -->
