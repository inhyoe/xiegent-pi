Interactive live variant mode: select elements in the browser, pick a design action, and get AI-generated HTML+CSS variants hot-swapped via the dev server's HMR.

## Prerequisites

- A running dev server with HMR (Vite, Next.js, Bun, etc.), OR a static HTML file open in the browser. If the default port is busy, the app is very likely ALREADY running; probe the default URL before spawning a second server.
- Local checkout only. Injection into deployed production sites (including HTTPS) is unsupported; for production inspection use `sh "<skill-base-dir>/scripts/impeccable" detect <url>` or the browser extension. Do not disable browser security or weaken production CSP.

## Contract

Execute in order; skip and reorder nothing. Any tool output may carry `_instructions`: it is the authoritative next step for that situation and wins over this document.

1. Boot: `impeccable live`. If the request names or implies a file, route, or app inside a monorepo, run `sh "<skill-base-dir>/scripts/impeccable" live --target <path>` and continue from the returned `projectRoot`. Boot resolves the app root from dev-server config, persists it in `.impeccable/live/roots.json`, and every helper re-anchors to it; PRODUCT.md / DESIGN.md are found upward to the git root; relative args like `--file` resolve against the app root.
2. Open the app URL serving `pageFile` (from `package.json`, docs, terminal output, or an open tab). Never use `serverPort` (the helper, not the app). Cursor: `browser_navigate` to it before polling. Other harnesses: use the available browser tool; ask the user once if the URL is uncertain.
3. Poll with the default long timeout (600000 ms); never pass a short `--timeout=`. Run `impeccable live-poll` again immediately after every event or `--reply`. The global bar's Impeccable mark dims with a pulsing amber dot when nothing polls `/poll`; restart the poll to reconnect.
4. `generate`: reuse `event.scaffold`, read the screenshot if present, load the action's reference, deliver variants, `--reply done`, poll. Generate in this thread. The overlay preview is the verification channel: no screenshots, re-renders, or QA between generate and accept. Apply craft-floor's contrast, spacing, and type floors while writing; full verification runs once at accept.
5. `steer`: read `message` and `pageUrl`, do the work, `--reply steer_done`, poll. No pickup ack.
6. `accept` / `discard`: the poll script runs `impeccable live-accept`, acknowledges, and prints `_completionAck`. Plain accepts/discards are terminal; carbonize accepts stay recoverable until `impeccable live-complete --id EVENT_ID` runs. Finish that cleanup before polling.
7. If interrupted, run `impeccable live-status` or `impeccable live-resume` before guessing. The journal under `.impeccable/live/sessions/` is canonical and replays unacknowledged work; injected `live.js` re-attaches on page reopen. Use the direct-edit loop only when `live-resume` reports no active session.
8. `exit`: run Cleanup.

Harness policy:
- **Claude Code**: poll as a **background task** (no short timeout); the harness notifies on completion. Do not block the shell.
- **Cursor**: **one-shot** poll in a **background terminal** with notify on `"type":"(steer|generate|accept|discard|manual_edit_apply|variant_mount_failed|prefetch|exit)"`; handle, `--reply`, restart. No `--stream` (~5s pickup vs sub-second).
- **Codex**: one-shot poll in a **yielded foreground exec session**. No `&`, no `--stream`; never leave Live without an active foreground poll. SERVICE it: keep reading the session until it returns an event; never announce "waiting for the user" and idle.
- **Other harnesses**: one-shot foreground unless stdout reliably returns when a shell exits.

Delivery is atomic single-edit everywhere; use progressive publishing only where the poll loop is known not to block on extra calls. Chat is overhead: no recap, tutorial output, or pasting PRODUCT / DESIGN bodies; on failure, one or two short sentences.

## Poll loop

```
LOOP:
  sh "<skill-base-dir>/scripts/impeccable" live-poll   # default long timeout; no --timeout=
  Read JSON; dispatch on "type"

  "generate"  → Handle Generate; reply done; LOOP
  "steer"     → Handle Steer; reply steer_done; LOOP
  "accept"    → Handle Accept; complete carbonize cleanup if required; LOOP
  "discard"   → Handle Discard; LOOP
  "prefetch"  → Handle Prefetch; LOOP
  "manual_edit_apply" → Handle Manual Edit Apply; reply done|partial|error; LOOP
  "variant_mount_failed" → Fix the variant files; reply done --file <path>; LOOP
  "timeout"   → LOOP
  "exit"      → break → Cleanup
```

`variant_mount_failed` (`variant`, module `url`, `error`): the browser could not render what you published and shows an error card. Fix the files, then `--reply EVENT_ID done --file <manifest or source path>`; the browser retries itself.

`--stream` (experimental, never on Cursor): one long-lived process, one JSON line per event, `--reply` from a separate command; only for harnesses that read incremental stdout reliably.

## Start

```bash
sh "<skill-base-dir>/scripts/impeccable" live
```

Output JSON: `{ ok, serverPort, serverToken, pageFiles, roots, hasProduct, product, productPath, hasDesign, design, designPath, hasSurfaceBrief, surfaceBrief }`. `projectRoot` mirrors `roots.appRoot`. The surface brief rides along; do not run `impeccable surface-brief`. `serverPort`/`serverToken` belong to the helper server (`/live.js`, SSE, `/poll`), not the dev server; the page URL is whatever origin serves a `pageFiles` entry.

Precedence: **DESIGN.md wins on visual decisions; PRODUCT.md on durable product and voice; the surface brief on this surface's strategy.** Without DESIGN.md, extract identity from CSS variables, computed styles, and sibling components (Phase A). Identity preservation is the default; departure needs explicit redesign intent.

If output is `{ ok: false, error: "config_missing" | "config_invalid", path }`, read [live-setup.md](live-setup.md) and follow it. If `configDrift` is non-null, tell the user once which HTML files are uncovered and suggest adding them or switching `files` to a glob; never auto-edit the config.

## Recovery

The append-only journal under `.impeccable/live/sessions/` is canonical durable state. After interruption, missed polling, helper restart, or browser reload:

```bash
sh "<skill-base-dir>/scripts/impeccable" live-status      # helper state, active sessions, queued events; works with the helper down
sh "<skill-base-dir>/scripts/impeccable" live-resume --id SESSION_ID   # active snapshot, pending event, next safe action
sh "<skill-base-dir>/scripts/impeccable" live-complete --id SESSION_ID # canonical manual final acknowledgement after verified cleanup
```

Server restart: start `impeccable live-server` again, then poll; startup requeues unacknowledged events. Ask the user to click Go again only when `live-resume` says no active session exists.

## Handle `generate`

- **Replace mode** (default): `{id, action, freeformPrompt?, count, pageUrl, element, screenshotPath?, comments?, strokes?}`.
- **Insert mode** (`event.mode === "insert"`): `{id, mode: "insert", count, pageUrl, insert: { position, anchor }, placeholder: { width, height }, freeformPrompt?, screenshotPath?, comments?, strokes?}`. No `action`; needs a non-empty `freeformPrompt` **or** annotations. `placeholder` is a soft size hint.

Speed matters; the user is watching the element. Reuse preflight metadata, minimize discovery calls.

### Insert mode

1. Read the screenshot if present (annotations only).
2. Use `event.scaffold` if present and do not rerun the helper. Otherwise:

```bash
sh "<skill-base-dir>/scripts/impeccable" live-insert --id EVENT_ID --count EVENT_COUNT --position after \
  --element-id "ANCHOR_ID" --classes "class1,class2" --tag "section" --text "ANCHOR_TEXT"
```

`--position` ← `event.insert.position`; anchor flags map as in wrap. The scaffold has **no** `data-impeccable-variant="original"`; variants are net-new HTML+CSS at `insertLine`. On source-preview targets (`sourceWritten: false`, `wrapperBlock`, `replaceEndLine < replaceStartLine`) splice variants into `wrapperBlock` at the marker and insert at `replaceStartLine` in ONE edit. Choose the visitor mode from the surface and load [craft-floor.md](craft-floor.md) before writing net-new markup. Svelte targets use the component flow below (`mode: "insert"` in the manifest): single-root components under `componentDir`, no `data-impeccable-*`, route untouched during generation; accept splices the markup into `sourceFile`. Non-Svelte accept/discard removes the wrapper; the anchor is untouched.

### Replace mode

#### 1. Screenshot

`event.screenshotPath` exists **only when the user annotated before Go** (PNG with annotations baked in); read it before planning. When absent, do not ask for one or screenshot the page (it anchors you on the existing design and fights the three-direction brief); work from `element.outerHTML`, computed styles, and the prompt.

Annotations: a comment's `{x, y}` is element-local and binds to the child under that point. Comments and strokes are independent unless clearly paired. Strokes: closed loop = "this thing" (emphasis, not a clip region); arrow = direction/movement; cross/slash = delete; scribble = emphasis or delete by context. If an ambiguous stroke changes the brief, ask one short question first; otherwise state your reading in one sentence.

#### 2. Wrap

If `event.scaffold` is present, the helper already found the source and computed the wrapper; skip the command. `event.scaffoldAttempted` with `scaffoldError` means preflight failed; use the command.

**Source-preview targets (`scaffold.sourceWritten: false`):** the helper did NOT write the wrapper. It gives `scaffold.wrapperBlock` plus the element's 1-indexed range (`replaceStartLine`, `replaceEndLine`). Splice variants into `wrapperBlock` at the "Variants: insert below this line" marker and replace `[replaceStartLine, replaceEndLine]` with the result in ONE edit; a separate scaffold write reloads the framework before your variants land and strands the browser at 0/N. (`replaceEndLine < replaceStartLine` = insert: remove nothing.) The `svelte-component` path never sets `sourceWritten`.

```bash
sh "<skill-base-dir>/scripts/impeccable" live-wrap --id EVENT_ID --count EVENT_COUNT --element-id "ELEMENT_ID" --classes "class1,class2" --tag "div" --text "TEXT_SNIPPET"
```

Flags (separate; never collapse into `--query`): `--element-id` ← `event.element.id`; `--classes` ← classes joined by commas; `--tag` ← tagName; `--text` ← first ~80 chars of textContent, **every call** (without it wrap lands on the first match among repeated siblings). Pass `--file PATH` if `event.pageUrl` implies the file. If `--text` still matches several, wrap exits `{ error: "element_ambiguous", candidates, fallback: "agent-driven" }`: pick the range from page context and write the wrapper manually per Handle fallback.

Success output: `{ file, insertLine, commentSyntax, styleMode, styleTag, cssSelectorPrefixExamples, cssAuthoring }` (plus the `sourceWritten: false` fields on source-preview targets). Run directly, wrap writes the wrapper itself and you splice variants at `insertLine`. `styleMode` is a detected capability: `scoped` = `@scope ([data-impeccable-variant="N"])` rules; `astro-global-prefixed` = explicit `[data-impeccable-variant="N"]` prefixes with the returned `styleTag`. `cssAuthoring` (styleTag, selector strategy, requirements, forbidden patterns) is the source of truth for the file; add no framework exception unless it says so.

**Svelte/SvelteKit:** `impeccable live-wrap` returns `previewMode: "svelte-component"`, `file` = temporary `node_modules/.impeccable-live/<id>/manifest.json`, `componentDir` = variant components, `sourceFile` = the real route. The scaffold is AST-based: `{#each}`/`{#if}` survive and a free each-collection crosses the contract as ONE structured prop (kind `collection`). `componentStubMarkup` is already written into every stub; do not read manifest or stubs back. EDIT `v1.svelte`, `v2.svelte`, ... in place (never delete and recreate), keep the stub's control flow and `propContract` prop names, never flatten a loop into literal items. Stub `<style>` is seeded with the rules that currently style the selection; restyle or delete freely, but on accept any seeded rule your variant does not re-declare is REMOVED from source. Use semantic class selectors, no `@scope`, no `data-impeccable-*`. Reply with `--file` = manifest path; the browser mounts compiled components so HMR keeps page state. Accept merges the chosen component back mechanically (markup restored to route expressions, CSS reconciled, params baked, indentation preserved); no post-accept cleanup on this path. When the selection holds constructs a detached preview cannot support (component tags, `bind:`/`use:`, await blocks, inline scripts, spread attributes), wrap returns the normal source-preview wrapper with `previewFallback: { from: "svelte-component", reason }`; follow it.

**Params on component-preview paths go in a sidecar, never an attribute** (Svelte parses `{` in attributes). Declare in `componentDir/params.json` keyed by variant number, schema from section 7:

```json
{ "1": [ {"id":"density","kind":"steps","default":"snug","label":"Density","options":[
    {"value":"airy","label":"Airy"},{"value":"snug","label":"Snug"} ]} ] }
```

Author the component `<style>` against `var(--p-<id>, default)` for `range`/`toggle` and `[data-p-<id>="…"]` for `steps`, inside `:global(...)` so runtime knob values on the mounted root reach your rules.

**Fallback errors** (wrap refuses non-source files: accepting into generated/untracked files is silent data loss), all with `fallback: "agent-driven"` (see Handle fallback): `file_is_generated` (`--file` points at a generated file), `element_not_in_source` with `generatedMatch` (element only exists generated), `element_not_found` (likely runtime-injected).

#### 3. Load the action's reference

`event.action === "impeccable"` (freeform): work from SKILL.md's design rules plus [craft-floor.md](craft-floor.md), choose the visitor mode from the surface, load no sub-command reference; still follow section 7's budget and freeform bias. Any other action (`bolder`, `quieter`, `distill`, `polish`, `typeset`, `colorize`, `layout`, `adapt`, `animate`, `delight`, `overdrive`): read `reference/<action>.md` before planning; its MUST params layer on top of the section 7 budget.

#### 4. Plan three variants: identity, mode, axes

Live varies **within identity** on an existing surface; three off-brand variants are the worst failure.

**Phase A: identity lock (non-skippable).** Sources in order: DESIGN.md visual fields; CSS custom properties; computed styles on the element and parent; sibling components. Write ONE sentence of what is on screen: dominant surface and accent (real values), loaded font pairing, layout topology (stacked / side-by-side / grid / asymmetric / overlay), surface treatment (corners, borders, shadows, decoration density), copy voice. Skip an axis rather than fabricate; name no aesthetic family. Every variant must read as this brand side by side. A missing DESIGN.md is no excuse.

**Phase B: mode.** **Default** keeps identity and varies expression (~90% of sessions). **Departure** rejects identity; only on the user's explicit ask in the current request ("redesign this", "rebuild from scratch", "something completely different"); stale critiques or notes do not authorize. Unsure = default (wrong default is recoverable; wrong departure is not).

**Phase C: plan.**
- *Default:* each variant commits to a different **primary axis**: 1 Hierarchy (what commands the eye), 2 Layout topology, 3 Typographic system (pairing logic, scale ratio, case/weight, *within available faces*), 4 Color strategy (which existing palette role carries the surface: Restrained / Committed / Full palette / Drenched; existing tokens only), 5 Density (minimal / comfortable / dense), 6 Structural decomposition (merge, split, progressive disclosure). Three different axes, same brand. New fonts, hues, or aesthetic-family signals belong to departure only.
- *Departure:* each variant takes a different direction derived from the brand, never a fixed catalog: read PRODUCT.md Brand Personality words, derive physical/spatial/material experiences that embody them, then three directions different from each other AND from the current surface; reject reflex choices that fit a neighboring product. Each is one concrete sentence naming a real-world referent ("a museum exhibition label system", not "clean and minimal").
- In both modes, name each variant's 2–3 parameter knobs now (section 7 budget).

**Phase D: squint test.** *Default:* compare each variant to the Phase A lock (drift in palette, type voice, or rhetoric = accidental departure: rework); confirm three different axes (three "tighter density" variants fails). *Departure:* family pass (non-negotiable): label each variant with a concrete family of your own; shared or interchangeable labels = rework; then sentence pass: three one-liners side by side; two that rhyme = rework. When the axis is color or theme, the trio must not share theme + dominant hue: three color worlds, not shades.

**Action-specific variation** (vary along the action's dimension):
- `bolder`: amplify a different dimension (scale / saturation / structural change).
- `quieter`: pull back a different dimension (color / ornament / spacing).
- `distill`: remove a different class of excess (visual noise / redundant content / nested structure).
- `polish`: a different refinement axis (rhythm / hierarchy / micro-details).
- `typeset`: different pairing AND different scale ratio each.
- `colorize`: different hue family each; vary chroma and contrast strategy.
- `layout`: different structural arrangement, not spacing tweaks.
- `adapt`: different target context (mobile-first / tablet / desktop / print or low-data).
- `animate`: different motion vocabulary (cascade stagger / clip wipe / scale-and-focus / morph / parallax).
- `delight`: different flavor of personality (micro-interaction / typographic surprise / illustrated accent / sonic-or-haptic / easter egg).
- `overdrive`: different convention broken (scale / structure / motion / input model / state transitions); skip its "propose and ask" step, live is non-interactive.

#### 5. Freeform prompt

`event.freeformPrompt` is the ceiling on direction; all variants honor it. Default mode: it narrows axes, not identity ("more confident" → one amplifies hierarchy, one commits the accent color, one tightens density). Departure: it narrows lanes, not families ("newspaper front page" → broadsheet vs tabloid vs trade journal, then the family pass). Against a binding brand commitment or DESIGN.md invariant, keep the invariant unless the user explicitly revokes it.

#### 6. Deliver

Complete HTML replacement of the element per variant (not a CSS-only patch), preview CSS in a `<style>` inside the wrapper. **Atomic default:** CSS + all variants + parameter manifests in one edit at `insertLine`.

```html
<!-- Variants: insert below this line -->
<style data-impeccable-css="SESSION_ID">
  /* rules matching cssAuthoring.rulePattern */
</style>
<div data-impeccable-variant="1">
  <!-- variant 1: full element replacement (single top-level element) -->
</div>
<div data-impeccable-variant="2" style="display: none">
  <!-- variant 2 -->
</div>
<div data-impeccable-variant="3" style="display: none">
  <!-- variant 3 -->
</div>
```

Use `cssAuthoring.styleTag` in place of the style opening tag when it differs. **Each variant div holds exactly one top-level element**, same tag as the original (loose siblings break outline tracking and accept). First variant visible, others `display: none`. The browser's MutationObserver accepts atomic or progressive arrival; accepting an arrived variant fences the worker and rejects later publications.

`styleMode: "scoped"`: the `@scope` boundary is the variant wrapper div, so a bare `:scope { ... }` styles a `display: contents` shell. Write every `:scope` rule with a descendant combinator (`:scope > .card`, `:scope .hero-title`). Template: the CSS of the fake test agent in the [repo agent template](https://github.com/pbakaus/impeccable/blob/8dac6ae7e020c43ab10ce9b41939f6fd42627b96/tests/live-e2e/agent.mjs).

**JSX / TSX:** put `<style>` content in a template literal (CSS braces parse as JSX), use `className=` / `style={{…}}`, keep `data-impeccable-*` as plain strings:

```tsx
<style data-impeccable-css="SESSION_ID">{`
  @scope ([data-impeccable-variant="1"]) { ... }
`}</style>
<div data-impeccable-variant="2" style={{ display: 'none' }}>
  {/* variant 2 */}
</div>
```

The wrap script gives a single-rooted JSX wrapper with marker comments inside; drop the block at the marker and the source stays valid TSX.

#### 7. Parameters (0–4 per variant)

Coarse knobs; the browser docks one control per parameter with no regeneration (knobs drive a CSS variable or data attribute your scoped CSS uses). Add an axis when the user could plausibly say "a bit tighter" or "a touch more accent" without wanting a regeneration; micro-margins and one-off nudges are not parameters. You chose the axes, so expose them: a hero with 0 params is almost always a mistake, 1 is underweight unless the design is a genuine fixed point.

Budget by VISUAL weight (count visual children, not DOM depth):
- **Leaf / tiny** (button, icon, bare heading): **0**.
- **Small** (simple card, labeled input, ≤ ~5 children): **0–1**.
- **Medium** (section, nav cluster, 6–15): **target 2**; 1 if simple.
- **Large** (hero, full region, 16+ children or sub-sections): **target 2–3, up to 4** when independent axes are authored in CSS.

**Hard cap: four.** A named sub-command reference's MUST params are non-negotiable when expressible; respect the cap, no duplicate knobs.

Declare on the HTML/JSX path as a wrapper attribute (component-preview paths use `componentDir/params.json`, same schema keyed by variant number):

```html
<div data-impeccable-variant="1" data-impeccable-params='[
  {"id":"color-amount","kind":"range","min":0,"max":1,"step":0.05,"default":0.5,"label":"Color amount"},
  {"id":"serif","kind":"toggle","default":false,"label":"Serif display"}
]'>
```

Kinds: `range` (slider; drives `--p-<id>`; author `var(--p-color-amount, 0.5)`; fields min/max/step/default/label), `steps` (segmented radio; drives `data-p-<id>`; author `:scope[data-p-density="airy"] .grid { ... }`; fields options/default/label), `toggle` (drives `--p-<id>: 0|1` and attribute presence; fields default/label). Known limitation: each variant starts at its declared defaults on switch.

On accept, the browser sends current values and `impeccable live-accept` writes a sibling comment `<!-- impeccable-param-values SESSION_ID: {"color-amount":0.7} -->`; carbonize bakes them (keep the matching `steps`/`toggle` branch, drop the rest, collapse `:scope[data-p-…]` to semantic rules; substitute `range` literals or update the var's default).

#### 8. Signal done

```bash
sh "<skill-base-dir>/scripts/impeccable" live-poll --reply EVENT_ID done --file RELATIVE_PATH
```

`RELATIVE_PATH` is relative to project root (the browser fetches source directly if the dev server lacks HMR). Then poll immediately.

### Aborting

If wrap or generation fails after the browser flipped to GENERATING, reset its bar: `sh "<skill-base-dir>/scripts/impeccable" live-poll --reply EVENT_ID error "Short reason"`. Never use `live-accept --discard` for this (pure file mutator; the bar sticks); `--discard` is only source-side cleanup for a discard the browser initiated.

## Handle fallback

On `fallback: "agent-driven"`, pick the source yourself: three preview variants now, the accepted one persisted where the next build cannot wipe it.

1. **Find where the element lives**: `element_not_in_source` + `generatedMatch` or `file_is_generated` → the generator's template or partial; `element_not_found` → the rendering component or data source. A purely visual change may belong in a shared stylesheet.
2. **Preview in the served file**: write the wrapper scaffold manually (`<!-- impeccable-variants-start ID --><div data-impeccable-variants="ID" data-impeccable-variant-count="3" style="display: contents">…</div><!-- end -->`) into the file the browser loaded, add variant divs, `--reply EVENT_ID done --file <served file>`. Temporary; a regen wiping it is fine.
3. **On accept, write true source** (accept refuses generated files, so `_acceptResult.handled` is usually `false`): structural → template/component; visual-only → stylesheet; data-rendered content → data source or render logic. Then remove the temporary wrapper.
4. **On discard**, remove the temporary wrapper.

## Handle `accept`

Event: `{id, variantId, _acceptResult, _completionAck}`. The poll script already ran `impeccable live-accept` and acknowledged; the browser DOM is updated. The poll script must forward `pageUrl` as `impeccable live-accept --page-url PAGE_URL` so cleanup scrubs staged copy edits only for the current page.

- `_completionAck.ok !== true`: do not poll. Run `impeccable live-status` / `impeccable live-resume`, finish cleanup if needed, then `impeccable live-complete --id EVENT_ID`.
- `handled: true, carbonize: false`: poll again.
- `handled: true, carbonize: true`: do the carbonize cleanup below (`_acceptResult.todo`, `_completionAck.requiresComplete`, and the stderr banner all point at it).
- `handled: false, mode: "fallback"`: you already wrote true source in fallback step 3; remove the temporary wrapper and poll.
- `handled: false, mode: "error"`: **do not hand-edit the file.** `source_locked`: rerun the same (idempotent) `impeccable live-accept` until the publisher releases. `accept_receipt_conflict`: already resolved as `priorOperation`; run `impeccable live-status` and tell the user. Other: report briefly, run `impeccable live-status` first.
- `handled: false` without `mode`: manual cleanup: read file, find markers, edit.

### Carbonize (required before the next poll)

`carbonize: true` means the variant is stitched into source with helper markers and inline CSS. Rewrite it into permanent form first, or dead `@scope` rules, wrapper divs, and markers accumulate. Five steps, synchronously:

1. **Locate** the block in `_acceptResult.file`: bracketed by `<!-- impeccable-carbonize-start/end SESSION_ID -->` with a `<style data-impeccable-css>`; read `<!-- impeccable-param-values -->` first when present (drives steps 3–4).
2. **Move the CSS** into the project's real stylesheet (the one that styles the surrounding element).
3. **Bake params while rewriting selectors**: retarget `@scope ([data-impeccable-variant="N"])` to semantic classes; keep only the `:scope[data-p-<id>="VALUE"]` branch for the chosen value; substitute `var(--p-<id>)` literals or update the var's default.
4. **Unwrap**: delete the inner variant div (on JSX also the outer `data-impeccable-carbonize` div); drop `data-impeccable-params` and all `data-p-*`.
5. **Delete** the inline `<style>`, the param-values comment, both carbonize markers, and `@scope` rules for non-accepted variants.

Then run `impeccable live-complete --id SESSION_ID` and verify `phase: "completed"` before polling. It is a gate: it refuses with `error: "source_dirty"` plus findings while any leftover remains; fix and rerun (`--force` only for false positives).

## Handle `discard`

Event: `{id, _acceptResult, _completionAck}`. The poll script already restored the original and acknowledged `discarded`. Only if `_completionAck.ok !== true`: `impeccable live-complete --id EVENT_ID --discarded`, then poll.

## Handle `steer`

Event: `{id, message, pageUrl}`: page-level direction from the global bar's Steer control; no element, no variants. Read `message`, inspect as needed, edit or answer in prose. Reply `sh "<skill-base-dir>/scripts/impeccable" live-poll --reply EVENT_ID steer_done ["Optional short toast"]`, or on failure `--reply EVENT_ID error "Short reason"`, then poll. The Steer bar unlocks on `steer_done` or `error`.

## Handle `prefetch`

Event: `{pageUrl}`, once per route on first selection. Resolve the route to its file (root `/` is usually the boot's `pageFile`; multi-page sites often map `/foo` to `public/foo/index.html`; SPAs use one entry), read it, poll. No `--reply`. If it cannot be resolved confidently, skip and poll.

## Handle `manual_edit_apply`

Event: `{id, pageUrl, batch: {entries}, evidencePath?, chunk?, repair?, deadlineMs}`.

The user already clicked Apply: do not ask, discard, or redirect to Go. The parent live thread keeps the foreground poll loop and sends the final `/poll --reply --data`.

With native subagents, delegate source edits to `impeccable_manual_edit_applier` / `impeccable-manual-edit-applier`, passing cwd, scripts path, event id, page URL, chunk/deadline, `batch`, `evidencePath`, and the canonical JSON result schema; the subagent must not poll or reply. Otherwise apply inline with the same contract.

If `repair` is present, the previous Apply changed source but final validation failed: fix the current source and return the same JSON; do not roll files back (the browser asks the user before any rollback).

After edits, reply exactly once:
`sh "<skill-base-dir>/scripts/impeccable" live-poll --reply EVENT_ID done --data '{"status":"done","appliedEntryIds":["8hexid"],"failed":[],"files":["src/page.html"],"notes":[]}'`
Use `status:"partial"` or `status:"error"` with `failed[]` when not every entry applied. Then poll. Never reply without the event id; `--reply done --file ...` is invalid for manual Apply.

## Exit

The user stops live by saying so, closing the tab (SSE drops; poll returns `exit` after 8s), or the browser's exit button. On `exit`, kill any running background poll, then clean up.

## Cleanup

```bash
sh "<skill-base-dir>/scripts/impeccable" live-server stop
```

This stops the helper and runs `impeccable live-inject --remove` (`stop --keep-inject` keeps the injection for a quick restart; `.impeccable/live/config.json` persists as project config). Then search for and remove leftover `impeccable-variants-start` wrappers and `impeccable-carbonize-start` blocks.

## First-time setup

Only when `impeccable live` reports `config_missing` / `config_invalid`, `configDrift` needs explaining, or the config lacks `cspChecked`: read [live-setup.md](live-setup.md) (config schema, per-framework `files` table, injection adapters, drift healing, CSP detection and consent).

<!-- Condensed by Xiegent. -->
