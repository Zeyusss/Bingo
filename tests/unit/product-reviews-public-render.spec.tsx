import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const useQueryMock = jest.fn();
const useUserMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => useQueryMock(options),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => useUserMock() }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", props) }));

import ProductReviews from "../../apps/user-ui/src/shared/modules/product/ProductReviews";

const reviewerId = "64b7f0f0f0f0f0f0f0f0f0f1";
const publicReview = {
  id: "review-public-1",
  rating: 5,
  reviews: "Helpful",
  createdAt: "2026-11-20T10:00:00.000Z",
  user: { name: "Nour", avatar: { url: "https://cdn.test/nour.png" }, isDeleted: false },
};

const OPEN = { open: true, closesAt: "2027-03-12T22:30:00.000Z" };
const CLOSED = { open: false, closesAt: "2026-08-02T22:30:00.000Z" };

const renderPage = ({
  user,
  userReview,
  reviewWindow = OPEN,
}: {
  user: any;
  userReview: any;
  reviewWindow?: any;
}) => {
  useUserMock.mockReturnValue({ user });
  useQueryMock.mockImplementation((options: any) => {
    if (options.queryKey[0] === "product-reviews") {
      return { data: [publicReview], isLoading: false };
    }
    // The endpoint answers the review and the window together now, so the panel can say the day
    // it can no longer be changed. An open window is what the two delete cases below are about.
    return { data: user ? { userReview, reviewWindow } : null, isLoading: false };
  });
  return renderToStaticMarkup(React.createElement(ProductReviews, { productId: "product-1" }));
};

describe("public product review rendering", () => {
  it("does not ship reviewer or author ids to a signed-out visitor", () => {
    const html = renderPage({ user: null, userReview: null });

    expect(html).not.toContain(reviewerId);
    expect(html).not.toContain("userId");
    expect(html).not.toContain(">Delete</button>");
    expect(html).toContain("Helpful");
  });

  it("does not show delete for a signed-in reviewer whose own review id does not match", () => {
    const html = renderPage({ user: { id: reviewerId }, userReview: { id: "another-review" } });

    // The authenticated own-review panel has one Delete; the public row whose
    // review id does not match gets no additional control.
    expect((html.match(/>Delete<\/button>/g) || []).length).toBe(1);
    expect(html).not.toContain(reviewerId);
  });

  it("shows delete for the signed-in owner when their own review id matches", () => {
    const html = renderPage({ user: { id: reviewerId }, userReview: { id: publicReview.id } });

    // The authenticated own-review panel has one Delete; the public row that
    // matches the owner's review id carries the second. A guard that compared
    // account ids instead of review ids would leave only the panel's one.
    expect((html.match(/>Delete<\/button>/g) || []).length).toBe(2);
    expect(html).not.toContain(reviewerId);
  });

  // The closed half of the window. Both mutations the reviewer used against the cut leave these
  // two cases red: forcing the controls to render regardless of the window, and answering no day.
  it("hides the change and delete controls once the window has closed, and says the day", () => {
    const html = renderPage({
      user: { id: reviewerId },
      userReview: { id: "another-review", rating: 4, reviews: "Good bag", createdAt: "2026-04-01T10:00:00.000Z" },
      reviewWindow: CLOSED,
    });

    expect(html).not.toContain(">Delete</button>");
    expect(html).not.toContain(">Edit</button>");
    expect(html).toContain(
      "This review can no longer be changed. The window closed on 2 August 2026.",
    );
  });

  it("says the window has closed instead of offering a review that cannot be written", () => {
    const html = renderPage({ user: { id: reviewerId }, userReview: null, reviewWindow: CLOSED });

    expect(html).not.toContain("Write a Review");
    expect(html).toContain(
      "A review of this order can be written until 2 August 2026. That window has closed, so a review can no longer be written here.",
    );
  });

  it("says the day it stays open while it is open", () => {
    const html = renderPage({
      user: { id: reviewerId },
      userReview: { id: "another-review", rating: 4, reviews: "Good bag", createdAt: "2026-04-01T10:00:00.000Z" },
      reviewWindow: OPEN,
    });

    expect(html).toContain(">Edit</button>");
    expect(html).toContain(">Delete</button>");
    expect(html).toContain("You can change this review until 12 March 2027.");
  });
});
