/**
 * @jest-environment jsdom
 */
// The review form published a rating the buyer never chose.
//
// `reviewRating` started at 5 and the submit button gated on the text alone, so a buyer who typed
// "arrived chipped" and pressed submit posted `{"rating":5,"reviews":"arrived chipped"}` with no
// star ever clicked. On a marketplace that is worse than a missing sentence: every rating on the
// product becomes worth nothing, because a buyer who never rated anything still publishes five
// stars.
//
// The server does not fill the gap either - `createProductReview` parses the field and refuses a
// rating that is not 1..5 - so the client's default was the only thing producing the number.
import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const postMock = jest.fn(async (..._args: any[]) => ({ data: {} }));
const patchMock = jest.fn(async (..._args: any[]) => ({ data: {} }));
const useUserMock = jest.fn();
const mutateCalls: Array<() => Promise<void>> = [];

jest.mock("@tanstack/react-query", () => ({
  useQuery: (options: any) => {
    if (options.queryKey[0] === "product-reviews") return { data: [], isLoading: false };
    return {
      data: { userReview: null, reviewWindow: { open: true, closesAt: "2027-03-12T22:30:00.000Z" } },
      isLoading: false,
    };
  },
  useMutation: (options: any) => ({
    mutate: () => {
      mutateCalls.push(options.mutationFn);
    },
    isPending: false,
  }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => useUserMock() }));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: {} })), post: (...a: any[]) => postMock(...a), patch: (...a: any[]) => patchMock(...a) },
}));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", props) }));

import ProductReviews from "../../apps/user-ui/src/shared/modules/product/ProductReviews";

const openForm = () => {
  useUserMock.mockReturnValue({ user: { id: "64b7f0f0f0f0f0f0f0f0f0f1", name: "Test Buyer" } });
  render(<ProductReviews productId="p1" />);
  fireEvent.click(screen.getByText("Write a Review"));
};

const submitButton = () => screen.getByText("Submit Review") as HTMLButtonElement;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
  mutateCalls.length = 0;
});

it("starts with no star chosen, so nothing is filled", () => {
  openForm();
  const stars = Array.from(document.querySelectorAll("svg")).filter(
    (svg) => svg.getAttribute("fill") !== null,
  );
  // Every star in the form is unfilled until the buyer picks one.
  expect(stars.every((svg) => svg.getAttribute("fill") === "#e5e7eb")).toBe(true);
});

it("submits nothing at all from an untouched form", async () => {
  openForm();
  expect(submitButton().disabled).toBe(true);
  fireEvent.click(submitButton());
  // The guard is on the mutation too, not only on the button: no call is made either way.
  for (const call of mutateCalls) await call();
  expect(postMock).not.toHaveBeenCalled();
});

it("carries no rating across a cancel when a star WAS chosen", () => {
  // The cancel case above never picks a star, so the state it checks is already null and the reset
  // has nothing to do - it catches "reset to 5" but not "no reset at all". This is the sequence
  // where the reset changes an outcome: choose a star, cancel, reopen, and the form must come back
  // with nothing chosen rather than the rating the buyer abandoned.
  openForm();
  const starButtons = Array.from(document.querySelectorAll("button")).filter((b) => b.querySelector("svg"));
  fireEvent.click(starButtons[2]);
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), {
    target: { value: "chosen, then cancelled" },
  });
  expect(submitButton().disabled).toBe(false);

  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getByText("Write a Review"));

  const filled = Array.from(document.querySelectorAll("svg")).filter(
    (svg) => svg.getAttribute("fill") === "#fbbf24",
  );
  expect(filled).toHaveLength(0);
  expect(submitButton().disabled).toBe(true);
});

it("stays disabled with text but no rating", () => {
  openForm();
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), {
    target: { value: "arrived chipped" },
  });
  expect(submitButton().disabled).toBe(true);
});

it("stays disabled with a rating but no text", () => {
  openForm();
  fireEvent.click(document.querySelectorAll("button")[1]); // the first star
  expect(submitButton().disabled).toBe(true);
});

it("enables on both, and sends the rating the buyer chose", async () => {
  openForm();
  // Four stars: the fourth button in the form's row after the "Write a Review" control is gone.
  const starButtons = Array.from(document.querySelectorAll("button")).filter((b) =>
    b.querySelector("svg"),
  );
  fireEvent.click(starButtons[3]);
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), {
    target: { value: "arrived chipped" },
  });
  expect(submitButton().disabled).toBe(false);
  fireEvent.click(submitButton());
  await waitFor(() => expect(mutateCalls).toHaveLength(1));
  await mutateCalls[0]();
  expect(postMock).toHaveBeenCalledTimes(1);
  const [, body] = postMock.mock.calls[0];
  expect(body).toEqual({ productId: "p1", rating: 4, reviews: "arrived chipped" });
});

// Property: cancelling and coming back does not carry a rating with it. Cancel is the button a
// buyer presses when they change their mind, so open-cancel-reopen-type is the ordinary use of the
// form, not an edge - and the two Cancel handlers reset the text but used to reset the rating to
// five, which is a chosen star the buyer never chose.
// Drive: restore `setReviewRating(5)` in either Cancel handler and this reds.
it("carries no rating across a cancel and a reopen", async () => {
  openForm();
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), {
    target: { value: "arrived chipped" },
  });
  fireEvent.click(screen.getByText("Cancel"));

  // Reopen the form: the buyer reconsidered.
  fireEvent.click(screen.getByText("Write a Review"));
  fireEvent.change(screen.getByPlaceholderText("Write your review..."), {
    target: { value: "arrived chipped" },
  });

  // No star was picked in either visit, so nothing may be publishable.
  expect(submitButton().disabled).toBe(true);
  const filled = Array.from(document.querySelectorAll("svg")).filter(
    (svg) => svg.getAttribute("fill") === "#fbbf24",
  );
  expect(filled).toHaveLength(0);

  fireEvent.click(submitButton());
  for (const call of mutateCalls) await call();
  expect(postMock).not.toHaveBeenCalled();
});
