/**
 * @jest-environment jsdom
 */
// Row 271, the copy half: with no abandoned carts in the list the card told the
// seller "great news!" and "All your customers are completing their purchases".
// That is a claim about customers' behaviour drawn from an empty analytics list,
// and it is the same claim the broken read produced at 100% conversion. What the
// endpoint can support is the absence of abandoned carts on record, so that is
// what the card says now.
const state: { current: any } = { current: null };

jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useSellerAbandonmentAnalytics: () => state.current,
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import AbandonmentAnalytics from "../../apps/seller-ui/src/shared/components/dashboard/AbandonmentAnalytics";

const text = () => document.body.textContent ?? "";

beforeEach(() => {
  state.current = {
    data: {
      success: true,
      shopId: "shop-1",
      totalRevenueEarned: 0,
      totalRevenueLost: 0,
      overallConversionRate: 0,
      products: [],
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  };
});

afterEach(cleanup);

describe("AbandonmentAnalytics empty state", () => {
  it("does not tell the seller their customers are completing their purchases", () => {
    render(<AbandonmentAnalytics />);

    expect(text()).toContain("No abandoned carts");
    expect(text()).not.toContain("All your customers are completing their purchases");
    expect(text()).not.toContain("great news");
  });

  it("still renders the card heading and the empty state", () => {
    render(<AbandonmentAnalytics />);

    expect(text()).toContain("Cart Abandonment Insights");
    expect(text()).toContain("No abandoned carts");
  });
});
