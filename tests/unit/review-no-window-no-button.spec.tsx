/**
 * @jest-environment jsdom
 */
// A buyer with no window is offered no button.
//
// The endpoint answers `open: null` when this buyer has no delivered order of the product at all,
// and its own comment says that is a different answer from a closed window. The page gated only on
// `open === false`, so null fell through to "Write a Review": the buyer filled the form and the
// server refused with "You can review a product once its order has been delivered." The page's own
// comment says the closed branch exists so it does not offer a button whose only outcome is a
// refusal; this is that dead end one state over.
//
// The assertion is the absence of the CONTROL, not the absence of a sentence. A case that looks for
// a missing sentence passes on a page that still offers the click - which is the defect.
//
// The second case is the other direction: the closed state must still say its sentence, so a gate
// that hides everything is not a fix.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { reviewNeedsADeliveredOrder, reviewWindowDay } from "@packages/utils/review-window";

const getMock = jest.fn();

jest.mock("apps/user-ui/src/hooks/useUser", () => ({
  __esModule: true,
  default: () => ({ user: { id: "64b7f0f0f0f0f0f0f0f0f0f1", name: "Test Buyer" } }),
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: jest.fn(async () => ({ data: {} })),
    patch: jest.fn(async () => ({ data: {} })),
    delete: jest.fn(async () => ({ data: {} })),
  },
}));
jest.mock("next/image", () => ({ __esModule: true, default: (props: any) => React.createElement("img", props) }));

import ProductReviews from "../../apps/user-ui/src/shared/modules/product/ProductReviews";

const CLOSED_AT = "2026-12-01T21:30:00.000Z";

const renderWith = async (reviewWindow: any) => {
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("get-user-review")) {
      return { data: { userReview: null, reviewWindow } };
    }
    return { data: { reviews: [] } };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProductReviews productId="p1" />
    </QueryClientProvider>,
  );
  // The user-review read has to have answered before "no button" means anything: an empty page
  // during the first fetch would pass the absence assertion for the wrong reason.
  await waitFor(() =>
    expect(getMock.mock.calls.some((call: any[]) => String(call[0]).includes("get-user-review"))).toBe(true),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => getMock.mockClear());
afterEach(cleanup);

it("offers no review button to a buyer with no delivered order, and says why in the server's words", async () => {
  await renderWith({ open: null, closesAt: null });
  expect(screen.queryByText("Write a Review")).toBeNull();
  expect(screen.queryByText("Submit Review")).toBeNull();
  // The sentence is the refusal the server would have answered with, read from the module that holds
  // the review window's other sentences - one copy, so the page cannot promise a buyer something the
  // refusal then contradicts.
  expect(screen.getByText(reviewNeedsADeliveredOrder)).toBeTruthy();
  expect(reviewNeedsADeliveredOrder).toBe("You can review a product once its order has been delivered.");
});

it("still tells a buyer whose window closed the day it closed", async () => {
  await renderWith({ open: false, closesAt: CLOSED_AT });
  const day = reviewWindowDay(new Date(CLOSED_AT));
  expect(
    screen.getByText(
      `A review of this order can be written until ${day}. That window has closed, so a review can no longer be written here.`,
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Write a Review")).toBeNull();
});

it("says nothing about a delivered order until the read that answers it has answered", async () => {
  // The state the reviewer drove: the user-review read never answers. `reviewWindow` is null both
  // while that read is in flight and after it answers "no window", so a block gated on the window
  // alone tells every buyer without a review that their order has not been delivered - and a buyer
  // who can actually review watches the sentence disappear when the payload lands.
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("get-user-review")) return new Promise(() => {});
    return Promise.resolve({ data: { reviews: [] } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProductReviews productId="p1" />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(getMock.mock.calls.some((call: any[]) => String(call[0]).includes("get-user-review"))).toBe(true),
  );
  // Asked, and not yet answered: the page does not know which buyer it has, so it says nothing.
  expect(screen.queryByText(reviewNeedsADeliveredOrder)).toBeNull();
});
