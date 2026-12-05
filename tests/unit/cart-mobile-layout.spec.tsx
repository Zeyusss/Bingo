// The cart below 640px.
//
// The UI reviewer measured it at 390: the five-column table squeezed Product and
// Price until the title overlapped the price, and Quantity and Subtotal were
// pushed off the screen with no scroll hint, so the line totals a buyer is meant
// to add up were the ones they could not see. Below 640px each line is a card
// now; the table stays above it. This renders the page and checks both are there
// with the same numbers, so deleting one of them fails here rather than on a
// phone.
jest.mock("apps/user-ui/src/store", () => ({
  useStore: () => ({
    getAuthenticatedCart: () => [
      {
        id: "p1",
        variantKey: "color=Red|size=M",
        title: "Handwoven cotton kaftan with a long embroidered trim",
        quantity: 2,
        sale_price: 450,
        regular_price: 500,
        price: 450,
        stock: 5,
        images: [{ url: IMG }],
        selectedOptions: { color: "Red", size: "M" },
      },
      {
        id: "p2",
        variantKey: "",
        title: "Ceramic coffee cup",
        quantity: 1,
        sale_price: 120,
        regular_price: 120,
        price: 120,
        stock: 9,
        images: [{ url: IMG }],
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
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt, width: props.width, height: props.height, className: props.className }) }));
jest.mock("react-hot-toast", () => ({ __esModule: true, default: { error: () => {}, success: () => {} }, toast: { error: () => {}, success: () => {} } }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: async () => ({ data: {} }), put: async () => ({ data: {} }), post: async () => ({ data: {} }) } }));
jest.mock("apps/user-ui/src/app/(routes)/cart/InterestedInCard", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({ __esModule: true, default: () => null }));

const IMG =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='90' height='90'><rect width='90' height='90' fill='%23d1d5db'/><circle cx='45' cy='38' r='16' fill='%239ca3af'/></svg>";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CartPage from "../../apps/user-ui/src/app/(routes)/cart/page";

const render = () => renderToStaticMarkup(React.createElement(CartPage));

it("keeps the table for wide screens and hides it below 640px", () => {
  const html = render();

  // The table is the wide layout, hidden under sm; the card list is the
  // narrow one, hidden from sm up. Both are in the markup, one shows at a time.
  expect(html).toMatch(/<table class="[^"]*hidden sm:table/);
  expect(html).toMatch(/<ul class="sm:hidden/);
});

it("shows the same unit price and line total in both layouts", () => {
  const html = render();

  // Each line appears in both layouts, so each number appears twice per place
  // it is shown: 2 x 450 is 900 on the line, 450 a unit; the 120 line has the
  // same figure as its unit price and its line total.
  expect(html.match(/900\.00 EGP/g) || []).toHaveLength(2);
  expect(html.match(/450\.00 EGP/g) || []).toHaveLength(2);
  expect(html.match(/120\.00 EGP/g) || []).toHaveLength(4);
  // The regular price is not what the buyer is charged, so it is not shown.
  expect(html).not.toContain("500.00 EGP");
});

it("gives each card the line total in words, not only the number", () => {
  const html = render();

  expect((html.match(/Line total/g) || []).length).toBe(2);
  expect((html.match(/each/g) || []).length).toBe(2);
  // The quantity control and its stock line exist on both layouts.
  expect((html.match(/Increase quantity/g) || []).length).toBe(4);
  expect((html.match(/in stock/g) || []).length).toBe(4);
});
