> **Additional context needed**: only the target element, when the request does not name one that resolves uniquely on the page.

Generate is the fast lane into live mode: the user names an element, a direction, and a count in one sentence and cycles through variants in their browser within a minute. One command boots the helper and hands the element to the overlay in the page your harness already shows (scroll, select, fire the same Go a click fires), returning the generate event; one edit writes the variants; one call replies and waits for the user's choice, which the helper bakes into source. This file owns the lane's plumbing; from the event onward the design work is [live.md](live.md)'s, unchanged: read it in full now if you have not this session. Setup runs as for any command (`impeccable context`, this reference, craft-floor.md before the edit).

**Web only.** The browser overlay has no native equivalent: on `ios` / `android` / `adaptive` projects, decline this command and offer `bolder` or `quieter` on the source instead.

Three prohibitions:

- **Never run init or document, never ask for PRODUCT.md or DESIGN.md.** When they exist, the start command prints them under `boot`; when missing it says so (`contextMissing`, `contextNote`) and you extract identity from the event (Step 3). Never interview the user inside this command; offer `init` in one line after the session ends.
- **Never hand-write a variants wrapper or invent a session id.** Only the browser mints session ids (8 hex characters, at Go). A missing event is fixed by rerunning Step 2, never by a direct source edit.
- **Do not act on hook findings while live markers are in the file**, and do not restyle variants to appease them; the accept verifies the file once the variant is permanent.

## Step 1: Parse the request

From the user's sentence:

- **Count:** the number in the request; no number means 3. The protocol caps count at 8.
- **Action** from the live vocabulary; never invent a value:
  - bold, bolder, stronger, punchier: `bolder`
  - quiet, calmer, softer, toned down: `quieter`
  - simpler, minimal, stripped: `distill`
  - refined, tightened, polished: `polish`
  - font and type words: `typeset`
  - color words: `colorize`
  - arrangement and spacing words: `layout`
  - device and breakpoint words: `adapt`
  - motion words: `animate`
  - playful words: `delight`
  - rule-breaking words: `overdrive`
  - intent without a vocabulary word ("make it feel like a bank", "warmer", "more premium"): `impeccable`, with the user's wording as the prompt
  - an action fits AND extra intent rides along ("bolder, but keep it monochrome"): that action, the rest as the prompt
  - no direction at all ("better", "improve", "nicer", "different", "fresh", "new", "redesign", "fix", "some options", "ideas", "alternatives", or just "variants"): STOP and call the AskUserQuestion tool to clarify. Ask one question offering the vocabulary: *"Which direction should the variants take? bolder, quieter, simpler (distill), polished, typography (typeset), color (colorize), layout, motion (animate), playful (delight), or rule-breaking (overdrive)."* Map the answer with this list; a still-open answer ("surprise me", "you pick") is `impeccable` with the original wording as the prompt, and Step 2 starts on that answer.
- **Element description** ("the pricing cards", "the hero heading"): Step 2 resolves it to a selector.

Done when you hold an action from the vocabulary, a count from 1 to 8, and the element description.

## Step 2: Reuse the page, then start

**Reuse** the dev server already running and the tab your harness already shows; a second server or browser window is the failure this step prevents.

1. **Find the dev server**, cheapest source first, stopping at the first hit: the user's message, a browser tab already on the app (Claude Code: an origin in `tabs_context`), a server your harness started (Claude Code: `preview_list`), a terminal that printed its URL. Its origin is `--dev-url`. **No hit:** leave `--dev-url` off and run the start command with no wait; the boot probes and its verdict names the move. `browser_needed` carries the `devUrl` it found: open it as in 2, then rerun with `--dev-url <devUrl> --wait-for-browser 60000`. `no_dev_server` means nothing serves the app: start the dev script as the verdict says (Claude Code: `preview_start`; Cursor: a background terminal; Codex: an exec you yield from), wait for its URL, rerun with `--dev-url <url>`.
2. **Open the page that renders the element, then start.** Route: the one the request names, else the one `--target` serves; `--dev-url` takes only the origin.
   - **Cursor** (`browser_navigate`) and **Claude Code** (`navigate`, which opens the Browser pane when closed and takes the `tabId` from `tabs_context` when a tab is already on that origin): open the URL, then run the start command with `--dev-url <url> --wait-for-browser 60000`. The boot injects the overlay and the page reloads into it while the command waits. Your browser tool is the only opener there; the engine ignores `--open`.
   - **No browser tool** (Codex, others): run the start command with `--open --wait-for-browser 120000`; it opens the system browser and the longer wait covers the user finding the tab. On **`browser_open_failed`**, tell the user the `url` in one line and rerun with `--wait-for-browser 120000`.

```bash
sh "<skill-base-dir>/scripts/impeccable" live-generate --target src/App.jsx --dev-url http://127.0.0.1:5173/ --selector ".pricing-grid" --action bolder --count 3 --boot --wait-for-browser 60000
```

Run it in the foreground in Cursor and Claude Code (it returns within the wait); on Codex, in an exec you yield from, as Step 3 runs the poll.

- `--target`: the file that renders the element when obvious; otherwise skip.
- `--dev-url`: the origin from 1; omit and the boot probes.
- `--selector`: a unique class first, then landmark tag plus class, an id last (every variant mounts a copy, so an id repeats in the DOM). A plural repeated component ("the pricing cards"): target the container holding the set, so one scoped stylesheet restyles every instance. One read of the rendering source file is allowed when the selector is not obvious; `--dry-run` resolves and reports without starting anything.
- `--boot`: runs the lane's boot (PRODUCT.md and DESIGN.md loaded again for the helper, missing files tolerated, dev URL found, bottom bar hidden for the helper's lifetime) and reuses a running helper. Its result rides along as `boot`.
- Also: `--prompt`, `--text` (keep only matches whose visible text contains a snippet), `--index` (1-based pick among matches).

Read the output in order: `boot` (or `boot.contextMissing` with `boot.contextNote`: the page is the source of truth), then `event`, the generate event for `sessionId`, with the same `_instructions` a user's Go gets. Every verdict carries `_instructions`, which win over your recollection of this file. Verdicts that need your decision:

- **`ambiguous`**: candidates listed; target their common container, or rerun with `--text "<visible text>"` or `--index <n>`.
- **`dev_server_gone`**: the server stopped answering while waiting (on Cursor, a server another chat started dies with that chat). Start it as the verdict says, rerun with `--dev-url <url>`.
- **`no_match`**: the tab is on a route that does not render the element (navigate, rerun), or the selector is wrong (derive a better one from source, or add `--text`).
- **`config_missing` / `config_invalid`** under `bootError`: follow [live-setup.md](live-setup.md), then rerun.
- **`event: null`** with `ok: true`: the event was slower than the wait; run `sh "<skill-base-dir>/scripts/impeccable" live-poll` once, then continue.

Done when the output shows `ok: true`, a `sessionId`, and an `event`, reached with at most one server started and one tab opened by you.

## Step 3: Generate

The event is a standard `generate` event: the element's context, a preflighted scaffold, and `_instructions` naming the action's reference, the planning section, and the exact splice. Handle it per live.md's **Handle generate**: read the action's reference and craft-floor.md as it says, plan per section 4 (identity first, then mode, then three different primary axes, then the squint test), declare knobs per section 7, deliver per section 6 (a complete replacement of the element per variant; preview CSS plus every variant in one edit at the scaffold's splice). Never screenshot the page; the overlay preview is the review channel until accept.

**Reply and wait in one call**, with the file you wrote:

```bash
sh "<skill-base-dir>/scripts/impeccable" live-poll --reply EVENT_ID done --file src/App.jsx --then-poll
```

This replies done (the browser mounts the variants), then blocks until the user chooses. Run it as your harness runs a long wait: **Claude Code** in the foreground with the tool's longest timeout (600000 ms); **Codex** in a yielded foreground exec; **Cursor** in a background terminal with notify on `"type":"(accept|discard|variant_mount_failed|exit)"`. Never pass a short `--timeout=`; never sleep or poll its output on a timer. `{"type":"timeout"}` means no choice yet: run `live-poll` again. If the edit fails after the browser flipped to GENERATING, `--reply EVENT_ID error "Short reason"` (without `--then-poll`) so the bar resets.

Then tell the user in one line where the variants are: *"Three [bolder] variants are live on [the pricing cards]: cycle with the floating bar's arrows, adjust the Tune knobs, and Accept the keeper."*

Read the matching live.md section before acting on: `scaffold.previewMode: "svelte-component"` (Svelte previews are edited as components; accept is mechanical), `mode: "insert"`, `variant_mount_failed`, `steer`, `manual_edit_apply`, and any `fallback: "agent-driven"` wrap error.

## Step 4: Accept and close

- **`discard`**: nothing to do.
- **`accept`**: `_acceptResult.carbonize: true` is the normal case; cleanup is live.md's **Required after accept**, unchanged: move the accepted variant's rules into the stylesheet that owns the element with real selectors, bake the chosen knob values in, unwrap the element and drop every `data-impeccable-*` attribute, delete the inline `<style>` block and both `impeccable-carbonize` markers, then `sh "<skill-base-dir>/scripts/impeccable" live-complete --id SESSION_ID` and confirm `phase: "completed"`. (`baked: true` appears only when the accept ran with `--bake`; then the variant is already permanent and no `live-complete` is owed.)

Close without being asked, once the choice is handled:

```bash
sh "<skill-base-dir>/scripts/impeccable" live-server stop
```

This removes the injected script and reloads the page once. **Never kill or restart the dev server**, including one you started in Step 2.

- More variants requested before you closed: skip the close, run Step 2 for the next element (the helper is reused), close after the last choice.
- Interrupted or unsure of state: `sh "<skill-base-dir>/scripts/impeccable" live-status`, then `live-resume`; the journal under `.impeccable/live/sessions/` is canonical.

Done when the helper is stopped and the dev site still answers with the accepted design.

<!-- Condensed by Xiegent. -->
