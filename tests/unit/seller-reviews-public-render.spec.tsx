/**
 * @jest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const useQueryMock = jest.fn();
const useUserMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => useQueryMock(options),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => useUserMock() }));
jest.mock("apps/user-ui/src/hooks/useLocationTracking", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/hooks/useDeviceTracking", () => ({ __esModule: true, default: () => "" }));
jest.mock("apps/user-ui/src/utils/trackEvent", () => ({ trackEvent: jest.fn() }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: { get: jest.fn(async () => ({ data: { isFollowing: null } })), post: jest.fn(), put: jest.fn(), delete: jest.fn() } }));
jest.mock("apps/user-ui/src/store", () => ({ useStore: (selector: any) => selector({ wishlist: [] }) }));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", props) }));
jest.mock("../../apps/user-ui/src/shared/components/cards/product-card", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/animations/ProductListAnimator", () => ({ __esModule: true, default: (props: any) => props.children }));

import SellerProfile from "../../apps/user-ui/src/shared/modules/seller/seller-profile";

afterEach(cleanup);

const reviewerId = "65f1c2a4b3d4e5f60718293b";
const shop = {
  id: "65f1c2a4b3d4e5f60718293a",
  name: "Nour Crafts",
  slug: "nour-crafts",
  bio: "Handmade goods",
  address: "Cairo",
  opening_hours: "Daily",
  createdAt: "2026-11-01T00:00:00.000Z",
  avatar: "https://cdn.test/shop.png",
  reviews: [],
};
const review = {
  id: "shop-review-1",
  rating: 5,
  reviews: "Helpful",
  createdAt: "2026-11-20T10:00:00.000Z",
  user: { name: "Nour", avatar: "https://cdn.test/nour.png" },
};

const renderReviews = ({ user, userReview }: { user: any; userReview: any }) => {
  useUserMock.mockReturnValue({ user });
  useQueryMock.mockImplementation((options: any) => {
    const key = options.queryKey[0];
    if (key === "seller-products" || key === "seller-events") return { data: [], isLoading: false };
    if (key === "seller-reviews") return { data: [review], isLoading: false };
    if (key === "user-review") return { data: user ? userReview : null, isLoading: false };
    return { data: false, isLoading: false };
  });
  const get = require("apps/user-ui/src/utils/axiosInstance").default.get;
  get.mockImplementation(() => new Promise(() => {}));
  render(React.createElement(SellerProfile, {
    shop: shop as any,
    followersCount: 0,
    productsCount: 0,
    eventsCount: 0,
  }));
  fireEvent.click(screen.getByRole("button", { name: "Reviews" }));
  return document.body.innerHTML;
};

describe("public shop review rendering", () => {
  it("does not ship reviewer or author ids to a signed-out visitor", () => {
    const html = renderReviews({ user: null, userReview: null });

    expect(html).not.toContain(reviewerId);
    expect(html).not.toContain("userId");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(html).toContain("Helpful");
  });

  it("does not show a review-delete control when the authenticated own review does not match", () => {
    const html = renderReviews({ user: { id: reviewerId }, userReview: { id: "another-review" } });

    // The authenticated own-review panel has one Delete; the public row whose
    // review id does not match gets no additional control.
    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(1);
    expect(html).not.toContain(reviewerId);
  });

  it("shows delete for the signed-in owner when their own review id matches", () => {
    const html = renderReviews({ user: { id: reviewerId }, userReview: { id: review.id } });

    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(2);
    expect(html).not.toContain(reviewerId);
  });
});
