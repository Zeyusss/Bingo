/**
 * @jest-environment jsdom
 */
// The bottom nav's count badge, on the item that has nothing to count.
//
// `{count && count > 0 && <span>{count}</span>}` draws the number when the count is 0: the left
// side of the AND is the value, and React renders a zero. So a buyer with an empty comparison got a
// nav item reading "Compare 0" - a control advertising that it has nothing to show - while the same
// item with two products in it looked right, which is why nothing caught it.
import { render, screen, cleanup } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  usePathname: () => "/products",
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "u1" } }),
}));
jest.mock("../../apps/user-ui/src/shared/components/homepage/ScrollToTopButton", () => ({
  __esModule: true,
  default: () => null,
}));

let storeState: any = {};
jest.mock("apps/user-ui/src/store", () => ({
  __esModule: true,
  useStore: (selector: any) => selector(storeState),
}));

import MobileBottomNav from "../../apps/user-ui/src/shared/widgets/MobileBottomNav";

const item = (label: string) => screen.getByText(label).closest("a") as HTMLElement;

afterEach(cleanup);

it("draws no count on an item that has nothing in it", () => {
  storeState = { cart: [], wishlist: [], compare: [] };

  render(<MobileBottomNav />);

  expect(item("Compare").textContent).toBe("Compare");
  expect(item("Wishlist").textContent).toBe("Wishlist");
  expect(item("Cart").textContent).toBe("Cart");
});

it("still draws the count when there is one", () => {
  storeState = {
    cart: [{ quantity: 2 }, { quantity: 1 }],
    wishlist: [{ id: "w1" }],
    compare: [{ id: "c1" }, { id: "c2" }],
  };

  render(<MobileBottomNav />);

  // The badge is drawn inside the icon box, which is above the label in document order.
  expect(item("Compare").textContent).toBe("2Compare");
  expect(item("Wishlist").textContent).toBe("1Wishlist");
  expect(item("Cart").textContent).toBe("3Cart");
});
