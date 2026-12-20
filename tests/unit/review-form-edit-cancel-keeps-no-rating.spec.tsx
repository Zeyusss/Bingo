/**
 * @jest-environment jsdom
 */
// The EDIT-review form's Cancel, and the only path where its residue can be seen.
//
// #2268 made both Cancel buttons reset `reviewRating` to null. The reviewer mutated them one at a
// time: restoring the NEW-review Cancel reds a case, restoring the EDIT-review Cancel reds nothing.
// This is the case for the second one, and it had to be aimed at the one path where the value it
// writes is observable.
//
// Pressing Edit seeds the rating from the buyer's existing review (`setReviewRating(userReview.rating)`),
// so a reopen hides whatever Cancel left behind. The visible path is a delete: press Edit, press
// Cancel, delete the review - the create form appears in the same component, with whatever the
// Cancel left in state. With `setReviewRating(5)` there, a buyer who cancelled an edit and then
// deleted their review meets a create form already holding five stars, and publishes a rating
// nobody chose - the original defect, arriving by a different door.
import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = jest.fn();
const deleteMock = jest.fn(async (..._args: any[]) => ({ data: {} }));
const postMock = jest.fn(async (..._args: any[]) => ({ data: {} }));
const patchMock = jest.fn(async (..._args: any[]) => ({ data: {} }));

let existingReview: any = null;

jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "64b7f0f0f0f0f0f0f0f0f0f1", name: "Test Buyer" } }),
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    delete: (...a: any[]) => deleteMock(...a),
    post: (...a: any[]) => postMock(...a),
    patch: (...a: any[]) => patchMock(...a),
  },
}));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", props) }));

import ProductReviews from "../../apps/user-ui/src/shared/modules/product/ProductReviews";

const review = () => ({
  id: "r1",
  rating: 4,
  reviews: "Lovely bowl, arrived well packed.",
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { name: "Test Buyer", avatar: { url: "/placeholder.png" } },
});

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProductReviews productId="p1" />
    </QueryClientProvider>,
  );
  await screen.findByText("Your Review");
};

// Only the picker's stars: the review's own row draws five more, and counting those would make the
// case pass for a reason that has nothing to do with the form.
const filledStars = () =>
  Array.from(document.querySelectorAll('[role="group"] svg')).filter(
    (svg) => svg.getAttribute("fill") === "#fbbf24",
  );

beforeEach(() => {
  existingReview = review();
  getMock.mockImplementation(async (url: string) => {
    if (url.includes("get-reviews")) return { data: { reviews: existingReview ? [existingReview] : [] } };
    return { data: { userReview: existingReview, reviewWindow: { open: true, closesAt: "2027-03-12T22:30:00.000Z" } } };
  });
  deleteMock.mockImplementation(async () => {
    // The delete succeeded: the buyer has no review any more, which is what the refetch sees.
    existingReview = null;
    return { data: {} };
  });
});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("leaves no rating behind when the edit form's Cancel is pressed", async () => {
  await renderPage();

  fireEvent.click(screen.getByText("Edit"));
  // The edit form opens on the review's own rating - that is the seed, not a default.
  expect(filledStars()).toHaveLength(4);

  fireEvent.click(screen.getByText("Cancel"));
  // Two Delete controls exist while the review is both "yours" and in the list; the first is the
  // one in the Your Review block, which is the buyer's own.
  fireEvent.click(screen.getAllByText("Delete")[0]);

  // The create form arrives in the same component, carrying whatever state the Cancel left.
  fireEvent.click(await screen.findByText("Write a Review"));

  await waitFor(() => expect(filledStars()).toHaveLength(0));
  const submit = screen.getByText("Submit Review") as HTMLButtonElement;
  expect(submit.disabled).toBe(true);

  // Text alone does not open it: there is still no rating, so nothing can be published.
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), { target: { value: "arrived chipped" } });
  expect(submit.disabled).toBe(true);
  expect(postMock).not.toHaveBeenCalled();
});
