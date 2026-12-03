// Storefront tracking sits behind isAuthenticated + hasUserAccount: no user, no access.
import { hasUserAccount } from "../../packages/middleware/authorizeRoles";

it("passes a request that carries a user", () => {
  const next = jest.fn();
  hasUserAccount({ user: { id: "u1" } }, {} as any, next);
  expect(next).toHaveBeenCalledWith();
});

it("rejects a request without a user", () => {
  const next = jest.fn();
  hasUserAccount({}, {} as any, next);
  expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
});
