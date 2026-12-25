---
name: tdd
disable-model-invocation: true
description: "Test-first changes, red-green-refactor or integration tests."
---

# Test-Driven Development
Check applicable ADRs and `GLOSSARY.md`; use project terms. Only when you design a new interface or seam, read [codebase-design](../codebase-design/SKILL.md) for depth, adapters and locality.

1. List public seams and what each catches or misses. Ask “What's the public interface, and which seams should we test?” Wait for user confirmation before writing tests; in a delegated task the seams the brief names are the agreed ones, so do not ask. Use only agreed seams.
2. One vertical slice: fail one behavior test, implement just enough to pass, then choose the next test from the result. Don't batch speculative tests. Leave refactoring to review (`code-review`).
3. Name each test for an outcome, call the public interface as callers do, and check one behavior, so the test passes unchanged after an internal refactor. Do not assert private methods, internal call counts or order, internal mocks, or database rows read past the interface. Derive expected values independently from specs or worked examples, never with the production algorithm. Pair each negative with a matching positive control. Restore globals and environment altered by imports.
4. Mock only system boundaries: external APIs, clocks, randomness, files and databases (prefer a test database). Keep owned modules and internal collaborators real. Pass clients in. Stub typed SDK methods (`getUser`, `createOrder`), not one generic fetch, without dispatch logic. Each mock returns, raises or writes only what the real dependency does: a recorded response, its docs or types.
