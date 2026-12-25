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

// The marker's read is keyed to the session's CSRF cookie, so a case that expects a marker back has
// to hold one. Cleared first, then set: jsdom keeps cookies across cases in a file.
const endSession = () => {
  document.cookie = "csrf_token=; Max-Age=0; path=/";
  // Another app's token too: jsdom keeps cookies across cases in a file, and one case sets it.
  document.cookie = "seller_csrf_token=; Max-Age=0; path=/";
};
const startSession = (token = "token-a") => {
  document.cookie = `csrf_token=${token}; path=/`;
};

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
  endSession();
  startSession();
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

it("returns nothing once the session is over, even though the marker is still in the tab", async () => {
  // The defect the keying closes: a session that ends without an auth success handler - cookies
  // cleared, or expiring - left this marker standing, and a failed cart read then painted the
  // previous buyer's count under no session at all.
  await useStore.getState().loadCartFromBackend({ id: "u1" });
  expect(cartOwnerLoadedInThisTab()).toBe("u1");

  endSession();

  expect(window.sessionStorage.getItem("cart-owner-this-tab")).toBe("u1");
  expect(cartOwnerLoadedInThisTab()).toBeNull();
});

it("does not read another app's session as this one, so a signed-in seller cannot keep a buyer's badge alive", async () => {
  // `readCsrfToken` falls back to another role's token when this app's own cookie is missing - right
  // for a request header, wrong here: a seller session in the same browser is not this app's
  // session, and the marker would stay live under it. This case reds if anyone swaps hasCsrfCookie
  // for that fallback, which is the decision the file makes and nothing else held.
  await useStore.getState().loadCartFromBackend({ id: "u1" });
  endSession();
  document.cookie = "seller_csrf_token=token-from-another-app; path=/";

  expect(cartOwnerLoadedInThisTab()).toBeNull();
});

it("keeps returning the marker when the token rotates under a session that is still valid", async () => {
  // Presence, not value. A refresh mints a new token, so keying to the value would drop the
  // fallback for a signed-in buyer on the most common event in a real session - a wrong number
  // traded for a missing one.
  await useStore.getState().loadCartFromBackend({ id: "u1" });

  startSession("token-b-after-refresh");

  expect(cartOwnerLoadedInThisTab()).toBe("u1");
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
