---
name: tdd
disable-model-invocation: true
description: "Test-first changes, red-green-refactor or integration tests."
---

# Test-Driven Development
Check applicable ADRs and `GLOSSARY.md`; use project terms. For interface depth, adapters and locality see `codebase-design`.

1. List public seams and what each catches or misses. Ask “What's the public interface, and which seams should we test?” Wait for user confirmation before writing tests; use only agreed seams.
2. One vertical slice: fail one behavior test, implement just enough to pass, then choose the next test from the result. Don't batch speculative tests. Leave refactoring to `code-review`.
3. Assert public outcomes, not private methods, internal mocks or database side channels. Derive expected values independently from specs or worked examples. Pair each negative with a matching positive control. Restore globals and environment altered by imports.

See [examples](tests.md) and [mocking boundaries](mocking.md).
