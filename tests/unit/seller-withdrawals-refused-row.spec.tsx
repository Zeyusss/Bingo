/**
 * @jest-environment jsdom
 */
// An approved payout that was refused at pay time keeps its approved status, so the
// seller's list has to say what happened rather than what the status field says. Before
// this, the note reached the seller as a tooltip and the chip read "Approved" - a seller
// told their payout stays approved on a row with no visible reason has been told nothing.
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

const base = {
  requestedAt: "2026-12-08T09:15:00.000Z",
  amountMinor: 450000,
  currency: "EGP",
  methodMasked: "•••• 4417",
  decisionNote: null,
  settlementExpectation: "Instant",
  payRefusedAt: null,
};

const serve = (rows: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            availableMinor: 120000,
            owedMinor: 0,
            heldMinor: 0,
            pendingRequestMinor: 450000,
            refundReservedMinor: 0,
            withdrawalsOpen: true,
          },
        },
      });
    }
    if (url.includes("/seller/payout-destinations")) {
      return Promise.resolve({
        data: {
          success: true,
          destinations: [
            { id: "d1", type: "wallet", masked: "•••• 4417", isDefault: true, archivedAt: null },
          ],
        },
      });
    }
    if (url.includes("/seller/withdrawals")) {
      return Promise.resolve({ data: { success: true, withdrawals: rows } });
    }
    return Promise.resolve({ data: { success: true } });
  });
};

const mount = async (rows: any[]) => {
  serve(rows);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(utils.container.textContent).toContain("4,500.00"));
  return utils;
};

afterEach(cleanup);

describe("the seller's row for a payout that did not pay", () => {
  it("says so in the chip and prints the reason where it can be read", async () => {
    const { container, getByText } = await mount([
      { ...base, id: "r1", status: "approved", payRefusedAt: "2026-12-08T10:02:00.000Z" },
    ]);
    expect(getByText("Did not pay")).toBeTruthy();
    expect(container.textContent).toContain("It stays approved and the amount stays set aside");
    // The same words the 409 uses: nothing schedules a re-attempt, so the row may not
    // promise one. "can be paid", not "we will look at it again".
    expect(container.textContent).toContain("it can be paid once the balance covers it");
    expect(container.textContent).not.toContain("look at it again");
    expect(container.textContent).not.toContain("we will");
    expect(container.textContent).not.toContain("will be sent once");
    // The state, not a cause: a chargeback, a second payout or a new hold all leave the
    // wallet short with no refund anywhere on the order, so naming a refund would be false.
    expect(container.textContent).toContain("did not hold enough to cover this payout");
    expect(container.textContent).not.toContain("refund");
  });

  it("leaves an ordinary approval reading as an approval", async () => {
    const { container, queryByText } = await mount([
      { ...base, id: "r2", status: "approved", payRefusedAt: null },
    ]);
    expect(queryByText("Did not pay")).toBeNull();
    expect(container.textContent).toContain("Approved");
    expect(container.textContent).not.toContain("It stays approved and the amount stays set aside");
  });

  it("shows the pair in one list without the refusal leaking into the approval", async () => {
    const { container } = await mount([
      { ...base, id: "r3", status: "approved", payRefusedAt: null },
      { ...base, id: "r4", status: "approved", payRefusedAt: "2026-12-08T10:02:00.000Z" },
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("Approved");
    expect(text).toContain("Did not pay");
    // The sentence belongs to the refused row only: it appears once, not twice.
    expect(text.split("It stays approved and the amount stays set aside").length - 1).toBe(1);
  });
});
