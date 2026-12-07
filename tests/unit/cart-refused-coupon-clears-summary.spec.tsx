/**
 * @jest-environment jsdom
 */
// Row 847. A checkout can be refused because of the coupon - the buyer's other
// checkout is holding the use - and the toast said so correctly, while the
// summary under it still read "Discount (SAVE20) -10.00 EGP" and "Total 90.00
// EGP". The buyer was told one thing and shown another, and the screen kept a
// discount that checkout would not give.
//
// This drives the real page: it applies a coupon, makes the checkout refuse, and
// reads the summary the buyer is looking at. The second case is the control - a
// refusal that is not about the coupon must leave the discount exactly where it
// is, or the fix would take a valid coupon away whenever stock collided.
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

jest.mock("apps/user-ui/src/store", () => ({
  useStore: () => ({
    getAuthenticatedCart: () => [
      {
        id: "p1",
        variantKey: "",
        title: "Handwoven kaftan",
        quantity: 2,
        sale_price: 50,
        regular_price: 50,
        price: 50,
        stock: 5,
        images: [],
        selectedOptions: {},
      },
      {
        id: "p2",
        variantKey: "",
        title: "Ceramic cup",
        quantity: 1,
        sale_price: 10,
        regular_price: 10,
        price: 10,
        stock: 9,
        images: [],
        selectedOptions: {},
      },
    ],
    removeFromCart: () => {},
    updateCartItemQuantity: () => {},
    isLoadingCart: false,
    loadCartFromBackend: async () => {},
    cartOwnerId: "u1",
  }),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "u1" }, isLoading: false }),
}));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => ({}) }));
// An address, so the checkout path reaches the server instead of stopping at
// "Please add an address first." The refusal is what this spec is about.
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: [{ id: "a1", city: "Cairo", country: "EG", phone: "01000000000", isDefault: true }],
    isLoading: false,
  }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, push: () => {} }) }));
jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { error: () => {}, success: () => {} },
  toast: { error: () => {}, success: () => {} },
}));
jest.mock("@packages/utils/currency", () => ({ formatEgp: (value: number) => `${value} EGP` }));
jest.mock("apps/user-ui/src/app/(routes)/cart/InterestedInCard", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({ __esModule: true, default: () => null }));
const putMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: async () => ({ data: { addresses: [] } }),
    put: (...args: any[]) => putMock(...args),
    post: (...args: any[]) => postMock(...args),
  },
}));

import CartPage from "../../apps/user-ui/src/app/(routes)/cart/page";

afterEach(() => {
  cleanup();
  putMock.mockReset();
  postMock.mockReset();
});

const applyCoupon = async () => {
  putMock.mockResolvedValue({
    data: { valid: true, discountAmount: "10.00", discount: 20, discountedProductId: "p1" },
  });
  render(<CartPage />);
  fireEvent.change(screen.getByPlaceholderText("Enter coupon code"), { target: { value: "SAVE20" } });
  fireEvent.click(screen.getByText("Apply Coupon"));
  await waitFor(() => expect(screen.getByText(/Discount \(SAVE20\)/)).toBeTruthy());
};

const checkout = () => fireEvent.click(screen.getByText("Proceed to checkout"));

it("drops the discount from the summary when the checkout refuses because of the coupon", async () => {
  await applyCoupon();
  postMock.mockRejectedValue({
    response: { status: 409, data: { success: false, message: "You have already used this coupon." } },
  });

  checkout();

  // The summary may not keep a discount the checkout has just refused.
  await waitFor(() => expect(screen.queryByText(/Discount \(SAVE20\)/)).toBeNull());
  // No discount line, and the total is the subtotal again. Read the total row
  // itself: "100 EGP" is also the kaftan's line total, so matching the number
  // alone would pass for the wrong reason.
  expect(screen.queryByText("-10 EGP")).toBeNull();
  const totalRow = screen.getByText("Total").parentElement as HTMLElement;
  expect(totalRow.textContent).toContain("110 EGP");
  // One instruction, naming the coupon and the server's reason.
  await waitFor(() => expect(screen.getByText(/Coupon "SAVE20" was removed/)).toBeTruthy());
  expect(screen.getByText(/You have already used this coupon\./)).toBeTruthy();
});

it("leaves a valid coupon alone when the refusal is about something else", async () => {
  await applyCoupon();
  postMock.mockRejectedValue({
    response: {
      status: 409,
      data: {
        success: false,
        message: "Someone else is checking out the same item right now. Please try again in a moment.",
      },
    },
  });

  checkout();

  // Stock collided, the coupon is untouched: it stays applied and still shows.
  await waitFor(() => expect(postMock).toHaveBeenCalled());
  expect(screen.getByText(/Discount \(SAVE20\)/)).toBeTruthy();
  expect(screen.getByText("-10 EGP")).toBeTruthy();
  const totalRow = screen.getByText("Total").parentElement as HTMLElement;
  expect(totalRow.textContent).toContain("100 EGP");
  expect(screen.queryByText(/Coupon "SAVE20" was removed/)).toBeNull();
});

it("drops the discount when the server calls the coupon type invalid", async () => {
  // resolve-coupon.ts:137. A coupon whose type this checkout cannot apply is a
  // verdict on the code for this attempt, so the summary may not keep subtracting
  // it - the same state as the already-used refusal, reached by a different
  // sentence.
  await applyCoupon();
  postMock.mockRejectedValue({
    response: { status: 400, data: { success: false, message: "Invalid coupon type." } },
  });

  checkout();

  await waitFor(() => expect(screen.queryByText(/Discount \(SAVE20\)/)).toBeNull());
  const totalRow = screen.getByText("Total").parentElement as HTMLElement;
  expect(totalRow.textContent).toContain("110 EGP");
  await waitFor(() => expect(screen.getByText(/Coupon "SAVE20" was removed/)).toBeTruthy());
  expect(screen.getByText(/Invalid coupon type\./)).toBeTruthy();
});

it("drops the discount when the buyer's own checkout is still holding the coupon", async () => {
  // coupon-claim.ts:31-32, answered as a 400 at payment.ts:1223-1229. This is the
  // sentence the row was filed for: the use is held by a checkout in flight, and
  // before this the summary kept subtracting a discount that checkout would not
  // give, because the sentence was not in the list.
  await applyCoupon();
  postMock.mockRejectedValue({
    response: {
      status: 400,
      data: {
        success: false,
        message:
          "A checkout with this coupon is still in progress. If that checkout is cancelled or expires, the use comes back; if it completes, the coupon is used there.",
      },
    },
  });

  checkout();

  await waitFor(() => expect(screen.queryByText(/Discount \(SAVE20\)/)).toBeNull());
  expect(screen.queryByText("-10 EGP")).toBeNull();
  const totalRow = screen.getByText("Total").parentElement as HTMLElement;
  expect(totalRow.textContent).toContain("110 EGP");
  await waitFor(() => expect(screen.getByText(/Coupon "SAVE20" was removed/)).toBeTruthy());
  expect(screen.getByText(/still in progress/)).toBeTruthy();
});
