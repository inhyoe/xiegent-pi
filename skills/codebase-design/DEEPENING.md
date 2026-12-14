# Deepening

Deepen a cluster of shallow modules by its dependencies. Vocabulary: [SKILL.md](SKILL.md).

## Dependency categories

The category decides how the deepened module is tested across its seam.

1. **In-process** (pure computation, in-memory state): merge the modules, test through the new interface, no adapter.
2. **Local-substitutable** (stand-ins like PGLite, in-memory filesystem): deepenable when the stand-in exists; tests run against it. The seam is internal, with no port at the external interface.
3. **Remote but owned** (own services over a network): define a **port** at the seam; the module owns the logic, the transport is an injected **adapter** (HTTP/gRPC/queue in production, in-memory in tests). Recommend it as: *"Define a port at the seam, implement an HTTP adapter for production and an in-memory adapter for testing, so the logic sits in one deep module even though it's deployed across a network."*
4. **True external** (Stripe, Twilio): inject the dependency as a port; tests use a mock adapter.

## Seam discipline

- Add a port only when two adapters are justified (usually production + test); a single-adapter seam is indirection.
- Keep internal seams out of the interface even if tests use them.

## Testing: replace, don't layer

- Delete the old unit tests on the shallow modules once tests exist at the deepened interface.
- New tests assert observable outcomes at that interface, never internal state.
- A test that must change when the implementation changes is testing past the interface.
