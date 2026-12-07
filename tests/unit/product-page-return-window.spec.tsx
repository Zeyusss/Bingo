// The product page's return promise (row 219).
//
// The Shipping and returns panel said "7 Days Returns", hardcoded, reading no
// product field. Nothing implements a seven-day window: the case rule the code
// enforces is 30 days from the estimated delivery date (case-rules.ts), the
// product column defaults to 14 and no API can set it, and the buyer policy says
// 180 days while also telling the buyer each seller sets their own policy. Row
// 221 owns which number is real, so this panel names the route that exists and
// no number until that is decided.
jest.mock("apps/user-ui/src/store", () => {
  const state = {
    addToCart: () => {},
    addToWishlist: () => {},
    removeFromWishlist: () => {},
    wishlist: [],
  };
  return { useStore: (selector?: any) => (selector ? selector(state) : state) };
});
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null, isLoading: false }) }));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => ({}) }));
jest.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: [], isLoading: false }) }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, push: () => {} }) }));
jest.mock("next/link", () => ({ __esModule: true, default: (props: any) => React.createElement("a", { href: props.href }, props.children) }));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", { src: props.src, alt: props.alt }) }));
jest.mock("apps/user-ui/src/store/comparisonStore", () => ({
  useComparisonStore: () => ({
    addProduct: () => {},
    removeProduct: () => {},
    isProductInComparison: () => false,
    canAddMore: () => true,
  }),
}));
jest.mock("apps/user-ui/src/utils/protected", () => ({ isProtected: false }));
jest.mock("apps/user-ui/src/utils/trackEvent", () => ({ trackEvent: () => {} }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: async () => ({ data: {} }), post: async () => ({ data: {} }) } }));
jest.mock("../../apps/user-ui/src/shared/components/cards/product-card", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/animations/ProductListAnimator", () => ({ __esModule: true, default: (props: any) => props.children }));
jest.mock("../../apps/user-ui/src/shared/modules/product/ProductReviews", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/assets/svgs/cart-icon", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/ratings", () => ({ __esModule: true, default: () => null }));
jest.mock("packages/ui/components/safe-html", () => ({ __esModule: true, default: (props: any) => React.createElement("div", null, props.html) }));

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ProductDetails from "../../apps/user-ui/src/shared/modules/product/product-details.page";

const product = (overrides: Record<string, unknown> = {}) => ({
  id: "p1",
  title: "Engraved mug",
  slug: "engraved-mug",
  stock: 5,
  sale_price: 100,
  regular_price: 120,
  images: [{ url: "https://example.test/mug.png" }],
  shopId: "shop-1",
  shop: { name: "The shop" },
  Shop: { id: "shop-1", name: "The shop" },
  category: "Home",
  colors: [],
  sizes: [],
  tags: [],
  specifications: {},
  customProperties: {},
  personalizationEnabled: false,
  personalizationRequired: false,
  ...overrides,
});

const html = (overrides: Record<string, unknown> = {}) =>
  renderToStaticMarkup(React.createElement(ProductDetails, { productDetails: product(overrides) }));

describe("the product page's return promise", () => {
  it("does not name a return window the product does not implement", () => {
    const page = html();
    expect(page).not.toMatch(/7 Days Returns/i);
    // No bare window either: the number is undecided (row 221), and a number
    // printed here would be a promise no rule behind it enforces.
    expect(page).not.toMatch(/\b\d+\s*days?\s*returns?\b/i);
  });

  it("says how a return or refund actually happens", () => {
    expect(html()).toMatch(/decided case by case/i);
  });

  it("prints the same promise whatever the product's own fields say", () => {
    const withWindow = html({ returnWindowDays: 7 });
    const without = html({ returnWindowDays: null });
    expect(withWindow).not.toMatch(/7 Days Returns/i);
    expect(withWindow).toBe(without);
  });
});
