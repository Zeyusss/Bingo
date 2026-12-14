/**
 * @jest-environment jsdom
 */
// The hint on the fail form is where an admin learns what to write, and it used to end
// "...and the money returns to their available balance." An admin who reads that will say it to
// the seller, so the false sentence is not only told to the wrong person - it is where the
// seller's version comes from. A failed request only stops holding back the balance, nothing is
// credited, so whether available came back whole depends on what moved first or since. The hint
// now says only that the rail's reason goes on the request, and the reason is still required:
// the note field is the form's, and decideWithdrawal refuses a fail without one.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { render, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

// Any wording that tells the admin where the money went. The whole page names no balance at
// all - the column comments that mention one are not rendered - so this catches a replacement
// claim in different words, not only the sentence that was here before.
const CLAIM = /balance|money is\s+back|money returns|returns to their/i;

const row = (over: Record<string, any> = {}) => ({
  id: "r1",
  shopId: "shop_1",
  sellerId: "seller_1",
  amountMinor: 450000,
  currency: "EGP",
  methodType: "wallet",
  methodMasked: "•••• 4417",
  status: "approved",
  requestedAt: "2026-12-08T09:15:00.000Z",
  decisionNote: null,
  payRefusedAt: null,
  payRefusedAvailableMinor: null,
  ...over,
});

const openFail = async () => {
  http.get.mockResolvedValue({ data: { success: true, withdrawals: [row()] } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <AdminWithdrawalsPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(utils.container.textContent).toContain("4,500.00"));
  fireEvent.click(utils.getByText("Payout failed"));
  await waitFor(() =>
    expect(utils.container.textContent).toContain("Record that the payout did not arrive"),
  );
  return utils;
};

describe("the hint on the fail form", () => {
  it("says the rail's reason goes on the request and nothing about the balance", async () => {
    const { container } = await openFail();
    const text = container.textContent ?? "";
    // The fact the admin needs: this reason is the seller's, and it is stored on the request.
    expect(text).toContain("the rail's reason goes on the request");
    // The claim that used to follow it, in the words an admin would repeat to the seller.
    expect(text).not.toMatch(CLAIM);
  });

  it("still asks for the reason, and will not record without one", async () => {
    const { container, getByText } = await openFail();
    // The rule lives in the form and in decideWithdrawal, not in the hint's sentence: the field
    // is labelled with what the admin is writing, and Record stays shut until it is filled.
    expect(container.textContent).toContain("The rail's reason");
    const record = getByText("Record").closest("button") as HTMLButtonElement;
    expect(record.disabled).toBe(true);
    const field = container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "The wallet number is closed." } });
    await waitFor(() => expect(record.disabled).toBe(false));
  });
});

describe("the refused-payout sentence on the row", () => {
  // The sentence is a fact about the seller's money that an admin reads and repeats. The figure it
  // held is nullable on the row, and `?? 0` printed "The wallet held 0.00 EGP" for a figure nobody
  // measured - the same rule the money side now follows, at the last place it was still broken.
  const openRow = async (over: Record<string, any>) => {
    http.get.mockResolvedValue({ data: { success: true, withdrawals: [row(over)] } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const utils = render(
      <QueryClientProvider client={client}>
        <AdminWithdrawalsPage />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(utils.container.textContent).toContain("4,500.00"));
    return utils;
  };

  it("prints the figure the row carries", async () => {
    const { container } = await openRow({
      payRefusedAt: "2026-12-08T09:30:00.000Z",
      payRefusedAvailableMinor: 120_000,
      payRefusedSettledMinor: 450_000,
    });
    const text = container.textContent ?? "";

    expect(text).toContain("The wallet held");
    expect(text).toContain("1,200.00");
    expect(text).toContain("4,500.00");
  });

  it("does not turn a figure the row does not carry into 0.00", async () => {
    const { container } = await openRow({
      payRefusedAt: "2026-12-08T09:30:00.000Z",
      payRefusedAvailableMinor: null,
      payRefusedSettledMinor: 450_000,
    });
    const text = container.textContent ?? "";

    expect(text).not.toContain("The wallet held");
    expect(text).not.toContain("0.00 EGP of the");
    // What is known: the amount it tried to pay, and that the held figure was not read.
    expect(text).toContain("how much it held could not be read");
    expect(text).toContain("4,500.00");
  });
});
