/**
 * @jest-environment jsdom
 */
// The header stat counts payouts waiting to go out. A refused payout keeps its approved
// status but cannot be sent until the wallet covers it, so counting it there tells an
// admin that money is on its way when it is not.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const row = (over: Record<string, any>) => ({
  id: over.id,
  shopId: "shop_1",
  sellerId: "seller_1",
  amountMinor: 450000,
  currency: "EGP",
  methodType: "wallet",
  methodMasked: "•••• 4417",
  status: "pending",
  requestedAt: "2026-12-08T09:15:00.000Z",
  decisionNote: null,
  payRefusedAt: null,
  payRefusedAvailableMinor: null,
  ...over,
});

const mount = async (rows: any[]) => {
  http.get.mockResolvedValue({ data: { success: true, withdrawals: rows } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <AdminWithdrawalsPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(utils.container.textContent).toContain("4,500.00"));
  return utils;
};

describe("the admin header stat", () => {
  it("counts only approvals that can actually go out, and shows the refused ones apart", async () => {
    const { container } = await mount([
      row({ id: "r1", status: "pending" }),
      row({ id: "r2", status: "approved" }),
      row({ id: "r3", status: "approved", payRefusedAt: "2026-12-08T10:02:00.000Z" }),
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("Approved, not paid");
    expect(text).toContain("Refused");
    // One approval can go out, so the stat reads 1 and not 2, and the refused one is the
    // separate figure beside it.
    expect(text).toMatch(/Approved, not paid1Refused1/);
  });

  it("says nothing extra when nothing was refused", async () => {
    const { container } = await mount([row({ id: "r4", status: "approved" })]);
    // The card is always there, so the header row does not shift when a refusal appears;
    // it reads zero when nothing was refused.
    expect(container.textContent).toMatch(/Refused0/);
  });

  // The refusal is decided on what the rail would settle, not on what the seller asked for.
  // A row that settled below the request must print the figure the decision used.
  it("prints the settled figure when the payout settled below the request", async () => {
    const { container } = await mount([
      row({
        id: "r5",
        status: "approved",
        amountMinor: 450000,
        settledMinor: 430000,
        payRefusedAt: "2026-12-08T10:02:00.000Z",
        payRefusedAvailableMinor: 120000,
        // The persisted figure wins over the settled column: 432500 against 430000, so a
        // sentence that fell through to the second link would print 4,300.00.
        payRefusedSettledMinor: 432500,
      }),
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("4,325.00 EGP");
    expect(text).not.toContain("4,500.00 EGP it tried to pay");
    // The sentence names both figures: what the wallet held and what the payout would have
    // been. One number alone cannot say whether it was a near miss or an empty wallet.
    expect(text).toContain("held 1,200.00 EGP");
    expect(text).toContain("of the 4,325.00 EGP");
    expect(text).not.toContain("of the 4,300.00 EGP");
  });

  // available can be zero or negative, so "part of the amount" would be false and vague
  // exactly where the figure exists. The persisted held figure is what gets printed.
  it("prints a zero hold as zero rather than as a partial cover", async () => {
    const { container } = await mount([
      row({
        id: "r6",
        status: "approved",
        amountMinor: 450000,
        payRefusedAt: "2026-12-08T10:02:00.000Z",
        payRefusedAvailableMinor: 0,
        payRefusedSettledMinor: 495000,
      }),
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("held 0.00 EGP");
    expect(text).toContain("of the 4,950.00 EGP it tried to pay");
    expect(text).not.toContain("part of the");
  });
});
