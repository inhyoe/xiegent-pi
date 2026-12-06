# Parity lock

Xiegent-Pi and Xiegent-Agy kept copies of the same code. `parity/manifest.json` (the same file in both
repositories) says which copies must stay equal, which may differ and where. Spec:
`docs/specs/2026-11-29-agy-pi-split.md` 3.2 and D3.

**xiegent-agy is archived since 2026-12-05 (lead item 187).** A `same` or `adapted` file now changes in pi alone,
and nothing compares pi with agy any more: CI has no sibling step. The kinds below still record where each file
came from; the check that is left pins this repository's files to the manifest hashes and, with
`--strict-coverage`, asks for an entry for every item in the covered places. See "Changing a shared file".

| kind | meaning |
|---|---|
| `same` | the pi file and the agy file are identical (line endings do not count). `sha256` pins them. A side may be a folder (a skill) or `{ path, from, to }`, a block of a file. |
| `adapted` | the sides differ only in the hunks listed in `parity/adapted/<id>.allow` (`{ pi: [lines], agy: [lines], before, after, why }`: a run of differing lines, the common line just above and below it, and the reason), in file order. A hunk that is not listed fails, a listed hunk that no longer exists fails, and so does a moved line, the same text at another place, or a missing final newline. `piSha256` and `agySha256` pin each side. |
| `independent` | the same name exists on both sides, the content differs by design. Only existence is checked; `reason` says why. |
| `platform-only` | `{ platform, path, reason }`: a file or folder that exists in one repository only. It must exist in that platform's repository; a repository skips the entries of the other platform. That it does not exist in the other repository is checked only with `--sibling` (by hand; CI no longer runs it). `reason` says why the other platform has nothing of this name. |

## What the manifest must account for

`coverage` in the manifest lists, per platform, the places where every item has to be listed (as any kind above):

| rule | items |
|---|---|
| `{ dir, ext }` | every file with that extension below `dir` (agy `core/*.ts`, pi `extensions/shared/*.ts`) |
| `{ dir, folders: true }` | every folder directly in `dir` (`skills/`) |
| `{ dir, files: true }` | every file directly in `dir` (`config/`) |

An item is accounted for when an entry has its path, or the path of a folder above it. A link (symlink or junction) in these places is an item too, whatever it points at. An item that no entry
lists is a warning, and a failure with `--strict-coverage`; CI runs `parity:check` with `--strict-coverage`, so a
new file there needs a manifest entry in the PR that adds it. Decide the kind by asking what the other platform
has: the same bytes (`same`), the same thing with differences that have reasons (`adapted`), the same thing written
separately (`independent`), nothing of this name (`platform-only`).

Files outside these places (a platform's own `hooks/`, `extensions/xiegent-*`, `mcp/`, tests, docs) are not asked
for. List a file there only when it has a counterpart whose equality matters.

## Contracts and feature table

- `parity/role-contracts.json`: the contract lines every role prompt carries on both platforms. The prompts differ
  per platform; `tests/role-contracts.test.mjs` (pi) and `tests/agy-role-contracts.test.mjs` (agy) check each
  platform's prompts against this one file.
- `parity/skill-contracts.json`: for each `independent` skill, the headings (purpose and steps) that both texts
  keep, in order. `tests/skill-contracts.test.mjs` checks the skills of its repository against the file and that
  the file and the manifest list the same skills. The check is by heading text: it does not judge the body.
- `parity/features.json`: per feature and per slash command, what each platform has (`yes`, `partial`, `none`,
  `substitute`, `impossible`, `n/a`) and which files do it. A gap says why (`todo`) or names its spec section 10
  id (`x`). `tests/parity-features.test.mjs` checks the shape and that every file named for its platform exists.
  The table is a statement kept next to the code, not a measurement: a feature whose code changed is not
  re-judged by the test.

With `--sibling` the tool compares the manifest and these three files across the repositories (line endings do not count, a byte-order mark does).

## Commands

```
npm run parity:check                                    this repository against the manifest
npm run parity:check -- --strict-coverage               also fail on an item that no entry lists
npm run parity:check -- --update                        rewrite this repository's hashes from its own files
npm run parity:check -- --sibling <other repository>    also the two repositories against each other (archived sibling; by hand only)
npm run parity:check -- --update --sibling <other>      rewrite both sides' hashes (refused while a `same` entry differs)
npm run parity:check -- --suggest-allow <id> --sibling <other>   print an allow-file skeleton
```

## Changing a shared file

Since xiegent-agy is archived (2026-12-05), a `same` or `adapted` file changes in pi alone:

1. Change the file in this repository.
2. Run `npm run parity:check -- --update`. It rewrites the `sha256` of each `same` entry and the `piSha256` of each
   `adapted` entry from this checkout (the `agySha256` stays as it was), and writes nothing when a side cannot be read.
3. Commit the file and `parity/manifest.json` together; CI runs `parity:check -- --strict-coverage`.

When two open PRs both change a shared file, whichever merges second merges `main` into its branch and runs step 2
again (the hashes in the manifest are the part that conflicts).
