---
name: codebase-design
disable-model-invocation: true
description: "Design or deepen module interfaces, place seams and improve testability or AI navigation. Shared deep-module vocabulary."
---

# Codebase Design

Design **deep modules**: much behaviour behind a small interface, at a clean seam, testable through that interface. Callers get leverage, maintainers get locality.

## Glossary

Use these terms exactly.

- **Module**: anything with an interface and an implementation (function, class, package, slice). _Avoid_: unit, component, service.
- **Interface**: everything a caller must know: type signature, invariants, ordering, error modes, required configuration, performance. _Avoid_: API, signature.
- **Implementation**: the code inside a module. Say "adapter" when the seam is the topic, "implementation" otherwise.
- **Depth**: behaviour a caller or test can exercise per unit of interface learned. **Deep** = large behaviour behind a small interface; **shallow** = interface nearly as complex as the implementation.
- **Seam** _(Michael Feathers)_: a place to alter behaviour without editing there; where a module's interface lives. _Avoid_: boundary (DDD's bounded context).
- **Adapter**: a concrete thing satisfying an interface at a seam; names a role, not contents.
- **Leverage**: what callers get from depth; one implementation pays back across N call sites and M tests.
- **Locality**: what maintainers get from depth; change, bugs, and verification concentrate in one place.

A module has one interface; the seam is where that interface lives; an adapter at the seam satisfies it.

## Principles

- **Depth belongs to the interface.** A deep module may be built from small, swappable parts, and may have **internal seams** (private, used by its own tests) besides its **external seam**.
- **Deletion test.** Delete the module in your head. Complexity vanishes: it was a pass-through. It reappears across N callers: it earns its keep.
- **The interface is the test surface.** Wanting to test past the interface means the module has the wrong shape.
- **One adapter is a hypothetical seam; two make a real one.** Add a seam only where something varies across it.
- When designing an interface, ask: fewer methods? simpler parameters? more complexity hidden inside?

## Testability

```typescript
// Accept dependencies, don't create them
function processOrder(order, paymentGateway) {}        // testable
function processOrder(order) { const gateway = new StripeGateway(); }   // hard to test

// Return results, don't produce side effects
function calculateDiscount(cart): Discount {}          // testable
function applyDiscount(cart): void { cart.total -= discount; }   // hard to test
```

Keep the surface small: fewer methods, fewer tests; fewer params, simpler setup.

## Rejected framings

- Depth as implementation-lines / interface-lines (Ousterhout) rewards padding; use depth as leverage.
- "Interface" as the TypeScript keyword or public methods is too narrow.
- "Boundary" is overloaded; say **seam** or **interface**.

## Going deeper

- Only when deepening a cluster given its dependencies: [DEEPENING.md](DEEPENING.md).
- Only when comparing alternative interfaces through parallel `task` items: [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md).
