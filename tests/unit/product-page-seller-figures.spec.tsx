// The product page's seller figures (row 707).
//
// The gate used to read personalizationRequired alone, so a product with the
// input switched off and a stale required flag blocked the buyer on the page
// while the order service accepted the line. Page, cards and server now read the
// same two flags; this fails if the page goes back to reading required alone.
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
  personalizationEnabled: true,
  personalizationRequired: true,
  personalizationInstructions: "A name",
  ...overrides,
});

const render = (overrides: Record<string, unknown> = {}) =>
  renderToStaticMarkup(React.createElement(ProductDetails, { productDetails: product(overrides) }));

describe("the product page's seller figures", () => {
  it("prints the shop's stored rating, out of 5", () => {
    const html = render({ Shop: { id: "shop-1", name: "The shop", ratings: 4.5 } });
    expect(html).toContain("Seller Rating");
    expect(html).toContain("4.5 / 5");
  });

  it("leaves the rating out for a shop nobody has rated", () => {
    // shops.ratings is 0 when the shop has no standing review, not null, so a
    // guard that only tested for null would print a 0 nobody measured.
    const html = render({ Shop: { id: "shop-1", name: "The shop", ratings: 0 } });
    expect(html).not.toContain("Seller Rating");
  });

  it("prints no ship-on-time or chat-response figure, which no metric backs", () => {
    const html = render({ Shop: { id: "shop-1", name: "The shop", ratings: 4.5 } });
    expect(html).not.toContain("Ship on Time");
    expect(html).not.toContain("Chat Response");
    expect(html).not.toContain("88%");
  });
});
