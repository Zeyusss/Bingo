/**
 * @jest-environment jsdom
 */
// Row 374: "See More Recommendations" can never render.
//
// The button needed `products.length > 10` and the service returns at most ten
// (its scorer takes ten, and both fallbacks `take: 10`), so the control was dead
// in the source - and it was a no-op anyway: its click handler set the products
// state to the array it already held. A control that promises more and can never
// appear reads as a working feature to the next person, so it is gone.
//
// This renders the shelf with more products than the endpoint can send: eleven.
// Before the change the button appeared at eleven and never at ten; now it does
// not appear at all, and the eight cards the section draws are still there.
import React from "react";
import { render, cleanup, waitFor } from "@testing-library/react";

const user = { id: "user-1", name: "Buyer" };

jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user, isLoading: false }),
}));

// The route is a POST: it scores the catalogue and rewrites the caller's cached
// picks, so the shelf asks for them with a body rather than a URL. Both verbs are
// doubled because a mock with only `get` answers `undefined` to the call the
// component actually makes, and the section then draws nothing at all.
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

// The card and the animator are not what this asserts; the section's own choice
// about what to draw is.
jest.mock("../../apps/user-ui/src/shared/components/cards/product-card", () => ({
  __esModule: true,
  default: ({ product }: any) => <div data-testid="card">{product.title}</div>,
}));

jest.mock("../../apps/user-ui/src/shared/components/animations/ProductListAnimator", () => ({
  __esModule: true,
  default: ({ children }: any) => <div data-testid="list">{children}</div>,
}));

import axiosInstance from "../../apps/user-ui/src/utils/axiosInstance";
import RecommendedProducts from "../../apps/user-ui/src/shared/components/homepage/RecommendedProducts";

const elevenProducts = Array.from({ length: 11 }, (_, index) => ({
  id: `p-${index + 1}`,
  title: `Product ${index + 1}`,
}));

const mockedPost = axiosInstance.post as jest.Mock;

beforeEach(() => {
  mockedPost.mockResolvedValue({ data: { recommendations: elevenProducts } });
});

afterEach(cleanup);

const shelf = async () => {
  const view = render(<RecommendedProducts />);
  await waitFor(() => expect(document.body.textContent).toContain("Product 1"));
  return view;
};

describe("row 374: the recommendations section promises only what it can deliver", () => {
  it("draws no See More control, even with more products than the endpoint can send", async () => {
    await shelf();
    expect(document.body.textContent).not.toMatch(/See More/i);
  });

  it("still draws the first eight of the shelf", async () => {
    await shelf();
    expect(document.querySelectorAll('[data-testid="card"]')).toHaveLength(8);
  });
});
