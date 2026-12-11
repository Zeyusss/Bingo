/**
 * @jest-environment jsdom
 */
// The chip's tooltip is the seller's copy of a decision that went against them: declined and
// failed rows already print that note under the chip, and the title repeats it for a pointer.
// A paid row's note is a different thing - the admin's account of how the money moved, which a
// retired rail now requires - and it was reaching the seller through the same attribute. This
// file pins both directions: no tooltip on a paid row, the tooltip still on a declined one.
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
  return render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
};

const row = (over: Record<string, any>) => ({
  id: "r1",
  amountMinor: 45000,
  currency: "EGP",
  methodMasked: "\u2022\u2022\u2022\u2022 4417",
  requestedAt: "2026-12-08T09:15:00.000Z",
  settledAt: "2026-12-08T11:15:00.000Z",
  settledMinor: 45000,
  payoutReference: "HAND-8821",
  decisionNote: "Paid by hand from the ops account.",
  ...over,
});

afterEach(cleanup);

it("puts no tooltip on a paid row, where the note is the admin's account and not the seller's", async () => {
  serve([row({ status: "paid" })]);
  const { container } = renderPage();
  await waitFor(() => expect(container.textContent).toContain("Paid"));

  // The chip is the only element carrying a title on this row. A paid row's note is required
  // on a retired rail and says how the money moved, so a pointer over the chip must not read
  // it back to the seller.
  const titled = Array.from(container.querySelectorAll("[title]"));
  expect(titled.length).toBe(0);
  // And it is not printed under the chip either: only declined and failed rows print it.
  expect(container.textContent).not.toContain("Paid by hand from the ops account.");
});

it("still puts the note on the chip of a declined row, where the note is written for the seller", async () => {
  serve([row({ status: "declined" })]);
  const { container } = renderPage();
  await waitFor(() => expect(container.textContent).toContain("Declined"));

  const chip = Array.from(container.querySelectorAll("[title]"))[0] as HTMLElement;
  expect(chip).toBeTruthy();
  expect(chip.getAttribute("title")).toBe("Paid by hand from the ops account.");
  // The visible copy is still there too: the tooltip was never the only way to read it.
  expect(container.textContent).toContain("Paid by hand from the ops account.");
});
