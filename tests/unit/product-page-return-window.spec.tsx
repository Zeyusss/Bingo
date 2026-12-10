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
import { caseWindowClosesAt } from "../../apps/order-service/src/utils/case-rules";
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
  it("still describes what the case rule does, not just what the constants say", () => {
    // The reviewer's point: a test that checks the numbers cannot see a max turned into a
    // min or a cap dropped, because the numbers do not move. This checks each of the
    // sentence's three claims against the function that decides the deadline, so a change
    // in its shape fails here while the copy still stands - and a reworded page fails the
    // text assertions below it.
    const page = html({ effectiveReturnWindowDays: 7 });
    const placedAt = new Date("2026-01-01T00:00:00Z");
    const estimate = new Date("2026-01-10T00:00:00Z");
    // On time: the estimate's 30 days decide.
    expect(
      caseWindowClosesAt({ estimatedDeliveryAt: estimate, deliveredAt: estimate, returnWindowDays: 7, placedAt })?.toISOString(),
    ).toBe("2026-02-09T21:59:59.999Z");
    // Late by 25 days: the arrival plus the window still grants time past the estimate's 30.
    expect(
      caseWindowClosesAt({ estimatedDeliveryAt: estimate, deliveredAt: new Date("2026-02-04T00:00:00Z"), returnWindowDays: 7, placedAt })?.toISOString(),
    ).toBe("2026-02-11T21:59:59.999Z");
    // Nothing opens past the refund limit, however late the parcel was.
    expect(
      caseWindowClosesAt({ estimatedDeliveryAt: estimate, deliveredAt: new Date("2026-07-25T00:00:00Z"), returnWindowDays: 30, placedAt })?.toISOString(),
    ).toBe("2026-06-30T00:00:00.000Z");
    // And the page states those three things in the buyer's words.
    expect(page).toMatch(/30 days after the estimated delivery date/i);
    expect(page).toMatch(/7 days after arrival/i);
    expect(page).toMatch(/180 days after you ordered/i);
  });

  it("counts returns from arrival and states the case deadline as the deadline", () => {
    const page = html({ effectiveReturnWindowDays: 7 });
    // The claims, not the wording: returns run from the day the item arrives, the case
    // deadline is the later of the estimate + 30 days and arrival + the seller's window,
    // and the refund limit caps it. Both numbers come from the constants the order
    // service enforces, so the page cannot promise a day the gate refuses.
    expect(page).toMatch(/ask the seller within 7 days of arrival/i);
    expect(page).toMatch(/30 days after the estimated delivery date/i);
    expect(page).toMatch(/7 days after arrival/i);
    expect(page).toMatch(/180 days/i);
  });

  it("no longer presents the return window as the case deadline", () => {
    const page = html({ effectiveReturnWindowDays: 7 });
    expect(page).not.toMatch(/returns can be requested within/i);
    expect(page).not.toMatch(/within 7 days of the estimated delivery date/i);
  });

  it("follows the field instead of a literal, so 30 prints 30", () => {
    const page = html({ effectiveReturnWindowDays: 30 });
    expect(page).toMatch(/\b30 days\b/i);
    expect(page).not.toMatch(/\b7 days\b/i);
  });

  it("no longer prints the sentence that stood in for a number", () => {
    const page = html({ effectiveReturnWindowDays: 7 });
    expect(page).not.toMatch(/decided case by case/i);
    expect(page).not.toMatch(/7 Days Returns/i);
  });
});
