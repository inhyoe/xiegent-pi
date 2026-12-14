---
name: tdd
description: "Build or fix test-first, use red-green-refactor, or write integration tests."
---

# Test-Driven Development
Read applicable ADRs and `GLOSSARY.md` if present; use the project's domain vocabulary.

## Seams: where tests go
Test behavior through public interfaces (seams). **Before writing tests**, list proposed seams with what each catches and misses. Ask “What's the public interface, and which seams should we test?” Wait for user confirmation and test only agreed seams. For interface design, depth, adapters or locality consult `codebase-design` as a vocabulary reference.

## Rules of the loop
One vertical slice per cycle: select one seam, write one failing behavior test, implement only enough to pass, repeat. Use the result to pick the next test. Leave refactoring to review (`code-review`).

## Anti-patterns
- Implementation coupling: use public outcomes, not private methods, internal mocks or database side channels. Tests should survive behavior-preserving refactors.
- Tautologies: derive expectations independently from the spec, worked examples or known-good values, never the same algorithm.
- Unpaired negatives: include a positive control under matching conditions so broken setup can't pass. Restore intended globals/environment after imports that change them.
- Horizontal slicing: don't batch imagined tests ahead of implementation.

See [examples](tests.md) and [mocking boundaries](mocking.md).
