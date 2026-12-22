/** @jest-environment jsdom */
// The marker the floating cart's fallback is gated on: written when this tab loads a buyer's cart,
// cleared with the session.
//
// Without the write half the read half never matches and the button vanishes again on a failed
// session read, which is the defect the fallback exists to fix; without the clear half the marker
// outlives the session and the fallback names a buyer who is gone.
jest.mock("apps/user-ui/src/services/cartApi", () => ({ getCartItems: jest.fn(), addToCart: jest.fn() }));
jest.mock("apps/user-ui/src/services/wishlistApi", () => ({ getWishlistItems: jest.fn() }));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { error: jest.fn(), success: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));

import { useStore } from "../../apps/user-ui/src/store";
import { cartOwnerLoadedInThisTab } from "../../apps/user-ui/src/utils/cart-owner-this-tab";
import * as cartApi from "../../apps/user-ui/src/services/cartApi";

const getCartItems = cartApi.getCartItems as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  useStore.setState({ cart: [], cartOwnerId: null, isLoadingCart: false });
  getCartItems.mockResolvedValue({ success: true, cart: [] });
});

it("records the buyer this tab loaded a cart for", async () => {
  await useStore.getState().loadCartFromBackend({ id: "u1" });

  expect(cartOwnerLoadedInThisTab()).toBe("u1");
});

it("records nothing for a load that was not made, because no cart was read", async () => {
  await useStore.getState().loadCartFromBackend(null);

  expect(cartOwnerLoadedInThisTab()).toBeNull();
});

it("clears the marker with the session, so a fallback cannot outlive it", async () => {
  await useStore.getState().loadCartFromBackend({ id: "u1" });
  expect(cartOwnerLoadedInThisTab()).toBe("u1");

  useStore.getState().clearSessionData();

  expect(cartOwnerLoadedInThisTab()).toBeNull();
});

it("is cleared by both sign-in paths, so a new buyer cannot inherit the previous one's marker", () => {
  // Signup sets logged-in and pushes home without loading a cart, and a login whose cart load
  // fails never records one either - so both would leave the previous buyer's marker standing.
  // This reads the two auth pages rather than driving them: each success handler is one call away
  // from the mutation, and what this pins is that the call is there, beside `setLoggedIn(true)`.
  const pages = [
    "apps/user-ui/src/app/(routes)/signup/page.tsx",
    "apps/user-ui/src/app/(routes)/login/page.tsx",
  ];
  for (const page of pages) {
    const source = require("fs").readFileSync(require("path").resolve(__dirname, "../..", page), "utf8");
    expect(source).toContain("forgetCartOwnerThisTab()");
    const forgetAt = source.indexOf("forgetCartOwnerThisTab()");
    const signInAt = source.indexOf("setLoggedIn(true)");
    expect(forgetAt).toBeGreaterThan(-1);
    expect(signInAt).toBeGreaterThan(-1);
    // The clear comes first: a sign-in that set the flag before clearing would leave a window
    // where the new session renders with the old marker.
    expect(forgetAt).toBeLessThan(signInAt);
  }
});
