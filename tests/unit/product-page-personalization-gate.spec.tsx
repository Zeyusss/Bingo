// The product page's Add to cart gate (row 314).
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

// The Add to cart button is the one carrying the label.
const addToCart = (html: string) => {
  const at = html.indexOf("Add to cart");
  const open = html.lastIndexOf("<button", at);
  return html.slice(open, html.indexOf(">", open) + 1);
};
const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag);

describe("the product page's personalization gate", () => {
  it("blocks Add to cart when the product requires personalization and none is typed", () => {
    const html = render();
    expect(isDisabled(addToCart(html))).toBe(true);
    expect(html).toContain("Personalization is required for this product");
  });

  it("does not block it when the product requires personalization but the input is switched off", () => {
    // A stale required flag: nowhere to type, so the requirement cannot bind.
    const html = render({ personalizationEnabled: false });
    expect(isDisabled(addToCart(html))).toBe(false);
    expect(html).not.toContain("Personalization is required for this product");
  });

  it("does not block it when personalization is optional", () => {
    const html = render({ personalizationRequired: false });
    expect(isDisabled(addToCart(html))).toBe(false);
  });

  it("blocks it on a product that is out of stock, whatever the flags say", () => {
    const html = render({ stock: 0, personalizationEnabled: false });
    expect(isDisabled(addToCart(html))).toBe(true);
  });
});
