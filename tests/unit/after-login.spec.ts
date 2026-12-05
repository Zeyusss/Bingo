// A buyer whose password was accepted must land on the home page even when the
// cart and wishlist loads hang or fail: those two share the request queue, and a
// backed-off queue used to keep the buyer on /login.
import { afterLogin } from "../../apps/user-ui/src/utils/after-login";

const never = () => new Promise<void>(() => {});

it("navigates before the cart and wishlist loads settle", async () => {
  const order: string[] = [];
  const pending = afterLogin({
    user: { id: "u1" },
    navigate: (path) => order.push(`navigate:${path}`),
    loadCart: () => {
      order.push("cart");
      return never();
    },
    loadWishlist: () => {
      order.push("wishlist");
      return never();
    },
  });

  // The hanging loads never settle, so the promise stays pending; what matters is
  // that the navigation already happened and the loads were started.
  await Promise.resolve();
  expect(order[0]).toBe("navigate:/");
  expect(order).toContain("cart");
  expect(order).toContain("wishlist");
  expect(pending).toBeInstanceOf(Promise);
});

it("reports a failed load instead of swallowing it, and does not throw", async () => {
  const errors: unknown[] = [];
  const failure = new Error("cart service 429");

  await expect(
    afterLogin({
      user: { id: "u1" },
      navigate: () => {},
      loadCart: () => Promise.reject(failure),
      loadWishlist: () => Promise.resolve(),
      onLoadError: (error) => errors.push(error),
    }),
  ).resolves.toBeUndefined();

  expect(errors).toEqual([failure]);
});

it("still navigates when a load fails", async () => {
  const visited: string[] = [];

  await afterLogin({
    user: { id: "u1" },
    navigate: (path) => visited.push(path),
    loadCart: () => Promise.reject(new Error("boom")),
    loadWishlist: () => Promise.reject(new Error("boom")),
  });

  expect(visited).toEqual(["/"]);
});
