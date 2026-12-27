/**
 * @jest-environment jsdom
 */
// The "Refunds still to send" pill is a sentence wearing a badge's classes. It names a figure and
// then one clause per reason a row could not be priced, so it is the one pill in that row that
// grows with the shop - and it carried the same `shrink-0 whitespace-nowrap` as the short badges
// beside it. Those two classes together mean "one line, never narrower", so at 1280 it ran past the
// content area and the card's `overflow-hidden` cut it mid-phrase, at "the provider has not
// confirmed": a sentence about a seller's own money that they cannot finish reading.
//
// jsdom has no layout, so this walks the DOM and reads the classes that decide the layout: the pill
// that holds the sentence must be allowed to shrink and to wrap, and the short pills around it must
// keep the one-line treatment that suits a number. A blanket removal of `whitespace-nowrap` would
// pass the first half and fail the second, which is why both are asserted.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import React from "react";
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

// Every reason the sentence can carry, at once: a priced total, a row nobody could price, and a
// refund the provider has not confirmed. That is the longest this line ever gets, and the shape
// the frame caught.
const payload = {
  data: {
    payments: [],
    pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
    summary: {
      totalRevenue: 0,
      totalPayments: 0,
      platformFeeTotal: 0,
      sellerEarnings: 0,
      atRiskTotal: 0,
      owedTotal: 123400,
      owedUnknownCount: 2,
      owedVerifyingCount: 3,
    },
  },
};

/** The pill that holds a given piece of text, by the name the page gives it. It used to be found by
 *  walking up from the text until an ancestor carried `rounded-` and `border`, which described the
 *  paint rather than the thing. Both pills the page names are searched, and the text decides. */
const pillOf = (needle: string): HTMLElement | null => {
  const pills = Array.from(
    document.querySelectorAll('[data-testid="owed-pill"], [data-testid="count-pill"]'),
  ) as HTMLElement[];
  return pills.find((pill) => (pill.textContent || "").includes(needle)) ?? null;
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the payments page's owed pill at a width it cannot fit", () => {
  it("lets the sentence shrink and wrap inside its pill", async () => {
    http.get.mockResolvedValue(payload);
    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain("whose refund the provider has not confirmed");
    });

    const pill = pillOf("whose refund the provider has not confirmed");
    expect(pill).not.toBeNull();
    // The two classes that made it unshrinkable and unwrappable. Either one back on this pill puts
    // the sentence past the card's edge again.
    expect(pill!.className).not.toContain("whitespace-nowrap");
    expect(pill!.className).not.toContain("shrink-0");
    // And it can give width back rather than pushing its neighbours out of the row.
    expect(String(pill!.className).split(/\s+/)).toContain("min-w-0");
  });

  it("keeps the one-line treatment on the pills that hold a number", async () => {
    http.get.mockResolvedValue(payload);
    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain("payments");
    });

    const count = pillOf("payments");
    expect(count).not.toBeNull();
    expect(String(count!.className).split(/\s+/)).toContain("whitespace-nowrap");
  });
});
