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
