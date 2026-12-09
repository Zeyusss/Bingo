/**
 * @jest-environment jsdom
 */
// Row 1220: the card a seller reads as "waiting on us" shows the two waits it is.
//
// Before this, the card carried one figure - the sum over COUNTED_TOWARD_CAPS, pending and
// approved together - under the caption "Requests we have not decided yet". An admin approves
// a request and has not paid it yet, and the seller is told the decision has not been made.
// The page now prints what the endpoint splits, and this renders it: the pending money is the
// figure under "To decide", the approved money is the figure under "To pay", and the two are
// never added back into one number a caption can lie about.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (wallet: Record<string, any>) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: true,
            availableMinor: 0,
            owedMinor: 0,
            heldMinor: 0,
            refundReservedMinor: 0,
            ...wallet,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [] } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

// The row a caption belongs to, so the case can say which figure sits under which words
// instead of only that both numbers are somewhere on the page.
const rowOf = (label: RegExp) => screen.getByText(label).parentElement as HTMLElement;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows the decided-but-unpaid money under 'to pay', not under 'not decided yet'", async () => {
  serve({
    availableMinor: 350_000,
    pendingRequestMinor: 150_000,
    awaitingDecisionMinor: 100_000,
    awaitingPaymentMinor: 50_000,
  });

  renderPage();

  // Wait for the figures rather than the labels: the labels render while the query is still in
  // flight, and the card shows a dash until it answers.
  await waitFor(() => expect(screen.getByText(/1,000\.00 EGP/)).toBeTruthy());

  const decide = rowOf(/Requests we have not decided yet/);
  const pay = rowOf(/Requests we approved/);

  // The pending request is the only thing under the words that say a decision is outstanding.
  expect(decide.textContent).toContain("1,000.00");
  expect(decide.textContent).not.toContain("500.00");
  // The approved one is under the words that say we decided and have not paid.
  expect(pay.textContent).toContain("500.00");
  expect(pay.textContent).not.toContain("1,000.00");
  // And the two are never added back into the single figure the old caption described.
  expect(screen.queryByText(/1,500\.00/)).toBeNull();
});

it("still says a decision is outstanding when the money is genuinely pending", async () => {
  serve({
    availableMinor: 0,
    pendingRequestMinor: 100_000,
    awaitingDecisionMinor: 100_000,
    awaitingPaymentMinor: 0,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/1,000\.00 EGP/)).toBeTruthy());

  const decide = rowOf(/Requests we have not decided yet/);
  expect(decide.textContent).toContain("1,000.00");
  // Nothing is waiting to be paid, so that block is not printed at all: a zero under "Requests
  // we approved" would assert approved requests on an account that has none.
  expect(screen.queryByText(/Requests we approved/)).toBeNull();
  expect(screen.queryByText("To pay")).toBeNull();
});

it("shows an approved request as waiting to be paid even with nothing pending", async () => {
  serve({
    availableMinor: 0,
    pendingRequestMinor: 50_000,
    awaitingDecisionMinor: 0,
    awaitingPaymentMinor: 50_000,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/500\.00 EGP/)).toBeTruthy());

  // The caption that used to sit over this money said no decision had been made. Nothing on
  // the card says that about an approved request now, and nothing is printed for the empty wait.
  expect(screen.queryByText(/Requests we have not decided yet/)).toBeNull();
  const pay = rowOf(/Requests we approved/);
  expect(pay.textContent).toContain("500.00");
});

it("does not stretch the row, so the primary figure is not stranded in a taller box", async () => {
  serve({
    availableMinor: 600_00,
    pendingRequestMinor: 150_000,
    awaitingDecisionMinor: 100_000,
    awaitingPaymentMinor: 50_000,
  });

  const { container } = renderPage();

  await waitFor(() => expect(screen.getByText("To decide")).toBeTruthy());
  // The wait card is taller than the available card now that it carries two labelled figures.
  // A stretched row left the primary figure at the top of a box with 165px of nothing under it
  // at 1280 and 181px at 1024 (row 1220); items-start is what keeps each card its own height.
  const row = container.querySelector(".grid") as HTMLElement;
  expect(row.className).toContain("items-start");
});

it("says nothing is waiting rather than printing two zeroes over two captions", async () => {
  serve({
    availableMinor: 0,
    pendingRequestMinor: 0,
    awaitingDecisionMinor: 0,
    awaitingPaymentMinor: 0,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/Nothing of yours is waiting on us/)).toBeTruthy());
  expect(screen.queryByText("To decide")).toBeNull();
  expect(screen.queryByText("To pay")).toBeNull();
  expect(screen.queryByText(/Requests we approved/)).toBeNull();
  expect(screen.queryByText(/Requests we have not decided yet/)).toBeNull();
});
