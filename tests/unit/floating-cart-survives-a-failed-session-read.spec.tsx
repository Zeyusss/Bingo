/** @jest-environment jsdom */
// A failed session read must not take the way back to the cart with it - and must not print one
// buyer's count under another buyer's session.
//
// The button hid on `!user`, and a session read that failed answered no user, so a buyer mid-shop
// lost the primary route back to what they had picked. The fallback is the last known count, and it
// is gated on this tab having loaded that owner's cart: `cartOwnerId` is persisted and only cleared
// with the session, so an ungated fallback would hand back the previous buyer's cart on a shared
// browser. A signed-out buyer is a different case: a 401 answers the question and still renders
// nothing.
import { render, cleanup } from "@testing-library/react";

const items: { quantity: number }[] = [];
let cartOwnerId: string | null = "buyer-1";
let session: { user: any; isLoading: boolean; isError?: boolean } = { user: null, isLoading: false, isError: true };
jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => session,
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: () => ({
    getAuthenticatedCart: (user: any) => (user?.id ? items : []),
    isLoadingCart: false,
    cartOwnerId,
  }),
}));

import FloatingCartButton from "../../apps/user-ui/src/shared/components/cart/FloatingCartButton";

const button = (container: HTMLElement) => container.querySelector('[aria-label="Open shopping cart"]');

// The marker is only trusted while the session's own CSRF cookie is there, so a case that expects a
// count back has to hold a session. jsdom keeps cookies across cases in a file, so each case starts
// from a cleared one.
const endSession = () => {
  document.cookie = "csrf_token=; Max-Age=0; path=/";
};
const startSession = (token = "token-a") => {
  document.cookie = `csrf_token=${token}; path=/`;
};

beforeEach(() => {
  items.length = 0;
  cartOwnerId = "buyer-1";
  session = { user: null, isLoading: false, isError: true };
  window.sessionStorage.clear();
  endSession();
  startSession();
});
afterEach(cleanup);

describe("the floating cart when the session read failed", () => {
  it("renders with the last known count when this tab loaded that buyer's cart", () => {
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-1");
    items.push({ quantity: 2 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).not.toBeNull();
    expect((container.textContent || "").trim()).toBe("2");
  });

  it("renders nothing once the session is over, with the marker and the count still in place", () => {
    // The expiry path, which no case covered: the session ends without an auth success handler,
    // the session read fails, and the marker is still in this tab. The badge must not paint -
    // guest adds are gated, so any count on an unsigned page is stale by construction.
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-1");
    items.push({ quantity: 3 });
    endSession();
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).toBeNull();
  });

  it("still renders the count after a refresh rotated the token under a valid session", () => {
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-1");
    items.push({ quantity: 2 });
    startSession("token-b-after-refresh");
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).not.toBeNull();
    expect((container.textContent || "").trim()).toBe("2");
  });

  it("renders nothing when this tab never loaded a cart, rather than someone else's count", () => {
    // The id is persisted and outlives a session; the marker is what says this tab has seen it.
    items.push({ quantity: 2 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).toBeNull();
  });

  it("renders nothing when the marker names another buyer than the stored owner", () => {
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-a");
    cartOwnerId = "buyer-b";
    items.push({ quantity: 2 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).toBeNull();
  });

  it("renders nothing for a signed-out buyer, because a 401 is an answer", () => {
    session = { user: null, isLoading: false, isError: false };
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-1");
    items.push({ quantity: 2 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).toBeNull();
  });

  it("renders nothing when the session is still loading", () => {
    session = { user: null, isLoading: true, isError: true };
    window.sessionStorage.setItem("cart-owner-this-tab", "buyer-1");
    items.push({ quantity: 2 });
    const { container } = render(<FloatingCartButton onClick={() => {}} />);

    expect(button(container)).toBeNull();
  });
});
