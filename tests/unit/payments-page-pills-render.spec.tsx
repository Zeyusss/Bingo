/**
 * @jest-environment jsdom
 */
// The seller's per-order money screen, driven.
//
// payments-page-risk-pills.spec.ts proved this page by reading its source: that the at-risk
// expression was `(summary?.atRiskTotal || 0) > 0 && (`, that the pill's sentence matched a
// pattern, that `const summary = data?.summary;` was there. A page that computed the right
// condition and drew nothing kept every one of those green, on the screen a seller uses to see
// money that is disputed and refunds they still have to send.
//
// What each case here protects is what a seller reads, so each one mounts the page with a payload
// and reads the sentence off it. The drives that red them are in the cut's body.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { formatEgp } from "@packages/utils/currency";
import {
  chargebackRevenueEffectLine,
  chargebackWalletTakenLine,
} from "@packages/utils/chargeback-close-copy";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const payment = {
  id: "p1",
  orderId: "o1",
  total: 400,
  status: "Paid",
  deliveryStatus: "Delivered",
  createdAt: "2026-12-01T10:00:00.000Z",
  user: { name: "Nour", email: "nour@example.com" },
};

const payload = (summary: Record<string, unknown> | undefined) => ({
  data: {
    payments: [payment],
    pagination: { total: 1, page: 1, limit: 10, totalPages: 1, hasNext: false, hasPrev: false },
    ...(summary === undefined ? {} : { summary }),
  },
});

const mount = async (summary: Record<string, unknown> | undefined) => {
  get.mockResolvedValue(payload(summary));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
  // The read has to have answered before anything about its figures is read.
  await waitFor(() => expect(get).toHaveBeenCalled());
};


afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const baseSummary = {
  totalRevenue: 40000,
  grossRevenue: 40000,
  refundsTotal: 0,
  totalPayments: 1,
  platformFeeTotal: 4000,
  sellerEarnings: 36000,
  unrecordedFeePayments: 0,
  releaseDelayDays: 2,
};

// Property: the release sentence names what the date actually depends on - the date the seller
// declared when they shipped, or the buyer's confirmation - and says plainly that an order with no
// declared date has none, rather than printing a platform wait.
// Drives: restoring a "days after the sale" clause reds the first arm; dropping the "no release date
// yet" clause reds the second, because a seller reading it would think the date was just missing.
it("names the declared date as what the release depends on, and says when there is none yet", async () => {
  await mount({ ...baseSummary, releaseDelayDays: 2 });

  const clause = await screen.findByText(/the date the seller declared when they shipped/);
  expect(clause.textContent).toMatch(/or from the buyer's confirmation/);
  expect(clause.textContent).toMatch(/no release date yet/);
  // The sale clock is gone, so no figure may be counted from it.
  expect(clause.textContent).not.toMatch(/days after the sale/);
  expect(clause.textContent).not.toMatch(/with no wait after the sale/);
});

// Property: the at-risk pill is on screen only when there is an amount at risk, and it names the
// thing that put it there - a chargeback - rather than a vague "at risk".
// Drives: draw the pill unconditionally reds the zero arm; drop "(open chargeback)" from the
// sentence reds the second.
it("shows the at-risk pill only above zero, and says it is a chargeback", async () => {
  await mount({ ...baseSummary, atRiskTotal: 0 });
  expect(screen.queryByText(/At risk:/)).toBeNull();
  cleanup();

  await mount({ ...baseSummary, atRiskTotal: 5000 });
  expect(
    await screen.findByText(`At risk: ${formatEgp(5000)} (open chargeback)`),
  ).toBeTruthy();
});

// Property: the refund pill appears on either fact - a priced total or a count of rows nobody
// priced - and says which of the two it is saying.
// Drives: show it only on the priced total reds the second arm (the one where it used to vanish,
// on the shape where the seller most needs to see something is waiting); dropping the "we could
// not price" clause reds the first.
it("shows the refund pill for a priced total, an unpriced count, or both", async () => {
  // Both: the figure, then the count of rows behind it that could not be priced.
  await mount({ ...baseSummary, owedTotal: 12000, owedUnknownCount: 2, owedVerifyingCount: 0 });
  expect(
    await screen.findByText(
      `Refunds still to send: ${formatEgp(12000)} (back to buyers) - 2 orders we could not price`,
    ),
  ).toBeTruthy();
  cleanup();

  // Nothing priced, three waiting: no figure is invented, and the pill still says something true.
  await mount({ ...baseSummary, owedTotal: 0, owedUnknownCount: 3, owedVerifyingCount: 0 });
  expect(
    await screen.findByText("Refunds still to send: none we can price - 3 orders we could not price"),
  ).toBeTruthy();
  cleanup();

  // A refund the provider has not confirmed is neither a figure to send nor a row missing a price.
  await mount({ ...baseSummary, owedTotal: 0, owedUnknownCount: 0, owedVerifyingCount: 1 });
  expect(
    await screen.findByText(
      "Refunds still to send: none we can price - 1 order whose refund the provider has not confirmed",
    ),
  ).toBeTruthy();
  // The word this pill must never carry: money the platform is holding for the seller.
  expect(screen.queryByText(/Owed, not sent/)).toBeNull();
});

// Property: a read that did not answer prints no figure at all, and says the state of the request
// instead. The defect this replaced was `data?.summary || { ...zeros }`, which rendered an outage
// as a shop that had earned nothing.
// Drive: restore that default and the platform-fee badge prints 0.00 EGP on a payload with no
// summary, so the assertion that no zero appears reds.
it("prints the state of the request where a figure would be, and no zero", async () => {
  await mount(undefined);
  // The badge is on screen, so the absence below is about the figure and not about the card.
  const fees = await screen.findByText(/Platform fees:/);
  expect(fees.textContent).toMatch(/could not be read|not read yet|reading/);
  expect(screen.queryByText(/0\.00 EGP/)).toBeNull();
  cleanup();

  // A summary that arrived prints the figure the server sent, through the shared formatter.
  await mount(baseSummary);
  expect(
    await screen.findByText(`Platform fees: ${formatEgp(baseSummary.platformFeeTotal)}`),
  ).toBeTruthy();
});

// Property: the pill that says rows were left out names what they are worth, not only how many
// there are. The earnings figure counts only the rows whose fee was recorded, so a count with no
// money beside it leaves a seller unable to tell a rounding gap from a month of missing orders.
// Drive: drop the figure from the sentence and this reds; the count alone is what the pill used to
// say.
it("names the money the left-out rows are worth, beside the count", async () => {
  await mount({ ...baseSummary, unrecordedFeePayments: 2, unrecordedFeeTotal: 125000 });
  expect(
    await screen.findByText(`${formatEgp(125000)} of order value across 2 orders left out: no recorded fee`),
  ).toBeTruthy();
  cleanup();

  // One order reads "1 order", and the figure is still the order's own value.
  await mount({ ...baseSummary, unrecordedFeePayments: 1, unrecordedFeeTotal: 2500 });
  expect(
    await screen.findByText(`${formatEgp(2500)} of order value across 1 order left out: no recorded fee`),
  ).toBeTruthy();
});

// Property: the figure in that pill is attributed to something, so it cannot be read as money the
// seller did not receive. Beside an earnings total, "1,250.00 EGP ... left out" reads as a sum the
// seller lost; their share is exactly what is unknown, because the fee is what nobody recorded.
// Drive: drop "of order value" from the sentence and this reds - which is the misreading the
// pinned-string case above would have accepted just as happily.
it("says what the left-out figure is the value of, rather than leaving it to be read as the seller's money", async () => {
  await mount({ ...baseSummary, unrecordedFeePayments: 2, unrecordedFeeTotal: 125000 });
  const pill = await screen.findByText(/left out: no recorded fee/);
  // What the figure is: the order value of those rows.
  expect(pill.textContent).toMatch(/\d.* of order value across 2 orders left out: no recorded fee/);
  // And what it is not: a statement about what the seller earned or is owed.
  expect(pill.textContent).not.toMatch(/you (earned|are owed)|your share|you did not get/i);
});

// Property: the two chargeback figures on this page are two facts with two names - what chargebacks
// took out of the wallet, from the wallet payload, and the revenue effect summed over the orders the
// filter matched. They sat under one name ("Chargeback losses") with the wallet's own figure absent,
// so a seller read 306.00 beside a wallet stating 3,860.38 and had no way to tell which was theirs.
// Drives: label the pill as the wallet's figure reds the first case; print nothing for a wallet that
// could not be read reds the second, because silence reads as "nothing was taken".
const mountWithWallet = async (
  summary: Record<string, unknown> | undefined,
  wallet: Record<string, unknown> | null,
) => {
  get.mockImplementation(async (url: string) => {
    if (String(url).includes("/seller/wallet")) {
      if (wallet === null) throw Object.assign(new Error("wallet read failed"), { response: { status: 500 } });
      return { data: { wallet } };
    }
    return payload(summary);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
  await waitFor(() => expect(get).toHaveBeenCalled());
};

it("names the wallet's chargeback figure beside the revenue effect, one name each", async () => {
  await mountWithWallet({ ...baseSummary, lossesTotal: 306 }, { availableMinor: 280000, heldMinor: 0, chargedBackMinor: 386038 });

  expect(await screen.findByText(chargebackRevenueEffectLine(306))).toBeTruthy();
  expect(await screen.findByText(chargebackWalletTakenLine(386038))).toBeTruthy();
});

it("prints the wallet's chargeback figure as a state when the wallet could not be read", async () => {
  await mountWithWallet({ ...baseSummary, lossesTotal: 306 }, null);

  const pill = await screen.findByTestId("chargeback-wallet-pill");
  // The word itself, not the absence of a zero. The defect this replaces: the pill took its fallback
  // word from the payments summary's read state, so with the summary settled and the wallet failed it
  // read "reading" while the balance badge beside it said the wallet could not be read. Asserting only
  // that the text is not a zero left that green. This pins the wallet's own word, and a refactor that
  // swaps the source reds it.
  expect(pill.textContent).toBe("Taken from your wallet by chargebacks: could not be read just now");
  // And the badge on the same page says the same thing about the same read.
  expect(screen.getByText("Available to withdraw: could not be read just now")).toBeTruthy();
});
