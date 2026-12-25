# Command guidance

## Workflow questions

Give advice without executing; the menu below is only for bare invocations. Consult the relevant command references for prerequisites and scope, and link the [docs](https://impeccable.style/docs/) for the broader workflow guide. If the user also asks for execution, follow that.

## No-argument routing: the context-aware menu

When the user invokes `/skill:impeccable` with no argument ("what should I do?"), make the menu context-aware.

Setup already ran `impeccable context`.
- It reported `NO_PRODUCT_MD`: no captured context yet. Lead with `/skill:impeccable init` (one line why), still show the rest; don't silently jump into init.
- Otherwise run `sh "<skill-base-dir>/scripts/impeccable" signals` once, read its JSON, lead with the **2-3 highest-value next commands** (each with a one-line reason from the signals), then the full menu by category: Build (`shape`, `init`, `document`, `extract`; `craft` deprecated), Evaluate (`critique`, `audit`), Refine (`polish`, `bolder`, `quieter`, `distill`, `harden`, `onboard`), Enhance (`animate`, `colorize`, `typeset`, `layout`, `delight`, `overdrive`), Fix (`clarify`, `adapt`, `optimize`), Iterate (`live`, `generate`).
- **Never auto-run a command**; the recommendation is a suggestion the user confirms.

Reason over the signals; there is no score to obey:
- `setup.hasDesign` false while `setup.hasCode` true → `document` (capture the visual system).
- `critique.latest` is `null` → never critiqued; for a set-up project with a real surface, `/skill:impeccable critique <surface>` is a strong default.
- `critique.latest` with a low `score` or non-zero `p0` / `p1` → `polish` (it reads that snapshot as its backlog and closes it when stale or cleared).
- `git.changedFiles` on one surface → scope `audit` or `polish` to those files, naming them.
- `devServer.running` true → `live` (in-browser iteration) and `generate` (one-shot variants on a named element) are available; false → don't lead with either. **`live`, `generate` and the bundled `impeccable detect` are web-only**: if `setup.platform` is `ios`, `android` or `adaptive`, don't lead with them (the browser overlay and HTML rule engine don't apply to native code).
- Otherwise group by intent (build new / improve what's there / iterate visually), tailored to the surface and `setup.platform`.

**If `scan.targets` is non-empty and `setup.platform` is not `ios`/`android`/`adaptive`, run `sh "<skill-base-dir>/scripts/impeccable" detect --json <scan.targets, each single-quoted>` once** (bundled detector over local files: no network, no npx; reads HTML/CSS, so skip for native). `scan.via` says what the targets are: `git-changes` (markup/style files in the dirty tree, the most relevant), `source-dir` (e.g. `src`, `app`), `html`, or `root`. Fold hits into your picks: many quality/contrast hits → `audit` or `polish`; a slop family → its command (gradient text or eyebrows → `quieter` / `typeset`, flat or gray palette → `colorize`, and so on). If detect errors or the tree is large and slow, skip it and suggest the user run `audit`; never block the suggestion on it.

Keep it to 2-3 pointed picks with the exact command to type. The menu is the fallback; the recommendation is the lede.

<!-- Condensed by Xiegent. -->
