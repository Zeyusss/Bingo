/**
 * @jest-environment jsdom
 */
// The Payments page must not show one figure a seller can read as money they can withdraw.
//
// The page's headline was "Your earnings": a true sum of what the paid orders in the filter
// earned, and not what the seller can be paid. The wallet credits an order when it is
// delivered and releases it after the shop's delay, so a shop that had earned 2,700.00 and
// could withdraw nothing read 2,700.00 as its balance and then found the withdrawal form
// offering 0.00. Both figures are on the page now, each labelled, and the withdrawable one is
// the wallet's own answer, read from the endpoint the withdrawals page reads.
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

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const paymentsBody = (earnings: number, releaseDelayDays?: number | null) => ({
  payments: [],
  pagination: { page: 1, limit: 10, total: 0, totalPages: 1, hasNext: false, hasPrev: false },
  summary: {
    totalRevenue: earnings,
    grossRevenue: earnings,
    refundsTotal: 0,
    totalPayments: 3,
    platformFeeTotal: 300,
    sellerEarnings: earnings,
    earningsAfterLossesTotal: earnings,
    lossesDeductedTotal: 0,
    lossesExceedingEarningTotal: 0,
    unrecordedFeePayments: 0,
    ...(releaseDelayDays === undefined ? {} : { releaseDelayDays }),
  },
});

const walletBody = (availableMinor: number) => ({
  wallet: { availableMinor, pendingReleaseMinor: 120000, withdrawalsOpen: true },
  statement: [],
});

const serve = (options: { earnings: number; availableMinor?: number; walletFails?: boolean; releaseDelayDays?: number | null }) => {
  http.get.mockImplementation((url: string) => {
    if (String(url).includes("/seller/wallet")) {
      return options.walletFails
        ? Promise.reject(new Error("the wallet could not be read"))
        : Promise.resolve({ data: walletBody(options.availableMinor ?? 0) });
    }
    return Promise.resolve({ data: paymentsBody(options.earnings, options.releaseDelayDays) });
  });
};

const awaitPaymentsLoaded = async (earnings = "2,700.00") => {
  await waitFor(() => {
    expect(document.body.textContent || "").toContain(`Your earnings: ${earnings}`);
  });
};

describe("the figure a seller can withdraw, beside the figure they earned", () => {
  it("prints the wallet's available balance and the payments' earnings, each with its own label", async () => {
    serve({ earnings: 2700, availableMinor: 150000 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: 1,500.00 EGP");
      expect(text).toContain("Your earnings: 2,700.00 EGP");
      // The withdrawable figure leads. A page that printed both and put the payment-derived one
      // first would pass every text assertion above and still leave the larger number as the
      // thing a seller reads first, which is the defect this is about.
      expect(text.indexOf("Available to withdraw")).toBeLessThan(text.indexOf("Your earnings"));
    });
  });

  it("reads zero as zero when the wallet holds nothing for orders this page has earned on", async () => {
    // The defect in one screen: 2,700.00 earned, nothing released, and the larger number was
    // the only one printed. A page that printed the earnings figure in this badge, or fell back
    // to it when the wallet held nothing, would pass a screen where both figures happen to be
    // equal and fail here.
    serve({ earnings: 2700, availableMinor: 0 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: 0.00 EGP");
      expect(text).toContain("Your earnings: 2,700.00 EGP");
    });
  });

  it("says the balance could not be read rather than printing zero for it", async () => {
    serve({ earnings: 2700, walletFails: true });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: could not be read just now");
      expect(text).not.toContain("Available to withdraw: 0.00 EGP");
    });
  });

  it("does not turn a payload with no figure into a balance of zero", async () => {
    // `Number(null)` is 0 and finite, so a guard built on Number() alone takes the figure arm and
    // prints "0.00 EGP" for a read that never answered the question. The route sends a number
    // today; the sentence has to be true when it does not.
    http.get.mockImplementation((url: string) =>
      String(url).includes("/seller/wallet")
        ? Promise.resolve({ data: { wallet: { availableMinor: null }, statement: [] } })
        : Promise.resolve({ data: paymentsBody(2700) }),
    );

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("Available to withdraw: could not be read just now");
      expect(text).not.toContain("Available to withdraw: 0.00 EGP");
    });
  });

  it("names the shop's own wait, not a platform default", async () => {
    // The ledger holds a shop's money for the wait the ladder decided (or the admin's own override),
    // so a sentence naming 14 for a shop on 9 describes someone else's term on the page that answers
    // "when can I withdraw this". This case fails on a hardcoded default.
    serve({ earnings: 2700, availableMinor: 150000, releaseDelayDays: 9 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("releases it as soon as the buyer confirms receipt, or 9 days after the sale");
      expect(text).not.toContain("releases it as soon as the buyer confirms receipt, or 14 days after the sale");
    });
  });

  it("says a zero-day wait as no wait, rather than as 0 days after the sale", async () => {
    serve({ earnings: 2700, availableMinor: 150000, releaseDelayDays: 0 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("releases it as soon as the buyer confirms receipt, or with no wait after the sale");
      expect(text).not.toContain("0 days after the sale");
    });
  });

  it("reads a one-day hold as a day, not as 1 days", async () => {
    serve({ earnings: 2700, availableMinor: 150000, releaseDelayDays: 1 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("releases it as soon as the buyer confirms receipt, or a day after the sale");
      expect(text).not.toContain("1 days after the sale");
    });
  });

  it("treats a null delay as no answer rather than as a zero-day wait", async () => {
    // Number(null) is 0 and finite, so a guard built on Number() alone promises a shop on a longer
    // wait that its money is released with no wait at all. Null is a response with no answer in it.
    serve({ earnings: 2700, availableMinor: 150000, releaseDelayDays: null });

    renderPage();
    // The default sentence renders before the response arrives, so the case has to wait for the
    // payload before it can say anything about what the payload did.
    await awaitPaymentsLoaded();

    const text = document.body.textContent || "";
    expect(text).toContain("releases it as soon as the buyer confirms receipt, or 14 days after the sale");
    expect(text).not.toContain("no wait after the sale");
  });

  it("falls back to the new rung's wait when the response carries no delay at all", async () => {
    serve({ earnings: 2700, availableMinor: 150000 });

    renderPage();
    await awaitPaymentsLoaded();

    // The slow rung is the direction to be wrong in: a page with no answer must not promise the fast
    // one, which is what the old seven-day default did.
    expect(document.body.textContent || "").toContain("releases it as soon as the buyer confirms receipt, or 14 days after the sale");
  });

  it("lets the pill wrap at a phone width instead of clipping its own sentence", async () => {
    // Measured on a 390px render of the shipped page: the pill was 428px wide at x=24, right edge
    // 452, page scrollWidth still 390 - so "could not be read just now" was cut mid-word with
    // nothing to scroll. jsdom has no layout engine, so this pins the two properties that produced
    // the clip: the pill may no longer refuse to shrink or refuse to wrap, and the whole sentence
    // is in the DOM for the phone to wrap onto a second line.
    serve({ earnings: 2700, walletFails: true });

    renderPage();

    await waitFor(() => {
      expect(document.body.textContent || "").toContain("Available to withdraw: could not be read just now");
    });

    const pill = Array.from(document.querySelectorAll("div")).find((element) =>
      (element.textContent || "").startsWith("Available to withdraw"),
    ) as HTMLElement;
    expect(pill).toBeTruthy();
    expect(String(pill.className).split(/\s+/)).toContain("min-w-0");
    expect(String(pill.className).split(/\s+/)).toContain("max-w-full");
    expect(pill.className).not.toContain("whitespace-nowrap");
    expect(pill.className).not.toContain("shrink-0");
  });

  it("names the release rule and says the balance ignores the filters", async () => {
    serve({ earnings: 2700, availableMinor: 150000 });

    renderPage();

    await waitFor(() => {
      const text = document.body.textContent || "";
      expect(text).toContain("releases it as soon as the buyer confirms receipt, or 14 days after the sale");
      expect(text).toContain("the filters below do not change it");
    });
  });
});
