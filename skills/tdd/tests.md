# Good and Bad Tests

## Good Tests
Name the outcome, exercise a real public interface and check one behavior. The same test should pass after an internal refactor.

```typescript
test("user can checkout with valid cart", async () => {
  const cart = createCart();
  cart.add(product);
  expect((await checkout(cart, paymentMethod)).status).toBe("confirmed");
});
```

## Bad Tests
- Avoid verifying private methods or internal call counts/order. Check checkout status, not whether `paymentService.process` ran.
- Don't bypass the public interface with SQL. Create a user and retrieve it as callers do.
- Don't compute the expected total with the production algorithm. Use an independent worked value.

```typescript
test("createUser makes the user retrievable", async () => {
  const user = await createUser({ name: "Alice" });
  expect((await getUser(user.id)).name).toBe("Alice");
});

test("calculateTotal sums line items", () => {
  expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15);
});
```
