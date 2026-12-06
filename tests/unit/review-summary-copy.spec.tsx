/**
 * @jest-environment jsdom
 */
// The sentence beside a product's stars.
//
// The stars are the average over verified purchases (a review written on a
// delivered order that still stands); the list under them shows every public
// review, including ones whose order was later refunded. Before this, one
// number served both: it was the length of the first page of reviews, so a page
// could say "(3 customer reviews)" under a 5.0 that one review earned.
//
// The fix names both numbers rather than picking one, so these tests read the
// sentence a buyer reads, and the render test proves the component prints it.
import React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { reviewSummary } from "../../apps/user-ui/src/shared/utils/review-summary";
import ReviewSummary from "../../apps/user-ui/src/shared/components/review-summary";

afterEach(cleanup);

describe("the copy", () => {
  it("names what the rating measures, then the total", () => {
    expect(reviewSummary(5, 1, 3)).toEqual({
      ratingLine: "5.0 from 1 verified purchase",
      totalLine: "3 reviews in total",
    });
  });

  it("pluralises both numbers on their own", () => {
    expect(reviewSummary(4.25, 2, 2)).toEqual({
      ratingLine: "4.3 from 2 verified purchases",
      totalLine: "2 reviews in total",
    });
  });

  it("claims no rating when nothing is verified", () => {
    expect(reviewSummary(0, 0, 3)).toEqual({
      ratingLine: "No verified purchases yet",
      totalLine: "3 reviews in total",
    });
  });

  it("says so when there are no reviews at all", () => {
    expect(reviewSummary(0, 0, 0)).toEqual({ ratingLine: "", totalLine: "No reviews yet" });
  });

  it("keeps the rating inside the scale it is shown on", () => {
    expect(reviewSummary(9, 4, 4).ratingLine).toBe("5.0 from 4 verified purchases");
    expect(reviewSummary(-1, 4, 4).ratingLine).toBe("0.0 from 4 verified purchases");
    expect(reviewSummary(undefined, 4, 4).ratingLine).toBe("0.0 from 4 verified purchases");
  });
});

describe("the component", () => {
  // The whole line as one string: a buyer reads a sentence, not two nodes, so
  // the assertion is on the rendered text rather than on either half.
  it("renders the whole sentence, with the total as the link", () => {
    const { container } = render(<ReviewSummary rating={5} verifiedCount={1} totalCount={3} />);
    expect(container.textContent).toBe("5.0 from 1 verified purchase, 3 reviews in total");
    expect(screen.getByRole("link", { name: "3 reviews in total" }).getAttribute("href")).toBe("#shop-reviews");
  });

  it("renders only the total when nothing is verified", () => {
    const { container } = render(<ReviewSummary rating={0} verifiedCount={0} totalCount={3} />);
    expect(container.textContent).toBe("No verified purchases yet, 3 reviews in total");
  });

  it("renders no rating sentence when there are no reviews", () => {
    const { container } = render(<ReviewSummary rating={0} verifiedCount={0} totalCount={0} />);
    expect(container.textContent).toBe("No reviews yet");
    expect(screen.queryByText(/verified purchase/)).toBeNull();
  });
});
