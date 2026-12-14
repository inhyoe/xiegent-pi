# When to Mock
Fake external APIs, clocks and randomness, and file or database access only at system boundaries (prefer a test database). Keep owned modules and internal collaborators real.

## Designing for Mockability
Inject dependencies rather than instantiating clients inside the operation:

```typescript
function processPayment(order, paymentClient) {
  return paymentClient.charge(order.total);
}
```

Prefer typed SDK methods (`getUser`, `getOrders`, `createOrder`) to one generic fetch stub. Each mock returns one operation's shape without dispatch logic.
