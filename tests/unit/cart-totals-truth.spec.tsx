/**
 * @jest-environment jsdom
 */
// Row 509. The cart showed two totals for one cart: the block beside the coupon
// field was labelled "Cart Total" and printed the raw subtotal, while the panel
// beside the checkout button printed the subtotal less the discount. With a
// coupon applied a buyer read 110.00 next to the box they had just typed in and
// 100.00 next to the button they were about to press, and nothing on the screen
// said which one they would be charged.
//
// This drives the real page: it types a code, applies it, and then reads every
// number on the screen that is labelled a total.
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
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: { id: "u1" }, isLoading: false }) }));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], isLoading: false }) }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, push: () => {} }) }));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }) }));
jest.mock("react-hot-toast", () => ({ __esModule: true, default: { error: () => {}, success: () => {} }, toast: { error: () => {}, success: () => {} } }));
jest.mock("@packages/utils/currency", () => ({ formatEgp: (value: number) => `${value} EGP` }));
jest.mock("apps/user-ui/src/app/(routes)/cart/InterestedInCard", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({ __esModule: true, default: () => null }));
const putMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: async () => ({ data: { addresses: [] } }),
    put: (...args: any[]) => putMock(...args),
    post: async () => ({ data: {} }),
  },
}));

import CartPage from "../../apps/user-ui/src/app/(routes)/cart/page";

afterEach(cleanup);

const applyCoupon = async () => {
  putMock.mockResolvedValue({ data: { valid: true, discountAmount: "10.00", discount: 20, discountedProductId: "p1" } });
  render(<CartPage />);
  fireEvent.change(screen.getByPlaceholderText("Enter coupon code"), { target: { value: "SAVE20" } });
  fireEvent.click(screen.getByText("Apply Coupon"));
  await waitFor(() => expect(screen.getByText(/Discount \(SAVE20\)/)).toBeTruthy());
};

it("never labels the un-discounted subtotal a total", async () => {
  await applyCoupon();

  // 110 is the subtotal and 100 is what the coupon makes it. Both may be shown;
  // only the discounted one may be called a total.
  expect(screen.queryByText(/^Cart Total$/i)).toBeNull();
  const labels = screen.getAllByText(/total/i).map((node) => node.textContent?.trim());
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    expect(label).not.toMatch(/^cart total$/i);
  }
});

it("still shows both numbers, so the buyer can see what the coupon took off", async () => {
  await applyCoupon();

  expect(screen.getAllByText("110 EGP").length).toBeGreaterThan(0);
  expect(screen.getAllByText("100 EGP").length).toBeGreaterThan(0);
});
