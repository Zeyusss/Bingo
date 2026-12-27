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

// This case replaces one the money reviewer signed: "does not stretch the row, so the primary
// figure is not stranded in a taller box". That assertion checked items-start on the outer .grid
// of a two-card row, and the row no longer exists, so this names what carries the same intent
// instead of tidying it away: the figure and both waits in one card, no .mt-6.grid left in the
// page, the rule that separates them, and the waits one column by default with two from 360px.
// Four mutations each red this case once - the two-card row put back, the 360px breakpoint
// dropped, one column everywhere, and the rule removed - which is what makes the replacement
// worth more than the assertion it replaces.
it("keeps the figure and the waits in one card, with the two waits in two columns", async () => {
  serve({
    availableMinor: 600_00,
    pendingRequestMinor: 150_000,
    awaitingDecisionMinor: 100_000,
    awaitingPaymentMinor: 50_000,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText("To decide")).toBeTruthy());
  // Both waits are above zero in this fixture - 1,000.00 to decide and 500.00 to pay - so the card
  // renders its populated shape and this case cannot pass while the empty-state sentence is on the
  // screen instead: the waitFor above would time out on "To decide". The assertion is here so a
  // fixture that drifted to zeros fails on the thing it was hiding, not only on the timeout.
  expect(screen.queryByText(/Nothing of yours is waiting on us/)).toBeNull();
  // One card carries both: the available figure at the top, the two waits inline beneath it.
  // A figure in a box of its own is what left 165px of nothing under it at 1280 and 181px at
  // 1024, and what made the strip a 459x106 card beside a 221x256 one at 1024 (row 1220).
  const card = screen.getByTestId("balance-card");
  expect(card).not.toBeNull();
  expect(card.contains(screen.getByText("To decide"))).toBe(true);
  expect(card.contains(screen.getByText("To pay"))).toBe(true);
  // The two-card strip is gone, not merely un-stretched: there is one balance card on the page and
  // both waits are inside it. The old line asserted that no element carried a grid class, which a
  // renamed class satisfies while the second card comes back.
  expect(screen.getAllByTestId("balance-card")).toHaveLength(1);
  // Two columns from 360 up, one below it: at 320 two columns leave 107px each and the figure
  // breaks as "400.00" then "EGP" on its own line, which reads as unfinished on a money page.
  // This asserts the class contract only; that the 360px query is really generated is checked in
  // the compiled CSS, and that the two widths lay out this way is checked in a real build.
  const waits = screen.getByText("To decide").closest("dl") as HTMLElement;
  expect(String(waits.className).split(/\s+/)).toContain("grid-cols-1");
  expect(String(waits.className).split(/\s+/)).toContain("min-[360px]:grid-cols-2");
  // The rule is the shape, not decoration: it separates what is yours from what is ours inside
  // one card.
  // The token: border-transparent and border-t-2 both start with border-t and neither
  // is a top border.
  expect((waits.parentElement as HTMLElement).className.split(/\s+/)).toContain("border-t");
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
