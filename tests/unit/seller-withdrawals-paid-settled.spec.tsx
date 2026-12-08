/**
 * @jest-environment jsdom
 */
// A payout that arrived short still read as the full amount on the seller's own screen. The
// pay path debits only what the rail paid, so the difference stays in the wallet - and the
// ledger line on the same page says so. A seller reconciling a bank statement saw less arrive
// than the row said was paid, with nothing on the screen explaining the gap.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (requests: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            availableMinor: 0,
            owedMinor: 0,
            withdrawalsOpen: false,
          },
          statement: [],
        },
      });
    }
    if (url.includes("/payout-destinations")) return Promise.resolve({ data: { destinations: [] } });
    return Promise.resolve({ data: { withdrawals: requests } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><WithdrawalsPage /></QueryClientProvider>);
};

const paid = (over: Record<string, any>) => ({
  id: over.id,
  amountMinor: 45000,
  currency: "EGP",
  status: "paid",
  methodMasked: "•••• 4417",
  requestedAt: "2026-12-08T09:15:00.000Z",
  settledAt: "2026-12-08T11:15:00.000Z",
  payoutReference: "PMB-778812",
  ...over,
});

afterEach(cleanup);

describe("a paid row on the seller's withdrawals page", () => {
  it("prints what the rail paid beside what was asked for, and only where they differ", async () => {
    serve([
      paid({ id: "r1", amountMinor: 45000, settledMinor: 40000 }),
      paid({ id: "r2", amountMinor: 45000, settledMinor: 45000 }),
    ]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Paid"));
    const text = container.textContent ?? "";
    // The short row carries both figures...
    expect(text).toContain("400.00 EGP");
    expect(text).toContain("of 450.00 EGP requested");
    // What happened to the difference, computed from the two figures rather than written
    // down. It says only what the record knows - that this payout did not pay it out - and
    // leaves the balance to the card above, which is the only thing here that can read it.
    // The whole sub-line, not a phrase inside it. "50.00 EGP was not paid out" is a
    // substring of "450.00 EGP was not paid out", so a change that printed the requested
    // figure instead of the difference would have kept that assertion green. The exact
    // sentence pins the words and the arithmetic together.
    expect(text).toContain("of 450.00 EGP requested · 50.00 EGP was not paid out");
    expect(text).not.toContain("stayed in your balance");
    // ...and the row that settled in full carries the note once, not twice: the note is
    // driven by the field, not printed on every paid row.
    expect(text.split("of 450.00 EGP requested").length - 1).toBe(1);
    expect(text.split("was not paid out").length - 1).toBe(1);
  });

  it("prints only the requested figure when the rail paid it in full", async () => {
    serve([paid({ id: "r3", amountMinor: 45000, settledMinor: 45000 })]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Paid"));
    const text = container.textContent ?? "";
    expect(text).toContain("450.00 EGP");
    expect(text).not.toContain("of 450.00 EGP requested");
    expect(text).not.toContain("was not paid out");
    expect(text).not.toContain("stayed in your balance");
  });

  it("says the difference in the direction it happened when the rail paid more than was asked", async () => {
    serve([paid({ id: "r4", amountMinor: 30000, settledMinor: 30500 })]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Paid"));
    const text = container.textContent ?? "";
    // What arrived is what the row leads with, and the request sits beside it: a row that
    // printed the requested figure for a larger settlement would understate the payout on the
    // page the seller reconciles their bank against.
    expect(text).toContain("305.00 EGP");
    expect(text).toContain("of 300.00 EGP requested");
    // The property: the shortfall sentence does not appear for a settlement above the request,
    // and no negative figure is printed. The old predicate was `!==`, which subtracted the
    // settled figure from the requested one in both directions and printed "-5.00 EGP was not
    // paid out" here. The pay action refuses a figure above the request today, so this row is the
    // shape a manual correction, a future writer or a restored backup would produce; the render
    // must still not say a negative amount was withheld. This case is red against the old code and green against the
    // direction split.
    expect(text).not.toContain("was not paid out");
    expect(text).not.toContain("-5.00 EGP");
    // What it says instead is the same arithmetic, stated in the direction it happened.
    expect(text).toContain("5.00 EGP more than you asked for");
  });

});
