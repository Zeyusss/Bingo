/**
 * @jest-environment jsdom
 */
// The buyer who can still write is told until when.
//
// The endpoint sends `closesAt` for an open window and the component computes `reviewClosesOn`, and
// it printed that day in two places - the closed branch ("...can be written until {day}. That window
// has closed...") and on an existing review ("You can change this review until {day}."). The open,
// not-yet-written branch printed only the button, so the one state where the date can change a
// decision was the only one that omitted it: a buyer met the deadline after writing, or after it had
// passed.
//
// The expected day is built with `reviewWindowDay`, the same function the page uses, so this asserts
// that the sentence names the day the window closes rather than pinning a formatted string.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { reviewWindowDay } from "@packages/utils/review-window";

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

const CLOSES_AT = "2026-12-30T21:30:00.000Z";

const renderPage = async () => {
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("get-user-review")) {
      return { data: { userReview: null, reviewWindow: { open: true, closesAt: CLOSES_AT } } };
    }
    return { data: { reviews: [] } };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ProductReviews productId="p1" />
    </QueryClientProvider>,
  );
};

afterEach(cleanup);

it("tells the buyer the day the window closes before they write", async () => {
  await renderPage();
  const day = reviewWindowDay(new Date(CLOSES_AT));
  await waitFor(() =>
    expect(
      screen.getByText(`A review of this order can be written until ${day}.`),
    ).toBeTruthy(),
  );
  // And the control it belongs to is still there: this is the open state, not the closed one.
  expect(screen.getByText("Write a Review")).toBeTruthy();
});
