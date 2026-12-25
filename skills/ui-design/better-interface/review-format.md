# Review output format

## Scope and coverage

State the exact scope, stack and styling conventions, convention documents found in recon, and any boundary. Then:

| Domain | Evidence inspected | Result |
| --- | --- | --- |
| Accessibility | Files, components, states or checks | Findings count, including any the cap excluded, or `Clear` |

One row per domain of step 4 (**Review by domain**). `Clear` = inspected, no actionable finding. `Not reviewed` must say why.

## Findings

One table, by severity then reach:

| Severity | Domain | Location | Before | After | Why |
| --- | --- | --- | --- | --- | --- |
| HIGH | Accessibility | `src/Dialog.tsx:42` | `<button><XIcon /></button>` | Add `aria-label="Close"` and hide the icon from the accessibility tree | The icon-only control has no accessible name |

- **Severity**: from **Rank by user impact**.
- **Domain**: owning skill without the `better-` prefix.
- **Location**: `path/to/file:line`, or screen and component when there are no source files.
- **Before** / **After**: current implementation and an actionable replacement, each in its own cell.
- **Why**: violated principle and user impact.

When the cap excluded findings, say how many under the table. No findings: omit the table and state "No actionable interface findings."

## Verification

Each check or interaction: exact command or steps, observed result. Separate passed checks from **Not verified**.

## Verdict

- `Block`: one or more `HIGH` findings remain; do not ship.
- `Incomplete`: no confirmed `HIGH`, but one or more required domains are `Not reviewed`. Name those domains; this is not approval.
- `Approve`: every required domain was reviewed, no `HIGH` remains, and `MEDIUM` and `LOW` stay in the table as work to do.

## Change-scoped reviews

When `interface-review` hands the review back, use its `## Review output format` (adds the scope block, a `Status` column and the pre-existing section).
