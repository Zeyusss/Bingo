/**
 * @jest-environment jsdom
 */
// The floating cart button, over the bottom nav.
//
// On a phone the nav is a fixed bar at the bottom (`MobileBottomNav`, `fixed bottom-0 lg:hidden`)
// and the cart button was `fixed bottom-6 right-6`, which put it over the bar's last item - the
// Account icon. The button now sits at `bottom-20` and drops back to `bottom-6` from `lg`, where
// the bar is hidden.
//
// This is a class pin, and it is the weakest kind of case: it holds the fix in place against a
// revert, and it cannot see whether the button actually clears the bar. That is a frame, and the
// live stack verifier drives it - this file exists so the fix cannot go quiet in the meantime.
import { render, cleanup } from "@testing-library/react";

jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "u1" }, isLoading: false, isError: false }),
}));
jest.mock("apps/user-ui/src/utils/cart-owner-this-tab", () => ({
  __esModule: true,
  cartOwnerLoadedInThisTab: () => "u1",
}));
jest.mock("apps/user-ui/src/store", () => ({
  __esModule: true,
  useStore: () => ({
    getAuthenticatedCart: () => [{ id: "p1", quantity: 1 }],
    isLoadingCart: false,
    cartOwnerId: "u1",
  }),
}));

import FloatingCartButton from "../../apps/user-ui/src/shared/components/cart/FloatingCartButton";

afterEach(cleanup);

it("floats above the bottom nav on a phone, and back to the corner on a desktop", () => {
  const { getByLabelText } = render(<FloatingCartButton onClick={() => {}} />);

  const classes = getByLabelText("Open shopping cart").className.split(/\s+/);
  expect(classes).toContain("bottom-20");
  expect(classes).toContain("lg:bottom-6");
  // The clearance is derived from the same inset the bar pads itself with, so a device with a home
  // indicator moves both and the gap between them does not change.
  expect(classes).toContain("mb-[env(safe-area-inset-bottom)]");
  expect(classes).toContain("lg:mb-0");
  expect(classes).not.toContain("bottom-6");
});
